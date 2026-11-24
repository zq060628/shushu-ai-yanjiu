"""V1 monetary interpretation and transactional synchronization of all call paths.

Retain source JSON/legacy rows and original attempt identities. This is an
expand/backfill/read-switch ledger, not a rewrite of historical transport facts.
Do not change V1 interpretation without a separately reviewed data migration.
"""

from datetime import datetime, timezone
from decimal import ROUND_CEILING, Decimal
from pathlib import Path
from types import SimpleNamespace

from sqlalchemy import case, create_engine, func, or_, select, text
from sqlalchemy.engine import URL, make_url
from sqlalchemy.pool import NullPool

from .db import (
    AssistantTurn,
    CallAccount,
    CallAccountEvent,
    DiscoveryJob,
    ModelCall,
    Run,
    digest,
    now,
    uid,
)

SCALE = 10_000_000_000
VERSION = "call-account-1"
FIELDS = tuple(column.name for column in CallAccount.__table__.columns if column.name != "revision")
FINANCIAL_FIELDS = tuple(name for name in FIELDS if name not in {"id", "project_id", "source_hash"})


def verify_database(url):
    return read_database(url, verify)


def read_database(url, reader):
    """Enforce a read-only connection, including no missing SQLite file creation."""
    parsed = make_url(url)
    backend = parsed.get_backend_name()
    if backend == "sqlite":
        path = Path(parsed.database or "").resolve()
        if parsed.query or not path.is_file():
            raise ValueError("call_ledger_requires_existing_plain_sqlite_file")
        url = URL.create("sqlite", database="file:" + path.as_posix() + "?mode=ro", query={"uri": "true"})
    elif backend != "postgresql":
        raise ValueError("unsupported_call_ledger_database")
    engine = create_engine(url, poolclass=NullPool)
    try:
        with engine.connect() as connection:
            if backend == "postgresql":
                connection.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
            else:
                connection.exec_driver_sql("BEGIN")
            return reader(connection)
    finally:
        engine.dispose()


def units(value):
    value = Decimal(str(value))
    if not value.is_finite() or value < 0:
        raise ValueError("invalid_call_account_amount")
    amount = int(value.quantize(Decimal("0.0000000001"), rounding=ROUND_CEILING) * SCALE)
    if amount > 9_223_372_036_854_775_807:
        raise ValueError("call_account_amount_overflow")
    return amount


def period(value):
    try:
        stamp = datetime.fromisoformat(value)
        return stamp.astimezone(timezone.utc).strftime("%Y-%m") if stamp.tzinfo else None
    except (ValueError, TypeError):
        return None


def entry(project_id, task_kind, task_id, key, call, *, legacy=False, residual=False):
    known = call.get("status") == "succeeded" and call.get("actual_usd") is not None
    reserved = units(call.get("reserved_usd", 0))
    actual = units(call["actual_usd"]) if known or (legacy and call.get("actual_usd") is not None) else None
    amount = max(reserved, actual or 0) if legacy else actual if known else reserved
    stamp = call.get("at")
    return dict(
        id=digest([VERSION, task_kind, task_id, key]),
        project_id=project_id,
        task_kind=task_kind,
        task_id=task_id,
        source_key=key,
        attempt_id=call.get("attempt_id"),
        entry_kind="residual" if residual else "attempt",
        currency="USD",
        reserved_units=reserved,
        actual_units=actual,
        accounted_units=amount,
        actual_known=int(known),
        active=int(not residual or amount > 0),
        state=str(call.get("status", "unknown"))[:40],
        at=stamp if isinstance(stamp, str) and len(stamp) <= 40 else None,
        month=period(stamp),
        source_hash=digest(call),
    )


