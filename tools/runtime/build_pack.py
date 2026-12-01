r"""Build one runtime pack: install its lock, prune, precompile, describe, archive and split.

    python tools/runtime/build_pack.py --kind base|torch-cuda|torch-cpu|ort-dml [--kind ...]
        [--wheels DIR] [--out DIR] [--work DIR] [--part-size N] [--xz PATH] [--force] [--keep-work]

Run it with the build Python (get_python.py). Steps (the work folder is <work>/<kind>, deleted at the
end unless --keep-work):
  1. pip install --no-deps --require-hashes --only-binary=:all: --no-compile --target <work>/<kind>/tree
     -r runtime/locks/<kind>.txt   (--no-index --find-links DIR when --wheels is given)
  2. prune with the "packs" rules of runtime/prune.txt, remove the folders that are left empty, make every
     dist-info/RECORD match the pruned tree and be the same on every build (see normalize_records)
  3. precompile every .py to an UNCHECKED_HASH .pyc (stripdir = the pack root); a file that does not
     compile fails the build unless runtime/prune.txt has a nocompile rule for it
  4. check every relative path with the extractor's rules (api/runtime_extract.py unsafe_reason) and for
     names that differ only by case; fail on an empty folder; fail when the longest path exceeds 160
  5. write .vblis-files.txt (SHA-256, size, path of every file) and .vblis-pack.json (the marker)
  6. stream a tar (PAX, sorted, fixed mtime/uid/gid/modes: byte-identical for the same tree) into
     xz -T0 -6, split the .tar.xz into parts of at most --part-size bytes, SHA-256 every part
  7. <out>/<kind>-<id>/ gets the parts and pack.json (kind, id, python, unpacked_bytes, files, parts, build)

A pack that is already in <out> with every part present, of the right size and with the right hash, is
skipped unless --force. Published packs are never overwritten: the id changes when an input changes.
"""
import argparse
import csv
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the tools import each other, also under python -I
import common
import pack_id as pack_id_module
import prune_rules
from common import MARKER_NAME, FILE_LIST_NAME, METADATA_NAMES, ToolError, say

TAR_MTIME = 1767225600  # 2026-01-01T00:00:00Z
MAX_PART_SIZE = 2_000_000_000  # GitHub allows 2 GiB per release asset
MAX_RELATIVE_PATH = 160
SENTINEL_LARGEST = 32
SENTINEL_MAX = 64
XZ_CANDIDATES = (r"C:\Program Files\Git\mingw64\bin\xz.exe", r"C:\Program Files\Git\usr\bin\xz.exe")
WORK_MARKER = ".vblis-work"


# ---------------------------------------------------------------- xz

def find_xz(explicit=None):
    if explicit:
        if not Path(explicit).is_file():
            raise ToolError(f"--xz {explicit} does not exist")
        return str(explicit)
    found = shutil.which("xz")
    if found:
        return found
    for candidate in XZ_CANDIDATES:
        if Path(candidate).is_file():
            return candidate
    raise ToolError("xz not found: put it on PATH, install Git for Windows, or pass --xz PATH")


