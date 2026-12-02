r"""The id of a runtime pack: the first 16 hex digits of a SHA-256 over everything that decides the
pack's content.

    python tools/runtime/pack_id.py --kind torch-cpu
    python tools/runtime/pack_id.py --all           # JSON {kind: id}

Inputs (JSON with sorted keys and compact separators):
    recipe  BUILD_RECIPE below
    kind    the pack kind
    python  the id in runtime/python.json ("3.11.18+20261124")
    lock    SHA-256 of runtime/locks/<kind>.txt with CRLF turned into LF
    prune   SHA-256 of the canonical form of the "packs" prune rules (prune_rules.canonical_scope):
            comments, reasons and "python" rules do not change it; nocompile rules do
    pyc     "unchecked-hash" (how the bytecode is compiled)
Every input file is normalised to LF before it is hashed: Windows CI checkouts use core.autocrlf=true.

A published pack is never overwritten: when any input changes, the id changes.
"""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the tools import each other, also under python -I
import common
import prune_rules
from common import ToolError

# Bump this whenever build_pack.py would write other bytes for the same inputs: the tar layout, the
# metadata files, the sentinel rule, the way pip is called, the compile options. The tools do not
# change the id by themselves, this number does.
BUILD_RECIPE = 1

PYC_MODE = "unchecked-hash"


def compute_pack_id(kind, runtime_dir=common.RUNTIME_DIR, recipe=BUILD_RECIPE):
    if kind not in common.KINDS:
        raise ToolError(f"unknown pack kind {kind!r}")
    runtime_dir = Path(runtime_dir)
    python = common.load_python_json(runtime_dir)
    lock_path = runtime_dir / "locks" / f"{kind}.txt"
    try:
        lock_hash = common.sha256_bytes(common.normalize_newlines(lock_path.read_bytes()))
    except OSError as e:
        raise ToolError(f"cannot read {lock_path}: {e}") from None
    rules = prune_rules.load_rules(runtime_dir / "prune.txt")
    inputs = {
        "recipe": recipe,
        "kind": kind,
        "python": python["id"],
        "lock": lock_hash,
        "prune": prune_rules.scope_hash(rules, "packs"),
        "pyc": PYC_MODE,
    }
    return common.sha256_bytes(common.canonical_json(inputs).encode("utf-8"))[:16], inputs


def pack_id(kind, runtime_dir=common.RUNTIME_DIR, recipe=BUILD_RECIPE):
    return compute_pack_id(kind, runtime_dir, recipe)[0]


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    which = parser.add_mutually_exclusive_group(required=True)
    which.add_argument("--kind", choices=common.KINDS)
    which.add_argument("--all", action="store_true")
    parser.add_argument("--runtime-dir", default=str(common.RUNTIME_DIR))
    args = parser.parse_args(argv)
    if args.all:
        print(json.dumps({kind: pack_id(kind, args.runtime_dir) for kind in common.KINDS}, indent=2))
    else:
        print(pack_id(args.kind, args.runtime_dir))
    return 0


if __name__ == "__main__":
    sys.exit(common.run_tool(main))
