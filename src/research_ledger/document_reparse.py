"""Reparse a captured PDF or HTML as an immutable version, without network I/O."""

import hashlib
import re
from pathlib import Path
from typing import Literal

from pypdf.errors import PyPdfError

from .acquisition import MAX_BYTES, parsed_document
from .db import Document, now
from .schemas import StrictModel
from .services import DomainError, import_document, require_member


class ReparseInput(StrictModel):
    max_text_characters: Literal[200000, 500000] | None = None


def read_snapshot(settings, provenance):
    sha = provenance.get("raw_sha256", "")
    if not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha):
        raise DomainError("raw_snapshot_unavailable", 409)
    path = Path(settings.snapshot_dir) / (sha + ".bin")
    if path.is_symlink() or not path.is_file():
        raise DomainError("raw_snapshot_unavailable", 409)
    if path.stat().st_size > MAX_BYTES:
        raise DomainError("document_size_limit", 422)
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != sha:
        raise DomainError("raw_snapshot_integrity_failed", 409)
    return raw


def reparse_source(session, settings, project_id, actor_id, document_id, data=None):
    require_member(session, project_id, actor_id, write=True)
    source = session.get(Document, document_id)
    if not source or source.project_id != project_id:
        raise DomainError("document_not_found", 404)
    provenance = source.content.get("provenance", {})
    previous_limit = provenance.get("text_limit", 200000)
    if previous_limit not in (200000, 500000):
        previous_limit = 200000
    text_limit = (data.max_text_characters if data else None) or previous_limit
    if text_limit < previous_limit:
        raise DomainError("cannot_reduce_saved_reading_limit", 409)
    raw = read_snapshot(settings, provenance)
    if raw.startswith(b"%PDF-"):
        content_type = "application/pdf"
    elif provenance.get("parser", "").startswith("html-text/") and re.search(
        rb"<(?:!doctype\s+html|html|article|section|div|p|h[1-6])\b", raw[:4096], re.I
    ):
        content_type = "text/html"
    else:
        raise DomainError("reparse_requires_supported_snapshot", 422)
    audit = {key: provenance[key] for key in ("raw_sha256", "retrieved_at", "bytes") if key in provenance}
    audit.update(reparsed_at=now(), reparsed_from_document_id=source.id)
    try:
        parsed, _ = parsed_document(
            source.content,
            raw,
            content_type,
            provenance.get("origin_url") or source.content["url"],
            audit,
            text_limit=text_limit,
        )
    except (ValueError, PyPdfError) as error:
        reason = str(error)
        if reason in {"pdf_parser_busy", "pdf_limits_unavailable"}:
            raise DomainError(reason, 503) from error
        if reason == "pdf_parse_timeout":
            raise DomainError(reason, 422) from error
        raise DomainError("saved_source_not_extractable", 422) from error
    result = import_document(session, project_id, parsed)
    session.commit()
    return result
