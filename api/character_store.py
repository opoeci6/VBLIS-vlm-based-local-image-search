"""What the user made for the character search: characters of their own, extra search names for any
character, fixes ("this picture shows / does not show that character") and the picture chosen to show a character
(its cover), in one SQLite file under data/.
It is the user's own work, so a write that can't reach the file raises StoreUnavailable instead of being
lost silently, and a broken file is renamed aside (never deleted). Search reads an immutable in-memory
snapshot that is rebuilt only after a write; reads never raise."""
import math
import os
import re
import sqlite3
import threading
import time
import unicodedata
import uuid
from types import MappingProxyType
from typing import Mapping, NamedTuple, Optional

from media_registry import MediaRegistry
from sqlite_file import SqliteFile

CHARACTER_ID_PATTERN = r"^(d:\d{1,9}|s:[0-9a-f]{32})$"
MAX_NAME_LENGTH = 80
MAX_NAMES = 20
MAX_OWN_CHARACTERS = 500
MAX_KEY_LENGTH = 2048  # a file key or a path
_INT64_LIMIT = 2 ** 63   # SQLite keeps whole numbers in 64 bits

_ID_RE = re.compile(CHARACTER_ID_PATTERN, re.ASCII)
_FILE_KEY_PREFIXES = ("sha256:", "key:", "video:")

_MIGRATIONS = (
    (
        """CREATE TABLE own (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            series TEXT NOT NULL,
            created_at REAL NOT NULL
        ) WITHOUT ROWID""",
        """CREATE TABLE names (
            character_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            name TEXT NOT NULL,
            PRIMARY KEY (character_id, position)
        ) WITHOUT ROWID""",
        """CREATE TABLE fixes (
            file_key TEXT NOT NULL,
            character_id TEXT NOT NULL,
            verdict INTEGER NOT NULL CHECK (verdict IN (1, -1)),
            frame_ms INTEGER,
            path TEXT NOT NULL,
            at REAL NOT NULL,
            PRIMARY KEY (file_key, character_id)
        ) WITHOUT ROWID""",
        "CREATE INDEX fixes_by_character ON fixes (character_id)",
    ),
    (
        # Pictures the user hid from Unrecognized (the Characters window)
        "CREATE TABLE hidden (file_key TEXT PRIMARY KEY, at REAL NOT NULL) WITHOUT ROWID",
    ),
    (
        # The picture the user chose to show for a character (the Characters window); one per character
        """CREATE TABLE covers (
            character_id TEXT PRIMARY KEY,
            file_key TEXT NOT NULL,
            frame_ms INTEGER,
            path TEXT NOT NULL,
            at REAL NOT NULL
        ) WITHOUT ROWID""",
    ),
    (
        # Pictures the user said show no one else to name (the "May show more characters" list)
        "CREATE TABLE settled (file_key TEXT PRIMARY KEY, path TEXT NOT NULL, at REAL NOT NULL) WITHOUT ROWID",
    ),
)


class StoreUnavailable(RuntimeError):
    """A write could not reach the file (busy, unreachable, from a newer app, or closed)."""


# ---------------------------------------------------------------------- keys

def _is_video(meta: Mapping) -> bool:
    # Image records written before video support have no media_type
    return meta.get("media_type", "image") == "video"


def file_key(path: str, meta: Mapping) -> str:
    """What a fix belongs to. A picture: `sha256:<hash>` from its record's hash (copies share it), or
    `key:<registry key>` when the record has none (old records); a video: `video:<registry key>`.
    meta is a Chroma record's metadata."""
    if _is_video(meta):
        return "video:" + MediaRegistry.key_for(path)
    file_hash = meta.get("hash")
    if isinstance(file_hash, str) and file_hash:
        return "sha256:" + file_hash
    if not path:
        raise ValueError("a picture without a hash needs its path")
    return "key:" + MediaRegistry.key_for(path)


def feature_key(record_id: str, path: str, meta: Mapping) -> tuple:
    """(key, signature) of what a description belongs to. A picture: its file key, signature "". A video
    frame: `frame:<record id>` (ids look like video:<source key>:<ms>), signature = the record's hash, which
    changes when the video file changes."""
    if record_id.startswith("video:") or _is_video(meta):
        file_hash = meta.get("hash")
        return "frame:" + record_id, file_hash if isinstance(file_hash, str) else ""
    return file_key(path, meta), ""


