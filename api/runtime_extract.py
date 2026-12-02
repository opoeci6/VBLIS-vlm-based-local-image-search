r"""Unpack and check runtime packs. Electron runs this with the bundled Python as a child process:

    python.exe -I -B runtime_extract.py extract --dest DIR --expect-id ID --expect-kind KIND
                                        --expect-bytes N --expect-files N
                                        --part-sha256 HEX [--part-sha256 HEX ...] PART [PART ...]
    python.exe -I -B runtime_extract.py verify --dir PACKDIR [--quick]
                                        [--expect-id ID] [--expect-kind KIND]

Standard library only. Everything printed to stdout is one JSON object per line (ASCII only); the
exit code tells success from failure. The marker's "sentinels" list is required (it may be empty);
each path follows the member-name rules below, has no "." component and each size is an int >= 0.

extract
    Reads the tar.xz made by joining the PART files in the order given (they are chained while
    reading, never joined on disk) and unpacks it member by member into DIR, which must not exist
    or be empty. Every PART needs its SHA-256 (--part-sha256, 64 lowercase hex digits, one per
    PART in the same order; another count or a malformed value is bad_args). The parts are hashed
    while they are read; when the archive is done, whatever is left of every part is read too, so
    every byte is hashed, and a part with another hash is hash_mismatch (the detail is the part
    as given on the command line) and no "done" line is printed. When the extraction fails for
    another reason (corrupt_archive, unsafe_member, too_large, path_too_long, marker_mismatch),
    the parts are read to the end and hashed first: a damaged part is reported as hash_mismatch
    instead, the more useful diagnosis. A part that cannot be read is io_error. Only regular files and folders are accepted. A member is refused (unsafe_member)
    when its name is absolute, has a drive letter, ":", a backslash, "..", a character that Windows
    forbids ("<>\"|?*" or a control character), a component that ends with "." or a space or is
    longer than 255 characters or is a Windows device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9, also
    with an extension), when it repeats an earlier name or is a file and a folder at once, or when it
    is a link, a device, a FIFO or a sparse file (also a PAX GNU.sparse member). Python's filter="data" runs as well.
    --expect-bytes and --expect-files are upper limits for the pack's files (the sum of their sizes
    and their number); a bigger archive is a wrong one or a decompression bomb (too_large).
    Unless Windows long paths are enabled (HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\
    LongPathsEnabled), a file's full destination path must stay below 260 characters and a
    folder's (every folder entry and the folder of every file) below 248 (path_too_long; the
    detail names the path).
    A folder entry with no file below it is refused at the end (unsafe_member, "empty folder"):
    verify would report it as extra. The pack builder must not write empty folders.
    The tar data after decompression may not exceed --expect-bytes plus a fixed allowance for the
    headers, the metadata files and 64 MiB (too_large), which also bounds a flood of folder entries.
    Whatever follows the end of the tar data is ignored and never extracted.
    The pack's two metadata files are not counted in the limits and the totals: .vblis-pack.json
    (the marker, see runtime_boot.py) and .vblis-files.txt (see verify). Both may only sit in the
    pack's root folder.
    After the last member the marker must exist with the expected id and kind, its "files" and
    "bytes" must equal the number of files and the total size of the other files that were
    extracted, and its sentinel files must exist with the stated sizes (marker_mismatch).
    On any error DIR is deleted again (best effort).
    Progress on stdout, about 4 lines per second at most, and a last line:
        {"phase": "extract", "bytes": N, "files": N}
        {"phase": "done", "bytes": N, "files": N}
    On failure one line {"error": "<code>", "detail": "<text>"} and the exit code:
        2 bad_args           wrong arguments, a part is missing, DIR is not empty
        4 corrupt_archive    not xz, damaged or truncated xz data, a bad tar structure
        5 unsafe_member      see above
        6 too_large          more bytes or files than --expect-bytes / --expect-files
        7 path_too_long      see above
        8 marker_mismatch    marker missing, wrong id or kind, other counts, a sentinel missing
        9 io_error           disk full, no permission, any other OS error
       11 hash_mismatch      a part does not have the SHA-256 that was given

verify
    Checks an extracted pack and prints one line:
        {"phase": "verify", "ok": true|false, "quick": bool, "problem": null|"<text>",
         "missing": [...], "changed": [...], "extra": [...],
         "missing_count": N, "changed_count": N, "extra_count": N}
    The lists hold at most 50 relative posix paths each; the counts are the totals. Exit code 0
    when ok, 10 when not (a missing pack folder or a damaged marker gives "problem" and empty
    lists), 2 for wrong arguments, 9 (io_error line, no result line) when the folder cannot be
    read. Folder junctions and other reparse points are never entered: they count as extra files.
    The full mode also prints {"phase": "verifying", "bytes": N,
    "files": N} progress lines.
    --quick (done at every start) checks .vblis-pack.json (schema, and the id and kind when
    --expect-id / --expect-kind are given) and the sentinel files: missing -> "missing", other
    size -> "changed".
    Without --quick it also reads PACKDIR/.vblis-files.txt, written by the pack builder: UTF-8, one
    file per line, sorted by path, "<sha256 hex>  <size>  <relative posix path>" (two spaces
    between the fields; the path may hold spaces), listing every file of the pack except the two
    metadata files. Files that are absent are "missing", files with another size or hash are
    "changed", files (or folders that no listed file lies in, such as a stray __pycache__) that
    are not listed are "extra". Folders end with "/" in the lists.
"""
import argparse
import hashlib
import json
import lzma
import os
import re
import shutil
import stat
import sys
import tarfile
import time

