"""Read accepted private request identities; absence is never proof of non-execution."""

import re
from typing import Literal

from . import assistant, idempotency
from .db import Candidate, DiscoveryJob, EvaluationBatch, Run
from .schemas import StrictModel
from .services import DomainError


class RequestReceipt(StrictModel):
    schema_version: Literal["request-receipt-1"] = "request-receipt-1"
    project_id: str
    actor_id: str
    endpoint: str
    key: str
    accepted: bool
    resource_id: str | None = None
    status: str | None = None


def receipt(session, project_id, actor_id, endpoint, key):
    if not re.fullmatch(
        r"discoveries|candidates|evaluations|assistant/turns|candidates/[^/]+/runs", endpoint
    ):
        raise DomainError("request_endpoint_invalid", 400)
    try:
        normalized = idempotency.normalize_key(key)
    except ValueError:
        raise DomainError("idempotency_key_invalid", 400) from None
    if not normalized:
        raise DomainError("idempotency_key_invalid", 400)
    value = dict(project_id=project_id, actor_id=actor_id, endpoint=endpoint, key=normalized, accepted=False)
    if endpoint == "assistant/turns":
        turn = assistant.owned(session, project_id, actor_id, normalized)
        if turn:
            value.update(accepted=True, resource_id=turn.request_id, status=turn.status)
    else:
        model = {"discoveries": DiscoveryJob, "candidates": Candidate, "evaluations": EvaluationBatch}.get(
            endpoint, Run
        )
        prior = idempotency.existing_record(session, project_id, f"{endpoint}:{actor_id}", normalized)
        if not prior:
            prior = idempotency.existing_record(session, project_id, endpoint, normalized)
        if prior and prior.actor_id == actor_id:
            resource = session.get(model, prior.resource_id)
            if (
                resource
                and resource.project_id == project_id
                and (model is not Run or resource.candidate_id == endpoint.split("/")[1])
            ):
                value.update(
                    accepted=True, resource_id=resource.id, status=getattr(resource, "status", "created")
                )
    return RequestReceipt(**value)
