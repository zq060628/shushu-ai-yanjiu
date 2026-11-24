"""Atomic derived catalogue writes and explicit incomplete-index detection."""

from sqlalchemy import or_, select

from .catalog_projection_v1 import PROJECTION_VERSION, ROW_FIELDS, index_values
from .db import Document, DocumentCatalog
from .services import DomainError


def write_projection(connection, document):
    row = {key: getattr(document, key) for key in (*ROW_FIELDS, "content")}
    values = index_values(row, connection.dialect.name)
    table = DocumentCatalog.__table__
    result = connection.execute(table.update().where(table.c.id == document.id).values(**values))
    if result.rowcount == 0:
        connection.execute(table.insert().values(**values))


def ensure_projection(session, project_id, document_ids=None):
    statement = (
        select(Document.id)
        .outerjoin(DocumentCatalog, DocumentCatalog.id == Document.id)
        .where(
            Document.project_id == project_id,
            or_(
                DocumentCatalog.id.is_(None),
                DocumentCatalog.projection_version != PROJECTION_VERSION,
                DocumentCatalog.text_hash != Document.text_hash,
                DocumentCatalog.parse_hash != Document.parse_hash,
                DocumentCatalog.external_id != Document.external_id,
                DocumentCatalog.version != Document.version,
            ),
        )
    )
    if document_ids is not None:
        statement = statement.where(Document.id.in_(document_ids))
    if session.scalar(statement.limit(1)) is not None:
        # Never reinterpret an absent projection as no documents / no prior work.
        raise DomainError("catalog_index_incomplete", 503)
