"""Conservative policy. Quote integrity is separate from scientific entailment."""

from .schemas import PairwiseComparison

INDEPENDENT_COMPARISON_VERSION = "latest-comparison-review-1"


def latest_comparisons(comparisons):
    """Choose one current comparison per candidate/document, retaining history."""
    latest = {}
    for row in sorted(comparisons, key=lambda row: (row.created_at, row.id)):
        latest[(row.candidate_id, row.document_id)] = row
    return list(latest.values())


def verify_quote(text: str, start: int, end: int, quote: str) -> bool:
    return 0 <= start < end <= len(text) and text[start:end] == quote


def aggregate(comparisons: list[PairwiseComparison], *, complete: bool) -> str:
    all_verdicts = [[v["verdict"] for v in c.facets.model_dump().values()] for c in comparisons]
    # One work must cover the full claim. A mosaic of unrelated papers is not a refutation.
    if any(all(v == "supported" for v in row) for row in all_verdicts):
        return "contradicted"
    if any("supported" in row for row in all_verdicts):
        return "partial_overlap"
    # No-hit, different examples, and incomplete coverage do not prove novelty.
    return "insufficient"
