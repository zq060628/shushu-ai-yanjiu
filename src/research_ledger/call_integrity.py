"""Journal verification and narrowly bounded restoration of derived accounts.

Original tasks and prior events are never rewritten. A repair needs source and
complete journal agreement, a current deterministic plan and an authenticated
backup. This does not settle invoices or infer the outcome of a model request.
"""

import re
from contextlib import ExitStack
from pathlib import Path

from sqlalchemy import MetaData, Table, func, inspect, select, text
from sqlalchemy.engine import make_url

from . import call_accounts
from .db import (
    AssistantTurn,
    CallAccount,
    CallAccountEvent,
    DiscoveryJob,
    ModelCall,
    Run,
    digest,
    make_engine,
    now,
    uid,
)

VERSION = "call-ledger-integrity-1"
REPAIR = "call-ledger-repair-1"
IDENTITY = ("id", "project_id", "task_kind", "task_id", "source_key", "attempt_id", "entry_kind", "currency")


def valid_state(value):
    if not isinstance(value, dict) or set(value) != set(call_accounts.FINANCIAL_FIELDS):
        return False
    if any(
        type(value[k]) is not int or not 0 <= value[k] <= 9_223_372_036_854_775_807
        for k in ["reserved_units", "accounted_units"]
    ):
        return False
    actual = value["actual_units"]
    return (
        (actual is None or (type(actual) is int and 0 <= actual <= 9_223_372_036_854_775_807))
        and type(value["actual_known"]) is int
        and value["actual_known"] in (0, 1)
        and (not value["actual_known"] or actual is not None)
        and type(value["active"]) is int
        and value["active"] in (0, 1)
        and value["currency"] == "USD"
        and value["task_kind"] in ("discovery", "assistant", "legacy")
        and value["entry_kind"] in ("attempt", "residual")
        and isinstance(value["state"], str)
        and len(value["state"]) <= 40
        and isinstance(value["task_id"], str)
        and isinstance(value["source_key"], str)
        and (value["attempt_id"] is None or isinstance(value["attempt_id"], str))
        and (value["at"] is None or isinstance(value["at"], str))
        and (value["month"] is None or isinstance(value["month"], str))
        and (value["at"] is None or value["month"] == call_accounts.period(value["at"]))
    )


def valid_event(event):
    content = event["content"]
    if (
        not isinstance(content, dict)
        or not {"schema_version", "previous", "current", "source_hash"} <= set(content)
        or content["schema_version"] != call_accounts.VERSION
        or not valid_state(content["current"])
        or (content["previous"] is not None and not valid_state(content["previous"]))
        or event["origin"] not in {"live", "historical", "repair"}
        or call_accounts.period(event["created_at"]) is None
        or not isinstance(content["source_hash"], str)
        or not re.fullmatch(r"[a-f0-9]{64}", content["source_hash"])
    ):
        return False
    if event["origin"] == "repair":
        audit = content.get("repair")
        if (
            not isinstance(audit, dict)
            or audit.get("schema_version") != REPAIR
            or content["current"] != content["previous"]
            or audit.get("reason") != "derived_account_corruption"
            or not isinstance(audit.get("operator"), str)
            or not 1 <= len(audit["operator"]) <= 200
            or any(
                not isinstance(audit.get(k), str) or not re.fullmatch(r"[a-f0-9]{64}", audit[k])
                for k in ["plan_id", "backup_seal_sha256", "observed_row_sha256"]
            )
            or not isinstance(audit.get("observed_money"), dict)
        ):
            return False
    return True


def chain_error(events):
    previous = None
    identity = None
    for revision, event in enumerate(events, start=1):
        content = event["content"]
        if event["revision"] != revision or not valid_event(event) or content["previous"] != previous:
            return "event_chain_invalid"
        current = content["current"]
        current_identity = {k: current[k] for k in IDENTITY if k in current}
        if identity is not None and current_identity != identity:
            return "event_identity_changed"
        if event["origin"] == "repair" and (
            not isinstance(content.get("repair"), dict)
            or content["repair"].get("schema_version") != REPAIR
            or current != previous
        ):
            return "repair_event_invalid"
        identity, previous = current_identity, current
    return None if events else "events_missing"


