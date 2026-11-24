"""Append-only, version-specific bibliographic review."""

import sqlalchemy as sa
from alembic import op

revision = "951a284f50cd"
down_revision = "82cd70a8f114"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "work_relations",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("project_id", sa.String(36), sa.ForeignKey("projects.id"), nullable=False),
        sa.Column("left_id", sa.String(36), sa.ForeignKey("documents.id"), nullable=False),
        sa.Column("right_id", sa.String(36), sa.ForeignKey("documents.id"), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("actor_id", sa.String(36), sa.ForeignKey("actors.id"), nullable=False),
        sa.Column("decision", sa.String(30), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        sa.Column("differences", sa.Text(), nullable=False),
        sa.Column("snapshot", sa.JSON(), nullable=False),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        sa.Column("created_at", sa.String(40), nullable=False),
        sa.UniqueConstraint("project_id", "left_id", "right_id", "revision"),
    )
    op.create_index("ix_work_relations_project_id", "work_relations", ["project_id"])


def downgrade():
    op.drop_table("work_relations")
