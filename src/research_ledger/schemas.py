from datetime import date
from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, model_serializer, model_validator
from pydantic_core import PydanticCustomError

from .research_contract import ExperimentPlan

SourceName = Literal["local", "openalex", "semantic_scholar", "arxiv", "crossref", "dblp", "openreview",
                     "github", "github_issues", "web"]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class GapType(StrEnum):
    method_failure = "method_failure"
    assumption_gap = "assumption_gap"
    mechanism_gap = "mechanism_gap"
    generalization_gap = "generalization_gap"
    cross_domain_transfer = "cross_domain_transfer"
    coverage_gap = "coverage_gap"
    evaluation_gap = "evaluation_gap"
    contradictory_findings = "contradictory_findings"
    untested_combination = "untested_combination"
    unacceptable_cost = "unacceptable_cost"


GAP_LABELS = {
    GapType.method_failure: "方法局限", GapType.assumption_gap: "假设局限",
    GapType.contradictory_findings: "研究矛盾", GapType.mechanism_gap: "机制缺失",
    GapType.evaluation_gap: "评测缺失", GapType.generalization_gap: "泛化缺失",
    GapType.cross_domain_transfer: "跨领域迁移",
}


class Facets(StrictModel):
    task: str = Field(min_length=1, max_length=1500)
    population_data: str = Field(min_length=1, max_length=1500)
    setting: str = Field(min_length=1, max_length=1500)
    core_mechanism: str = Field(min_length=1, max_length=1500)
    constraints: str = Field(min_length=1, max_length=1500)
    target_outcome: str = Field(min_length=1, max_length=1500)


class CandidateInput(StrictModel):
    title: str = Field(min_length=3, max_length=300)
    gap_type: GapType
    claim: str = Field(min_length=10, max_length=5000)
    facets: Facets
    hypothesis: str = Field(default="", max_length=3000)
    minimum_experiment: str = Field(default="", max_length=3000)
    overturning_evidence: str = Field(min_length=5, max_length=3000)
    experiment_plan: ExperimentPlan | None = None


class ProjectInput(StrictModel):
    name: str = Field(min_length=2, max_length=200)
    description: str = Field(default="", max_length=3000)
    allow_external_queries: bool = True
    allow_model_egress: bool = True


class SemanticScholarCursor(StrictModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)
    mode: Literal["bulk_boolean", "relevance_keywords"]
    query_hash: str = Field(pattern=r"^[a-f0-9]{64}$")
    page: int = Field(ge=2, le=1000000)
    token: str | None = Field(default=None, min_length=1, max_length=8000)
    offset: int | None = Field(default=None, ge=1, le=999)

    @model_validator(mode="after")
    def matching_cursor_kind(self):
        if self.mode == "bulk_boolean":
            if self.token is None or self.offset is not None:
                raise ValueError("bulk_cursor_requires_token_only")
        elif self.offset is None or self.token is not None:
            raise ValueError("relevance_cursor_requires_offset_only")
        return self


class Protocol(StrictModel):
    version: Literal["0.1"] = "0.1"
    mode: Literal["offline", "online"] = "offline"
    sources: list[SourceName] = Field(default_factory=lambda: ["local"])
    page: int = Field(default=1, ge=1, le=10)
    queries: list[str] = Field(min_length=1, max_length=6)
    date_from: date
    date_to: date
    max_results_per_query: int = Field(default=10, ge=1, le=25)
    max_requests: int = Field(default=6, ge=1, le=36)
    max_documents: int = Field(default=12, ge=1, le=50)
    use_model: bool = False
    max_model_calls: int = Field(default=3, ge=1, le=10)
    max_model_output_tokens: int = Field(default=2000, ge=500, le=4000)
    max_model_usd: float | None = Field(default=0, ge=0, le=100)
    # V0.1 supports one bounded round; later versions can add candidate/global rounds separately.
    max_rounds: Literal[1] = 1
    semantic_scholar_cursor: SemanticScholarCursor | None = None
    semantic_scholar_plain_text: bool = False

    @model_serializer(mode="wrap")
    def source_defaults_compatible(self, handler):
        # New no-op defaults must not change old accepted intent fingerprints.
        # Effective source choices/cursors remain serialized and replay-bound.
        payload = handler(self)
        if self.semantic_scholar_cursor is None:
            payload.pop("semantic_scholar_cursor", None)
        if not self.semantic_scholar_plain_text:
            payload.pop("semantic_scholar_plain_text", None)
        return payload

    @model_validator(mode="after")
    def validate_protocol(self):
        if self.date_from > self.date_to:
            raise ValueError("date_from must not exceed date_to")
        if self.semantic_scholar_cursor and (
            "semantic_scholar" not in self.sources or len(self.queries) != 1
        ):
            raise ValueError("semantic_cursor_requires_one_query_and_source")
        if not self.sources or len(set(self.sources)) != len(self.sources):
            raise ValueError("sources must be nonempty and unique")
        if any(not q.strip() or len(q) > 500 for q in self.queries):
            raise ValueError("queries must contain 1–500 characters")
        if self.mode == "offline" and self.sources != ["local"]:
            raise ValueError("offline protocol supports only the local source")
        if self.mode == "online" and not any(s != "local" for s in self.sources):
            raise ValueError("online protocol must include an external source")
        if self.use_model and self.max_model_usd == 0:
            raise ValueError("model-enabled runs require an explicit positive USD cap")
        return self


