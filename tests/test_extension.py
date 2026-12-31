"""The Chrome extension in a real Chrome: a link is clicked, the window asks, and the file goes where somebody wants it."""

import hashlib
import json
import os
import random
import shutil
import subprocess
import time
from pathlib import Path

import pytest
from conftest import KEY

DATA = random.Random(5).randbytes(1_500_000)
SHA = hashlib.sha256(DATA).hexdigest()
HERE = Path(__file__).parent
EXTENSION = HERE.parent / "extension"
in_parts = pytest.mark.parametrize("chrome", [("everywhere",)], indirect=True, ids=["in parts"])  # the browser lets Ferry fetch from all sites


class Chrome:
    def __init__(self, program: str, origin: str, *more: str):
        self.process = subprocess.Popen(
            ["node", HERE / "extension.mjs", program, EXTENSION, origin, *more], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8"
        )
        assert self.process.stdout.readline() == "ready\n"
        self.folder = Path(self.step("downloads"))

    def step(self, step: str, part: str = "", code: str = "", **more):
        self.process.stdin.write(json.dumps({"step": step, "part": part, "code": code, **more}) + "\n")
        self.process.stdin.flush()
        answer = json.loads(self.process.stdout.readline())
        assert "error" not in answer, answer["error"]
        return answer["value"]

    def store(self, **values):
        self.step("run", "background.js", f"await chrome.storage.local.set({json.dumps(values)})")

    def click(self, link: str):
        """Clicks a link on a page of the site."""
        page = link.rpartition("/")[0] + "/page"
        self.step("open", url=page)
        self.step("wait", page, f"return document.readyState === 'complete' && location.href === {json.dumps(page)}")
        self.step("run", page, f"const a = document.createElement('a'); a.href = {json.dumps(link)}; document.body.append(a); a.click()")

    def choose(self, to: str):
        self.step("wait", "ask.html", f"const b = document.querySelector('[data-to={to}]'); return b && !b.disabled")
        self.step("run", "ask.html", f"setTimeout(() => document.querySelector('[data-to={to}]').click())")

    def says(self, text: str):
        self.step("wait", "ask.html", f"return document.getElementById('say').textContent.includes({json.dumps(text)})")

    def items(self) -> list:
        return self.step("run", "background.js", "return (await chrome.downloads.search({})).map(({ state, filename, paused }) => ({ state, filename, paused }))")

    def saved(self, name: str) -> bytes:
        self.step("wait", "background.js", "return (await chrome.downloads.search({ state: 'complete' })).length > 0")
        return (self.folder / name).read_bytes()


@pytest.fixture
def chrome(site, request):
    program = os.environ.get("FERRY_CHROME")
    if not program and (program := shutil.which("google-chrome") or shutil.which("chromium")):
        version = subprocess.run([program, "--version"], capture_output=True, text=True).stdout
        program = program if "for Testing" in version or "Chromium" in version else None
    if not program or not shutil.which("node"):
        pytest.skip("this test needs Node.js and Chrome for Testing, because the usual Chrome loads no extension from a script")
    chrome = Chrome(program, f"http://files.example:{site.port}", *getattr(request, "param", ()))
    chrome.store(fast=hasattr(request, "param"))
    yield chrome
    complaints = chrome.step("complaints")
    chrome.process.stdin.close()
    chrome.process.wait(10)
    assert complaints == []


@pytest.fixture
def link(site):
    site.pages["/page"] = [("Content-Type", "text/html")], b"<!doctype html><title>Files</title><body>"
    site.files["/big.zip"] = DATA
    site.extra["/big.zip"] = [("Content-Type", "application/zip"), ("Content-Disposition", 'attachment; filename="big.zip"')]
    return f"http://files.example:{site.port}/big.zip"


@pytest.fixture
def ready(chrome, boat):
    chrome.store(url=boat._url, key=KEY)
    return chrome


def connect(chrome, to: str, says: str):
    """Presses the button of a drive in the settings, and waits until the text beside it says so."""
    chrome.step("run", "background.js", "chrome.runtime.openOptionsPage()")
    chrome.step("wait", "setup.html", "return !!document.getElementById('version')?.textContent")  # its buttons work now
    chrome.step("run", "setup.html", f"document.querySelector('#{to} button').click()")
    chrome.step("wait", "setup.html", f"return document.querySelector('#{to} .about').textContent.includes({json.dumps(says)})")


OPTIONS = "return [...document.querySelectorAll('.places > *')].filter((one) => one.checkVisibility()).map((one) => one.textContent)"


def test_does_not_ask_before_it_is_connected(chrome, link):
    chrome.click(link)
    assert chrome.saved("big.zip") == DATA


def test_google_drive(ready, link, google, drive, boat):
    ready.click(link)
    ready.step("wait", "ask.html", "return document.getElementById('file').textContent === 'big.zip from files.example'")
    assert ready.step("run", "ask.html", OPTIONS) == ["This computer1Uses your internet connection, as always", "Google Drive2Google fetches it, so your connection stays free"]
    assert ready.step("run", "ask.html", "return document.getElementById('crate').textContent") == "1.43 MB"
    assert ready.items()[0]["paused"]
    ready.choose("google")
    ready.says("On its way to Google Drive")
    assert ready.items() == [] and ready.step("files") == []
    assert ready.step("run", "background.js", "return chrome.action.getBadgeText({})") == "1"
    google.tell("/minute")
    (one,) = boat.transfers()
    assert (one.name, one.done, one.to) == ("big.zip", True, "google")
    assert hashlib.sha256(next(file["data"] for file in drive.files.values() if file["name"] == "big.zip")).hexdigest() == SHA
    ready.step("run", "background.js", "chrome.alarms.create('look', { when: Date.now() })")
    ready.step("wait", "background.js", "return Object.keys(await chrome.notifications.getAll()).length === 1", time=40000)
    assert ready.step("run", "background.js", "return chrome.action.getBadgeText({})") == ""


def test_this_computer(ready, link, drive):
    ready.click(link)
    ready.choose("computer")
    ready.step("gone", "ask.html")
    assert ready.saved("big.zip") == DATA
    assert drive.files == {}


def test_closed_window_means_this_computer(ready, link):
    ready.click(link)
    ready.step("wait", "ask.html", "return document.getElementById('file').textContent !== ''")
    ready.step("run", "ask.html", "setTimeout(close)")
    assert ready.saved("big.zip") == DATA


def test_two_downloads_at_once(ready, link, site, boat):
    site.files["/c.zip"] = DATA
    ready.click(link)
    ready.step("wait", "ask.html#1", "return document.getElementById('file').textContent.startsWith('big.zip')")
    ready.click(link.replace("big.zip", "c.zip"))
    ready.step("wait", "ask.html#2", "return document.getElementById('file').textContent.startsWith('c.zip')")
    for number in (1, 2):
        ready.step("run", f"ask.html#{number}", "setTimeout(() => document.querySelector('[data-to=google]').click())")
        ready.step("wait", f"ask.html#{number}", "return document.getElementById('say').textContent.startsWith('On its way')")
    assert sorted(one.name for one in boat.transfers()) == ["big.zip", "c.zip"]


