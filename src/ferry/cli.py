"""The ferry command."""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import secrets
import sys
import time
import urllib.error

from . import DRIVES, MB, Ferry, FerryError, Transfer, __version__, home, repo_files, script
from ._links import is_repo, refused
from ._onedrive import OneDrive, OneDriveError

NAMES = {"google": "Google Drive", "onedrive": "OneDrive"}
STEPS = """\
Ferry needs a small script in your own Google account. You do this once:

  1. Open https://script.google.com/create
  2. Replace everything in Code.gs with the text of
     {folder}{sep}Ferry.gs
  3. In Project Settings, turn on “Show "appsscript.json" manifest file in editor”.
     Replace everything in appsscript.json with the text of
     {folder}{sep}appsscript.json
  4. Save, and choose Deploy > New deployment > Deploy. It already says: Web app, Me, Anyone.
     Google asks for your permission. The script may use only the files that it creates itself.
  5. Copy the web app URL. It ends with /exec.
"""


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="ferry", description="Move files from links to Google Drive or OneDrive without downloading them.")
    parser.add_argument("--version", action="version", version=f"ferry {__version__} by Massna Ijaz")
    commands = parser.add_subparsers(dest="command", required=True)
    setup = commands.add_parser("setup", help="connect Ferry to your Google account, or OneDrive to Ferry")
    setup.add_argument("what", nargs="?", default="google", help="google (the default, and OneDrive needs it too), onedrive, or the line that connects another computer")
    setup.add_argument("--url", help="the web app URL or that line, so that Ferry does not ask")
    setup.add_argument("--show", action="store_true", help="print a line that connects another computer or the Chrome extension")
    setup.add_argument("--new-key", action="store_true", help="make a new key, so that the old one stops working")
    send = commands.add_parser("send", help="move files to your drive, or go on with some that stopped")
    send.add_argument("link", nargs="+", help="the link of a file, or the page of a Hugging Face repository or Kaggle dataset")
    send.add_argument("--to", choices=DRIVES, default="google", help="the drive that gets the files (default: google)")
    send.add_argument("-b", "--background", action="store_true", help="let Google finish alone, also when this computer is off")
    send.add_argument("--only", action="append", metavar="PATTERN", help="which files of a repository, for example '*.safetensors'")
    send.add_argument("--folder", help="a folder inside the folder Ferry in your drive")
    send.add_argument("--name", help="the name of the file in your drive")
    send.add_argument("--sha256", help="the checksum that the file must have")
    send.add_argument("--md5", help="the checksum that the file must have")
    send.add_argument("--header", action="append", default=[], metavar="'NAME: VALUE'", help="sent to the site with the file, for example a token")
    commands.add_parser("list", help="show the transfers of the last week")
    cancel = commands.add_parser("cancel", help="drop an unfinished transfer")
    cancel.add_argument("id")
    args = parser.parse_args(argv)

    if isinstance(sys.stdout, io.TextIOWrapper):  # Windows sends text to files and pipes without Urdu or emoji
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        return {"setup": _setup, "send": _send, "list": _list, "cancel": _cancel}[args.command](args)
    except urllib.error.HTTPError as error:
        print(f"ferry: {refused(error)}", file=sys.stderr)
    except BrokenPipeError:  # somebody wanted only the first lines, as in `ferry list | head`
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        return 0
    except (FerryError, OneDriveError, OSError, ValueError) as error:
        print(f"ferry: {error}", file=sys.stderr)
    except KeyboardInterrupt:
        print("\nStopped. Send the same link again to go on.", file=sys.stderr)
        return 130
    return 2