def xz_version(xz):
    result = subprocess.run([xz, "--version"], capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise ToolError(f"{xz} --version failed: {result.stderr.strip()}")
    return " / ".join(line.strip() for line in result.stdout.splitlines() if line.strip())


# ---------------------------------------------------------------- the file tree

def validate_paths(files, folders, max_length=MAX_RELATIVE_PATH):
    """Checks every relative posix path of a pack with the extractor's own rules, and for names that
    differ only by case (the extractor refuses them, and Windows could not hold both). Returns the
    longest path length. Raises ToolError on the first problem."""
    extractor = common.load_extractor()
    seen = {}
    longest = 0
    for rel in sorted(list(files) + list(folders)):
        reason = extractor.unsafe_reason(rel)
        if reason:
            raise ToolError(f"{rel!r} cannot be extracted: {reason}")
        key = rel.casefold()
        if key in seen:
            raise ToolError(f"{rel!r} and {seen[key]!r} differ only by case")
        seen[key] = rel
        longest = max(longest, len(rel))
    if longest > max_length:
        worst = max((p for p in seen.values()), key=len)
        raise ToolError(f"the longest path has {longest} characters (limit {max_length}): {worst}")
    return longest


def choose_sentinels(files):
    """files: [(relative path, size)]. The 32 largest files plus the __init__.py of every top-level
    package folder, at most 64 (the largest win at the cap), sorted by path."""
    ranked = sorted(files, key=lambda f: (-f[1], f[0]))
    chosen = dict(ranked[:SENTINEL_LARGEST])
    for rel, size in files:
        parts = rel.split("/")
        if len(parts) == 2 and parts[1] == "__init__.py":
            chosen.setdefault(rel, size)
    if len(chosen) > SENTINEL_MAX:
        chosen = dict(sorted(chosen.items(), key=lambda item: (-item[1], item[0]))[:SENTINEL_MAX])
    return [{"path": rel, "size": size} for rel, size in sorted(chosen.items())]


def file_list_text(root, files):
    """The text of .vblis-files.txt: '<sha256>  <size>  <path>' per file, sorted by path, LF."""
    lines = []
    for rel, size in sorted(files):
        digest = common.sha256_file(os.path.join(str(root), *rel.split("/")))
        lines.append(f"{digest}  {size}  {rel}")
    return "\n".join(lines) + "\n"


def marker_text(pack_id, kind, python_id, files, sentinels):
    marker = {"schema": 1, "id": pack_id, "kind": kind, "python": python_id,
              "files": len(files), "bytes": sum(size for _rel, size in files), "sentinels": sentinels}
    return json.dumps(marker, separators=(",", ":")) + "\n"


# ---------------------------------------------------------------- tar

class HashingWriter:
    """Passes the tar bytes on and keeps their SHA-256 and count."""

    def __init__(self, sink):
        self._sink = sink
        self._digest = hashlib.sha256()
        self.size = 0

    def write(self, data):
        self._digest.update(data)
        self.size += len(data)
        return self._sink.write(data)

    def flush(self):
        if hasattr(self._sink, "flush"):
            self._sink.flush()

    @property
    def sha256(self):
        return self._digest.hexdigest()


def write_tar(root, files, folders, sink):
    """Writes the pack as a PAX tar stream into sink (an object with write()). Members are sorted by
    path (a folder before its contents), with fixed mtime, uid/gid 0, no user names, mode 755 for
    folders and 644 for files, so the same tree always gives the same bytes. Returns (sha256, size)
    of the stream."""
    out = HashingWriter(sink)
    entries = sorted([(rel, True, 0) for rel in folders] + [(rel, False, size) for rel, size in files])
    with tarfile.open(fileobj=out, mode="w|", format=tarfile.PAX_FORMAT, encoding="utf-8") as tar:
        for rel, is_dir, size in entries:
            info = tarfile.TarInfo(rel)
            info.mtime = TAR_MTIME
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            if is_dir:
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                tar.addfile(info)
            else:
                info.type = tarfile.REGTYPE
                info.mode = 0o644
                info.size = size
                with open(os.path.join(str(root), *rel.split("/")), "rb") as f:
                    tar.addfile(info, f)
    return out.sha256, out.size


def tar_to_xz(root, files, folders, xz, archive_path, log_path):
    """tar | xz -T0 -6 > archive_path. Returns (tar sha256, tar bytes)."""
    with open(archive_path, "wb") as archive, open(log_path, "wb") as log:
        proc = subprocess.Popen([xz, "-T0", "-6", "-c"], stdin=subprocess.PIPE, stdout=archive, stderr=log)
        result = None
        problem = None
        try:
            result = write_tar(root, files, folders, proc.stdin)
        except BrokenPipeError as e:  # xz stopped reading: its exit code and message say why
            problem = f"xz stopped reading its input ({e})"
        except BaseException:
            proc.kill()
            proc.wait()
            raise
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass
        code = proc.wait()
    if code != 0 or problem:
        message = Path(log_path).read_text(encoding="utf-8", errors="replace").strip()
        raise ToolError(f"xz failed with exit code {code}: {problem or ''} {message}".strip())
    return result


def split_archive(archive, out_dir, base_name, part_size):
    """Moves/splits the .tar.xz into <out_dir>/<base_name>.tar.xz (one part) or .tar.xz.001, .002, ...;
    returns [{"name", "size", "sha256"}]."""
    archive = Path(archive)
    out_dir = Path(out_dir)
    total = archive.stat().st_size
    if total <= part_size:
        name = f"{base_name}.tar.xz"
        target = out_dir / name
        shutil.move(str(archive), str(target))
        return [{"name": name, "size": total, "sha256": common.sha256_file(target)}]
    count = -(-total // part_size)
    if count > 999:
        raise ToolError(f"{count} parts are too many; use a bigger --part-size")
    parts = []
    with open(archive, "rb") as source:
        for number in range(1, count + 1):
            name = f"{base_name}.tar.xz.{number:03d}"
            digest = hashlib.sha256()
            remaining = part_size
            written = 0
            with open(out_dir / name, "wb") as target:
                while remaining > 0:
                    chunk = source.read(min(remaining, 8 << 20))
                    if not chunk:
                        break
                    target.write(chunk)
                    digest.update(chunk)
                    remaining -= len(chunk)
                    written += len(chunk)
            parts.append({"name": name, "size": written, "sha256": digest.hexdigest()})
    archive.unlink()
    return parts


# ---------------------------------------------------------------- the build

def existing_pack_ok(pack_dir, kind, pack_id, python_id):
    """The parsed pack.json when <pack_dir> holds a complete, intact build of this pack, else None."""
    info_path = Path(pack_dir) / "pack.json"
    try:
        info = json.loads(info_path.read_text(encoding="utf-8"))
        if (info.get("kind"), info.get("id"), info.get("python")) != (kind, pack_id, python_id):
            return None
        parts = info["parts"]
        if not parts:
            return None
        for part in parts:
            path = Path(pack_dir) / part["name"]
            if not path.is_file() or path.stat().st_size != part["size"] or common.sha256_file(path) != part["sha256"]:
                return None
        return info
    except (OSError, ValueError, KeyError, TypeError):
        return None


def pip_install(python, tree, lock, wheels, log_path, cwd):
    command = [python, "-I", "-m", "pip", "install", "--disable-pip-version-check", "--isolated",
               "--no-deps", "--require-hashes", "--only-binary=:all:", "--no-compile",
               "--target", str(tree), "-r", str(lock)]
    if wheels:
        command += ["--no-index", "--find-links", str(wheels)]
    with open(log_path, "wb") as log:
        code = subprocess.run(command, cwd=str(cwd), stdout=log, stderr=subprocess.STDOUT).returncode
    if code != 0:
        tail = Path(log_path).read_text(encoding="utf-8", errors="replace").splitlines()[-25:]
        raise ToolError(f"pip install failed with exit code {code}:\n" + "\n".join(tail))


def normalize_records(tree):
    """Makes every *.dist-info/RECORD match the pruned tree and the same on every build: rows of files
    that are not in the tree any more (pruned files, and the console-script launchers pip writes to
    ../../bin: their bytes change on every run because they embed a time stamp) are dropped, the rest is
    sorted. Nothing reads RECORD at run time. Returns the number of files rewritten."""
    tree = Path(tree)
    count = 0
    for record in sorted(tree.glob("*.dist-info/RECORD")):
        data = record.read_bytes()
        text = data.decode("utf-8")
        eol = "\r\n" if "\r\n" in text else "\n"
        kept = []
        for line in text.split(eol):
            if not line:
                continue
            path = next(csv.reader([line]))[0]
            if path.startswith("/") or ".." in path.split("/") or not (tree / path).is_file():
                continue
            kept.append(line)
        ordered = (eol.join(sorted(kept)) + eol).encode("utf-8")
        if ordered != data:
            record.write_bytes(ordered)
            count += 1
    return count


def build_pack(kind, *, runtime_dir=common.RUNTIME_DIR, wheels=None, out_dir=common.PACKS_DIR,
               work_dir=common.WORK_DIR, part_size=MAX_PART_SIZE, xz=None, force=False,
               keep_work=False, python=None, workers=None):
    python = python or sys.executable
    runtime_dir = Path(runtime_dir)
    python_info = common.load_python_json(runtime_dir)
    common.check_build_python(python_info)
    if not 0 < part_size <= MAX_PART_SIZE:
        raise ToolError(f"--part-size must be between 1 and {MAX_PART_SIZE}")
    wheels = os.path.abspath(wheels) if wheels else None
    out_dir = Path(os.path.abspath(out_dir))
    work_dir = Path(os.path.abspath(work_dir))
    pid, id_inputs = pack_id_module.compute_pack_id(kind, runtime_dir)
    pack_dir = out_dir / f"{kind}-{pid}"
    rules = prune_rules.load_rules(runtime_dir / "prune.txt")
    xz = find_xz(xz)
    xz_text = xz_version(xz)
    say(f"[{kind}] id {pid}  (xz: {xz_text})")

    if not force:
        info = existing_pack_ok(pack_dir, kind, pid, python_info["id"])
        if info:
            say(f"[{kind}] {pack_dir} is complete (every part present with the right size and hash): skipped")
            info["skipped"] = True
            return info

    seconds = {}
    clock = [time.monotonic()]

    def step(name):
        now = time.monotonic()
        if name:
            seconds[name] = round(now - clock[0], 1)
        clock[0] = now

    work = common.fresh_dir(work_dir / kind, WORK_MARKER)
    tree = work / "tree"
    try:
        step(None)
        say(f"[{kind}] pip install ...")
        pip_install(python, tree, runtime_dir / "locks" / f"{kind}.txt", wheels, work / "pip.log", work)
        if not tree.is_dir():
            raise ToolError("pip installed nothing")
        step("install")

        removed = prune_rules.apply_rules(tree, rules, "packs")
        emptied = common.remove_empty_dirs(tree)
        normalize_records(tree)
        say(f"[{kind}] pruned {sum(r['files'] for r in removed.values())} files "
            f"({sum(r['bytes'] for r in removed.values()):,} bytes) by {len(removed)} rule(s), "
            f"{len(emptied)} empty folder(s) removed")
        step("prune")

        compiled = common.compile_tree(tree, workers=workers, nocompile=prune_rules.nocompile_paths(rules, "packs"))
        say(f"[{kind}] compiled {compiled['py_files']} .py -> {compiled['pyc_files']} .pyc"
            + (f"; not compilable (nocompile rule): {compiled['failed_allowed']}" if compiled["failed_allowed"] else ""))
        if compiled["unused_nocompile"]:
            say(f"[{kind}] note: nocompile rules that matched nothing here: {compiled['unused_nocompile']}")
        step("compile")

        files, folders = common.walk_tree(tree)
        names = {rel for rel, _size in files}
        clash = [m for m in METADATA_NAMES if m in names]
        if clash:
            raise ToolError(f"the wheels contain a file named like the pack metadata: {clash}")
        empty = common.find_empty_dirs(tree)
        if empty:
            raise ToolError(f"empty folders remain (the extractor refuses them): {empty[:10]}")
        longest = validate_paths([rel for rel, _size in files], folders)
        say(f"[{kind}] {len(files)} files, {len(folders)} folders, longest path {longest} characters")
        step("check")

        sentinels = choose_sentinels(files)
        common.write_text_lf(tree / FILE_LIST_NAME, file_list_text(tree, files))
        common.write_text_lf(tree / MARKER_NAME, marker_text(pid, kind, python_info["id"], files, sentinels))
        unpacked_bytes = sum(size for _rel, size in files)
        step("describe")

        all_files, all_folders = common.walk_tree(tree)  # now with the two metadata files
        archive_path = work / "pack.tar.xz"
        tar_sha, tar_bytes = tar_to_xz(tree, all_files, all_folders, xz, archive_path, work / "xz.log")
        say(f"[{kind}] tar {tar_bytes:,} bytes (sha256 {tar_sha[:16]}...) -> xz {archive_path.stat().st_size:,} bytes")
        step("tar_xz")

        common.rmtree(pack_dir)
        pack_dir.mkdir(parents=True)
        parts = split_archive(archive_path, pack_dir, f"{kind}-{pid}", part_size)
        step("split")

        info = {
            "kind": kind, "id": pid, "python": python_info["id"],
            "unpacked_bytes": unpacked_bytes, "files": len(files), "parts": parts,
            "build": {
                "recipe": id_inputs["recipe"], "lock_sha256": id_inputs["lock"], "prune_sha256": id_inputs["prune"],
                "xz_version": xz_text, "wheels": wheels or "pip index", "longest_path": longest,
                "folders": len(folders), "py_files": compiled["py_files"], "pyc_files": compiled["pyc_files"],
                "not_compiled": compiled["failed_allowed"], "sentinels": len(sentinels),
                "tar_bytes": tar_bytes, "tar_sha256": tar_sha, "seconds": seconds,
            },
        }
        common.write_text_lf(pack_dir / "pack.json", json.dumps(info, indent=2, sort_keys=True) + "\n")
        return info
    finally:
        if keep_work:
            say(f"[{kind}] work folder kept: {work}")
        else:
            common.rmtree(work)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--kind", required=True, nargs="+", choices=common.KINDS)
    parser.add_argument("--wheels", help="a folder of wheels (offline); default: pip downloads from the indexes")
    parser.add_argument("--out", default=str(common.PACKS_DIR))
    parser.add_argument("--work", default=str(common.WORK_DIR))
    parser.add_argument("--part-size", type=int, default=MAX_PART_SIZE, help=f"bytes per part, at most {MAX_PART_SIZE}")
    parser.add_argument("--xz", help="path of xz (default: PATH, then Git for Windows)")
    parser.add_argument("--force", action="store_true", help="build again even when the pack is complete")
    parser.add_argument("--keep-work", action="store_true")
    parser.add_argument("--runtime-dir", default=str(common.RUNTIME_DIR))
    parser.add_argument("--workers", type=int, help="processes for compiling (default: up to 8)")
    args = parser.parse_args(argv)
    for kind in args.kind:
        info = build_pack(kind, runtime_dir=args.runtime_dir, wheels=args.wheels, out_dir=args.out,
                          work_dir=args.work, part_size=args.part_size, xz=args.xz, force=args.force,
                          keep_work=args.keep_work, workers=args.workers)
        archive_bytes = sum(p["size"] for p in info["parts"])
        say(f"[{kind}] id {info['id']}: {info['files']} files, {info['unpacked_bytes']:,} bytes unpacked, "
            f"{archive_bytes:,} bytes archived in {len(info['parts'])} part(s)")
    return 0


if __name__ == "__main__":
    sys.exit(common.run_tool(main))
