"""Add idempotency records and the missing hot-path indexes.

Revision ID: b4f1c7de2a90
Revises: 951a284f50cd
"""

import sqlalchemy as sa
from alembic import op

revision = "b4f1c7de2a90"
down_revision = "951a284f50cd"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "idempotency_records",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("project_id", sa.String(36), sa.ForeignKey("projects.id"), nullable=False),
        sa.Column("endpoint", sa.String(120), nullable=False),
        sa.Column("key", sa.String(200), nullable=False),
        sa.Column("request_hash", sa.String(64), nullable=False),
        sa.Column("actor_id", sa.String(36), nullable=False),
        sa.Column("resource_id", sa.String(36), nullable=False),
        sa.Column("created_at", sa.String(40), nullable=False),
        sa.UniqueConstraint("project_id", "endpoint", "key", name="uq_idempotency_project_endpoint_key"),
    )
    op.create_index("ix_idempotency_records_project_id", "idempotency_records", ["project_id"])
    # Every schema query filtered or joined on these unindexed columns.
    op.create_index("ix_ledger_events_candidate_id", "ledger_events", ["candidate_id"])
    op.create_index("ix_comparisons_candidate_document", "comparisons", ["candidate_id", "document_id"])
    op.create_index("ix_runs_candidate_id", "runs", ["candidate_id"])


def downgrade():
    op.drop_index("ix_runs_candidate_id", table_name="runs")
    op.drop_index("ix_comparisons_candidate_document", table_name="comparisons")
    op.drop_index("ix_ledger_events_candidate_id", table_name="ledger_events")
    op.drop_index("ix_idempotency_records_project_id", table_name="idempotency_records")
    op.drop_table("idempotency_records")
