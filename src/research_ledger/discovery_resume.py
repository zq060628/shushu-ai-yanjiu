"""Explicit same-job continuation; existing calls and financial reservations survive."""

import copy
from uuid import UUID

from pydantic import Field, field_validator

from . import budget
from .db import Candidate, DiscoveryJob, Document, LedgerEvent, digest, now
from .discovery_schemas import DiscoveryInput
from .execution_contract import FIELDS, make_contract, valid_contract
from .schemas import StrictModel
from .services import DomainError, require_member

VERSION = "discovery-resume-1"
PAUSED = {"needs_attention", "cancelled"}
UNSETTLED = {"reserved", "unknown_outcome"}


class ResumeInput(StrictModel):
    request_id: str
    expected_revision: str = Field(min_length=1, max_length=40)
    additional_model_calls: int = Field(default=0, ge=0, le=64)
    additional_usd: float = Field(default=0, ge=0, le=100, allow_inf_nan=False)

    @field_validator("request_id")
    @classmethod
    def canonical_id(cls, value):
        if str(UUID(value)) != value:
            raise ValueError("canonical_request_id_required")
        return value


def limits(job):
    value = (job.result or {}).get("resume_limits", {})
    return {
        "max_model_calls": value.get("max_model_calls", job.request.get("max_model_calls")),
        "max_usd": value.get("max_usd", job.request.get("max_usd")),
    }


def budget_paused(job):
    return job.status == "awaiting_review" and any(
        item.get("counter_stop_reason") == "insufficient_calls_for_followup"
        and max((r["number"] for r in item.get("counter_rounds", [])), default=0)
        < job.request.get("max_rounds", 1)
        for item in job.result.get("opportunities", [])
    )


def _contract(session, settings, job):
    recorded = job.result.get("execution_contract")
    if not valid_contract(recorded):
        raise DomainError("resume_contract_unavailable", 409)
    current = make_contract(
        settings, job.project_id, DiscoveryInput.model_validate(job.request), job.result.get("intake"), session=session
    )
    if any(recorded[field] != current[field] for field in FIELDS):
        raise DomainError("resume_execution_conditions_changed", 409)
    return current


def _check_bindings(session, job):
    from .candidate_identity import candidate_identity

    for item in job.result.get("opportunities", []):
        candidate = session.get(Candidate, item["candidate_id"], populate_existing=True)
        if (
            not candidate
            or candidate.project_id != job.project_id
            or candidate.lifecycle != "active"
            or candidate_identity(candidate.content) != candidate_identity(item["candidate"])
        ):
            raise DomainError("resume_candidate_changed", 409)
    snapshot = job.result.get("recheck_snapshot")
    if snapshot:
        candidate = session.get(Candidate, snapshot["id"], populate_existing=True)
        if not candidate or digest(candidate.content) != snapshot["content_hash"]:
            raise DomainError("resume_candidate_changed", 409)
    for identifier, binding in job.result.get("resume_document_bindings", {}).items():
        document = session.get(Document, identifier, populate_existing=True)
        if (
            not document
            or document.project_id != job.project_id
            or binding
            != {
                "text_hash": document.text_hash,
                "parse_hash": document.parse_hash,
            }
        ):
            raise DomainError("resume_source_changed", 409)
        if document.text_hash and digest(document.text) != document.text_hash:
            raise DomainError("resume_source_changed", 409)


def check(session, settings, job):
    if job.status not in PAUSED and not budget_paused(job):
        raise DomainError("resume_task_not_paused", 409)
    if any(call.get("status") in UNSETTLED for call in job.calls or []):
        raise DomainError("resume_unsettled_calls", 409)
    if job.error in {"provider_cost_exceeded_reservation", "execution_contract_invalid"}:
        raise DomainError("resume_requires_manual_review", 409)
    _check_bindings(session, job)
    return _contract(session, settings, job)


