r"""Start the backend from the bundled Python and the downloaded runtime packs.

The Windows app ships no api.exe. It ships a CPython (resources\python), the api source
(resources\api, this file's folder) and the web interface (resources\web). The Python packages
come as "runtime packs" that the app downloads on first start. This script puts them on
sys.path and then runs main.py, so everything after it is the ordinary command line of the backend.

Run it with the isolated, read-only flags. -I ignores PYTHON* variables, user site folders and
(Python 3.11) the script's own folder; -B writes no __pycache__ (the packs carry precompiled files
and are never modified after they are extracted):

    "<app>\resources\python\python.exe" -I -B -u "<app>\resources\api\runtime_boot.py" ARGS

Electron starts it with the packs in the environment (no ARGS):

    VBLIS_RUNTIME_DIR    the absolute runtime folder (<data dir>\runtime)
    VBLIS_PACKS          the names of the pack folders inside it, separated by ";": the base pack
                         first, then the engine pack. A name is "<kind>-<id>" (kind base,
                         torch-cuda, torch-cpu or ort-dml; id 16 lowercase hex digits); the
                         expected kind and id come from it and must match the folder's marker.
                         Needs VBLIS_RUNTIME_DIR, and cannot be combined with --vblis-runtime.
    VBLIS_ENGINE         "torch" or "onnx"
    VBLIS_RUNTIME_VARIANT  "cuda", "cpu" or "dml"
    VBLIS_DATA_DIR, VBLIS_WEB_DIR, VBLIS_API_TOKEN, VBLIS_EXIT_WITH_PARENT=1

A command-line user (a headless server) lets the script read the installed packs instead:

    "<app>\resources\python\python.exe" -I -B "<app>\resources\api\runtime_boot.py" --data-dir D:\VBLIS-server serve

The packs are looked up in <data dir>\runtime\current.json, or in DIR\current.json with
--vblis-runtime DIR (the option is removed before the backend sees the arguments). Everything else
on the command line goes to main.py unchanged.

Data folder: --data-dir, else VBLIS_DATA_DIR, is used as it is (the order cli.py uses). Without
both, the script picks the folder the way the desktop app does (app/electron/dataDir.js) and sets
VBLIS_DATA_DIR: with "Uninstall VBLIS.exe" in the install folder (an installed build)
%LOCALAPPDATA%\VBLIS (%LOCALAPPDATA%\VBLIS-data when that folder is the install folder or lies
inside it); otherwise (a portable copy) <install>\VBLIS-data. When a portable copy has no
VBLIS-data and can't make one (unzipped into Program Files), it is %LOCALAPPDATA%\VBLIS-portable,
but only after the desktop app was told to keep the data there (its .portable-data marker);
without the marker the script stops and asks for --data-dir.
The install folder is two levels above this file, and it must contain VBLIS.exe; otherwise the
script stops and asks for --data-dir, so nothing is ever written into an unknown folder.

Output: stdout and stderr are switched to UTF-8 (undecodable characters are escaped), so the lines
that the desktop app shows can be decoded as UTF-8.

Exit codes:
    2  bad arguments or environment (also a bad VBLIS_PACKS), or no data folder could be chosen
    3  the runtime is missing or does not match (not downloaded, folder gone, wrong id or kind,
       damaged marker): the desktop app offers "Repair". One line "[Runtime] ..." goes to stderr.
    4  Windows refused to load a file of the backend (Smart App Control or another application control
       policy, error 4551: the packs hold unsigned DLLs). Repair cannot help; one line "[Runtime] ..."
       and the original message go to stderr.
    (any other code comes from the backend)

current.json (schema 1; the desktop app writes it last, after every pack was extracted):

    {"schema": 1, "variant": "cuda" | "cpu" | "dml", "engine": "torch" | "onnx",
     "packs": [{"kind": "base", "id": "<16 hex>", "dir": "base-<id>"},
               {"kind": "torch-cuda" | "torch-cpu" | "ort-dml", "id": "<16 hex>", "dir": "<kind>-<id>"}]}

"dir" must be exactly "<kind>-<id>", a folder inside the runtime folder. cuda and cpu go with the
torch engine, dml with onnx; the second pack's kind is torch-<variant> or ort-dml accordingly.
The variant and the engine are copied to VBLIS_RUNTIME_VARIANT and VBLIS_ENGINE unless already set.

Pack marker: every pack folder holds .vblis-pack.json (schema 1, written by the pack builder):

    {"schema": 1, "id": "<16 hex>", "kind": "base" | "torch-cuda" | "torch-cpu" | "ort-dml",
     "python": "3.11.18+20261124", "files": <int>, "bytes": <int>,
     "sentinels": [{"path": "<relative posix path>", "size": <int>}, ...]}

This script checks that the marker exists, parses, has schema 1, the expected id and the expected
kind. "sentinels" is required (a list, possibly empty); each path follows the member-name rules of
runtime_extract.py and has no "." component, each size is an int of 0 or more. "files" and "bytes" count the pack's files without the two metadata files (.vblis-pack.json,
.vblis-files.txt); runtime_extract.py checks them at extraction and the sentinels at every start.
"""
import json
import os
import re
import runpy
import site
import sys
from pathlib import Path

