"""Explicit user filters with per-document audit; never apply topic exclusions to counterevidence."""

import re
from datetime import date

from pydantic import Field, model_validator

from .schemas import StrictModel
from .source_identity import identifier_audit


class FocusFilter(StrictModel):
    require_any: list[str] = Field(default_factory=list, max_length=8)
    exclude_any: list[str] = Field(default_factory=list, max_length=8)
    full_text_only: bool = False

    @model_validator(mode="after")
    def validate_terms(self):
        for name in ("require_any", "exclude_any"):
            values = [v.strip() for v in getattr(self, name)]
            if any(not 2 <= len(v) <= 120 for v in values):
                raise ValueError("Scope terms must contain 2–120 characters")
            setattr(self, name, list(dict.fromkeys(values)))
        if {v.casefold() for v in self.require_any} & {v.casefold() for v in self.exclude_any}:
            raise ValueError("The same scope term cannot be required and excluded")
        return self


def date_bounds(request, stage):
    start = request.date_from
    if stage.startswith("counter:"):
        start = request.counter_date_from or min(date(1970, 1, 1), request.date_from)
    return start, request.date_to


def term_matches(doc, terms):
    hits = []
    for term in terms:
        escaped = re.escape(term)
        # Whole ASCII words, literal Chinese phrases; never treat user text as regex.
        if term[0].isascii() and term[0].isalnum():
            escaped = r"(?<![A-Za-z0-9_])" + escaped
        if term[-1].isascii() and term[-1].isalnum():
            escaped += r"(?![A-Za-z0-9_])"
        for field, text in (("title", doc.content["title"]), ("text", doc.text)):
            match = re.search(escaped, text, flags=re.IGNORECASE)
            if match:
                hits.append(
                    {
                        "term": term,
                        "field": field,
                        "start": match.start(),
                        "end": match.end(),
                        "quote": match.group(),
                    }
                )
                break
    return hits


def screen_documents(documents, request, stage):
    start, end = date_bounds(request, stage)
    counter = stage.startswith("counter:")
    records, accepted = [], []
    for doc in documents:
        reasons = []
        identity = identifier_audit(doc.content, getattr(doc, "external_id", None))
        if identity["status"] == "conflict":
            reasons.append("source_identity_conflict")
        published = doc.content.get("published_on")
        if not published:
            reasons.append("publication_date_unknown")
        elif not str(start) <= published <= str(end):
            reasons.append("outside_date_range")
        required_hits, excluded_hits = [], []
        if not counter:
            rule = request.focus_filter
            required_hits = term_matches(doc, rule.require_any)
            excluded_hits = term_matches(doc, rule.exclude_any)
            if rule.require_any and not required_hits:
                reasons.append("required_terms_not_observed")
            if excluded_hits:
                reasons.append("excluded_term_observed")
            if rule.full_text_only and doc.content.get("text_kind") != "full_text":
                reasons.append("full_text_required")
        if not reasons:
            accepted.append(doc)
        records.append(
            {
                "document_id": doc.id,
                "title": doc.content["title"],
                "parse_hash": doc.parse_hash,
                "published_on": published,
                "decision": "included" if not reasons else "held_aside",
                "reasons": reasons,
                "required_hits": required_hits,
                "excluded_hits": excluded_hits,
                **({"identity_check": identity} if identity["status"] == "conflict" else {}),
            }
        )
    return accepted, {
        "stage": stage,
        "date_from": str(start),
        "date_to": str(end),
        "focus_filter_applied": not counter,
        "records": records,
        "included_count": len(accepted),
        "held_aside_count": len(records) - len(accepted),
        "semantic_relevance_certified": False,
        "coverage": "Fetched scientific document versions only; not database-wide counts",
    }
