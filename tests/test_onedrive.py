"""Files that go to OneDrive: the login stays here, and Ferry.gs gets only the address of one upload."""

import hashlib
import json
import os
import random
import time

import pytest
from conftest import KEY, Microsoft

from ferry import FerryError, cli

STEP = Microsoft.STEP
DATA = random.Random(9).randbytes(4 * STEP + 77)
SHA = hashlib.sha256(DATA).hexdigest()


@pytest.fixture
def ready(home, boat, microsoft, capsys):
    """Both logins are done."""
    home.mkdir()
    (home / "config.json").write_text(json.dumps({"url": boat._url, "key": KEY}), "utf-8")
    assert cli.main(["setup", "onedrive"]) == 0
    capsys.readouterr()
    return boat


def test_sign_in(home, microsoft, waits, capsys):
    microsoft.login = ["authorization_pending", "slow_down", "authorization_pending"]
    assert cli.main(["setup", "onedrive"]) == 0
    assert "Open https://microsoft.com/devicelogin, code ABC\nOneDrive is ready" in capsys.readouterr().out
    assert waits == [5, 5, 10, 10]
    saved = json.loads((home / "onedrive.json").read_text("utf-8"))
    assert (saved["access"], saved["refresh"]) == ("access-2", "refresh-2")
    if os.name == "posix":
        assert (home / "onedrive.json").stat().st_mode & 0o777 == 0o600

    microsoft.login = ["authorization_declined"]
    assert cli.main(["setup", "onedrive"]) == 2
    assert capsys.readouterr().err == "ferry: Microsoft says: AADSTS1: Not now.\n"


def test_moves_a_file(ready, site, drive, google, microsoft):
    site.files["/big.bin"] = DATA
    file = ready.send(site.at + "/big.bin", to="onedrive", folder="models/a b", sha256=SHA, part=2 * STEP + 5)
    there = microsoft.files[file.id]
    assert (there["path"], there["sha256"]) == ("models/a b/big.bin", SHA)
    assert (file.name, file.size, file.checked, file.link) == ("big.bin", len(DATA), "size", there["webUrl"])
    assert microsoft.puts == [(0, 2 * STEP - 1), (2 * STEP, 4 * STEP - 1), (4 * STEP, len(DATA) - 1)]
    assert microsoft.opened == [{"@microsoft.graph.conflictBehavior": "rename", "fileSize": len(DATA)}]
    assert drive.files == {}
    store = google.tell("/store")
    assert "access-" not in store and "refresh-" not in store


def test_largest_part(ready, site, microsoft):
    site.files["/large"] = bytes(50 * 1024 * 1024)
    ready.send(site.at + "/large", to="onedrive", part=10**9)
    assert microsoft.puts[0] == (0, 153 * STEP - 1)  # just under the 48 MB that Apps Script can handle


def test_goes_on_where_it_stopped(ready, site, microsoft):
    site.files["/big.bin"] = DATA
    site.trouble = [(206, [("Content-Range", f"bytes 0-{STEP - 1}/{len(DATA)}"), ("ETag", '"one"')], DATA[:STEP])] + [(503, [], b"")] * 9
    with pytest.raises(FerryError, match="What has arrived is kept"):
        ready.send(site.at + "/big.bin", to="onedrive", part=STEP)
    site.trouble, microsoft.puts = [], []
    file = ready.send(site.at + "/big.bin", to="onedrive")
    assert microsoft.files[file.id]["sha256"] == SHA
    assert microsoft.puts == [(STEP, len(DATA) - 1)]
    assert len(microsoft.opened) == 1


def test_errors_of_onedrive(ready, site, microsoft, waits):
    site.files["/a"] = DATA
    microsoft.trouble = [(503, [], b""), (416, [], b"{}"), (429, [], b"slow down")]
    assert microsoft.files[ready.send(site.at + "/a", to="onedrive").id]["sha256"] == SHA
    assert waits[-3:] == [5, 10, 20]
    microsoft.space = 10
    with pytest.raises(FerryError, match="your OneDrive has less space left") as full:
        ready.send(site.at + "/a", to="onedrive", name="b")
    assert full.value.kind == "drive"


def test_same_link_again(ready, site, drive, microsoft):
    site.files["/a"] = DATA
    link = site.at + "/a"
    file = ready.send(link, to="onedrive")
    assert ready.send(link, to="onedrive") == file and len(microsoft.files) == 1
    assert ready.send(link).link.startswith("https://drive.google.com/")  # the other drive gets its own copy
    del microsoft.files[file.id]
    assert ready.send(link, to="onedrive").id in microsoft.files
    assert len([one for one in ready.transfers() if one.to == "onedrive"]) == 1


def test_background(ready, site, google, microsoft, capsys):
    site.files["/a"] = DATA
    assert cli.main(["send", "-b", "--to", "onedrive", site.at + "/a"]) == 0
    assert google.tell("/minute") == "0"
    assert next(iter(microsoft.files.values()))["sha256"] == SHA
    assert cli.main(["list"]) == 0
    assert "OneDrive      a" in capsys.readouterr().out


def test_login_that_ends(ready, home, site, microsoft):
    site.files["/a"] = site.files["/b"] = DATA
    path = home / "onedrive.json"
    old = json.loads(path.read_text("utf-8"))
    path.write_text(json.dumps({**old, "until": time.time()}), "utf-8")
    ready.send(site.at + "/a", to="onedrive")
    assert json.loads(path.read_text("utf-8"))["refresh"] == "refresh-3"
    path.write_text(json.dumps({**old, "until": 0}), "utf-8")
    with pytest.raises(FerryError, match="Run `ferry setup onedrive` again"):
        ready.send(site.at + "/b", to="onedrive")
    path.unlink()
    with pytest.raises(FerryError, match="Run `ferry setup onedrive` first"):
        ready.send(site.at + "/b", to="onedrive")


def test_account_of_a_company(ready, site, microsoft):
    site.files["/a"], microsoft.personal = DATA, False
    assert microsoft.files[ready.send(site.at + "/a", to="onedrive").id]["sha256"] == SHA


def test_names_that_onedrive_refuses(ready, site, microsoft):
    site.files["/a"] = DATA
    file = ready.send(site.at + "/a", to="onedrive", name='what? "50%" #1.zip', folder="100%/ایک #2")
    assert microsoft.files[file.id]["path"] == "100_/ایک #2/what_ _50__ #1.zip"


def test_other_drives(ready, site):
    with pytest.raises(ValueError, match="google or onedrive, not to dropbox"):
        ready.send(site.at + "/a", to="dropbox")