EXIT_OK = 0
EXIT_BAD_ARGS = 2
EXIT_CORRUPT = 4
EXIT_UNSAFE = 5
EXIT_TOO_LARGE = 6
EXIT_PATH_TOO_LONG = 7
EXIT_MARKER = 8
EXIT_IO = 9
EXIT_VERIFY_FAILED = 10
EXIT_HASH_MISMATCH = 11

MARKER_NAME = ".vblis-pack.json"
FILE_LIST_NAME = ".vblis-files.txt"
METADATA_NAMES = (MARKER_NAME, FILE_LIST_NAME)
PACK_KINDS = ("base", "torch-cuda", "torch-cpu", "ort-dml")
MAX_METADATA_BYTES = 64 << 20
MAX_COMPONENT = 255
MAX_PATH_LENGTH = 260  # a Windows path must be shorter than this unless long paths are enabled
MAX_FOLDER_PATH_LENGTH = 248  # MAX_PATH - 12: Windows refuses to create a longer folder path
DECOMPRESSED_SLACK = 64 << 20  # room for tar headers, PAX records and folder entries
HEADER_ALLOWANCE = 64 << 10  # per expected file
LIST_LIMIT = 50
PROGRESS_INTERVAL = 0.25

_INVALID_CHARS = set('<>"|?*:\\')
_RESERVED_NAMES = frozenset(
    ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"]
    + [f"COM{n}" for n in "123456789¹²³"] + [f"LPT{n}" for n in "123456789¹²³"]
)
_PACK_ID = re.compile(r"[0-9a-f]{16}\Z")
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")


class Failure(Exception):
    def __init__(self, code, name, detail):
        super().__init__(f"{name}: {detail}")
        self.code, self.name, self.detail = code, name, detail


def bad_args(detail):
    return Failure(EXIT_BAD_ARGS, "bad_args", detail)


def emit(obj):
    print(json.dumps(obj, separators=(",", ":")), flush=True)  # ensure_ascii: safe on any code page


# ---------------------------------------------------------------- member name checks

