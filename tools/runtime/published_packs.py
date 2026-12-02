r"""What the `runtime-packs` release already holds, and what a CI run has to upload. Standard library only.

    python tools/runtime/published_packs.py status --ids FILE --variants cuda,cpu --base-url URL [--github-output FILE]
    python tools/runtime/published_packs.py fetch --ids FILE [--kinds K,K] --base-url URL --out DIR
    python tools/runtime/published_packs.py check-local --ids FILE [--kinds K,K] --packs-dir DIR
    python tools/runtime/published_packs.py upload-plan --ids FILE --assets FILE --packs-dir DIR --stage DIR
        --out FILE --base-url URL
    python tools/runtime/published_packs.py verify --plan FILE --assets FILE --base-url URL

--ids is the JSON of pack_id.py --all ({kind: id}). The release layout (see tools/runtime/README.md):
<kind>-<id>.tar.xz[.NNN] for the parts and <kind>-<id>.pack.json, the pack.json that build_pack.py
wrote, uploaded AFTER the parts: it is the "this pack is complete" marker.

  status       GETs <base-url><kind>-<id>.pack.json for the kinds the variants need. 404: not published.
               200: the file is validated (kind, id, python id, part names, sizes, hashes). Anything else
               (after retries) is an error: a failure is never read as "not published". Prints the JSON
               {"ids", "build", "reuse"}; --github-output appends ids=, build= and reuse= lines.
  fetch        Downloads the packs into <out>/<kind>-<id>/{parts, pack.json}: parts first, each checked
               for size (it stops past the declared size) and SHA-256, written under a .partial name and
               renamed after the check, pack.json last.
  check-local  Every pack of --ids has a folder in --packs-dir with a valid pack.json (the planned kind,
               id and python id) and every part with the declared size; no other folder is there.
  upload-plan  Compares the local packs with the release's assets (the JSON of the GitHub API, or a list of
               assets) and writes the plan: parts first, then the <kind>-<id>.pack.json files (copied
               into --stage under that name). An asset that is absent is uploaded; one with the same
               size and SHA-256 is skipped; any other (other size or hash, a state other than "uploaded")
               is a conflict and fails. Nothing is ever replaced or deleted. A kind with no local folder
               must already be published. An asset without a digest is downloaded anonymously and hashed.
  verify       After the upload: every file of the plan is in the (freshly read) assets with the right size
               and digest, and every pack.json is fetched anonymously and compared with the local one.

Every request is anonymous (no credentials, ever), because the app downloads the same way. Only https
(http to 127.0.0.1, localhost and ::1 for tests); a redirect to another https host is followed, a redirect
from https to http or to a non-loopback http address is refused.
"""
import argparse
import hashlib
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the tools import each other, also under python -I
import common
from common import ToolError, say

USER_AGENT = "vblis-runtime-ci"
RETRIES = 4
BACKOFF_SECONDS = 5.0  # waits 5, 10, 15 s between four attempts
TIMEOUT_SECONDS = 60
MAX_JSON_BYTES = 1_000_000
MAX_PART_BYTES = 2_000_000_000  # build_pack.MAX_PART_SIZE: GitHub allows 2 GiB per release asset
MAX_PARTS = 999
MAX_PACK_BYTES = 12_000_000_000

_PACK_ID = re.compile(r"[0-9a-f]{16}\Z")
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")
_PART_NAME = re.compile(r"[A-Za-z0-9._-]+\Z")
_DIGEST = re.compile(r"sha256:([0-9a-f]{64})\Z")


# ---------------------------------------------------------------- URLs and requests

def is_loopback_host(host):
    return host in ("127.0.0.1", "localhost", "::1")


def check_url(url):
    """https, or http to a loopback address; no credentials."""
    parts = urlsplit(url)
    if not parts.hostname:
        raise ToolError(f"{url!r} is not an address")
    if parts.username or parts.password:
        raise ToolError(f"{url} contains credentials")
    if parts.scheme == "https" or (parts.scheme == "http" and is_loopback_host(parts.hostname)):
        return
    raise ToolError(f"{url} must be an https address")


