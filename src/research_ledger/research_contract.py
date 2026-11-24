"""Research execution contracts and deterministic completeness gates, not novelty scores."""

import math
from typing import Literal
from unicodedata import category
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, model_validator

EXPERIMENT_COMPLETENESS_VERSION = "experiment-completeness-2"


def has_parameter_text(value):
    """Presence only, not scientific meaning; do not rewrite the saved text."""
    return isinstance(value, str) and any(
        not char.isspace() and category(char) not in {"Cc", "Cf"} for char in value
    )


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid")


class IntervalDecision(Contract):
    """Proposed interval decision logic, not a test of observed data or valid power."""

    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    goal: Literal["equivalence", "directional_effect", "noninferiority"]
    comparison: str = Field(min_length=3, max_length=800)
    effect_unit: str = Field(min_length=1, max_length=100)
    estimand: Literal["mean_difference", "median_difference"]
    independent_unit: str = Field(min_length=2, max_length=800)
    interval_method: Literal["paired_bootstrap", "stratified_paired_bootstrap", "cluster_bootstrap"]
    confidence_level: float = Field(default=0.95, gt=0.5, lt=1)
    bootstrap_resamples: int = Field(default=2000, ge=1000, le=100000)
    random_seed: int = Field(default=17, ge=0, le=2147483647)
    direction: Literal["higher", "lower"] = "higher"
    lower_margin: float | None = None
    upper_margin: float | None = None
    threshold: float | None = None

    @model_validator(mode="after")
    def bounds(self):
        if self.goal == "equivalence":
            if (
                self.lower_margin is None
                or self.upper_margin is None
                or not self.lower_margin < 0 < self.upper_margin
            ):
                raise ValueError("Equivalence margins must straddle zero in the declared effect unit")
            if self.threshold is not None:
                raise ValueError("Equivalence uses two margins, not a directional threshold")
        elif self.threshold is None or self.lower_margin is not None or self.upper_margin is not None:
            raise ValueError("Directional and noninferiority decisions require only a threshold")
        return self


def classify_interval(decision, low, high):
    """Classify a supplied interval under a proposed rule; never certify the interval."""
    if not math.isfinite(low) or not math.isfinite(high) or low > high:
        raise ValueError("invalid_interval")
    if decision.goal == "equivalence":
        if low > decision.lower_margin and high < decision.upper_margin:
            return "support"
        if high < decision.lower_margin or low > decision.upper_margin:
            return "refute"
    elif decision.direction == "higher":
        if low > decision.threshold:
            return "support"
        if high < decision.threshold:
            return "refute"
    else:
        if high < decision.threshold:
            return "support"
        if low > decision.threshold:
            return "refute"
    return "inconclusive"


def interval_decision_text(decision):
    """Use one validated rule for plan, primary metric and hypothesis failure text."""
    level = f"{100 * decision.confidence_level:g}%"
    unit = decision.effect_unit
    if decision.goal == "equivalence":
        lower, upper = f"{decision.lower_margin:g}", f"{decision.upper_margin:g}"
        support = f"主对比的{level}区间完全落在 ({lower}, {upper}) {unit}内，才支持预设等效性；区间包含0本身不妨碍等效性。"
        refute = f"主对比的{level}区间整体低于 {lower} {unit}或整体高于 {upper} {unit}，才否定预设等效性。"
        undecided = (
            "区间触及或跨越任一等效边界时判为不确定；不能把差异不显著当作等效，也不能把包含0一律判为不确定。"
        )
    else:
        threshold = f"{decision.threshold:g} {unit}"
        favorable, opposite = ("高于", "低于") if decision.direction == "higher" else ("低于", "高于")
        support = f"主对比的{level}区间整体{favorable}预设阈值 {threshold}，才支持该定向假设。"
        refute = f"主对比的{level}区间整体{opposite}预设阈值 {threshold}，才否定该定向假设。"
        undecided = f"区间触及或跨越阈值 {threshold}时判为不确定；不显著不能作为无效应或否定的证据。"
    statistic = "均值差" if decision.estimand == "mean_difference" else "中位数差"
    method = {
        "paired_bootstrap": "成对bootstrap",
        "stratified_paired_bootstrap": "分层成对bootstrap",
        "cluster_bootstrap": "聚类bootstrap",
    }[decision.interval_method]
    uncertainty = (
        f"以{decision.independent_unit}为独立重采样单位，使用{method}，保持配对/聚类与预先声明的数据集权重；"
        f"每次重新计算主对比的{statistic}，{decision.bootstrap_resamples}次重采样，随机种子{decision.random_seed}，形成{level}百分位区间。"
        "同一单位的重复运行先按预设规则汇总，不计为新增独立样本。方法适用性、稀疏或退化分布及统计功效仍需复核。"
    )
    return dict(
        support_rule=support,
        refute_rule=refute,
        inconclusive_rule=undecided,
        uncertainty=uncertainty,
        estimand=f"主对比：{decision.comparison}；估计量为{statistic}，单位为{unit}。",
    )