def unsafe_reason(name):
    """Why an archive member name must not be extracted, or None."""
    if not name:
        return "empty name"
    if "\\" in name:
        return "backslash in the name"
    try:
        name.encode("utf-8")
    except UnicodeError:
        return "name is not valid UTF-8"
    for component in name.split("/"):
        if component == ".":
            continue
        if component == "":
            return "absolute name or empty component"
        if component == "..":
            return "'..' component"
        if len(component) > MAX_COMPONENT:
            return f"component longer than {MAX_COMPONENT} characters"
        if any(c in _INVALID_CHARS or ord(c) < 32 or ord(c) == 127 for c in component):
            return f"character not allowed on Windows in {component!r}"
        if component.endswith((".", " ")):
            return f"component {component!r} ends with a dot or a space"
        if component.split(".")[0].rstrip(" ").upper() in _RESERVED_NAMES:
            return f"Windows device name {component!r}"
    return None


def long_paths_enabled():
    """True when long paths cannot be a problem: not Windows, or LongPathsEnabled is 1."""
    if os.name != "nt":
        return True
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\FileSystem") as key:
            return winreg.QueryValueEx(key, "LongPathsEnabled")[0] == 1
    except OSError:
        return False


# ---------------------------------------------------------------- reading the parts

class ChainedParts:
    """A read-only file that reads the parts one after the other and hashes what it reads."""

    def __init__(self, paths):
        self._paths = list(paths)
        self._hashers = [hashlib.sha256() for _ in self._paths]
        self._index = 0
        self._file = None

    def read(self, size=-1):
        if size is None or size < 0:
            chunks = []
            while True:
                chunk = self.read(1 << 20)
                if not chunk:
                    return b"".join(chunks)
                chunks.append(chunk)
        while True:
            if self._file is None:
                if self._index >= len(self._paths):
                    return b""
                self._file = open(self._paths[self._index], "rb")
                self._index += 1
            data = self._file.read(size)
            if data:
                self._hashers[self._index - 1].update(data)
                return data
            self._file.close()
            self._file = None

    def hash_everything(self):
        """Reads whatever is left of every part and returns the SHA-256 hex digest of each part."""
        while self.read(1 << 20):
            pass
        return [hasher.hexdigest() for hasher in self._hashers]

    def close(self):
        if self._file is not None:
            self._file.close()
            self._file = None


class Progress:
    """Counts the unpacked data and prints a progress line at most every PROGRESS_INTERVAL seconds."""

    def __init__(self):
        self.files = 0
        self.bytes = 0  # of the finished files
        self._last = 0.0
        self.position = 0  # decompressed bytes read so far
        self._member_start = 0
        self._member_size = 0

    def start_member(self, size):
        self._member_start = self.position
        self._member_size = size

    def advance(self, amount):
        self.position += amount
        self._maybe_emit()

    def _maybe_emit(self, force=False):
        now = time.monotonic()
        if not force and now - self._last < PROGRESS_INTERVAL:
            return
        self._last = now
        inflight = min(max(self.position - self._member_start, 0), self._member_size)
        emit({"phase": "extract", "bytes": self.bytes + inflight, "files": self.files})

    def finish_member(self, size, counted):
        self._member_size = 0
        if counted:
            self.bytes += size
            self.files += 1
        self._maybe_emit()


class ProgressReader:
    """Wraps the decompressed stream so that progress also moves while one big file is written, and
    stops the extraction when the tar stream gets bigger than any honest pack could be."""

    def __init__(self, raw, progress, limit):
        self._raw = raw
        self._progress = progress
        self._limit = limit

    def read(self, size=-1):
        data = self._raw.read(size)
        self._progress.advance(len(data))
        if self._progress.position > self._limit:
            raise Failure(EXIT_TOO_LARGE, "too_large",
                          f"the archive unpacks to more than {self._limit} bytes of tar data")
        return data


# ---------------------------------------------------------------- extract

def read_marker(pack_dir):
    """The parsed marker of an extracted pack. Raises ValueError with the reason."""
    path = os.path.join(pack_dir, MARKER_NAME)
    try:
        with open(path, "rb") as f:
            raw = f.read(1 << 20)
    except FileNotFoundError:
        raise ValueError(f"{MARKER_NAME} is missing") from None
    except OSError as e:
        raise ValueError(f"{MARKER_NAME} cannot be read: {e}") from None
    try:
        marker = json.loads(raw.decode("utf-8"))
    except ValueError as e:
        raise ValueError(f"{MARKER_NAME} is not valid JSON: {e}") from None
    if not isinstance(marker, dict) or marker.get("schema") != 1:
        raise ValueError(f"{MARKER_NAME} has an unknown format")
    return marker


