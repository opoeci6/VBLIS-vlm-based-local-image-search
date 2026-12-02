"""Shared helpers of the runtime pack tools (standard library only).

The tools run under the build Python (an unpruned python-build-standalone 3.11.18 with pip). Every
path is a command-line argument with a default under .cache/ (see the constants below); nothing here
is a hard-coded absolute path.
"""
import hashlib
import importlib.util
import json
import os
import shutil
import stat
import sys
import tarfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
RUNTIME_DIR = REPO / "runtime"
CACHE_DIR = REPO / ".cache"
BUILD_DIR = CACHE_DIR / "runtime-build"
PACKS_DIR = BUILD_DIR / "packs"
WORK_DIR = BUILD_DIR / "work"
STAGE_DIR = CACHE_DIR / "app-stage"
VALIDATE_DIR = CACHE_DIR / "runtime-validate"
DEFAULT_BUILD_PYTHON_DIR = BUILD_DIR / "python"
DEFAULT_PBS_ARCHIVE_DIR = BUILD_DIR / "download"

KINDS = ("base", "torch-cuda", "torch-cpu", "ort-dml")
ENGINE_KINDS = ("torch-cuda", "torch-cpu", "ort-dml")
# variant -> (engine, engine pack kind); the same table as api/runtime_boot.py
VARIANTS = {"cuda": ("torch", "torch-cuda"), "cpu": ("torch", "torch-cpu"), "dml": ("onnx", "ort-dml")}
MARKER_NAME = ".vblis-pack.json"
FILE_LIST_NAME = ".vblis-files.txt"
METADATA_NAMES = (MARKER_NAME, FILE_LIST_NAME)

VC_RUNTIME_DLLS = (
    "vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll", "msvcp140_1.dll",
    "vcruntime140_threads.dll", "msvcp140_atomic_wait.dll",
)


class ToolError(Exception):
    """A problem to report on one line (exit code 1)."""


def setup_output():
    """The console of this PC is GBK: print UTF-8 and never fail on an odd character."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="backslashreplace")


def run_tool(main, argv=None):
    """Runs main(argv) and turns a ToolError into a message and exit code 1."""
    setup_output()
    try:
        code = main(sys.argv[1:] if argv is None else argv)
    except ToolError as e:
        print(f"error: {e}", file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        print("error: interrupted", file=sys.stderr, flush=True)
        return 130
    return code or 0


def say(message):
    print(message, flush=True)


def fmt_bytes(count):
    return f"{count:,} bytes ({count / 1e6:,.1f} MB)"


# ---------------------------------------------------------------- hashing and line endings

def sha256_file(path, chunk=1 << 20):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            data = f.read(chunk)
            if not data:
                return digest.hexdigest()
            digest.update(data)


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def normalize_newlines(data):
    """CRLF -> LF. Windows CI checkouts use core.autocrlf=true, so every input is normalised before
    it is hashed."""
    return data.replace(b"\r\n", b"\n")


def read_text_lf(path):
    return normalize_newlines(Path(path).read_bytes()).decode("utf-8")


def canonical_json(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def write_text_lf(path, text):
    """UTF-8 with LF line endings, whatever the platform."""
    with open(path, "wb") as f:
        f.write(text.replace("\r\n", "\n").encode("utf-8"))


# ---------------------------------------------------------------- configuration

def load_python_json(runtime_dir=RUNTIME_DIR):
    path = Path(runtime_dir) / "python.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise ToolError(f"cannot read {path}: {e}") from None
    for key in ("version", "build", "id", "file", "url", "sha256"):
        if not isinstance(data.get(key), str) or not data[key]:
            raise ToolError(f"{path}: {key!r} is missing")
    if data["id"] != f"{data['version']}+{data['build']}":
        raise ToolError(f"{path}: id must be version+build")
    return data


def check_build_python(python_info):
    """The tools that run pip or compile bytecode must run under the Python the packs are for."""
    want = tuple(int(part) for part in python_info["version"].split("."))
    if sys.version_info[:3] != want:
        raise ToolError(f"this tool must run under Python {python_info['version']} (the build Python "
                        f"from get_python.py), not {'.'.join(map(str, sys.version_info[:3]))} ({sys.executable})")


def load_extractor():
    """api/runtime_extract.py, imported by path (its name rules are the source of truth)."""
    path = REPO / "api" / "runtime_extract.py"
    spec = importlib.util.spec_from_file_location("vblis_runtime_extract", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------- folders

def _make_writable_and_retry(function, path, _excinfo):
    os.chmod(path, stat.S_IWRITE)
    function(path)


def rmtree(path):
    if os.path.lexists(path):
        shutil.rmtree(path, onerror=_make_writable_and_retry)


def fresh_dir(path, marker_name):
    """An empty folder at path. An existing folder is only deleted when it is empty or holds
    marker_name, the file that this tool writes into every folder it makes, so a wrong --out can
    never delete somebody's data."""
    path = Path(path)
    if path.exists():
        if not path.is_dir():
            raise ToolError(f"{path} exists and is not a folder")
        if any(path.iterdir()) and not (path / marker_name).is_file():
            raise ToolError(f"{path} exists, is not empty and was not made by this tool "
                            f"({marker_name} is missing): refusing to delete it")
        rmtree(path)
    path.mkdir(parents=True)
    (path / marker_name).write_text("made by tools/runtime; safe to delete\n", encoding="utf-8")
    return path


