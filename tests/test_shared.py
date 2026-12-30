"""The shared script: one deployment for everybody, and each person runs it in their own Google account."""

import json
import random
import urllib.error
import urllib.request

DATA = random.Random(7).randbytes(700_000)


def ask(shared, who, action, type_="application/json", **more):
    """Asks like the extension: the browser adds the login, and Google sends the answer from a second address."""
    headers = {"Content-Type": type_, **({"Cookie": f"google={who}"} if who else {})}
    with urllib.request.urlopen(urllib.request.Request(shared.at + "/exec", json.dumps({"action": action, **more}).encode(), headers)) as response:
        text = response.read().decode()
    return json.loads(text) if text.startswith("{") else text


def allow(shared, who, answer="all=yes"):
    urllib.request.urlopen(urllib.request.Request(shared.at + "/allow", answer.encode(), {"Cookie": f"google={who}"})).close()


def test_everybody_has_their_own(shared, site, drive):
    site.files["/a.bin"] = DATA
    assert "Authorization needed" in ask(shared, "anna", "hello")
    for who in ("anna", "ben"):
        allow(shared, who)
        assert ask(shared, who, "hello") == {"version": 1, "account": f"{who}@example.com"}
        job = ask(shared, who, "start", url=site.at + "/a.bin", background=True)
        assert (job["name"], job["done"]) == ("a.bin", False)
    assert ask(shared, "ben", "cancel", id=ask(shared, "anna", "list")["transfers"][0]["id"])["kind"] == "unknown"
    assert shared.tell("/minute") == "0"
    for who in ("anna", "ben"):
        (one,) = ask(shared, who, "list")["transfers"]
        assert one["done"] and drive.files[one["link"].split("/")[-2]]["owner"] == who
    assert sorted((file["name"], file["owner"]) for file in drive.files.values()) == [("Ferry", "anna"), ("Ferry", "ben"), ("a.bin", "anna"), ("a.bin", "ben")]
    assert json.loads(shared.tell("/store"))["people"]["the-owner"] == []  # the one who published the script learns nothing


def test_other_sites_cannot_use_the_login(shared, site):
    """A page may make the browser send a form with the login, but never as JSON."""
    allow(shared, "anna")
    for type_ in ("text/plain", "application/x-www-form-urlencoded", "multipart/form-data"):
        assert ask(shared, "anna", "start", type_, url=site.at + "/a.bin")["error"] == "only the extension may use this script"
    assert ask(shared, "anna", "list") == {"transfers": []}


def test_a_permission_is_missing(shared):
    allow(shared, "anna", "all=no")
    assert ask(shared, "anna", "hello") == {"error": "Ferry does not have all permissions at Google yet", "kind": "login"}


def test_disconnect(shared, site, drive):
    site.files["/a.bin"] = DATA
    for who in ("anna", "ben"):
        allow(shared, who)
        ask(shared, who, "start", url=site.at + "/a.bin", background=True)
    assert ask(shared, "anna", "leave") == {}
    assert "Authorization needed" in ask(shared, "anna", "list")
    known = json.loads(shared.tell("/store"))["people"]
    assert known["anna"] == [] and any(key.startswith("job:") for key in known["ben"])
    assert len(drive.sessions) == 1 and shared.tell("/minute") == "0"  # only the trigger of Ben was left, and it has ended
    assert [file["owner"] for file in drive.files.values() if file["name"] == "a.bin"] == ["ben"]


def test_the_page_after_the_permission(shared):
    allow(shared, "anna")
    with urllib.request.urlopen(urllib.request.Request(shared.at + "/exec", headers={"Cookie": "google=anna"})) as response:
        assert "<h1>Ferry is connected</h1>" in response.read().decode()
