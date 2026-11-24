"""Immutable member-reported pilot results and separate independent review."""

from typing import Literal

from pydantic import Field, field_validator
from sqlalchemy import select, update

from .db import Candidate, LedgerEvent, digest
from .experiment_revision import RESOURCE_DIMENSIONS, resource_assessment
from .research_contract import experiment_readiness, has_parameter_text
from .schemas import StrictModel

PILOT_CONTENT_VERSION = "pilot-content-1"
REPORT_TEXT_FIELDS = ("environment", "command", "data_version", "results", "deviations", "artifact_reference")


def require_report_text(value):
    """Require content, without certifying meaning or changing the saved report."""
    if not has_parameter_text(value):
        raise ValueError("A report field must contain more than whitespace, control or format characters")
    return value


def record_missing_fields(trial, review=None):
    missing = ["trial." + name for name in REPORT_TEXT_FIELDS if not has_parameter_text(trial.get(name))]
    if review is not None and not has_parameter_text(review.get("reason")):
        missing.append("review.reason")
    return missing


class Measurements(StrictModel):
    ram_gib: float | None = Field(default=None, ge=0, le=1e12, allow_inf_nan=False)
    gpu_memory_gib: float | None = Field(default=None, ge=0, le=1e12, allow_inf_nan=False)
    disk_gib: float | None = Field(default=None, ge=0, le=1e12, allow_inf_nan=False)
    runtime_hours: float | None = Field(default=None, ge=0, le=1e12, allow_inf_nan=False)
    cost_usd: float | None = Field(default=None, ge=0, le=1e12, allow_inf_nan=False)


class PilotInput(StrictModel):
    expected_version: int = Field(ge=1)
    outcome: Literal["completed", "failed", "incomplete"]
    environment: str = Field(min_length=5, max_length=3000)
    command: str = Field(min_length=3, max_length=3000)
    data_version: str = Field(min_length=3, max_length=2000)
    results: str = Field(min_length=5, max_length=6000)
    deviations: str = Field(min_length=2, max_length=2000)
    artifact_reference: str = Field(min_length=3, max_length=2000)
    artifact_sha256: str = Field(pattern=r"^[a-fA-F0-9]{64}$")
    measurements: Measurements

    @field_validator(*REPORT_TEXT_FIELDS)
    @classmethod
    def validate_report_text(cls, value):
        return require_report_text(value)


class PilotReview(StrictModel):
    expected_version: int = Field(ge=1)
    decision: Literal["accepted", "rejected"]
    reason: str = Field(min_length=5, max_length=3000)
    artifact_checked: bool = False
    matches_plan: bool = False
    measurements_checked: bool = False

    @field_validator("reason")
    @classmethod
    def validate_review_reason(cls, value):
        return require_report_text(value)


def records(session, project_id, candidate_id):
    return list(
        session.scalars(
            select(LedgerEvent)
            .where(
                LedgerEvent.project_id == project_id,
                LedgerEvent.candidate_id == candidate_id,
                LedgerEvent.kind.in_(["pilot_recorded", "pilot_reviewed"]),
            )
            .order_by(LedgerEvent.created_at, LedgerEvent.id)
        )
    )


def summary(candidate, events):
    from .services import row_dict

    relevant = [e for e in events if e.candidate_id == candidate.id]
    trials = [e for e in relevant if e.kind == "pilot_recorded"]
    latest = max(trials, key=lambda e: e.payload["after_version"]) if trials else None
    reviews = [
        e for e in relevant if e.kind == "pilot_reviewed" and latest and e.payload["pilot_id"] == latest.id
    ]
    review = max(reviews, key=lambda e: e.payload["after_version"]) if reviews else None
    stale = bool(latest and latest.payload["content_fingerprint"] != digest(candidate.content))
    status = (
        "none"
        if not latest
        else "stale"
        if stale
        else review.payload["decision"]
        if review
        else "needs_review"
    )
    accepted_active = status == "accepted" and candidate.lifecycle == "active"
    current_plan_ready = (
        not accepted_active or experiment_readiness(candidate.content)["status"] == "ready_for_pilot_review"
    )
    missing = record_missing_fields(latest.payload, review.payload if review else None) if latest else []
    blockers = []
    if accepted_active and not current_plan_ready:
        blockers.append("current_plan_not_ready")
    if accepted_active and missing:
        blockers.append("pilot_record_incomplete")
    valid = accepted_active and not blockers
    return {
        "status": status,
        "eligible_for_f3": valid,
        "latest": row_dict(latest) if latest else None,
        "review": row_dict(review) if review else None,
        "history": [row_dict(e) for e in relevant if e.kind in {"pilot_recorded", "pilot_reviewed"}],
        "scientifically_validated": False,
        "artifact_automatically_verified": False,
        **({"eligibility_blockers": blockers} if blockers else {}),
        **({"record_missing_fields": missing} if missing else {}),
    }


