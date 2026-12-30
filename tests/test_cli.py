"""The ferry command, its settings and the links that it understands."""

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import KEY

import ferry
from ferry import FerryError, _links, cli, repo_files
from ferry._links import direct, is_repo

DATA = bytes(range(256)) * 2000
EXEC = "https://script.google.com/macros/s/AKfycb_x-1/exec"


def test_setup(home, monkeypatch, capsys):
    asked = []
    monkeypatch.setattr(ferry.Ferry, "_ask", lambda self, *ask, **more: asked.append((self._url, self._key, *ask, more)) or {"version": 1})
    monkeypatch.setattr("builtins.input", lambda _: f" {EXEC} ")
    assert cli.main(["setup"]) == 0
    assert str(home / "Ferry.gs") in capsys.readouterr().out
    assert "function doPost" in (home / "Ferry.gs").read_text("utf-8")
    saved = home / "config.json"
    first = json.loads(saved.read_text("utf-8"))
    assert first["url"] == EXEC and asked == [(EXEC, first["key"], "hello", {"next": None})]
    if os.name == "posix":
        assert saved.stat().st_mode & 0o777 == 0o600

    assert cli.main(["setup", "--url", EXEC]) == 0  # the key stays, so the script that is already there still works
    assert json.loads(saved.read_text("utf-8")) == first
    assert cli.main(["setup", "--new-key"]) == 0
    second = json.loads(saved.read_text("utf-8"))
    assert second["url"] == EXEC and second["key"] != first["key"]
    assert asked[-1] == (EXEC, first["key"], "hello", {"next": second["key"]})
    capsys.readouterr()

    assert cli.main(["setup", "--show"]) == 0
    line = capsys.readouterr().out.strip()
    assert line == f"{EXEC}#{second['key']}"
    monkeypatch.setenv("FERRY_HOME", str(home.parent / "another computer"))
    assert cli.main(["setup", "--show"]) == 0
    assert "Run `ferry setup` first" in capsys.readouterr().out
    for number, words in enumerate(([line], ["--url", line])):
        monkeypatch.setenv("FERRY_HOME", str(home.parent / str(number)))
        assert cli.main(["setup", *words]) == 0
        assert asked[-1] == (EXEC, second["key"], "hello", {"next": None})
        assert json.loads((home.parent / str(number) / "config.json").read_text("utf-8")) == second


@pytest.mark.parametrize("url", ["", "dropbox", "https://script.google.com/macros/s/x/dev", "https://evil.example/macros/s/x/exec", EXEC + "?a=1"])
def test_setup_sends_the_key_only_to_google(home, monkeypatch, capsys, url):
    monkeypatch.setattr(ferry.Ferry, "_ask", lambda *_, **__: pytest.fail("the key was sent"))
    monkeypatch.setattr("builtins.input", lambda _: url)
    for words in ["--url", url], [url]:
        assert cli.main(["setup", *words]) == 2
        assert "not the address of a web app" in capsys.readouterr().err


def test_as_a_module():
    """On Windows the folder of the commands is often not in the PATH, but Python is."""
    said = subprocess.run([sys.executable, "-m", "ferry", "--version"], capture_output=True, text=True, env={**os.environ, "PYTHONPATH": str(Path(ferry.__file__).parent.parent)})
    assert said.stdout == f"ferry {ferry.__version__} by Massna Ijaz\n"


def test_without_setup(home, capsys):
    assert cli.main(["list"]) == 2
    assert "Run `ferry setup` first" in capsys.readouterr().err


@pytest.fixture
def ready(home, boat):
    home.mkdir()
    (home / "config.json").write_text(json.dumps({"url": boat._url, "key": KEY}), "utf-8")


def test_send_list_and_cancel(ready, site, drive, capsys):
    assert cli.main(["list"]) == 0
    assert capsys.readouterr().out == "No transfers in the last week.\n"

    site.files.update({"/کشتی.zip": DATA, "/%DA%A9%D8%B4%D8%AA%DB%8C.zip": DATA, "/late.zip": DATA})
    assert cli.main(["send", site.at + "/%DA%A9%D8%B4%D8%AA%DB%8C.zip", "--header", "X-Token: a:b"]) == 0
    out = capsys.readouterr().out
    assert out.startswith("کشتی.zip, 500.0 KB\n  100%  500.0 KB  ")
    assert "کشتی.zip is in Google Drive, and its size is right. There was no checksum to compare.\nhttps://drive" in out
    assert site.seen[0]["X-Token"] == "a:b"

    site.trouble = [(503, [], b"")] * 9
    assert cli.main(["send", site.at + "/late.zip"]) == 2
    assert "send the same link again to go on" in capsys.readouterr().err
    assert cli.main(["list"]) == 0
    late, done = capsys.readouterr().out.splitlines()
    assert "  0%" in late and "done" in done
    assert cli.main(["cancel", late.split()[0]]) == 0
    assert capsys.readouterr().out == "Dropped late.zip.\n"
    assert cli.main(["cancel", "nothing"]) == 2
    assert cli.main(["send", site.at, "--header", "nonsense"]) == 2


