"""Files that really move, from the site through Ferry.gs to Drive."""

import hashlib
import json
import random

import pytest
from conftest import KEY, STEP, goog_md5

from ferry import Ferry, FerryError

DATA = random.Random(7).randbytes(5 * STEP + 1234)
SHA = hashlib.sha256(DATA).hexdigest()


def arrived(drive, file):
    return bytes(drive.files[file.id]["data"])


def test_moves_a_file_in_parts(boat, site, drive):
    site.files["/big.bin"] = DATA
    seen = []
    file = boat.send(site.at + "/big.bin", sha256=SHA.upper(), part=2 * STEP, progress=seen.append)
    assert arrived(drive, file) == DATA
    assert (file.name, file.size, file.sha256, file.checked) == ("big.bin", len(DATA), SHA, "sha256")
    assert file.link == f"https://drive.google.com/file/d/{file.id}/view"
    assert drive.puts == [(0, 2 * STEP - 1), (2 * STEP, 4 * STEP - 1), (4 * STEP, len(DATA) - 1)]
    assert (seen[0].sent, seen[-1].sent, seen[-1].done) == (0, len(DATA), True)
    folder = drive.files[drive.files[file.id]["parents"][0]]
    assert (folder["name"], folder["mimeType"]) == ("Ferry", "application/vnd.google-apps.folder")


def test_uses_one_folder_and_makes_a_new_one_when_it_is_gone(boat, site, drive):
    site.files["/a"] = site.files["/b"] = site.files["/c"] = b"small"
    first, second = (drive.files[boat.send(site.at + path).id]["parents"][0] for path in ("/a", "/b"))
    assert first == second
    drive.files[first]["trashed"] = True
    assert drive.files[boat.send(site.at + "/c").id]["parents"][0] != first


def test_goes_on_where_it_stopped(boat, site, drive, waits):
    site.files["/big.bin"] = DATA
    link = site.at + "/big.bin"
    site.trouble = [(206, [("Content-Range", f"bytes 0-{STEP - 1}/{len(DATA)}"), ("ETag", '"one"')], DATA[:STEP])] + [(503, [], b"")] * 9
    with pytest.raises(FerryError, match="error 503. What has arrived is kept") as stopped:
        boat.send(link, part=STEP)
    assert stopped.value.kind == "retry"
    assert waits == [5, 10, 20, 40, 80, 160, 300, 300]
    assert [(t.sent, t.done) for t in boat.transfers()] == [(STEP, False)]

    site.trouble, site.asked = [], []
    assert arrived(drive, boat.send(link, part=STEP)) == DATA
    parts = [int(asked.split("=")[1].split("-")[0]) for _, asked in site.asked if asked != "bytes=0-0"]
    assert min(parts) == STEP
    assert len(drive.sessions) == 1


def test_goes_on_from_what_drive_really_took(boat, site, drive):
    site.files["/big.bin"] = DATA
    drive.takes = STEP
    assert arrived(drive, boat.send(site.at + "/big.bin", part=3 * STEP)) == DATA
    assert drive.puts[1][0] == STEP


def test_survives_errors_of_drive(boat, site, drive, waits):
    site.files["/big.bin"] = DATA
    busy = json.dumps({"error": {"message": "User Rate Limit Exceeded", "errors": [{"reason": "userRateLimitExceeded"}]}}).encode()
    drive.trouble = [(500, [], b"oops"), (403, [], busy)]
    assert arrived(drive, boat.send(site.at + "/big.bin")) == DATA
    assert waits == [5, 10]


def test_parts_shrink_after_trouble_and_grow_again(boat, site, drive, waits):
    site.files["/big.bin"] = data = DATA * 4
    site.trouble = [(503, [], b"")] * 5
    assert arrived(drive, boat.send(site.at + "/big.bin", part=4 * STEP)) == data
    assert [(last - first + 1) / STEP for first, last in drive.puts] == [1, 2, 4, 4, 4, 4, pytest.approx(1, abs=0.1)]
    assert waits == [5, 10, 20, 40, 80]


