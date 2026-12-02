r"""Write the runtime manifest (schema 1) from the pack.json files that build_pack.py wrote.

    python tools/runtime/make_manifest.py --pack DIR [--pack DIR ...] [--base-url URL]
        [--release-page URL] --out FILE

Each DIR is a <out>/<kind>-<id> folder of build_pack.py. Exactly one pack per kind, a base pack is
required, every pack must be for the python in runtime/python.json, and part names must be unique
across the manifest. A variant is added for every engine pack given: cuda (torch-cuda), cpu
(torch-cpu), dml (ort-dml), each as base + engine pack. The file has sorted keys, LF and UTF-8, and
must pass app/electron/runtime/manifest.js validateManifest (node tools/runtime/check_manifest.mjs FILE).
"""
import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the tools import each other, also under python -I
import common
from common import ToolError, say

DEFAULT_BASE_URL = "https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/download/runtime-packs/"
DEFAULT_RELEASE_PAGE = "https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/tag/runtime-packs"

_PACK_ID = re.compile(r"[0-9a-f]{16}\Z")
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")
_PART_NAME = re.compile(r"[A-Za-z0-9._-]+\Z")
_VARIANT_OF = {"torch-cuda": "cuda", "torch-cpu": "cpu", "ort-dml": "dml"}


def read_pack(pack_dir):
    path = Path(pack_dir) / "pack.json"
    try:
        info = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise ToolError(f"cannot read {path}: {e}") from None
    if not isinstance(info, dict):
        raise ToolError(f"{path} is not a JSON object")
    return info


def _is_count(value, minimum=0):
    return isinstance(value, int) and not isinstance(value, bool) and value >= minimum


def check_https_url(value, what):
    """The same rule as manifest.js: https (or http to the loopback address for base_url), no
    credentials, no query or fragment."""
    if not isinstance(value, str) or not value or len(value) > 2048 or re.search(r"[?#]", value):
        raise ToolError(f"{what} is empty, too long or has '?' or '#'")
    parts = urlsplit(value)
    loopback = parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost", "::1")
    if (parts.scheme != "https" and not (loopback and what == "base_url")) or not parts.hostname:
        raise ToolError(f"{what} must be an https address")
    if parts.username or parts.password:
        raise ToolError(f"{what} must not contain credentials")


def validate_manifest(manifest):
    """The checks of manifest.js validateManifest, in Python. Raises ToolError."""
    if not isinstance(manifest, dict) or manifest.get("schema") != 1:
        raise ToolError("the manifest has no schema 1")
    if not isinstance(manifest.get("python"), str) or not manifest["python"]:
        raise ToolError('"python" is missing')
    check_https_url(manifest.get("base_url"), "base_url")
    check_https_url(manifest.get("release_page"), "release_page")
    packs = manifest.get("packs")
    if not isinstance(packs, dict) or not packs:
        raise ToolError('"packs" is missing')
    extractor = common.load_extractor()
    names = set()
    for key, pack in packs.items():
        if not isinstance(pack, dict):
            raise ToolError(f"pack {key} must be an object")
        kind, pack_id = pack.get("kind"), pack.get("id")
        if kind not in common.KINDS:
            raise ToolError(f"pack {key}: unknown kind {kind!r}")
        if not isinstance(pack_id, str) or not _PACK_ID.match(pack_id):
            raise ToolError(f"pack {key}: bad id")
        if key != f"{kind}-{pack_id}":
            raise ToolError(f"pack {key}: the key must be <kind>-<id>")
        if not _is_count(pack.get("unpacked_bytes")) or not _is_count(pack.get("files")):
            raise ToolError(f"pack {key}: bad unpacked_bytes or files")
        parts = pack.get("parts")
        if not isinstance(parts, list) or not parts:
            raise ToolError(f"pack {key}: no parts")
        for part in parts:
            name = part.get("name") if isinstance(part, dict) else None
            if (not isinstance(name, str) or not _PART_NAME.match(name) or extractor.unsafe_reason(name)
                    or name.lower().endswith((".partial", ".json"))):
                raise ToolError(f"pack {key}: bad part name {name!r}")
            if name.lower() in names:
                raise ToolError(f"pack {key}: part name {name} is used twice")
            names.add(name.lower())
            if not _is_count(part.get("size"), 1):
                raise ToolError(f"pack {key}: bad size for {name}")
            if not isinstance(part.get("sha256"), str) or not _SHA256.match(part["sha256"]):
                raise ToolError(f"pack {key}: bad sha256 for {name}")
    variants = manifest.get("variants")
    if not isinstance(variants, dict) or not variants:
        raise ToolError('"variants" is missing')
    for name, variant in variants.items():
        if name not in ("cuda", "cpu", "dml"):
            raise ToolError(f"unknown variant {name!r}")
        if not isinstance(variant, dict) or variant.get("engine") not in ("torch", "onnx"):
            raise ToolError(f"variant {name}: bad engine")
        keys = variant.get("packs")
        if not isinstance(keys, list) or len(keys) < 2:
            raise ToolError(f"variant {name}: needs a base pack and an engine pack")
        if len(set(keys)) != len(keys):
            raise ToolError(f"variant {name}: a pack is listed twice")
        for index, key in enumerate(keys):
            if key not in packs:
                raise ToolError(f"variant {name}: unknown pack {key!r}")
            if (index == 0) != (packs[key]["kind"] == "base"):
                raise ToolError(f"variant {name}: the base pack must come first, and only first")