def test_answer_after_a_minute(ready, link, site, boat):
    """Chrome waits only 15 seconds for an extension. Then it saves a small file that is there already, and a large one stays paused."""
    site.files["/large.zip"] = large = DATA * 200
    ready.click(link)
    ready.step("wait", "background.js", "return (await chrome.downloads.search({ state: 'complete' })).length === 1", time=25000)
    ready.choose("google")
    ready.says("On its way to Google Drive")
    assert ready.items() == [] and ready.step("files") == []
    ready.step("gone", "ask.html")

    site.speed = 60_000_000  # 5 seconds for the large file
    for to in ("google", "computer"):
        ready.click(link.replace("big", "large"))
        ready.step("wait", "ask.html", "return document.getElementById('file').textContent !== ''")
        ready.step("run", "background.js", "await new Promise((done) => setTimeout(done, 17000))")
        assert [(item["state"], item["paused"]) for item in ready.items()] == [("in_progress", True)]
        ready.choose(to)
        ready.step("gone", "ask.html")
        assert [one.name for one in boat.transfers()] == ["large.zip", "big.zip"]
    assert ready.saved("large.zip") == large and ready.step("files") == ["large.zip"]


def test_file_that_needs_a_login(ready, link, site, boat):
    ready.click(link)
    ready.step("wait", "ask.html", "return document.getElementById('file').textContent !== ''")
    site.need = "a login"  # the browser has its answer already, but Google gets none
    ready.choose("google")
    ready.says("This did not work: the site refuses the link (error 401)")
    ready.choose("computer")
    assert ready.saved("big.zip") == DATA
    assert boat.transfers() == []


def test_site_that_gives_google_another_file(ready, link, site, boat):
    ready.click(link)
    ready.step("wait", "ask.html", "return document.getElementById('file').textContent !== ''")
    site.files["/big.zip"] = b"Please sign in first."
    ready.choose("google")
    ready.says("the site gives this file only to your browser")
    ready.choose("computer")
    assert ready.saved("big.zip") == DATA
    assert boat.transfers() == []


@pytest.mark.parametrize(("packs", "tells"), [(False, False), (True, True), (True, False)])
def test_site_that_does_not_tell_the_size(ready, link, site, google, drive, packs, tells):
    """GitHub sends its zip files like this, and Hugging Face its text files."""
    site.files["/big.zip"] = text = DATA[:300] * 40000
    site.packs, site.tells = packs, tells
    ready.store(smallest=10_000_000)  # it may be larger than this, so Ferry asks
    ready.click(link)
    ready.step("wait", "ask.html", "return document.getElementById('file').textContent !== ''")
    assert ready.step("run", "ask.html", "return document.getElementById('crate').textContent") == "file"
    ready.choose("google")
    ready.says("On its way to Google Drive")
    google.tell("/minute")
    assert [bytes(file["data"]) for file in drive.files.values() if file["name"] == "big.zip"] == [text]


def test_site_that_gives_google_another_file_without_a_size(ready, link, site, boat):
    site.tells, site.files["/big.zip"] = False, DATA[:100_000]  # so small that Chrome has all of it before Ferry can stop it
    ready.click(link)
    ready.step("wait", "background.js", "return (await chrome.downloads.search({}))[0]?.totalBytes > 0")
    site.files["/big.zip"] = b"Please sign in first."
    ready.choose("google")
    ready.says("the site gives this file only to your browser")
    assert boat.transfers() == []


def test_link_that_only_works_after_the_redirect(ready, link, site, boat):
    """The first address needs a cookie, and the one behind it does not."""
    site.moved["/cookie"] = link
    ready.click(link.replace("big.zip", "cookie"))
    ready.step("wait", "ask.html", "return document.getElementById('file').textContent !== ''")
    del site.moved["/cookie"]
    ready.choose("google")
    ready.says("On its way to Google Drive")
    assert boat.transfers()[0].url == link


@in_parts
def test_onedrive(ready, link, microsoft, google, site):
    ready.store(fast=False, microsoft={"app": "the-app", "login": microsoft.at + "/login/", "drive": microsoft.at + "/drive/"})
    assert ready.step("run", "background.js", "return chrome.identity.getRedirectURL()") == "https://dbnahgjkkpgkdmnjecpgfbfmjgekalfj.chromiumapp.org/"  # Microsoft knows only this one
    connect(ready, "onedrive", "in the OneDrive of anna@example.com. Google fetches")
    assert microsoft.page["prompt"] == "select_account"  # the browser may be signed in with another one
    ready.click(link)
    ready.choose("onedrive")
    ready.says("On its way to OneDrive")
    google.tell("/minute")
    assert [(file["path"], file["sha256"]) for file in microsoft.files.values()] == [("big.zip", SHA)]
    assert "access-" not in google.tell("/store")

    # The login has ended, but Microsoft still knows the browser.
    assert "access-" not in ready.step("run", "background.js", "return JSON.stringify(await chrome.storage.local.get(null))")  # it is not on the disk
    ready.step("run", "background.js", "const { onedrive } = await chrome.storage.session.get('onedrive'); await chrome.storage.session.set({ onedrive: { ...onedrive, until: 0, refresh: 'old' } })")
    site.files["/c.zip"] = DATA
    ready.step("run", "background.js", "chrome.action.openPopup?.call; await chrome.tabs.create({ url: 'popup.html' })")
    ready.step("wait", "popup.html", "return document.getElementById('to').options.length === 3")
    ready.step("run", "popup.html", f"document.getElementById('url').value = {json.dumps(link.replace('big', 'c'))}; document.getElementById('to').value = 'onedrive'; document.querySelector('.new button').click()")
    ready.step("wait", "popup.html", "return document.querySelectorAll('#files li').length === 2")
    google.tell("/minute")
    assert len(microsoft.files) == 2

    # After Chrome has been closed, Microsoft may still know the browser or not.
    send = "const { start } = await import('./ferry.js'); return start('onedrive', %s).then((job) => job.name, (error) => error.message)"
    ready.step("run", "background.js", "await chrome.storage.session.remove('onedrive')")
    assert ready.step("run", "popup.html", send % json.dumps(link.replace("big", "c"))) == "c.zip"
    assert (microsoft.page["prompt"], microsoft.page["login_hint"]) == ("none", "anna@example.com")
    ready.step("run", "background.js", "await chrome.storage.session.remove('onedrive')")
    microsoft.login = ["login_required"]
    assert ready.step("run", "popup.html", send % json.dumps(link)) == "Your login at Microsoft has ended. Open the settings of Ferry and sign in again"
    microsoft.login = []

    ready.step("run", "setup.html", "document.querySelector('#onedrive .plain:not(.main) + .plain, #onedrive .row button:last-child').click()")
    ready.step("wait", "setup.html", "return document.querySelector('#onedrive .say').textContent === 'This browser has forgotten the account. Your files stay in OneDrive.' && document.querySelector('#onedrive button').textContent === 'Connect Microsoft'")
    assert ready.step("run", "background.js", "return [(await chrome.storage.local.get('onedrive')).onedrive, await chrome.storage.session.get('onedrive')]") == ["", {}]


