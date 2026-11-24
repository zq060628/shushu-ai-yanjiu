"""Bounded, passage-backed map proposals. They never certify scientific relations."""

from typing import Literal

from pydantic import Field
from sqlalchemy import select

from .db import Document, digest
from .research_index import evidence_catalog, locate_quote
from .schemas import StrictModel

PROTOCOL = "research-map-1"
SCIENTIFIC = {"paper", "technical_report"}
IMPLEMENTATIONS = {"repository", "project_document", "source_code"}


class MapQuote(StrictModel):
    document_id: str
    quote: str = Field(default="", max_length=1200)
    segment_id: str | None = None


class WorkLink(StrictModel):
    source_id: str
    target_id: str
    kind: Literal["extends", "improves", "challenges", "implements"]
    claim: str = Field(min_length=10, max_length=1000)
    qualification: str = Field(min_length=5, max_length=1000)
    quotes: list[MapQuote] = Field(min_length=2, max_length=4)


def snapshot(doc):
    return {
        "document_id": doc.id,
        "title": doc.content["title"],
        "url": doc.content["url"],
        "kind": doc.content["kind"],
        "text_kind": doc.content["text_kind"],
        "version": doc.version,
        "text_hash": doc.text_hash,
        "parse_hash": doc.parse_hash,
        "content_hash": digest(doc.content),
    }


def resolve_quote(quote, docs, windows):
    doc = docs.get(quote.document_id)
    if doc is None:
        raise ValueError("source_not_supplied")
    if digest(doc.text) != doc.text_hash:
        raise ValueError("source_integrity_failed")
    supplied = windows.get(doc.id, [])
    if quote.segment_id is not None:
        segment = next(
            (s for s in evidence_catalog(doc.text, supplied) if s["segment_id"] == quote.segment_id), None
        )
        if segment is None:
            raise ValueError("unknown_segment")
        start, end = segment["start"], segment["end"]
    else:
        try:
            start, end, _ = locate_quote(doc.text, quote.quote)
        except ValueError as error:
            raise ValueError("quote_missing_or_ambiguous") from error
    if not any(w["start"] <= start < end <= w["end"] for w in supplied):
        raise ValueError("quote_outside_supplied_window")
    return {
        "document_id": doc.id,
        "start": start,
        "end": end,
        "quote": doc.text[start:end],
        "text_hash": doc.text_hash,
        "parse_hash": doc.parse_hash,
    }


def freeze_map(synthesis, docs, windows, project_id):
    """Reject bad edges independently; no candidate, novelty or evidence-table side effects."""
    docs = {did: doc for did, doc in docs.items() if doc.project_id == project_id}
    relations, rejected, seen = [], [], set()
    for index, link in enumerate(synthesis.work_links):
        try:
            source, target = docs.get(link.source_id), docs.get(link.target_id)
            if source is None or target is None:
                raise ValueError("endpoint_not_supplied")
            if source.id == target.id:
                raise ValueError("self_relation")
            allowed = IMPLEMENTATIONS if link.kind == "implements" else SCIENTIFIC
            if source.content["kind"] not in allowed or target.content["kind"] not in SCIENTIFIC:
                raise ValueError("invalid_endpoint_kind")
            pair = {source.id, target.id}
            if {q.document_id for q in link.quotes} != pair:
                raise ValueError("both_endpoint_quotes_required")
            quotes = [resolve_quote(q, docs, windows) for q in link.quotes]
            key = (source.id, target.id, link.kind)
            if key in seen:
                raise ValueError("duplicate_relation")
            seen.add(key)
            payload = {
                "source_id": source.id,
                "target_id": target.id,
                "kind": link.kind,
                "claim": link.claim,
                "qualification": link.qualification,
                "quotes": quotes,
                "sources": [snapshot(source), snapshot(target)],
            }
            relations.append({**payload, "id": digest(payload)})
        except ValueError as error:
            rejected.append({"index": index, "reason": str(error)})
    representatives, rejected_representatives = [], []
    for index, theme in enumerate(synthesis.themes):
        did = theme.representative_document_id
        if did is None:
            continue
        try:
            doc = docs.get(did)
            if doc is None or did not in theme.document_ids or doc.content["kind"] not in SCIENTIFIC:
                raise ValueError("representative_outside_theme")
            if not theme.representative_reason or not theme.representative_quotes:
                raise ValueError("representative_reason_and_quotes_required")
            if any(q.document_id != did for q in theme.representative_quotes):
                raise ValueError("representative_quote_source_mismatch")
            payload = {
                "theme_index": index,
                "theme": theme.name,
                "document_id": did,
                "reason": theme.representative_reason,
                "quotes": [resolve_quote(q, docs, windows) for q in theme.representative_quotes],
                "sources": [snapshot(doc)],
            }
            representatives.append({**payload, "id": digest(payload)})
        except ValueError as error:
            rejected_representatives.append({"theme_index": index, "reason": str(error)})
    return {
        "protocol": PROTOCOL,
        "relations": relations,
        "representatives": representatives,
        "rejected_relations": rejected,
        "rejected_representatives": rejected_representatives,
        "semantic_status": "requires_independent_review",
        "code_execution_verified": False,
        "scientific_validation": False,
    }


def inspect_map(session, job):
    """Read-time integrity checks preserve the original immutable run snapshot."""
    frozen = job.result.get("research_map")
    if not frozen:
        return {"status": "not_recorded", "relations": [], "representatives": []}
    rows = [*frozen.get("relations", []), *frozen.get("representatives", [])]
    ids = {s["document_id"] for row in rows for s in row.get("sources", [])}
    docs = {
        doc.id: doc
        for doc in session.scalars(
            select(Document).where(Document.project_id == job.project_id, Document.id.in_(ids))
        )
    }
    actual = {did: snapshot(doc) for did, doc in docs.items() if digest(doc.text) == doc.text_hash}

    def inspect(row):
        valid = digest({k: v for k, v in row.items() if k != "id"}) == row.get("id")
        valid = (
            valid
            and bool(row.get("sources"))
            and all(actual.get(s["document_id"]) == s for s in row.get("sources", []))
        )
        return {**row, "integrity": "verified" if valid else "invalid", "review_status": "unreviewed"}

    return {
        **frozen,
        "status": "available" if frozen.get("protocol") == PROTOCOL else "unsupported_protocol",
        "relations": [inspect(row) for row in frozen.get("relations", [])],
        "representatives": [inspect(row) for row in frozen.get("representatives", [])],
    }