class ResearchBranch(Contract):
    question: str = Field(min_length=5, max_length=800)
    inclusion: str = Field(min_length=5, max_length=1200)
    exclusion: str = Field(min_length=5, max_length=1200)
    query: str = Field(min_length=3, max_length=500)


class ScopeContract(Contract):
    interpretation: str = Field(min_length=5, max_length=2000)
    branches: list[ResearchBranch] = Field(min_length=1, max_length=3)
    assumptions: list[str] = Field(default_factory=list, max_length=8)
    unresolved_questions: list[str] = Field(default_factory=list, max_length=8)
    confirmed_by_user: Literal[False] = False


class DatasetPlan(Contract):
    name: str = Field(min_length=2, max_length=300)
    source_url: str = Field(default="", max_length=1000)
    access: Literal["verified_in_sources", "user_provided", "unverified"] = "unverified"
    split: str = Field(default="", max_length=800)
    sampling: str = Field(default="", max_length=800)
    sample_size: int | None = Field(default=None, ge=1, le=100000000)
    access_document_id: str = Field(default="", max_length=100)
    access_quote: str = Field(default="", max_length=1200)


class MetricPlan(Contract):
    name: str = Field(min_length=2, max_length=300)
    definition: str = Field(min_length=5, max_length=1500)
    direction: Literal["higher", "lower", "target"]
    decision_rule: str = Field(min_length=5, max_length=1500)


class InferencePlan(Contract):
    """Explicit design questions; populated text is not scientific approval."""

    unit: str = Field(default="", max_length=1200)
    estimand: str = Field(default="", max_length=1500)
    reference_labels: str = Field(default="", max_length=1500)
    isolation: str = Field(default="", max_length=1500)
    uncertainty: str = Field(default="", max_length=1500)
    support_rule: str = Field(default="", max_length=1500)
    refute_rule: str = Field(default="", max_length=1500)
    inconclusive_rule: str = Field(default="", max_length=1500)
    sample_size_basis: str = Field(default="", max_length=1200)


class ExperimentPlan(Contract):
    datasets: list[DatasetPlan] = Field(default_factory=list, max_length=4)
    baselines: list[str] = Field(default_factory=list, max_length=6)
    intervention: str = Field(default="", max_length=1500)
    controlled_variables: list[str] = Field(default_factory=list, max_length=8)
    metrics: list[MetricPlan] = Field(default_factory=list, max_length=6)
    repeats: int | None = Field(default=None, ge=1, le=100)
    seed_policy: str = Field(default="", max_length=600)
    hardware: str = Field(default="", max_length=1000)
    resource_check: Literal["unknown", "fits_provided_constraints", "exceeds_constraints"] = "unknown"
    resource_reason: str = Field(default="", max_length=1500)
    max_runtime_hours: float | None = Field(default=None, gt=0, le=8760)
    steps: list[str] = Field(default_factory=list, max_length=12)
    stop_rule: str = Field(default="", max_length=1500)
    hypothesis_failure_condition: str = Field(default="", max_length=1500)
    unresolved_prerequisites: list[str] = Field(default_factory=list, max_length=12)
    inference: InferencePlan = Field(default_factory=InferencePlan)
    # A generated parameter choice is a proposed pilot design, never an observed result.
    design_status: Literal["proposed"] = "proposed"