@pytest.mark.parametrize("message", ["UrlFetch failed because too much upload bandwidth was used", "Bandwidth quota exceeded: URL. Try reducing the rate of data transfer."])
def test_waits_when_google_allows_no_more_speed(boat, site, drive, waits, message):
    site.files["/big.bin"] = DATA
    drive.trouble = [(200, [("X-Emulate-Throw", message)], b"")] * 2
    seen = []
    assert arrived(drive, boat.send(site.at + "/big.bin", part=4 * STEP, progress=seen.append)) == DATA
    assert drive.puts == [(0, 4 * STEP - 1)] * 3 + [(4 * STEP, len(DATA) - 1)]  # smaller parts would not help
    assert waits == [30, 60]
    assert {t.waiting for t in seen if t.waiting} == {"Google allows no more speed right now"}


def test_stops_at_the_daily_limit(boat, site, waits):
    site.files["/big.bin"] = DATA
    site.trouble = [(200, [("X-Emulate-Throw", "Service invoked too many times for one day: urlfetch.")], b"")]
    with pytest.raises(FerryError, match="too many times for one day") as stopped:
        boat.send(site.at + "/big.bin")
    assert (stopped.value.kind, waits) == ("quota", [])


def test_waits_when_the_script_is_busy(boat, google, site, drive, waits):
    site.files["/a"] = DATA
    google.tell("/busy", "12")
    assert arrived(drive, boat.send(site.at + "/a")) == DATA
    assert waits == [10] * 12


def test_part_at_the_limit_of_apps_script(boat, site, drive):
    site.files["/large"] = data = bytes(50 * 1024 * 1024 + 5)
    assert arrived(drive, boat.send(site.at + "/large", part=10**9)) == data
    assert drive.puts == [(0, 48 * 1024 * 1024 - 1), (48 * 1024 * 1024, len(data) - 1)]


def test_site_without_parts(boat, site, drive):
    site.parts = False
    site.files.update({"/small": DATA, "/large": bytes(49 * 1024 * 1024)})
    drive.takes = 1000
    assert arrived(drive, boat.send(site.at + "/small")) == DATA
    with pytest.raises(FerryError, match="does not send files in parts"):
        boat.send(site.at + "/large")


def test_file_that_changes_on_the_way(boat, site, drive):
    site.files["/big.bin"] = DATA
    site.trouble = [(503, [], b"")] * 9
    with pytest.raises(FerryError, match="503"):
        boat.send(site.at + "/big.bin")
    site.trouble, site.etag = [], '"two"'
    with pytest.raises(FerryError, match="not the same as when the transfer began"):
        boat.send(site.at + "/big.bin")
    boat.cancel(boat.transfers()[0].id)
    assert boat.transfers() == [] and drive.sessions == {}
    assert arrived(drive, boat.send(site.at + "/big.bin")) == DATA


def test_file_that_changes_between_two_parts(boat, site, drive):
    site.files["/big.bin"] = DATA
    site.trouble = [(206, [("Content-Range", f"bytes 0-{STEP - 1}/{len(DATA)}"), ("ETag", '"two"')], DATA[:STEP])]
    with pytest.raises(FerryError, match="not the same as when the transfer began"):
        boat.send(site.at + "/big.bin", part=STEP)
    assert drive.puts == []


def test_file_without_parts_that_changes(boat, site, drive):
    site.parts, site.files["/small"] = False, DATA
    drive.trouble = [(503, [], b"")] * 9
    with pytest.raises(FerryError, match="503"):
        boat.send(site.at + "/small")
    drive.trouble, site.etag = [], '"two"'
    with pytest.raises(FerryError, match="not the same as when the transfer began"):
        boat.send(site.at + "/small")


def test_wrong_checksum(boat, site):
    site.files["/big.bin"] = DATA
    with pytest.raises(FerryError, match=f"the SHA256 of the file in the drive is {SHA} and not {'0' * 64}") as wrong:
        boat.send(site.at + "/big.bin", sha256="0" * 64)
    assert wrong.value.kind == "checksum"
    with pytest.raises(FerryError, match="the MD5"):
        boat.send(site.at + "/big.bin", md5="0" * 32)


