"""Is there a newer VBLIS release? The check for servers (Linux, Docker, macOS server mode), where the web
interface's content security policy only allows its own server, so the browser can't ask GitHub itself: the
owner's browser calls GET /app/updates?check=1 and the backend asks. The desktop app checks in Electron.

Releases are GitHub releases of this repository, tagged vX.Y.Z or vX.Y.Z-pre (v0.10.1-rc.1). The
runtime-packs release is no app release (its tag is no version), drafts are never listed, and a pre-release
is offered only to a copy that is a pre-release itself. Nothing is downloaded or installed here: the result
says what the newest version is, where its release page is and what its release notes say. A check that
fails keeps the newest version known from the last check that worked, so a short network problem does not
hide an update that was already found.

The request goes through outgoing_proxy: the proxy chosen in Settings of the desktop app (its backend also
answers an owner's browser on another device), else the usual proxy variables.

Versions follow semantic versioning's precedence: 0.10.1-rc.1 < 0.10.1-rc.2 < 0.10.1 < 0.10.2, and numbers
compare as numbers (0.10.0 > 0.9.0)."""
import datetime
import ipaddress
import json
import os
import re
import ssl
import threading
import urllib.error
import urllib.parse
import urllib.request

from outgoing_proxy import open_url
from version import VERSION

REPO = "opoeci6/VBLIS-vlm-based-local-image-search"
RELEASES_URL = f"https://api.github.com/repos/{REPO}/releases?per_page=30"
PAGE_PREFIX = f"https://github.com/{REPO}/releases/"
PAGE_FALLBACK = f"https://github.com/{REPO}/releases"
ENV_URL = "VBLIS_UPDATE_RELEASES_URL"   # replaces RELEASES_URL (https, or http to this computer), for tests
TIMEOUT_SECONDS = 15
MAX_BYTES = 8 * 1024 * 1024   # as in the desktop app: 30 releases with long notes
MAX_NOTES_CHARS = 20000

OFFLINE = "offline"          # no answer: no network, DNS, timeout
UNAVAILABLE = "unavailable"  # an answer that is no list of releases: rate limit, outage, bad JSON

_NUMBER = r"(0|[1-9][0-9]*)"
_IDENTIFIER = r"(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
# Control characters except line feed and tab, and the characters that reverse the direction of text
_NOT_IN_NOTES = re.compile("[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]")
_VERSION = re.compile(rf"^v?{_NUMBER}\.{_NUMBER}\.{_NUMBER}(?:-({_IDENTIFIER}(?:\.{_IDENTIFIER})*))?$")


def parse_version(text):
    """A sort key for 'MAJOR.MINOR.PATCH' or 'MAJOR.MINOR.PATCH-pre.release' (a leading v is fine), or None
    when the text is no version. Keys compare as semantic versioning's precedence does."""
    if not isinstance(text, str):
        return None
    match = _VERSION.match(text)
    if not match:
        return None
    major, minor, patch, pre = match.groups()
    # A release (no pre part) is above every pre-release of the same numbers
    if pre is None:
        return (int(major), int(minor), int(patch), 1, ())
    # A number is below a word, and a shorter list below a longer one that starts the same way
    parts = tuple((0, int(p), "") if p.isdigit() else (1, 0, p) for p in pre.split("."))
    return (int(major), int(minor), int(patch), 0, parts)


def is_prerelease(text):
    key = parse_version(text)
    return key is not None and key[3] == 0


def compare_versions(a, b):
    """-1, 0 or 1 for a below, equal to or above b. Raises ValueError for text that is no version."""
    key_a, key_b = parse_version(a), parse_version(b)
    if key_a is None or key_b is None:
        raise ValueError(f"not a version: {a if key_a is None else b!r}")
    return (key_a > key_b) - (key_a < key_b)


def _is_loopback(host):
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def releases_url(env=None):
    """The releases list's URL: VBLIS_UPDATE_RELEASES_URL when it is https, or http to this computer
    (localhost, 127.x, ::1); anything else is ignored."""
    value = (os.environ if env is None else env).get(ENV_URL)
    if not value:
        return RELEASES_URL
    try:
        parts = urllib.parse.urlsplit(value.strip())
        host = parts.hostname
    except ValueError:
        return RELEASES_URL
    if not host:
        return RELEASES_URL
    if parts.scheme == "https" or (parts.scheme == "http" and _is_loopback(host)):
        return value.strip()
    return RELEASES_URL


