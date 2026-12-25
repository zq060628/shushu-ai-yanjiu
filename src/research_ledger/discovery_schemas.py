from datetime import date
from typing import Literal
from uuid import UUID

from pydantic import Field, ValidationInfo, field_validator, model_serializer, model_validator

from .dataset_sources import validate_dataset_references
from .intake import ResearchConditions, ScopeReply
from .research_contract import ExperimentPlan, IntervalDecision, ScopeContract
from .research_map import MapQuote, WorkLink
from .schemas import CandidateInput, SourceName, StrictModel
from .scope_screening import FocusFilter

# The Synthesis schema with three fully populated opportunities does not fit in the
# default output cap at 6000 tokens. Truncation is a budget problem, so the runner may
# retry once up to this ceiling; it is still a hard ceiling, never unbounded.
MAX_LENGTH_RETRY_TOKENS = 16000
DEFAULT_MAX_OUTPUT_TOKENS = 6000
# Comprehensive synthesis includes a matrix, grounded candidates and operational
# experiments. Prefer more room upfront; admission may retain the original cap.
SYNTHESIS_MAX_OUTPUT_TOKENS = 12000


class ComparisonSelection(StrictModel):
    source_job_id: str = Field(min_length=36, max_length=36)
    expected_candidate_version: int = Field(ge=1)
    document_ids: list[str] = Field(min_length=1, max_length=12)
    plan_fingerprint: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")

    @field_validator("source_job_id")
    @classmethod
    def source_id(cls, value):
        if str(UUID(value)) != value:
            raise ValueError("canonical_source_job_id_required")
        return value

    @field_validator("document_ids")
    @classmethod
    def unique_ids(cls, values):
        if len(set(values)) != len(values) or any(str(UUID(v)) != v for v in values):
            raise ValueError("unique_canonical_document_ids_required")
        return values


