"""Frozen independent research evaluation batches."""

import sqlalchemy as sa
from alembic import op

revision = "82cd70a8f114"
down_revision = "7f125bc830de"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "evaluation_batches",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("project_id", sa.String(36), sa.ForeignKey("projects.id"), nullable=False),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("actors.id"), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("snapshot", sa.JSON(), nullable=False),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        sa.Column("created_at", sa.String(40), nullable=False),
    )
    op.create_index("ix_evaluation_batches_project_id", "evaluation_batches", ["project_id"])
    for name, actor_key in (("evaluation_ratings", True), ("evaluation_adjudications", False)):
        op.create_table(
            name,
            sa.Column("batch_id", sa.String(36), sa.ForeignKey("evaluation_batches.id"), primary_key=True),
            sa.Column("case_id", sa.String(36), primary_key=True),
            sa.Column(
                "actor_id", sa.String(36), sa.ForeignKey("actors.id"), primary_key=actor_key, nullable=False
            ),
            sa.Column("content", sa.JSON(), nullable=False),
            sa.Column("created_at", sa.String(40), nullable=False),
        )


def downgrade():
    op.drop_table("evaluation_adjudications")
    op.drop_table("evaluation_ratings")
    op.drop_table("evaluation_batches")
