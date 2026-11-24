"""Bounded local address leads and explicit member-selected address provenance."""

import re
from itertools import islice

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import case, func, or_, select

from .dataset_sources import text_addresses
from .db import Document

DOCUMENT_LIMIT = 20
TEXT_LIMIT = 100000
RESULT_LIMIT = 12


class DatasetSourceSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    dataset_index: int = Field(ge=0, le=3)
    document_id: str = Field(min_length=1, max_length=36)
    parse_hash: str = Field(min_length=1, max_length=64)
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    url: str = Field(min_length=1, max_length=1000)


def dataset_source_lookup(session, project_id, candidate_id, actor_id, expected_version, query):
    from .services import DomainError, candidate_for, require_member

    require_member(session, project_id, actor_id)
    candidate = candidate_for(session, project_id, candidate_id)
    if candidate.version != expected_version:
        raise DomainError("candidate_version_conflict", 409)
    query = query.strip()
    if not 2 <= len(query) <= 120:
        raise DomainError("dataset_source_query_invalid", 422)
    title = Document.content["title"].as_string()
    kind = Document.content["kind"].as_string()
    rows = session.execute(
        select(Document.id, Document.parse_hash, title.label("title"),
               kind.label("kind"),
               func.substr(Document.text, 1, TEXT_LIMIT + 1001).label("text"),
               func.length(Document.text).label("text_length"))
        .where(Document.project_id == project_id,
               or_(func.lower(Document.text).contains(query.lower(), autoescape=True),
                   func.lower(title).contains(query.lower(), autoescape=True)))
        .order_by(case((kind.in_(["paper", "technical_report"]), 0),
                       (kind.in_(["project_document", "repository", "web_page"]), 1), else_=2),
                  Document.imported_at.desc(), Document.id)
        .limit(DOCUMENT_LIMIT + 1)
    ).mappings().all()
    entries, passages, omitted_texts = [], [], 0
    for row in rows[:DOCUMENT_LIMIT]:
        text = row["text"]
        omitted_texts += row["text_length"] > TEXT_LIMIT
        title_match = bool(re.search(re.escape(query), row["title"] or "", re.I))
        matches = [match.span() for match in islice(
            re.finditer(re.escape(query), text[:TEXT_LIMIT], re.I), 100
        )]
        base = {"document_id": row["id"], "parse_hash": row["parse_hash"],
                "title": row["title"], "document_kind": row["kind"]}
        if matches and len(passages) < 5:
            start, end = max(0, matches[0][0] - 100), min(TEXT_LIMIT, matches[0][1] + 200)
            passages.append({**base, "start": start, "end": end, "quote": text[start:end]})
        count = 0
        for url, start, end in islice(text_addresses(text), 200):
            if end > TEXT_LIMIT or not (title_match or any(
                start - 600 <= right and left <= end + 600 for left, right in matches
            )):
                continue
            if len(entries) >= RESULT_LIMIT:
                break
            left, right = max(0, start - 100), min(len(text), end + 100)
            entries.append({**base, "url": url, "start": start, "end": end,
                            "context_start": left, "context_end": right,
                            "context_quote": text[left:right]})
            count += 1
            if count == 3:
                break
    return {
        "protocol": "local-dataset-source-leads-1", "project_id": project_id,
        "candidate_id": candidate_id, "candidate_version": expected_version, "query": query,
        "entries": entries, "passages": passages,
        "scope": {"matching_documents_lower_bound": len(rows),
                  "documents_examined": min(len(rows), DOCUMENT_LIMIT),
                  "document_limit": DOCUMENT_LIMIT, "text_limit_per_document": TEXT_LIMIT,
                  "mention_limit_per_document": 100, "address_limit_per_document": 200,
                  "document_limit_reached": len(rows) > DOCUMENT_LIMIT,
                  "documents_with_omitted_text": omitted_texts,
                  "result_limit_reached": len(entries) == RESULT_LIMIT},
        "availability_verified": False, "external_requests": 0, "model_calls": 0,
    }


def selected_source_evidence(session, project_id, plan, selections, previous):
    """Keep selected addresses only; never promote them to data access evidence."""
    from .services import DomainError

    if len({selection.dataset_index for selection in selections}) != len(selections):
        raise DomainError("dataset_source_evidence_invalid", 422)
    kept = {}
    for index, dataset in enumerate(plan.datasets):
        for record in previous:
            if (record.get("name") == dataset.name and record.get("url") == dataset.source_url
                    and dataset.source_url):
                kept[index] = {**record, "dataset_index": index}
                break
    for selection in selections:
        doc = session.get(Document, selection.document_id)
        if (selection.dataset_index >= len(plan.datasets) or doc is None
                or doc.project_id != project_id or doc.parse_hash != selection.parse_hash
                or plan.datasets[selection.dataset_index].source_url != selection.url
                or (selection.url, selection.start, selection.end) not in text_addresses(doc.text)):
            raise DomainError("dataset_source_evidence_invalid", 422)
        kept[selection.dataset_index] = {
            **selection.model_dump(), "name": plan.datasets[selection.dataset_index].name,
            "document_kind": doc.content["kind"], "quote": selection.url,
            "availability_verified": False,
        }
    return [kept[index] for index in sorted(kept)]


def source_evidence_view(content, documents):
    """Project saved provenance against the current parse without rewriting history."""
    by_id = {doc.id: doc for doc in documents}
    result = []
    for record in content.get("experiment_source_evidence", []):
        doc = by_id.get(record["document_id"])
        current = bool(doc and doc.parse_hash == record["parse_hash"]
                       and doc.text[record["start"]:record["end"]] == record["quote"])
        result.append({**record, "status": "current" if current else "stale",
                       "availability_verified": False})
    return result
