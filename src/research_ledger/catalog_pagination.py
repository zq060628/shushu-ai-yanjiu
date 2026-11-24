"""Bounded catalogue pages. Search scope is complete; page bodies stay on detail routes."""

import json
from collections import Counter
from typing import Literal

from pydantic import BaseModel, ConfigDict
from sqlalchemy import func, select

from .catalog_projection_v1 import value_hash
from .catalog_storage import ensure_projection
from .db import DiscoveryJob, Document, DocumentCatalog
from .document_catalog import DocumentCatalogEntry, document_catalog
from .services import DomainError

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
    sqlite = session.get_bind().dialect.name == "sqlite"
    projection = (
        [func.json_extract(DocumentCatalog.content, *("$." + key for key in INDEX_FIELDS))]
        if sqlite
        else [DocumentCatalog.content[(key,)] for key in INDEX_FIELDS]
    )
    statement = (
        select(DocumentCatalog.id, DocumentCatalog.imported_at, DocumentCatalog.metadata_hash, *projection)
        .join(Document, Document.id == DocumentCatalog.id)
        .where(Document.project_id == project_id)
        .order_by(DocumentCatalog.imported_at, DocumentCatalog.id)
    )
    if scope_ids is not None:
        statement = statement.where(Document.id.in_(scope_ids))
    rows = []
    for row in session.execute(statement):
        metadata = json.loads(row[3]) if sqlite else list(row[3:])
        # Search strings have defined semantics; malformed legacy scalars remain
        # visible in detail but are not converted into imaginary title/date text.
        content = {
            key: value if isinstance(value, str) else ""
            for key, value in zip(INDEX_FIELDS, metadata, strict=True)
        }
        rows.append({"id": row[0], "imported_at": row[1], "metadata_hash": row[2], "content": content})
    return rows


def catalog_page(
    session,
    project_id,
    *,
    page=1,
    page_size=30,
    q="",
    source="all",
    discovery_id=None,
    expected_revision=None,
):
    if not 1 <= page_size <= 100 or page < 1 or source not in CatalogSource.__args__ or len(q) > 200:
        raise DomainError("catalog_page_invalid", 422)
    index = catalog_index(session, project_id, discovery_id)
    query = q.strip().lower()
    revision = catalog_revision(index, project_id, discovery_id, query, source)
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
            filtered.append(row["id"])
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
        scope_ids_revision=value_hash(sorted(row["id"] for row in index)),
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
