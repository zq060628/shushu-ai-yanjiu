"""Bounded catalogue pages. Search scope is complete; page bodies stay on detail routes."""

import json
from collections import Counter
from types import SimpleNamespace
from typing import Literal

from pydantic import BaseModel, ConfigDict
from sqlalchemy import func, select

from .catalog_projection_v1 import value_hash
from .catalog_storage import ensure_projection
from .db import DiscoveryJob, Document, DocumentCatalog
from .document_catalog import DocumentCatalogEntry, document_catalog
from .research_index import work_groups
from .services import DomainError
from .source_identity import identifier_audit

CatalogSource = Literal[
    "all",
    "paper",
    "full_text",
    "repository",
    "discussion",
    "project_document",
    "source_code",
    "web_page",
    "synthetic",
    "technical_report",
]
INDEX_FIELDS = ("title", "published_on", "url", "kind", "text_kind")


class CatalogPage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: Literal["document-catalog-page-2"] = "document-catalog-page-2"
    items: list[DocumentCatalogEntry]
    page: int
    page_size: int
    pages: int
    total: int
    scope_total: int
    scope_ids_revision: str
    revision: str
    kind_counts: dict[str, int]
    paper_year_counts: dict[str, int]


class DirectoryEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    imported_at: str
    metadata_hash: str
    content: dict[str, str]
    work_id: str | None = None


class CatalogDirectory(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: Literal["document-directory-1"] = "document-directory-1"
    metadata_scope: Literal["navigation_only"] = "navigation_only"
    revision: str
    scope_total: int
    # None means unchanged compared with the caller's complete cached directory;
    # it never means an empty library or absence of citation information.
    items: list[DirectoryEntry] | None


def catalog_revision(index, project_id, discovery_id=None, query="", source="all"):
    return value_hash(["document-catalog-page-2", project_id, discovery_id, query, source, index])


def catalog_directory(session, project_id, known_revision=None):
    index = catalog_index(session, project_id)
    revision = catalog_revision(index, project_id)
    return CatalogDirectory(
        revision=revision,
        scope_total=len(index),
        items=None if known_revision == revision else [DirectoryEntry(**row) for row in index],
    )


def catalog_index(session, project_id, discovery_id=None):
    scope_ids = None
    if discovery_id is not None:
        job = session.execute(
            select(DiscoveryJob.project_id, DiscoveryJob.result["document_ids"]).where(
                DiscoveryJob.id == discovery_id
            )
        ).first()
        if job is None or job[0] != project_id:
            raise DomainError("discovery_not_found", 404)
        scope_ids = [] if job[1] is None else job[1]
        if not isinstance(scope_ids, list) or not all(isinstance(item, str) for item in scope_ids):
            raise DomainError("catalog_scope_invalid", 422)
    ensure_projection(session, project_id, scope_ids)
    fields = (*INDEX_FIELDS, "doi", "arxiv_id", "full_text_url")
    sqlite = session.get_bind().dialect.name == "sqlite"
    projection = (
        [func.json_extract(DocumentCatalog.content, *("$." + key for key in fields))]
        if sqlite
        else [DocumentCatalog.content[(key,)] for key in fields]
    )
    statement = (
        select(DocumentCatalog.id, DocumentCatalog.imported_at, DocumentCatalog.metadata_hash, DocumentCatalog.external_id, *projection)
        .join(Document, Document.id == DocumentCatalog.id)
        .where(Document.project_id == project_id)
        .order_by(DocumentCatalog.imported_at, DocumentCatalog.id)
    )
    if scope_ids is not None:
        statement = statement.where(Document.id.in_(scope_ids))
    rows, papers = [], []
    for row in session.execute(statement):
        metadata = json.loads(row[4]) if sqlite else list(row[4:])
        # Search strings have defined semantics; malformed legacy scalars remain
        # visible in detail but are not converted into imaginary title/date text.
        content = {
            key: value if isinstance(value, str) else ""
            for key, value in zip(fields, metadata, strict=True)
        }
        item = {"id": row[0], "imported_at": row[1], "metadata_hash": row[2],
                "content": {key: content[key] for key in INDEX_FIELDS}}
        rows.append(item)
        if (content["kind"] in {"paper", "technical_report"}
                and content["text_kind"] in {"abstract", "full_text"}
                and identifier_audit(content, row[3])["status"] != "conflict"):
            papers.append(SimpleNamespace(id=row[0], external_id=row[3], content=content, item=item))
    # Only collapse the display. Each immutable record remains addressable by its original evidence ID.
    for group in work_groups(papers):
        if len(group) > 1:
            primary = max(group, key=lambda d: (d.content["text_kind"] == "full_text", d.item["imported_at"], d.id))
            for paper in group:
                paper.item["work_id"] = primary.id
    return rows


def catalog_page(
    session,
    project_id,
    *,
    page=1,
    page_size=30,
    q="",
    source="all",
    grouped=False,
    discovery_id=None,
    expected_revision=None,
):
    if not 1 <= page_size <= 100 or page < 1 or source not in CatalogSource.__args__ or len(q) > 200:
        raise DomainError("catalog_page_invalid", 422)
    index = catalog_index(session, project_id, discovery_id)
    query = q.strip().lower()
    revision = catalog_revision(index, project_id, discovery_id, query, source)
    if grouped:
        revision = value_hash([revision, "grouped"])
    if expected_revision is not None and expected_revision != revision:
        raise DomainError("catalog_scope_changed", 409)
    filtered = []
    for row in index:
        content = row["content"]
        kind_matches = (
            source == "all"
            or source == "full_text"
            and content["text_kind"] == "full_text"
            or source == "paper"
            and content["kind"] in {"paper", "technical_report"}
            or source not in {"paper", "full_text"}
            and content["kind"] == source
        )
        haystack = " ".join(content[key] for key in ("title", "published_on", "url")).lower()
        if kind_matches and query in haystack:
            filtered.append(row.get("work_id", row["id"]) if grouped else row["id"])
    scope_ids = sorted(row["id"] for row in index)
    if grouped:
        index = [row for row in index if row.get("work_id", row["id"]) == row["id"]]
        included = set(filtered)
        filtered = [row["id"] for row in index if row["id"] in included]
    total = len(filtered)
    pages = max(1, (total + page_size - 1) // page_size)
    page = min(page, pages)
    ids = filtered[(page - 1) * page_size : page * page_size]
    items = document_catalog(session, project_id, document_ids=ids) if ids else []
    indexed = {row["id"]: row["metadata_hash"] for row in index}
    if len(items) != len(ids) or any(value_hash(item) != indexed[item["id"]] for item in items):
        # Index and page SELECTs can observe different committed states. Never
        # return a changed/deleted source under the older revision or filter.
        raise DomainError("catalog_scope_changed", 409)
    return CatalogPage(
        scope_ids_revision=value_hash(scope_ids),
        items=items,
        page=page,
        page_size=page_size,
        pages=pages,
        total=total,
        scope_total=len(index),
        revision=revision,
        kind_counts=dict(Counter(row["content"]["kind"] or "unknown" for row in index)),
        paper_year_counts=dict(
            Counter(
                row["content"]["published_on"][:4] or "未知"
                for row in index
                if row["content"]["kind"] in {"paper", "technical_report"}
            )
        ),
    )