class DiscoveryInput(StrictModel):
    question: str = Field(min_length=5, max_length=3000)
    keywords: list[str] = Field(default_factory=list, max_length=3)
    resources: str = Field(default="尚未明确；可行性保持未知", max_length=2000)
    conditions: ResearchConditions | None = None
    scope_reply: ScopeReply | None = None
    deliverable: str = Field(default="可验证的研究方向与最小实验", max_length=1000)
    date_from: date = date(2020, 1, 1)
    date_to: date = Field(default_factory=date.today)
    mode: Literal["collect", "discover"] = "collect"
    sources: list[SourceName] = Field(default_factory=lambda: ["local", "openalex", "github"])
    max_results: int = Field(default=8, ge=1, le=15)
    max_requests: int = Field(default=12, ge=1, le=120)
    max_papers: int = Field(default=16, ge=2, le=24)
    max_candidates: int = Field(default=3, ge=1, le=3)
    max_model_calls: int | None = Field(default=None, ge=1, le=16)
    max_usd: float | None = Field(default=None, gt=0, le=20)
    max_pages: int = Field(default=1, ge=1, le=5)
    read_full_text: bool = True
    fetch_local_full_text: bool = False
    # Accept old job snapshots without carrying their per-paper cap into a new run.
    max_full_texts: int | None = Field(default=None, exclude=True)
    inspect_repositories: bool = False
    max_repositories: int = Field(default=2, ge=0, le=6)
    citation_hops: int = Field(default=0, ge=0, le=2)
    max_citation_seeds: int = Field(default=2, ge=1, le=5)
    max_comparisons: int = Field(default=3, ge=1, le=12)
    max_rounds: int = Field(default=1, ge=1, le=3)
    recheck_candidate_id: str | None = None
    scope_notes: str = Field(default="", max_length=3000)
    focus_filter: FocusFilter = Field(default_factory=FocusFilter)
    counter_date_from: date | None = None
    analysis_strategy: Literal["countersearch", "single_pass_baseline", "selected_materials"] = (
        "countersearch"
    )
    comparison_reading: Literal["focused", "segmented"] = "focused"
    comparison_selection: ComparisonSelection | None = None

    @model_serializer(mode="wrap")
    def compatible_local_fetch(self, handler):
        payload = handler(self)
        if not self.fetch_local_full_text:
            payload.pop("fetch_local_full_text", None)
        if self.comparison_reading == "focused":
            payload.pop("comparison_reading", None)
        if self.comparison_selection is None:
            payload.pop("comparison_selection", None)
        return payload

    @model_validator(mode="after")
    def bounds(self):
        if self.analysis_strategy == "selected_materials":
            if (
                self.comparison_selection is None
                or self.mode != "discover"
                or not self.recheck_candidate_id
                or self.sources != ["local"]
                or self.max_rounds != 1
                or self.read_full_text
                or self.fetch_local_full_text
                or self.inspect_repositories
                or self.citation_hops != 0
                or self.scope_reply is not None
                or bool(self.keywords)
                or self.focus_filter != FocusFilter()
                or self.max_comparisons != len(self.comparison_selection.document_ids)
                or self.max_papers < len(self.comparison_selection.document_ids)
            ):
                raise ValueError("selected_materials_requires_fixed_local_candidate_comparison")
        elif self.comparison_selection is not None:
            raise ValueError("comparison_selection_requires_selected_materials_strategy")
        if self.comparison_reading == "segmented" and self.mode != "discover":
            raise ValueError("segmented_reading_requires_discover_mode")
        if self.fetch_local_full_text and (
            self.sources != ["local"] or not self.read_full_text
        ):
            raise ValueError("local_fulltext_requires_local_source_and_reading")
        if self.scope_reply and self.analysis_strategy == "single_pass_baseline":
            raise ValueError("Frozen baseline does not accept scope follow-up")
        if self.date_from > self.date_to:
            raise ValueError("Invalid date range")
        if self.counter_date_from and self.counter_date_from > self.date_to:
            raise ValueError("Countersearch start must not exceed the end date")
        if self.recheck_candidate_id and self.mode != "discover":
            raise ValueError("Candidate reassessment requires discover mode")
        if self.analysis_strategy == "single_pass_baseline" and (
            not self.recheck_candidate_id
            or self.mode != "discover"
            or not self.keywords
            or self.max_rounds != 1
        ):
            raise ValueError(
                "Single-pass baseline requires an existing candidate, fixed queries and one round"
            )
        if not self.sources or len(set(self.sources)) != len(self.sources):
            raise ValueError("Select unique nonempty sources")
        if any(not q.strip() or len(q) > 500 for q in self.keywords):
            raise ValueError("Each keyword query must contain 1–500 characters")
        return self


class SearchPlan(StrictModel):
    queries: list[str] = Field(min_length=1, max_length=3)
    rationale: str = Field(min_length=5, max_length=1500)
    scope: ScopeContract | None = None

    @model_validator(mode="after")
    def queries_valid(self):
        if any(not q.strip() or len(q) > 500 for q in self.queries):
            raise ValueError("Invalid query")
        return self


class ExperimentDesignReview(StrictModel):
    experiment_plan: ExperimentPlan
    primary_metric_index: int = Field(ge=0, le=5)
    decision: IntervalDecision | None = None
    hypothesis_coverage: Literal["complete", "partial", "unknown"] = "unknown"
    hypothesis_coverage_reason: str = Field(default="尚未明确方案是否检验完整研究假设。", max_length=1500)
    corrections: list[str] = Field(default_factory=list, max_length=8)
    unresolved_method_issues: list[str] = Field(default_factory=list, max_length=8)

    @model_validator(mode="after")
    def primary_metric(self):
        if self.primary_metric_index >= len(self.experiment_plan.metrics):
            raise ValueError("primary_metric_index must select an existing metric")
        if self.decision is None and not self.unresolved_method_issues:
            raise ValueError("An unsupported interval design must explain its unresolved method issues")
        if self.hypothesis_coverage == "complete" and len(self.hypothesis_coverage_reason.strip()) < 5:
            raise ValueError("Complete hypothesis coverage requires an explicit explanation")
        return self

    @model_validator(mode="after")
    def supplied_dataset_addresses(self, info: ValidationInfo):
        if info.context and "dataset_reference_catalog" in info.context:
            validate_dataset_references(self.experiment_plan, info.context["dataset_reference_catalog"])
        return self