def test_popup(ready, link, google, drive):
    ready.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    ready.step("wait", "popup.html", "return !document.getElementById('none').hidden")
    send = "document.getElementById('url').value = {}; document.querySelector('.new button').click()"
    ready.step("run", "popup.html", send.format(json.dumps(link.replace("big", "none"))))
    ready.step("wait", "popup.html", "return document.getElementById('say').textContent === 'the site has no file at this link (error 404)'")
    ready.step("run", "popup.html", send.format(json.dumps(link)))
    ready.step("wait", "popup.html", "return document.querySelector('.state span')?.textContent === '0% of 1.43 MB to Google Drive'")
    ready.step("run", "popup.html", "document.querySelector('.state button').click()")
    ready.step("wait", "popup.html", "return !document.querySelector('.state')")
    ready.step("run", "popup.html", send.format(json.dumps(link)))
    ready.step("wait", "popup.html", "return document.querySelector('.state')")
    drive.trouble = [(200, [("X-Emulate-Throw", "UrlFetch failed because too much upload bandwidth was used")], b"")]
    google.tell("/minute")
    ready.step("wait", "popup.html", "return document.querySelector('.state span').textContent.endsWith('to Google Drive. Google allows no more speed right now')", time=15000)
    google.tell("/minute")
    ready.step("wait", "popup.html", "return document.querySelector('.state a')?.href.startsWith('https://drive.google.com/')")


@pytest.mark.parametrize("change", [{"smallest": 10_000_000}, {"where": "computer"}])
def test_when_it_does_not_ask(ready, link, change):
    ready.store(**change)
    ready.click(link)
    assert ready.saved("big.zip") == DATA


TOLD = "return Object.keys(await chrome.notifications.getAll()).length"


def test_without_a_question(ready, link, google, drive, site):
    ready.store(where="google")
    ready.click(link)
    ready.step("wait", "background.js", "return await chrome.action.getBadgeText({}) === '1'")
    ready.step("wait", "background.js", TOLD + " === 1")  # this comes last
    assert ready.items() == [] and ready.step("files") == []
    google.tell("/minute")
    assert [hashlib.sha256(file["data"]).hexdigest() for file in drive.files.values() if file["name"] == "big.zip"] == [SHA]
    ready.click(link)  # it is there already
    ready.step("wait", "background.js", "return Object.keys(await chrome.notifications.getAll()).some((id) => id.startsWith('https://drive.google.com/')) && !(await chrome.downloads.search({})).length")
    assert len([file for file in drive.files.values() if file["name"] == "big.zip"]) == 1


@pytest.mark.parametrize(
    ("tells", "others"),
    [
        (True, (401, [], b"")),
        (True, (200, [("Content-Type", "application/zip")], b"Please sign in first.")),
        (False, (200, [("Content-Type", "application/json")], b'{"error": "Please sign in first."}')),
    ],
)
def test_without_a_question_but_only_for_the_browser(ready, link, boat, site, tells, others):
    site.tells, site.others = tells, others
    ready.store(where="google")
    ready.click(link)
    assert ready.saved("big.zip") == DATA
    ready.step("wait", "background.js", TOLD + " === 1")
    assert boat.transfers() == []


def test_the_answer_for_all_downloads(ready, link, site, boat):
    site.files["/c.zip"] = DATA
    ready.click(link)
    ready.step("wait", "ask.html", "const b = document.querySelector('[data-to=google]'); return b && !b.disabled")
    ready.step("run", "ask.html", "document.getElementById('always').click(); setTimeout(() => dispatchEvent(new KeyboardEvent('keydown', { key: '2' })))")
    ready.says("The next downloads go there too")
    ready.step("gone", "ask.html")
    ready.click(link.replace("big.zip", "c.zip"))
    ready.step("wait", "background.js", "return await chrome.action.getBadgeText({}) === '2'")
    assert sorted(one.name for one in boat.transfers()) == ["big.zip", "c.zip"]


def test_the_switch_behind_the_icon(ready, link, boat):
    ready.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    assert ready.step("wait", "popup.html", "return !document.getElementById('rule').hidden && [...document.getElementById('where').options].map((one) => one.textContent)") == ["Ask me every time", "Google Drive", "This computer"]
    ready.step("run", "popup.html", "const where = document.getElementById('where'); where.value = 'google'; where.dispatchEvent(new Event('change'))")
    ready.step("wait", "background.js", "return (await chrome.storage.local.get('where')).where === 'google'")
    # A link for this computer goes there, whatever the rule says.
    ready.step("run", "popup.html", f"document.getElementById('url').value = {json.dumps(link)}; document.getElementById('to').value = 'computer'; document.querySelector('.new button').click()")
    assert ready.saved("big.zip") == DATA
    assert boat.transfers() == []


def test_list_with_everything(ready, link, site):
    site.speed = 20_000_000  # so that the large one can still be paused
    site.files.update({"/big.zip": random.Random(6).randbytes(60_000_000), "/c.zip": DATA, "/d.zip": DATA})
    ready.store(where="computer")
    ready.step("run", "background.js", "chrome.downloads.onCreated.addListener(({ id, url }) => { if (url.endsWith('big.zip')) chrome.downloads.pause(id) }); await chrome.tabs.create({ url: 'popup.html' })")
    rows = "return [...document.querySelectorAll('#files li')].map((one) => one.innerText.replace(/\\s+/g, ' '))"
    ready.click(link)
    ready.step("wait", "popup.html", rows.replace("return ", "return (") + ")[0]?.startsWith('big.zip Paused at ')")
    assert ready.step("run", "popup.html", rows)[0].endswith("% of 57.2 MB Resume Cancel In one part. Turn on faster downloads")
    for name in ("c", "d"):
        ready.click(link.replace("big", name))
        ready.step("wait", "popup.html", rows.replace("return ", "return (") + f")[1] === '{name}.zip 1.43 MB on this computer Show in folder'")
    ready.step("run", "popup.html", "window.press = document.querySelector('#files button'); await new Promise((done) => setTimeout(done, 1500))")
    assert ready.step("run", "popup.html", "return press === document.querySelector('#files button')")  # a click on it is not lost

    more = "return document.getElementById('more').textContent"
    assert ready.step("run", "popup.html", more) == "View all 3 downloads"
    ready.step("run", "popup.html", "document.getElementById('more').click()")
    assert [row.split()[0] for row in ready.step("run", "popup.html", rows)] == ["big.zip", "d.zip", "c.zip"]
    assert ready.step("run", "popup.html", "return document.getElementById('new').checkVisibility()") is False
    ready.step("run", "popup.html", "document.querySelector('#files button').click()")
    ready.step("wait", "popup.html", rows.replace("return ", "return (") + ").at(-1) === 'big.zip 57.2 MB on this computer Show in folder'")
    ready.step("run", "popup.html", "document.getElementById('more').click()")
    assert [row.split()[0] for row in ready.step("run", "popup.html", rows)] == ["d.zip", "c.zip"]


