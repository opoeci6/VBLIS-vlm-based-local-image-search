r"""Stage the parts of the Windows app that are not runtime packs: the bundled Python and the api source.

    python tools/runtime/stage_app.py [--out DIR] [--archive PATH] [--vcruntime-dir DIR]
    python tools/runtime/stage_app.py --check DIR

Default --out is .cache/app-stage. It gets:
  python/      python-build-standalone extracted fresh from the archive (SHA-256 checked against
               runtime/python.json), pruned with the "python" rules of runtime/prune.txt, the six VC++
               runtime DLLs of ONE redistributable version next to python.exe (they replace PBS's own two),
               Lib precompiled (UNCHECKED_HASH .pyc with a relative file name)
  api/         the git-tracked files of api/ that pass an explicit allowlist (api/*.py, api/routers/*.py,
               api/place_data/places.npz), precompiled the same way. A tracked file that is on neither
               the allowlist nor the exclusion list FAILS the stage, so a new file is never dropped
               silently. .env, data, models and caches are never copied (they are not tracked).
  stage.json   python id, VC++ version and source folder, file counts and sizes

The archive defaults to .cache/runtime-build/download/<file from python.json> (get_python.py
downloads it there when it is missing and no --archive is given; this tool does not download).
--vcruntime-dir: a folder with vcruntime140.dll, vcruntime140_1.dll, msvcp140.dll, msvcp140_1.dll,
vcruntime140_threads.dll and msvcp140_atomic_wait.dll. Default: the newest
VC\Redist\MSVC\*\x64\Microsoft.VC14*.CRT of the Visual Studio that vswhere finds, else System32. All
six must have the identical file version.

--check DIR recounts the files and bytes of DIR/python and DIR/api and compares them with DIR/stage.json (and
the python id with runtime/python.json): the release build uses it on the staged folder that it downloaded
as an artifact. It needs no build Python.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the tools import each other, also under python -I
import common
import prune_rules
from common import ToolError, say

API_EXCLUDED_EXACT = frozenset({"api/.backend.lock", "api/constraints.txt", "api/requirements.txt"})
API_PLACE_DATA = "api/place_data/places.npz"
STAGE_MARKER = "stage.json"


# ---------------------------------------------------------------- the api allowlist

def select_api_files(tracked):
    """Splits git-tracked paths (posix, relative to the repo root) into (selected, excluded, unknown)."""
    selected, excluded, unknown = [], [], []
    for path in sorted(tracked):
        parts = path.split("/")
        name = parts[-1]
        if parts[0] != "api" or len(parts) < 2:
            unknown.append(path)
        elif (path in API_EXCLUDED_EXACT or (len(parts) > 2 and parts[1] in ("tools", "tests"))
              or (len(parts) == 2 and name.endswith(".spec"))):
            excluded.append(path)
        elif (len(parts) == 2 and name.endswith(".py")) or \
                (len(parts) == 3 and parts[1] == "routers" and name.endswith(".py")) or path == API_PLACE_DATA:
            selected.append(path)
        else:
            unknown.append(path)
    return selected, excluded, unknown


def tracked_api_files():
    result = subprocess.run(["git", "ls-files", "-z", "api"], cwd=str(common.REPO), capture_output=True, check=False)
    if result.returncode != 0:
        raise ToolError("git ls-files failed: " + result.stderr.decode("utf-8", "replace").strip())
    return [p for p in result.stdout.decode("utf-8").split("\0") if p]


def stage_api(dest, tracked=None, repo=common.REPO):
    """Copies the allowlisted api files into dest; returns (copied relative paths, excluded paths)."""
    tracked = tracked_api_files() if tracked is None else tracked
    selected, excluded, unknown = select_api_files(tracked)
    if unknown:
        raise ToolError("tracked files in api/ that are on neither the allowlist nor the exclusion list "
                        "(decide in tools/runtime/stage_app.py): " + ", ".join(unknown))
    copied = []
    for path in selected:
        source = Path(repo) / path
        if not source.is_file():
            raise ToolError(f"{path} is tracked but missing from the working tree")
        target = Path(dest) / path.split("/", 1)[1]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        copied.append(path.split("/", 1)[1])
    return copied, excluded


# ---------------------------------------------------------------- the VC++ runtime

def read_file_version(path):
    """The binary file version of a DLL as 'a.b.c.d' (ctypes, Windows only)."""
    import ctypes
    from ctypes import wintypes

    class VS_FIXEDFILEINFO(ctypes.Structure):
        _fields_ = [(n, wintypes.DWORD) for n in (
            "dwSignature", "dwStrucVersion", "dwFileVersionMS", "dwFileVersionLS", "dwProductVersionMS",
            "dwProductVersionLS", "dwFileFlagsMask", "dwFileFlags", "dwFileOS", "dwFileType", "dwFileSubtype",
            "dwFileDateMS", "dwFileDateLS")]

    version = ctypes.WinDLL("version", use_last_error=True)
    version.GetFileVersionInfoSizeW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
    version.GetFileVersionInfoSizeW.restype = wintypes.DWORD
    version.GetFileVersionInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
    version.GetFileVersionInfoW.restype = wintypes.BOOL
    version.VerQueryValueW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p),
                                       ctypes.POINTER(wintypes.UINT)]
    version.VerQueryValueW.restype = wintypes.BOOL
    path = str(path)
    size = version.GetFileVersionInfoSizeW(path, None)
    if not size:
        raise ToolError(f"{path} has no version resource")
    buffer = ctypes.create_string_buffer(size)
    if not version.GetFileVersionInfoW(path, 0, size, buffer):
        raise ToolError(f"cannot read the version of {path}")
    pointer, length = ctypes.c_void_p(), wintypes.UINT()
    if not version.VerQueryValueW(buffer, "\\", ctypes.byref(pointer), ctypes.byref(length)) or not length.value:
        raise ToolError(f"{path} has no fixed file version")
    info = ctypes.cast(pointer, ctypes.POINTER(VS_FIXEDFILEINFO)).contents
    return (f"{info.dwFileVersionMS >> 16}.{info.dwFileVersionMS & 0xFFFF}."
            f"{info.dwFileVersionLS >> 16}.{info.dwFileVersionLS & 0xFFFF}")


def check_vcruntime(folder, reader=read_file_version):
    """All six DLLs exist in folder and have the identical file version; returns that version."""
    folder = Path(folder)
    missing = [name for name in common.VC_RUNTIME_DLLS if not (folder / name).is_file()]
    if missing:
        raise ToolError(f"{folder} lacks {', '.join(missing)}")
    versions = {name: reader(folder / name) for name in common.VC_RUNTIME_DLLS}
    if len(set(versions.values())) != 1:
        raise ToolError(f"the VC++ runtime DLLs in {folder} are from different versions: "
                        + ", ".join(f"{name} {version}" for name, version in versions.items()))
    return next(iter(versions.values()))


def default_vcruntime_dir():
    """The newest complete Visual Studio redistributable folder, else System32."""
    candidates = []
    program_files = os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)"
    vswhere = Path(program_files) / "Microsoft Visual Studio" / "Installer" / "vswhere.exe"
    if vswhere.is_file():
        result = subprocess.run([str(vswhere), "-latest", "-products", "*", "-property", "installationPath"],
                                capture_output=True, text=True, check=False)
        install = result.stdout.strip().splitlines()
        if result.returncode == 0 and install:
            redist = Path(install[0]) / "VC" / "Redist" / "MSVC"
            for crt in redist.glob("*/x64/Microsoft.VC14*.CRT") if redist.is_dir() else []:
                try:
                    key = tuple(int(p) for p in crt.parents[1].name.split("."))
                except ValueError:
                    continue
                if all((crt / name).is_file() for name in common.VC_RUNTIME_DLLS):
                    candidates.append((key, crt))
    if candidates:
        return max(candidates)[1]
    return Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"


# ---------------------------------------------------------------- staging

def stage_python(dest, archive, python_info, rules, vcruntime_dir, workers=None):
    """Builds <dest> (the bundled Python folder). Returns a report dict."""
    dest = Path(dest)
    parent = dest.parent / "_pbs"
    parent.mkdir()
    folder = common.extract_python_archive(archive, python_info, parent)
    shutil.move(str(folder), str(dest))
    parent.rmdir()
    removed = prune_rules.apply_rules(dest, rules, "python")
    for name in common.VC_RUNTIME_DLLS:
        shutil.copyfile(Path(vcruntime_dir) / name, dest / name)
    emptied = common.remove_empty_dirs(dest)
    lib = dest / "Lib"
    if not lib.is_dir():
        raise ToolError(f"{dest} has no Lib folder")
    compiled = common.compile_tree(dest, workers=workers, only_under=lib,
                                   nocompile=prune_rules.nocompile_paths(rules, "python"))
    emptied += common.remove_empty_dirs(dest)
    return {"pruned_files": sum(r["files"] for r in removed.values()),
            "pruned_bytes": sum(r["bytes"] for r in removed.values()),
            "empty_folders_removed": len(emptied), "py_files": compiled["py_files"], "pyc_files": compiled["pyc_files"]}


def stage_app(out, archive, vcruntime_dir=None, runtime_dir=common.RUNTIME_DIR, workers=None):
    runtime_dir = Path(runtime_dir)
    python_info = common.load_python_json(runtime_dir)
    common.check_build_python(python_info)
    rules = prune_rules.load_rules(runtime_dir / "prune.txt")
    vcruntime_dir = Path(vcruntime_dir) if vcruntime_dir else default_vcruntime_dir()
    vc_version = check_vcruntime(vcruntime_dir)
    say(f"VC++ runtime {vc_version} from {vcruntime_dir}")
    out = common.fresh_dir(out, STAGE_MARKER)

    python_report = stage_python(out / "python", archive, python_info, rules, vcruntime_dir, workers)
    python_stats = common.tree_stats(out / "python")
    say(f"python: {python_stats['files']} files, {python_stats['bytes']:,} bytes "
        f"({python_report['pyc_files']} .pyc compiled, {python_report['pruned_bytes']:,} bytes pruned)")

    api_dir = out / "api"
    api_dir.mkdir()
    copied, excluded = stage_api(api_dir)
    compiled = common.compile_tree(api_dir, workers=1)
    api_stats = common.tree_stats(api_dir)
    say(f"api: {len(copied)} source files copied ({len(excluded)} tracked files excluded), "
        f"{compiled['pyc_files']} .pyc, {api_stats['files']} files, {api_stats['bytes']:,} bytes")

    report = {
        "python": python_info["id"], "python_archive_sha256": python_info["sha256"],
        "vcruntime": {"version": vc_version, "source": str(vcruntime_dir), "files": list(common.VC_RUNTIME_DLLS)},
        "python_dir": dict(python_stats, **python_report),
        "api_dir": dict(api_stats, sources=len(copied), pyc_files=compiled["pyc_files"], excluded=excluded),
    }
    common.write_text_lf(out / STAGE_MARKER, json.dumps(report, indent=2) + "\n")
    return report


def check_stage(folder, runtime_dir=common.RUNTIME_DIR):
    """The staged folder is the one stage.json describes: the python id, and the file count and byte
    count of python/ and api/. Returns the report of stage.json."""
    folder = Path(folder)
    try:
        report = json.loads((folder / STAGE_MARKER).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise ToolError(f"cannot read {folder / STAGE_MARKER}: {e}") from None
    python_info = common.load_python_json(runtime_dir)
    if not isinstance(report, dict) or report.get("python") != python_info["id"]:
        raise ToolError(f"{folder / STAGE_MARKER} is for python "
                        f"{report.get('python') if isinstance(report, dict) else None!r}, "
                        f"runtime/python.json says {python_info['id']!r}")
    for name in ("python_dir", "api_dir"):
        recorded = report.get(name)
        sub = folder / name.split("_")[0]
        if not isinstance(recorded, dict) or not sub.is_dir():
            raise ToolError(f"{name}: missing from {folder / STAGE_MARKER}, or {sub} is not a folder")
        actual = common.tree_stats(sub)
        if (actual["files"], actual["bytes"]) != (recorded.get("files"), recorded.get("bytes")):
            raise ToolError(f"{sub} has {actual['files']} files and {actual['bytes']:,} bytes, "
                            f"{STAGE_MARKER} says {recorded.get('files')} files and {recorded.get('bytes')} bytes")
    for required in ("python/python.exe", "api/runtime_boot.py", "api/runtime_extract.py"):
        if not (folder / required).is_file():
            raise ToolError(f"{folder / required} is missing")
    return report


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--out", default=str(common.STAGE_DIR))
    parser.add_argument("--archive")
    parser.add_argument("--vcruntime-dir")
    parser.add_argument("--runtime-dir", default=str(common.RUNTIME_DIR))
    parser.add_argument("--workers", type=int)
    parser.add_argument("--check", metavar="DIR", help="only check that DIR matches its stage.json")
    args = parser.parse_args(argv)
    if args.check:
        report = check_stage(args.check, args.runtime_dir)
        say(f"{args.check}: python {report['python']}, python/ {report['python_dir']['files']} files "
            f"{report['python_dir']['bytes']:,} bytes, api/ {report['api_dir']['files']} files "
            f"{report['api_dir']['bytes']:,} bytes: as stage.json says")
        return 0
    info = common.load_python_json(args.runtime_dir)
    archive = args.archive or common.DEFAULT_PBS_ARCHIVE_DIR / info["file"]
    stage_app(args.out, archive, args.vcruntime_dir, args.runtime_dir, args.workers)
    say(f"staged in {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(common.run_tool(main))
