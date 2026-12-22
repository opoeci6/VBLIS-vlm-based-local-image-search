"""What the user made for "People in photos": the people they named and, for single faces, "this is them", "this
is not them", "hide this one" and the face chosen to show a person, in one SQLite file
(data/faces/people.sqlite3). A decision keeps the file key, the box and the 128 numbers of its face, so it
survives a new scan.

It is the user's own work, so a write that can't reach the file raises StoreUnavailable instead of being lost
silently, and a broken file is renamed aside (never deleted). Reads go through an immutable in-memory snapshot
that is rebuilt only after a write; they never raise. The last changes can be undone: what each one replaced is
kept in memory.

Names, paths and file keys are private: none of them is put into a log line or an exception here."""
import re
import sqlite3
import threading
import time
import unicodedata
import uuid
from collections import OrderedDict
from types import MappingProxyType
from typing import Mapping, NamedTuple, Optional

import numpy as np

import face_rules
from character_store import StoreUnavailable  # one meaning, one class, for both stores of the user's work
from face_store import VECTOR_BYTES, vector_blob, whole_numbers
from sqlite_file import SqliteFile

__all__ = [
    "Change", "Changed", "Decision", "DuplicateName", "FaceRef", "Hidden", "PeopleSnapshot", "PeopleStore", "Person",
    "StoreUnavailable", "MAX_FACES_PER_CALL", "MAX_NAME_LENGTH", "MAX_PEOPLE", "UNDO_LIMIT",
]

MAX_NAME_LENGTH = 80
MAX_PEOPLE = 2000
MAX_FACES_PER_CALL = 2000
UNDO_LIMIT = 50

_FACE_ID_RE = re.compile(face_rules.FACE_ID_PATTERN, re.ASCII)
_PERSON_ID_RE = re.compile(face_rules.PERSON_ID_PATTERN, re.ASCII)

_MIGRATIONS = (
    (
        """CREATE TABLE people (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            name_key TEXT NOT NULL UNIQUE,
            created_at REAL NOT NULL
        ) WITHOUT ROWID""",
        """CREATE TABLE decisions (
            face_id TEXT NOT NULL,
            person_id TEXT NOT NULL,
            verdict INTEGER NOT NULL CHECK (verdict IN (1, -1)),
            batch TEXT NOT NULL,
            file_key TEXT NOT NULL,
            x INTEGER NOT NULL,
            y INTEGER NOT NULL,
            w INTEGER NOT NULL,
            h INTEGER NOT NULL,
            vector BLOB NOT NULL,
            path TEXT NOT NULL,
            at REAL NOT NULL,
            PRIMARY KEY (face_id, person_id)
        )""",
        # A face is confirmed for at most one person
        "CREATE UNIQUE INDEX one_confirmed ON decisions (face_id) WHERE verdict = 1",
        "CREATE INDEX decisions_by_person ON decisions (person_id)",
        """CREATE TABLE hidden (
            face_id TEXT PRIMARY KEY,
            file_key TEXT NOT NULL,
            x INTEGER NOT NULL,
            y INTEGER NOT NULL,
            w INTEGER NOT NULL,
            h INTEGER NOT NULL,
            vector BLOB NOT NULL,
            path TEXT NOT NULL,
            batch TEXT NOT NULL,
            at REAL NOT NULL
        )""",
        "CREATE TABLE covers (person_id TEXT PRIMARY KEY, face_id TEXT NOT NULL) WITHOUT ROWID",
    ),
)

# table -> (columns, how many of the first ones are its key)
_TABLES = {
    "people": (("id", "name", "name_key", "created_at"), 1),
    "decisions": (("face_id", "person_id", "verdict", "batch", "file_key", "x", "y", "w", "h", "vector", "path", "at"),
                  2),
    "hidden": (("face_id", "file_key", "x", "y", "w", "h", "vector", "path", "batch", "at"), 1),
    "covers": (("person_id", "face_id"), 1),
}


class DuplicateName(Exception):
    """Another person has this name; `.person` is that person."""

    def __init__(self, person):
        super().__init__("another person has this name")
        self.person = person


class Changed(Exception):
    """A later change touched what this undo would put back."""

    def __init__(self):
        super().__init__("it has changed since")