def advance(session, candidate, expected):
    from .services import DomainError

    changed = session.execute(
        update(Candidate)
        .where(
            Candidate.id == candidate.id,
            Candidate.version == expected,
            Candidate.lifecycle == "active",
        )
        .values(version=Candidate.version + 1)
        .execution_options(synchronize_session=False)
    )
    if changed.rowcount != 1:
        session.rollback()
        raise DomainError("candidate_version_conflict", 409)
    session.refresh(candidate)


def record(session, project_id, candidate_id, actor_id, data):
    from .services import DomainError, candidate_for, require_member

    require_member(session, project_id, actor_id, write=True)
    candidate = candidate_for(session, project_id, candidate_id)
    if candidate.lifecycle != "active":
        raise DomainError("candidate_not_active", 409)
    if not candidate.content.get("experiment_plan"):
        raise DomainError("pilot_plan_required", 422)
    advance(session, candidate, data.expected_version)
    session.add(
        LedgerEvent(
            project_id=project_id,
            candidate_id=candidate_id,
            actor_id=actor_id,
            kind="pilot_recorded",
            payload={
                **data.model_dump(exclude={"expected_version"}),
                "after_version": candidate.version,
                "content_fingerprint": digest(candidate.content),
                "candidate_snapshot": candidate.content,
                "artifact_automatically_verified": False,
                "scientifically_validated": False,
            },
        )
    )
    session.commit()
    return summary(candidate, records(session, project_id, candidate_id))


def review(session, project_id, candidate_id, pilot_id, actor_id, data):
    from .services import DomainError, candidate_for, require_member

    require_member(session, project_id, actor_id, write=True)
    candidate = candidate_for(session, project_id, candidate_id)
    if candidate.lifecycle != "active":
        raise DomainError("candidate_not_active", 409)
    current = summary(candidate, records(session, project_id, candidate_id))
    trial = current["latest"]
    if not trial or trial["id"] != pilot_id:
        raise DomainError("pilot_not_current", 409)
    if actor_id in {trial["actor_id"], candidate.created_by}:
        raise DomainError("independent_reviewer_required", 409)
    if current["status"] == "stale":
        raise DomainError("pilot_plan_changed", 409)
    if data.decision == "accepted":
        if not all((data.artifact_checked, data.matches_plan, data.measurements_checked)):
            raise DomainError("pilot_checks_required", 422)
        if (
            trial["payload"]["outcome"] != "completed"
            or experiment_readiness(candidate.content)["status"] != "ready_for_pilot_review"
        ):
            raise DomainError("pilot_not_ready", 422)
        if record_missing_fields(trial["payload"]):
            raise DomainError("pilot_record_incomplete", 422)
        actual = trial["payload"]["measurements"]
        rows = resource_assessment(candidate.content)["rows"]
        if any(actual[k] is None for k in RESOURCE_DIMENSIONS) or any(
            actual[r["dimension"]] > r["available"] for r in rows
        ):
            raise DomainError("pilot_measurements_not_fit", 422)
        if actual["runtime_hours"] > candidate.content["experiment_plan"]["max_runtime_hours"]:
            raise DomainError("pilot_measurements_not_fit", 422)
    advance(session, candidate, data.expected_version)
    session.add(
        LedgerEvent(
            project_id=project_id,
            candidate_id=candidate_id,
            actor_id=actor_id,
            kind="pilot_reviewed",
            payload={
                **data.model_dump(exclude={"expected_version"}),
                "pilot_id": pilot_id,
                "after_version": candidate.version,
                "scientifically_validated": False,
            },
        )
    )
    session.commit()
    return summary(candidate, records(session, project_id, candidate_id))