def test_checksums_from_the_site(boat, site, drive, waits):
    site.files.update({"/hash": DATA, "/none": DATA, "/bad": DATA})
    site.moved["/hugging"] = "/none"
    site.extra = {"/hugging": [("X-Linked-ETag", f'"{SHA}"')], "/hash": [("x-goog-hash", goog_md5(DATA))], "/bad": [("x-goog-hash", goog_md5(b""))]}
    drive.slow_checksums = 3
    assert boat.send(site.at + "/hugging").checked == "sha256"
    assert waits == [3, 3, 3]
    drive.slow_checksums = 99
    assert boat.send(site.at + "/none", sha256=SHA, name="other").checked == "size"
    drive.slow_checksums = 0
    assert boat.send(site.at + "/hash").checked == "md5"
    assert boat.send(site.at + "/none").checked == "size"
    with pytest.raises(FerryError, match="the MD5"):
        boat.send(site.at + "/bad")


def test_token_stays_with_its_site(boat, site, google):
    site.files["/file"] = DATA
    site.need = "Bearer secret"
    with pytest.raises(FerryError, match="error 401"):
        boat.send(site.at + "/file")
    boat.send(site.at + "/file", headers={"Authorization": "Bearer secret"})
    assert "secret" not in google.tell("/store")

    site.need, site.seen = None, []
    site.moved["/away"] = f"http://localhost:{site.port}/file"  # the same server, but another name
    boat.send(site.at + "/away", headers={"Authorization": "Bearer secret"})
    sent = {(seen["Host"].split(":")[0], seen.get("Authorization")) for seen in site.seen}
    assert sent == {("127.0.0.1", "Bearer secret"), ("localhost", None)}


@pytest.mark.parametrize("target", ["/files/x.bin", "x.bin", "//{host}/files/x.bin", "http://{host}/files/x.bin?a=b"])
def test_redirects(boat, site, drive, target):
    site.files["/files/x.bin"] = site.files["/files/x.bin?a=b"] = DATA
    site.moved["/files/start"] = target.format(host=f"127.0.0.1:{site.port}")
    assert arrived(drive, boat.send(site.at + "/files/start")) == DATA


@pytest.mark.parametrize(
    ("path", "header", "name"),
    [
        ("/a%20b.zip?token=1", None, "a b.zip"),
        ("/100%.zip", None, "100%.zip"),
        ("/", None, "download"),
        ("/x", 'attachment; filename="my file.zip"', "my file.zip"),
        ("/x", "attachment; filename=plain.zip; size=3", "plain.zip"),
        ("/x", "attachment; filename=\"b.zip\"; filename*=UTF-8''%DA%A9%D8%B4%D8%AA%DB%8C.zip", "کشتی.zip"),
        ("/x", 'attachment; filename="../../up.zip"', ".._.._up.zip"),
    ],
)
def test_names(boat, site, path, header, name):
    site.files[path] = DATA
    site.extra[path] = [("Content-Disposition", header)] if header else []
    assert boat.send(site.at + path).name == name
    assert boat.send(site.at + path, name="کشتی.bin").name == "کشتی.bin"


def test_links_that_lead_to_no_file(boat, site, drive):
    site.files.update({"/page": b"<html></html>", "/page.html": b"<html></html>", "/empty": b""})
    site.extra = {path: [("Content-Type", "text/html; charset=utf-8")] for path in ("/page", "/page.html")}
    site.moved["/round"] = "/round"
    for path, message in {"/page": "opens a web page", "/round": "without an end", "/gone": "error 404"}.items():
        with pytest.raises(FerryError, match=message):
            boat.send(site.at + path)
    site.parts = False
    with pytest.raises(FerryError, match="empty"):
        boat.send(site.at + "/empty")
    with pytest.raises(FerryError, match="starts with http"):
        boat.send("ftp://example.com/file")
    assert boat.send(site.at + "/page.html").size == 13


def test_full_drive(boat, site, drive):
    site.files["/big.bin"] = DATA
    drive.quota = {"limit": "1000", "usage": "400"}
    with pytest.raises(FerryError, match="has only 600 left"):
        boat.send(site.at + "/big.bin")
    drive.quota = {"usage": "400"}  # an account without a limit
    assert boat.send(site.at + "/big.bin").size == len(DATA)


