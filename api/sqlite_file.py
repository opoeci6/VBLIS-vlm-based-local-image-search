"""The connection side of a small SQLite file that one object owns: one connection, one lock, opened on first
use, WAL, `user_version` migrations, a newer schema switches it off, a broken file is renamed aside, a busy
file is retried. The same care as media_registry.MediaRegistry, shared by the character stores (that class
keeps its own copy and is not built on this one).

A subclass sets LABEL, MIGRATIONS and WHAT_IS_OFF, and may override _after_open(). Every method that touches
self._conn runs with self._lock held."""
import os
import sqlite3
import threading
import time
from typing import Optional


class NewerSchema(Exception):
    pass


def is_broken_file(error: sqlite3.DatabaseError) -> bool:
    """True when the file itself is unreadable (not a database, or corrupt). Lock and I/O errors are
    not: a busy or unreachable file must never be renamed away."""
    name = getattr(error, "sqlite_errorname", None)
    if name:
        return name.startswith(("SQLITE_NOTADB", "SQLITE_CORRUPT"))
    return type(error) is sqlite3.DatabaseError


CHECKPOINT_WAIT_MS = 100  # how long emptying the log waits for a reader


class SqliteFile:
    LABEL = "SqliteFile"
    # MIGRATIONS[v] (a tuple of statements) upgrades a file from schema version v to v + 1; version 0 is new
    MIGRATIONS: tuple = ()
    WHAT_IS_OFF = "it is off"  # finishes "... written by a newer version of VBLIS (schema N); <this>"
    RETRY_SECONDS = 30.0
    BUSY_TIMEOUT = 10.0  # seconds a statement waits for another connection's lock

    def __init__(self, db_path):
        self.db_path = os.fspath(db_path)
        self._lock = threading.Lock()
        self._conn: Optional[sqlite3.Connection] = None
        self._disabled = False
        self._closed = False
        self._retry_at = 0.0
        self._last_warning = None
        self._version = 0  # bumped after every committed write and whenever the file is opened
        self._state: Optional[str] = None  # "newer_version" or "unavailable" while the file can't be used
        self._moved_aside = False  # a broken file was renamed aside in this process: stays set
        self._log_due = False  # empty_log() could not finish: tried again after the next write and at close

    @property
    def available(self) -> bool:
        with self._lock:
            return self._connection() is not None

    @property
    def problem(self) -> Optional[str]:
        """"newer_version" (the file is from a newer app), "unavailable" (can't be opened now, retried later),
        "broken_file_moved" (an unreadable file was renamed aside this run; stays set even though the new file
        works) or None. Opens the file when that has not been tried yet."""
        with self._lock:
            self._connection()
            if self._state is not None:
                return self._state
            return "broken_file_moved" if self._moved_aside else None

    # ------------------------------------------------------------------ connection (callers hold _lock)

    def _connection(self) -> Optional[sqlite3.Connection]:
        if self._conn is not None or self._disabled or self._closed or time.monotonic() < self._retry_at:
            return self._conn
        try:
            self._conn = self._open()
        except NewerSchema as e:
            self._disabled = True
            self._state = "newer_version"
            self._warn(f"{self.db_path} was written by a newer version of VBLIS (schema {e}); {self.WHAT_IS_OFF}")
        except sqlite3.DatabaseError as e:
            if not is_broken_file(e):
                self._defer(f"cannot open {self.db_path}: {e}")
            elif not self._move_broken_file():
                self._defer(f"cannot move the unreadable {self.db_path} aside")
            else:
                try:
                    self._conn = self._open()
                except NewerSchema as retry_error:
                    self._defer(f"cannot recreate {self.db_path}: schema {retry_error}")
                except (sqlite3.DatabaseError, OSError) as retry_error:
                    self._defer(f"cannot recreate {self.db_path}: {retry_error}")
        except OSError as e:
            self._defer(f"cannot open {self.db_path}: {e}")
        if self._conn is not None:
            self._last_warning = None
            self._state = None
            self._version += 1  # rows written by an earlier run are visible now: rebuild the snapshot
        return self._conn

    def _defer(self, message: str):
        self._retry_at = time.monotonic() + self.RETRY_SECONDS
        self._state = "unavailable"
        self._warn(f"{message}; trying again in {self.RETRY_SECONDS:.0f} s")

    def _warn(self, message: str):
        # A file that stays busy fails every retry; say so once rather than every time
        if message != self._last_warning:
            self._last_warning = message
            print(f"[Warning] {self.LABEL}: {message}")

    def _open(self) -> sqlite3.Connection:
        os.makedirs(os.path.dirname(os.path.abspath(self.db_path)), exist_ok=True)
        conn = sqlite3.connect(self.db_path, timeout=self.BUSY_TIMEOUT, isolation_level=None, check_same_thread=False)
        try:
            # Version first: switching a newer app's file to WAL would already rewrite its header
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            if version > len(self.MIGRATIONS):
                raise NewerSchema(version)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            for from_version in range(version, len(self.MIGRATIONS)):
                self._transaction(conn, lambda: self._migrate(conn, from_version))
            self._after_open(conn)
            return conn
        except BaseException:
            conn.close()
            raise

    def _after_open(self, conn: sqlite3.Connection):
        """Called once on every new connection after the migrations; may use self._transaction."""

    def _migrate(self, conn: sqlite3.Connection, from_version: int):
        for statement in self.MIGRATIONS[from_version]:
            conn.execute(statement)
        conn.execute(f"PRAGMA user_version = {from_version + 1}")

    def _transaction(self, conn: sqlite3.Connection, work):
        """Run work() in one write transaction. A failure anywhere, COMMIT included, rolls back; a connection
        that still can't leave the transaction is dropped, so the next call opens a fresh one."""
        conn.execute("BEGIN IMMEDIATE")
        try:
            result = work()
            conn.execute("COMMIT")
            return result
        except BaseException:
            # Some errors (a full disk) end the transaction themselves
            if conn.in_transaction:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
            if conn.in_transaction and conn is self._conn:
                self._conn = None
                conn.close()
            raise

    def _move_broken_file(self) -> bool:
        stamp = time.strftime("%Y%m%d-%H%M%S")
        try:
            for suffix in ("", "-wal", "-shm"):
                source = self.db_path + suffix
                if os.path.exists(source):
                    os.replace(source, f"{self.db_path}.broken-{stamp}{suffix}")
        except OSError as e:
            print(f"[Warning] {self.LABEL}: cannot rename the unreadable {self.db_path}: {e}")
            return False
        self._moved_aside = True
        print(f"[Warning] {self.LABEL}: {self.db_path} was unreadable; kept it as .broken-{stamp} and started a new one")
        return True

    def _set_aside_if_broken(self, error: sqlite3.Error) -> bool:
        """For a statement that failed with `error`; callers hold self._lock. When the file itself is damaged (a
        page past the first one: opening it worked), close the connection and rename the file aside, as
        _connection() does for a file that can't be opened. The next call starts a new file, and self._version
        is bumped so a snapshot is built again. True when the file was moved. A busy or I/O error never moves
        anything. When the rename fails (Windows, another handle), the file is deferred like one that can't be
        opened, and False comes back."""
        if not is_broken_file(error):
            return False
        conn, self._conn = self._conn, None
        if conn is not None:
            try:
                conn.close()  # on Windows the rename only works after this
            except sqlite3.Error:
                pass
        if not self._move_broken_file():
            self._defer(f"cannot move the unreadable {self.db_path} aside")
            return False
        self._version += 1
        return True

    def _empty_log(self, conn: sqlite3.Connection):
        """Writes the write-ahead log back into the file and empties it, so that rows that were deleted or replaced
        are not left readable in the -wal file (a subclass that keeps private rows calls this after its writes, with
        secure_delete on; callers hold self._lock). A reader can stand in the way: nothing fails, and it stays due."""
        try:
            conn.execute(f"PRAGMA busy_timeout={CHECKPOINT_WAIT_MS}")
            try:
                busy = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]
            finally:
                conn.execute(f"PRAGMA busy_timeout={int(self.BUSY_TIMEOUT * 1000)}")
            self._log_due = bool(busy)
        except sqlite3.Error:
            self._log_due = True

    def close(self):
        """Close the file for good; later calls behave like a disabled file. Safe to call twice."""
        with self._lock:
            self._closed = True
            if self._conn is not None:
                if self._log_due:
                    self._empty_log(self._conn)
                try:
                    self._conn.close()
                finally:
                    self._conn = None