def _send(args: argparse.Namespace) -> int:
    headers = {}
    for header in args.header:
        name, colon, value = header.partition(":")
        if not colon:
            raise ValueError(f"write the header as 'Name: value', not {name!r}")
        headers[name.strip()] = value.strip()
    if headers and args.background:
        raise ValueError("--background does not work with --header, because the script would have to save your header")
    files = []
    for link in args.link:
        if is_repo(link):
            found = repo_files(link, args.only, headers)
            print(f"{link}: {len(found)} file{'s' * (len(found) != 1)}, {_size(sum(file.size for file in found))}")
            for file in found:
                if not file.size:
                    print(f"  {file.name} is empty, so it stays behind")
            files += [
                {"url": file.link, "name": file.name, "folder": "/".join(filter(None, (args.folder, file.folder))), "sha256": file.sha256}
                for file in found
                if file.size
            ]
        else:
            files.append({"url": link, "name": args.name, "folder": args.folder, "sha256": args.sha256, "md5": args.md5})
    if len(files) != 1 and (args.name or args.sha256 or args.md5):
        raise ValueError("--name, --sha256 and --md5 are for one file, and these are more")
    ferry, failed = Ferry(), 0
    for file in files:
        try:
            if args.background:
                job = ferry.start(**file, to=args.to)
                print(f"{job.id}  {job.name}, {_size(job.size)}: " + (f"already in {NAMES[args.to]}" if job.done else "Google goes on with it"))
                continue
            done = ferry.send(**file, to=args.to, headers=headers, progress=_Lines())
            missing = "OneDrive gives no checksum to compare" if args.to == "onedrive" else "There was no checksum to compare"
            proof = f"its size is right. {missing}" if done.checked == "size" else f"its {done.checked.upper()} is right"
            print(f"{done.name} is in {NAMES[args.to]}, and {proof}.\n{done.link}")
        except FerryError as error:
            if len(files) == 1 or error.kind in ("key", "script", "quota"):
                raise
            print(f"ferry: {file['name'] or file['url']}: {error}", file=sys.stderr)
            failed += 1
    if args.background and files:
        print("You can turn this computer off. `ferry list` shows how far they are.")
    return 2 if failed else 0


def _list(args: argparse.Namespace) -> int:
    transfers = Ferry().transfers()
    for one in transfers:
        state = "stopped" if one.error else "done" if one.done else f"{100 * one.sent // one.size}%"
        print(f"{one.id}  {state:>7}  {_size(one.size):>9}  {one.seconds // 60:>4} min  {NAMES[one.to]:<12}  {one.name}")
        if one.error or one.waiting:
            print(f"{'':10}{one.error or 'waiting: ' + one.waiting}")
    if not transfers:
        print("No transfers in the last week.")
    return 0


def _cancel(args: argparse.Namespace) -> int:
    print(f"Dropped {Ferry().cancel(args.id).name}.")
    return 0


def _setup(args: argparse.Namespace) -> int:
    folder, config = home(), {}
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    if args.what == "onedrive":
        OneDrive(folder / "onedrive.json").sign_in(show=lambda text: print(text, flush=True), save=lambda text: _write(folder / "onedrive.json", text))
        print("OneDrive is ready. Try: ferry send --to onedrive LINK")
        return 0
    path = folder / "config.json"
    if path.exists():
        config = json.loads(path.read_text("utf-8"))
    if args.show:
        print(f"{config['url']}#{config['key']}" if "url" in config else "Ferry does not know your script yet. Run `ferry setup` first")
        return 0
    if args.new_key:
        fresh = secrets.token_urlsafe(32)
        Ferry().test(new_key=fresh)
        _write(path, json.dumps({**config, "key": fresh}))
        print("Ferry has a new key. The old one does not work any more.")
        return 0
    for name, text in script().items():
        (folder / name).write_text(text, "utf-8")
    url = args.url if args.what == "google" else args.what
    if url is None:
        print(STEPS.format(folder=folder, sep=os.sep))
        url = input("Web app URL: ")
    url, _, key = url.strip().partition("#")
    config["key"] = key or config.get("key") or secrets.token_urlsafe(32)
    if not re.fullmatch(r"https://script\.google\.com/(a/)?macros/([\w.-]+/)?s/[\w-]+/exec", url):
        raise ValueError(f"{url!r} is not the address of a web app. It looks like https://script.google.com/macros/s/.../exec")
    _write(path, json.dumps(config))  # the script may take this key for good, so it must not get lost
    Ferry(url, config["key"]).test()
    _write(path, json.dumps({**config, "url": url}))
    print("Ferry is ready. Try: ferry send LINK")
    return 0


def _write(path: os.PathLike, text: str) -> None:
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as file:
        file.write(text)


class _Lines:
    """Prints one line for each report."""

    def __init__(self):
        self.began = None

    def __call__(self, now: Transfer) -> None:
        if self.began is None:
            self.began = time.monotonic(), now.sent
            print(f"{'/'.join([*now.folder.split('/')[1:], now.name])}, {_size(now.size)}" + (f", going on from {_size(now.sent)}" if 0 < now.sent < now.size else ""), flush=True)
        elif now.waiting:
            print(f"  waiting: {now.waiting}", flush=True)
        else:
            speed = (now.sent - self.began[1]) / max(time.monotonic() - self.began[0], 0.001)
            print(f"  {100 * now.sent // now.size:>3}%  {_size(now.sent)}  {speed / MB:.1f} MB/s", flush=True)


def _size(count: int) -> str:
    return f"{count / 1024 / MB:.2f} GB" if count >= 1024 * MB else f"{count / MB:.1f} MB" if count >= MB else f"{count / 1024:.1f} KB"


if __name__ == "__main__":
    sys.exit(main())