def analyze(connection):
    expected = {}
    for kind, model in [("discovery", DiscoveryJob), ("assistant", AssistantTurn), ("legacy", ModelCall)]:
        for row in connection.execute(select(model.__table__)).mappings():
            from types import SimpleNamespace

            for value in call_accounts.values(connection, SimpleNamespace(**row), kind):
                expected[value["id"]] = value
    actual = {r["id"]: dict(r) for r in connection.execute(select(CallAccount.__table__)).mappings()}
    expected = {
        k: v for k, v in expected.items() if v["entry_kind"] != "residual" or v["active"] or k in actual
    }
    events = {}
    for row in connection.execute(
        select(CallAccountEvent.__table__).order_by(CallAccountEvent.account_id, CallAccountEvent.revision)
    ).mappings():
        events.setdefault(row["account_id"], []).append(dict(row))
    issues, repairable = [], []
    for identity in sorted(set(expected) | set(actual) | set(events)):
        source, account, history = expected.get(identity), actual.get(identity), events.get(identity, [])
        codes, fields = [], []
        if source is None:
            codes.append("source_missing")
        if account is None:
            codes.append("account_missing")
        if source and account:
            fields = [key for key in call_accounts.FIELDS if source[key] != account[key]]
            if fields:
                codes.append("source_account_mismatch")
        invalid = chain_error(history)
        if invalid:
            codes.append(invalid)
        else:
            latest = history[-1]["content"]["current"]
            if source and latest != {key: source[key] for key in call_accounts.FINANCIAL_FIELDS}:
                codes.append("source_journal_mismatch")
            if account and (
                account["revision"] != history[-1]["revision"]
                or latest != {key: account[key] for key in call_accounts.FINANCIAL_FIELDS}
            ):
                codes.append("account_journal_mismatch")
        if codes:
            # Only a derived row is recoverable. Missing/changed history, source,
            # original attempt identity or revision cannot be manufactured.
            safe = (
                source is not None
                and account is not None
                and invalid is None
                and "source_journal_mismatch" not in codes
                and account["revision"] == history[-1]["revision"]
                and all(source[key] == account[key] for key in IDENTITY)
            )
            item = dict(account_id=identity, codes=codes, differing_fields=fields, repairable=safe)
            issues.append(item)
            if safe:
                repairable.append(identity)
    state = dict(expected=expected, actual=actual, events=events)
    summary = dict(
        schema_version=VERSION,
        source_entries=len(expected),
        ledger_entries=len(actual),
        consistent=not issues,
        mismatch_ids=[r["account_id"] for r in issues],
        issues=issues,
        snapshot=digest(state),
    )
    return summary, state


def binding(connection):
    url = connection.engine.url
    # Location binding excludes passwords and never publishes a raw DSN.
    location = {key: getattr(url, key) for key in ["drivername", "host", "port", "database", "username"]}
    if connection.dialect.name == "sqlite":
        from os.path import normcase

        actual_path = next(
            row[2] for row in connection.exec_driver_sql("PRAGMA database_list") if row[1] == "main"
        )
        location["database"] = normcase(str(Path(actual_path).resolve()))
        location["query"] = {}
    else:
        location["query"] = dict(url.query)
    return digest(location)


def plan(connection):
    report, _ = analyze(connection)
    result = dict(
        schema_version=REPAIR,
        database_binding=binding(connection),
        snapshot=report["snapshot"],
        source_entries=report["source_entries"],
        ledger_entries=report["ledger_entries"],
        issues=report["issues"],
        repair_ids=[i["account_id"] for i in report["issues"] if i["repairable"]],
        blocked=any(not i["repairable"] for i in report["issues"]),
    )
    result["plan_id"] = digest(result)
    return result


