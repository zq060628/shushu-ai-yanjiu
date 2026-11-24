"""Persist private request closure receipts; never alter existing business evidence."""

import sqlalchemy as sa
from alembic import op

revision = "3da0b7684c59"
down_revision = "2c9ef6573b48"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "closed_requests",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("project_id", sa.String(36), sa.ForeignKey("projects.id"), nullable=False),
        sa.Column("actor_id", sa.String(36), sa.ForeignKey("actors.id"), nullable=False),
        sa.Column("endpoint", sa.String(120), nullable=False),
        sa.Column("key", sa.String(200), nullable=False),
        sa.Column("sealed_at", sa.String(40), nullable=False),
        sa.UniqueConstraint("project_id", "actor_id", "endpoint", "key"),
    )
    op.create_index("ix_closed_requests_project_id", "closed_requests", ["project_id"])
    op.create_index("ix_closed_requests_actor_id", "closed_requests", ["actor_id"])


def downgrade():
    connection = op.get_bind()
    if connection.scalar(sa.text("SELECT count(*) FROM closed_requests")):
        raise RuntimeError(
            "Cannot discard request fences; restore a coordinated compatible deployment instead"
        )
    op.drop_table("closed_requests")
