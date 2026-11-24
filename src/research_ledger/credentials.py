"""Per-request credential checks and CAS local administration; no raw token logs."""

import os
import secrets
import threading
import time
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import select, update

from .db import Actor, CredentialEvent, digest, now


class CredentialError(ValueError):
    pass


class AuthenticationLimited(Exception):
    def __init__(self, retry_after):
        self.retry_after = retry_after


def expiration(valid_days):
    if type(valid_days) is not int or not 1 <= valid_days <= 365:
        raise CredentialError("valid_days_must_be_1_to_365")
    return (datetime.now(timezone.utc) + timedelta(days=valid_days)).isoformat()


def status(actor, *, at=None, require_expiry=False):
    if actor.token_revoked_at:
        return "revoked"
    if not actor.token_expires_at:
        return "expiry_required" if require_expiry else "legacy"
    try:
        expires = datetime.fromisoformat(actor.token_expires_at)
        if expires.tzinfo is None:
            return "invalid"
        return "expired" if expires <= (at or datetime.now(timezone.utc)) else "active"
    except ValueError:
        return "invalid"


def authenticate(session, token, *, require_expiry=False):
    if len(token) > 512:
        return None
    actor = session.scalar(select(Actor).where(Actor.token_hash == digest(token)))
    if actor and status(actor, require_expiry=require_expiry) in {"active", "legacy"}:
        return actor
    return None


def write_private_token(path, token):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        stream.write(token)
        stream.flush()
        os.fsync(stream.fileno())


def event(session, actor_id, version, action, operator, reason):
    if not operator.strip() or len(operator) > 200 or not reason.strip() or len(reason) > 500:
        raise CredentialError("operator_and_reason_required")
    session.add(
        CredentialEvent(actor_id=actor_id, version=version, action=action, operator=operator, reason=reason)
    )


def issue(session, name, *, valid_days=90, operator="local_library", token_file=None):
    if not name.strip() or len(name) > 200:
        raise CredentialError("name_must_be_1_to_200_characters")
    token = secrets.token_urlsafe(32)
    actor = Actor(
        name=name, token_hash=digest(token), token_expires_at=expiration(valid_days), credential_version=1
    )
    try:
        session.add(actor)
        session.flush()
        event(session, actor.id, 1, "issued", operator, "Initial member credential")
        if token_file:
            write_private_token(token_file, token)
        session.commit()
        return actor, token
    except Exception:
        session.rollback()
        # A failed commit may be indeterminate. Preserve a created token file for
        # operator verification; never silently overwrite it or issue another token.
        raise


def change(session, actor_id, expected_version, *, operator, reason, token_file=None, valid_days=90):
    if type(expected_version) is not int or expected_version < 1:
        raise CredentialError("expected_version_must_be_positive")
    token = secrets.token_urlsafe(32) if token_file else None
    values = {"credential_version": expected_version + 1}
    if token:
        values.update(
            token_hash=digest(token), token_expires_at=expiration(valid_days), token_revoked_at=None
        )
    else:
        values["token_revoked_at"] = now()
    try:
        changed = session.execute(
            update(Actor)
            .where(Actor.id == actor_id, Actor.credential_version == expected_version)
            .values(**values)
        ).rowcount
        if changed != 1:
            raise CredentialError("actor_missing_or_credential_version_changed")
        event(session, actor_id, expected_version + 1, "rotated" if token else "revoked", operator, reason)
        if token:
            write_private_token(token_file, token)
        session.commit()
    except Exception:
        session.rollback()
        raise
    return expected_version + 1


def public_actor(actor):
    return {
        "id": actor.id,
        "name": actor.name,
        "credential_version": actor.credential_version,
        "credential_status": status(actor),
        "credential_expires_at": actor.token_expires_at,
    }


class FailureLimiter:
    """Single API process gate: 20 failed credentials per client / 60 seconds."""

    def __init__(self, *, clock=time.monotonic, limit=20):
        self.clock = clock
        self.limit = limit
        self.entries = OrderedDict()
        self.lock = threading.Lock()

    def retry_after(self, client):
        with self.lock:
            at = self.clock()
            until, count = self.entries.get(client, (0, 0))
            return max(1, int(until - at) + 1) if until > at and count >= self.limit else 0

    def clear(self, client):
        with self.lock:
            self.entries.pop(client, None)

    def reject(self, client):
        with self.lock:
            now = self.clock()
            until, count = self.entries.get(client, (0, 0))
            if until > now and count >= self.limit:
                return max(1, int(until - now) + 1)
            if until <= now:
                until, count = now + 60, 0
            self.entries[client] = (until, count + 1)
            self.entries.move_to_end(client)
            if len(self.entries) > 4096:
                self.entries.popitem(last=False)
            return 0