def check_marker(marker, expect_id=None, expect_kind=None):
    """The reason the marker does not describe the expected pack, or None."""
    if not isinstance(marker.get("id"), str) or not _PACK_ID.match(marker["id"]):
        return "the marker has no valid id"
    if marker.get("kind") not in PACK_KINDS:
        return f"the marker has an unknown kind {marker.get('kind')!r}"
    if expect_id is not None and marker["id"] != expect_id:
        return f"the pack has id {marker['id']}, expected {expect_id}"
    if expect_kind is not None and marker["kind"] != expect_kind:
        return f"the pack has kind {marker['kind']}, expected {expect_kind}"
    return None


def _sentinels(marker):
    """[(path, size)] from the marker; raises ValueError when the list is missing or malformed."""
    entries = marker.get("sentinels")
    if not isinstance(entries, list):
        raise ValueError("the marker has no sentinels list")
    result = []
    for entry in entries:
        path, size = (entry.get("path"), entry.get("size")) if isinstance(entry, dict) else (None, None)
        if (not isinstance(path, str) or unsafe_reason(path) or "." in path.split("/")
                or not isinstance(size, int) or isinstance(size, bool) or size < 0):
            raise ValueError(f"the marker has a bad sentinel entry {entry!r}")
        result.append((path, size))
    return result


def check_sentinels(pack_dir, marker, missing, changed):
    for path, size in _sentinels(marker):
        full = os.path.join(pack_dir, *path.split("/"))
        try:
            actual = os.lstat(full).st_size
        except OSError:
            missing.append(path)
            continue
        if actual != size:
            changed.append(path)


