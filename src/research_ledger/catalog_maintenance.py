"""Offline audit/rebuild. Derived rows only; source and paid task history stay untouched."""

from sqlalchemy import select

from .catalog_projection_v1 import ROW_FIELDS, index_values, value_hash
from .db import AssistantTurn, DiscoveryJob, Document, DocumentCatalog, Run, make_engine
from .worker_runtime import worker_runtime


def maintain_catalog(settings, *, repair=False, services_stopped=False):
    if not services_stopped:
        raise ValueError("services_stopped_required")
    engine = make_engine(settings.database_url)
    try:
        with worker_runtime(engine) as owner, owner.factory() as session:
            owner.assert_owned()
            for model in (Run, DiscoveryJob, AssistantTurn):
                if session.scalar(select(model.id).where(model.status == "running").limit(1)):
                    raise ValueError("running_work_requires_reconciliation")
            source_query = select(*(getattr(Document, key) for key in ROW_FIELDS), Document.content).order_by(
                Document.id
            )
            table = DocumentCatalog.__table__
            indexed = {row["id"]: dict(row) for row in session.execute(select(table)).mappings()}
            before = {}
            changed = 0
            for row in session.execute(source_query).mappings():
                before[row["id"]] = value_hash(dict(row))
                expected = index_values(row, engine.dialect.name)
                if indexed.get(row["id"]) != expected:
                    changed += 1
                    if repair:
                        if row["id"] in indexed:
                            session.execute(table.update().where(table.c.id == row["id"]).values(**expected))
                        else:
                            session.execute(table.insert().values(**expected))
            orphaned = set(indexed) - set(before)
            if repair and orphaned:
                session.execute(table.delete().where(table.c.id.in_(orphaned)))
            after = {row["id"]: value_hash(dict(row)) for row in session.execute(source_query).mappings()}
            if before != after:
                raise ValueError("catalog_source_changed_during_maintenance")
            if repair:
                session.commit()
            else:
                session.rollback()
            owner.assert_owned()
            return {
                "documents": len(before),
                "missing_or_changed": changed,
                "orphaned": len(orphaned),
                "repair": repair,
                "source_unchanged": True,
                "index_consistent": repair or not (changed or orphaned),
            }
    finally:
        engine.dispose()
