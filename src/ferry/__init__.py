"""Ferry moves files from links to Google Drive without downloading them to your computer.

    from ferry import Ferry

    file = Ferry().send("https://example.com/large.zip")
    print(file.link)

By Massna Ijaz, https://massnaijaz.xyz
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass, fields
from pathlib import Path

from . import _onedrive
from ._links import RepoFile, direct, is_repo, repo_files
from ._onedrive import OneDrive, OneDriveError

__version__ = "0.1.0"
__all__ = ["Ferry", "FerryError", "File", "RepoFile", "Transfer", "repo_files"]

MB = 1024 * 1024
SCRIPT_VERSION = 1
TRIES = 8  # failures in a row without a new byte in the drive, a quarter of an hour or more


class FerryError(Exception):
    """The file could not be moved. The message says why.

    `kind` is "source" (the site with the file), "drive" (Google Drive), "checksum", "quota" (Google's daily limit), "bandwidth"
    (Google's limit on the speed), "retry" (no luck after several tries), "key", "script" or "unknown" (no such transfer).
    """

    def __init__(self, message: str, kind: str = "script"):
        super().__init__(message)
        self.kind = kind


@dataclass(frozen=True)
class File:
    """A file that has arrived."""

    id: str
    name: str
    size: int
    link: str
    sha256: str | None
    md5: str | None
    checked: str
    """What was compared: "sha256" or "md5", or only "size" if there was no checksum to compare."""


@dataclass(frozen=True)
class Transfer:
    """A file on its way, or one that arrived in the last week."""

    id: str
    name: str
    folder: str
    url: str
    to: str
    size: int
    sent: int
    done: bool
    checked: str | None
    link: str | None
    seconds: int
    """How long it took, or how long ago it began."""
    background: bool
    waiting: str | None
    """Why Ferry is waiting before the next try, or None."""
    error: str | None
    """Why a transfer in the background stopped, or None."""


class Ferry:
    """Talks to your Ferry script. `ferry setup` saves its address and key, so `Ferry()` is enough afterwards."""

    def __init__(self, url: str | None = None, key: str | None = None):
        if not (url and key):
            url, key = _saved()
        self._url, self._key = url, key

    def send(
        self,
        url: str,
        *,
        to: str = "google",
        name: str | None = None,
        folder: str | None = None,
        sha256: str | None = None,
        md5: str | None = None,
        headers: Mapping[str, str] | None = None,
        progress: Callable[[Transfer], object] | None = None,
        part: int = 48 * MB,
    ) -> File:
        """Moves the file at `url` to the folder "Ferry" in your drive and waits until it is there.

        If it stops halfway, call it again with the same link and it goes on from there. If the file has already
        arrived, you get it back and nothing is sent twice. `folder` is a path inside the folder "Ferry". `headers` go
        to the site with the file, for example a token, and are never saved.
        """
        headers = dict(headers or {})
        job = self._start(url, to, name, folder, sha256, md5, headers, background=False)
        show = progress or (lambda _: None)
        show(_transfer(job))
        failures = polls = 0
        while not job["done"] or (job["checked"] == "pending" and polls < 10):
            if job["done"]:  # Google Drive is still working out the checksum
                polls += 1
                time.sleep(3)
            try:
                now = self._ask("work", id=job["id"], headers=headers, part=part, seconds=60)
            except FerryError as error:
                if error.kind not in ("retry", "bandwidth"):
                    raise
                failures += 1
                if failures > TRIES:
                    raise FerryError(f"{error}. What has arrived is kept: send the same link again to go on", error.kind) from None
                show(_transfer({**job, "waiting": str(error)}))
                time.sleep(min(300, (30 if error.kind == "bandwidth" else 5) * 2 ** (failures - 1)))
                continue
            if now.get("busy"):  # the script moves one file at a time, and it may be this one in the background
                time.sleep(10)
            if now["sent"] > job["sent"]:
                failures = 0
            job = now
            show(_transfer(job))
        file, checked = job["file"], "size" if job["checked"] == "pending" else job["checked"]
        return File(file["id"], file["name"], job["size"], job["link"], file["sha256"], file["md5"], checked)

    def start(
        self,
        url: str,
        *,
        to: str = "google",
        name: str | None = None,
        folder: str | None = None,
        sha256: str | None = None,
        md5: str | None = None,
    ) -> Transfer:
        """Begins the same transfer and returns at once. Google goes on with it, also when your computer is off.

        `transfers()` shows how far it is. There are no `headers` here, because the script would have to save them.
        """
        return _transfer(self._start(url, to, name, folder, sha256, md5, {}, background=True))

    def transfers(self) -> list[Transfer]:
        """The transfers of the last week, the newest first."""
        return [_transfer(job) for job in self._ask("list")["transfers"]]

    def cancel(self, transfer_id: str) -> Transfer:
        """Drops an unfinished transfer. A file that has arrived stays in your drive."""
        return _transfer(self._ask("cancel", id=transfer_id))

    def test(self, new_key: str | None = None) -> None:
        """Raises FerryError if the script does not answer or belongs to another version.

        A new script takes the key of the first test and refuses all others. `new_key` replaces it.
        """
        if self._ask("hello", next=new_key)["version"] != SCRIPT_VERSION:
            raise FerryError("the script in your Google account is from another version of Ferry. Run `ferry setup` again")

    def _start(self, url, to, name, folder, sha256, md5, headers, background) -> dict:
        if to not in drives():
            raise ValueError(f"Ferry can send files to {' or '.join(drives())}, not to {to}")
        if is_repo(url):
            raise FerryError("this link opens a whole repository. Send its files one by one with repo_files(), or use `ferry send`", "source")
        link, better = direct(url)
        ask = {"url": link, "to": to, "name": name or better, "folder": folder, "sha256": sha256, "md5": md5, "headers": headers, "background": background}
        job = self._ask("start", **ask)
        if to == "onedrive":
            try:
                drive = OneDrive(home() / "onedrive.json")
                if job.get("done") and not drive.has(job["file"]["id"]):  # somebody deleted the file, so send it again
                    self._ask("cancel", id=job["id"])
                    job = self._ask("start", **ask)
                if "opens" in job:
                    job = self._ask("start", **ask, session=drive.open(**job["opens"]))
            except OneDriveError as error:
                raise FerryError(str(error), "drive") from None
        return job

    def _ask(self, action: str, **more: object) -> dict:
        body = json.dumps({"key": self._key, "action": action, **more}).encode()
        request = urllib.request.Request(self._url, body, {"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=400) as response:  # a script may run for 6 minutes
                text = response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as error:
            if error.code == 429 or error.code >= 500:
                raise FerryError(f"Google answers with the error {error.code}", "retry") from None
            raise FerryError(f"there is no script at the address you gave to `ferry setup` (error {error.code})") from None
        except OSError as error:
            raise FerryError(f"no connection to your script: {getattr(error, 'reason', error)}", "retry") from None
        try:
            answer = json.loads(text)
        except ValueError:
            raise FerryError(
                "Google showed a page instead of the answer of the script. In the deployment, "
                "“Execute as” has to be “Me” and “Who has access” has to be “Anyone”"
            ) from None
        if "kind" in answer:
            hint = (
                ". Run `ferry setup --show` on the computer where Ferry works, and give that line to `ferry setup` here. If it is "
                "lost, delete the script property “key” in the Project Settings of your script and run `ferry setup` again"
            )
            raise FerryError(answer["error"] + (hint if answer["kind"] == "key" else ""), answer["kind"])
        return answer


def drives() -> tuple[str, ...]:
    """The drives that `to` can name. OneDrive is ready in the code, but waits for the registration of Ferry at Microsoft."""
    return ("google", "onedrive") if _onedrive.APP else ("google",)


def home() -> Path:
    """The folder with your address, your key and the script."""
    return Path(os.environ.get("FERRY_HOME") or Path.home() / ".ferry").expanduser()


def script() -> dict[str, str]:
    """The two files of the script for your Google account."""
    return {name: (Path(__file__).parent / name).read_text("utf-8") for name in ("Ferry.gs", "appsscript.json")}


def _saved() -> tuple[str, str]:
    try:
        config = json.loads((home() / "config.json").read_text("utf-8"))
        return config["url"], config["key"]
    except (OSError, ValueError, KeyError):
        raise FerryError("Ferry does not know your script yet. Run `ferry setup` first") from None


def _transfer(job: dict) -> Transfer:
    return Transfer(**{field.name: job[field.name] for field in fields(Transfer)})