def values(connection, target, kind):
    if kind == "legacy":
        project = connection.scalar(select(Run.project_id).where(Run.id == target.run_id))
        if not project:
            raise ValueError("call_account_task_missing")
        return [
            entry(
                project,
                kind,
                target.run_id,
                "legacy:" + target.id,
                {**(target.details or {}), "status": target.status},
                legacy=True,
            )
        ]
    result = [
        entry(target.project_id, kind, target.id, "call:" + str(index), call)
        for index, call in enumerate(target.calls or [])
    ]
    # Aggregate-only old charges are not fabricated into transport attempts.
    residual = max(0, units(target.reserved_usd or 0) - sum(item["accounted_units"] for item in result))
    result.append(
        entry(
            target.project_id,
            kind,
            target.id,
            "aggregate-residual",
            {"reserved_usd": str(Decimal(residual) / SCALE), "status": "unknown"},
            residual=True,
        )
    )
    return result


def write(connection, rows, origin):
    accounts, events = CallAccount.__table__, CallAccountEvent.__table__
    for value in rows:
        previous = connection.execute(select(accounts).where(accounts.c.id == value["id"])).mappings().first()
        if previous is None and value["entry_kind"] == "residual" and not value["active"]:
            # No charge, no transport and no prior accounting history to record.
            continue
        if previous and all(previous[key] == value[key] for key in FIELDS):
            continue
        if previous and any(
            previous[key] != value[key]
            for key in [
                "project_id",
                "task_kind",
                "task_id",
                "source_key",
                "entry_kind",
                "currency",
                "attempt_id",
            ]
        ):
            raise ValueError("call_account_attempt_identity_changed")
        changed = previous is None or any(previous[key] != value[key] for key in FINANCIAL_FIELDS)
        revision = previous["revision"] + int(changed) if previous else 1
        if previous:
            connection.execute(
                accounts.update().where(accounts.c.id == value["id"]).values(**value, revision=revision)
            )
        else:
            connection.execute(accounts.insert().values(**value, revision=revision))
        if changed:
            connection.execute(
                events.insert().values(
                    id=uid(),
                    account_id=value["id"],
                    revision=revision,
                    origin=origin,
                    content={
                        "schema_version": VERSION,
                        "previous": {key: previous[key] for key in FINANCIAL_FIELDS} if previous else None,
                        "current": {key: value[key] for key in FINANCIAL_FIELDS},
                        "source_hash": value["source_hash"],
                    },
                    created_at=now(),
                )
            )


def synchronize(connection, target, *, kind=None, origin="live"):
    kind = kind or (
        "discovery"
        if isinstance(target, DiscoveryJob)
        else "assistant"
        if isinstance(target, AssistantTurn)
        else "legacy"
    )
    rows = values(connection, target, kind)
    if kind != "legacy":
        existing = connection.execute(
            select(CallAccount.id).where(CallAccount.task_kind == kind, CallAccount.task_id == target.id)
        ).scalars()
        if set(existing) - {row["id"] for row in rows}:
            raise ValueError("call_account_source_removed")
    write(connection, rows, origin)


def backfill(connection):
    for kind, model in [("discovery", DiscoveryJob), ("assistant", AssistantTurn), ("legacy", ModelCall)]:
        for row in connection.execute(select(model.__table__).order_by(model.id)).mappings():
            synchronize(connection, SimpleNamespace(**row), kind=kind, origin="historical")


def usage(session, project_id, month):
    account = CallAccount
    in_month = or_(account.month.is_(None), account.month == month)
    row = session.execute(
        select(
            func.coalesce(func.sum(account.accounted_units), 0),
            func.coalesce(func.sum(case((in_month, account.accounted_units), else_=0)), 0),
            func.coalesce(func.sum(case((account.actual_known == 0, 1), else_=0)), 0),
            func.coalesce(func.sum(case((account.month.is_(None), 1), else_=0)), 0),
        ).where(account.project_id == project_id, account.active == 1)
    ).one()
    return dict(
        total_units=int(row[0]),
        monthly_units=int(row[1]),
        month=month,
        unknown_calls=int(row[2]),
        undated_calls=int(row[3]),
    )


def verify(connection):
    """Read-only reconciliation, never 'repair' a discrepancy to release budget."""
    from .call_integrity import analyze

    report, _ = analyze(connection)
    return {**report, "schema_version": VERSION, "integrity_version": report["schema_version"]}
