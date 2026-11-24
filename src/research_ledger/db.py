import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from sqlalchemy import (
    JSON,
    BigInteger,
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
    event,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker


def uid() -> str:
    return str(uuid4())


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def digest(value) -> str:
    raw = value if isinstance(value, str) else json.dumps(value, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


class Base(DeclarativeBase):
    pass


class Actor(Base):
    __tablename__ = "actors"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    name: Mapped[str] = mapped_column(String(200))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    token_expires_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    token_revoked_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    credential_version: Mapped[int] = mapped_column(Integer, default=1, server_default="1")


class MemberAccount(Base):
    __tablename__ = "member_accounts"
    actor_id: Mapped[str] = mapped_column(ForeignKey("actors.id", ondelete="CASCADE"), primary_key=True)
    username: Mapped[str] = mapped_column(String(32), unique=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class MemberSession(Base):
    __tablename__ = "member_sessions"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    actor_id: Mapped[str] = mapped_column(ForeignKey("member_accounts.actor_id", ondelete="CASCADE"), index=True)
    key_hash: Mapped[str] = mapped_column(String(64), unique=True)
    credential_version: Mapped[int] = mapped_column(Integer)
    expires_at: Mapped[str] = mapped_column(String(40), index=True)


class CredentialEvent(Base):
    __tablename__ = "credential_events"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    actor_id: Mapped[str] = mapped_column(ForeignKey("actors.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    action: Mapped[str] = mapped_column(String(30))
    operator: Mapped[str] = mapped_column(String(200))
    reason: Mapped[str] = mapped_column(String(500))
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class WorkerHeartbeat(Base):
    __tablename__ = "worker_heartbeats"
    name: Mapped[str] = mapped_column(String(30), primary_key=True)
    owner: Mapped[str] = mapped_column(String(36))
    phase: Mapped[str] = mapped_column(String(20))
    observed_at: Mapped[str] = mapped_column(String(40))


class Project(Base):
    __tablename__ = "projects"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    name: Mapped[str] = mapped_column(String(200))
    config: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class Membership(Base):
    __tablename__ = "memberships"
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), primary_key=True)
    actor_id: Mapped[str] = mapped_column(ForeignKey("actors.id"), primary_key=True)
    role: Mapped[str] = mapped_column(String(20))


class ProjectBudget(Base):
    __tablename__ = "project_budgets"
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), primary_key=True)
    total_units: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    monthly_units: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    version: Mapped[int] = mapped_column(Integer, default=1)


class BudgetChange(Base):
    __tablename__ = "budget_changes"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    actor_id: Mapped[str] = mapped_column(ForeignKey("actors.id"))
    content: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class CallAccount(Base):
    """Fixed-point monetary ledger, synchronized with retained source records."""

    __tablename__ = "call_accounts"
    __table_args__ = (
        UniqueConstraint("task_kind", "task_id", "source_key"),
        CheckConstraint("reserved_units >= 0 AND accounted_units >= 0"),
        CheckConstraint("actual_units IS NULL OR actual_units >= 0"),
        CheckConstraint("currency = 'USD'"),
        CheckConstraint("actual_known IN (0, 1) AND active IN (0, 1) AND revision >= 1"),
        CheckConstraint("entry_kind IN ('attempt', 'residual')"),
        CheckConstraint("task_kind IN ('discovery', 'assistant', 'legacy')"),
        CheckConstraint("actual_known = 0 OR actual_units IS NOT NULL"),
        Index("ix_call_accounts_project_month", "project_id", "month"),
    )
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"))
    task_kind: Mapped[str] = mapped_column(String(20))
    task_id: Mapped[str] = mapped_column(String(36))
    source_key: Mapped[str] = mapped_column(String(60))
    attempt_id: Mapped[str | None] = mapped_column(String(100), nullable=True)
    entry_kind: Mapped[str] = mapped_column(String(20))
    currency: Mapped[str] = mapped_column(String(3))
    reserved_units: Mapped[int] = mapped_column(BigInteger)
    actual_units: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    accounted_units: Mapped[int] = mapped_column(BigInteger)
    actual_known: Mapped[int] = mapped_column(Integer)
    active: Mapped[int] = mapped_column(Integer)
    state: Mapped[str] = mapped_column(String(40))
    at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    month: Mapped[str | None] = mapped_column(String(7), nullable=True)
    source_hash: Mapped[str] = mapped_column(String(64))
    revision: Mapped[int] = mapped_column(Integer)


class CallAccountEvent(Base):
    """Append-only accounting changes; no prompts, responses or credentials."""

    __tablename__ = "call_account_events"
    __table_args__ = (UniqueConstraint("account_id", "revision"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    account_id: Mapped[str] = mapped_column(ForeignKey("call_accounts.id"), index=True)
    revision: Mapped[int] = mapped_column(Integer)
    origin: Mapped[str] = mapped_column(String(20))
    content: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class Candidate(Base):
    __tablename__ = "candidates"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    created_by: Mapped[str] = mapped_column(ForeignKey("actors.id"))
    version: Mapped[int] = mapped_column(Integer, default=1)
    content: Mapped[dict] = mapped_column(JSON)
    novelty: Mapped[str] = mapped_column(String(30), default="unassessed")
    feasibility: Mapped[str] = mapped_column(String(30), default="unknown")
    lifecycle: Mapped[str] = mapped_column(String(30), default="active")
    freshness: Mapped[str] = mapped_column(String(30), default="current")
    review_status: Mapped[str] = mapped_column(String(30), default="unreviewed")
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class DiscoveryJob(Base):
    __tablename__ = "discovery_jobs"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    created_by: Mapped[str] = mapped_column(ForeignKey("actors.id"))
    request: Mapped[dict] = mapped_column(JSON)
    status: Mapped[str] = mapped_column(String(30), default="queued", index=True)
    stage: Mapped[str] = mapped_column(String(30), default="plan")
    result: Mapped[dict] = mapped_column(JSON, default=dict)
    events: Mapped[list] = mapped_column(JSON, default=list)
    calls: Mapped[list] = mapped_column(JSON, default=list)
    attempts: Mapped[list] = mapped_column(JSON, default=list)
    reserved_usd: Mapped[float] = mapped_column(default=0.0)
    cancel_requested: Mapped[bool] = mapped_column(default=False)
    error: Mapped[str | None] = mapped_column(String(150), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)
    sync_revision: Mapped[str] = mapped_column(String(36), default=uid, onupdate=uid, server_default="legacy")


class AssistantTurn(Base):
    __tablename__ = "assistant_turns"
    __table_args__ = (UniqueConstraint("project_id", "actor_id", "request_id"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    actor_id: Mapped[str] = mapped_column(ForeignKey("actors.id"), index=True)
    request_id: Mapped[str] = mapped_column(String(36))
    request_hash: Mapped[str] = mapped_column(String(64))
    request: Mapped[dict] = mapped_column(JSON)
    context: Mapped[dict] = mapped_column(JSON, default=dict)
    response: Mapped[dict] = mapped_column(JSON, default=dict)
    status: Mapped[str] = mapped_column(String(30), default="running")
    error: Mapped[str | None] = mapped_column(String(100), nullable=True)
    calls: Mapped[list] = mapped_column(JSON, default=list)
    reserved_usd: Mapped[float] = mapped_column(default=0.0)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class EvaluationBatch(Base):
    __tablename__ = "evaluation_batches"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    created_by: Mapped[str] = mapped_column(ForeignKey("actors.id"))
    name: Mapped[str] = mapped_column(String(200))
    snapshot: Mapped[dict] = mapped_column(JSON)
    fingerprint: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class EvaluationRating(Base):
    __tablename__ = "evaluation_ratings"
    batch_id: Mapped[str] = mapped_column(ForeignKey("evaluation_batches.id"), primary_key=True)
    case_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    actor_id: Mapped[str] = mapped_column(ForeignKey("actors.id"), primary_key=True)
    content: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class EvaluationAdjudication(Base):
    __tablename__ = "evaluation_adjudications"
    batch_id: Mapped[str] = mapped_column(ForeignKey("evaluation_batches.id"), primary_key=True)
    case_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    actor_id: Mapped[str] = mapped_column(ForeignKey("actors.id"))
    content: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class Document(Base):
    __tablename__ = "documents"
    __table_args__ = (UniqueConstraint("project_id", "external_id", "version", "text_hash"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    external_id: Mapped[str] = mapped_column(String(500))
    version: Mapped[str] = mapped_column(String(100))
    text_hash: Mapped[str] = mapped_column(String(64))
    parse_hash: Mapped[str] = mapped_column(String(64))
    content: Mapped[dict] = mapped_column(JSON)
    text: Mapped[str] = mapped_column(Text)
    imported_at: Mapped[str] = mapped_column(String(40), default=now)


class DocumentCatalog(Base):
    """Rebuildable projection. Project ownership always comes from its parent."""

    __tablename__ = "document_catalog"
    __table_args__ = (Index("ix_document_catalog_order", "imported_at", "id"),)
    id: Mapped[str] = mapped_column(ForeignKey("documents.id", ondelete="CASCADE"), primary_key=True)
    external_id: Mapped[str] = mapped_column(String(500))
    version: Mapped[str] = mapped_column(String(100))
    text_hash: Mapped[str] = mapped_column(String(64))
    parse_hash: Mapped[str] = mapped_column(String(64))
    imported_at: Mapped[str] = mapped_column(String(40))
    content: Mapped[dict] = mapped_column(JSON)
    projection_version: Mapped[str] = mapped_column(String(30))
    source_content_hash: Mapped[str] = mapped_column(String(64))
    metadata_hash: Mapped[str] = mapped_column(String(64))


@event.listens_for(Document, "after_insert")
@event.listens_for(Document, "after_update")
def synchronize_document_catalog(mapper, connection, target):
    from .catalog_storage import write_projection

    write_projection(connection, target)


class WorkRelation(Base):
    __tablename__ = "work_relations"
    __table_args__ = (UniqueConstraint("project_id", "left_id", "right_id", "revision"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    left_id: Mapped[str] = mapped_column(ForeignKey("documents.id"))
    right_id: Mapped[str] = mapped_column(ForeignKey("documents.id"))
    revision: Mapped[int] = mapped_column(Integer)
    actor_id: Mapped[str] = mapped_column(ForeignKey("actors.id"))
    decision: Mapped[str] = mapped_column(String(30))
    reason: Mapped[str] = mapped_column(Text)
    differences: Mapped[str] = mapped_column(Text)
    snapshot: Mapped[dict] = mapped_column(JSON)
    fingerprint: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class Evidence(Base):
    __tablename__ = "evidence"
    __table_args__ = (UniqueConstraint("document_id", "start", "end"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    document_id: Mapped[str] = mapped_column(ForeignKey("documents.id"))
    start: Mapped[int] = mapped_column(Integer)
    end: Mapped[int] = mapped_column(Integer)
    quote: Mapped[str] = mapped_column(Text)
    parse_hash: Mapped[str] = mapped_column(String(64))


class Comparison(Base):
    __tablename__ = "comparisons"
    __table_args__ = (
        # The candidate card joins on candidate_id; the evidence matrix groups by
        # (candidate_id, document_id). Neither was indexed.
        Index("ix_comparisons_candidate_document", "candidate_id", "document_id"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    candidate_id: Mapped[str] = mapped_column(ForeignKey("candidates.id"))
    document_id: Mapped[str] = mapped_column(ForeignKey("documents.id"))
    run_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    content: Mapped[dict] = mapped_column(JSON)
    author_id: Mapped[str] = mapped_column(String(100))
    review_status: Mapped[str] = mapped_column(String(30))
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class Run(Base):
    __tablename__ = "runs"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    candidate_id: Mapped[str] = mapped_column(ForeignKey("candidates.id"), index=True)
    input_snapshot: Mapped[dict] = mapped_column(JSON)
    protocol: Mapped[dict] = mapped_column(JSON)
    status: Mapped[str] = mapped_column(String(30), default="queued", index=True)
    stage: Mapped[str] = mapped_column(String(30), default="scoping")
    completeness: Mapped[str] = mapped_column(String(30), default="not_assessed")
    blocked_reason: Mapped[str | None] = mapped_column(String(100), nullable=True)
    result: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class SearchAttempt(Base):
    __tablename__ = "search_attempts"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    obligation_key: Mapped[str] = mapped_column(String(100))
    source: Mapped[str] = mapped_column(String(30))
    query: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(30))
    details: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class NodeResult(Base):
    __tablename__ = "node_results"
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    node_key: Mapped[str] = mapped_column(String(60), primary_key=True)
    input_fingerprint: Mapped[str] = mapped_column(String(64))
    result: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class ModelCall(Base):
    __tablename__ = "model_calls"
    __table_args__ = (UniqueConstraint("run_id", "document_id"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    document_id: Mapped[str] = mapped_column(ForeignKey("documents.id"))
    status: Mapped[str] = mapped_column(String(30))
    details: Mapped[dict] = mapped_column(JSON)


class LedgerEvent(Base):
    __tablename__ = "ledger_events"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    candidate_id: Mapped[str] = mapped_column(ForeignKey("candidates.id"), index=True)
    actor_id: Mapped[str] = mapped_column(String(100))
    kind: Mapped[str] = mapped_column(String(60))
    payload: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class IdempotencyRecord(Base):
    """One row per accepted (project, endpoint, Idempotency-Key) triple.

    A client whose connection dropped cannot know whether its create request was
    accepted. Replaying the same key must return the first result, not enqueue a
    second paid job or a duplicate candidate.
    """

    __tablename__ = "idempotency_records"
    __table_args__ = (UniqueConstraint("project_id", "endpoint", "key"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    endpoint: Mapped[str] = mapped_column(String(120))
    key: Mapped[str] = mapped_column(String(200))
    request_hash: Mapped[str] = mapped_column(String(64))
    actor_id: Mapped[str] = mapped_column(String(36))
    resource_id: Mapped[str] = mapped_column(String(36))
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class ClosedRequest(Base):
    """Append-only receipt preventing a never-accepted private key from arriving late."""

    __tablename__ = "closed_requests"
    __table_args__ = (UniqueConstraint("project_id", "actor_id", "endpoint", "key"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uid)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id"), index=True)
    actor_id: Mapped[str] = mapped_column(ForeignKey("actors.id"), index=True)
    endpoint: Mapped[str] = mapped_column(String(120))
    key: Mapped[str] = mapped_column(String(200))
    sealed_at: Mapped[str] = mapped_column(String(40), default=now)


@event.listens_for(DiscoveryJob, "after_insert")
@event.listens_for(DiscoveryJob, "after_update")
@event.listens_for(AssistantTurn, "after_insert")
@event.listens_for(AssistantTurn, "after_update")
@event.listens_for(ModelCall, "after_insert")
@event.listens_for(ModelCall, "after_update")
def synchronize_call_account(mapper, connection, target):
    from .call_accounts import synchronize

    synchronize(connection, target)


def make_engine(url: str):
    if url.startswith("sqlite:///./"):
        Path(url.removeprefix("sqlite:///./")).parent.mkdir(parents=True, exist_ok=True)
    engine = create_engine(
        url,
        connect_args={"check_same_thread": False, "timeout": 30} if url.startswith("sqlite") else {},
        pool_pre_ping=True,
    )
    if url.startswith("sqlite"):

        @event.listens_for(engine, "connect")
        def configure_sqlite(connection, _):
            connection.execute("PRAGMA foreign_keys=ON")
            connection.execute("PRAGMA journal_mode=WAL")

    return engine


def sessions(engine):
    return sessionmaker(engine, expire_on_commit=False)


def create_actor(session, name: str, valid_days=90, operator="local_library"):
    from .credentials import issue

    return issue(session, name, valid_days=valid_days, operator=operator)
