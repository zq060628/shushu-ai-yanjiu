"""Add bounded research discovery jobs.

Revision ID: 7f125bc830de
Revises: 33834133bf0c
"""

import sqlalchemy as sa
from alembic import op

revision = "7f125bc830de"
down_revision = "33834133bf0c"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "discovery_jobs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("project_id", sa.String(36), sa.ForeignKey("projects.id"), nullable=False),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("actors.id"), nullable=False),
        sa.Column("request", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(30), nullable=False),
        sa.Column("stage", sa.String(30), nullable=False),
        sa.Column("result", sa.JSON(), nullable=False),
        sa.Column("events", sa.JSON(), nullable=False),
        sa.Column("calls", sa.JSON(), nullable=False),
        sa.Column("attempts", sa.JSON(), nullable=False),
        sa.Column("reserved_usd", sa.Float(), nullable=False),
        sa.Column("cancel_requested", sa.Boolean(), nullable=False),
        sa.Column("error", sa.String(150)),
        sa.Column("created_at", sa.String(40), nullable=False),
        sa.Column("updated_at", sa.String(40), nullable=False),
    )
    op.create_index("ix_discovery_jobs_project_id", "discovery_jobs", ["project_id"])
    op.create_index("ix_discovery_jobs_status", "discovery_jobs", ["status"])


def downgrade():
    op.drop_table("discovery_jobs")
