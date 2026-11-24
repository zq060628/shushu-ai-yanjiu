"""Replay-safe create endpoints.

The design contract required an ``Idempotency-Key`` on create endpoints because a
client cannot distinguish "the request never arrived" from "the response was lost"
after a network timeout. Without it, a retry silently creates a second paid job or a
duplicate candidate. This module records accepted keys and replays the first result.
"""

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from .db import IdempotencyRecord, digest, now

MAX_KEY_LENGTH = 200
RETRYABLE_INTEGRITY_ERRORS = (IntegrityError,)


class IdempotencyConflict(Exception):
    """The key was already used for a different request body."""

    def __init__(self, code, detail=None):
        super().__init__(code)
        self.code = code
        self.detail = detail or {}


def normalize_key(value):
    """Validate an optional client-supplied key; absent keys simply skip the feature."""
    if value is None:
        return None
    key = value.strip()
    if not key:
        return None
    if len(key) > MAX_KEY_LENGTH:
        raise ValueError("idempotency_key_too_long")
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in key):
        # Reject control characters rather than storing them in an audit column.
        raise ValueError("idempotency_key_invalid")
    return key


def request_fingerprint(payload):
    return digest(payload)


def existing_record(session, project_id, endpoint, key):
    if not key:
        return None
    return session.scalar(
        select(IdempotencyRecord).where(
            IdempotencyRecord.project_id == project_id,
            IdempotencyRecord.endpoint == endpoint,
            IdempotencyRecord.key == key,
        )
    )


def accept(session, *, project_id, endpoint, key, payload, actor_id, resource_id, model):
    """Run a create operation exactly once for ``key``.

    Returns ``(resource, replayed)``. The idempotency row and the created resource are
    committed by the creation function in one transaction, so an interrupted request
    never leaves a key that blocks a legitimate retry.
    """
    if not key:
        return None, False
    fingerprint = request_fingerprint(payload)
    prior = existing_record(session, project_id, endpoint, key)
    if prior is not None:
        replay = replay_result(session, prior, fingerprint, model)
        if replay is not None:
            return replay, True
        # The first attempt died after claiming the key: fall through and recreate.
    record = IdempotencyRecord(
        project_id=project_id,
        endpoint=endpoint,
        key=key,
        request_hash=fingerprint,
        actor_id=actor_id,
        resource_id=resource_id,
        created_at=now(),
    )
    return record, False


def replay_result(session, prior, fingerprint, model):
    if prior.request_hash != fingerprint:
        raise IdempotencyConflict(
            "idempotency_key_reused_with_different_request",
            {"existing_resource_id": prior.resource_id},
        )
    resource = session.get(model, prior.resource_id)
    if resource is None or getattr(resource, "project_id", None) != prior.project_id:
        # The original attempt never committed its resource; allow a clean retry.
        return None
    return resource


def commit_record(session, record):
    """Insert the key row inside the current transaction; ``None`` means skip."""
    if record is None:
        return
    session.add(record)
    session.flush()


def replay_headers(resource_id, replayed):
    """Report the replay outcome so a client can tell a fresh create from a replay."""
    if not resource_id:
        return {}
    return {
        "Idempotency-Replayed": "true" if replayed else "false",
        "Idempotency-Resource": resource_id,
    }
