"""Add member password accounts and revocable browser sessions."""

import sqlalchemy as sa
from alembic import op

revision = "7c02bf16d9a1"
down_revision = "4eb1c8795d60"
branch_labels = None
depends_on = None


def migration_connection():
    connection = op.get_bind()
    if not op.get_context().as_sql and connection.dialect.name == "sqlite":
        # Keep both tables and the Alembic version marker in one SQLite transaction.
        if not connection.connection.driver_connection.in_transaction:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
    return connection


def upgrade():
    migration_connection()
    op.create_table(
        "member_accounts",
        sa.Column("actor_id", sa.String(36), sa.ForeignKey("actors.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("username", sa.String(32), nullable=False, unique=True),
        sa.Column("password_hash", sa.String(255), nullable=False),
        sa.Column("created_at", sa.String(40), nullable=False),
    )
    op.create_table(
        "member_sessions",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("actor_id", sa.String(36), sa.ForeignKey("member_accounts.actor_id", ondelete="CASCADE"),
                  nullable=False),
        sa.Column("key_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("credential_version", sa.Integer(), nullable=False),
        sa.Column("expires_at", sa.String(40), nullable=False),
    )
    op.create_index("ix_member_sessions_actor_id", "member_sessions", ["actor_id"])
    op.create_index("ix_member_sessions_expires_at", "member_sessions", ["expires_at"])


def downgrade():
    if op.get_context().as_sql:
        raise RuntimeError("Cannot prove account tables are empty in SQL-only mode.")
    connection = migration_connection()
    if connection.scalar(sa.text("SELECT 1 FROM member_accounts LIMIT 1")):
        raise RuntimeError("member_accounts_not_empty")
    op.drop_table("member_sessions")
    op.drop_table("member_accounts")
