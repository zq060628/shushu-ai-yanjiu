"""Bind machine design checks to content; applicability is never scientific approval."""

from .dataset_sources import PROTOCOL
from .db import digest


def preserve_prerequisites(*groups):
    """Keep unresolved conditions verbatim within the existing 12-row contract.

    Model review cannot resolve execution conditions. Group overflow in the
    final row instead of dropping it; members explicitly revise resolved items.
    """
    values, seen = [], set()
    for group in groups:
        for value in group:
            key = value.strip()
            if key not in seen:
                values.append(value)
                seen.add(key)
    if len(values) <= 12:
        return values
    return [*values[:11], "其余待确认条件（逐项保留）：\n" + "\n".join(values[11:])]


def experiment_design_fingerprint(content):
    return digest(
        {
            "protocol": "experiment-design-basis-1",
            **{
                key: content.get(key)
                for key in ("claim", "facets", "hypothesis", "minimum_experiment", "experiment_plan")
            },
            "resource_budget": (content.get("experiment_resources") or {}).get("budget"),
        }
    )


def design_review_view(content):
    recorded = content.get("experiment_design_check")
    if not isinstance(recorded, dict):
        return None
    status = recorded.get("status")
    basis = recorded.get("basis_fingerprint")
    plan_hash = recorded.get("output_plan_hash")
    if (
        status == "stale"
        or (basis and basis != experiment_design_fingerprint(content))
        or (plan_hash and plan_hash != digest(content.get("experiment_plan")))
    ):
        state = "stale"
        message = "研究假设、实验方案或资源条件已经变化；旧模型校核仅供追溯，请重新核对当前方案。"
    elif status == "not_run_budget":
        state = "not_run"
        message = "本轮模型预算未覆盖实验方案校核；当前方案仍需人工核对。"
    elif not basis or status not in {"proposed_checked", "requires_method_review"}:
        state = "scope_unrecorded"
        message = "旧校核未绑定完整研究假设与资源条件，无法确认仍适用；请重新核对当前方案。"
    else:
        state = "current"
        message = (
            "模型校核对应当前候选内容；仍有方法问题待复核。"
            if status == "requires_method_review"
            else "模型校核对应当前候选内容；仅检查方案内部一致性，仍需独立方法与可行性审查。"
        )
    references = recorded.get("dataset_reference_check")
    reference_view = {}
    if references is not None:
        reference_current = (
            state != "stale"
            and references.get("protocol") == PROTOCOL
            and references.get("plan_hash") == digest(content.get("experiment_plan"))
        )
        reference_view["dataset_reference_check"] = {
            "status": "current" if reference_current else "stale",
            "entries": references.get("entries", []) if reference_current else [],
            "availability_verified": False,
        }
    return {
        "status": state,
        "recorded_status": recorded.get("previous_status", status),
        "applicable": state == "current",
        "scientifically_validated": False,
        "hypothesis_coverage": recorded.get("hypothesis_coverage", "unknown")
        if state == "current"
        else "unknown",
        "message": message,
        **reference_view,
    }


def invalidate_design_check(before, after):
    """The revision event preserves the original check and both content versions."""
    previous = before.get("experiment_design_check")
    if isinstance(previous, dict) and experiment_design_fingerprint(before) != experiment_design_fingerprint(
        after
    ):
        after["experiment_design_check"] = {
            **previous,
            "status": "stale",
            "previous_status": previous.get("previous_status", previous.get("status")),
            "invalidation_reason": "experiment_content_revised",
            "scientifically_validated": False,
        }
