"""Expand: create a rebuildable directory projection; never rewrite document evidence."""

import sqlalchemy as sa
from alembic import op

revision = "1b8de5462a37"
down_revision = "0a7cd4351926"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "document_catalog",
        sa.Column("id", sa.String(36), sa.ForeignKey("documents.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("external_id", sa.String(500), nullable=False),
        sa.Column("version", sa.String(100), nullable=False),
        sa.Column("text_hash", sa.String(64), nullable=False),
        sa.Column("parse_hash", sa.String(64), nullable=False),
        sa.Column("imported_at", sa.String(40), nullable=False),
        sa.Column("content", sa.JSON(), nullable=False),
        sa.Column("projection_version", sa.String(30), nullable=False),
        sa.Column("source_content_hash", sa.String(64), nullable=False),
        sa.Column("metadata_hash", sa.String(64), nullable=False),
    )
    op.create_index("ix_document_catalog_order", "document_catalog", ["imported_at", "id"])


def downgrade():
    op.drop_table("document_catalog")
