"""Opaque application-write revision for discovery cache invalidation."""

import sqlalchemy as sa
from alembic import op

revision = "0a7cd4351926"
down_revision = "f96bc3240815"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "discovery_jobs", sa.Column("sync_revision", sa.String(36), nullable=False, server_default="legacy")
    )


def downgrade():
    with op.batch_alter_table("discovery_jobs") as batch:
        batch.drop_column("sync_revision")
