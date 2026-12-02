r"""Make the build Python: an unpruned python-build-standalone CPython (runtime/python.json) with pip.

    python tools/runtime/get_python.py [--out DIR] [--archive PATH] [--runtime-dir DIR]

Checks the archive's SHA-256 against runtime/python.json, extracts it (tarfile filter="data") into a
fresh DIR and prints the path of python.exe. Without --archive the archive named in python.json is
downloaded from its "url" into .cache/runtime-build/download/ first (the only network use of this tool).
Default DIR: .cache/runtime-build/python (python.exe ends up in DIR\python\python.exe).

Any Python 3.11 can run this script to bootstrap; the other tools then run under the build Python.
"""
import argparse
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the tools import each other, also under python -I
import common
from common import ToolError, say

MARKER = ".vblis-build-python"


def download(url, target):
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + ".partial")
    say(f"downloading {url}")
    with urllib.request.urlopen(url, timeout=60) as response, open(partial, "wb") as out:
        while True:
            chunk = response.read(1 << 20)
            if not chunk:
                break
            out.write(chunk)
    partial.replace(target)


def make_build_python(out, archive, python_info):
    """Extracts the archive into a fresh `out`; returns the path of python.exe."""
    out = common.fresh_dir(out, MARKER)
    folder = common.extract_python_archive(archive, python_info, out)
    return folder / "python.exe"


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--out", default=str(common.DEFAULT_BUILD_PYTHON_DIR))
    parser.add_argument("--archive")
    parser.add_argument("--runtime-dir", default=str(common.RUNTIME_DIR))
    args = parser.parse_args(argv)
    info = common.load_python_json(args.runtime_dir)
    archive = args.archive
    if not archive:
        archive = common.DEFAULT_PBS_ARCHIVE_DIR / info["file"]
        if not archive.is_file():
            download(info["url"], archive)
    exe = make_build_python(args.out, archive, info)
    say(f"python {info['id']} (SHA-256 checked)")
    say(str(exe))
    return 0


if __name__ == "__main__":
    sys.exit(common.run_tool(main))