EXIT_BAD_ARGS = 2
EXIT_RUNTIME = 3
EXIT_APP_CONTROL = 4

# Windows error 4551 (ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION): an application control policy blocked a file
ERROR_APP_CONTROL = 4551

PRODUCT_NAME = "VBLIS"
MARKER_NAME = ".vblis-pack.json"
BASE_KIND = "base"
ENGINE_KINDS = ("torch-cuda", "torch-cpu", "ort-dml")
# variant -> (engine, engine pack kind)
VARIANTS = {"cuda": ("torch", "torch-cuda"), "cpu": ("torch", "torch-cpu"), "dml": ("onnx", "ort-dml")}
_HEX = frozenset("0123456789abcdef")
_PACK_NAME = re.compile(r"(base|torch-cuda|torch-cpu|ort-dml)-([0-9a-f]{16})\Z")


def _say(message):
    print(f"[Runtime] {message}", file=sys.stderr, flush=True)


def _fail(code, message):
    _say(message)
    raise SystemExit(code)


def _is_app_control_block(error):
    """True when `error` is Windows refusing to load a file because of an application control policy
    (Smart App Control, WDAC: error 4551). The DLL loader puts Windows' own text for the error, in the
    user's language, into the message, and that text is what is looked for."""
    if os.name != "nt":
        return False
    if getattr(error, "winerror", None) == ERROR_APP_CONTROL:
        return True
    try:
        import ctypes
        known = " ".join(ctypes.FormatError(ERROR_APP_CONTROL).split()).rstrip(".。").strip()
    except Exception:  # noqa: BLE001 - no ctypes, or no text: the error is re-raised unchanged
        return False
    return bool(known) and known in " ".join(str(error).split())


def _is_pack_id(value):
    return isinstance(value, str) and len(value) == 16 and set(value) <= _HEX


# ---------------------------------------------------------------- command line

def split_arguments(argv):
    """(arguments for main.py, the --vblis-runtime folder or None, the --data-dir value or None)."""
    rest = []
    runtime_dir = None
    data_dir = None
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--vblis-runtime" or arg.startswith("--vblis-runtime="):
            if arg == "--vblis-runtime":
                if i + 1 >= len(argv):
                    _fail(EXIT_BAD_ARGS, "--vblis-runtime needs a folder")
                value = argv[i + 1]
                i += 2
            else:
                value = arg.split("=", 1)[1]
                i += 1
            if not value:
                _fail(EXIT_BAD_ARGS, "--vblis-runtime needs a folder")
            if runtime_dir is not None:
                _fail(EXIT_BAD_ARGS, "--vblis-runtime was given twice")
            runtime_dir = value
            continue
        if arg == "--data-dir" and i + 1 < len(argv):
            data_dir = argv[i + 1]
        elif arg == "--data-dir":
            data_dir = ""  # given without a value
        elif arg.startswith("--data-dir="):
            data_dir = arg.split("=", 1)[1]
        rest.append(arg)
        i += 1
    return rest, runtime_dir, data_dir


# ---------------------------------------------------------------- data folder

def _is_same_or_inside(child, parent):
    child = os.path.normcase(os.path.abspath(child))
    parent = os.path.normcase(os.path.abspath(parent))
    try:
        relative = os.path.relpath(child, parent)
    except ValueError:  # another drive
        return False
    return relative != ".." and not relative.startswith(".." + os.sep) and not os.path.isabs(relative)


def _can_create(folder):
    """Whether the missing folder `folder` could be made and written to. Leaves nothing behind."""
    # Not tempfile: in a folder without write permission, Python 3.11 on Windows retries for a very long time
    probe = folder.parent / f".write-test-{os.getpid()}"
    try:
        probe.mkdir(exist_ok=True)
        try:
            (probe / "probe").write_bytes(b"")
            (probe / "probe").unlink()
        finally:
            probe.rmdir()
    except OSError:
        return False
    return True