def build_manifest(pack_infos, python_id, base_url=DEFAULT_BASE_URL, release_page=DEFAULT_RELEASE_PAGE):
    """pack_infos: the parsed pack.json files. Returns the manifest dict (validated)."""
    packs = {}
    kinds = {}
    for info in pack_infos:
        kind, pack_id = info.get("kind"), info.get("id")
        if info.get("python") != python_id:
            raise ToolError(f"pack {kind}-{pack_id} is for python {info.get('python')!r}, "
                            f"runtime/python.json says {python_id!r}")
        if kind in kinds:
            raise ToolError(f"two packs of kind {kind}: {kinds[kind]} and {pack_id}")
        kinds[kind] = pack_id
        parts = info.get("parts")
        if not isinstance(parts, list) or not parts:
            raise ToolError(f"pack {kind}-{pack_id} has no parts")
        packs[f"{kind}-{pack_id}"] = {
            "kind": kind, "id": pack_id, "unpacked_bytes": info.get("unpacked_bytes"), "files": info.get("files"),
            "parts": [{"name": p.get("name"), "size": p.get("size"), "sha256": p.get("sha256")} for p in parts],
        }
    if "base" not in kinds:
        raise ToolError("a base pack is required")
    variants = {}
    for kind, variant in _VARIANT_OF.items():
        if kind in kinds:
            engine = common.VARIANTS[variant][0]
            variants[variant] = {"engine": engine, "packs": [f"base-{kinds['base']}", f"{kind}-{kinds[kind]}"]}
    if not variants:
        raise ToolError("give at least one engine pack (torch-cuda, torch-cpu or ort-dml)")
    manifest = {"schema": 1, "python": python_id, "base_url": base_url, "release_page": release_page,
                "packs": packs, "variants": variants}
    validate_manifest(manifest)
    return manifest


def manifest_text(manifest):
    return json.dumps(manifest, indent=2, sort_keys=True) + "\n"


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--pack", action="append", required=True, metavar="DIR")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--release-page", default=DEFAULT_RELEASE_PAGE)
    parser.add_argument("--out", required=True)
    parser.add_argument("--runtime-dir", default=str(common.RUNTIME_DIR))
    args = parser.parse_args(argv)
    python_id = common.load_python_json(args.runtime_dir)["id"]
    manifest = build_manifest([read_pack(d) for d in args.pack], python_id, args.base_url, args.release_page)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    common.write_text_lf(out, manifest_text(manifest))
    say(f"wrote {out}: {len(manifest['packs'])} packs, variants {', '.join(manifest['variants'])}")
    return 0


if __name__ == "__main__":
    sys.exit(common.run_tool(main))
