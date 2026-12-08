"""The pictures' descriptions (768 numbers per picture or video frame, from the anime ViT) in one SQLite file
under cache/. Everything in it can be made again from the media files, so a broken file is renamed aside and
recreated, and a file made with another model is emptied when opened. Vectors are stored as float16
little-endian blobs of exactly 1,536 bytes. While the file can't be used, reads are empty and writes are skipped."""
import sqlite3
from typing import Iterable, Iterator, Optional

import numpy as np

from sqlite_file import SqliteFile

FEATURE_DIM = 768
VECTOR_BYTES = FEATURE_DIM * 2
READ_CHUNK = 500  # keys per SELECT ... IN (...), under SQLite's variable limit
ITER_CHUNK = 4096

_MIGRATIONS = (
    (
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
        # An ordinary rowid table: iter_all pages through it by rowid, and an update keeps the rowid
        """CREATE TABLE features (
            key TEXT PRIMARY KEY,
            signature TEXT NOT NULL,
            vec BLOB,
            error TEXT
        )""",
    ),
)

_UPSERT_SQL = (
    "INSERT INTO features (key, signature, vec, error) VALUES (?, ?, ?, ?) "
    "ON CONFLICT(key) DO UPDATE SET signature = excluded.signature, vec = excluded.vec, error = excluded.error"
)
_INVALID_VECTOR = "invalid description"


def encode_vector(vector) -> Optional[bytes]:
    """The 1,536-byte float16 blob of 768 finite numbers; None for anything else (wrong length or shape,
    NaN, infinity, a value too large for float16, not numbers at all)."""
    try:
        array = np.asarray(vector, dtype=np.float32)
    except (TypeError, ValueError):
        return None
    if array.shape != (FEATURE_DIM,):
        return None
    with np.errstate(over="ignore"):  # a value too large for float16 becomes infinity, caught below
        half = array.astype("<f2")
    if not np.isfinite(half).all():
        return None
    return half.tobytes()


