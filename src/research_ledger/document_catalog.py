"""Read-only metadata projection. Source text and navigation stay on detail endpoints."""

import json

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select

from .catalog_projection_v1 import PROJECTION_VERSION
from .catalog_storage import ensure_projection
from .db import Document, DocumentCatalog

CONTENT_FIELDS = (
    "title",
    "url",
    "external_id",
    "version",
    "published_on",
    "kind",
    "text_kind",
    "license_note",
    "referenced_works",
    "reference_source",
    "doi",
    "arxiv_id",
    "authors",
    "full_text_url",
    "parent_external_id",
)
PROVENANCE_FIELDS = (
    "source",
    "parser",
    "retrieved_at",
    "raw_sha256",
    "text_extraction_incomplete",
    "text_truncated",
    "text_limit",
)
COVERAGE_FIELDS = ("status", "page_count", "pages_requiring_review", "locations_truncated", "ocr_performed")
ROW_FIELDS = ("id", "project_id", "external_id", "version", "text_hash", "parse_hash", "imported_at")
BOOLEAN_FIELDS = {"text_extraction_incomplete", "text_truncated", "locations_truncated", "ocr_performed"}


def metadata_value(key, value):
    # SQLite JSON extraction exposes JSON booleans as 0/1; PostgreSQL preserves bool.
    # Do not cast arbitrary imported provenance in SQL: malformed legacy values must
    # not make the entire catalogue fail before the reader can inspect the source.
    return bool(value) if key in BOOLEAN_FIELDS and type(value) is int and value in {0, 1} else value


class DocumentCatalogEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    project_id: str
    external_id: str
    version: str
    text_hash: str
    parse_hash: str
    imported_at: str
    content: dict
    # Derived on the API boundary, outside the immutable V1 metadata hash.
    identity_check: dict = Field(default_factory=dict)


def raw_document_catalog(session, project_id, *, document_ids=None):
    fields = (
        [("meta_" + key, (key,)) for key in CONTENT_FIELDS]
        + [("source_" + key, ("provenance", key)) for key in PROVENANCE_FIELDS]
        + [("coverage_" + key, ("provenance", "text_coverage", key)) for key in COVERAGE_FIELDS]
    )
    sqlite = session.get_bind().dialect.name == "sqlite"
    if sqlite:
        # One JSON parse per document, with all paths rooted in the stored value.
        # Chained extraction reparses the large provenance/navigation JSON for
        # each field. Multi-path json_extract returns a JSON array, preserving
        # arrays, null/missing values and JSON booleans without reading the body.
        paths = ["$" + "".join("." + json.dumps(key) for key in path) for _, path in fields]
        projection = [func.json_extract(Document.content, *paths).label("catalog_values")]
    else:
        projection = [Document.content[path].label(label) for label, path in fields]
    statement = (
        select(
            *(getattr(Document, key) for key in ROW_FIELDS),
            *projection,
        )
        .where(Document.project_id == project_id)
        .order_by(Document.imported_at, Document.id)
    )
    if document_ids is not None:
        statement = statement.where(Document.id.in_(document_ids))
    rows = []
    for values in session.execute(statement).mappings():
        if sqlite:
            metadata = json.loads(values["catalog_values"])
            # Scalar SQLite JSON_EXTRACT exposed booleans as integers in the
            # existing API. Retain that representation for untyped legacy
            # fields; metadata_value restores the declared boolean fields below.
            # Nested array/object booleans were already JSON and stay untouched.
            metadata = [int(value) if type(value) is bool else value for value in metadata]
            values = {**values, **dict(zip((label for label, _ in fields), metadata, strict=True))}
        content = {key: values["meta_" + key] for key in CONTENT_FIELDS}
        source = {
            key: metadata_value(key, values["source_" + key])
            for key in PROVENANCE_FIELDS
            if values["source_" + key] is not None
        }
        coverage = {
            key: metadata_value(key, values["coverage_" + key])
            for key in COVERAGE_FIELDS
            if values["coverage_" + key] is not None
        }
        if coverage:
            source["text_coverage"] = coverage
        content["provenance"] = source
        rows.append({**{key: values[key] for key in ROW_FIELDS}, "content": content})
    return rows


def document_catalog(session, project_id, *, document_ids=None):
    ensure_projection(session, project_id, document_ids)
    statement = (
        select(
            *(
                Document.project_id.label(key) if key == "project_id" else getattr(DocumentCatalog, key)
                for key in ROW_FIELDS
            ),
            DocumentCatalog.content,
        )
        .join(Document, Document.id == DocumentCatalog.id)
        .where(Document.project_id == project_id, DocumentCatalog.projection_version == PROJECTION_VERSION)
        .order_by(DocumentCatalog.imported_at, DocumentCatalog.id)
    )
    if document_ids is not None:
        statement = statement.where(DocumentCatalog.id.in_(document_ids))
    return [dict(row) for row in session.execute(statement).mappings()]
