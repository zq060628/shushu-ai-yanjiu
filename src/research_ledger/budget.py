"""Identified, serialized model-call reservations; provider billing is estimated."""

import json
from dataclasses import dataclass
from decimal import ROUND_CEILING, Decimal

from sqlalchemy import select

from .db import ModelCall, Project, digest, now, uid

# Conservative byte-based estimate, NOT a contractual provider token bound.
REQUEST_OVERHEAD_BYTES = 4096
BYTES_PER_TOKEN = 1
REASONING_TOKEN_MARGIN = 0.25
MONEY_QUANTUM = Decimal("0.0000000001")


def money(value):
    amount = Decimal(str(value))
    if not amount.is_finite() or amount < 0:
        raise BudgetError("invalid_cost_amount")
    return amount.quantize(MONEY_QUANTUM, rounding=ROUND_CEILING)


class BudgetError(Exception):
    """A reservation was refused; the caller must not send the request."""

    def __init__(self, code, detail=None):
        super().__init__(code)
        self.code = code
        self.detail = detail or {}


@dataclass(frozen=True)
class Reservation:
    amount_usd: float
    estimate: dict


def estimate_usd(body, input_rate, output_rate):
    """Conservative pre-call estimate; provider billing may still exceed it.

    ``input_rate``/``output_rate`` are USD per million tokens.
    """
    max_tokens = body.get("max_tokens")
    if not isinstance(max_tokens, int) or isinstance(max_tokens, bool) or max_tokens < 1:
        raise BudgetError("invalid_max_tokens")
    encoded = json.dumps(body, ensure_ascii=False).encode()
    input_tokens_estimate = (len(encoded) + REQUEST_OVERHEAD_BYTES) / BYTES_PER_TOKEN
    # Reasoning-capable models may spend tokens that are not in `content`; reserve
    # a margin unless the caller explicitly disabled thinking.
    reasoning_margin = (
        0.0 if body.get("thinking") == {"type": "disabled"} else (REASONING_TOKEN_MARGIN * max_tokens)
    )
    amount = (input_tokens_estimate * input_rate + (max_tokens + reasoning_margin) * output_rate) / 1_000_000
    return Reservation(
        float(money(amount)),
        {
            "estimator": "conservative-bytes-v3",
            "request_bytes": len(encoded),
            "provider_hard_cap": False,
            "overhead_bytes": REQUEST_OVERHEAD_BYTES,
            "bytes_per_token": BYTES_PER_TOKEN,
            "input_tokens_estimate": input_tokens_estimate,
            "output_tokens_cap": max_tokens,
            "reasoning_token_margin": reasoning_margin,
            "input_usd_per_million": input_rate,
            "output_usd_per_million": output_rate,
        },
    )


def begin_budget_transaction(session):
    """Serialize SQLite writes; PostgreSQL row locking occurs in lock_row."""
    dialect = session.get_bind().dialect.name
    if dialect == "sqlite":
        session.connection().exec_driver_sql("BEGIN IMMEDIATE")
    return dialect


def lock_project(session, project_id):
    dialect = begin_budget_transaction(session)
    with session.no_autoflush:
        project = session.get(Project, project_id)
        session.refresh(project, with_for_update=True if dialect == "postgresql" else None)
    return dialect


def lock_row(session, row):
    # All reservation, settlement and policy writers use project -> task order.
    dialect = lock_project(session, row.project_id)
    with session.no_autoflush:
        session.refresh(row, with_for_update=True if dialect == "postgresql" else None)


