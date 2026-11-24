"""Bounded, project-scoped financial views; no transport payloads or automatic repair."""

import re
from typing import Literal

from sqlalchemy import func, or_, select

from .call_accounts import FINANCIAL_FIELDS
from .call_integrity import valid_event
from .db import AssistantTurn, CallAccount, CallAccountEvent, now
from .project_budget import usd
from .schemas import StrictModel
from .services import DomainError


class CallView(StrictModel):
    id: str
    task_kind: Literal["discovery", "assistant", "legacy"]
    task_id: str
    source_key: str
    attempt_id: str | None
    entry_kind: Literal["attempt", "residual"]
    currency: Literal["USD"] = "USD"
    reserved_usd: str
    actual_usd: str | None
    accounted_usd: str
    actual_known: bool
    active: bool
    state: str
    at: str | None
    month: str | None
    revision: int


class CallPage(StrictModel):
    schema_version: Literal["call-history-1"] = "call-history-1"
    revision: str
    observed_at: str
    month: str | None
    status: Literal["all", "unknown"]
    page: int
    page_size: int
    pages: int
    total: int
    items: list[CallView]


class MoneyState(StrictModel):
    reserved_usd: str
    actual_usd: str | None
    accounted_usd: str
    actual_known: bool
    active: bool
    state: str


class ChangeView(StrictModel):
    revision: int
    origin: Literal["live", "historical", "repair"]
    created_at: str
    previous: MoneyState | None
    current: MoneyState


class TaskLink(StrictModel):
    kind: Literal["discovery", "assistant", "legacy"]
    reference: str | None
    available: bool


class CallDetail(StrictModel):
    schema_version: Literal["call-detail-1"] = "call-detail-1"
    account: CallView
    task: TaskLink
    changes: list[ChangeView]
    next_before_revision: int | None


def snapshot(session, project_id):
    count, revisions = session.execute(
        select(func.count(), func.coalesce(func.sum(CallAccount.revision), 0)).where(
            CallAccount.project_id == project_id
        )
    ).one()
    # Financial revisions only increase; private payload-only changes do not
    # affect this view. Old writers and direct SQL remain forbidden.
    return f"call-history-1:{int(count)}:{int(revisions)}"


def account_view(account):
    value = {
        name: getattr(account, name)
        for name in [
            "id",
            "task_kind",
            "task_id",
            "source_key",
            "attempt_id",
            "entry_kind",
            "state",
            "at",
            "month",
            "revision",
        ]
    }
    value.update(money_state(account.__dict__))
    return CallView(**value)


def money_state(value):
    return dict(
        reserved_usd=usd(value["reserved_units"]),
        actual_usd=usd(value["actual_units"]),
        accounted_usd=usd(value["accounted_units"]),
        actual_known=bool(value["actual_known"]),
        active=bool(value["active"]),
        state=value["state"],
    )


def call_page(session, project_id, *, page=1, page_size=20, status="all", month=None, known_revision=None):
    if month and (not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month) or month.startswith("0000")):
        raise DomainError("invalid_call_month", 422)
    revision = snapshot(session, project_id)
    if known_revision and known_revision != revision:
        raise DomainError("call_history_changed", 409)
    conditions = [CallAccount.project_id == project_id]
    if status == "unknown":
        conditions.extend([CallAccount.actual_known == 0, CallAccount.active == 1])
    if month:
        # Matches monthly admission: undated amounts conservatively count in
        # every selected month, rather than silently disappearing from inquiry.
        conditions.append(or_(CallAccount.month == month, CallAccount.month.is_(None)))
    total = session.scalar(select(func.count()).select_from(CallAccount).where(*conditions))
    pages = max(1, (total + page_size - 1) // page_size)
    page = min(page, pages)
    rows = session.scalars(
        select(CallAccount)
        .where(*conditions)
        .order_by(CallAccount.id)
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()
    items = [account_view(row) for row in rows]
    if snapshot(session, project_id) != revision:
        raise DomainError("call_history_changed", 409)
    return CallPage(
        revision=revision,
        observed_at=now(),
        month=month,
        status=status,
        page=page,
        page_size=page_size,
        pages=pages,
        total=total,
        items=items,
    )


def call_detail(session, project_id, account_id, actor_id, *, before_revision=None, known_revision=None):
    account = session.scalar(
        select(CallAccount).where(CallAccount.project_id == project_id, CallAccount.id == account_id)
    )
    if not account:
        raise DomainError("call_account_not_found", 404)
    view = account_view(account)
    if known_revision is not None and view.revision != known_revision:
        raise DomainError("call_history_changed", 409)
    query = select(CallAccountEvent).where(CallAccountEvent.account_id == account_id)
    if before_revision is not None:
        query = query.where(CallAccountEvent.revision < before_revision)
    rows = session.scalars(query.order_by(CallAccountEvent.revision.desc()).limit(21)).all()
    if (
        any(
            not valid_event({"content": row.content, "origin": row.origin, "created_at": row.created_at})
            for row in rows
        )
        or any(
            left.content["previous"] != right.content["current"]
            for left, right in zip(rows, rows[1:], strict=False)
        )
        or (rows and rows[-1].revision == 1 and rows[-1].content["previous"] is not None)
        or (
            before_revision is None
            and rows
            and rows[0].content["current"] != {key: getattr(account, key) for key in FINANCIAL_FIELDS}
        )
        or (before_revision is None and (not rows or rows[0].revision != view.revision))
        or any(left.revision != right.revision + 1 for left, right in zip(rows, rows[1:], strict=False))
        or (rows and len(rows) <= 20 and rows[-1].revision != 1)
        or (
            before_revision is None
            and rows
            and money_state(rows[0].content["current"]) != money_state(account.__dict__)
        )
    ):
        raise DomainError("call_history_incomplete", 409)
    changes = [
        ChangeView(
            revision=row.revision,
            origin=row.origin,
            created_at=row.created_at,
            previous=money_state(row.content["previous"]) if row.content["previous"] else None,
            current=money_state(row.content["current"]),
        )
        for row in rows[:20]
    ]
    # Do not expose another member's assistant request identity or conversation.
    reference = view.task_id
    if view.task_kind == "assistant":
        reference = session.scalar(
            select(AssistantTurn.request_id).where(
                AssistantTurn.id == view.task_id,
                AssistantTurn.project_id == project_id,
                AssistantTurn.actor_id == actor_id,
            )
        )
    if session.scalar(select(CallAccount.revision).where(CallAccount.id == account_id)) != view.revision:
        raise DomainError("call_history_changed", 409)
    return CallDetail(
        account=view,
        task=TaskLink(kind=view.task_kind, reference=reference, available=reference is not None),
        changes=changes,
        next_before_revision=rows[19].revision if len(rows) > 20 else None,
    )