# ---------------------------------------------------------------------- values

class OwnCharacter(NamedTuple):
    id: str
    name: str
    series: str  # free text, "" = none
    created_at: float


class Fix(NamedTuple):
    verdict: int  # 1 = it shows the character, -1 = it does not
    frame_ms: Optional[int]  # the video frame the user was looking at; None for a picture
    path: str
    at: float


class Cover(NamedTuple):
    file_key: str  # the file key of the picture or video the user chose
    frame_ms: Optional[int]  # the video frame that was chosen; None for a picture
    path: str
    at: float


_EMPTY = MappingProxyType({})


class StoreSnapshot(NamedTuple):
    version: int
    own: Mapping[str, OwnCharacter]
    names: Mapping[str, tuple]  # character id -> the user's extra names, in order
    fixes: Mapping[str, Mapping[str, Fix]]  # file key -> {character id: Fix}
    hidden: frozenset = frozenset()  # file keys of the pictures hidden from Unrecognized
    covers: Mapping[str, Cover] = _EMPTY  # character id -> the picture the user chose to show for it
    settled: Mapping[str, str] = _EMPTY  # file key -> path of the pictures that show no one else to name
    settled_at: Mapping[str, float] = _EMPTY  # file key -> when the user settled it (time.time())


def _name_key(name: str) -> str:
    return unicodedata.normalize("NFKC", name).casefold()


def _clean_name(name, what="name") -> str:
    """The trimmed name; ValueError when it is not text, empty or too long."""
    if not isinstance(name, str):
        raise ValueError(f"the {what} must be text")
    name = name.strip()
    if not name:
        raise ValueError(f"the {what} is empty")
    if len(name) > MAX_NAME_LENGTH:
        raise ValueError(f"the {what} is longer than {MAX_NAME_LENGTH} characters")
    return name


