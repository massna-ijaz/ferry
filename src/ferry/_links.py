"""Links that people copy from the address bar, turned into links of files."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from fnmatch import fnmatch
from urllib.parse import quote, unquote, urlsplit, urlunsplit

HUGGING_FACE = "https://huggingface.co"
_REPO = re.compile(r"/(datasets/|spaces/)?([\w.-]+)/([\w.-]+)(?:/tree/([^/]+)(/.*?)?)?/?")
_NO_OWNERS = {"api", "blog", "collections", "datasets", "docs", "learn", "models", "organizations", "papers", "posts", "settings", "spaces", "tasks"}


@dataclass(frozen=True)
class RepoFile:
    """A file in a Hugging Face repository. Give `link`, `folder` and `sha256` to `Ferry.send` or `Ferry.start`."""

    link: str
    name: str
    folder: str
    size: int
    sha256: str | None
    """Hugging Face knows it for large files only."""


def direct(url: str) -> tuple[str, str | None]:
    """The download link behind the page of a Hugging Face file or a Kaggle dataset, and a name if the link has none."""
    parts = urlsplit(url.strip())
    host = (parts.hostname or "").removeprefix("www.")
    if host in ("huggingface.co", "hf.co"):
        path = re.sub(r"^(/(?:datasets/|spaces/)?[^/]+/[^/]+)/blob/", r"\1/resolve/", parts.path)
        return urlunsplit(("https", "huggingface.co", path, parts.query, "")), None
    if host == "kaggle.com" and (page := re.match(r"/datasets/([\w-]+)/([\w-]+)/?(?:data)?$", parts.path)):
        return f"https://www.kaggle.com/api/v1/datasets/download/{page[1]}/{page[2]}", f"{page[2]}.zip"
    return url.strip(), None


def _repo(url: str) -> re.Match | None:
    parts = urlsplit(url.strip())
    if (parts.hostname or "").removeprefix("www.") not in ("huggingface.co", "hf.co"):
        return None
    found = _REPO.fullmatch(parts.path)
    return found if found and found[2] not in _NO_OWNERS else None


def is_repo(url: str) -> bool:
    """True for the page of a Hugging Face model, dataset or space, or of a folder in one."""
    return _repo(url) is not None


def repo_files(url: str, only: str | Iterable[str] | None = None, headers: Mapping[str, str] | None = None) -> list[RepoFile]:
    """The files of a Hugging Face model, dataset or space, or of a folder in one.

    `only` keeps the files that match a pattern such as "*.safetensors", or one of several.
    """
    found = _repo(url)
    if not found:
        raise ValueError(f"{url} is not the page of a Hugging Face repository")
    kind, owner, name, revision, folder = found.groups()
    kind, revision, folder = kind or "", revision or "main", unquote(folder or "").strip("/")
    patterns = [only] if isinstance(only, str) else list(only or ["*"])
    page = f"{HUGGING_FACE}/api/{kind or 'models/'}{owner}/{name}/tree/{revision}{'/' + quote(folder) if folder else ''}?recursive=true"
    files = []
    while page:
        with urllib.request.urlopen(urllib.request.Request(page, headers=dict(headers or {})), timeout=60) as response:
            entries = json.load(response)
            more = re.search(r'<([^>]+)>;\s*rel="next"', response.headers.get("Link") or "")
        page = more[1] if more and more[1].startswith(HUGGING_FACE + "/") else None
        for entry in entries:
            path = entry["path"]
            parent, _, base = path.rpartition("/")
            if entry["type"] == "file" and any(fnmatch(path, pattern) or fnmatch(base, pattern) for pattern in patterns):
                files.append(
                    RepoFile(
                        link=f"{HUGGING_FACE}/{kind}{owner}/{name}/resolve/{revision}/{quote(path)}",
                        name=base,
                        folder=f"{name}/{parent}".strip("/"),
                        size=entry["size"],
                        sha256=(entry.get("lfs") or {}).get("oid", "").removeprefix("sha256:") or None,
                    )
                )
    return files


def refused(error: urllib.error.HTTPError) -> str:
    """What to tell somebody whose repository Hugging Face does not show."""
    if error.code in (401, 403, 404):
        return f"Hugging Face does not show this repository (error {error.code}). If it is private or gated, add your token as a header"
    return f"Hugging Face answers with the error {error.code}"