def test_the_number_of_downloads_is_right_at_once(ready, link, site, boat):
    site.files["/c.zip"] = site.files["/d.zip"] = DATA
    for name in ("big", "c", "d"):
        boat.start(link.replace("big", name))
    number = "return document.getElementById('more').checkVisibility() && document.getElementById('more').textContent"
    ready.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    ready.step("wait", "popup.html", number + " === 'View all 3 downloads'")

    # Google does not answer now, but the list knows what it knew.
    ready.store(url="http://127.0.0.1:9/exec")
    ready.step("run", "popup.html", "setTimeout(() => location.reload())")
    ready.step("wait", "popup.html", "return !document.getElementById('say').hidden")
    assert ready.step("run", "popup.html", number) == "View all 3 downloads"

    # After a new start of the browser nobody knows the number until Google answers.
    ready.step("run", "background.js", "await chrome.storage.session.clear()")
    ready.store(where="computer")
    for name in ("big", "c", "d"):
        ready.click(link.replace("big", name))
    ready.step("wait", "background.js", "return (await chrome.downloads.search({ state: 'complete' })).length === 3")
    ready.step("run", "popup.html", "setTimeout(() => location.reload())")
    ready.step("wait", "popup.html", number + " === 'View all downloads'")
    ready.store(url=boat._url)
    ready.step("run", "popup.html", "setTimeout(() => location.reload())")
    ready.step("wait", "popup.html", number + " === 'View all 6 downloads'")


def test_where_downloads_go(ready):
    ready.step("run", "background.js", "chrome.runtime.openOptionsPage()")
    places = "return [...document.querySelectorAll('#places input')].map((one) => [one.value, one.checked, one.checkVisibility()])"
    ready.step("wait", "setup.html", "return document.querySelector('#places').checkVisibility()")
    assert ready.step("run", "setup.html", places) == [["ask", True, True], ["google", False, True], ["onedrive", False, False], ["computer", False, True]]
    ready.step("run", "setup.html", "document.querySelector('[value=computer]').click()")
    ready.step("wait", "setup.html", "return document.getElementById('sizes').hidden")
    assert ready.step("run", "background.js", "return (await chrome.storage.local.get('where')).where") == "computer"


def test_other_download_managers(ready):
    ready.step("run", "background.js", "chrome.runtime.openOptionsPage()")
    ready.step("wait", "setup.html", "return document.getElementById('managers').innerText.replace(/\\s+/g, ' ').trim() === 'Free Download Manager Turn off'")
    ready.step("run", "setup.html", "document.querySelector('#managers button').click()")
    ready.step("wait", "setup.html", "return document.getElementById('found').textContent === 'No other extension takes your downloads now.'")
    code = "return (await chrome.management.getAll()).filter(({ name }) => name === 'Free Download Manager').map(({ enabled }) => enabled)"
    assert ready.step("run", "background.js", code) == [False]
    ready.step("run", "setup.html", "document.querySelector('#managers button').click()")
    ready.step("wait", "background.js", code + "[0]")


def test_does_not_ask_for_files_of_this_network(ready, link):
    ready.click(link.replace("files.example", "127.0.0.1"))
    assert ready.saved("big.zip") == DATA


def allow_script(chrome, who: str, *answers: str):
    """What somebody does at Google after “Turn on”: sign in and allow."""
    chrome.step("wait", "/signin", "return !!document.querySelector('button')")
    chrome.step("run", "/signin", f"document.querySelector('input').value = '{who}'; setTimeout(() => document.querySelector('button').click())")
    for answer in answers:
        chrome.step("wait", "/exec", f"const b = document.querySelector('[value={answer}]'); if (b) setTimeout(() => b.click()); return !!b")
        chrome.step("run", "background.js", "await new Promise((done) => setTimeout(done, 300))")


@in_parts
def test_letting_google_do_the_work(anna, shared, link, site, drive):
    """What somebody does who has never seen a script: one button, sign in, allow."""
    anna.store(shared=shared.at + "/exec")
    says = "return document.querySelector('#cloud .say').textContent"
    turn = "document.querySelector('#cloud button').click()"
    anna.step("run", "setup.html", turn)
    anna.step("wait", "/signin", "return !!document.querySelector('button')")
    anna.step("run", "/signin", "setTimeout(close)")
    anna.step("wait", "setup.html", says + " === 'The page of Google was closed before Ferry had your permission'")

    anna.step("run", "setup.html", turn)
    allow_script(anna, "anna", "no", "yes")  # who leaves out a permission is asked again
    anna.step("wait", "setup.html", "return document.querySelector('#google .about').textContent === 'Files go to the folder “Ferry” in the Drive of anna@example.com. Google fetches them itself, also when your computer is off.'")
    anna.step("gone", "/exec")

    anna.click(link)
    anna.step("wait", "ask.html", "return document.getElementById('file').textContent !== ''")
    assert anna.step("run", "ask.html", OPTIONS)[1] == "Google Drive2anna@example.com. Google fetches it, so your connection stays free"
    anna.choose("google")
    anna.says("and even turn the computer off")
    anna.step("gone", "ask.html")
    shared.tell("/minute")
    assert sent(drive) == [("anna", SHA)] and len(folders(drive)) == 1

    # A site that gives the file only to this browser: this computer does the work, without a question.
    site.files["/c.zip"], site.others = DATA, (401, [], b"")
    anna.click(link.replace("big", "c"))
    anna.choose("google")
    anna.says("but leave the browser open")
    anna.step("wait", "popup.html", f"return {FILES[7:]}.includes('c.zip 1.43 MB in Google Drive Open')")
    assert sent(drive, "c.zip") == [("anna", SHA)] and len(folders(drive)) == 1  # the same folder
    anna.step("gone", "ask.html")

    # The permission has ended.
    site.others, site.files["/d.zip"] = None, DATA
    shared.tell("/forget", "anna")
    anna.click(link.replace("big", "d"))
    anna.choose("google")
    anna.says("but leave the browser open")
    anna.step("wait", "popup.html", f"return {FILES[7:]}.includes('d.zip 1.43 MB in Google Drive Open')")
    anna.step("wait", "setup.html", "return document.querySelector('#cloud button').textContent === 'Turn on'")


@in_parts
def test_google_does_the_work_only_for_the_first_account(anna, shared, link, drive):
    anna.store(shared=shared.at + "/exec")
    anna.step("run", "setup.html", "document.querySelector('#cloud button').click()")
    allow_script(anna, "ben", "yes")
    anna.step("wait", "setup.html", "return document.querySelector('#cloud .say').textContent.startsWith('Google does this only for the first account of this browser, and that is ben@example.com.')")

    # Later somebody else is the first one, and the script would put the file into the Drive of Ben.
    anna.store(url=shared.at + "/exec", account="anna@example.com")
    anna.click(link)
    anna.choose("google")
    anna.says("but leave the browser open")
    anna.step("wait", "popup.html", f"return {ROW} === 'big.zip 1.43 MB in Google Drive Open'")
    assert sent(drive) == [("anna", SHA)]

    drive.first = False
    anna.step("run", "setup.html", "document.querySelector('#google button').click()")
    anna.step("wait", "setup.html", "return document.querySelector('#cloud .about').textContent.endsWith('Here you use another one.') && !document.querySelector('#cloud button').checkVisibility()")


