"""Private assistant turns and identified model-cost records.

Revision ID: d74fa102e693
Revises: c63bd205e871
"""

import sqlalchemy as sa
from alembic import op

revision = "d74fa102e693"
down_revision = "c63bd205e871"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "assistant_turns",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("project_id", sa.String(36), sa.ForeignKey("projects.id"), nullable=False),
        sa.Column("actor_id", sa.String(36), sa.ForeignKey("actors.id"), nullable=False),
        sa.Column("request_id", sa.String(36), nullable=False),
        sa.Column("request_hash", sa.String(64), nullable=False),
        sa.Column("request", sa.JSON(), nullable=False),
        sa.Column("context", sa.JSON(), nullable=False),
        sa.Column("response", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(30), nullable=False),
        sa.Column("error", sa.String(100), nullable=True),
        sa.Column("calls", sa.JSON(), nullable=False),
        sa.Column("reserved_usd", sa.Float(), nullable=False),
        sa.Column("created_at", sa.String(40), nullable=False),
        sa.Column("updated_at", sa.String(40), nullable=False),
        sa.UniqueConstraint("project_id", "actor_id", "request_id"),
    )
    op.create_index("ix_assistant_turns_project_id", "assistant_turns", ["project_id"])
    op.create_index("ix_assistant_turns_actor_id", "assistant_turns", ["actor_id"])


def downgrade():
    op.drop_table("assistant_turns")