def _is_number(value) -> bool:
    """A finite number that SQLite can store (a whole number must fit in 64 bits)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(value, int):
        return -_INT64_LIMIT <= value < _INT64_LIMIT
    return math.isfinite(value)


def _is_character_id(value) -> bool:
    return isinstance(value, str) and _ID_RE.fullmatch(value) is not None


def _is_file_key(value) -> bool:
    return (isinstance(value, str) and value.startswith(_FILE_KEY_PREFIXES) and len(value) <= MAX_KEY_LENGTH
            and value.split(":", 1)[1] != "")


def _check_fix(file_key_value, character_id, verdict, frame_ms):
    if not _is_file_key(file_key_value):
        raise ValueError(f"not a file key: {file_key_value!r}")
    if not _is_character_id(character_id):
        raise ValueError(f"not a character id: {character_id!r}")
    if isinstance(verdict, bool) or not isinstance(verdict, int) or verdict not in (1, -1):
        raise ValueError("the verdict must be 1 or -1")
    _check_frame_ms(frame_ms)


def _check_frame_ms(frame_ms):
    if frame_ms is not None and (isinstance(frame_ms, bool) or not isinstance(frame_ms, int) or frame_ms < 0
                                 or frame_ms >= _INT64_LIMIT):
        raise ValueError("frame_ms must be a whole number of milliseconds or None")


class CharacterStore(SqliteFile):
    """One connection guarded by one lock, opened on first use. See SqliteFile for the file handling.
    `problem` says why the file can't be used or was replaced: "broken_file_moved", "newer_version",
    "unavailable" or None."""

    LABEL = "CharacterStore"
    MIGRATIONS = _MIGRATIONS
    WHAT_IS_OFF = "your own characters, names and fixes are off"

    def __init__(self, db_path):
        super().__init__(db_path)
        self._snapshot_lock = threading.Lock()
        self._snapshot: Optional[StoreSnapshot] = None

    # ------------------------------------------------------------------ reads

    def snapshot(self) -> StoreSnapshot:
        """Everything the store holds, rebuilt only when a write happened since the last call. The returned
        snapshot never changes. It never raises: when the file can't be read, the last good snapshot (or an
        empty one) comes back and the next call tries again."""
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
                    return snapshot or StoreSnapshot(version, _EMPTY, _EMPTY, _EMPTY)
                try:
                    own_rows = conn.execute("SELECT id, name, series, created_at FROM own ORDER BY created_at, id")
                    own = {row[0]: OwnCharacter(*row) for row in own_rows.fetchall()}
                    name_rows = conn.execute(
                        "SELECT character_id, name FROM names ORDER BY character_id, position"
                    ).fetchall()
                    fix_rows = conn.execute(
                        "SELECT file_key, character_id, verdict, frame_ms, path, at FROM fixes"
                    ).fetchall()
                    hidden_rows = conn.execute("SELECT file_key FROM hidden").fetchall()
                    cover_rows = conn.execute(
                        "SELECT character_id, file_key, frame_ms, path, at FROM covers").fetchall()
                    settled_rows = conn.execute("SELECT file_key, path, at FROM settled").fetchall()
                except sqlite3.Error as e:
                    if self._set_aside_if_broken(e):
                        # What was read before is gone with the file: no old snapshot comes back
                        self._snapshot = None
                        return StoreSnapshot(self._version, _EMPTY, _EMPTY, _EMPTY)
                    self._warn(f"cannot read {self.db_path}: {e}")
                    return snapshot or StoreSnapshot(version, _EMPTY, _EMPTY, _EMPTY)
            names: dict = {}
            for character_id, name in name_rows:
                names.setdefault(character_id, []).append(name)
            fixes: dict = {}
            for key, character_id, verdict, frame_ms, path, at in fix_rows:
                fixes.setdefault(key, {})[character_id] = Fix(verdict, frame_ms, path, at)
            snapshot = StoreSnapshot(
                version,
                MappingProxyType(own),
                MappingProxyType({key: tuple(value) for key, value in names.items()}),
                MappingProxyType({key: MappingProxyType(value) for key, value in fixes.items()}),
                frozenset(row[0] for row in hidden_rows),
                MappingProxyType({row[0]: Cover(*row[1:]) for row in cover_rows}),
                MappingProxyType({row[0]: row[1] for row in settled_rows}),
                MappingProxyType({row[0]: row[2] for row in settled_rows}),
            )
            self._snapshot = snapshot
            return snapshot

    def export_rows(self) -> list:
        """Every own character, extra name, fix and cover as JSON-ready dicts with a "kind" of "own", "name",
        "fix" or "cover" (names in their order). import_rows reads them back."""
        snapshot = self.snapshot()
        rows = [
            {"kind": "own", "id": c.id, "name": c.name, "series": c.series, "created_at": c.created_at}
            for c in snapshot.own.values()
        ]
        for character_id, names in snapshot.names.items():
            rows.extend({"kind": "name", "character_id": character_id, "name": name, "position": position}
                        for position, name in enumerate(names))
        for key, per_character in snapshot.fixes.items():
            rows.extend(
                {"kind": "fix", "file_key": key, "character_id": character_id, "verdict": f.verdict,
                 "frame_ms": f.frame_ms, "path": f.path, "at": f.at}
                for character_id, f in per_character.items()
            )
        rows.extend(
            {"kind": "cover", "character_id": character_id, "file_key": c.file_key, "frame_ms": c.frame_ms,
             "path": c.path, "at": c.at}
            for character_id, c in snapshot.covers.items()
        )
        return rows

    # ------------------------------------------------------------------ writes

    def _write(self, work):
        """Run work(conn) in one transaction and bump the version. Exceptions of work (ValueError, KeyError)
        roll back and pass on; a file that can't be used raises StoreUnavailable."""
        with self._lock:
            conn = self._connection()
            if conn is None:
                reason = "closed" if self._closed else (self._state or "unavailable")
                raise StoreUnavailable(f"the character file {self.db_path} cannot be written ({reason})")
            try:
                result = self._transaction(conn, lambda: work(conn))
            except sqlite3.Error as e:
                if not self._set_aside_if_broken(e):
                    self._warn(f"cannot write {self.db_path}: {e}")
                raise StoreUnavailable(f"the character file {self.db_path} cannot be written: {e}") from e
            self._version += 1
            return result

    def has_rows(self) -> bool:
        """True when the file holds any own character, name or fix. A cover alone does not count: it is only a choice
        of picture, worth nothing without the rest. A file that does not exist is not created. StoreUnavailable when
        it exists and can't be read."""
        if not os.path.exists(self.db_path):
            return False
        with self._lock:
            conn = self._connection()
            if conn is None:
                reason = "closed" if self._closed else (self._state or "unavailable")
                raise StoreUnavailable(f"the character file {self.db_path} cannot be read ({reason})")
            try:
                return any(conn.execute(f"SELECT EXISTS (SELECT 1 FROM {table})").fetchone()[0]
                           for table in ("own", "names", "fixes"))
            except sqlite3.Error as e:
                if self._set_aside_if_broken(e):
                    return False  # what it held is kept aside; a new file starts empty
                self._warn(f"cannot read {self.db_path}: {e}")
                raise StoreUnavailable(f"the character file {self.db_path} cannot be read: {e}") from e

    @staticmethod
    def _own_names(conn, skip_id=None) -> dict:
        """{normalised name: id} of the own characters."""
        return {_name_key(name): character_id for character_id, name in conn.execute("SELECT id, name FROM own")
                if character_id != skip_id}

    @staticmethod
    def _require_character(conn, character_id):
        """ValueError for a bad id, KeyError for an own id that does not exist; listed ids always pass."""
        if not _is_character_id(character_id):
            raise ValueError(f"not a character id: {character_id!r}")
        if character_id.startswith("s:") and conn.execute(
                "SELECT 1 FROM own WHERE id = ?", (character_id,)).fetchone() is None:
            raise KeyError(character_id)

    def create_own(self, name, series="") -> str:
        """Add a character of the user's own; returns its id. ValueError on an empty, too long or duplicate
        name (judged by NFKC + casefold) or when there are MAX_OWN_CHARACTERS already."""
        name = _clean_name(name)
        series = _clean_series(series)
        character_id = "s:" + uuid.uuid4().hex

        def work(conn):
            if _name_key(name) in self._own_names(conn):
                raise ValueError(f"there is already a character named {name!r}")
            if conn.execute("SELECT COUNT(*) FROM own").fetchone()[0] >= MAX_OWN_CHARACTERS:
                raise ValueError(f"at most {MAX_OWN_CHARACTERS} characters of your own are allowed")
            conn.execute("INSERT INTO own (id, name, series, created_at) VALUES (?, ?, ?, ?)",
                         (character_id, name, series, time.time()))

        self._write(work)
        return character_id

    def update_own(self, character_id, name=None, series=None):
        """Rename a character or change its series (None leaves a field alone). KeyError when unknown;
        ValueError as in create_own."""
        new_name = _clean_name(name) if name is not None else None
        new_series = _clean_series(series) if series is not None else None

        def work(conn):
            row = conn.execute("SELECT name, series FROM own WHERE id = ?", (character_id,)).fetchone()
            if row is None:
                raise KeyError(character_id)
            if new_name is not None and _name_key(new_name) in self._own_names(conn, skip_id=character_id):
                raise ValueError(f"there is already a character named {new_name!r}")
            conn.execute("UPDATE own SET name = ?, series = ? WHERE id = ?", (
                row[0] if new_name is None else new_name, row[1] if new_series is None else new_series,
                character_id))

        self._write(work)

    def delete_own(self, character_id):
        """Remove an own character together with its extra names, fixes and cover. KeyError when unknown."""
        def work(conn):
            if conn.execute("DELETE FROM own WHERE id = ?", (character_id,)).rowcount == 0:
                raise KeyError(character_id)
            conn.execute("DELETE FROM names WHERE character_id = ?", (character_id,))
            conn.execute("DELETE FROM fixes WHERE character_id = ?", (character_id,))
            conn.execute("DELETE FROM covers WHERE character_id = ?", (character_id,))

        self._write(work)

    def set_names(self, character_id, names):
        """Replace the user's extra names of a character (listed or own): trimmed, "" dropped, duplicates
        (NFKC + casefold) dropped, order kept. ValueError for a bad id, a name over MAX_NAME_LENGTH or more
        than MAX_NAMES names; KeyError for an own id that does not exist."""
        if not _is_character_id(character_id):
            raise ValueError(f"not a character id: {character_id!r}")
        if isinstance(names, str):
            raise ValueError("names must be a list of texts")
        cleaned, seen = [], set()
        for name in names:
            if not isinstance(name, str):
                raise ValueError("a name must be text")
            name = name.strip()
            if not name or _name_key(name) in seen:
                continue
            seen.add(_name_key(name))
            cleaned.append(_clean_name(name))
        if len(cleaned) > MAX_NAMES:
            raise ValueError(f"at most {MAX_NAMES} names per character are allowed")

        def work(conn):
            self._require_character(conn, character_id)
            conn.execute("DELETE FROM names WHERE character_id = ?", (character_id,))
            conn.executemany("INSERT INTO names (character_id, position, name) VALUES (?, ?, ?)",
                             [(character_id, position, name) for position, name in enumerate(cleaned)])

        self._write(work)

    def set_fix(self, file_key, character_id, verdict, path, frame_ms=None):
        """Record that a file does (1) or does not (-1) show a character; 0 removes the fix. A video fix may
        carry the frame the user was looking at. ValueError for bad arguments, KeyError for an unknown own
        character."""
        if verdict == 0 and not isinstance(verdict, bool):
            if not _is_file_key(file_key) or not _is_character_id(character_id):
                raise ValueError("not a file key or character id")
            self._write(lambda conn: conn.execute(
                "DELETE FROM fixes WHERE file_key = ? AND character_id = ?", (file_key, character_id)))
            return
        _check_fix(file_key, character_id, verdict, frame_ms)
        if not isinstance(path, str) or len(path) > MAX_KEY_LENGTH:
            raise ValueError("the path must be text")

        def work(conn):
            self._require_character(conn, character_id)
            conn.execute("INSERT OR REPLACE INTO fixes (file_key, character_id, verdict, frame_ms, path, at) "
                         "VALUES (?, ?, ?, ?, ?, ?)", (file_key, character_id, verdict, frame_ms, path, time.time()))

        self._write(work)

    def set_cover(self, character_id, file_key, path, frame_ms=None):
        """Choose the picture (or the frame of a video) that shows a character in the Characters window; it
        replaces an earlier choice. ValueError for bad arguments, KeyError for an unknown own character."""
        if not _is_file_key(file_key):
            raise ValueError(f"not a file key: {file_key!r}")
        if not _is_character_id(character_id):
            raise ValueError(f"not a character id: {character_id!r}")
        _check_frame_ms(frame_ms)
        if not isinstance(path, str) or len(path) > MAX_KEY_LENGTH:
            raise ValueError("the path must be text")

        def work(conn):
            self._require_character(conn, character_id)
            conn.execute("INSERT OR REPLACE INTO covers (character_id, file_key, frame_ms, path, at) "
                         "VALUES (?, ?, ?, ?, ?)", (character_id, file_key, frame_ms, path, time.time()))

        self._write(work)

    def clear_cover(self, character_id):
        """Back to the automatic picture (a character without a cover is no error). ValueError for a bad id."""
        if not _is_character_id(character_id):
            raise ValueError(f"not a character id: {character_id!r}")
        self._write(lambda conn: conn.execute("DELETE FROM covers WHERE character_id = ?", (character_id,)))

    def set_fixes(self, rows, character_id, verdict):
        """set_fix for many files at once, in ONE transaction: all of them or none. rows = [(file_key, path,
        frame_ms)]; verdict 1 or -1 only. The same checks as set_fix; a bad row, or an own character that does not
        exist (KeyError), changes nothing."""
        rows = list(rows)
        if not _is_character_id(character_id):
            raise ValueError(f"not a character id: {character_id!r}")
        if isinstance(verdict, bool) or verdict not in (1, -1):
            raise ValueError("the verdict must be 1 or -1")
        for key, path, frame_ms in rows:
            _check_fix(key, character_id, verdict, frame_ms)
            if not isinstance(path, str) or len(path) > MAX_KEY_LENGTH:
                raise ValueError("the path must be text")

        def work(conn):
            self._require_character(conn, character_id)
            now = time.time()
            conn.executemany("INSERT OR REPLACE INTO fixes (file_key, character_id, verdict, frame_ms, path, at) "
                             "VALUES (?, ?, ?, ?, ?, ?)",
                             [(key, character_id, verdict, frame_ms, path, now) for key, path, frame_ms in rows])

        self._write(work)

    def hide(self, file_keys):
        """Hides pictures from Unrecognized (hidden stays hidden). ValueError for something that is no file key;
        nothing is written then."""
        file_keys = list(file_keys)
        for key in file_keys:
            if not _is_file_key(key):
                raise ValueError(f"not a file key: {key!r}")
        now = time.time()
        self._write(lambda conn: conn.executemany("INSERT OR IGNORE INTO hidden (file_key, at) VALUES (?, ?)",
                                                  [(key, now) for key in file_keys]))

    def unhide(self, file_keys):
        """Shows these pictures in Unrecognized again (one that is not hidden is no error). ValueError for something
        that is no file key; nothing is written then."""
        file_keys = list(file_keys)
        for key in file_keys:
            if not _is_file_key(key):
                raise ValueError(f"not a file key: {key!r}")
        self._write(lambda conn: conn.executemany("DELETE FROM hidden WHERE file_key = ?", [(key,) for key in file_keys]))

    def unhide_all(self):
        """Shows every hidden picture in Unrecognized again."""
        self._write(lambda conn: conn.execute("DELETE FROM hidden"))

    def settle(self, entries):
        """Says that these pictures show no one else to name, so the list of pictures that may show more characters
        leaves them out (settled stays settled). entries: (file key, path) pairs. ValueError for something that is no
        file key or no path; nothing is written then. Not exported or imported, like `hidden`."""
        entries = list(entries)
        for key, path in entries:
            if not _is_file_key(key):
                raise ValueError(f"not a file key: {key!r}")
            if not isinstance(path, str) or len(path) > MAX_KEY_LENGTH:
                raise ValueError("the path must be text")
        now = time.time()
        self._write(lambda conn: conn.executemany("INSERT OR IGNORE INTO settled (file_key, path, at) VALUES (?, ?, ?)",
                                                  [(key, path, now) for key, path in entries]))

    def unsettle(self, file_keys=None):
        """Puts settled pictures back into the list (one that is not settled is no error); no `file_keys`: every one.
        ValueError for something that is no file key; nothing is written then."""
        if file_keys is None:
            self._write(lambda conn: conn.execute("DELETE FROM settled"))
            return
        file_keys = list(file_keys)
        for key in file_keys:
            if not _is_file_key(key):
                raise ValueError(f"not a file key: {key!r}")
        self._write(lambda conn: conn.executemany("DELETE FROM settled WHERE file_key = ?", [(key,) for key in file_keys]))

    # ------------------------------------------------------------------ import

    @staticmethod
    def _parse_rows(rows) -> tuple:
        """(own, names, fixes, covers): the well-formed rows of each kind, cleaned. Anything else is dropped."""
        own, names, fixes, covers = [], [], [], []
        for row in rows:
            try:
                if not isinstance(row, Mapping):
                    continue
                kind = row.get("kind")
                if kind == "own":
                    character_id = row.get("id")
                    series = row.get("series", "")
                    created_at = row.get("created_at")
                    if (not _is_character_id(character_id) or not character_id.startswith("s:")
                            or not isinstance(series, str) or len(series.strip()) > MAX_NAME_LENGTH
                            or (created_at is not None and not _is_number(created_at))):
                        continue
                    own.append((character_id, _clean_name(row.get("name")), series.strip(), created_at))
                elif kind == "name":
                    if _is_character_id(row.get("character_id")):
                        names.append((row["character_id"], _clean_name(row.get("name"))))
                elif kind == "fix":
                    key, character_id = row.get("file_key"), row.get("character_id")
                    verdict, frame_ms, path, at = row.get("verdict"), row.get("frame_ms"), row.get("path"), row.get("at")
                    _check_fix(key, character_id, verdict, frame_ms)
                    if not isinstance(path, str) or len(path) > MAX_KEY_LENGTH or (at is not None and not _is_number(at)):
                        continue
                    fixes.append((key, character_id, verdict, frame_ms, path, at))
                elif kind == "cover":
                    key, character_id = row.get("file_key"), row.get("character_id")
                    frame_ms, path, at = row.get("frame_ms"), row.get("path"), row.get("at")
                    if not _is_file_key(key) or not _is_character_id(character_id):
                        continue
                    _check_frame_ms(frame_ms)
                    if not isinstance(path, str) or len(path) > MAX_KEY_LENGTH or (at is not None and not _is_number(at)):
                        continue
                    covers.append((character_id, key, frame_ms, path, at))
            except (ValueError, TypeError, OverflowError):
                continue
        return own, names, fixes, covers

    def import_rows(self, rows) -> int:
        """Merge rows made by export_rows (possibly on another machine); returns how many rows were added.
        Safe to run twice. What exists wins: a character with the same id keeps its local name, a fix or name
        that exists is kept. A character whose name is taken by another id is dropped, unless fixes of it are
        imported too: then it is added as "name (2)", "name (3)" and so on. Malformed rows are skipped."""
        return self._import(rows, replace=False)

    def replace_rows(self, rows) -> int:
        """Make the store hold exactly these rows (made by export_rows): everything that is there is deleted and
        the rows are added in one transaction, so a failure keeps what was there. Rows are checked as in
        import_rows; no rows empties the store. Returns how many rows were added."""
        return self._import(rows, replace=True)

    def _import(self, rows, replace) -> int:
        try:
            own_rows, name_rows, fix_rows, cover_rows = self._parse_rows(list(rows))
        except TypeError:
            return 0
        fixed_ids = {fix[1] for fix in fix_rows}
        now = time.time()

        def work(conn):
            added = 0
            if replace:
                for table in ("own", "names", "fixes", "covers"):
                    conn.execute(f"DELETE FROM {table}")
            local = {character_id: name for character_id, name in conn.execute("SELECT id, name FROM own")}
            taken = {_name_key(name) for name in local.values()}
            for character_id, name, series, created_at in own_rows:
                if character_id in local or len(local) >= MAX_OWN_CHARACTERS:
                    continue
                if _name_key(name) in taken:
                    if character_id not in fixed_ids:
                        continue
                    name = self._free_name(name, taken)
                conn.execute("INSERT INTO own (id, name, series, created_at) VALUES (?, ?, ?, ?)",
                             (character_id, name, series, created_at if created_at is not None else now))
                local[character_id] = name
                taken.add(_name_key(name))
                added += 1

            def known(character_id):
                return character_id.startswith("d:") or character_id in local

            current: dict = {}
            for character_id, name in conn.execute("SELECT character_id, name FROM names ORDER BY position"):
                current.setdefault(character_id, []).append(name)
            for character_id, name in name_rows:
                existing = current.setdefault(character_id, []) if known(character_id) else None
                if existing is None or len(existing) >= MAX_NAMES or _name_key(name) in {_name_key(n) for n in existing}:
                    continue
                conn.execute("INSERT INTO names (character_id, position, name) VALUES (?, ?, ?)",
                             (character_id, len(existing), name))
                existing.append(name)
                added += 1
            for key, character_id, verdict, frame_ms, path, at in fix_rows:
                if known(character_id):
                    added += conn.execute(
                        "INSERT OR IGNORE INTO fixes (file_key, character_id, verdict, frame_ms, path, at) "
                        "VALUES (?, ?, ?, ?, ?, ?)", (key, character_id, verdict, frame_ms, path, at if at is not None else now)
                    ).rowcount
            for character_id, key, frame_ms, path, at in cover_rows:
                if known(character_id):
                    added += conn.execute(
                        "INSERT OR IGNORE INTO covers (character_id, file_key, frame_ms, path, at) "
                        "VALUES (?, ?, ?, ?, ?)", (character_id, key, frame_ms, path, at if at is not None else now)
                    ).rowcount
            return added

        return self._write(work)

    @staticmethod
    def _free_name(name: str, taken: set) -> str:
        """name + " (2)", " (3)" ... that is not in taken (normalised names); the base is cut to fit."""
        number = 2
        while True:
            suffix = f" ({number})"
            candidate = name[:MAX_NAME_LENGTH - len(suffix)].rstrip() + suffix
            if _name_key(candidate) not in taken:
                return candidate
            number += 1


def _clean_series(series) -> str:
    if not isinstance(series, str):
        raise ValueError("the series must be text")
    series = series.strip()
    if len(series) > MAX_NAME_LENGTH:
        raise ValueError(f"the series is longer than {MAX_NAME_LENGTH} characters")
    return series