@in_parts
def test_turning_it_off_again(anna, shared, link, drive):
    anna.store(shared=shared.at + "/exec")
    anna.step("run", "setup.html", "document.querySelector('#cloud button').click()")
    allow_script(anna, "anna", "yes")
    anna.step("wait", "setup.html", "return document.querySelector('#cloud button').textContent === 'Turn off'")
    anna.click(link)
    anna.choose("google")
    anna.says("On its way to Google Drive")
    anna.step("gone", "ask.html")
    assert json.loads(shared.tell("/store"))["people"]["anna"] != []

    anna.step("run", "setup.html", "document.querySelector('#cloud button').click()")
    anna.step("wait", "setup.html", "return document.querySelector('#cloud .say').textContent.startsWith('Google has given the permission back')")
    assert (json.loads(shared.tell("/store"))["people"]["anna"], drive.sessions) == ([], {})
    assert anna.step("run", "background.js", "return [await chrome.action.getBadgeText({}), await chrome.alarms.getAll()]") == ["", []]
    anna.click(link)
    anna.choose("google")
    anna.says("but leave the browser open")


def test_signed_out_of_google(chrome, shared):
    chrome.store(shared=shared.at + "/exec", url=shared.at + "/exec")
    code = "const { ask } = await import(chrome.runtime.getURL('ferry.js')); return ask('list').catch((error) => [error.kind, error.message])"
    chrome.step("run", "background.js", "chrome.runtime.openOptionsPage()")
    kind, message = chrome.step("run", "setup.html", code)
    assert kind == "retry" and "signed in to Google" in message


# ---- Large files for this computer, in several parts at once
ROW = "document.querySelector('#files li')?.innerText.replace(/\\s+/g, ' ')"
ALONE = "return !(await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length"  # the page that does the work has closed
LEFT = "const all = []; for await (const name of (await navigator.storage.getDirectory()).keys()) all.push(name); return [...all, ...Object.keys(localStorage)]"


def asked(site) -> list:
    return [range_ for path, range_ in site.asked if path.startswith("/big") and range_]


@pytest.fixture
def big(site, link):
    site.server.handle_error = lambda *_: None  # Chrome leaves in the middle of its own download
    site.files["/big.zip"] = data = random.Random(6).randbytes(40_000_000)
    return data


def test_folder(ready, link):
    ready.store(where="computer")
    ready.step("run", "background.js", "chrome.runtime.openOptionsPage()")
    ready.click(link)
    ready.step("wait", "setup.html", f"return document.getElementById('folder').textContent.endsWith(' The last one went to ' + {json.dumps(str(ready.folder))} + '.')")
    ready.step("run", "setup.html", "document.getElementById('change').click()")
    ready.step("there", "://settings/downloads")  # of Chrome or of Edge


@in_parts
def test_large_file_in_parts(chrome, link, site, big):
    site.speed = 10_000_000  # otherwise Chrome is faster
    chrome.click(link)
    assert chrome.saved("big.zip") == big and chrome.step("files") == ["big.zip"]
    assert asked(site)[0] == "bytes=0-4999999" and len(set(asked(site))) == len(asked(site)) >= 8
    chrome.step("wait", "background.js", ALONE)
    assert chrome.step("run", "setup.html", LEFT) == []


@in_parts
def test_parts_help_where_each_connection_is_slow(chrome, link, site, big):
    site.speed = 2_000_000
    began = time.monotonic()
    chrome.click(link)
    chrome.step("wait", "background.js", "return (await chrome.downloads.search({ state: 'complete' })).length", time=60000)
    took = time.monotonic() - began
    print(f"{len(big) / site.speed:.0f} seconds with one connection, {took:.1f} with eight")
    assert chrome.saved("big.zip") == big and took < 9


@in_parts
def test_fast_connections_take_over_from_a_slow_one(chrome, link, site, big):
    site.speed = lambda range_: 4_000_000 if range_ and not range_.startswith("bytes=0-") else 250_000  # 20 seconds for the first of the eight parts
    began = time.monotonic()
    chrome.click(link)
    chrome.step("wait", "background.js", "return (await chrome.downloads.search({ state: 'complete' })).length", time=60000)
    assert chrome.saved("big.zip") == big and time.monotonic() - began < 9


@in_parts
def test_pause_and_resume_parts(chrome, link, site, big):
    site.speed = 1_000_000
    chrome.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    chrome.click(link)
    chrome.step("wait", "popup.html", f"return /^big.zip \\d+% of 38.1 MB in 8 parts, [\\d.]+ MB a second Pause Cancel$/.test({ROW})")
    chrome.step("run", "popup.html", "document.querySelector('#files button').click()")
    chrome.step("wait", "popup.html", f"return /^big.zip Paused at \\d+% of 38.1 MB Resume Cancel$/.test({ROW})")
    before = len(asked(site))
    chrome.step("run", "popup.html", "await new Promise((done) => setTimeout(done, 1500))")
    assert len(asked(site)) == before
    got = chrome.step("run", "popup.html", "return JSON.parse(Object.values(localStorage)[0]).got")

    # Chrome closes the page that does the work, and the list opens it again.
    chrome.step("run", "background.js", "await chrome.offscreen.closeDocument().catch(() => {})")
    site.speed = 20_000_000
    chrome.step("run", "popup.html", "document.querySelector('#files button').click()")
    assert chrome.saved("big.zip") == big
    ranges = [one.removeprefix("bytes=").split("-") for one in asked(site)[before : before + 8]]  # later ones may take over a part of these
    again = sum(int(last) - int(first) + 1 for first, last in ranges)
    assert 0 < again <= len(big) - got  # only what was missing


@in_parts
def test_bar_shows_the_parts(chrome, link, site, big):
    site.speed = 1_000_000
    chrome.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    chrome.click(link)
    bits = "(document.querySelector('progress')?.style.getPropertyValue('--bits').match(/yellow\\) [\\d.]+% [\\d.]+%/g) ?? []).map((one) => one.match(/[\\d.]+(?=%)/g).map(Number)).filter(([from, to]) => to > from)"
    chrome.step("wait", "popup.html", f"return {bits}.length === 8")
    shown = chrome.step("run", "popup.html", f"return {bits}")
    assert shown == sorted(shown) and [at for at, _ in shown] == [100 * i / 8 for i in range(8)]