def test_upload_that_drive_forgot(boat, site, drive):
    site.files["/big.bin"] = DATA
    site.trouble = [(503, [], b"")] * 9
    with pytest.raises(FerryError, match="503"):
        boat.send(site.at + "/big.bin")
    drive.sessions.clear()
    site.trouble = []
    with pytest.raises(FerryError, match="has forgotten this upload. Send the link again to begin from the start"):
        boat.send(site.at + "/big.bin")
    assert arrived(drive, boat.send(site.at + "/big.bin")) == DATA
    assert len(boat.transfers()) == 1


def test_does_not_send_the_same_file_twice(boat, site, drive):
    site.files["/big.bin"] = DATA
    link = site.at + "/big.bin"
    file = boat.send(link)
    puts = len(drive.puts)
    assert boat.send(link, sha256=SHA).checked == "sha256"
    assert boat.send(link).id == file.id and len(drive.puts) == puts
    assert boat.send(link, name="copy").id != file.id
    assert boat.send(link, folder="other").id != file.id
    site.etag = '"two"'
    newer = boat.send(link)
    assert newer.id != file.id
    drive.files[newer.id]["trashed"] = True
    assert boat.send(link).id not in (file.id, newer.id)
    with pytest.raises(FerryError, match="the SHA256"):
        boat.send(link, sha256="0" * 64)


def test_folders(boat, site, drive):
    site.files["/a"] = DATA

    def path(file):
        names, parent = [], drive.files[file.id].get("parents")
        while parent:
            names.insert(0, drive.files[parent[0]]["name"])
            parent = drive.files[parent[0]].get("parents")
        return "/".join(names)

    assert path(boat.send(site.at + "/a", folder="models/gpt2")) == "Ferry/models/gpt2"
    assert path(boat.send(site.at + "/a", folder="/models/./../data/")) == "Ferry/models/data"
    assert path(boat.send(site.at + "/a", folder="ماڈل")) == "Ferry/ماڈل"
    assert sorted(file["name"] for file in drive.files.values() if "mimeType" in file) == ["Ferry", "data", "gpt2", "models", "ماڈل"]


def test_background(boat, google, site, drive):
    site.files.update({"/a": DATA, "/b": DATA})
    first = boat.start(site.at + "/a", sha256=SHA)
    second = boat.start(site.at + "/b", folder="x")
    assert (first.done, first.background, second.folder, drive.puts) == (False, True, "Ferry/x", [])
    drive.slow_checksums = 1
    assert google.tell("/minute") == "1"
    assert [(one.done, one.checked) for one in boat.transfers()] == [(True, "size"), (True, "pending")]
    assert google.tell("/minute") == "0"  # nothing is left to do, so the script does not run any more
    done = boat.transfers()[1]
    assert (done.checked, done.link) == ("sha256", f"https://drive.google.com/file/d/{boat.send(site.at + '/a').id}/view")
    assert boat.start(site.at + "/a").done


def test_background_with_trouble(boat, google, site, drive):
    site.files["/a"] = DATA
    boat.start(site.at + "/a")
    site.trouble = [(200, [("X-Emulate-Throw", "Service invoked too many times for one day: urlfetch.")], b"")] * 40
    for _ in range(40):  # tomorrow Google allows more, so Ferry does not give up
        assert google.tell("/minute") == "1"
    assert "for one day" in boat.transfers()[0].waiting

    site.trouble = [(503, [], b"")] * 40
    for _ in range(30):
        assert google.tell("/minute") == "1"
    assert (boat.transfers()[0].waiting, boat.transfers()[0].error) == ("the site answers with the error 503", None)
    assert google.tell("/minute") == "0"
    assert (boat.transfers()[0].waiting, boat.transfers()[0].error) == (None, "the site answers with the error 503")

    site.trouble = [(503, [], b"")]
    boat.start(site.at + "/a")
    assert google.tell("/minute") == "1"
    assert google.tell("/minute") == "0"
    assert boat.transfers()[0].done


