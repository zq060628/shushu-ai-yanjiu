"""SQL adaptation of ResearchStudio Idea-Spark's prepare, record, receipt_valid
and pending checks (2606133f, MIT). See RESEARCH_PLANNING_LICENSES.txt.
Fingerprints bind versions and scope. They never establish scientific validity.
"""
from typing import Literal

from .db import digest, uid
from .schemas import StrictModel
from .services import DomainError


SPEC_FIELDS = ("target", "goal", "use", "limits", "stop_when", "plan")


class Delivery(StrictModel):
    contract_version: int
    role: Literal["survey", "retrieval", "identification", "verification", "review"]
    deliverable: str
    spec_hash: str
    inputs_sha256: dict[str, str]
    outputs_sha256: dict[str, str]
    model_calls: int
    actual_usd: float | None
    search_requests: int
    supplements: list[dict]
    next_check: dict | None = None


def input_hashes(row, role):
    ctx = row.context
    return {"request": digest(row.request), "task": digest(ctx[role]),
            "scope": digest([row.project_id, row.actor_id, ctx["workspace_id"], ctx["node"],
                             ctx["decisions"], ctx["model_profile"], ctx["allow_external_queries"], ctx["local_only"]])}


def prepare(row, role):
    """Freeze the actual backend assignment, including the permitted source versions."""
    ctx = row.context
    decision, step = ctx["decision"], ctx[role]
    product = role
    if role == "identification" and step.get("cross"):
        product = step["cross"]
    elif role == "retrieval":
        product = step["request"]["deliverable"]
    elif role == "survey":
        product = step.get("stage", "full")
    elif role == "verification":
        product = "formal" if step["formal"] else "initial"
    spec = {k: decision[k] for k in SPEC_FIELDS}
    spec.update(role=role, deliverable=product, parent=row.request_id, receipt=step["id"])
    request = {"spec": spec, "inputs_sha256": input_hashes(row, role),
               "call_start": len(row.calls) if role == "identification" and ctx.get("survey") else 0}
    row.context = {**ctx, "assignments": {**ctx.get("assignments", {}), role: request}}


def inputs_current(row, role):
    assignment = row.context["assignments"][role]
    return (assignment["inputs_sha256"] == input_hashes(row, role)
            and all(row.context["decision"][k] == assignment["spec"][k]
                    for k in SPEC_FIELDS))


def check_inputs(row, role):
    if not inputs_current(row, role):
        raise DomainError("idea_receipt_mismatch", 409)


def output_hashes(row, role, receipt):
    data = row.response
    output = data.get(role) or {}
    hashes = {"receipt": digest({k: v for k, v in receipt.items() if k != "delivery"}),
              role: digest(output), "evidence": digest(output.get("matrix_evidence", data.get("evidence", [])))}
    if role in {"survey", "retrieval"}:
        for key in ("matrix_source", "survey_papers", "temporary_papers", "retrieval_key"):
            if key in data:
                hashes[key] = digest(data[key])
    if role == "identification":
        hashes["proof"] = digest(data.get("identification_input"))
    return hashes


def record(row, role, job=None):
    """Commit alongside the existing receipt. Only the worker can report actual usage."""
    check_inputs(row, role)
    request = row.context["assignments"][role]
    receipt = row.response["receipt"]
    spec = request["spec"]
    if any(receipt[k] != spec[k] for k in ("parent", "receipt", "target")):
        raise DomainError("idea_receipt_mismatch", 409)
    result = row.response.get(role) or {}
    calls = row.calls[request["call_start"]:]
    searches = 0
    if job:
        calls = [*calls, *job.calls]
        searches = sum(a.get("request_sent", False) for a in job.attempts)
    elif role == "retrieval":
        searches = result.get("new_requests", row.response.get("stopped_requests", 0))
    elif role == "survey":
        searches = sum(a["request_sent"] for a in result.get("attempts", [])[result.get("reused_attempts", 0):])
    calls = [c for c in calls if not c.get("not_sent")]
    supplements = [{k: h[k] for k in ("receipt", "parent", "return_to", "question", "status", "evidence",
                                      "claim_id", "facet", "clue_key", "condition_index", "variable", "record_uuid") if k in h}
                   for h in result.get("handoffs", []) if h.get("deliverable") == "evidence" and h["parent"] == spec["receipt"]]
    delivery = Delivery(contract_version=1, role=role, deliverable=spec["deliverable"],
                        spec_hash=digest(spec), inputs_sha256=request["inputs_sha256"],
                        outputs_sha256=output_hashes(row, role, receipt), model_calls=len(calls),
                        actual_usd=sum(c["actual_usd"] for c in calls) if all(c.get("actual_usd") is not None for c in calls) else None,
                        search_requests=searches, supplements=supplements, next_check=result.get("need"))
    row.response = {**row.response, "receipt": {**receipt, "delivery": delivery.model_dump()}}


def receipt_valid(row, *, matrix=False):
    key = "matrix_receipt" if matrix and "matrix_receipt" in row.response else "receipt"
    receipt = row.response.get(key) or {}
    delivery = receipt.get("delivery")
    assignments = row.context.get("assignments", {})
    if not assignments and not delivery:
        # Existing conversations still go through the original document and revision checks.
        return True
    if not delivery or delivery.get("contract_version") != 1:
        return False
    role = delivery["role"]
    request = assignments.get(role)
    return bool(request and receipt["parent"] == row.request_id and receipt["receipt"] == row.context[role]["id"]
                and delivery["spec_hash"] == digest(request["spec"])
                and delivery["inputs_sha256"] == request["inputs_sha256"] == input_hashes(row, role)
                and delivery["outputs_sha256"] == output_hashes(row, role, receipt))


def require_current(row, *, matrix=False):
    if not receipt_valid(row, matrix=matrix):
        raise DomainError("idea_receipt_mismatch", 409)


def supplement(row, return_to, doc, question, **condition):
    """Bind one supplementary read to its original version, question and caller."""
    role = {"identify": "identification", "verify": "verification"}[return_to]
    check_inputs(row, role)
    step = row.context[role]
    allowed = step["allow_supplement"] if return_to == "identify" else step["supplement"]
    if not allowed or "no_search" in row.context["decision"]["limits"]:
        raise DomainError("idea_verification_scope", 409)
    bound = next((b for b in step["source"]["bindings"] if b["id"] == doc.id), None)
    if not bound or any(bound[k] != getattr(doc, k) for k in ("version", "text_hash", "parse_hash")):
        raise DomainError("idea_material_changed", 409)
    return {"receipt": uid(), "parent": step["id"], "target": row.context["decision"]["target"],
            "role": "retrieve", "deliverable": "evidence", "return_to": return_to,
            "use": [doc.id], "document_id": doc.id, "version": bound["version"], "question": question,
            "stop_when": "只核对原条件或读完授权片段，未核实即停。", **condition}