@in_parts
def test_turning_the_parts_off_and_on(chrome, link, site, big, boat):
    site.speed = 5_000_000
    chrome.store(url=boat._url, key=KEY, where="computer")
    chrome.step("run", "background.js", "chrome.runtime.openOptionsPage()")
    for on in (False, True):
        chrome.step("wait", "setup.html", f"return document.getElementById('faster').textContent === '{'Turn on' if on else 'Turn off'}'")
        chrome.step("run", "setup.html", "document.getElementById('faster').click()")
        chrome.step("wait", "setup.html", f"return document.getElementById('fast').hidden !== {json.dumps(on)}")
        assert chrome.step("run", "background.js", "return chrome.permissions.contains({ origins: ['https://script.google.com/*', 'https://script.googleusercontent.com/*'] })")
        chrome.click(link)
        if not on:
            chrome.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
            chrome.step("wait", "popup.html", "return document.querySelector('.why')?.innerText === 'In one part. Turn on faster downloads'")
        chrome.step("wait", "background.js", f"return (await chrome.downloads.search({{ state: 'complete' }})).length === {on + 1}")
        assert bool(asked(site)) == on


@in_parts
def test_goes_on_after_chrome_was_closed(chrome, link, site, big):
    site.speed = 1_000_000
    chrome.click(link)
    chrome.step("wait", "setup.html", "return Object.keys(localStorage).length === 1 && JSON.parse(Object.values(localStorage)[0]).got > 2000000")
    chrome.step("run", "background.js", "await chrome.offscreen.closeDocument()")
    site.speed = None
    chrome.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    assert chrome.saved("big.zip") == big


@in_parts
def test_cancel_parts(chrome, link, site, big):
    site.speed = 1_000_000
    chrome.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    chrome.click(link)
    alone = "document.querySelectorAll('#files li').length === 1 && !(await chrome.downloads.search({})).length"  # before that, the list also has the download of Chrome itself
    chrome.step("wait", "popup.html", f"return {ROW}?.includes(' in 8 parts') && {alone}")
    chrome.step("run", "popup.html", "[...document.querySelectorAll('#files button')].at(-1).click()")
    chrome.step("wait", "popup.html", "return !document.querySelector('#files li')")
    chrome.step("wait", "popup.html", LEFT + ".length === 0")
    chrome.step("wait", "background.js", "return (await chrome.downloads.search({})).length === 0")
    assert chrome.step("files") == []


@in_parts
def test_leaves_no_parts(chrome, link, site, big):
    """The page that does the work closes one second after the last file, but not before the parts are deleted."""
    chrome.step("wait", "background.js", ALONE)
    chrome.step("run", "setup.html", "await (await navigator.storage.getDirectory()).getDirectoryHandle('old', { create: true })")  # the browser was closed too early
    site.speed = 4_000_000
    chrome.click(link)
    held = "const { prototype } = FileSystemDirectoryHandle, { removeEntry } = prototype; let times = 0;"
    held += "prototype.removeEntry = function (...all) { times += 1; if (times < 9) throw new DOMException('', 'NoModificationAllowedError'); return removeEntry.apply(this, all); }"
    chrome.step("run", "parts.html", held)  # Windows does so while a worker still ends
    assert chrome.saved("big.zip") == big
    chrome.step("run", "background.js", "await chrome.runtime.sendMessage({ part: 'look' })")
    chrome.step("wait", "background.js", ALONE)
    assert chrome.step("run", "setup.html", LEFT) == []


@in_parts
def test_parts_with_trouble(chrome, link, site, big):
    site.moved["/get"] = "/big.zip?key=1"
    site.files["/big.zip?key=1"] = big
    site.extra["/big.zip?key=1"] = site.extra["/big.zip"]
    site.speed = 4_000_000
    chrome.click(link.replace("big.zip", "get"))
    chrome.step("wait", "setup.html", "return Object.keys(localStorage).length === 1 && JSON.parse(Object.values(localStorage)[0]).got > 2000000")
    site.trouble = [(503, [], b""), (429, [], b"")]
    site.files["/big.zip?key=2"] = site.files.pop("/big.zip?key=1")  # the link has ended, and there is a new one
    site.moved["/get"], site.extra["/big.zip?key=2"] = "/big.zip?key=2", site.extra["/big.zip"]
    chrome.step("wait", "background.js", "return (await chrome.downloads.search({ state: 'complete' })).length", time=40000)
    assert chrome.saved("big.zip") == big


@in_parts
def test_chrome_alone_where_parts_do_not_fit(chrome, link, site, big):
    names = ["small.zip", "setup.exe", "big.zip"]
    site.files.update({"/small.zip": DATA, "/setup.exe": big})
    site.parts = False
    site.speed = 20_000_000
    chrome.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    whys = ["", "In one part: the browser checks programs itself.", "In one part: the site does not send parts of the same file."]
    for done, (name, why) in enumerate(zip(names, whys, strict=True), 1):
        chrome.click(link.replace("big.zip", name))
        if why:
            chrome.step("wait", "popup.html", f"return document.querySelector('.why')?.textContent === {json.dumps(why)}")
        chrome.step("wait", "background.js", f"return (await chrome.downloads.search({{ state: 'complete' }})).length === {done}")
        assert (chrome.folder / name).read_bytes() == site.files["/" + name]
    assert [range_ for path, range_ in site.asked if range_] == ["bytes=0-4999999"]  # one question to the site of the large file


@in_parts
def test_chrome_alone_if_there_is_little_space(chrome, link, site, big):
    site.speed = 20_000_000
    chrome.step("wait", "background.js", ALONE)
    chrome.step("run", "background.js", "await chrome.offscreen.createDocument({ url: 'parts.html', reasons: ['BLOBS'], justification: 'a test' })")
    chrome.step("run", "parts.html", "navigator.storage.estimate = async () => ({ quota: 79_000_000, usage: 0 })")  # the parts and the file need 80 MB
    chrome.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    chrome.click(link)
    chrome.step("wait", "popup.html", "return document.querySelector('.why')?.textContent === 'In one part: the drive of the browser has too little space left for the parts.'")
    assert chrome.saved("big.zip") == big and asked(site) == []


# ---- This computer hands the files over
FILES = "return [...document.querySelectorAll('#files li')].map((one) => one.innerText.replace(/\\s+/g, ' '))"
DRIVES = ("google", "onedrive")
NAMES = {"google": "Google Drive", "onedrive": "OneDrive"}


def sent(drive, name: str = "big.zip") -> list:
    return [(file["owner"], hashlib.sha256(file["data"]).hexdigest()) for file in drive.files.values() if file["name"] == name]


def folders(drive) -> list:
    return [file for file in drive.files.values() if file["name"] == "Ferry"]


@pytest.fixture
def known(chrome, drive, microsoft):
    """An extension that knows the stand-ins, with the settings and the list open. Nothing is connected."""
    chrome.store(
        fast=False,
        drive={"app": "the-client", "login": drive.at + "/login", "back": drive.at + "/connect/", "api": drive.at + "/"},
        microsoft={"app": "the-app", "login": microsoft.at + "/login/", "drive": microsoft.at + "/drive/"},
    )
    chrome.step("run", "background.js", "await chrome.tabs.create({ url: 'popup.html' })")
    return chrome