class CounterFollowupPlan(StrictModel):
    queries: list[str] = Field(default_factory=list, max_length=2)
    rationale: str = Field(min_length=5, max_length=1800)

    @model_validator(mode="after")
    def queries_valid(self):
        if any(not q.strip() or len(q) > 500 for q in self.queries):
            raise ValueError("Invalid follow-up query")
        return self


class SourceQuote(StrictModel):
    document_id: str
    quote: str = Field(default="", max_length=1200)
    segment_id: str | None = None


class PriorArtLead(StrictModel):
    title: str = Field(min_length=10, max_length=500)
    document_id: str
    reason: str = Field(min_length=5, max_length=1000)


class PriorArtLeads(StrictModel):
    mechanism_query: str = Field(min_length=3, max_length=120)
    mechanism_query_reason: str = Field(min_length=5, max_length=800)
    leads: list[PriorArtLead] = Field(default_factory=list, max_length=2)

    @model_validator(mode="after")
    def short_mechanism_query(self):
        if not 2 <= len(self.mechanism_query.split()) <= 6:
            raise ValueError("mechanism_query must contain 2 to 6 words without stacked scenario qualifiers")
        return self


class WorkNote(StrictModel):
    document_id: str
    task: str = Field(max_length=1200)
    method: str = Field(max_length=1200)
    data: str = Field(max_length=1200)
    finding: str = Field(max_length=2000)
    limitation: str = Field(max_length=2000)
    quotes: list[SourceQuote] = Field(min_length=1, max_length=3)


class Theme(StrictModel):
    name: str = Field(min_length=2, max_length=150)
    description: str = Field(max_length=1200)
    document_ids: list[str] = Field(min_length=1, max_length=24)
    representative_document_id: str | None = None
    representative_reason: str = Field(default="", max_length=1000)
    representative_quotes: list[MapQuote] = Field(default_factory=list, max_length=2)


class Opportunity(StrictModel):
    candidate: CandidateInput
    why_this_matters: str = Field(min_length=5, max_length=2000)
    support: list[SourceQuote] = Field(min_length=1, max_length=4)
    counter_queries: list[str] = Field(min_length=1, max_length=2)
    feasibility: Literal["unknown", "plausible", "constrained"]
    feasibility_reason: str = Field(min_length=5, max_length=2000)
    gap_basis: Literal["explicit_limitation", "conflicting_results", "bounded_inference", "unverified"] = (
        "unverified"
    )
    gap_reasoning: str = Field(default="", max_length=2000)

    @model_validator(mode="after")
    def queries_valid(self):
        if any(not q.strip() or len(q) > 500 for q in self.counter_queries):
            raise ValueError("Invalid counter query")
        return self


class Synthesis(StrictModel):
    summary: str = Field(min_length=10, max_length=4000)
    work_notes: list[WorkNote] = Field(default_factory=list, max_length=24)
    themes: list[Theme] = Field(default_factory=list, max_length=8)
    work_links: list[WorkLink] = Field(default_factory=list, max_length=8)
    opportunities: list[Opportunity] = Field(default_factory=list, max_length=3)
    caveats: list[str] = Field(min_length=1, max_length=8)

    @model_validator(mode="after")
    def supplied_scientific_sources(self, info: ValidationInfo):
        """Validate provenance before any evidence writes or paid plan review.

        Context is supplied by the server, never by a model response. Do not
        fuzzy-match identifiers: a corrected response must pass the same check.
        """
        if not info.context or "scientific_document_ids" not in info.context:
            return self
        allowed = set(info.context["scientific_document_ids"])
        for note in self.work_notes:
            if note.document_id not in allowed or any(
                quote.document_id != note.document_id for quote in note.quotes
            ):
                raise ValueError("work_note_source_mismatch")
        for theme in self.themes:
            if any(document_id not in allowed for document_id in theme.document_ids):
                raise ValueError("unknown_theme_source")
        for opportunity in self.opportunities:
            if any(quote.document_id not in allowed for quote in opportunity.support):
                raise ValueError("unknown_opportunity_source")
            if "dataset_reference_catalog" in info.context:
                validate_dataset_references(
                    opportunity.candidate.experiment_plan, info.context["dataset_reference_catalog"]
                )
        return self