def is_reparse_point(entry):
    attributes = getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
    return bool(attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def walk_tree(root):
    """(files, folders): files = [(relative posix path, size)], folders = [relative posix path].
    A link, a junction or any other reparse point is an error (a pack holds only files and folders)."""
    files, folders = [], []
    stack = [("", str(root))]
    while stack:
        prefix, directory = stack.pop()
        with os.scandir(directory) as it:
            for entry in it:
                rel = prefix + entry.name
                if entry.is_symlink() or is_reparse_point(entry):
                    raise ToolError(f"{rel} is a link or reparse point; packs hold only files and folders")
                if entry.is_dir(follow_symlinks=False):
                    folders.append(rel)
                    stack.append((rel + "/", entry.path))
                elif entry.is_file(follow_symlinks=False):
                    files.append((rel, entry.stat(follow_symlinks=False).st_size))
                else:
                    raise ToolError(f"{rel} is neither a file nor a folder")
    files.sort()
    folders.sort()
    return files, folders


def tree_stats(root):
    files, _folders = walk_tree(root)
    return {"files": len(files), "bytes": sum(size for _rel, size in files)}


def find_empty_dirs(root):
    """Relative posix paths of the folders that hold no file anywhere below them."""
    files, folders = walk_tree(root)
    used = set()
    for rel, _size in files:
        parts = rel.split("/")[:-1]
        used.update("/".join(parts[:i]) for i in range(1, len(parts) + 1))
    return sorted(f for f in folders if f not in used)


def remove_empty_dirs(root):
    """Removes every folder left with nothing in it (repeatedly, deepest first); returns their
    relative posix paths. The root itself stays."""
    removed = []
    for rel in sorted(find_empty_dirs(root), key=lambda p: (-p.count("/"), p)):
        os.rmdir(os.path.join(str(root), *rel.split("/")))
        removed.append(rel)
    return removed


# ---------------------------------------------------------------- bytecode

def _compile_chunk(job):
    """Runs in a worker process: [relative path of every file that did not compile]."""
    import compileall
    import py_compile
    root, rels = job
    failed = []
    for rel in rels:
        full = os.path.join(root, *rel.split("/"))
        ok = compileall.compile_file(
            full, force=True, quiet=2, stripdir=root,
            invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
        if not ok:
            failed.append(rel)
    return failed


def compile_tree(root, workers=None, nocompile=(), only_under=None):
    """Precompiles every .py below root into __pycache__ as an UNCHECKED_HASH .pyc whose recorded
    file name is relative to root (stripdir), so no build path is embedded and the result does not
    depend on where the tree was built. The running interpreter must be the one the files are for
    (the pyc magic number). Files that do not compile fail the call unless their relative path is in
    `nocompile`. only_under limits the walk to a sub-folder (the Lib folder of the bundled Python).
    Returns {"py_files", "pyc_files", "failed_allowed", "unused_nocompile"}."""
    import concurrent.futures
    root = os.path.abspath(str(root))
    start = os.path.abspath(str(only_under)) if only_under else root
    rels = []
    for directory, _dirs, names in os.walk(start):
        for name in names:
            if name.endswith(".py"):
                rels.append(os.path.relpath(os.path.join(directory, name), root).replace("\\", "/"))
    rels.sort()
    failed = []
    if workers is None:
        workers = min(8, os.cpu_count() or 1)
    if workers > 1 and len(rels) > 300:
        chunk = 64
        jobs = [(root, rels[i:i + chunk]) for i in range(0, len(rels), chunk)]
        with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as pool:
            for result in pool.map(_compile_chunk, jobs):
                failed.extend(result)
    else:
        failed = _compile_chunk((root, rels))
    allowed = set(nocompile)
    unexpected = sorted(set(failed) - allowed)
    if unexpected:
        shown = ", ".join(unexpected[:10])
        raise ToolError(f"{len(unexpected)} file(s) did not compile (add a nocompile rule with a reason "
                        f"to runtime/prune.txt only if that is expected): {shown}")
    pyc_files = 0
    for directory, _dirs, names in os.walk(start):
        pyc_files += sum(1 for name in names if name.endswith(".pyc"))
    return {"py_files": len(rels), "pyc_files": pyc_files, "failed_allowed": sorted(failed),
            "unused_nocompile": sorted(allowed - set(failed))}


# ---------------------------------------------------------------- the bundled Python archive

def extract_python_archive(archive, python_info, dest_parent):
    """Checks the archive's SHA-256 against python.json and extracts it (tarfile filter="data") into
    dest_parent, which must exist and be empty. Returns the folder that holds python.exe."""
    archive = Path(archive)
    if not archive.is_file():
        raise ToolError(f"the Python archive {archive} does not exist")
    actual = sha256_file(archive)
    if actual != python_info["sha256"]:
        raise ToolError(f"{archive} has SHA-256 {actual}, python.json says {python_info['sha256']}")
    with tarfile.open(archive, "r:gz") as tar:
        tops = {name.split("/")[0] for name in tar.getnames()}
        if len(tops) != 1:
            raise ToolError(f"{archive} should have one top-level folder, it has {sorted(tops)[:5]}")
        tar.extractall(dest_parent, filter="data")
    folder = Path(dest_parent) / tops.pop()
    if not (folder / "python.exe").is_file():
        raise ToolError(f"{folder} has no python.exe after extracting {archive}")
    return folder