@pytest.fixture
def anna(known, drive):
    """Signed in to Google."""
    connect(known, "google", "in the Drive of anna@example.com. This computer")
    assert (drive.page["prompt"], drive.page["scope"]) == ("select_account", "https://www.googleapis.com/auth/drive.file")
    return known


@pytest.fixture
def ben(known, microsoft):
    """Signed in to Microsoft."""
    microsoft.who = "ben@example.com"
    connect(known, "onedrive", "in the OneDrive of ben@example.com. This computer")
    return known


@in_parts
@pytest.mark.parametrize("on", [(), ("google",), ("onedrive",), DRIVES], ids=lambda on: "+".join(on) or "nothing")
def test_only_what_is_connected_shows_up(known, link, drive, microsoft, on):
    """In the settings, behind the icon and in the question. Each drive has an account of its own."""
    microsoft.who = "ben@example.com"
    whose = {"google": "anna@example.com", "onedrive": "ben@example.com"}
    for to in on:
        connect(known, to, f"Drive of {whose[to]}. This computer")
    if not on:
        known.step("run", "background.js", "chrome.runtime.openOptionsPage()")
        known.step("wait", "setup.html", "return document.getElementById('rule')?.textContent === 'No drive is connected yet, so all downloads go to this computer, as always.'")
    rows = [row for row in known.step("run", "setup.html", OPTIONS)]
    assert [row.split("All")[0] for row in rows[1:-1]] == [NAMES[to] for to in on] and len(rows) == (len(on) + 2 if on else 0)
    known.step("run", "popup.html", "setTimeout(() => location.reload())")
    known.step("wait", "popup.html", f"return document.getElementById('connect').checkVisibility() === {json.dumps(not on)} && document.getElementById('to').options.length === {len(on) + 1 if on else 0}")
    assert known.step("run", "popup.html", "return [...document.getElementById('where').options].slice(1).map((one) => one.textContent)") == ([*(NAMES[to] for to in on), "This computer"] if on else [])
    assert known.step("run", "popup.html", "return [document.getElementById('say').checkVisibility(), document.getElementById('new').checkVisibility()]") == [False, bool(on)]

    known.click(link)
    if not on:
        assert known.saved("big.zip") == DATA
        return
    known.step("wait", "ask.html", "return document.getElementById('file').textContent !== ''")
    way = "This computer hands it over, so leave the browser open"
    assert known.step("run", "ask.html", OPTIONS) == ["This computer1Uses your internet connection, as always", *(f"{NAMES[to]}{i}{whose[to]}. {way}" for i, to in enumerate(on, 2))]
    known.step("run", "ask.html", f"setTimeout(() => dispatchEvent(new KeyboardEvent('keydown', {{ key: '{len(on) + 1}' }})))")  # the last one
    known.step("wait", "popup.html", f"return {ROW} === 'big.zip 1.43 MB in {NAMES[on[-1]]} Open'")
    assert (sent(drive), [file["sha256"] for file in microsoft.files.values()]) == (([("anna", SHA)], []) if on[-1] == "google" else ([], [SHA]))


@in_parts
def test_google_drive_without_the_script(anna, link, site, big, drive):
    site.speed = 1_500_000
    anna.click(link)
    anna.choose("google")
    anna.says("On its way to Google Drive. You can close this window, but leave the browser open.")
    anna.step("wait", "popup.html", f"return {ROW}?.includes('% of 38.1 MB fetched for Google Drive in 8 parts')")
    anna.step("wait", "popup.html", f"return {ROW} === 'big.zip 38.1 MB in Google Drive Open'")
    (file,) = [file for file in drive.files.values() if file["name"] == "big.zip"]
    assert (file["owner"], hashlib.sha256(file["data"]).hexdigest()) == ("anna", hashlib.sha256(big).hexdigest())
    assert [folder["id"] for folder in folders(drive)] == file["parents"]
    assert anna.step("run", "background.js", "return Object.keys(await chrome.notifications.getAll())") == [f"https://drive.google.com/file/d/{file['id']}/view"]
    assert "token-of" not in anna.step("run", "background.js", "return JSON.stringify(await chrome.storage.local.get(null))")  # the login is not on the disk
    anna.step("wait", "background.js", ALONE)
    assert anna.items() == [] and anna.step("files") == [] and len(anna.step("run", "setup.html", LEFT)) == 1  # the line in the list


@in_parts
def test_two_files_at_once_make_one_folder(anna, link, site, drive):
    anna.store(where="google")
    for name in "cde":
        site.files[f"/{name}.zip"] = DATA
    for name in "cde":
        anna.click(link.replace("big", name))
    anna.step("wait", "popup.html", "return document.getElementById('more').textContent === 'View all 3 downloads'")
    anna.step("wait", "background.js", ALONE)
    assert [sent(drive, f"{name}.zip") for name in "cde"] == [[("anna", SHA)]] * 3 and len(folders(drive)) == 1


@in_parts
def test_another_google_account(anna, link, drive):
    drive.who = "ben"
    connect(anna, "google", "in the Drive of ben@example.com. This computer")
    anna.click(link)
    anna.choose("google")
    anna.step("wait", "popup.html", f"return {ROW} === 'big.zip 1.43 MB in Google Drive Open'")
    assert sent(drive) == [("ben", SHA)]


@in_parts
def test_a_login_at_google_that_ends(anna, link, site, drive):
    forget = "await chrome.storage.session.remove('google')"  # the browser was closed
    anna.step("run", "background.js", forget)
    anna.click(link)
    anna.choose("google")
    anna.step("wait", "popup.html", f"return {ROW} === 'big.zip 1.43 MB in Google Drive Open'")
    assert (drive.page["prompt"], drive.page["login_hint"], sent(drive)) == ("none", "anna@example.com", [("anna", SHA)])
    anna.step("gone", "ask.html")

    drive.who = "ben"  # Anna has signed out of Google, and somebody else is there now
    anna.step("run", "background.js", forget)
    site.files["/c.zip"] = DATA
    anna.click(link.replace("big", "c"))
    anna.choose("google")
    anna.says("Your login at Google has ended. Open the settings of Ferry and sign in again")
    anna.choose("computer")
    assert anna.saved("c.zip") == DATA and sent(drive, "c.zip") == []
    anna.step("run", "setup.html", "setTimeout(() => location.reload())")
    anna.step("wait", "setup.html", "return document.querySelector('#google button').textContent === 'Sign in again' && document.querySelector('#google .say').textContent === 'Your login at Google has ended. Sign in again'")
    connect(anna, "google", "in the Drive of ben@example.com. This computer")
    assert anna.step("run", "setup.html", "return document.querySelector('#google button').textContent") == "Use another account"