@pytest.fixture
def repo(site, monkeypatch):
    """A model on Hugging Face with its list of files on two pages."""
    monkeypatch.setattr(_links, "HUGGING_FACE", site.at)
    listing, files = "/api/models/me/tiny-model/tree/main", {"config.json": b"{}", "onnx/big one.onnx": DATA, "model.bin": DATA * 2}
    entries = [{"type": "directory", "path": "onnx", "size": 0, "oid": "0"}, {"type": "file", "path": ".keep", "size": 0, "oid": "0"}]
    for path, data in files.items():
        lfs = {"lfs": {"oid": hashlib.sha256(data).hexdigest(), "size": len(data)}} if len(data) > 10 else {}
        entries.append({"type": "file", "path": path, "size": len(data), "oid": "0", **lfs})
        site.files["/me/tiny-model/resolve/main/" + path.replace(" ", "%20")] = data
    more = [("Link", f'<{site.at}{listing}?recursive=true&cursor=2>; rel="next"')]
    site.pages[f"{listing}?recursive=true"] = more, json.dumps(entries[:3]).encode()
    site.pages[f"{listing}?recursive=true&cursor=2"] = [], json.dumps(entries[3:]).encode()
    return "https://huggingface.co/me/tiny-model"


def test_repository(ready, repo, site, drive, capsys):
    files = repo_files(repo)
    assert [(file.name, file.folder, file.size) for file in files] == [
        (".keep", "tiny-model", 0), ("config.json", "tiny-model", 2),
        ("big one.onnx", "tiny-model/onnx", len(DATA)), ("model.bin", "tiny-model", 2 * len(DATA)),
    ]  # fmt: skip
    assert files[0].sha256 is None and files[2].sha256 == hashlib.sha256(DATA).hexdigest()
    assert [file.name for file in repo_files(repo, only="*.onnx")] == ["big one.onnx"]
    assert [file.name for file in repo_files(repo, only=["onnx/*", "config.json"])] == ["config.json", "big one.onnx"]

    site.trouble = [(404, [], b"")]
    assert cli.main(["send", repo, "--folder", "models"]) == 2
    out, err = capsys.readouterr()
    assert out.startswith(f"{repo}: 4 files, 1.5 MB\n  .keep is empty, so it stays behind\n")
    assert err == "ferry: config.json: the site has no file at this link (error 404)\n"
    assert out.count("is in Google Drive, and its SHA256 is right") == 2
    assert "\nmodels/tiny-model/onnx/big one.onnx, 500.0 KB\n" in out  # the folder, because a repository may have the same name twice
    assert cli.main(["send", repo, "--folder", "models"]) == 0  # sends only the one that is missing
    assert sum(file["name"] == "model.bin" for file in drive.files.values()) == 1
    names = {file["name"] for file in drive.files.values() if "mimeType" in file}
    assert names == {"Ferry", "models", "tiny-model", "onnx"}


def test_repository_in_the_background(ready, repo, google, site, capsys):
    assert cli.main(["send", repo, "-b", "--only", "*.bin", "--only", "*.onnx"]) == 0
    out = capsys.readouterr().out
    assert out.count("Google goes on with it") == 2 and "You can turn this computer off" in out
    google.tell("/minute")
    assert cli.main(["list"]) == 0
    assert capsys.readouterr().out.count("done") == 2
    assert cli.main(["send", repo, "-b", "--only", "*.bin"]) == 0
    assert "already in Google Drive" in capsys.readouterr().out
    assert cli.main(["send", repo, "-b", "--header", "Authorization: Bearer x"]) == 2
    assert "the script would have to save your header" in capsys.readouterr().err


def test_repository_that_is_private(ready, repo, site, capsys):
    site.need = "Bearer mine"
    assert cli.main(["send", repo]) == 2
    assert "does not show this repository (error 401)" in capsys.readouterr().err
    assert cli.main(["send", repo, "--only", "config.json", "--header", "Authorization: Bearer mine"]) == 0
    with pytest.raises(FerryError, match="opens a whole repository"):
        ferry.Ferry().send(repo)
    assert cli.main(["send", repo, "--name", "x", "--header", "Authorization: Bearer mine"]) == 2


@pytest.mark.parametrize(
    ("url", "answer"),
    [
        ("https://huggingface.co/a/b", True),
        ("https://huggingface.co/datasets/a/b/", True),
        ("https://hf.co/a/b/tree/main/x/y", True),
        ("https://huggingface.co/a/b/blob/main/x", False),
        ("https://huggingface.co/docs/hub", False),
        ("https://huggingface.co/datasets/squad", False),
        ("https://example.com/a/b", False),
    ],
)
def test_repository_pages(url, answer):
    assert is_repo(url) is answer


@pytest.mark.parametrize(
    ("page", "link", "name"),
    [
        ("https://huggingface.co/a/b/blob/main/x/m.bin", "https://huggingface.co/a/b/resolve/main/x/m.bin", None),
        ("https://huggingface.co/datasets/a/b/blob/main/d.csv", "https://huggingface.co/datasets/a/b/resolve/main/d.csv", None),
        ("https://huggingface.co/a/b/resolve/main/m.bin?download=true", "https://huggingface.co/a/b/resolve/main/m.bin?download=true", None),
        ("https://www.kaggle.com/datasets/a/b-c", "https://www.kaggle.com/api/v1/datasets/download/a/b-c", "b-c.zip"),
        ("https://www.kaggle.com/datasets/a/b-c/data", "https://www.kaggle.com/api/v1/datasets/download/a/b-c", "b-c.zip"),
        (" https://example.com/blob/x.zip ", "https://example.com/blob/x.zip", None),
        ("https://huggingface.co.evil.example/a/b/blob/main/x", "https://huggingface.co.evil.example/a/b/blob/main/x", None),
    ],
)
def test_links(page, link, name):
    assert direct(page) == (link, name)