def resolve_data_dir(api_dir, env):
    """The data folder the desktop app would use for the install this api folder belongs to
    (app/electron/dataDir.js chooseFolders). Exits with code 2 when it cannot tell."""
    install_dir = Path(api_dir).parent.parent
    if not (install_dir / f"{PRODUCT_NAME}.exe").is_file():
        _fail(EXIT_BAD_ARGS, f"cannot tell where to keep the data: {install_dir / (PRODUCT_NAME + '.exe')} "
                             "is missing. Pass --data-dir DIR (or set VBLIS_DATA_DIR).")
    if (install_dir / f"Uninstall {PRODUCT_NAME}.exe").exists():
        local_app_data = env.get("LOCALAPPDATA")
        if not local_app_data:
            _fail(EXIT_BAD_ARGS, "LOCALAPPDATA is not set. Pass --data-dir DIR (or set VBLIS_DATA_DIR).")
        data_dir = Path(local_app_data) / PRODUCT_NAME
        # Installed straight into that folder: keep the data out of the directory that updates
        # replace (the same rule as dataDir.js, so both pick the same folder)
        if _is_same_or_inside(data_dir, install_dir):
            return Path(local_app_data) / f"{PRODUCT_NAME}-data"
        return data_dir
    portable = install_dir / f"{PRODUCT_NAME}-data"
    if os.path.exists(portable) or _can_create(portable):
        return portable
    local_app_data = env.get("LOCALAPPDATA")
    if local_app_data:
        fallback = Path(local_app_data) / f"{PRODUCT_NAME}-portable"
        apart = not _is_same_or_inside(fallback, install_dir) and not _is_same_or_inside(install_dir, fallback)
        if apart and (fallback / ".portable-data").exists():
            return fallback
    _fail(EXIT_BAD_ARGS, f"cannot keep the data in {portable}: {install_dir} cannot be written to. "
                         "Pass --data-dir DIR (or set VBLIS_DATA_DIR).")


# ---------------------------------------------------------------- packs

def check_pack(pack_dir, expected_id, expected_kinds):
    """None when the folder is the pack with that id and one of those kinds, else the problem."""
    pack_dir = Path(pack_dir)
    if not pack_dir.is_dir():
        return f"the pack folder {pack_dir} is missing"
    marker_path = pack_dir / MARKER_NAME
    try:
        with open(marker_path, "rb") as f:
            marker = json.loads(f.read(1 << 20).decode("utf-8"))
    except FileNotFoundError:
        return f"{marker_path} is missing"
    except (OSError, ValueError) as e:  # ValueError covers bad JSON and bad UTF-8
        return f"{marker_path} cannot be read: {e}"
    if not isinstance(marker, dict) or marker.get("schema") != 1:
        return f"{marker_path} has an unknown format"
    if marker.get("id") != expected_id:
        return f"{pack_dir} is pack {marker.get('id')}, expected {expected_id}"
    if marker.get("kind") not in expected_kinds:
        return f"{pack_dir} is a {marker.get('kind')} pack, expected {' or '.join(expected_kinds)}"
    return None


def _packs_from_environment(env):
    runtime_dir = env.get("VBLIS_RUNTIME_DIR")
    if not runtime_dir or not os.path.isabs(runtime_dir):
        _fail(EXIT_BAD_ARGS, "VBLIS_PACKS needs VBLIS_RUNTIME_DIR, the absolute runtime folder")
    names = env["VBLIS_PACKS"].split(";")
    if not 1 <= len(names) <= 2:
        _fail(EXIT_BAD_ARGS, "VBLIS_PACKS needs one or two pack names (base first, then the engine pack)")
    packs = []
    for index, name in enumerate(names):
        match = _PACK_NAME.match(name)
        if not match:
            _fail(EXIT_BAD_ARGS, f"VBLIS_PACKS has a bad pack name {name!r}: expected <kind>-<16 hex digits>")
        kind, pack_id = match.groups()
        if (kind == BASE_KIND) != (index == 0):
            _fail(EXIT_BAD_ARGS, "VBLIS_PACKS must list the base pack first and then the engine pack")
        packs.append((str(Path(runtime_dir) / name), pack_id, (kind,)))
    return packs


