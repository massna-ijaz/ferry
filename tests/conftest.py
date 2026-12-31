"""A site with files, a Drive that is as strict as the real one, and Ferry.gs running in Node in place of Google."""

import base64
import gzip
import hashlib
import json
import re
import shutil
import subprocess
import threading
import urllib.request
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from time import perf_counter
from urllib.parse import parse_qs, unquote, urlencode

import pytest

import ferry
from ferry import Ferry, _onedrive

KEY = "a key for the tests"
STEP = 256 * 1024


class Server:
    speed = None  # bytes a second for each request, if it is limited, or a function that gives them for a range

    def __init__(self):
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def handle_any(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                status, headers, answer = outer.answer(self.command, self.path, self.headers, body)
                self.send_response(status)
                for name, value in headers:
                    self.send_header(name, value)
                if ("Transfer-Encoding", "chunked") in headers:  # then nobody learns the size
                    answer = b"%x\r\n%s\r\n0\r\n\r\n" % (len(answer), answer)
                elif not any(name == "Content-Length" for name, _ in headers):
                    self.send_header("Content-Length", str(len(answer)))
                self.end_headers()
                speed = outer.speed(self.headers["Range"]) if callable(outer.speed) else outer.speed
                due = perf_counter()
                for start in range(0, len(answer), 1 << 16) if speed else ():
                    self.wfile.write(answer[start : start + (1 << 16)])
                    due = max(due + (1 << 16) / speed, perf_counter() - 0.1)  # Windows waits too long each time, so the next pieces catch up
                    threading.Event().wait(max(0, due - perf_counter()))  # some tests replace time.sleep
                if not speed:
                    self.wfile.write(answer)

            do_GET = do_POST = do_PUT = do_DELETE = handle_any

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_port
        self.at = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


class Site(Server):
    """Holds files. `trouble` is a list of answers that it gives first, for requests of more than one byte."""

    def __init__(self):
        super().__init__()
        self.files, self.moved, self.extra, self.trouble, self.asked, self.pages = {}, {}, {}, [], [], {}
        self.parts, self.etag, self.need, self.seen = True, '"one"', None, []
        self.packs, self.tells = False, True  # sends whole files packed, and their size
        self.others = None  # the answer to everybody who is not a browser

    def answer(self, method: str, path: str, headers: Message, body: bytes):
        range_ = headers["Range"]
        self.asked.append((path, range_))
        self.seen.append(dict(headers))
        if self.others and "Mozilla" not in (headers["User-Agent"] or ""):
            return self.others
        if path in self.moved:
            return 302, [("Location", self.moved[path]), *self.extra.get(path, [])], b""
        if self.need and headers["Authorization"] != self.need:
            return 401, [], b""
        if path in self.pages:
            return 200, *self.pages[path]
        if path not in self.files:
            return 404, [], b""
        if self.trouble and range_ != "bytes=0-0":
            return self.trouble.pop(0)
        data = self.files[path]
        more = [("ETag", self.etag), *self.extra.get(path, [])]
        if not self.parts or not range_:
            if not self.tells:
                more.append(("Transfer-Encoding", "chunked"))
            if self.packs and "gzip" in (headers["Accept-Encoding"] or ""):
                return 200, [*more, ("Content-Encoding", "gzip")], gzip.compress(data)
            return 200, more, data
        first, last = map(int, re.fullmatch(r"bytes=(\d+)-(\d+)", range_).groups())
        assert last < len(data) or range_ == "bytes=0-0"
        return 206, [("Content-Range", f"bytes {first}-{last}/{len(data)}"), *more], data[first : last + 1]


class Drive(Server):
    """The login of Google and the parts of the Drive API that Ferry uses. `trouble` is a list of answers that it gives to the next parts, and with None it takes the part."""

    def __init__(self):
        super().__init__()
        self.files, self.sessions, self.trouble, self.puts, self.closed = {}, {}, [], [], set()
        self.quota, self.takes, self.slow_checksums = {"limit": str(15 * 1024**3), "usage": "0"}, None, 0
        self.who, self.refuses, self.first, self.revoked = "anna", "", True, set()  # who signs in, with which error, and whether it is the first account of the browser

    def answer(self, method: str, path: str, headers: Message, body: bytes):
        path, _, query = path.partition("?")
        if path == "/login":
            self.page = {name: value[0] for name, value in parse_qs(query).items()}
            unknown = self.page["prompt"] == "none" and self.page["login_hint"] != f"{self.who}@example.com"
            error = self.refuses or ("login_required" if unknown else "")
            login = {"access_token": f"token-of-{self.who}", "token_type": "Bearer", "expires_in": "3599", "scope": self.page["scope"], "authuser": "0" if self.first else "1"}
            return 302, [("Location", f"{self.page['redirect_uri']}#{urlencode({'state': self.page['state'], **({'error': error} if error else login)})}")], b""
        if path == "/connect/":
            return 200, [("Content-Type", "text/html")], (Path(__file__).parent.parent / "shared" / "connect.html").read_bytes()
        if path.startswith("/session/"):
            return self.part(method, path, headers["Content-Range"], body)
        who = re.fullmatch(r"Bearer token-of-([\w-]+)", headers["Authorization"] or "")
        if not who or who[1] in self.revoked:
            return self.say(401, {"error": {"message": "Login Required."}})
        owner = who[1]
        if path == "/drive/v3/about":
            return self.say(200, {"storageQuota": self.quota, "user": {"emailAddress": f"{owner}@example.com"}})
        if path == "/upload/drive/v3/files":
            asked = parse_qs(query)
            assert asked["uploadType"] == ["resumable"]
            session = f"/session/{len(self.sessions) + len(self.closed)}"
            fields = asked.get("fields", ["id"])[0].split(",")
            self.sessions[session] = {"data": bytearray(), "size": int(headers["X-Upload-Content-Length"]), "owner": owner, "fields": fields, **json.loads(body)}
            return 200, [("Location", self.at + session)], b""
        if method == "POST" and path == "/drive/v3/files":
            return self.say(200, {"id": self.add({"data": b"", "owner": owner, **json.loads(body)})})
        if path == "/drive/v3/files":
            assert parse_qs(query)["q"] == ["name = 'Ferry' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"]
            return self.say(200, {"files": [{"id": one["id"]} for one in self.files.values() if one["owner"] == owner and one["name"] == "Ferry" and not one.get("trashed")]})
        found = self.files.get(path.removeprefix("/drive/v3/files/"))
        if not found or found["owner"] != owner:
            return self.say(404, {"error": {"message": "File not found."}})
        about = {"id": found["id"], "name": found["name"], "size": str(len(found["data"])), "trashed": found.get("trashed", False)}
        about["webViewLink"] = f"https://drive.google.com/file/d/{found['id']}/view"
        if self.slow_checksums:
            self.slow_checksums -= 1
        else:
            about["md5Checksum"] = hashlib.md5(found["data"]).hexdigest()
            about["sha256Checksum"] = hashlib.sha256(found["data"]).hexdigest()
        return self.say(200, about)

    def part(self, method: str, path: str, range_: str, body: bytes):
        session = self.sessions.get(path)
        if session is None:
            return self.say(499, {"error": {"message": "clientClosedRequest"}}) if path in self.closed else (404, [], b"")
        if method == "DELETE":
            del self.sessions[path]
            self.closed.add(path)
            return 499, [], b""
        data = session["data"]
        if match := re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", range_):
            first, last, size = map(int, match.groups())
            self.puts.append((first, last))
            if self.trouble and (answer := self.trouble.pop(0)):
                return answer
            if size != session["size"] or last - first + 1 != len(body) or first != len(data) or (last + 1 < size and len(body) % STEP):
                return self.say(400, {"error": {"message": "Failed to parse Content-Range header."}})
            data += body[: self.takes or None]
            self.takes = None
        else:
            assert range_ == f"bytes */{session['size']}" and not body
        if len(data) == session["size"]:
            session["file"] = session.get("file") or self.add(session)
            about = {"id": session["file"], "size": str(session["size"]), "webViewLink": f"https://drive.google.com/file/d/{session['file']}/view"}
            return self.say(200, {name: about[name] for name in session["fields"]})
        return 308, [("Range", f"bytes=0-{len(data) - 1}")] if data else [], b""

    def add(self, file: dict) -> str:
        name = f"id{len(self.files)}"
        self.files[name] = {**file, "id": name}
        return name

    @staticmethod
    def say(status: int, body: dict):
        return status, [("Content-Type", "application/json")], json.dumps(body).encode()


class Microsoft(Server):
    """The login of Microsoft and the parts of OneDrive that Ferry uses. `login` holds the answers to the first questions."""

    STEP = 320 * 1024

    def __init__(self):
        super().__init__()
        self.files, self.sessions, self.trouble, self.puts, self.login, self.who = {}, {}, [], [], [], "anna@example.com"
        self.access, self.refresh, self.space, self.personal, self.opened = "access-1", "refresh-1", 5 * 1024**3, True, []

    def answer(self, method: str, path: str, headers: Message, body: bytes):
        if path.startswith("/up/"):
            return self.part(method, path, headers, body)
        if path.startswith("/login/authorize?"):
            self.page = {name: value[0] for name, value in parse_qs(path.partition("?")[2]).items()}
            unknown = self.page["prompt"] == "none" and self.page.get("login_hint") != self.who
            answer = "error=login_required&error_description=Nobody+is+signed+in" if self.login or unknown else "code=the-code"
            return 302, [("Location", f"{self.page['redirect_uri']}?{answer}&state={self.page['state']}")], b""
        if path == "/login/devicecode":
            form = parse_qs(body.decode())
            assert form["client_id"] == ["the-app"] and form["scope"] == ["Files.ReadWrite.AppFolder offline_access"]
            return self.say(200, {"device_code": "D", "message": "Open https://microsoft.com/devicelogin, code ABC", "interval": 5, "expires_in": 900})
        if path == "/login/token":
            form = parse_qs(body.decode())
            if self.login:
                return self.say(400, {"error": self.login.pop(0), "error_description": "AADSTS1: Not now.\r\nTrace ID: 1"})
            if "code" in form:
                proof = base64.urlsafe_b64encode(hashlib.sha256(form["code_verifier"][0].encode()).digest()).decode().rstrip("=")
                assert (form["code"], form["redirect_uri"], proof) == (["the-code"], [self.page["redirect_uri"]], self.page["code_challenge"])
            if "refresh_token" in form and form["refresh_token"] != [self.refresh]:
                return self.say(400, {"error": "invalid_grant", "error_description": "AADSTS2: The token has ended."})
            number = int(self.access[-1]) + 1
            self.access, self.refresh = f"access-{number}", f"refresh-{number}"
            card = base64.urlsafe_b64encode(json.dumps({"preferred_username": self.who, "name": "Änna"}, ensure_ascii=False).encode()).decode().rstrip("=")
            return self.say(200, {"access_token": self.access, "refresh_token": self.refresh, "expires_in": 3600, "id_token": f"e30.{card}.x"})
        if headers["Authorization"] != f"Bearer {self.access}":
            return self.say(401, {"error": {"code": "InvalidAuthenticationToken", "message": "Access token is empty."}})
        if method == "GET":
            file = self.files.get(unquote(path.removeprefix("/drive/items/")))
            return self.say(200, file) if file else self.say(404, {"error": {"code": "itemNotFound", "message": "Item not found"}})
        name = unquote(re.fullmatch(r"/drive/special/approot:/(.+):/createUploadSession", path)[1].replace("%25", "%2525"))  # as the real one
        item = json.loads(body)["item"]
        self.opened.append(item)
        if not self.personal and "fileSize" in item:
            return self.say(400, {"error": {"code": "invalidRequest", "message": "Invalid request"}})
        if self.personal and item["fileSize"] > self.space:
            return self.say(507, {"error": {"code": "insufficientStorage", "message": "Insufficient Space Available"}})
        session = f"/up/{len(self.sessions)}"
        self.sessions[session] = {"path": name, "data": bytearray()}
        return self.say(200, {"uploadUrl": self.at + session, "expirationDateTime": "2027-01-01T00:00:00Z"})

    def part(self, method: str, path: str, headers: Message, body: bytes):
        session = self.sessions.get(path)
        if session is None:
            return self.say(404, {"error": {"code": "itemNotFound", "message": "The upload session was not found"}})
        if "Authorization" in headers:
            return self.say(401, {"error": {"code": "unauthenticated", "message": "No token here"}})
        data = session["data"]
        if method == "DELETE":
            del self.sessions[path]
            return 204, [], b""
        if method == "PUT":
            first, last, size = map(int, re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", headers["Content-Range"]).groups())
            self.puts.append((first, last))
            if self.trouble and (answer := self.trouble.pop(0)):
                return answer
            if first != len(data):
                return self.say(416, {"error": {"code": "invalidRange", "message": "The uploaded fragment overlaps"}})
            if last - first + 1 != len(body) or len(body) >= 60 * 1024 * 1024 or (last + 1 < size and len(body) % self.STEP):
                return self.say(400, {"error": {"code": "invalidRequest", "message": "Invalid fragment"}})
            data += body
            if len(data) == size:
                del self.sessions[path]
                file = f"M!{len(self.files)}"
                name = session["path"].rpartition("/")[2]
                self.files[file] = {"id": file, "name": name, "size": size, "webUrl": f"https://onedrive.live.com/{file}", "file": {}}
                self.files[file]["path"], self.files[file]["sha256"] = session["path"], hashlib.sha256(data).hexdigest()
                return self.say(201, self.files[file])
        return self.say(202 if method == "PUT" else 200, {"expirationDateTime": "2027-01-01T00:00:00Z", "nextExpectedRanges": [f"{len(data)}-"]})

    say = staticmethod(Drive.say)


class Google:
    def __init__(self, folder: Path, drive: Drive, *shared: Path):
        node = shutil.which("node")
        if not node or not shutil.which("curl"):
            pytest.skip("the tests of the script need Node.js and curl")
        (folder / "Ferry.gs").write_text(ferry.script()["Ferry.gs"], "utf-8")
        here = Path(__file__).with_name("google.mjs")
        self.process = subprocess.Popen([node, here, folder / "Ferry.gs", drive.at, *shared], stdout=subprocess.PIPE, text=True)
        self.at = f"http://127.0.0.1:{self.process.stdout.readline().strip()}"

    def tell(self, path: str, body: str = "") -> str:
        with urllib.request.urlopen(self.at + path, body.encode()) as response:
            return response.read().decode()


@pytest.fixture
def site():
    site = Site()
    yield site
    site.server.shutdown()


@pytest.fixture
def drive():
    drive = Drive()
    yield drive
    drive.server.shutdown()


@pytest.fixture
def microsoft(monkeypatch):
    microsoft = Microsoft()
    monkeypatch.setattr(_onedrive, "APP", "the-app")
    monkeypatch.setattr(_onedrive, "LOGIN", microsoft.at + "/login/")
    monkeypatch.setattr(_onedrive, "DRIVE", microsoft.at + "/drive/")
    yield microsoft
    microsoft.server.shutdown()


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FERRY_HOME", str(tmp_path / "home"))
    return tmp_path / "home"


@pytest.fixture
def google(tmp_path, drive):
    google = Google(tmp_path, drive)
    yield google
    google.process.kill()
    google.process.wait()


@pytest.fixture
def shared(tmp_path, drive):
    """The script behind the button “Connect Google”, which runs as whoever is signed in."""
    google = Google(tmp_path, drive, Path(__file__).parent.parent / "shared" / "Shared.gs")
    yield google
    google.process.kill()
    google.process.wait()


@pytest.fixture
def waits(monkeypatch):
    waits = []
    monkeypatch.setattr(ferry.time, "sleep", waits.append)
    return waits


@pytest.fixture
def boat(google, waits):
    boat = Ferry(google.at + "/exec", KEY)
    boat.test()
    return boat


def goog_md5(data: bytes) -> str:
    return "crc32c=AAAAAA==,md5=" + base64.b64encode(hashlib.md5(data).digest()).decode()
