"""Local readiness probes and fenced operational heartbeat; never call providers."""

import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from sqlalchemy import create_engine, func, select, text, update
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool

from .db import DiscoveryJob, Run, WorkerHeartbeat, now, sessions

SCHEMA_REVISION = "7c02bf16d9a1"


def monitoring_engine(url):
    """Independent short-lived connections, never change business pool timeouts."""
    dialect = make_url(url).get_backend_name()
    args = {"timeout": 1.5} if dialect == "sqlite" else {"connect_timeout": 3}
    return create_engine(url, poolclass=NullPool, connect_args=args)


def bound_queries(session):
    if session.get_bind().dialect.name == "postgresql":
        session.execute(text("SET LOCAL statement_timeout = '1500ms'"))
        session.execute(text("SET LOCAL lock_timeout = '1500ms'"))


def storage_probe(folder):
    try:
        path = Path(folder)
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.TemporaryFile(dir=path) as stream:
            stream.write(b"ledger-readiness")
            stream.flush()
            stream.seek(0)
            if stream.read() != b"ledger-readiness":
                return "unavailable"
        return "ok"
    except OSError:
        return "unavailable"


def age_seconds(value, at):
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError("timestamp_requires_timezone")
    return (at - parsed).total_seconds()


def readiness(settings, *, at=None):
    at = at or datetime.now(timezone.utc)
    checks = {"database": "unavailable", "schema": "unchecked", "worker": "unchecked"}
    warnings = []
    engine = None
    try:
        engine = monitoring_engine(settings.database_url)
        with sessions(engine)() as session:
            bound_queries(session)
            session.execute(text("SELECT 1"))
            checks["database"] = "readable"
            try:
                actual = set(session.scalars(text("SELECT version_num FROM alembic_version")))
                checks["schema"] = "ok" if actual == {SCHEMA_REVISION} else "mismatch"
            except Exception:
                checks["schema"] = "unavailable"
                session.rollback()
            if checks["schema"] == "ok":
                # Zero-row UPDATE still proves write permission / non-read-only DB.
                # Roll back; health requests never modify business or heartbeat rows.
                session.execute(
                    update(WorkerHeartbeat)
                    .where(WorkerHeartbeat.name == "__probe__")
                    .values(observed_at=WorkerHeartbeat.observed_at)
                )
                checks["database"] = "ok"
                row = session.get(WorkerHeartbeat, "worker")
                checks["worker"] = "missing"
                if row:
                    age = age_seconds(row.observed_at, at)
                    checks["worker"] = (
                        "clock_skew"
                        if age < -5
                        else "stale"
                        if age > 45
                        else "stopped"
                        if row.phase == "stopped"
                        else "ok"
                        if row.phase in {"idle", "busy"}
                        else "invalid"
                    )
                for model in (DiscoveryJob, Run):
                    queued = session.scalar(
                        select(func.min(model.created_at)).where(model.status == "queued")
                    )
                    if queued and age_seconds(queued, at) > 300:
                        warnings.append("queue_wait_exceeded")
                    running = session.scalar(
                        select(func.min(model.updated_at)).where(model.status == "running")
                    )
                    if running and age_seconds(running, at) > 600:
                        warnings.append("task_progress_overdue")
                session.rollback()
    except Exception:
        # Never serialize database URLs, SQL parameters or private paths into probes.
        checks["database"] = "unavailable"
    finally:
        if engine is not None:
            engine.dispose()
    for label, folder in (
        ("snapshots", settings.snapshot_dir),
        ("model_config", settings.model_config_dir),
        ("source_config", settings.source_config_dir),
    ):
        checks[label] = storage_probe(folder)
    ok = all(status == "ok" for status in checks.values())
    return {"status": "ready" if ok else "not_ready", "checks": checks, "warnings": sorted(set(warnings))}


class Heartbeat:
    """Start ONLY inside worker_runtime ownership. Generation guards observations."""

    def __init__(self, url, *, backend_pid=None, interval=5):
        self.engine = monitoring_engine(url)
        self.factory = sessions(self.engine)
        self.backend_pid = backend_pid
        self.backend_start = None
        self.owner = str(uuid4())
        self.phase = "idle"
        self.interval = interval
        self.stop_event = threading.Event()
        self.lost = threading.Event()
        self.thread = None

    def __enter__(self):
        try:
            with self.factory() as session:
                bound_queries(session)
                if self.backend_pid is not None:
                    self.backend_start = session.scalar(
                        text("SELECT backend_start FROM pg_stat_activity WHERE pid=:pid"),
                        {"pid": self.backend_pid},
                    )
                    if self.backend_start is None:
                        raise RuntimeError("worker_owner_unavailable")
                row = session.get(WorkerHeartbeat, "worker")
                if row is None:
                    row = WorkerHeartbeat(name="worker")
                    session.add(row)
                row.owner, row.phase, row.observed_at = self.owner, self.phase, now()
                session.commit()
            self.thread = threading.Thread(target=self._loop, daemon=True, name="ledger-heartbeat")
            self.thread.start()
            return self
        except Exception:
            self.engine.dispose()
            raise

    def pulse(self, phase=None):
        with self.factory() as session:
            bound_queries(session)
            if self.backend_pid is not None:
                alive = session.scalar(
                    text(
                        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.pid=:pid "
                        "AND a.backend_start=:started AND EXISTS (SELECT 1 FROM pg_locks l "
                        "WHERE l.pid=a.pid AND l.locktype='advisory' AND l.granted))"
                    ),
                    {"pid": self.backend_pid, "started": self.backend_start},
                )
                if not alive:
                    self.lost.set()
                    return False
            changed = session.execute(
                update(WorkerHeartbeat)
                .where(WorkerHeartbeat.name == "worker", WorkerHeartbeat.owner == self.owner)
                .values(phase=phase or self.phase, observed_at=now())
            ).rowcount
            session.commit()
            if changed != 1:
                self.lost.set()
            return changed == 1

    def _loop(self):
        while not self.stop_event.wait(self.interval) and not self.lost.is_set():
            try:
                self.pulse()
            except Exception:
                # Failed writes remain observable as a stale heartbeat, not a paid retry.
                continue

    def assert_active(self):
        if self.lost.is_set():
            raise RuntimeError("worker_monitor_owner_lost")

    def __exit__(self, *_):
        self.stop_event.set()
        if self.thread:
            self.thread.join(timeout=10)
        try:
            if not self.lost.is_set() and not (self.thread and self.thread.is_alive()):
                self.pulse("stopped")
        except Exception:
            pass
        finally:
            self.engine.dispose()
