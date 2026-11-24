"""Expand fixed-point call ledger and backfill without rewriting original money."""

import sqlalchemy as sa
from alembic import op

from research_ledger.call_accounts import backfill, verify

revision = "4eb1c8795d60"
down_revision = "3da0b7684c59"
branch_labels = None
depends_on = None


def sqlite_transaction():
    connection = op.get_bind()
    # Python's legacy sqlite3 transaction control does not begin on DDL.
    # Keep this revision's tables, backfill and version marker atomic.
    if connection.dialect.name == "sqlite" and not connection.connection.driver_connection.in_transaction:
        connection.exec_driver_sql("BEGIN IMMEDIATE")
    return connection


def upgrade():
    connection = sqlite_transaction()
    op.create_table(
        "call_accounts",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("project_id", sa.String(36), sa.ForeignKey("projects.id"), nullable=False),
        sa.Column("task_kind", sa.String(20), nullable=False),
        sa.Column("task_id", sa.String(36), nullable=False),
        sa.Column("source_key", sa.String(60), nullable=False),
        sa.Column("attempt_id", sa.String(100), nullable=True),
        sa.Column("entry_kind", sa.String(20), nullable=False),
        sa.Column("currency", sa.String(3), nullable=False),
        sa.Column("reserved_units", sa.BigInteger, nullable=False),
        sa.Column("actual_units", sa.BigInteger, nullable=True),
        sa.Column("accounted_units", sa.BigInteger, nullable=False),
        sa.Column("actual_known", sa.Integer, nullable=False),
        sa.Column("active", sa.Integer, nullable=False),
        sa.Column("state", sa.String(40), nullable=False),
        sa.Column("at", sa.String(40), nullable=True),
        sa.Column("month", sa.String(7), nullable=True),
        sa.Column("source_hash", sa.String(64), nullable=False),
        sa.Column("revision", sa.Integer, nullable=False),
        sa.UniqueConstraint("task_kind", "task_id", "source_key"),
        sa.CheckConstraint("reserved_units >= 0 AND accounted_units >= 0"),
        sa.CheckConstraint("actual_units IS NULL OR actual_units >= 0"),
        sa.CheckConstraint("currency = 'USD'"),
        sa.CheckConstraint("actual_known IN (0, 1) AND active IN (0, 1) AND revision >= 1"),
        sa.CheckConstraint("entry_kind IN ('attempt', 'residual')"),
        sa.CheckConstraint("task_kind IN ('discovery', 'assistant', 'legacy')"),
        sa.CheckConstraint("actual_known = 0 OR actual_units IS NOT NULL"),
    )
    op.create_index("ix_call_accounts_project_month", "call_accounts", ["project_id", "month"])
    op.create_table(
        "call_account_events",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("account_id", sa.String(64), sa.ForeignKey("call_accounts.id"), nullable=False),
        sa.Column("revision", sa.Integer, nullable=False),
        sa.Column("origin", sa.String(20), nullable=False),
        sa.Column("content", sa.JSON, nullable=False),
        sa.Column("created_at", sa.String(40), nullable=False),
        sa.UniqueConstraint("account_id", "revision"),
    )
    op.create_index("ix_call_account_events_account_id", "call_account_events", ["account_id"])
    backfill(connection)
    if not verify(connection)["consistent"]:
        raise RuntimeError("call_account_backfill_inconsistent")


def downgrade():
    connection = sqlite_transaction()
    if connection.scalar(sa.text("SELECT count(*) FROM call_accounts")):
        raise RuntimeError("Cannot discard call accounting history; use a coordinated forward repair")
    op.drop_table("call_account_events")
    op.drop_table("call_accounts")
