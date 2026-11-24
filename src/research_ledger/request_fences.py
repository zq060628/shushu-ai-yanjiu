"""Linearizable private closure receipts; absent lookup alone never authorizes clearing."""

import re
import sqlite3
from contextlib import contextmanager
from typing import Literal
from uuid import UUID

from pydantic import Field
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from .db import ClosedRequest, Project
from .execution_lock import request_execution_lock
from .idempotency import normalize_key
from .schemas import StrictModel
from .services import DomainError, require_member

ENDPOINT_PATTERN = r"^(discoveries|candidates|evaluations|candidates/[^/]+/runs|assistant/turns)$"


class SealInput(StrictModel):
    endpoint: str = Field(pattern=ENDPOINT_PATTERN, max_length=120)


class IntentReceipt(StrictModel):
    schema_version: Literal["request-intent-1"] = "request-intent-1"
    project_id: str
    actor_id: str
    endpoint: str
    key: str
    state: Literal["missing", "accepted", "sealed", "busy"]
    accepted: bool
    resource_id: str | None = None
    status: str | None = None
    seal_id: str | None = None
    sealed_at: str | None = None


def identity(endpoint, key):
    if not isinstance(endpoint, str) or len(endpoint) > 120 or not re.fullmatch(ENDPOINT_PATTERN, endpoint):
        raise DomainError("request_endpoint_invalid", 400)
    try:
        value = normalize_key(key)
        if not value:
            raise ValueError()
        if endpoint == "assistant/turns" and str(UUID(value)) != value:
            raise ValueError()
    except (ValueError, AttributeError):
        raise DomainError("idempotency_key_invalid", 400) from None
    return value


def closed(session, project_id, actor_id, endpoint, key):
    return session.scalar(
        select(ClosedRequest).where(
            ClosedRequest.project_id == project_id,
            ClosedRequest.actor_id == actor_id,
            ClosedRequest.endpoint == endpoint,
            ClosedRequest.key == key,
        )
    )


def ensure_open(session, project_id, actor_id, endpoint, key):
    if closed(session, project_id, actor_id, endpoint, key):
        raise DomainError("request_intent_sealed", 409)


def ownership(engine, project_id, actor_id, endpoint, key, *, wait_seconds=0):
    namespace = "assistant-v1" if endpoint == "assistant/turns" else "creation-v1:" + endpoint
    return request_execution_lock(
        engine, project_id, actor_id, key, namespace=namespace, wait_seconds=wait_seconds
    )


@contextmanager
def acceptance_guard(session, project_id, actor_id, endpoint, key):
    if key is None:
        yield
        return
    key = identity(endpoint, key)
    with ownership(session.get_bind(), project_id, actor_id, endpoint, key, wait_seconds=5) as acquired:
        if not acquired:
            raise DomainError("request_intent_in_progress", 409)
        # Release pre-lock snapshots so a completed close or create is visible.
        session.rollback()
        require_member(session, project_id, actor_id, write=True)
        ensure_open(session, project_id, actor_id, endpoint, key)
        yield


def inspect(session, project_id, actor_id, endpoint, key):
    from .request_receipts import receipt

    require_member(session, project_id, actor_id)
    key = identity(endpoint, key)
    value = receipt(session, project_id, actor_id, endpoint, key).model_dump(exclude={"schema_version"})
    seal = closed(session, project_id, actor_id, endpoint, key)
    if seal and value["accepted"]:
        raise DomainError("request_intent_inconsistent", 409)
    return IntentReceipt(
        **value,
        state="accepted" if value["accepted"] else "sealed" if seal else "missing",
        seal_id=seal.id if seal else None,
        sealed_at=seal.sealed_at if seal else None,
    )


def write_admission(session, project_id):
    """Acquire the closure's database write dependencies without waiting.

    Request ownership alone cannot exclude an unrelated writer or the project's
    budget lock. Keep the acquired transaction until the seal is committed.
    Only lock contention means busy; database faults remain errors.
    """
    dialect = session.get_bind().dialect.name
    try:
        if dialect == "sqlite":
            connection = session.connection()
            previous = connection.exec_driver_sql("PRAGMA busy_timeout").scalar_one()
            try:
                connection.exec_driver_sql("PRAGMA busy_timeout=0")
                connection.exec_driver_sql("BEGIN IMMEDIATE")
            finally:
                # Connection settings are persistent across pool checkouts.
                connection.exec_driver_sql(f"PRAGMA busy_timeout={int(previous)}")
        elif dialect == "postgresql":
            session.execute(
                select(Project.id)
                .where(Project.id == project_id)
                .with_for_update(read=True, key_share=True, nowait=True)
            ).scalar_one()
        else:
            raise RuntimeError("unsupported_request_fence_database")
    except OperationalError as error:
        original = error.orig
        contention = (
            dialect == "sqlite"
            and getattr(original, "sqlite_errorcode", -1) & 255
            in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}
        ) or (dialect == "postgresql" and getattr(original, "sqlstate", None) == "55P03")
        session.rollback()
        if contention:
            return False
        raise
    return True


def seal(session, project_id, actor_id, endpoint, key):
    require_member(session, project_id, actor_id)
    key = identity(endpoint, key)
    current = inspect(session, project_id, actor_id, endpoint, key)
    if current.state != "missing":
        return current
    with ownership(session.get_bind(), project_id, actor_id, endpoint, key) as acquired:
        if not acquired:
            return current.model_copy(update={"state": "busy"})
        session.rollback()
        current = inspect(session, project_id, actor_id, endpoint, key)
        if current.state != "missing":
            return current
        if not write_admission(session, project_id):
            return current.model_copy(update={"state": "busy"})
        session.add(ClosedRequest(project_id=project_id, actor_id=actor_id, endpoint=endpoint, key=key))
        session.commit()
        return inspect(session, project_id, actor_id, endpoint, key)