class FaceRef(NamedTuple):
    """What a decision keeps of a face."""
    face_id: str
    file_key: str
    box: tuple
    vector: np.ndarray
    path: str


class Person(NamedTuple):
    id: str
    name: str
    created_at: float


class Decision(NamedTuple):
    person_id: str
    batch: str
    file_key: str
    box: tuple
    vector: np.ndarray  # float32 [128], read-only
    path: str
    at: float


class Hidden(NamedTuple):
    file_key: str
    box: tuple
    vector: np.ndarray  # float32 [128], read-only
    batch: str
    path: str
    at: float


class PeopleSnapshot(NamedTuple):
    version: int
    people: Mapping[str, Person]
    confirmed: Mapping[str, Decision]  # face id -> who the user said it is
    refused: Mapping[str, tuple]  # face id -> (Decision,): who the user said it is not
    hidden: Mapping[str, Hidden]  # face id
    covers: Mapping[str, str]  # person id -> face id


class Change(NamedTuple):
    """What a write did. `token` undoes it."""
    token: str
    person: Optional[Person] = None  # who it was about, as they are after it (delete: as they were)
    batch: Optional[str] = None  # the batch id of the faces it confirmed, refused or hid


_EMPTY = MappingProxyType({})


def _empty_snapshot(version: int) -> PeopleSnapshot:
    return PeopleSnapshot(version, _EMPTY, _EMPTY, _EMPTY, _EMPTY, _EMPTY)


# ---------------------------------------------------------------------- values

def _name_key(name: str) -> str:
    return unicodedata.normalize("NFKC", name.casefold())


def _clean_name(name) -> str:
    """NFKC and trimmed; ValueError when it is not text, empty or too long."""
    if not isinstance(name, str):
        raise ValueError("the name must be text")
    name = unicodedata.normalize("NFKC", name).strip()
    if not name:
        raise ValueError("the name is empty")
    if len(name) > MAX_NAME_LENGTH:
        raise ValueError(f"the name is longer than {MAX_NAME_LENGTH} characters")
    try:
        name.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError("the name is not valid text") from None
    return name


def _check_person_id(person_id):
    if not isinstance(person_id, str) or _PERSON_ID_RE.fullmatch(person_id) is None:
        raise ValueError("not a person id")


def _check_face_id(face_id):
    if not isinstance(face_id, str) or _FACE_ID_RE.fullmatch(face_id) is None:
        raise ValueError("not a face id")


def _listed(items) -> list:
    items = list(items)
    if len(items) > MAX_FACES_PER_CALL:
        raise ValueError(f"at most {MAX_FACES_PER_CALL} faces at once")
    return items


def _face_values(faces) -> list:
    """[(face_id, file_key, x, y, w, h, vector blob, path)] of FaceRefs, one per face id."""
    values = {}
    for face in _listed(faces):
        _check_face_id(face.face_id)
        if not isinstance(face.file_key, str) or not face.file_key:
            raise ValueError("a file key must be a non-empty text")
        if not isinstance(face.path, str):
            raise ValueError("a path must be text")
        values[face.face_id] = (face.face_id, face.file_key, *whole_numbers(face.box, 4, "a box"),
                                vector_blob(face.vector), face.path)
    return list(values.values())


# ---------------------------------------------------------------------- rows

def _read_row(conn, table: str, key: tuple) -> Optional[tuple]:
    columns, key_size = _TABLES[table]
    where = " AND ".join(f"{column} = ?" for column in columns[:key_size])
    return conn.execute(f"SELECT {', '.join(columns)} FROM {table} WHERE {where}", key).fetchone()


def _delete_row(conn, table: str, key: tuple):
    columns, key_size = _TABLES[table]
    conn.execute(f"DELETE FROM {table} WHERE " + " AND ".join(f"{column} = ?" for column in columns[:key_size]), key)


def _insert_row(conn, table: str, row: tuple):
    columns, _ = _TABLES[table]
    conn.execute(f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})", row)


