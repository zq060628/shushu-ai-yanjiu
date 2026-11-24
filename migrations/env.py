from alembic import context

from research_ledger.config import Settings
from research_ledger.db import Base, make_engine

config = context.config
target_metadata = Base.metadata
url = config.attributes.get("database_url") or Settings().database_url

if context.is_offline_mode():
    context.configure(url=url, target_metadata=target_metadata, literal_binds=True)
    with context.begin_transaction():
        context.run_migrations()
else:
    engine = make_engine(url)
    try:
        with engine.connect() as connection:
            context.configure(
                connection=connection,
                target_metadata=target_metadata,
                render_as_batch=engine.dialect.name == "sqlite",
            )
            with context.begin_transaction():
                context.run_migrations()
    finally:
        # A failed backfill must release its pool too; do not leave the failed
        # PostgreSQL database held open while an operator investigates/restores.
        engine.dispose()
