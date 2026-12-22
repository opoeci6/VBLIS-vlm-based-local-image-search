"""What the face scan found: which pictures were read and, for each face, its box, points, quality numbers and
the 128 numbers that describe it, in one SQLite file (data/faces/faces.sqlite3). Everything in it can be made
again from the pictures, so a broken file is renamed aside and recreated, and a file made with another model is
emptied. While the file can't be used, reads are empty and writes are skipped.

A file key can hold a path, and so can an error message: neither is put into a log line or an exception here, and
of an error text only the exception type is stored (see _error_text)."""
import math
import operator
import re
import sqlite3
import threading
import time
from types import MappingProxyType
from typing import Mapping, NamedTuple, Optional

import numpy as np

import face_rules
from sqlite_file import SqliteFile

VECTOR_DIM = face_rules.VECTOR_DIM
VECTOR_BYTES = VECTOR_DIM * 4
POINT_COUNT = 10

_MIGRATIONS = (
    (
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
        # Every file that was read, with or without faces, so it isn't read again
        """CREATE TABLE files (
            file_key TEXT PRIMARY KEY,
            error TEXT,
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            at REAL NOT NULL
        ) WITHOUT ROWID""",
        # An ordinary rowid table: the rows are too large for WITHOUT ROWID
        """CREATE TABLE faces (
            face_id TEXT PRIMARY KEY,
            file_key TEXT NOT NULL,
            x INTEGER NOT NULL,
            y INTEGER NOT NULL,
            w INTEGER NOT NULL,
            h INTEGER NOT NULL,
            points BLOB NOT NULL,
            score REAL NOT NULL,
            strength REAL NOT NULL,
            side REAL NOT NULL,
            vector BLOB NOT NULL
        )""",
        "CREATE INDEX faces_by_file ON faces (file_key, face_id)",
    ),
)

_ERROR_TYPE_RE = re.compile(r"\s*([A-Za-z_][A-Za-z0-9_]{1,63})\s*(?::|$)", re.ASCII)


# ---------------------------------------------------------------------- values (people_store.py uses them too)

def whole_numbers(values, count: int, what: str) -> tuple:
    """`values` as a tuple of `count` whole numbers (numpy's too) that fit in 32 bits; ValueError otherwise."""
    try:
        values = tuple(values)
        if any(isinstance(value, (bool, np.bool_)) for value in values):
            raise TypeError
        numbers = tuple(operator.index(value) for value in values)
    except TypeError:
        raise ValueError(f"{what} must be whole numbers") from None
    if len(numbers) != count or not all(-2 ** 31 <= number < 2 ** 31 for number in numbers):
        raise ValueError(f"{what} must be {count} whole numbers")
    return numbers


def vector_blob(vector) -> bytes:
    """The 512-byte float32 little-endian blob of 128 finite numbers; ValueError for anything else."""
    try:
        with np.errstate(over="ignore"):  # a value too large for float32 becomes infinity, caught below
            array = np.asarray(vector, dtype="<f4")
    except (TypeError, ValueError, OverflowError):
        raise ValueError(f"a face vector must be {VECTOR_DIM} finite numbers") from None
    if array.shape != (VECTOR_DIM,) or not np.isfinite(array).all():
        raise ValueError(f"a face vector must be {VECTOR_DIM} finite numbers")
    return array.tobytes()


