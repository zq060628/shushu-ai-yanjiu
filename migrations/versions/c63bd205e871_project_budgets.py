"""Add project budget policies and configuration history; preserve cost records.

Revision ID: c63bd205e871
Revises: b4f1c7de2a90
"""

import sqlalchemy as sa
from alembic import op

revision = "c63bd205e871"
down_revision = "b4f1c7de2a90"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "project_budgets",
        sa.Column("project_id", sa.String(36), sa.ForeignKey("projects.id"), primary_key=True),
        sa.Column("total_units", sa.BigInteger(), nullable=True),
        sa.Column("monthly_units", sa.BigInteger(), nullable=True),
        sa.Column("version", sa.Integer(), nullable=False),
    )
    op.create_table(
        "budget_changes",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("project_id", sa.String(36), sa.ForeignKey("projects.id"), nullable=False),
        sa.Column("actor_id", sa.String(36), sa.ForeignKey("actors.id"), nullable=False),
        sa.Column("content", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.String(40), nullable=False),
    )
    op.create_index("ix_budget_changes_project_id", "budget_changes", ["project_id"])


def downgrade():
    op.drop_index("ix_budget_changes_project_id", table_name="budget_changes")
    op.drop_table("budget_changes")
    op.drop_table("project_budgets")
