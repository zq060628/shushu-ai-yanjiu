"""Member-declared conditions and scoped replies; never model-confirmed facts."""

from typing import Literal

from pydantic import Field, StrictInt, model_validator

from .db import Actor, DiscoveryJob, digest, now
from .schemas import StrictModel


class ResearchConditions(StrictModel):
    domain: str = Field(default="", max_length=1000)
    data: str = Field(default="", max_length=2000)
    data_access: Literal["unknown", "available", "permission_needed"] = "unknown"
    equipment: str = Field(default="", max_length=1000)
    ram_gib: float | None = Field(default=None, ge=0, le=1000000, allow_inf_nan=False)
    gpu_memory_gib: float | None = Field(default=None, ge=0, le=1000000, allow_inf_nan=False)
    skills: str = Field(default="", max_length=1500)
    available_hours: float | None = Field(default=None, ge=0, le=100000, allow_inf_nan=False)
    experiment_budget_usd: float | None = Field(default=None, ge=0, le=1000000, allow_inf_nan=False)
    confirmed: bool = False

    @model_validator(mode="after")
    def declared_data(self):
        if self.data_access != "unknown" and not self.data:
            raise ValueError("Describe the data whose access is declared")
        return self


class ScopeAnswer(StrictModel):
    question_index: StrictInt = Field(ge=0, le=7)
    answer: str = Field(default="", max_length=1500)


class ScopeReply(StrictModel):
    source_job_id: str = Field(min_length=1, max_length=36)
    scope_fingerprint: str = Field(min_length=64, max_length=64)
    selected_branches: list[StrictInt] = Field(min_length=1, max_length=3)
    answers: list[ScopeAnswer] = Field(default_factory=list, max_length=8)


def model_context(snapshot):
    """Send research declarations, without the member's audit identity."""
    if not snapshot:
        return None
    return {
        key: snapshot.get(key)
        for key in ("declaration_status", "conditions", "scope_reply", "independently_verified", "note")
    }


def intake_snapshot(session, project_id, actor_id, request):
    from .services import DomainError

    conditions = request.conditions
    if conditions is not None and not conditions.confirmed:
        raise DomainError("research_conditions_unconfirmed", 422)
    reply = request.scope_reply
    resolved = None
    if reply:
        if conditions is None or not conditions.confirmed:
            raise DomainError("research_conditions_unconfirmed", 422)
        source = session.get(DiscoveryJob, reply.source_job_id)
        if source is None or source.project_id != project_id:
            raise DomainError("scope_source_not_found", 404)
        scope = source.result.get("scope")
        if not scope or digest(scope) != reply.scope_fingerprint:
            raise DomainError("scope_source_changed", 409)
        if source.status in {"queued", "running"}:
            raise DomainError("scope_source_still_running", 409)
        indices = reply.selected_branches
        question_indices = [a.question_index for a in reply.answers]
        questions = scope.get("unresolved_questions", [])
        if (
            len(set(indices)) != len(indices)
            or any(i < 0 or i >= len(scope["branches"]) for i in indices)
            or len(set(question_indices)) != len(question_indices)
            or any(i >= len(questions) for i in question_indices)
        ):
            raise DomainError("scope_reply_invalid_selection", 422)
        answers = {a.question_index: a.answer for a in reply.answers}
        resolved = {
            "source_job_id": source.id,
            "scope_fingerprint": reply.scope_fingerprint,
            "selected_branches": [scope["branches"][i] for i in indices],
            "answers": [
                {
                    "question": q,
                    "answer": answers.get(i, ""),
                    "status": "member_answered" if answers.get(i) else "unresolved",
                }
                for i, q in enumerate(questions)
            ],
            "assumptions_confirmed": False,
            "historical_run_changed": False,
        }
    actor = session.get(Actor, actor_id)
    return {
        "schema_version": "intake-1",
        "declaration_status": "member_confirmed" if conditions else "legacy_unspecified",
        "actor_id": actor_id,
        "actor_name": actor.name,
        "recorded_at": now(),
        "request_fingerprint": digest(request.model_dump(mode="json")),
        "conditions": conditions.model_dump() if conditions else None,
        "scope_reply": resolved,
        "independently_verified": False,
        "note": "Member declarations guide a new run; they do not verify data permissions, resource availability or model assumptions.",
    }