class FeatureStore(SqliteFile):
    LABEL = "FeatureStore"
    MIGRATIONS = _MIGRATIONS
    WHAT_IS_OFF = "character descriptions are off"

    def __init__(self, db_path, model_sha: str):
        super().__init__(db_path)
        self.model_sha = str(model_sha)

    @property
    def version(self) -> int:
        """Bumped after every committed write (and when the file is opened)."""
        return self._version

    def _after_open(self, conn: sqlite3.Connection):
        row = conn.execute("SELECT value FROM meta WHERE key = 'model_sha'").fetchone()
        if row is not None and row[0] == self.model_sha:
            return
        if row is not None:
            print(f"[FeatureStore] {self.db_path} was made with another model; emptied it")

        def reset():
            conn.execute("DELETE FROM features")
            conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('model_sha', ?)", (self.model_sha,))

        self._transaction(conn, reset)

    # ------------------------------------------------------------------ reads (never raise)

    def signatures(self) -> dict:
        """{feature key: (signature, has a description)} for the whole table."""
        with self._lock:
            conn = self._connection()
            if conn is None:
                return {}
            try:
                rows = conn.execute("SELECT key, signature, vec IS NOT NULL FROM features").fetchall()
            except sqlite3.Error as e:
                if not self._set_aside_if_broken(e):
                    self._warn(f"cannot read {self.db_path}: {e}")
                return {}
        return {key: (signature, bool(has)) for key, signature, has in rows}

    def counts(self) -> tuple:
        """(with a description, failed)"""
        with self._lock:
            conn = self._connection()
            if conn is None:
                return 0, 0
            try:
                return conn.execute(
                    "SELECT COALESCE(SUM(vec IS NOT NULL), 0), COALESCE(SUM(vec IS NULL), 0) FROM features"
                ).fetchone()
            except sqlite3.Error as e:
                if not self._set_aside_if_broken(e):
                    self._warn(f"cannot read {self.db_path}: {e}")
                return 0, 0

    @staticmethod
    def _matrix(blobs) -> np.ndarray:
        if not blobs:
            return np.zeros((0, FEATURE_DIM), dtype=np.float16)
        # A bytearray: the matrix is writable, and joining 1,536-byte blobs is one copy
        return np.frombuffer(bytearray().join(blobs), dtype="<f2").astype(np.float16, copy=False).reshape(
            len(blobs), FEATURE_DIM
        )

    def load(self, keys: Iterable[str]) -> tuple:
        """(the keys that have a description, their float16 [n, 768] matrix), in the order asked. Keys with no
        row, or with an error, are left out."""
        keys = list(dict.fromkeys(keys))
        found = {}
        for start in range(0, len(keys), READ_CHUNK):
            batch = keys[start:start + READ_CHUNK]
            with self._lock:
                conn = self._connection()
                if conn is None:
                    break
                try:
                    rows = conn.execute(
                        f"SELECT key, vec FROM features WHERE vec IS NOT NULL AND key IN ({', '.join('?' * len(batch))})",
                        batch,
                    ).fetchall()
                except sqlite3.Error as e:
                    if not self._set_aside_if_broken(e):
                        self._warn(f"cannot read {self.db_path}: {e}")
                    break
            for key, blob in rows:
                if len(blob) == VECTOR_BYTES:
                    found[key] = blob
        ordered = [key for key in keys if key in found]
        return ordered, self._matrix([found[key] for key in ordered])

    def iter_all(self, chunk: int = ITER_CHUNK) -> Iterator[tuple]:
        """Yields (keys, float16 [n, 768] matrix) over every stored description, `chunk` rows at a time. The
        lock is held only while a chunk is read, so writes go on between chunks."""
        chunk = max(1, int(chunk))
        last_rowid = 0
        while True:
            with self._lock:
                conn = self._connection()
                if conn is None:
                    return
                try:
                    rows = conn.execute(
                        "SELECT rowid, key, vec FROM features WHERE rowid > ? AND vec IS NOT NULL "
                        "ORDER BY rowid LIMIT ?",
                        (last_rowid, chunk),
                    ).fetchall()
                except sqlite3.Error as e:
                    if not self._set_aside_if_broken(e):
                        self._warn(f"cannot read {self.db_path}: {e}")
                    return
            if not rows:
                return
            last_rowid = rows[-1][0]
            rows = [row for row in rows if len(row[2]) == VECTOR_BYTES]
            if rows:
                yield [row[1] for row in rows], self._matrix([row[2] for row in rows])

    # ------------------------------------------------------------------ writes (skipped while unusable)

    def put(self, rows) -> int:
        """Insert or replace rows [(key, signature, vector [768] or None, error text or None)] in one
        transaction. A row with an error has no vector; a vector that is not 768 finite numbers is stored as
        an error. Returns the number of rows written (0 while the file can't be used)."""
        values = []
        for key, signature, vector, error in rows:
            if not isinstance(key, str) or not key:
                raise ValueError(f"a feature key must be a non-empty string, not {key!r}")
            blob = None
            if not error:
                error = None
                blob = encode_vector(vector) if vector is not None else None
                if blob is None:
                    error = _INVALID_VECTOR if vector is not None else "no description"
            values.append((key, signature or "", blob, error))
        if not values:
            return 0
        with self._lock:
            conn = self._connection()
            if conn is None:
                return 0
            try:
                self._transaction(conn, lambda: conn.executemany(_UPSERT_SQL, values))
            except sqlite3.Error as e:
                if not self._set_aside_if_broken(e):
                    self._warn(f"cannot write {self.db_path}: {e}")
                return 0
            self._version += 1
        return len(values)

    def clear(self):
        with self._lock:
            conn = self._connection()
            if conn is None:
                return
            try:
                self._transaction(conn, lambda: conn.execute("DELETE FROM features"))
            except sqlite3.Error as e:
                if not self._set_aside_if_broken(e):
                    self._warn(f"cannot write {self.db_path}: {e}")
                return
            self._version += 1