def _ssl_context():
    """certifi's list of certificate authorities when it is there (huggingface_hub brings it and uses it too):
    Windows' own store may lack a root that Windows only fetches when its own programs ask, which Python can't
    do (CERTIFICATE_VERIFY_FAILED on api.github.com on a PC that never needed that root). Else the default."""
    try:
        import certifi
    except ImportError:
        return ssl.create_default_context()
    return ssl.create_default_context(cafile=certifi.where())


def _fetch(url):
    """(status, body) of a GET. Raises OSError when there is no answer (URLError and timeouts are OSErrors)."""
    request = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": f"VBLIS/{VERSION}",
    })
    try:
        with open_url(request, TIMEOUT_SECONDS, _ssl_context()) as response:
            return response.status, response.read(MAX_BYTES)
    except urllib.error.HTTPError as e:   # an answer, with a status: 403 when rate limited, 5xx in an outage
        e.close()
        return e.code, b""


def _page_url(release):
    url = release.get("html_url")
    return url if isinstance(url, str) and url.startswith(PAGE_PREFIX) else PAGE_FALLBACK


def _clean_notes(body):
    """The release's text for showing: line ends as \\n, no control or direction-changing characters, no
    blank edges, at most MAX_NOTES_CHARS (cut at a line end when there is one, with a mark that it was cut).
    None when there is no text. The desktop app does the same to the text it gets from GitHub."""
    if not isinstance(body, str):
        return None
    text = _NOT_IN_NOTES.sub("", body.replace("\r\n", "\n").replace("\r", "\n")).strip()
    if not text:
        return None
    if len(text) > MAX_NOTES_CHARS:
        text = text[:MAX_NOTES_CHARS]
        end = text.rfind("\n")
        if end > 0:
            text = text[:end]
        text += "\n\n…"
    return text


def newest(releases, current):
    """The newest release of the list that is strictly above `current`, as {"version", "published_at", "url",
    "notes"}, or None. Drafts, tags that are no versions and (unless `current` is a pre-release) pre-releases are skipped."""
    current_key = parse_version(current)
    allow_pre = is_prerelease(current)
    best_key, best = None, None
    for release in releases:
        if not isinstance(release, dict) or release.get("draft") is True:
            continue
        tag = release.get("tag_name")
        key = parse_version(tag)
        if key is None:
            continue
        if (release.get("prerelease") is True or key[3] == 0) and not allow_pre:
            continue
        if current_key is not None and key <= current_key:
            continue
        if best_key is None or key > best_key:
            published = release.get("published_at")
            best_key = key
            best = {
                "version": tag[1:] if tag.startswith("v") else tag,
                "published_at": published if isinstance(published, str) else None,
                "url": _page_url(release),
                "notes": _clean_notes(release.get("body")),
            }
    return best


def _result(current, latest, now, error):
    now = now or datetime.datetime.now(datetime.timezone.utc)
    if now.tzinfo is not None:
        now = now.astimezone(datetime.timezone.utc)
    return {"version": current, "latest": latest, "checked_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "error": error}


def _check_once(current, fetch, now, known=None):
    """`known` is the newest version of the last check that worked: a check that fails keeps it."""
    known = None if known is None else dict(known)
    try:
        status, body = (fetch or _fetch)(releases_url())
    except (OSError, ValueError):   # no network; ValueError: a malformed URL from the override
        return _result(current, known, now, OFFLINE)
    if status != 200:
        return _result(current, known, now, UNAVAILABLE)
    try:
        releases = json.loads(body)
    except (TypeError, ValueError):
        return _result(current, known, now, UNAVAILABLE)
    if not isinstance(releases, list):
        return _result(current, known, now, UNAVAILABLE)
    return _result(current, newest(releases, current), now, None)


_lock = threading.Lock()         # guards _last and _generation
_check_lock = threading.Lock()   # one check at a time
_last = None
_generation = 0                  # counts finished checks


def _copy(result):
    return {**result, "latest": None if result["latest"] is None else dict(result["latest"])}


def state():
    """The last result, with no network; before any check, no latest version, no time and no error."""
    with _lock:
        if _last is not None:
            return _copy(_last)
    return {"version": VERSION, "latest": None, "checked_at": None, "error": None}


def check(current=VERSION, fetch=None, now=None):
    """Ask GitHub for the releases and remember the result. `fetch(url)` returns (status, body bytes) or raises
    OSError (tests); `now` is a datetime. Only one check runs at a time: a caller that arrives while another
    runs waits for it and gets its result instead of asking again."""
    global _last, _generation
    with _lock:
        seen = _generation
    with _check_lock:
        with _lock:
            if _generation != seen and _last is not None:
                return _copy(_last)
            known = None if _last is None else _last["latest"]
        result = _check_once(current, fetch, now, known)
        with _lock:
            _last = result
            _generation += 1
        return _copy(result)