def _usable_dataset_url(value):
    """Check the saved address without fetching it or certifying dataset access.

    Incomplete plans are intentionally saveable. Invalid old or new addresses
    must therefore become missing parameters rather than break read/export paths.
    urlsplit can raise for bracketed hosts and NFKC delimiters, and silently strips
    some control characters; accessing port performs its deferred validation.
    """
    if any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in value):
        return False
    try:
        parsed = urlsplit(value)
        _ = parsed.port
        return parsed.scheme in {"https", "http"} and bool(parsed.hostname)
    except ValueError:
        return False


def experiment_readiness(candidate):
    from .experiment_review import design_review_view
    from .experiment_revision import resource_assessment

    resources = resource_assessment(candidate)
    review = design_review_view(candidate)
    review_scope = {"design_review": review} if review is not None else {}
    data = candidate.get("experiment_plan")
    if not data:
        return {
            "status": "parameters_missing",
            "missing": ["experiment_plan"],
            "blockers": [],
            "scientifically_validated": False,
            "resources": resources,
            **review_scope,
        }
    plan = ExperimentPlan.model_validate(data)
    missing = [
        name for name in ("hypothesis", "minimum_experiment") if not has_parameter_text(candidate.get(name))
    ]
    for name, value in plan.inference.model_dump().items():
        if not has_parameter_text(value) or value.strip().casefold() in {
            "unknown",
            "unverified",
            "未报告",
            "待定",
            "待补充",
        }:
            missing.append("inference." + name)
    outcomes = [plan.inference.support_rule, plan.inference.refute_rule, plan.inference.inconclusive_rule]
    duplicate_outcomes = len({v.strip().casefold() for v in outcomes if v.strip()}) < len(
        [v for v in outcomes if v.strip()]
    )
    for name in (
        "datasets",
        "baselines",
        "intervention",
        "controlled_variables",
        "metrics",
        "repeats",
        "seed_policy",
        "hardware",
        "resource_reason",
        "max_runtime_hours",
        "steps",
        "stop_rule",
        "hypothesis_failure_condition",
    ):
        value = getattr(plan, name)
        if not (has_parameter_text(value) if isinstance(value, str) else value):
            missing.append(name)
    for name in ("baselines", "controlled_variables", "steps"):
        for index, value in enumerate(getattr(plan, name)):
            if not has_parameter_text(value):
                missing.append(f"{name}[{index}]")
    for i, dataset in enumerate(plan.datasets):
        for name in ("name", "source_url", "split", "sampling", "sample_size"):
            value = getattr(dataset, name)
            if not (has_parameter_text(value) if isinstance(value, str) else value):
                missing.append(f"datasets[{i}].{name}")
        if dataset.source_url and not _usable_dataset_url(dataset.source_url):
            missing.append(f"datasets[{i}].valid_source_url")
        if dataset.access == "verified_in_sources" and (
            not has_parameter_text(dataset.access_document_id) or not has_parameter_text(dataset.access_quote)
        ):
            missing.append(f"datasets[{i}].access_evidence")
    for index, metric in enumerate(plan.metrics):
        for name in ("name", "definition", "decision_rule"):
            if not has_parameter_text(getattr(metric, name)):
                missing.append(f"metrics[{index}].{name}")
    blockers = list(plan.unresolved_prerequisites)
    if duplicate_outcomes:
        blockers.append("experiment_outcomes_not_separated")
    if any(d.access == "unverified" for d in plan.datasets):
        blockers.append("dataset_access_unverified")
    if plan.resource_check != "fits_provided_constraints":
        blockers.append("resource_fit_" + plan.resource_check)
    if resources["status"] != "within_estimate":
        blockers.append("resource_budget_" + resources["status"])
    if plan.hypothesis_failure_condition.strip() == candidate.get("overturning_evidence", "").strip():
        blockers.append("novelty_and_effectiveness_refutation_not_separated")
    return {
        "status": "parameters_missing"
        if missing
        else "prerequisites_unresolved"
        if blockers
        else "ready_for_pilot_review",
        "missing": missing,
        "blockers": blockers,
        "scientifically_validated": False,
        "resources": resources,
        **review_scope,
    }