def test_cancelled_while_a_part_is_on_its_way(boat, google, site):
    """The run that is at work notices it, and the transfer does not come back as a failed one."""
    site.files.update({"/a": DATA, "/b": DATA})

    def cancel_meanwhile(job):
        google.tell("/meanwhile", json.dumps({"key": KEY, "action": "cancel", "id": job.id}))

    first, second = boat.start(site.at + "/a"), boat.start(site.at + "/b")
    cancel_meanwhile(first)
    assert google.tell("/minute") == "0"
    assert [(one.id, one.done) for one in boat.transfers()] == [(second.id, True)]

    cancel_meanwhile(boat.start(site.at + "/a"))
    with pytest.raises(FerryError, match="somebody cancelled this transfer"):
        boat.send(site.at + "/a")
    assert [one.id for one in boat.transfers()] == [second.id]


def test_background_goes_on_after_the_limit_on_the_speed(boat, google, site, drive):
    site.files.update({"/a": DATA, "/b": DATA})
    boat.start(site.at + "/a")
    boat.start(site.at + "/b")
    drive.trouble = [(200, [("X-Emulate-Throw", "UrlFetch failed because too much upload bandwidth was used")], b"")] * 40
    for minute in range(40):
        assert google.tell("/minute") == "1"
        assert len(drive.puts) == minute + 1  # the limit is for all files, so the second one is not tried
    assert boat.transfers()[1].waiting == "Google allows no more speed right now"
    assert google.tell("/minute") == "0"
    assert drive.puts[-1] == (0, len(DATA) - 1)
    assert [(one.done, one.waiting) for one in boat.transfers()] == [(True, None)] * 2


def test_background_leaves_the_rest_for_tomorrow(boat, google, site):
    site.files.update({"/a": DATA, "/b": DATA})
    boat.start(site.at + "/a")
    boat.start(site.at + "/b")
    site.trouble, site.asked = [(200, [("X-Emulate-Throw", "Service invoked too many times for one day: urlfetch.")], b"")], []
    assert google.tell("/minute") == "1"
    assert {path for path, _ in site.asked} == {"/a"}
    assert google.tell("/minute") == "0"
    assert all(one.done for one in boat.transfers())


def test_tells_when_the_background_sleeps(boat, google, site):
    site.files.update({"/a": DATA, "/b": DATA})
    site.trouble = [(503, [], b"")] * 9
    with pytest.raises(FerryError, match="503"):
        boat.send(site.at + "/a")
    google.tell("/later", "50")
    assert boat.transfers()[0].waiting is None  # it does not run in the background
    assert boat.start(site.at + "/a").waiting is None
    google.tell("/later", "9")
    assert boat.transfers()[0].waiting is None
    google.tell("/later", "6")
    assert boat.start(site.at + "/b").waiting.startswith("Google has not started the script for 15 minutes. A free account")
    google.tell("/minute")
    assert [(one.done, one.waiting) for one in boat.transfers()] == [(True, None)] * 2


def test_background_with_a_wrong_checksum(boat, google, site):
    site.files["/a"] = DATA
    boat.start(site.at + "/a", md5="0" * 32)
    assert google.tell("/minute") == "0"
    assert "the MD5 of the file in the drive is" in boat.transfers()[0].error


def test_only_the_key_opens_the_script(google, boat, site, waits):
    stranger = Ferry(google.at + "/exec", "another key")
    for ask in (stranger.transfers, stranger.test, lambda: stranger.test(new_key="mine now")):
        with pytest.raises(FerryError, match="the script has another key") as refused:
            ask()
        assert refused.value.kind == "key"
    boat.test(new_key="a newer key")
    assert Ferry(google.at + "/exec", "a newer key").transfers() == []
    with pytest.raises(FerryError, match="another key"):
        boat.transfers()
    assert KEY not in google.tell("/store") and "a newer key" not in google.tell("/store")


def test_new_script_takes_a_key_only_from_setup(google):
    with pytest.raises(FerryError, match="another key"):
        Ferry(google.at + "/exec", KEY).transfers()
    Ferry(google.at + "/exec", KEY).test()
    assert Ferry(google.at + "/exec", KEY).transfers() == []


def test_wrong_addresses(google):
    with pytest.raises(FerryError, match="Who has access"):
        Ferry(google.at + "/login", KEY).test()
    with pytest.raises(FerryError, match="error 404"):
        Ferry(google.at + "/nothing", KEY).test()
    with pytest.raises(FerryError, match="no connection"):
        Ferry("http://127.0.0.1:9/exec", KEY).test()