def reserve(session, row, model, *, body, max_calls, max_usd, input_rate, output_rate, entry):
    """Commit one uniquely identified paid attempt before sending it."""
    if input_rate is None or output_rate is None:
        raise BudgetError("model_prices_not_configured")
    money(input_rate)
    money(output_rate)
    reservation = estimate_usd(body, input_rate, output_rate)
    try:
        lock_row(session, row)
        calls = list(row.calls or [])
        if max_calls is not None and len(calls) >= max_calls:
            raise BudgetError("model_call_budget_exhausted", {"used": len(calls), "limit": max_calls})
        projected = money(row.reserved_usd or 0) + money(reservation.amount_usd)
        if max_usd is not None and projected > money(max_usd):
            raise BudgetError(
                "model_cost_budget_exhausted",
                {
                    "reserved_usd": row.reserved_usd,
                    "requested_usd": reservation.amount_usd,
                    "limit": max_usd,
                },
            )
        record = {
            **entry,
            "attempt_id": uid(),
            "at": now(),
            "status": "reserved",
            "reserved_usd": reservation.amount_usd,
            "estimate": reservation.estimate,
            "request_sha256": digest(body),
        }
        from .project_budget import check

        if max_usd is not None or max_calls is not None:
            check(session, row.project_id, reservation.amount_usd)
        row.calls = [*calls, record]
        row.reserved_usd = float(projected)
        row.updated_at = now()
        session.commit()
    except Exception:
        session.rollback()
        raise
    return list(row.calls), reservation.amount_usd


def call_index(calls, attempt_id):
    if attempt_id is None and len(calls) == 1:
        # Compatibility for single-call offline clients; never guess the last call.
        return 0
    matches = [i for i, call in enumerate(calls) if call.get("attempt_id") == attempt_id]
    if len(matches) != 1:
        raise BudgetError("unknown_model_attempt")
    return matches[0]


def annotate(session, row, attempt_id, detail):
    try:
        lock_row(session, row)
        calls = list(row.calls or [])
        index = call_index(calls, attempt_id)
        calls[index] = {**calls[index], **detail}
        row.calls = calls
        row.updated_at = now()
        session.commit()
    except Exception:
        session.rollback()
        raise
    return calls[index]


def reconcile(session, row, *, reserved_usd, actual_usd, detail, attempt_id=None):
    """Settle the identified attempt once, even when completions arrive out of order."""
    try:
        lock_row(session, row)
        calls = list(row.calls or [])
        index = call_index(calls, attempt_id)
        call = calls[index]
        if money(call["reserved_usd"]) != money(reserved_usd):
            raise BudgetError("reservation_amount_mismatch")
        if actual_usd is not None:
            money(actual_usd)
        if call.get("settled_at"):
            if call.get("actual_usd") != actual_usd:
                raise BudgetError("model_attempt_already_settled")
            session.rollback()
            return row.reserved_usd
        calls[index] = {
            **call,
            **detail,
            "status": "succeeded",
            "actual_usd": actual_usd,
            "usage_state": "known" if actual_usd is not None else "unknown",
            "settled_at": now(),
            "reconciled_from_reserved_usd": reserved_usd,
        }
        row.calls = calls
        if actual_usd is not None:
            row.reserved_usd = float(money(row.reserved_usd or 0) + money(actual_usd) - money(reserved_usd))
        row.updated_at = now()
        session.commit()
    except Exception:
        session.rollback()
        raise
    return row.reserved_usd


def reserve_run_call(session, run, document_id, *, body, max_calls, max_usd, settings, detail):
    """Lock the legacy task before reserving; preserve its historical ledger."""
    estimate = estimate_usd(body, settings.llm_input_usd_per_million, settings.llm_output_usd_per_million)
    try:
        lock_row(session, run)
        calls = list(session.scalars(select(ModelCall).where(ModelCall.run_id == run.id)))
        if any(call.document_id == document_id for call in calls):
            raise BudgetError("document_call_already_reserved")
        if len(calls) >= max_calls:
            raise BudgetError("model_call_budget_exhausted")
        used = sum(
            (
                max(money(c.details.get("reserved_usd", 0)), money(c.details.get("actual_usd") or 0))
                for c in calls
            ),
            Decimal(0),
        )
        if used + money(estimate.amount_usd) > money(max_usd):
            raise BudgetError("model_cost_budget_exhausted")
        from .project_budget import check

        check(session, run.project_id, estimate.amount_usd)
        call = ModelCall(
            run_id=run.id,
            document_id=document_id,
            status="pending",
            details={
                **detail,
                "attempt_id": uid(),
                "at": now(),
                "reserved_usd": estimate.amount_usd,
                "estimate": estimate.estimate,
                "request_hash": digest(body),
            },
        )
        session.add(call)
        session.commit()
    except Exception:
        session.rollback()
        raise
    return call, estimate.amount_usd