class _Edit:
    """The rows one change writes, inside its transaction. It remembers what each touched key held before."""

    def __init__(self, conn):
        self.conn = conn
        self._before: dict = {}

    def set(self, table: str, key: tuple, row: Optional[tuple]):
        """Make `key` hold `row`; None deletes it. Never INSERT OR REPLACE: that would also delete, unseen, a row
        that clashes on another unique column."""
        if (table, key) not in self._before:
            self._before[table, key] = _read_row(self.conn, table, key)
        _delete_row(self.conn, table, key)
        if row is not None:
            _insert_row(self.conn, table, row)

    def images(self) -> tuple:
        """((table, key, row before, row after)) of the keys that really changed."""
        result = []
        for (table, key), before in self._before.items():
            after = _read_row(self.conn, table, key)
            if after != before:
                result.append((table, key, before, after))
        return tuple(result)


def _person(conn, person_id: str) -> Person:
    row = conn.execute("SELECT id, name, created_at FROM people WHERE id = ?", (person_id,)).fetchone()
    if row is None:
        raise KeyError(person_id)
    return Person(*row)


def _named(conn, key: str) -> Optional[Person]:
    row = conn.execute("SELECT id, name, created_at FROM people WHERE name_key = ?", (key,)).fetchone()
    return None if row is None else Person(*row)


def _drop_covers(edit: _Edit, face_id: str, keep: Optional[str] = None):
    """The face stops being the cover of anybody but `keep`."""
    rows = edit.conn.execute("SELECT person_id FROM covers WHERE face_id = ?", (face_id,)).fetchall()
    for (person_id,) in rows:
        if person_id != keep:
            edit.set("covers", (person_id,), None)


def _drop_cover_of(edit: _Edit, person_id: str, face_id: str):
    row = _read_row(edit.conn, "covers", (person_id,))
    if row is not None and row[1] == face_id:
        edit.set("covers", (person_id,), None)


def _other_confirmations(conn, face_id: str, person_id: str = "") -> list:
    """The people other than `person_id` the face is confirmed for (no person_id: whoever it is confirmed for)."""
    return [row[0] for row in conn.execute(
        "SELECT person_id FROM decisions WHERE face_id = ? AND verdict = 1 AND person_id != ?", (face_id, person_id))]


def _confirm(edit: _Edit, person_id: str, values: list, batch: str):
    now = time.time()
    for face_id, file_key, x, y, w, h, vector, path in values:
        for other in _other_confirmations(edit.conn, face_id, person_id):
            edit.set("decisions", (face_id, other), None)
        _drop_covers(edit, face_id, keep=person_id)
        edit.set("hidden", (face_id,), None)
        # Replaces a refusal of this person, which has the same key
        edit.set("decisions", (face_id, person_id),
                 (face_id, person_id, 1, batch, file_key, x, y, w, h, vector, path, now))


def _check_restored(conn, images: tuple):
    """What the database's own constraints don't see: undoing an old change must not leave a face hidden and
    confirmed at once, a cover on a face that is hidden, refused or somebody else's, or a decision or cover of a
    person who is gone. Raises Changed."""
    def exists(sql, *args):
        return conn.execute(f"SELECT EXISTS ({sql})", args).fetchone()[0]

    def person_exists(person_id):
        return exists("SELECT 1 FROM people WHERE id = ?", person_id)

    def is_hidden(face_id):
        return exists("SELECT 1 FROM hidden WHERE face_id = ?", face_id)

    for table, key, before, _ in images:
        if table == "people":
            if before is None:  # the undo removed this person
                if (exists("SELECT 1 FROM decisions WHERE person_id = ?", key[0])
                        or exists("SELECT 1 FROM covers WHERE person_id = ?", key[0])):
                    raise Changed()
            elif conn.execute("SELECT COUNT(*) FROM people").fetchone()[0] > MAX_PEOPLE:
                raise Changed()
        elif before is None:
            continue
        elif table == "decisions":
            face_id, person_id, verdict = before[:3]
            if not person_exists(person_id):
                raise Changed()
            if verdict == 1:
                if (is_hidden(face_id)
                        or exists("SELECT 1 FROM covers WHERE face_id = ? AND person_id != ?", face_id, person_id)):
                    raise Changed()
            elif exists("SELECT 1 FROM covers WHERE face_id = ? AND person_id = ?", face_id, person_id):
                raise Changed()
        elif table == "hidden":
            if _other_confirmations(conn, key[0]) or exists("SELECT 1 FROM covers WHERE face_id = ?", key[0]):
                raise Changed()
        else:
            person_id, face_id = before
            if (not person_exists(person_id) or is_hidden(face_id) or _other_confirmations(conn, face_id, person_id)
                    or exists("SELECT 1 FROM decisions WHERE face_id = ? AND person_id = ? AND verdict = -1",
                              face_id, person_id)):
                raise Changed()


