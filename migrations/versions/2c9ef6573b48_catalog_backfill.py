"""Data migration: freeze V1 directory fields, retaining all original document rows."""

import sqlalchemy as sa
from alembic import op

from research_ledger.catalog_projection_v1 import ROW_FIELDS, index_values

revision = "2c9ef6573b48"
down_revision = "1b8de5462a37"
branch_labels = None
depends_on = None


def upgrade():
    bind = op.get_bind()
    metadata = sa.MetaData()
    source = sa.Table("documents", metadata, autoload_with=bind)
    target = sa.Table("document_catalog", metadata, autoload_with=bind)
    query = sa.select(*(source.c[key] for key in ROW_FIELDS), source.c.content).order_by(source.c.id)
    # Scope streaming to this SELECT: Connection options persist and would turn
    # PostgreSQL INSERT / alembic version writes into invalid server cursors.
    rows = bind.execute(query.execution_options(stream_results=True)).mappings()
    for batch in rows.partitions(100):
        bind.execute(target.insert(), [index_values(row, bind.dialect.name) for row in batch])
    if bind.scalar(sa.select(sa.func.count()).select_from(source)) != bind.scalar(
        sa.select(sa.func.count()).select_from(target)
    ):
        raise RuntimeError("catalog_backfill_incomplete")


def downgrade():
    # Development-only rollback removes derived values, never research records.
    op.execute(sa.text("DELETE FROM document_catalog"))