def _finite(value, what: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        raise ValueError(f"the {what} must be a finite number") from None
    if not math.isfinite(number):
        raise ValueError(f"the {what} must be a finite number")
    return number


def _error_text(error: str) -> str:
    """What is stored of an error: the exception type when the text is "Type" or "Type: message", else just
    "error". A message can name the file (and a picture's name can be a person's), so it is never kept."""
    match = _ERROR_TYPE_RE.match(error)
    return match.group(1) if match else "error"


class ScanRow(NamedTuple):
    file_key: str
    error: Optional[str]  # None (or "") = the file was read
    width: int
    height: int
    faces: tuple  # face_engine.FoundFace, or anything with its attributes


class FaceSnapshot(NamedTuple):
    version: int
    ids: tuple  # face ids, row by row; the rows are sorted by file key, then face id
    keys: tuple  # the file key of each row
    boxes: np.ndarray  # int32 [N, 4]
    vectors: np.ndarray  # float32 [N, 128]
    clear: np.ndarray  # bool [N]
    score: np.ndarray  # float32 [N]
    strength: np.ndarray  # float32 [N]
    side: np.ndarray  # float32 [N]
    rows_of: Mapping  # file key -> the row numbers of its faces


def _frozen(array: np.ndarray) -> np.ndarray:
    array.setflags(write=False)
    return array


def _snapshot_of(version: int, rows: list) -> FaceSnapshot:
    """rows: (face_id, file_key, x, y, w, h, score, strength, side, vector) in snapshot order."""
    count = len(rows)
    rows_of: dict = {}
    for number, row in enumerate(rows):
        rows_of.setdefault(row[1], []).append(number)
    return FaceSnapshot(
        version,
        tuple(row[0] for row in rows),
        tuple(row[1] for row in rows),
        _frozen(np.array([row[2:6] for row in rows], dtype=np.int32).reshape(count, 4)),
        # frombuffer over bytes is read-only already; joining the blobs is the only copy
        np.frombuffer(b"".join(row[9] for row in rows), dtype="<f4").reshape(count, VECTOR_DIM),
        _frozen(np.fromiter((face_rules.is_clear(row[6], row[7], row[8]) for row in rows), dtype=bool, count=count)),
        _frozen(np.fromiter((row[6] for row in rows), dtype=np.float32, count=count)),
        _frozen(np.fromiter((row[7] for row in rows), dtype=np.float32, count=count)),
        _frozen(np.fromiter((row[8] for row in rows), dtype=np.float32, count=count)),
        MappingProxyType({key: tuple(numbers) for key, numbers in rows_of.items()}),
    )


class FaceStore(SqliteFile):
    """One connection guarded by one lock, opened on first use. See SqliteFile for the file handling."""

    LABEL = "FaceStore"
    MIGRATIONS = _MIGRATIONS
    WHAT_IS_OFF = "finding people in photos is off"

    def __init__(self, db_path):
        super().__init__(db_path)
        self._snapshot_lock = threading.Lock()
        self._snapshot: Optional[FaceSnapshot] = None

    def _after_open(self, conn: sqlite3.Connection):
        # What is deleted here is private: SQLite writes zeros over it instead of leaving it in the file's free pages
        conn.execute("PRAGMA secure_delete=ON")
        self._empty_log(conn)  # a run that did not end cleanly may have left deleted rows in the log

    @property
    def version(self) -> int:
        """Bumped after every committed write that changed something (and when the file is opened)."""
        return self._version

    # ------------------------------------------------------------------ reads (never raise)

    def scanned(self) -> dict:
        """{file key: True when it was read, False when it failed} of the engine the file holds."""
        with self._lock:
            conn = self._connection()
            if conn is None:
                return {}
            try:
                rows = conn.execute("SELECT file_key, error IS NULL FROM files").fetchall()
            except sqlite3.Error as e:
                if not self._set_aside_if_broken(e):
                    self._warn(f"cannot read {self.db_path}: {e}")
                return {}
        return {key: bool(ok) for key, ok in rows}

    def snapshot(self) -> FaceSnapshot:
        """Every stored face, rebuilt only when a write happened since the last call. The returned snapshot never
        changes. It never raises: when the file can't be read, the last good snapshot (or an empty one) comes
        back and the next call tries again."""
        snapshot = self._snapshot
        if snapshot is not None and snapshot.version == self._version:
            return snapshot
        with self._snapshot_lock:
            snapshot = self._snapshot
            if snapshot is not None and snapshot.version == self._version:
                return snapshot
            with self._lock:
                conn = self._connection()
                version = self._version  # read after _connection(), which bumps it when it opens the file
                if conn is None:
                    return snapshot or _snapshot_of(version, [])
                try:
                    rows = conn.execute(
                        "SELECT face_id, file_key, x, y, w, h, score, strength, side, vector FROM faces "
                        "ORDER BY file_key, face_id").fetchall()
                except sqlite3.Error as e:
                    if self._set_aside_if_broken(e):
                        # What was read before is gone with the file: no old snapshot comes back
                        self._snapshot = None
                        return _snapshot_of(self._version, [])
                    self._warn(f"cannot read {self.db_path}: {e}")
                    return snapshot or _snapshot_of(version, [])
            snapshot = _snapshot_of(version, [row for row in rows if len(row[9]) == VECTOR_BYTES])
            self._snapshot = snapshot
            return snapshot

    # ------------------------------------------------------------------ writes (skipped while unusable)

    def _write(self, work, failed):
        """Run work(conn) -> (changed, result) in one transaction and return its result; `failed` when the file
        can't be used."""
        with self._lock:
            conn = self._connection()
            if conn is None:
                return failed
            try:
                changed, result = self._transaction(conn, lambda: work(conn))
            except sqlite3.Error as e:
                if not self._set_aside_if_broken(e):
                    self._warn(f"cannot write {self.db_path}: {e}")
                return failed
            if changed:
                self._version += 1
            if changed or self._log_due:
                self._empty_log(conn)  # what was deleted or replaced must not stay readable in the log
            return result

    @staticmethod
    def _adopt(conn, engine: str) -> bool:
        """Make the file the given engine's; what another engine wrote goes. True when something changed."""
        row = conn.execute("SELECT value FROM meta WHERE key = 'engine'").fetchone()
        if row is not None and row[0] == engine:
            return False
        if row is not None:
            print("[FaceStore] the faces were described by another model; emptied the file")
        conn.execute("DELETE FROM faces")
        conn.execute("DELETE FROM files")
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('engine', ?)", (engine,))
        return True

    @staticmethod
    def _check_engine(engine):
        if not isinstance(engine, str) or not engine:
            raise ValueError("the engine must be a non-empty text")

    def use_engine(self, engine: str):
        """Say which models describe the faces now. Another engine than the file's empties it (its numbers can't
        be compared with the new ones); the same one does nothing."""
        self._check_engine(engine)

        def work(conn):
            return self._adopt(conn, engine), None

        self._write(work, None)

    def put(self, rows, engine: str) -> bool:
        """Replace everything about the files of these ScanRows, in one transaction. A row with an error keeps no
        faces. `engine` works as in use_engine, so a new or recreated file takes it over. False when the file
        can't be used; ValueError for a bad row, and nothing is written then."""
        self._check_engine(engine)
        now = time.time()
        files: dict = {}
        faces: dict = {}
        for row in rows:
            key = row.file_key
            if not isinstance(key, str) or not key:
                raise ValueError("a file key must be a non-empty text")
            if row.error is not None and not isinstance(row.error, str):
                raise ValueError("an error must be text or None")
            error = _error_text(row.error) if row.error else None
            width, height = whole_numbers((row.width, row.height), 2, "the width and height")
            files[key] = (key, error, width, height, now)
            found: dict = {}
            for face in (() if error else row.faces):
                box = whole_numbers(face.box, 4, "a box")
                identifier = face_rules.face_id(key, box)
                if identifier in found:  # two detections with one box are one face
                    continue
                found[identifier] = (
                    identifier, key, *box,
                    np.array(whole_numbers(face.points, POINT_COUNT, "the points"), dtype="<i4").tobytes(),
                    _finite(face.score, "score"), _finite(face.strength, "strength"), _finite(face.side, "side"),
                    vector_blob(face.vector),
                )
            faces[key] = tuple(found.values())
        if not files:
            return True

        def work(conn):
            self._adopt(conn, engine)
            conn.executemany("DELETE FROM faces WHERE file_key = ?", [(key,) for key in files])
            conn.executemany("INSERT OR REPLACE INTO files (file_key, error, width, height, at) VALUES (?, ?, ?, ?, ?)",
                             list(files.values()))
            conn.executemany(
                "INSERT INTO faces (face_id, file_key, x, y, w, h, points, score, strength, side, vector) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [face for found in faces.values() for face in found])
            return True, True

        return self._write(work, False)

    def prune(self, keep: set) -> int:
        """Forget the files whose key is not in `keep`, with their faces; returns how many files went."""
        keep = set(keep)

        def work(conn):
            gone = [(key,) for (key,) in conn.execute("SELECT file_key FROM files").fetchall() if key not in keep]
            conn.executemany("DELETE FROM faces WHERE file_key = ?", gone)
            conn.executemany("DELETE FROM files WHERE file_key = ?", gone)
            return bool(gone), len(gone)

        return self._write(work, 0)

    def clear(self):
        def work(conn):
            for table in ("faces", "files", "meta"):
                conn.execute(f"DELETE FROM {table}")
            return True, None

        self._write(work, None)

    def close(self):
        super().close()
        with self._snapshot_lock:
            self._snapshot = None