class PeopleStore(SqliteFile):
    """One connection guarded by one lock, opened on first use. See SqliteFile for the file handling.
    `problem` says why the file can't be used or was replaced: "broken_file_moved", "newer_version",
    "unavailable" or None.

    Every write except clear and undo is one transaction and returns a Change; a write that can't be saved raises
    StoreUnavailable. A bad id or value raises ValueError, an unknown person KeyError; nothing is written then."""

    LABEL = "PeopleStore"
    MIGRATIONS = _MIGRATIONS
    WHAT_IS_OFF = "the people you named are off"

    def __init__(self, db_path):
        super().__init__(db_path)
        self._snapshot_lock = threading.Lock()
        self._snapshot: Optional[PeopleSnapshot] = None
        self._history: OrderedDict = OrderedDict()  # token -> the images of its change; guarded by _lock

    def _after_open(self, conn: sqlite3.Connection):
        # What is deleted here is private: SQLite writes zeros over it instead of leaving it in the file's free pages
        conn.execute("PRAGMA secure_delete=ON")
        self._empty_log(conn)  # a run that did not end cleanly may have left deleted rows in the log

    # ------------------------------------------------------------------ reads

    def snapshot(self) -> PeopleSnapshot:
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
                    return snapshot or _empty_snapshot(version)
                try:
                    person_rows = conn.execute(
                        "SELECT id, name, created_at FROM people ORDER BY created_at, id").fetchall()
                    decision_rows = conn.execute(
                        "SELECT face_id, person_id, verdict, batch, file_key, x, y, w, h, vector, path, at "
                        "FROM decisions ORDER BY face_id, person_id").fetchall()
                    hidden_rows = conn.execute(
                        "SELECT face_id, file_key, x, y, w, h, vector, batch, path, at "
                        "FROM hidden ORDER BY face_id").fetchall()
                    cover_rows = conn.execute("SELECT person_id, face_id FROM covers ORDER BY person_id").fetchall()
                except sqlite3.Error as e:
                    if self._set_aside_if_broken(e):
                        # What was read before is gone with the file: no old snapshot comes back
                        self._snapshot = None
                        return _empty_snapshot(self._version)
                    self._warn(f"cannot read {self.db_path}: {e}")
                    return snapshot or _empty_snapshot(version)
            confirmed: dict = {}
            refused: dict = {}
            for face_id, person_id, verdict, batch, file_key, x, y, w, h, vector, path, at in decision_rows:
                if len(vector) != VECTOR_BYTES:
                    continue
                decision = Decision(person_id, batch, file_key, (x, y, w, h), np.frombuffer(vector, dtype="<f4"),
                                    path, at)
                if verdict == 1:
                    confirmed[face_id] = decision
                else:
                    refused.setdefault(face_id, []).append(decision)
            snapshot = PeopleSnapshot(
                version,
                MappingProxyType({row[0]: Person(*row) for row in person_rows}),
                MappingProxyType(confirmed),
                MappingProxyType({face_id: tuple(value) for face_id, value in refused.items()}),
                MappingProxyType({face_id: Hidden(file_key, (x, y, w, h), np.frombuffer(vector, dtype="<f4"), batch,
                                                  path, at)
                                  for face_id, file_key, x, y, w, h, vector, batch, path, at in hidden_rows
                                  if len(vector) == VECTOR_BYTES}),
                MappingProxyType(dict(cover_rows)),
            )
            self._snapshot = snapshot
            return snapshot

    # ------------------------------------------------------------------ writes

    def _run(self, work):
        """Run work(conn) in one transaction and bump the version; callers hold self._lock. Exceptions of work
        (ValueError, KeyError, DuplicateName, Changed) roll back and pass on; a file that can't be used raises
        StoreUnavailable."""
        conn = self._connection()
        if conn is None:
            reason = "closed" if self._closed else (self._state or "unavailable")
            raise StoreUnavailable(f"the people file cannot be written ({reason})")
        try:
            result = self._transaction(conn, lambda: work(conn))
        except sqlite3.Error as e:
            if not self._set_aside_if_broken(e):
                self._warn(f"cannot write {self.db_path}: {e}")
            raise StoreUnavailable("the people file cannot be written") from e
        self._version += 1
        self._empty_log(conn)  # a name or a face that was deleted or replaced must not stay readable in the log
        return result

    def _change(self, work, batch: Optional[str] = None) -> Change:
        """Run work(edit), which returns the person the change is about or None, and keep what it replaced."""
        def run(conn):
            edit = _Edit(conn)
            person = work(edit)
            return person, edit.images()

        with self._lock:
            person, images = self._run(run)
            token = uuid.uuid4().hex
            self._history[token] = images
            while len(self._history) > UNDO_LIMIT:
                self._history.popitem(last=False)
        return Change(token, person, batch)

    def create(self, name, faces=()) -> Change:
        """Add a person (Change.person), confirming `faces` (FaceRef) for them in the same change, so one undo
        takes back both. DuplicateName when somebody has the name; ValueError for a bad name or when there are
        MAX_PEOPLE already."""
        name = _clean_name(name)
        values = _face_values(faces)
        person = Person("p:" + uuid.uuid4().hex, name, time.time())
        batch = uuid.uuid4().hex if values else None

        def work(edit):
            other = _named(edit.conn, _name_key(name))
            if other is not None:
                raise DuplicateName(other)
            if edit.conn.execute("SELECT COUNT(*) FROM people").fetchone()[0] >= MAX_PEOPLE:
                raise ValueError(f"at most {MAX_PEOPLE} people are allowed")
            edit.set("people", (person.id,), (person.id, person.name, _name_key(name), person.created_at))
            _confirm(edit, person.id, values, batch)
            return person

        return self._change(work, batch)

    def rename(self, person_id, name) -> Change:
        _check_person_id(person_id)
        name = _clean_name(name)

        def work(edit):
            person = _person(edit.conn, person_id)
            other = _named(edit.conn, _name_key(name))
            if other is not None and other.id != person_id:
                raise DuplicateName(other)
            edit.set("people", (person_id,), (person_id, name, _name_key(name), person.created_at))
            return person._replace(name=name)

        return self._change(work)

    def delete(self, person_id) -> Change:
        """Remove a person with their decisions and cover."""
        _check_person_id(person_id)

        def work(edit):
            person = _person(edit.conn, person_id)
            rows = edit.conn.execute("SELECT face_id FROM decisions WHERE person_id = ?", (person_id,)).fetchall()
            for (face_id,) in rows:
                edit.set("decisions", (face_id, person_id), None)
            edit.set("covers", (person_id,), None)
            edit.set("people", (person_id,), None)
            return person

        return self._change(work)

    def merge(self, source_id, into_id) -> Change:
        """Make two people one: the source's confirmed faces become `into`'s, its refusals go along unless `into`
        has confirmed the face, and the source is deleted. The faces keep their batches. `into` takes over the
        source's cover when it has none. Change.person is `into`."""
        _check_person_id(source_id)
        _check_person_id(into_id)
        if source_id == into_id:
            raise ValueError("a person cannot be merged with themselves")

        def work(edit):
            _person(edit.conn, source_id)
            into = _person(edit.conn, into_id)
            rows = edit.conn.execute(
                "SELECT face_id, person_id, verdict, batch, file_key, x, y, w, h, vector, path, at FROM decisions "
                "WHERE person_id = ?", (source_id,)).fetchall()
            for row in rows:
                face_id, verdict = row[0], row[2]
                edit.set("decisions", (face_id, source_id), None)
                moved = (face_id, into_id, *row[2:])
                if verdict == 1:
                    edit.set("decisions", (face_id, into_id), moved)  # over a refusal of `into`, if there is one
                elif _read_row(edit.conn, "decisions", (face_id, into_id)) is None:
                    edit.set("decisions", (face_id, into_id), moved)
                    _drop_cover_of(edit, into_id, face_id)
            cover = _read_row(edit.conn, "covers", (source_id,))
            if cover is not None:
                edit.set("covers", (source_id,), None)
                face_id = cover[1]
                decision = _read_row(edit.conn, "decisions", (face_id, into_id))
                if _read_row(edit.conn, "covers", (into_id,)) is None and (decision is None or decision[2] == 1):
                    edit.set("covers", (into_id,), (into_id, face_id))
            edit.set("people", (source_id,), None)
            return into

        return self._change(work)

    def assign(self, person_id, faces) -> Change:
        """"These faces are this person": takes back a refusal for them, hiding, and another person's
        confirmation."""
        _check_person_id(person_id)
        values = _face_values(faces)
        batch = uuid.uuid4().hex

        def work(edit):
            person = _person(edit.conn, person_id)
            _confirm(edit, person_id, values, batch)
            return person

        return self._change(work, batch)

    def refuse(self, person_id, faces) -> Change:
        """"These faces are not this person": takes back their confirmation for this person."""
        _check_person_id(person_id)
        values = _face_values(faces)
        batch = uuid.uuid4().hex

        def work(edit):
            person = _person(edit.conn, person_id)
            now = time.time()
            for face_id, file_key, x, y, w, h, vector, path in values:
                edit.set("decisions", (face_id, person_id),
                         (face_id, person_id, -1, batch, file_key, x, y, w, h, vector, path, now))
                _drop_cover_of(edit, person_id, face_id)
            return person

        return self._change(work, batch)

    def hide(self, faces) -> Change:
        """"Nobody I want to name": a hidden face belongs to nobody, so a confirmation is taken back. Refusals
        stay."""
        values = _face_values(faces)
        batch = uuid.uuid4().hex

        def work(edit):
            now = time.time()
            for face_id, file_key, x, y, w, h, vector, path in values:
                for person_id in _other_confirmations(edit.conn, face_id):
                    edit.set("decisions", (face_id, person_id), None)
                _drop_covers(edit, face_id)
                edit.set("hidden", (face_id,), (face_id, file_key, x, y, w, h, vector, path, batch, now))

        return self._change(work, batch)

    def unhide(self, face_ids) -> Change:
        """Show these faces again (one that is not hidden is no error). It does not bring back a confirmation
        that hiding took; undo does."""
        if isinstance(face_ids, str):
            raise ValueError("face_ids must be a list")
        face_ids = _listed(face_ids)
        for face_id in face_ids:
            _check_face_id(face_id)

        def work(edit):
            for face_id in face_ids:
                edit.set("hidden", (face_id,), None)

        return self._change(work)

    def set_cover(self, person_id, face_id) -> Change:
        """Choose the face that shows a person; None goes back to the automatic one. Only the id's form is
        checked here: whether the face is the person's is the caller's to check."""
        _check_person_id(person_id)
        if face_id is not None:
            _check_face_id(face_id)

        def work(edit):
            person = _person(edit.conn, person_id)
            edit.set("covers", (person_id,), None if face_id is None else (person_id, face_id))
            return person

        return self._change(work)

    def undo(self, token):
        """Put back exactly what one of the last UNDO_LIMIT changes replaced. KeyError for an unknown or used
        token. Changed when a later change touched the same rows: nothing is changed then and the token stays
        (undoing the later change first makes it work again)."""
        with self._lock:
            images = self._history.get(token) if isinstance(token, str) else None
            if images is None:
                raise KeyError(token)

            def work(conn):
                for table, key, _, after in images:
                    if _read_row(conn, table, key) != after:
                        raise Changed()
                # All out before any goes back, so rows that swapped a unique value don't clash halfway
                for table, key, _, _ in images:
                    _delete_row(conn, table, key)
                for table, _, before, _ in images:
                    if before is not None:
                        try:
                            _insert_row(conn, table, before)
                        except sqlite3.IntegrityError:  # the name or the face went to somebody else meanwhile
                            raise Changed() from None
                _check_restored(conn, images)

            self._run(work)
            self._history.pop(token, None)

    def clear(self):
        """Forget everyone and every decision; there is no undo."""
        def work(conn):
            for table in _TABLES:
                conn.execute(f"DELETE FROM {table}")

        with self._lock:
            self._run(work)
            self._history.clear()

    # ------------------------------------------------------------------ connection

    def _move_broken_file(self) -> bool:
        moved = super()._move_broken_file()
        if moved:  # the changes were made in the file that is now aside
            self._history.clear()
        return moved

    def close(self):
        super().close()
        with self._lock:
            self._history.clear()
        with self._snapshot_lock:
            self._snapshot = None
