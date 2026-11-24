"""Frozen directory projection V1, shared by migration and atomic ORM writes.

Once deployed, evolve through a new projection version and migration, not by
editing these compatibility rules. This is derived metadata, never a truth label.
"""

import hashlib
import json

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
PROJECTION_VERSION = "catalog-index-1"


def metadata_value(key, value):
    return bool(value) if key in BOOLEAN_FIELDS and type(value) is int and value in {0, 1} else value


def project_content(content, dialect):
    def object_value(value):
        return value if isinstance(value, dict) else {}

    def scalar(value):
        return int(value) if dialect == "sqlite" and type(value) is bool else value

    original = object_value(content)
    projected = {key: scalar(original.get(key)) for key in CONTENT_FIELDS}
    provenance = object_value(original.get("provenance"))
    source = {
        key: metadata_value(key, scalar(provenance[key]))
        for key in PROVENANCE_FIELDS
        if provenance.get(key) is not None
    }
    original_coverage = object_value(provenance.get("text_coverage"))
    coverage = {
        key: metadata_value(key, scalar(original_coverage[key]))
        for key in COVERAGE_FIELDS
        if original_coverage.get(key) is not None
    }
    if coverage:
        source["text_coverage"] = coverage
    projected["provenance"] = source
    return projected


def value_hash(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def index_values(row, dialect):
    content = project_content(row["content"], dialect)
    values = {key: row[key] for key in ROW_FIELDS if key != "project_id"}
    values.update(
        content=content,
        projection_version=PROJECTION_VERSION,
        source_content_hash=value_hash(row["content"]),
        metadata_hash=value_hash({**{key: row[key] for key in ROW_FIELDS}, "content": content}),
    )
    return values