def check_redirect(old_url, new_url):
    """A redirect may go to another https host. From https to http it never may; from loopback http it
    may only stay on loopback."""
    try:
        check_url(new_url)
    except ToolError as e:
        raise ToolError(f"refused a redirect from {old_url} to {new_url}: {e}") from None
    old, new = urlsplit(old_url), urlsplit(new_url)
    if old.scheme == "https" and new.scheme != "https":
        raise ToolError(f"refused a redirect from {old_url} to {new_url}: https to http")
    if old.scheme == "http" and new.scheme == "http" and not is_loopback_host(new.hostname):
        raise ToolError(f"refused a redirect from {old_url} to {new_url}")


class _SafeRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_redirect(req.full_url, newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_OPENER = urllib.request.build_opener(_SafeRedirect)


def open_url(url, opener=None, timeout=TIMEOUT_SECONDS):
    check_url(url)
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
    return (opener or _OPENER).open(request, timeout=timeout)


class Transient(Exception):
    """A failure worth another attempt: a 5xx, a timeout, a dropped connection, a short download."""


def with_retries(action, what, retries=RETRIES, sleep=time.sleep, backoff=BACKOFF_SECONDS):
    last = None
    for attempt in range(1, retries + 1):
        try:
            return action()
        except Transient as e:
            last = e
            say(f"{what}: {e} (attempt {attempt} of {retries})")
            if attempt < retries:
                sleep(backoff * attempt)
    raise ToolError(f"{what}: failed after {retries} attempts: {last}")


def _transient(error):
    if isinstance(error, urllib.error.HTTPError):
        return Transient(f"HTTP {error.code}")
    return Transient(str(getattr(error, "reason", None) or error) or type(error).__name__)


_NETWORK_ERRORS = (urllib.error.URLError, OSError, http.client.HTTPException)


def get_small(url, limit=MAX_JSON_BYTES, opener=None, sleep=time.sleep, retries=RETRIES):
    """The bytes of a small file, or None when the server says 404. Any other failure raises ToolError
    after the retries."""
    def attempt():
        try:
            with open_url(url, opener) as response:
                data = response.read(limit + 1)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            raise _transient(e) from None
        except _NETWORK_ERRORS as e:
            raise _transient(e) from None
        if len(data) > limit:
            raise ToolError(f"{url} is larger than {limit:,} bytes")
        return data
    return with_retries(attempt, url, retries, sleep)


def stream_sha256(url, size, out=None, opener=None):
    """Streams url once: stops past `size` bytes (ToolError), fewer than `size` is Transient. Writes to
    the open file `out` when given. Returns the SHA-256."""
    digest = hashlib.sha256()
    received = 0
    try:
        with open_url(url, opener) as response:
            declared = response.headers.get("Content-Length")
            if declared is not None and declared.isdigit() and int(declared) != size:
                raise ToolError(f"{url} is {int(declared):,} bytes, expected {size:,}")
            while True:
                chunk = response.read(1 << 20)
                if not chunk:
                    break
                received += len(chunk)
                if received > size:
                    raise ToolError(f"{url} is longer than the expected {size:,} bytes")
                digest.update(chunk)
                if out is not None:
                    out.write(chunk)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            raise ToolError(f"{url} was not found (404)") from None
        raise _transient(e) from None
    except _NETWORK_ERRORS as e:
        raise _transient(e) from None
    if received != size:
        raise Transient(f"truncated: {received:,} of {size:,} bytes")
    return digest.hexdigest()


def remote_sha256(url, size, opener=None, sleep=time.sleep, retries=RETRIES):
    return with_retries(lambda: stream_sha256(url, size, opener=opener), url, retries, sleep)


def download_file(url, dest, size, sha256, opener=None, sleep=time.sleep, retries=RETRIES):
    """dest gets the file only when size and SHA-256 are right (written as dest.partial first). A file
    that is already there and right is kept."""
    dest = Path(dest)
    if dest.is_file() and dest.stat().st_size == size and common.sha256_file(dest) == sha256:
        say(f"{dest.name}: already there, size and SHA-256 are right")
        return
    partial = dest.with_name(dest.name + ".partial")
    dest.parent.mkdir(parents=True, exist_ok=True)

    def attempt():
        with open(partial, "wb") as out:
            actual = stream_sha256(url, size, out, opener)
        if actual != sha256:
            raise ToolError(f"{url} has SHA-256 {actual}, expected {sha256}")

    try:
        started = time.monotonic()
        with_retries(attempt, url, retries, sleep)
        os.replace(partial, dest)
    finally:
        if partial.exists():
            partial.unlink()
    say(f"{dest.name}: {size:,} bytes, SHA-256 ok ({time.monotonic() - started:.0f} s)")


# ---------------------------------------------------------------- the pack.json of a published pack

def expected_part_names(kind, pack_id, count):
    base = f"{kind}-{pack_id}.tar.xz"
    return [base] if count == 1 else [f"{base}.{n:03d}" for n in range(1, count + 1)]


def _count(value, minimum):
    return isinstance(value, int) and not isinstance(value, bool) and value >= minimum


def parse_pack_json(data, kind, pack_id, python_id):
    """The parsed pack.json (bytes in) when it is the pack.json of kind-pack_id for this python, else ToolError."""
    key = f"{kind}-{pack_id}"
    try:
        info = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as e:
        raise ToolError(f"{key}.pack.json is not valid JSON: {e}") from None
    if not isinstance(info, dict):
        raise ToolError(f"{key}.pack.json is not a JSON object")
    if info.get("kind") != kind or info.get("id") != pack_id:
        raise ToolError(f"{key}.pack.json is for {info.get('kind')!r} {info.get('id')!r}, expected {kind} {pack_id}")
    if info.get("python") != python_id:
        raise ToolError(f"{key}.pack.json is for python {info.get('python')!r}, runtime/python.json says {python_id!r}")
    if not _count(info.get("unpacked_bytes"), 1) or not _count(info.get("files"), 1):
        raise ToolError(f"{key}.pack.json: bad unpacked_bytes or files")
    parts = info.get("parts")
    if not isinstance(parts, list) or not parts or len(parts) > MAX_PARTS:
        raise ToolError(f"{key}.pack.json: parts must be a list of 1 to {MAX_PARTS} entries")
    names, total = [], 0
    for part in parts:
        name = part.get("name") if isinstance(part, dict) else None
        if not isinstance(name, str) or not _PART_NAME.match(name) or name.lower().endswith((".json", ".partial")):
            raise ToolError(f"{key}.pack.json: bad part name {name!r}")
        if not _count(part.get("size"), 1) or part["size"] > MAX_PART_BYTES:
            raise ToolError(f"{key}.pack.json: bad size for {name} (1 to {MAX_PART_BYTES:,} bytes)")
        if not isinstance(part.get("sha256"), str) or not _SHA256.match(part["sha256"]):
            raise ToolError(f"{key}.pack.json: bad sha256 for {name}")
        names.append(name)
        total += part["size"]
    if names not in (expected_part_names(kind, pack_id, len(names)),
                     [f"{key}.tar.xz.{n:03d}" for n in range(1, len(names) + 1)]):
        raise ToolError(f"{key}.pack.json: part names must be {key}.tar.xz or {key}.tar.xz.001, .002, ...; got {names[:4]}")
    if total > MAX_PACK_BYTES:
        raise ToolError(f"{key}.pack.json: {total:,} bytes in all, more than the cap of {MAX_PACK_BYTES:,}")
    return info


# ---------------------------------------------------------------- inputs

def load_ids(path, kinds=None):
    """{kind: id} from the JSON of pack_id.py --all, limited to `kinds` (a list) when given."""
    try:
        ids = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as e:
        raise ToolError(f"cannot read {path}: {e}") from None
    if not isinstance(ids, dict) or not ids:
        raise ToolError(f"{path} is not a JSON object of kind -> id")
    for kind, pack_id in ids.items():
        if kind not in common.KINDS or not isinstance(pack_id, str) or not _PACK_ID.match(pack_id):
            raise ToolError(f"{path}: bad entry {kind!r}: {pack_id!r}")
    if kinds is None:
        return dict(ids)
    unknown = [k for k in kinds if k not in ids]
    if unknown:
        raise ToolError(f"{path} has no id for {', '.join(unknown)}")
    return {k: ids[k] for k in kinds}


def split_list(text):
    return None if text is None else [item.strip() for item in text.split(",") if item.strip()]


def needed_kinds(variants):
    """base, then the engine pack of every variant, once each."""
    kinds = ["base"]
    for variant in variants:
        if variant not in common.VARIANTS:
            raise ToolError(f"unknown variant {variant!r} (known: {', '.join(common.VARIANTS)})")
        if common.VARIANTS[variant][1] not in kinds:
            kinds.append(common.VARIANTS[variant][1])
    return kinds


def check_base_url(base_url):
    check_url(base_url)
    if not base_url.endswith("/") or re.search(r"[?#]", base_url):
        raise ToolError(f"--base-url must end with '/' and have no '?' or '#': {base_url}")
    return base_url


def marker_name(kind, pack_id):
    return f"{kind}-{pack_id}.pack.json"


# ---------------------------------------------------------------- status

def plan_status(ids, base_url, python_id, fetch=get_small):
    """ids: {kind: id} of the needed kinds. Returns {"ids", "build", "reuse"}."""
    build, reuse = [], []
    for kind, pack_id in ids.items():
        data = fetch(base_url + marker_name(kind, pack_id))
        if data is None:
            build.append(kind)
        else:
            parse_pack_json(data, kind, pack_id, python_id)  # a damaged marker fails here, it is not "unpublished"
            reuse.append(kind)
    return {"ids": dict(ids), "build": build, "reuse": reuse}


def write_github_output(path, result):
    with open(path, "a", encoding="utf-8", newline="\n") as f:
        for key in ("ids", "build", "reuse"):
            f.write(f"{key}={json.dumps(result[key], separators=(',', ':'))}\n")


# ---------------------------------------------------------------- fetch and check-local

def fetch_pack(base_url, kind, pack_id, out_dir, python_id, opener=None, sleep=time.sleep):
    key = f"{kind}-{pack_id}"
    data = get_small(base_url + marker_name(kind, pack_id), opener=opener, sleep=sleep)
    if data is None:
        raise ToolError(f"{key} is not published at {base_url}")
    info = parse_pack_json(data, kind, pack_id, python_id)
    dest = Path(out_dir) / key
    dest.mkdir(parents=True, exist_ok=True)
    for part in info["parts"]:
        download_file(base_url + part["name"], dest / part["name"], part["size"], part["sha256"], opener, sleep)
    partial = dest / "pack.json.partial"
    partial.write_bytes(data)
    os.replace(partial, dest / "pack.json")
    return info


def check_local(packs_dir, ids, python_id):
    packs_dir = Path(packs_dir)
    infos = {}
    for kind, pack_id in ids.items():
        key = f"{kind}-{pack_id}"
        folder = packs_dir / key
        try:
            data = (folder / "pack.json").read_bytes()
        except OSError as e:
            raise ToolError(f"{key}: cannot read {folder / 'pack.json'}: {e}") from None
        info = parse_pack_json(data, kind, pack_id, python_id)
        for part in info["parts"]:
            path = folder / part["name"]
            if not path.is_file() or path.stat().st_size != part["size"]:
                raise ToolError(f"{key}: {path} is missing or has another size than the {part['size']:,} bytes of pack.json")
        infos[kind] = info
    expected = {f"{kind}-{pack_id}" for kind, pack_id in ids.items()}
    extra = sorted(p.name for p in packs_dir.iterdir() if p.name not in expected)
    if extra:
        raise ToolError(f"unplanned entries in {packs_dir}: {', '.join(extra)}")
    return infos


# ---------------------------------------------------------------- upload plan and verify

def read_assets(path):
    """{name: {"size", "state", "digest"}} from the JSON of the GitHub API: a release object, a list of
    assets, or a list of such lists (gh api --paginate --slurp)."""
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as e:
        raise ToolError(f"cannot read {path}: {e}") from None
    if isinstance(raw, dict):
        raw = raw.get("assets")
    if not isinstance(raw, list):
        raise ToolError(f"{path} holds no list of assets")
    flat = []
    for item in raw:
        flat.extend(item if isinstance(item, list) else [item])
    assets = {}
    for item in flat:
        if (not isinstance(item, dict) or not isinstance(item.get("name"), str)
                or not _count(item.get("size"), 0) or not isinstance(item.get("state"), str)):
            raise ToolError(f"{path}: an asset has no name, size or state: {str(item)[:200]}")
        match = _DIGEST.match(item["digest"]) if isinstance(item.get("digest"), str) else None
        if item["name"] in assets:
            raise ToolError(f"{path}: the asset {item['name']} is listed twice")
        assets[item["name"]] = {"size": item["size"], "state": item["state"], "digest": match.group(1) if match else None}
    return assets


def conflict(name, why):
    return ToolError(f"the release already has {name} but {why}. This workflow never replaces or deletes an "
                     f"asset: look at the release by hand")


def decide(name, size, sha256, assets, remote_hash):
    """'upload' when the asset is absent, 'skip' when it is there with this size and SHA-256 (remote_hash()
    is called only when the release gives no digest), else ToolError."""
    asset = assets.get(name)
    if asset is None:
        clash = [other for other in assets if other.lower() == name.lower()]
        if clash:
            raise conflict(name, f"another asset is named {clash[0]} (names differ only in case)")
        return "upload"
    if asset["state"] != "uploaded":
        raise conflict(name, f"in state {asset['state']!r}, not 'uploaded' (an interrupted upload?)")
    if asset["size"] != size:
        raise conflict(name, f"it has {asset['size']:,} bytes, the new file {size:,}")
    actual = asset["digest"] or remote_hash()
    if actual != sha256:
        raise conflict(name, f"its SHA-256 is {actual}, the new file's {sha256}")
    return "skip"


def build_plan(assets, packs_dir, ids, python_id, stage_dir, base_url, remote_hash=None):
    """The ordered list of files: every part of every local pack, then the pack.json markers.
    remote_hash(name, size) -> SHA-256 of the published asset (anonymous download)."""
    remote_hash = remote_hash or (lambda name, size: remote_sha256(base_url + name, size))
    parts, markers, present = [], [], []
    Path(stage_dir).mkdir(parents=True, exist_ok=True)
    for kind, pack_id in ids.items():
        key = f"{kind}-{pack_id}"
        folder = Path(packs_dir) / key
        marker = marker_name(kind, pack_id)
        if not folder.is_dir():
            asset = assets.get(marker)
            if asset is None or asset["state"] != "uploaded":
                raise ToolError(f"{key} was not built in this run and {marker} is not in the release")
            present.append({"role": "present", "kind": kind, "id": pack_id, "name": marker, "action": "present"})
            continue
        try:
            data = (folder / "pack.json").read_bytes()
        except OSError as e:
            raise ToolError(f"{key}: cannot read pack.json: {e}") from None
        info = parse_pack_json(data, kind, pack_id, python_id)
        for part in info["parts"]:
            path = folder / part["name"]
            if not path.is_file() or path.stat().st_size != part["size"]:
                raise ToolError(f"{path} is missing or has another size than pack.json says")
            if common.sha256_file(path) != part["sha256"]:
                raise ToolError(f"{path} has another SHA-256 than pack.json says")
            action = decide(part["name"], part["size"], part["sha256"], assets,
                            lambda n=part["name"], s=part["size"]: remote_hash(n, s))
            parts.append({"role": "part", "kind": kind, "id": pack_id, "name": part["name"], "path": str(path),
                          "size": part["size"], "sha256": part["sha256"], "action": action})
        staged = Path(stage_dir) / marker
        staged.write_bytes(data)
        sha = common.sha256_bytes(data)
        action = decide(marker, len(data), sha, assets, lambda n=marker, s=len(data): remote_hash(n, s))
        markers.append({"role": "marker", "kind": kind, "id": pack_id, "name": marker, "path": str(staged),
                        "size": len(data), "sha256": sha, "action": action})
    return {"ids": dict(ids), "files": parts + markers + present}


def verify_plan(plan, assets, base_url, python_id, fetch=get_small):
    """Problems (a list of strings) between the plan and the release as it is now."""
    problems, noted = [], 0
    for item in plan["files"]:
        name = item["name"]
        asset = assets.get(name)
        if asset is None:
            problems.append(f"{name} is not in the release")
            continue
        if asset["state"] != "uploaded":
            problems.append(f"{name} is in state {asset['state']!r}")
            continue
        if item["role"] != "present" and asset["size"] != item["size"]:
            problems.append(f"{name} has {asset['size']:,} bytes in the release, expected {item['size']:,}")
        if item["role"] != "present":
            if asset["digest"] is None:
                noted += 1
            elif asset["digest"] != item["sha256"]:
                problems.append(f"{name} has digest {asset['digest']} in the release, expected {item['sha256']}")
        if item["role"] in ("marker", "present"):
            data = fetch(base_url + name)
            if data is None:
                problems.append(f"{name} cannot be fetched anonymously (404)")
            elif item["role"] == "marker":
                if data != Path(item["path"]).read_bytes():
                    problems.append(f"{name} fetched anonymously differs from the local pack.json")
            else:
                try:
                    parse_pack_json(data, item["kind"], item["id"], python_id)
                except ToolError as e:
                    problems.append(str(e))
    return problems, noted


def fetch_after_upload(url, attempts=4, wait=10, sleep=time.sleep):
    """get_small for a file that was uploaded a moment ago: a 404 is tried again a few times, the
    download side of GitHub may lag behind the API for a short while."""
    for attempt in range(attempts):
        data = get_small(url)
        if data is not None:
            return data
        if attempt < attempts - 1:
            say(f"{url}: 404, waiting {wait} s")
            sleep(wait)
    return None


# ---------------------------------------------------------------- command line

def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--runtime-dir", default=str(common.RUNTIME_DIR))
    sub = parser.add_subparsers(dest="command", required=True)

    def add(name, *flags):
        p = sub.add_parser(name)
        for flag in flags:
            p.add_argument(f"--{flag}", required=flag != "kinds", default=None)
        return p

    add("status", "ids", "variants", "base-url").add_argument("--github-output")
    add("fetch", "ids", "kinds", "base-url", "out")
    add("check-local", "ids", "kinds", "packs-dir")
    add("upload-plan", "ids", "assets", "packs-dir", "stage", "out", "base-url")
    add("verify", "plan", "assets", "base-url")
    args = parser.parse_args(argv)
    python_id = common.load_python_json(args.runtime_dir)["id"]

    if args.command == "status":
        ids = load_ids(args.ids, needed_kinds(split_list(args.variants)))
        result = plan_status(ids, check_base_url(args.base_url), python_id)
        say(json.dumps(result, indent=2))
        if args.github_output:
            write_github_output(args.github_output, result)
    elif args.command == "fetch":
        base_url = check_base_url(args.base_url)
        for kind, pack_id in load_ids(args.ids, split_list(args.kinds)).items():
            say(f"fetching {kind}-{pack_id}")
            fetch_pack(base_url, kind, pack_id, args.out, python_id)
    elif args.command == "check-local":
        infos = check_local(args.packs_dir, load_ids(args.ids, split_list(args.kinds)), python_id)
        for kind, info in infos.items():
            say(f"{kind}-{info['id']}: {len(info['parts'])} part(s), "
                f"{sum(p['size'] for p in info['parts']):,} bytes, python {info['python']}")
    elif args.command == "upload-plan":
        plan = build_plan(read_assets(args.assets), args.packs_dir, load_ids(args.ids), python_id, args.stage,
                          check_base_url(args.base_url))
        common.write_text_lf(args.out, json.dumps(plan, indent=2) + "\n")
        for item in plan["files"]:
            say(f"{item['action']:8} {item['role']:7} {item['name']}" + (f" ({item['size']:,} bytes)" if "size" in item else ""))
    else:
        plan = json.loads(Path(args.plan).read_text(encoding="utf-8-sig"))
        problems, noted = verify_plan(plan, read_assets(args.assets), check_base_url(args.base_url), python_id,
                                      fetch_after_upload)
        if problems:
            raise ToolError("the release is not as planned:\n  " + "\n  ".join(problems))
        say(f"the release holds all {len(plan['files'])} files of the plan"
            + (f" ({noted} without a digest from GitHub: size checked only)" if noted else ""))
    return 0


if __name__ == "__main__":
    sys.exit(common.run_tool(main))