@in_parts
def test_without_the_permission_of_google(known, drive):
    drive.refuses = "access_denied"
    known.step("run", "background.js", "chrome.runtime.openOptionsPage()")
    known.step("wait", "setup.html", "return !!document.getElementById('version')?.textContent")
    known.step("run", "setup.html", "document.querySelector('#google button').click()")
    known.step("wait", "setup.html", "return document.querySelector('#google .say').textContent === 'Ferry does not have your permission at Google' && !document.querySelector('#google .ok').checkVisibility()")


@in_parts
def test_disconnecting_google(anna, link):
    anna.store(where="google")
    anna.step("run", "setup.html", "document.querySelector('#google .row button:last-child').click()")
    anna.step("wait", "setup.html", "return document.querySelector('#google .say').textContent === 'This browser has forgotten the account. Your files stay in Google Drive.'")
    assert anna.step("run", "background.js", "const { google, where } = await chrome.storage.local.get(null); return [google, where, await chrome.storage.session.get('google')]") == ["", "ask", {}]
    anna.click(link)
    assert anna.saved("big.zip") == DATA


@in_parts
def test_onedrive_without_google(ben, link, site, big, microsoft):
    site.speed = 1_500_000
    ben.click(link)
    ben.choose("onedrive")
    ben.says("On its way to OneDrive. You can close this window, but leave the browser open.")
    ben.step("wait", "popup.html", f"return {ROW}?.includes('% of 38.1 MB fetched for OneDrive in 8 parts')")
    ben.step("wait", "popup.html", f"return {ROW} === 'big.zip 38.1 MB in OneDrive Open'")
    assert [(file["path"], file["sha256"]) for file in microsoft.files.values()] == [("big.zip", hashlib.sha256(big).hexdigest())]
    assert ben.step("run", "background.js", "return Object.keys(await chrome.notifications.getAll())") == ["https://onedrive.live.com/M!0"]
    ben.step("wait", "background.js", ALONE)
    assert ben.items() == [] and ben.step("files") == [] and len(ben.step("run", "setup.html", LEFT)) == 1  # the line in the list


@pytest.fixture(params=DRIVES)
def both(request, known, microsoft):
    """Signed in to one of the drives. The tests with it show that both work the same way."""
    to = request.param
    microsoft.who = "anna@example.com"
    connect(known, to, "Drive of anna@example.com. This computer")
    return known, to, NAMES[to]


def hashes(to: str, drive, microsoft) -> list:
    files = [file for file in drive.files.values() if file["name"] != "Ferry"]
    return [hashlib.sha256(file["data"]).hexdigest() for file in files] if to == "google" else [file["sha256"] for file in microsoft.files.values()]


@in_parts
def test_every_file_goes_to_the_drive(both, link, site, big, drive, microsoft):
    chrome, to, name = both
    site.parts = False
    site.files["/small.zip"] = DATA
    chrome.store(where=to)
    for file in ("big.zip", "small.zip"):
        chrome.click(link.replace("big.zip", file))
        chrome.step("wait", "popup.html", f"return {ROW}?.startsWith('{file} ') && {ROW}.endsWith(' in {name} Open')")
    chrome.step("run", "popup.html", "setTimeout(() => location.reload())")
    chrome.step("wait", "popup.html", "return document.getElementById('to').options.length === 2")
    code = f"document.getElementById('url').value = {json.dumps(link.replace('big', 'small'))}; document.getElementById('to').value = '{to}'; document.querySelector('.new button').click()"
    chrome.step("run", "popup.html", code)
    chrome.step("wait", "popup.html", "return document.getElementById('more').textContent === 'View all 3 downloads' && document.getElementById('say').hidden")
    chrome.step("wait", "background.js", ALONE)
    assert hashes(to, drive, microsoft) == [hashlib.sha256(big).hexdigest(), SHA, SHA] and chrome.items() == []


@in_parts
def test_a_site_that_does_not_tell_the_size_with_a_drive(both, link, site, drive, microsoft):
    chrome, to, name = both
    site.tells = False
    chrome.store(where=to)
    chrome.click(link)
    chrome.step("wait", "popup.html", f"return {ROW} === 'big.zip 1.43 MB in {name} Open'")
    assert hashes(to, drive, microsoft) == [SHA]


@in_parts
def test_a_full_drive(both, link, drive, microsoft):
    """The question says so before anything is fetched."""
    chrome, to, name = both
    microsoft.space, drive.quota = 1000, {"limit": "5000000", "usage": "4000000"}
    chrome.click(link)
    chrome.choose(to)
    chrome.says(f"This did not work: Your {name} has less space left than the file needs. You can still save it on this computer.")
    chrome.choose("computer")
    assert chrome.saved("big.zip") == DATA


@in_parts
def test_trouble_with_a_drive(both, link, site, big, drive, microsoft):
    chrome, to, name = both
    where = drive if to == "google" else microsoft
    where.trouble = [(503, [], b""), (500, [], b""), (404, [], b"")]
    chrome.click(link)
    chrome.choose(to)
    chrome.step("wait", "popup.html", f"return {ROW} === 'big.zip 38.1 MB in {name} Open'", time=30000)
    assert hashes(to, drive, microsoft) == [hashlib.sha256(big).hexdigest()] and where.trouble == []


@in_parts
def test_cancel_on_the_way_to_a_drive(both, link, site, big, drive, microsoft):
    chrome, to, _ = both
    where = drive if to == "google" else microsoft
    site.speed = 1_000_000
    chrome.click(link)
    chrome.choose(to)
    chrome.step("wait", "popup.html", f"return {ROW}?.endsWith('Pause Cancel')")
    assert len(where.sessions) == 1
    chrome.step("run", "popup.html", "[...document.querySelectorAll('#files button')].at(-1).click()")
    chrome.step("wait", "popup.html", LEFT + ".length === 0")
    chrome.step("run", "popup.html", "await new Promise((done) => setTimeout(done, 300))")
    assert where.sessions == {} and hashes(to, drive, microsoft) == []


@in_parts
def test_goes_on_after_the_browser_was_closed(both, link, site, big, drive, microsoft):
    chrome, to, name = both
    where = drive if to == "google" else microsoft
    where.trouble = [None] * 3 + [(503, [], b"")] * 9  # so that the file is not there before the browser is closed
    chrome.click(link)
    chrome.choose(to)
    chrome.step("wait", "setup.html", "return JSON.parse(Object.values(localStorage)[0] ?? null)?.up > 10000000")
    chrome.step("run", "background.js", "await chrome.offscreen.closeDocument()")
    where.trouble.clear()
    before, already = len(site.asked), len(where.puts)
    chrome.step("run", "background.js", "await chrome.runtime.sendMessage({ part: 'look' }).catch(() => {}); await chrome.offscreen.createDocument({ url: 'parts.html', reasons: ['BLOBS'], justification: 'a test' }).catch(() => {})")
    chrome.step("wait", "popup.html", f"return {ROW} === 'big.zip 38.1 MB in {name} Open'")
    assert len(site.asked) == before and where.puts[already][0] >= 10_000_000  # only what was missing
    assert hashes(to, drive, microsoft) == [hashlib.sha256(big).hexdigest()]
