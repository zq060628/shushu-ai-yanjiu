"""Password accounts bound to existing member identities and short-lived browser sessions."""

import secrets
import unicodedata
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from threading import BoundedSemaphore

from cryptography.exceptions import InvalidKey
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator
from sqlalchemy import delete, or_, select, update
from sqlalchemy.exc import IntegrityError

from . import credentials
from .db import Actor, MemberAccount, MemberSession, digest, now
from .services import DomainError

SESSION_HEADER = "X-Ledger-Session"
SESSION_COOKIE = "ledger_session"
SESSION_SECONDS = 8 * 60 * 60
COOKIE_PATH = "/api"
START = "start"
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
PASSWORD_SLOTS = BoundedSemaphore(2)


class LoginInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(min_length=3, max_length=32, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
    password: SecretStr = Field(min_length=1, max_length=128)

    @field_validator("password", mode="before")
    @classmethod
    def normalize_password(cls, value):
        if isinstance(value, str):
            value = unicodedata.normalize("NFC", value)
            try:
                value.encode("utf-8")
            except UnicodeEncodeError:
                raise ValueError("password_encoding_invalid") from None
        return value


class RegisterInput(LoginInput):
    password: SecretStr = Field(min_length=15, max_length=128)
    display_name: str | None = Field(default=None, max_length=80)
    migration_token: SecretStr | None = Field(default=None, min_length=1, max_length=512)


class BrowserIdentity(BaseModel):
    id: str
    name: str
    session_id: str


@contextmanager
def password_slot():
    if not PASSWORD_SLOTS.acquire(blocking=False):
        raise credentials.AuthenticationLimited(2)
    try:
        yield
    finally:
        PASSWORD_SLOTS.release()


def hash_password(value):
    return Argon2id(
        salt=secrets.token_bytes(16), length=32, iterations=2, lanes=1, memory_cost=19 * 1024
    ).derive_phc_encoded(value)


@lru_cache(maxsize=1)
def dummy_hash():
    return hash_password(secrets.token_bytes(32))


def verify_password(value, encoded):
    try:
        Argon2id.verify_phc_encoded(value, encoded)
        return True
    except InvalidKey:
        return False


def session_key(request):
    value = request.cookies.get(SESSION_COOKIE, "")
    return digest(value) if len(value) == 43 else None


def find_session(session, request, *, require_id=True):
    key = session_key(request)
    session_id = request.headers.get(SESSION_HEADER, "")
    if not key or (require_id and len(session_id) != 36):
        return None
    statement = (
        select(MemberSession, Actor)
        .join(Actor, Actor.id == MemberSession.actor_id)
        .where(
            MemberSession.key_hash == key,
            MemberSession.expires_at > now(),
            MemberSession.credential_version == Actor.credential_version,
            Actor.token_revoked_at.is_(None),
        )
    )
    if require_id:
        statement = statement.where(MemberSession.id == session_id)
    return session.execute(statement).one_or_none()


def authenticate(session, request):
    result = find_session(session, request)
    return result[1] if result else None


def open_session(session, request, response, actor):
    secret = secrets.token_urlsafe(32)
    expiry = (datetime.now(timezone.utc) + timedelta(seconds=SESSION_SECONDS)).isoformat()
    expired = MemberSession.expires_at <= now()
    previous = session_key(request)
    stale = or_(expired, MemberSession.key_hash == previous) if previous else expired
    session.execute(delete(MemberSession).where(stale))
    entry = MemberSession(
        actor_id=actor.id, key_hash=digest(secret), credential_version=actor.credential_version,
        expires_at=expiry,
    )
    session.add(entry)
    session.flush()
    identity = BrowserIdentity(id=actor.id, name=actor.name, session_id=entry.id)
    session.commit()
    response.set_cookie(
        SESSION_COOKIE, secret, max_age=SESSION_SECONDS, path=COOKIE_PATH,
        httponly=True, secure=request.url.scheme == "https", samesite="strict",
    )
    return identity


def add_account(session, data, settings):
    username = data.username.lower()
    if data.migration_token:
        token = data.migration_token.get_secret_value()
        actor = (
            credentials.authenticate(session, token, require_expiry=settings.require_expiring_credentials)
            if token.isascii()
            else None
        )
        if actor is None:
            raise DomainError("migration_credential_invalid", 401)
        if session.get(MemberAccount, actor.id):
            raise DomainError("account_already_bound", 409)
    else:
        allow_registration = settings.allow_self_registration
        if allow_registration is None:
            allow_registration = not settings.team_deployment
        if not allow_registration:
            raise DomainError("registration_requires_member", 403)
        actor = Actor(
            name=(data.display_name or "").strip() or data.username,
            token_hash=digest(secrets.token_urlsafe(32)),
        )
    if session.scalar(select(MemberAccount.actor_id).where(MemberAccount.username == username)):
        raise DomainError("username_unavailable", 409)
    with password_slot():
        password_hash = hash_password(data.password.get_secret_value().encode("utf-8"))
    if data.migration_token:
        locked = session.execute(
            update(Actor)
            .where(Actor.id == actor.id, Actor.credential_version == actor.credential_version)
            .values(credential_version=Actor.credential_version)
        )
        if locked.rowcount != 1:
            raise DomainError("migration_credential_invalid", 401)
    else:
        session.add(actor)
        session.flush()
    session.add(MemberAccount(actor_id=actor.id, username=username, password_hash=password_hash))
    credentials.event(
        session, actor.id, actor.credential_version, "password_registered", "web_registration",
        "Set up member password sign-in",
    )
    return actor


def account_routes(settings, db_session):
    router = APIRouter(prefix="/api/auth")
    login_attempts = credentials.FailureLimiter(limit=120)
    password_failures = credentials.FailureLimiter(limit=10)
    registration_attempts = credentials.FailureLimiter(limit=10)

    def check_transport(request: Request):
        if request.url.scheme != "https" and (
            settings.team_deployment or request.url.hostname not in LOOPBACK
        ):
            raise DomainError("account_https_required", 403)

    def require_start(request: Request):
        check_transport(request)
        if request.headers.get(SESSION_HEADER) != START:
            raise DomainError("account_request_required", 403)

    def source_ip(request):
        return request.client.host if request.client else "unknown"

    def check_limit(retry_after):
        if retry_after:
            raise credentials.AuthenticationLimited(retry_after)

    @router.post("/register", status_code=201, response_model=BrowserIdentity, dependencies=[Depends(require_start)])
    def register(data: RegisterInput, request: Request, response: Response, session=Depends(db_session)):
        check_limit(registration_attempts.reject(source_ip(request)))
        try:
            actor = add_account(session, data, settings)
            return open_session(session, request, response, actor)
        except IntegrityError:
            session.rollback()
            # Both identifying constraints are enforced by the database, including concurrent signups.
            if session.scalar(select(MemberAccount.actor_id).where(MemberAccount.username == data.username.lower())):
                raise DomainError("username_unavailable", 409) from None
            raise DomainError("account_registration_conflict", 409) from None

    @router.post("/login", response_model=BrowserIdentity, dependencies=[Depends(require_start)])
    def login(data: LoginInput, request: Request, response: Response, session=Depends(db_session)):
        client = source_ip(request)
        username = data.username.lower()
        key = (client, username)
        check_limit(login_attempts.reject(client))
        check_limit(password_failures.retry_after(key))
        row = session.execute(
            select(MemberAccount, Actor).join(Actor, Actor.id == MemberAccount.actor_id)
            .where(MemberAccount.username == username)
        ).one_or_none()
        with password_slot():
            encoded = row[0].password_hash if row else dummy_hash()
            matches = verify_password(data.password.get_secret_value().encode("utf-8"), encoded)
        if not matches or not row or row[1].token_revoked_at:
            password_failures.reject(key)
            raise DomainError("invalid_account_credentials", 401)
        password_failures.clear(key)
        return open_session(session, request, response, row[1])

    @router.get("/session", response_model=BrowserIdentity | None, dependencies=[Depends(require_start)])
    def current_session(request: Request, session=Depends(db_session)):
        result = find_session(session, request, require_id=False)
        if result:
            entry, actor = result
            return BrowserIdentity(id=actor.id, name=actor.name, session_id=entry.id)
        return None

    @router.post("/logout", dependencies=[Depends(check_transport)])
    def logout(request: Request, response: Response, session=Depends(db_session)):
        session_id = request.headers.get(SESSION_HEADER, "")
        if len(session_id) != 36:
            raise DomainError("account_request_required", 403)
        result = find_session(session, request, require_id=False)
        if result:
            entry, _ = result
            if entry.id != session_id:
                raise DomainError("account_session_changed", 409)
            session.delete(entry)
            session.commit()
        response.delete_cookie(
            SESSION_COOKIE, path=COOKIE_PATH, httponly=True,
            secure=request.url.scheme == "https", samesite="strict",
        )
        return {"signed_out": True}

    return router