def _is_count(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def extract(args):
    dest = os.path.abspath(args.dest)
    parts = [os.path.abspath(p) for p in args.parts]
    if not _PACK_ID.match(args.expect_id):
        raise bad_args("--expect-id must be 16 lowercase hex digits")
    if args.expect_kind not in PACK_KINDS:
        raise bad_args(f"--expect-kind must be one of {', '.join(PACK_KINDS)}")
    if args.expect_bytes < 0 or args.expect_files < 0:
        raise bad_args("--expect-bytes and --expect-files must not be negative")
    hashes = args.part_sha256 or []
    if len(hashes) != len(parts):
        raise bad_args(f"{len(parts)} parts need {len(parts)} --part-sha256 values, got {len(hashes)}")
    for value in hashes:
        if not _SHA256.match(value):
            raise bad_args("--part-sha256 must be 64 lowercase hex digits")
    for part in parts:
        if not os.path.isfile(part):
            raise bad_args(f"the part {part} does not exist")
    if os.path.lexists(dest) and not (os.path.isdir(dest) and not os.path.islink(dest) and not os.listdir(dest)):
        raise bad_args(f"{dest} exists and is not an empty folder")

    started = False
    try:
        os.makedirs(dest, exist_ok=True)
        started = True
        _unpack(parts, dest, args)
    except BaseException:
        if started:
            shutil.rmtree(dest, ignore_errors=True)
        raise


def _unpack(parts, dest, args):
    chain = ChainedParts(parts)
    try:
        try:
            files, size = _read_archive(chain, dest, args)
            _check_extracted(dest, args, files, size)
        except Failure as failure:
            if failure.code != EXIT_IO:
                _check_part_hashes(chain, args)  # a damaged part explains any other failure
            raise
        _check_part_hashes(chain, args)
    finally:
        chain.close()
    emit({"phase": "done", "bytes": size, "files": files})


def _check_part_hashes(chain, args):
    try:
        actual = chain.hash_everything()
    except OSError as e:
        raise Failure(EXIT_IO, "io_error", f"{type(e).__name__}: {e}") from None
    for given, expected, found in zip(args.parts, args.part_sha256, actual):
        if found != expected:
            raise Failure(EXIT_HASH_MISMATCH, "hash_mismatch", given)


def _read_archive(chain, dest, args):
    """Unpacks the archive read from the chained parts; returns (files, bytes) of the pack's files."""
    progress = Progress()
    long_ok = long_paths_enabled()
    seen = {}  # casefolded name -> True for a file, False for a folder (explicit or implied)
    explicit_folders = {}  # casefolded name -> name, for the folder entries
    file_ancestors = set()  # casefolded names of the folders that have a file somewhere below
    counted_files = 0
    counted_bytes = 0
    limit = (args.expect_bytes + 2 * MAX_METADATA_BYTES + (args.expect_files + 1) * HEADER_ALLOWANCE
             + DECOMPRESSED_SLACK)
    try:
        stream = lzma.LZMAFile(chain, "rb", format=lzma.FORMAT_XZ)
        reader = ProgressReader(stream, progress, limit)
        with tarfile.open(fileobj=reader, mode="r|", errorlevel=2) as tar:
            for member in tar:
                reason = unsafe_reason(member.name)
                if reason:
                    raise Failure(EXIT_UNSAFE, "unsafe_member", f"{member.name!r}: {reason}")
                is_file = member.type in (tarfile.REGTYPE, tarfile.AREGTYPE)
                if not (is_file or member.isdir()) or member.issparse():
                    raise Failure(EXIT_UNSAFE, "unsafe_member",
                                  f"{member.name!r}: not a regular file or folder (or a sparse file)")
                name = "/".join(c for c in member.name.split("/") if c != ".")
                if not name:
                    continue  # the root folder itself
                if member.size < 0 or (not is_file and member.size):
                    raise Failure(EXIT_CORRUPT, "corrupt_archive", f"{member.name!r} has a bad size")
                key = name.casefold()
                keys = key.split("/")
                ancestors = ["/".join(keys[:i]) for i in range(1, len(keys))]
                if any(seen.get(ancestor) for ancestor in ancestors):
                    raise Failure(EXIT_UNSAFE, "unsafe_member", f"{member.name!r}: lies inside a file")
                if key in seen and (is_file or seen[key]):
                    raise Failure(EXIT_UNSAFE, "unsafe_member",
                                  f"{member.name!r}: appears twice, or is a file and a folder")
                for ancestor in ancestors:
                    seen.setdefault(ancestor, False)
                seen[key] = is_file
                if is_file:
                    file_ancestors.update(ancestors)
                else:
                    explicit_folders[key] = name
                metadata = name in METADATA_NAMES
                if is_file and metadata:
                    if member.size > MAX_METADATA_BYTES:
                        raise Failure(EXIT_TOO_LARGE, "too_large", f"{name} is {member.size} bytes")
                elif is_file:
                    if counted_files + 1 > args.expect_files:
                        raise Failure(EXIT_TOO_LARGE, "too_large",
                                      f"more than the expected {args.expect_files} files")
                    if counted_bytes + member.size > args.expect_bytes:
                        raise Failure(EXIT_TOO_LARGE, "too_large",
                                      f"more than the expected {args.expect_bytes} bytes")
                if not long_ok:
                    full = os.path.join(dest, *name.split("/"))
                    if is_file and len(full) >= MAX_PATH_LENGTH:
                        raise Failure(EXIT_PATH_TOO_LONG, "path_too_long",
                                      f"{len(full)} characters (limit {MAX_PATH_LENGTH - 1}): {full}")
                    folder = full if not is_file else os.path.dirname(full)
                    if len(folder) >= MAX_FOLDER_PATH_LENGTH:
                        raise Failure(EXIT_PATH_TOO_LONG, "path_too_long",
                                      f"{len(folder)} characters (folder limit {MAX_FOLDER_PATH_LENGTH - 1}): "
                                      f"{folder}")
                progress.start_member(member.size)
                tar.extract(member, dest, filter="data")
                if is_file and not metadata:
                    counted_files += 1
                    counted_bytes += member.size
                progress.finish_member(member.size, is_file and not metadata)
            # The tar structure ended: read what is left, so that a truncated stream or a bad checksum
            # raises here (a damaged header can look like the end of the archive). What follows the
            # tar data is never extracted.
            while reader.read(1 << 20):
                pass
        for key, name in explicit_folders.items():
            if key not in file_ancestors:
                raise Failure(EXIT_UNSAFE, "unsafe_member", f"empty folder {name!r}")
    except Failure:
        raise
    except tarfile.FilterError as e:
        raise Failure(EXIT_UNSAFE, "unsafe_member", str(e)) from None
    except (tarfile.TarError, lzma.LZMAError, EOFError, ValueError, UnicodeError) as e:
        raise Failure(EXIT_CORRUPT, "corrupt_archive", f"{type(e).__name__}: {e}") from None
    except OSError as e:
        raise Failure(EXIT_IO, "io_error", f"{type(e).__name__}: {e}") from None
    return counted_files, counted_bytes


def _check_extracted(dest, args, files, size):
    def mismatch(detail):
        return Failure(EXIT_MARKER, "marker_mismatch", detail)

    try:
        marker = read_marker(dest)
    except ValueError as e:
        raise mismatch(str(e)) from None
    problem = check_marker(marker, args.expect_id, args.expect_kind)
    if problem:
        raise mismatch(problem)
    if marker.get("files") != files or marker.get("bytes") != size:
        raise mismatch(f"the marker counts {marker.get('files')} files and {marker.get('bytes')} bytes, "
                       f"the archive held {files} files and {size} bytes")
    try:
        missing, changed = [], []
        check_sentinels(dest, marker, missing, changed)
    except ValueError as e:
        raise mismatch(str(e)) from None
    if missing or changed:
        raise mismatch(f"sentinel files missing {missing[:5]}, with another size {changed[:5]}")


# ---------------------------------------------------------------- verify

def _parse_file_list(path):
    """{relative path: (sha256, size)}; raises ValueError."""
    try:
        with open(path, "rb") as f:
            text = f.read().decode("utf-8")
    except FileNotFoundError:
        raise ValueError(f"{FILE_LIST_NAME} is missing") from None
    except (OSError, UnicodeError) as e:
        raise ValueError(f"{FILE_LIST_NAME} cannot be read: {e}") from None
    entries = {}
    for number, line in enumerate(text.split("\n"), 1):
        line = line.rstrip("\r")
        if not line:
            continue
        fields = line.split("  ", 2)
        if (len(fields) != 3 or not _SHA256.match(fields[0]) or not fields[1].isdigit()
                or unsafe_reason(fields[2]) or fields[2].startswith("./")):
            raise ValueError(f"{FILE_LIST_NAME} line {number} is malformed")
        if fields[2] in entries:
            raise ValueError(f"{FILE_LIST_NAME} line {number} repeats {fields[2]}")
        entries[fields[2]] = (fields[0], int(fields[1]))
    return entries


def _is_reparse_point(entry):
    """A link, a junction or another reparse point (Windows); never entered, never followed."""
    attributes = getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
    return bool(attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _walk(root):
    """(files, folders) as relative posix paths, never following links. Links, junctions and other
    reparse points count as files and are not entered."""
    files, folders = [], []
    stack = [""]
    while stack:
        prefix = stack.pop()
        with os.scandir(os.path.join(root, prefix) if prefix else root) as it:
            for entry in it:
                rel = prefix + entry.name
                if _is_reparse_point(entry):
                    files.append(rel)
                elif entry.is_dir(follow_symlinks=False):
                    folders.append(rel)
                    stack.append(rel + "/")
                else:
                    files.append(rel)
    return files, folders


def _sha256(path, progress):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                return digest.hexdigest()
            digest.update(chunk)
            progress.advance(len(chunk))


def verify(args):
    pack_dir = os.path.abspath(args.dir)
    missing, changed, extra = [], [], []
    problem = None
    if not os.path.isdir(pack_dir):
        problem = f"the pack folder {pack_dir} is missing"
    else:
        try:
            marker = read_marker(pack_dir)
            problem = check_marker(marker, args.expect_id, args.expect_kind)
            if problem is None:
                if args.quick:
                    check_sentinels(pack_dir, marker, missing, changed)
                else:
                    _sentinels(marker)  # the same marker rule as in quick mode
                    _verify_all(pack_dir, missing, changed, extra)
        except ValueError as e:
            problem = str(e)
        except OSError as e:
            raise Failure(EXIT_IO, "io_error", f"{type(e).__name__}: {e}") from None
    ok = problem is None and not (missing or changed or extra)
    emit({"phase": "verify", "ok": ok, "quick": bool(args.quick), "problem": problem,
          "missing": missing[:LIST_LIMIT], "changed": changed[:LIST_LIMIT], "extra": extra[:LIST_LIMIT],
          "missing_count": len(missing), "changed_count": len(changed), "extra_count": len(extra)})
    return EXIT_OK if ok else EXIT_VERIFY_FAILED


def _verify_all(pack_dir, missing, changed, extra):
    listed = _parse_file_list(os.path.join(pack_dir, FILE_LIST_NAME))
    present_files, present_folders = _walk(pack_dir)
    present = set(present_files)
    progress = _VerifyProgress()
    for path in sorted(listed):
        sha, size = listed[path]
        full = os.path.join(pack_dir, *path.split("/"))
        if path not in present:
            missing.append(path)
            continue
        try:
            if os.lstat(full).st_size != size or _sha256(full, progress) != sha:
                changed.append(path)
        except OSError:
            changed.append(path)
        progress.done_file(size)
    extra.extend(sorted(p for p in present_files if p not in listed and p not in METADATA_NAMES))
    # every ancestor folder of a listed file is expected; any other folder is stray
    expected = set()
    for path in listed:
        parts = path.split("/")[:-1]
        expected.update("/".join(parts[:i]) for i in range(1, len(parts) + 1))
    extra.extend(sorted(f + "/" for f in present_folders if f not in expected))


class _VerifyProgress:
    def __init__(self):
        self.bytes = 0
        self.files = 0
        self._last = 0.0
        self._partial = 0

    def advance(self, amount):
        self._partial += amount
        self._emit()

    def done_file(self, size):
        self.bytes += size
        self.files += 1
        self._partial = 0
        self._emit()

    def _emit(self):
        now = time.monotonic()
        if now - self._last >= PROGRESS_INTERVAL:
            self._last = now
            emit({"phase": "verifying", "bytes": self.bytes + self._partial, "files": self.files})


# ---------------------------------------------------------------- command line

class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise bad_args(message)

    def exit(self, status=0, message=None):
        if status:
            raise bad_args((message or "").strip())
        raise SystemExit(0)


def build_parser():
    parser = _Parser(prog="runtime_extract.py", description="Unpack and verify VBLIS runtime packs.")
    commands = parser.add_subparsers(dest="command", required=True, parser_class=_Parser)
    p = commands.add_parser("extract", help="unpack the tar.xz formed by the parts")
    p.add_argument("--dest", required=True)
    p.add_argument("--expect-id", required=True)
    p.add_argument("--expect-kind", required=True)
    p.add_argument("--expect-bytes", required=True, type=int)
    p.add_argument("--expect-files", required=True, type=int)
    p.add_argument("--part-sha256", required=True, action="append", metavar="HEX")
    p.add_argument("parts", nargs="+", metavar="PART")
    p = commands.add_parser("verify", help="check an extracted pack")
    p.add_argument("--dir", required=True)
    p.add_argument("--quick", action="store_true")
    p.add_argument("--expect-id")
    p.add_argument("--expect-kind")
    return parser


def main(argv):
    try:
        args = build_parser().parse_args(argv)
        if args.command == "extract":
            extract(args)
            return EXIT_OK
        return verify(args)
    except Failure as e:
        emit({"error": e.name, "detail": e.detail})
        return e.code
    except Exception as e:  # a bug or an unexpected OS state: still one JSON line
        emit({"error": "io_error", "detail": f"{type(e).__name__}: {e}"})
        return EXIT_IO


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
