"""Signs in to Microsoft and opens uploads in OneDrive. The login stays on this computer.

The script at Google gets only the address of one upload, which is good for one file and needs no login.
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from urllib.parse import quote, urlencode

APP = os.environ.get("FERRY_MICROSOFT_APP", "")  # the public id of the app Ferry at Microsoft
LOGIN = "https://login.microsoftonline.com/common/oauth2/v2.0/"
DRIVE = "https://graph.microsoft.com/v1.0/me/drive/"
SCOPE = "Files.ReadWrite.AppFolder offline_access"  # only the folder Apps/Ferry


class OneDriveError(Exception):
    """What Microsoft says, and `code` as Microsoft calls it."""

    def __init__(self, message: str, code: str = "", status: int = 0):
        super().__init__(message)
        self.code, self.status = code, status


class OneDrive:
    def __init__(self, path: Path):
        self.path = path
        self.login = json.loads(path.read_text("utf-8")) if path.exists() else {}

    def sign_in(self, show: Callable[[str], object], save: Callable[[str], object]) -> None:
        """Shows an address and a code, and waits until somebody has typed the code there."""
        if not APP:
            raise OneDriveError("this version of Ferry is not registered at Microsoft yet")
        asked = self._post("devicecode", client_id=APP, scope=SCOPE)
        show(asked["message"])
        wait, end = int(asked.get("interval", 5)), time.monotonic() + int(asked["expires_in"])
        while time.monotonic() < end:
            time.sleep(wait)
            try:
                self._keep(self._post("token", client_id=APP, device_code=asked["device_code"], grant_type="urn:ietf:params:oauth:grant-type:device_code"))
                return save(json.dumps(self.login))
            except OneDriveError as error:
                if error.code == "slow_down":
                    wait += 5
                elif error.code != "authorization_pending":
                    raise
        raise OneDriveError("nobody typed the code in time")

    def open(self, name: str, folder: str, size: int) -> str:
        """Opens an upload in Apps/Ferry and returns its address."""
        parts = [*folder.split("/")[1:], name]  # the app folder is called Ferry already
        path = "/".join(quote(re.sub(r'["*:<>?\\|]', "_", part).strip()) for part in parts)
        item = {"@microsoft.graph.conflictBehavior": "rename", "fileSize": size}
        try:
            return self._graph(f"special/approot:/{path}:/createUploadSession", {"item": item})["uploadUrl"]
        except OneDriveError as error:
            if error.status == 507:
                raise OneDriveError(f"the file has {size} bytes, and your OneDrive has less space left", error.code, 507) from None
            if error.status != 400:
                raise
        del item["fileSize"]  # accounts of a company or a school do not know it
        return self._graph(f"special/approot:/{path}:/createUploadSession", {"item": item})["uploadUrl"]

    def has(self, file: str) -> bool:
        """True if the file is still in OneDrive."""
        try:
            return "deleted" not in self._graph(f"items/{quote(file)}")
        except OneDriveError as error:
            if error.status == 404:
                return False
            raise

    def _graph(self, path: str, body: dict | None = None) -> dict:
        if not self.login:
            raise OneDriveError("Ferry has no login for OneDrive yet. Run `ferry setup onedrive` first")
        if self.login["until"] < time.time() + 60:
            try:
                self._keep(self._post("token", client_id=APP, refresh_token=self.login["refresh"], grant_type="refresh_token", scope=SCOPE))
            except OneDriveError as error:
                if error.code == "invalid_grant":
                    raise OneDriveError("the login for OneDrive has ended. Run `ferry setup onedrive` again") from None
                raise
            self.path.write_text(json.dumps(self.login), "utf-8")
        data = None if body is None else json.dumps(body).encode()
        return _send(urllib.request.Request(DRIVE + path, data, {"Content-Type": "application/json", "Authorization": f"Bearer {self.login['access']}"}))

    def _post(self, path: str, **form: str) -> dict:
        return _send(urllib.request.Request(LOGIN + path, urlencode(form).encode()))

    def _keep(self, token: dict) -> None:
        refresh = token.get("refresh_token") or self.login["refresh"]
        self.login = {"access": token["access_token"], "refresh": refresh, "until": time.time() + int(token["expires_in"])}


def _send(request: urllib.request.Request) -> dict:
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        try:
            answer = json.load(error)
        except ValueError:
            answer = {}
        found = answer.get("error") or f"error {error.code}"  # the login says it in two fields, Graph in one object
        code, message = (found["code"], found["message"]) if isinstance(found, dict) else (found, answer.get("error_description", found))
        raise OneDriveError(f"Microsoft says: {message.splitlines()[0]}", code, error.code) from None
    except OSError as error:
        raise OneDriveError(f"no connection to Microsoft: {getattr(error, 'reason', error)}") from None