def _packs_from_current_json(runtime_dir, env):
    """The packs listed in runtime_dir/current.json. Sets VBLIS_ENGINE and VBLIS_RUNTIME_VARIANT
    unless they are already set."""
    runtime_dir = Path(os.path.abspath(runtime_dir))
    current_path = runtime_dir / "current.json"
    try:
        with open(current_path, "rb") as f:
            current = json.loads(f.read(1 << 20).decode("utf-8"))
    except FileNotFoundError:
        _fail(EXIT_RUNTIME, f"no runtime is installed: {current_path} is missing")
    except (OSError, ValueError) as e:
        _fail(EXIT_RUNTIME, f"{current_path} cannot be read: {e}")
    where = f"{current_path} is damaged"
    if not isinstance(current, dict) or current.get("schema") != 1:
        _fail(EXIT_RUNTIME, f"{current_path} has an unknown format")
    variant = current.get("variant")
    if variant not in VARIANTS or current.get("engine") != VARIANTS[variant][0]:
        _fail(EXIT_RUNTIME, f"{where}: variant {variant!r} and engine {current.get('engine')!r} do not fit")
    entries = current.get("packs")
    expected_kinds = [BASE_KIND, VARIANTS[variant][1]]
    if (not isinstance(entries, list) or len(entries) != 2
            or not all(isinstance(e, dict) for e in entries)
            or [e.get("kind") for e in entries] != expected_kinds):
        _fail(EXIT_RUNTIME, f"{where}: it must list the packs {' and '.join(expected_kinds)}")
    packs = []
    for entry in entries:
        pack_id, folder = entry.get("id"), entry.get("dir")
        if not _is_pack_id(pack_id):
            _fail(EXIT_RUNTIME, f"{where}: {pack_id!r} is not a pack id")
        if folder != f"{entry['kind']}-{pack_id}":
            _fail(EXIT_RUNTIME, f"{where}: the folder of the {entry['kind']} pack must be "
                                f"{entry['kind']}-{pack_id}, not {folder!r}")
        packs.append((str(runtime_dir / folder), pack_id, (entry["kind"],)))
    if not env.get("VBLIS_ENGINE"):
        os.environ["VBLIS_ENGINE"] = current["engine"]
    if not env.get("VBLIS_RUNTIME_VARIANT"):
        os.environ["VBLIS_RUNTIME_VARIANT"] = variant
    return packs


def find_packs(runtime_arg, data_dir, env):
    """[(folder, expected id, allowed kinds)], base first."""
    if env.get("VBLIS_PACKS"):
        if runtime_arg is not None:
            _fail(EXIT_BAD_ARGS, "give either VBLIS_PACKS or --vblis-runtime, not both")
        return _packs_from_environment(env)
    runtime_dir = runtime_arg if runtime_arg is not None else os.path.join(data_dir, "runtime")
    return _packs_from_current_json(runtime_dir, env)


# ---------------------------------------------------------------- start

def _use_utf8_output():
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="backslashreplace")


def main(argv):
    _use_utf8_output()
    api_dir = Path(__file__).resolve().parent
    env = os.environ
    rest, runtime_arg, data_dir_arg = split_arguments(argv)

    if data_dir_arg == "":
        _fail(EXIT_BAD_ARGS, "--data-dir needs a folder")
    # --data-dir wins over VBLIS_DATA_DIR, as in cli.parse, which sets the variable from it
    if data_dir_arg:
        data_dir = data_dir_arg
    elif env.get("VBLIS_DATA_DIR"):
        data_dir = env["VBLIS_DATA_DIR"]
    else:
        data_dir = str(resolve_data_dir(api_dir, env))
        env["VBLIS_DATA_DIR"] = data_dir
    data_dir = os.path.abspath(data_dir)

    packs = find_packs(runtime_arg, data_dir, env)
    for folder, pack_id, kinds in packs:
        problem = check_pack(folder, pack_id, kinds)
        if problem:
            _fail(EXIT_RUNTIME, problem)

    # addsitedir appends the folder to sys.path and processes its .pth files; base goes first
    for folder, _pack_id, _kinds in packs:
        site.addsitedir(folder)
    sys.path.insert(0, str(api_dir))
    env["VBLIS_PACKAGED"] = "1"

    main_py = str(api_dir / "main.py")
    sys.argv = [main_py, *rest]
    try:
        runpy.run_path(main_py, run_name="__main__")
    except (ImportError, OSError) as e:
        if _is_app_control_block(e):
            _fail(EXIT_APP_CONTROL, "Windows blocked a file of the AI engine (an application control policy such "
                                    f"as Smart App Control). Repair cannot fix this. Original message: {e}")
        raise


if __name__ == "__main__":
    main(sys.argv[1:])
