"""Read-only metadata projection. Source text and navigation stay on detail endpoints."""

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from .catalog_projection_v1 import PROJECTION_VERSION, ROW_FIELDS
from .catalog_storage import ensure_projection
from .db import Document, DocumentCatalog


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