class RunInput(StrictModel):
    protocol: Protocol


class DocumentInput(StrictModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)
    title: str = Field(min_length=1, max_length=1000)
    url: HttpUrl | Annotated[str, Field(pattern=r"^urn:sha256:[0-9a-f]{64}$")]
    external_id: str = Field(min_length=1, max_length=500)
    version: str = Field(default="unspecified", min_length=1, max_length=100)
    published_on: date | None = None
    kind: Literal[
        "paper",
        "technical_report",
        "repository",
        "discussion",
        "project_document",
        "source_code",
        "web_page",
        "synthetic",
    ] = "paper"
    text: str = Field(min_length=1, max_length=500000)
    text_kind: Literal["full_text", "abstract", "readme", "manual_excerpt", "synthetic"] = "manual_excerpt"
    license_note: str = Field(min_length=1, max_length=1000)
    # None means citation metadata was not collected; [] means a recorded empty list.
    referenced_works: list[str] | None = Field(default=None, max_length=5000)
    reference_source: HttpUrl | None = None
    doi: str | None = Field(default=None, max_length=500)
    arxiv_id: str | None = Field(default=None, max_length=100)
    authors: list[str] = Field(default_factory=list, max_length=200)
    full_text_url: HttpUrl | None = None
    parent_external_id: str | None = Field(default=None, max_length=500)
    provenance: dict = Field(default_factory=dict)
    segments: list[dict] = Field(default_factory=list, max_length=5000)

    @model_validator(mode="after")
    def references_have_provenance(self):
        if self.referenced_works is not None:
            if self.reference_source is None:
                raise ValueError("Citation metadata requires its source URL")
            if any(
                not ref.startswith("https://openalex.org/W") or not ref[22:].isdigit()
                for ref in self.referenced_works
            ):
                raise ValueError("Expected canonical OpenAlex work identifiers")
        return self


class EvidenceInput(StrictModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)
    document_id: str
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    quote: str = Field(min_length=1, max_length=4000)


class FacetVerdict(StrictModel):
    verdict: Literal["supported", "different", "unknown"]
    evidence_ids: list[str] = Field(default_factory=list, max_length=10)
    reasoning: str = Field(default="", max_length=1200)

    @model_validator(mode="after")
    def require_evidence(self):
        if self.verdict != "unknown" and not self.evidence_ids:
            raise PydanticCustomError(
                "facet_evidence_required", "supported/different facets require verified evidence"
            )
        return self


class ComparisonFacets(StrictModel):
    task: FacetVerdict
    population_data: FacetVerdict
    setting: FacetVerdict
    core_mechanism: FacetVerdict
    constraints: FacetVerdict
    target_outcome: FacetVerdict


class PairwiseComparison(StrictModel):
    document_id: str
    facets: ComparisonFacets
    rationale: str = Field(min_length=5, max_length=5000)


class VerificationApproval(StrictModel):
    job_id: str = Field(min_length=36, max_length=36)
    comparison_id: str = Field(min_length=36, max_length=36)
    claims: list[Literal["P1", "P2"]] = Field(min_length=1, max_length=2)
    reason: str = Field(min_length=5, max_length=1500)

    @model_validator(mode="after")
    def core_review(self):
        if len(set(self.claims)) != len(self.claims):
            raise ValueError("duplicate_review_claim")
        return self


class ReviewInput(StrictModel):
    expected_candidate_version: int = Field(ge=1)
    comparison: PairwiseComparison
    verification: VerificationApproval | None = None


class MembershipInput(StrictModel):
    actor_id: str
    role: Literal["owner", "reviewer", "viewer"]
