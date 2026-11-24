"""Single-host SQLite ownership and conservative worker crash reconciliation.

The OS lock, not its file or a timestamp, proves ownership. Never remove the
lock file: unlinking it could let two processes lock different inodes.
"""

import copy
import os
from contextlib import contextmanager
from pathlib import Path

from sqlalchemy import select

from .counter_obligations import counter_obligations
from .db import Comparison, DiscoveryJob, Document, LedgerEvent, Run, now
from .segmented_reading import observed_reading_scope


def _reconcile_segmented_reading(session, job, item):
    """Refresh saved reading receipts only after worker ownership is recovered."""
    for document_id, progress in item.get("segmented_reading", {}).items():
        if progress.get("status") in {"completed", "interrupted", "not_started_budget", "stopped"}:
            continue
        progress["interrupted_from"] = progress.get("status")
        progress["status"] = "interrupted"
        progress["error_type"] = "worker_interrupted"
        scopes = item.setdefault("source_reading_scopes", {})
        scope = {**scopes.get(document_id, {}), "reading_status": "interrupted"}
        document = session.get(Document, document_id)
        if (
            document is not None
            and document.project_id == job.project_id
            and document.text_hash == progress.get("source_text_hash")
            and document.parse_hash == progress.get("source_parse_hash")
        ):
            scope = observed_reading_scope(document, item["candidate_id"], job.calls, scope)
        else:
            # A missing or different source never supplies replacement coverage.
            scope["source_version_unavailable"] = True
        scopes[document_id] = scope


@contextmanager
def local_worker_lock(engine):
    database = engine.url.database
    if engine.dialect.name != "sqlite" or not database or database == ":memory:" or engine.url.query:
        raise ValueError("local_worker_requires_plain_file_sqlite")
    lock_path = Path(str(Path(database).resolve()) + ".worker.lock")
    with lock_path.open("a+b") as stream:
        if lock_path.stat().st_size == 0:
            stream.write(b"0")
            stream.flush()
        stream.seek(0)
        acquired = False
        try:
            try:
                if os.name == "nt":
                    import msvcrt

                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
            except OSError as error:
                raise RuntimeError("local_worker_already_running_or_lock_unavailable") from error
            yield
        finally:
            if acquired:
                stream.seek(0)
                if os.name == "nt":
                    msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def reconcile_interrupted_discoveries(factory):
    """Call ONLY while holding worker ownership, before starting either runner.

    No request is replayed; unknown charges keep their original reservation.
    Completed sources/comparisons and candidate decisions are never rewritten.
    """
    recovered = []
    with factory() as session:
        for job in session.scalars(select(DiscoveryJob).where(DiscoveryJob.status == "running")):
            at = now()
            result = copy.deepcopy(job.result or {})
            interrupted_rounds = 0
            for item in result.get("opportunities", []):
                _reconcile_segmented_reading(session, job, item)
                interrupted = False
                for record in item.get("counter_rounds", []):
                    if record.get("status") == "running":
                        record["status"] = "interrupted"
                        interrupted_rounds += 1
                        item["counter_stop_reason"] = "worker_interrupted"
                        item["counter_status"] = "needs_attention"
                        interrupted = True
                if interrupted:
                    comparisons = session.scalars(
                        select(Comparison).where(
                            Comparison.id.in_(item.get("comparison_ids", [])),
                            Comparison.project_id == job.project_id,
                            Comparison.candidate_id == item["candidate_id"],
                        )
                    )
                    item["counter_obligations"] = counter_obligations(
                        job, item, [row.document_id for row in comparisons]
                    )
            job.result = result
            # Keep pending request and reserved call records intact: whether the
            # remote service accepted them is unknown after a hard process exit.
            job.status = "cancelled" if job.cancel_requested else "needs_attention"
            job.error = "worker_interrupted"
            job.updated_at = at
            job.events = [
                *job.events,
                {
                    "at": at,
                    "kind": "worker_interrupted",
                    "message": "后台进程中断；已保留结果、请求与费用预留，未自动重试。",
                    "stage": job.stage,
                    "interrupted_rounds": interrupted_rounds,
                    "reserved_calls": sum(c.get("status") == "reserved" for c in job.calls),
                    "pending_requests": sum(a.get("status") == "pending" for a in job.attempts),
                },
            ]
            recovered.append(job.id)
        session.commit()
    return recovered


def reconcile_interrupted_runs(factory):
    """While owning the worker, mark legacy runs failed without replaying nodes."""
    recovered = []
    with factory() as session:
        for run in session.scalars(select(Run).where(Run.status == "running")):
            run.status, run.blocked_reason, run.updated_at = "failed", "worker_interrupted", now()
            session.add(
                LedgerEvent(
                    project_id=run.project_id,
                    candidate_id=run.candidate_id,
                    actor_id="operator",
                    kind="worker_interrupted",
                    payload={"run_id": run.id, "requests_replayed": 0},
                )
            )
            recovered.append(run.id)
        session.commit()
    return recovered
