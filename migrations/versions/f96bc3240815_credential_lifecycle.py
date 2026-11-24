"""Credential lifecycle and local administration history. Preserve legacy access."""

import sqlalchemy as sa
from alembic import op

revision = "f96bc3240815"
down_revision = "e85ab213f704"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("actors", sa.Column("token_expires_at", sa.String(40), nullable=True))
    op.add_column("actors", sa.Column("token_revoked_at", sa.String(40), nullable=True))
    op.add_column("actors", sa.Column("credential_version", sa.Integer(), nullable=False, server_default="1"))
    op.create_table(
        "credential_events",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("actor_id", sa.String(36), sa.ForeignKey("actors.id"), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("action", sa.String(30), nullable=False),
        sa.Column("operator", sa.String(200), nullable=False),
        sa.Column("reason", sa.String(500), nullable=False),
        sa.Column("created_at", sa.String(40), nullable=False),
    )
    op.create_index("ix_credential_events_actor_id", "credential_events", ["actor_id"])


def downgrade():
    op.drop_table("credential_events")
    with op.batch_alter_table("actors") as batch:
        for name in ("credential_version", "token_revoked_at", "token_expires_at"):
            batch.drop_column(name)