def repair(connection, proposed, *, operator, backup_seal_sha256):
    if proposed != plan(connection):
        raise ValueError("call_ledger_repair_plan_stale_or_changed")
    if proposed["blocked"]:
        raise ValueError("call_ledger_repair_requires_source_or_history_investigation")
    if (
        not isinstance(operator, str)
        or not 1 <= len(operator) <= 200
        or not isinstance(backup_seal_sha256, str)
        or not re.fullmatch(r"[a-f0-9]{64}", backup_seal_sha256)
    ):
        raise ValueError("call_ledger_repair_audit_required")
    report, state = analyze(connection)
    for identity in proposed["repair_ids"]:
        original, source = state["actual"][identity], state["expected"][identity]
        canonical = state["events"][identity][-1]["content"]["current"]
        revision = original["revision"] + 1
        connection.execute(
            CallAccount.__table__.update()
            .where(CallAccount.id == identity)
            .values(**source, revision=revision)
        )
        connection.execute(
            CallAccountEvent.__table__.insert().values(
                id=uid(),
                account_id=identity,
                revision=revision,
                origin="repair",
                created_at=now(),
                content=dict(
                    schema_version=call_accounts.VERSION,
                    previous=canonical,
                    current=canonical,
                    source_hash=source["source_hash"],
                    repair=dict(
                        schema_version=REPAIR,
                        plan_id=proposed["plan_id"],
                        operator=operator,
                        reason="derived_account_corruption",
                        backup_seal_sha256=backup_seal_sha256,
                        observed_row_sha256=digest(original),
                        observed_money={
                            key: original[key]
                            for key in [
                                "reserved_units",
                                "actual_units",
                                "accounted_units",
                                "actual_known",
                                "active",
                            ]
                        },
                    ),
                ),
            )
        )
    if not analyze(connection)[0]["consistent"]:
        raise ValueError("call_ledger_repair_postcheck_failed")
    return dict(
        schema_version=REPAIR,
        plan_id=proposed["plan_id"],
        repaired=len(proposed["repair_ids"]),
        consistent=True,
        source_rows_changed=0,
        prior_events_changed=0,
    )


def repair_database(settings, proposed, *, services_stopped, backup_folder, key_file, operator):
    from .backup import file_hash, read_seal
    from .worker_runtime import worker_runtime

    if not services_stopped:
        raise ValueError("stop_all_api_worker_and_cli_writers_first")
    parsed = make_url(settings.database_url)
    if parsed.get_backend_name() == "sqlite" and (parsed.query or not Path(parsed.database or "").is_file()):
        raise ValueError("call_ledger_requires_existing_plain_sqlite_file")
    seal = read_seal(backup_folder, key_file)
    engine = make_engine(settings.database_url)
    try:
        with ExitStack() as maintenance:
            owner = maintenance.enter_context(worker_runtime(engine))
            connection = maintenance.enter_context(engine.connect())
            if connection.dialect.name == "sqlite":
                connection.exec_driver_sql("BEGIN IMMEDIATE")
            elif connection.dialect.name == "postgresql":
                connection.execute(text("SET LOCAL lock_timeout = '5s'"))
                connection.execute(
                    text(
                        "LOCK TABLE projects, runs, model_calls, discovery_jobs, assistant_turns, "
                        "call_accounts, call_account_events IN EXCLUSIVE MODE"
                    )
                )
            else:
                raise ValueError("unsupported_call_ledger_database")
            try:
                for model in [Run, DiscoveryJob, AssistantTurn]:
                    if connection.scalar(
                        select(func.count()).select_from(model).where(model.status.in_(["queued", "running"]))
                    ):
                        raise ValueError("call_ledger_repair_active_or_queued_work")
                # Verify this backup belongs to the exact pre-repair state,
                # using one locked connection (no self-deadlocking PG reader).
                import json
                from hashlib import sha256

                current = {}
                for name in sorted(inspect(connection).get_table_names()):
                    table = Table(name, MetaData(), autoload_with=connection)
                    hashed, count = sha256(), 0
                    for row in connection.execute(
                        select(table).order_by(*table.primary_key.columns)
                    ).mappings():
                        hashed.update(
                            json.dumps(dict(row), sort_keys=True, ensure_ascii=False, default=str).encode()
                        )
                        hashed.update(b"\n")
                        count += 1
                    current[name] = dict(rows=count, sha256=hashed.hexdigest())
                if current != seal["tables"] or seal["database_kind"] != connection.dialect.name:
                    raise ValueError("call_ledger_repair_backup_does_not_match_current_database")
                result = repair(
                    connection,
                    proposed,
                    operator=operator,
                    backup_seal_sha256=file_hash(Path(backup_folder) / "seal.fernet"),
                )
                owner.assert_owned()
                connection.commit()
                return result
            except BaseException:
                connection.rollback()
                raise
    finally:
        engine.dispose()
