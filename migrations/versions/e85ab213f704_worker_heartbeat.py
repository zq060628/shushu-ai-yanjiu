"""Operational worker heartbeat; not an execution lease or research evidence."""

import sqlalchemy as sa
from alembic import op

revision = "e85ab213f704"
down_revision = "d74fa102e693"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "worker_heartbeats",
        sa.Column("name", sa.String(30), primary_key=True),
        sa.Column("owner", sa.String(36), nullable=False),
        sa.Column("phase", sa.String(20), nullable=False),
        sa.Column("observed_at", sa.String(40), nullable=False),
    )


def downgrade():
    op.drop_table("worker_heartbeats")
