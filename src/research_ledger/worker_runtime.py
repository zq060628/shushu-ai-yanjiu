"""One CLI worker per database/schema, without reconnecting a lost PG owner."""

import hashlib
from contextlib import contextmanager
from dataclasses import dataclass

from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import NullPool

from .db import sessions
from .local_worker import local_worker_lock


class WorkerOwnershipLost(RuntimeError):
    pass


@dataclass
class WorkerRuntime:
    factory: object
    connection: object = None
    backend_pid: int | None = None

    def assert_owned(self):
        if self.connection is None:
            return
        if self.connection.closed or self.connection.invalidated:
            raise WorkerOwnershipLost("worker_database_ownership_lost") from None
        try:
            pid = self.connection.scalar(text("SELECT pg_backend_pid()"))
            self.connection.commit()
        except Exception:
            raise WorkerOwnershipLost("worker_database_ownership_lost") from None
        if pid != self.backend_pid:
            raise WorkerOwnershipLost("worker_database_ownership_lost") from None


@contextmanager
def worker_runtime(engine):
    if engine.dialect.name == "sqlite":
        with local_worker_lock(engine):
            yield WorkerRuntime(sessions(engine))
        return
    if engine.dialect.name != "postgresql":
        raise ValueError("unsupported_worker_database")
    # The SAME physical connection owns the lock and all worker SQL. Never let
    # a disconnected owner silently reconnect after a replacement took over.
    owned_engine = create_engine(engine.url, poolclass=NullPool)
    try:
        with owned_engine.connect() as connection:
            scope = connection.execute(text("SELECT current_database(), current_schema()")).one()
            key = int.from_bytes(
                hashlib.sha256(f"ledger-worker-v1:{scope[0]}:{scope[1]}".encode()).digest()[:8],
                "big",
                signed=True,
            )
            if not connection.scalar(text("SELECT pg_try_advisory_lock(:key)"), {"key": key}):
                raise RuntimeError("worker_already_running_or_lock_unavailable")
            pid = connection.scalar(text("SELECT pg_backend_pid()"))
            connection.commit()

            @event.listens_for(owned_engine, "checkout")
            def deny_reconnection(*_):
                raise WorkerOwnershipLost("worker_database_ownership_lost") from None

            yield WorkerRuntime(sessions(connection), connection, pid)
            # NullPool closes the dedicated connection on every exit, releasing
            # its session lock. It is never placed back in the application pool.
    finally:
        owned_engine.dispose()