def plan(session, settings, job):
    reason = None
    try:
        check(session, settings, job)
    except DomainError as error:
        reason = error.code
    except (OSError, ValueError, TypeError):
        reason = "resume_configuration_unavailable"
    return {
        "version": VERSION,
        "job_id": job.id,
        "project_id": job.project_id,
        "revision": job.sync_revision,
        "status": job.status,
        "stage": job.stage,
        "can_resume": reason is None,
        "blocked_reason": reason,
        "used_model_calls": len(job.calls or []),
        "used_and_reserved_usd": job.reserved_usd,
        **limits(job),
        "resume_count": len(job.result.get("resume_history", [])),
        "completed_stages": list(
            dict.fromkeys(
                event["message"] for event in job.events or [] if event.get("kind") == "stage_finished"
            )
        ),
    }


def resume(session, settings, project_id, job_id, actor_id, data):
    job = session.get(DiscoveryJob, job_id)
    if not job or job.project_id != project_id:
        raise DomainError("discovery_not_found", 404)
    budget.lock_row(session, job)
    require_member(session, project_id, actor_id, write=True)
    payload = data.model_dump(mode="json")
    history = job.result.get("resume_history", [])
    prior = next((row for row in history if row["request_id"] == data.request_id), None)
    if prior:
        if prior["actor_id"] != actor_id or prior["payload_hash"] != digest(payload):
            raise DomainError("resume_request_id_conflict", 409)
        session.rollback()
        return job
    if job.sync_revision != data.expected_revision:
        raise DomainError("resume_revision_changed", 409)
    contract = check(session, settings, job)
    soft_pause = budget_paused(job)
    before = limits(job)
    after = {
        "max_model_calls": None if before["max_model_calls"] is None else before["max_model_calls"] + data.additional_model_calls,
        "max_usd": None if before["max_usd"] is None else float(budget.money(before["max_usd"]) + budget.money(data.additional_usd)),
    }
    if (
        after["max_model_calls"] is not None and len(job.calls or []) >= after["max_model_calls"]
        and job.request.get("mode") == "discover"
        and "call_budget" in (job.error or "")
    ):
        raise DomainError("resume_call_limit_insufficient", 409)
    if (
        after["max_usd"] is not None and budget.money(job.reserved_usd or 0) >= budget.money(after["max_usd"])
        and job.error == "model_cost_budget_exhausted"
    ):
        raise DomainError("resume_cost_limit_insufficient", 409)
    record = {
        "request_id": data.request_id,
        "payload_hash": digest(payload),
        "actor_id": actor_id,
        "at": now(),
        "previous_status": job.status,
        "previous_error": job.error,
        "stage": job.stage,
        "limits_before": before,
        "limits_after": after,
        "used_model_calls": len(job.calls or []),
        "used_and_reserved_usd": job.reserved_usd,
        "previous_execution_contract": copy.deepcopy(job.result["execution_contract"]),
    }
    items = copy.deepcopy(job.result.get("opportunities", []))
    for item in items:
        if item.get("counter_stop_reason") == job.error or (
            soft_pause and item.get("counter_stop_reason") == "insufficient_calls_for_followup"
        ):
            item.pop("counter_stop_reason", None)
    job.result = {
        **job.result,
        "resume_version": VERSION,
        "resume_limits": after,
        "resume_history": [*history, record],
        "execution_contract": contract,
        "opportunities": items,
        "resume_restart_stages": ["countercheck", "finish"]
        if soft_pause
        else job.result.get("resume_restart_stages", []),
    }
    if soft_pause:
        job.stage = "countercheck"
    job.status, job.error, job.cancel_requested = "queued", None, False
    job.events = [*job.events, {"at": now(), "kind": "resume_requested", "message": job.stage}]
    job.updated_at = now()
    for candidate_id in job.result.get("candidate_ids", []):
        session.add(
            LedgerEvent(
                project_id=project_id,
                candidate_id=candidate_id,
                actor_id=actor_id,
                kind="discovery_resume_requested",
                payload={
                    "discovery_id": job.id,
                    **{k: v for k, v in record.items() if k != "previous_execution_contract"},
                },
            )
        )
    session.commit()
    return job
