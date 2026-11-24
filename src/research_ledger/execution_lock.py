"""Process-lifetime ownership for private request creation or closure.

Assistant execution and closure remain nonblocking. Generic creation waits at
most five seconds for the same identity to commit, then returns a busy error.

SQLite requires a local file database on one host. PostgreSQL requires a direct
or session-pooled connection: transaction pooling cannot preserve session locks.
Lock files must never be unlinked while services are running.
"""

import hashlib
import os
from contextlib import contextmanager
from pathlib import Path
from time import monotonic, sleep

from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool


def _openable_path(path):
    # Keep the same on-disk lock so normal and extended paths coordinate.
    if os.name != "nt":
        return path
    absolute = str(path)
    if absolute.startswith("\\\\?\\"):
        return path
    if absolute.startswith("\\\\"):
        return Path("\\\\?\\UNC\\" + absolute[2:])
    return Path("\\\\?\\" + absolute)


@contextmanager
def request_execution_lock(
    engine, project_id, actor_id, request_id, *, namespace="assistant-v1", wait_seconds=0
):
    if not 0 <= wait_seconds <= 5:
        raise ValueError("request_lock_wait_out_of_range")
    deadline = monotonic() + wait_seconds
    identity = f"{namespace}:{project_id}:{actor_id}:{request_id}"
    hashed = hashlib.sha256(identity.encode()).hexdigest()
    if engine.dialect.name == "postgresql":
        # Never return a connection holding a session lock to a shared pool.
        # Separate NullPool avoids exhausting the app pool while remote IO runs.
        lock_engine = create_engine(engine.url, poolclass=NullPool, isolation_level="AUTOCOMMIT")
        key = int.from_bytes(bytes.fromhex(hashed[:16]), "big", signed=True)
        try:
            with lock_engine.connect() as conn:
                while True:
                    acquired = bool(conn.scalar(text("SELECT pg_try_advisory_lock(:key)"), {"key": key}))
                    if acquired or monotonic() >= deadline:
                        break
                    sleep(min(0.02, max(0, deadline - monotonic())))
                try:
                    yield acquired
                finally:
                    if acquired:
                        conn.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": key})
        finally:
            lock_engine.dispose()
        return
    database = engine.url.database
    if engine.dialect.name != "sqlite" or not database or database == ":memory:" or engine.url.query:
        raise ValueError("assistant_requires_postgresql_or_local_file_sqlite")
    folder = _openable_path(Path(str(Path(database).resolve()) + ".assistant-locks"))
    folder.mkdir(exist_ok=True)
    with (folder / hashed).open("a+b") as stream:
        stream.seek(0, 2)
        if stream.tell() == 0:
            stream.write(b"0")
            stream.flush()
        stream.seek(0)
        acquired = False
        try:
            while True:
                try:
                    if os.name == "nt":
                        import msvcrt

                        msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                    else:
                        import fcntl

                        fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    acquired = True
                except OSError:
                    pass
                if acquired or monotonic() >= deadline:
                    break
                sleep(min(0.02, max(0, deadline - monotonic())))
            yield acquired
        finally:
            if acquired:
                stream.seek(0)
                if os.name == "nt":
                    msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
