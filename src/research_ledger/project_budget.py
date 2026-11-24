"""Project-wide admission control over discovery, legacy and assistant calls.

Policies use integer units (10^-10 USD). Existing records remain untouched.
Unknown cost stays reserved; missing timestamps count in every monthly window.
"""

from datetime import datetime, timezone
from decimal import Decimal

from pydantic import Field

from .db import BudgetChange, ProjectBudget
from .schemas import StrictModel
from .services import DomainError

SCALE = 10_000_000_000


class BudgetInput(StrictModel):
    expected_version: int = Field(ge=0)
    total_usd: Decimal | None = Field(default=None, ge=0, le=1_000_000, decimal_places=10)
    monthly_usd: Decimal | None = Field(default=None, ge=0, le=1_000_000, decimal_places=10)
    reason: str = Field(min_length=5, max_length=1000)


class BudgetView(StrictModel):
    version: int
    month: str
    timezone: str
    provider_hard_cap: bool
    unknown_calls: int
    undated_calls: int
    total_usd: str | None
    monthly_usd: str | None
    total_used_usd: str
    monthly_used_usd: str
    total_remaining_usd: str | None
    monthly_remaining_usd: str | None
    can_configure: bool


def units(value):
    from .budget import money

    return int(money(value) * SCALE)


def usd(value):
    return None if value is None else format(Decimal(value) / SCALE, ".10f")


def month_of(value):
    try:
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo is None:
            return None
        return stamp.astimezone(timezone.utc).strftime("%Y-%m")
    except (ValueError, TypeError):
        return None


def usage(session, project_id, month=None):
    from .call_accounts import usage as ledger_usage

    month = month or datetime.now(timezone.utc).strftime("%Y-%m")
    return ledger_usage(session, project_id, month)


def check(session, project_id, amount):
    """Caller holds the project row lock until the reservation is committed."""
    from .budget import BudgetError

    policy = session.get(ProjectBudget, project_id, populate_existing=True)
    if policy is None:
        return
    used = usage(session, project_id)
    for dimension in ("total", "monthly"):
        limit = getattr(policy, dimension + "_units")
        if limit is not None and used[dimension + "_units"] + units(amount) > limit:
            raise BudgetError("project_" + dimension + "_budget_exhausted")


def view(session, project_id):
    policy = session.get(ProjectBudget, project_id, populate_existing=True)
    used = usage(session, project_id)
    result = {
        "version": policy.version if policy else 0,
        "month": used["month"],
        "timezone": "UTC",
        "provider_hard_cap": False,
        "unknown_calls": used["unknown_calls"],
        "undated_calls": used["undated_calls"],
    }
    for dimension in ("total", "monthly"):
        limit = getattr(policy, dimension + "_units") if policy else None
        spent = used[dimension + "_units"]
        result[dimension + "_usd"] = usd(limit)
        result[dimension + "_used_usd"] = usd(spent)
        result[dimension + "_remaining_usd"] = usd(max(0, limit - spent)) if limit is not None else None
    return result


def configure(session, project_id, actor_id, data):
    from .budget import lock_project

    try:
        lock_project(session, project_id)
        policy = session.get(ProjectBudget, project_id, populate_existing=True)
        version = policy.version if policy else 0
        if data.expected_version != version:
            raise DomainError("budget_version_conflict", 409)
        before = view(session, project_id)
        if policy is None:
            policy = ProjectBudget(project_id=project_id)
            session.add(policy)
        policy.total_units = units(data.total_usd) if data.total_usd is not None else None
        policy.monthly_units = units(data.monthly_usd) if data.monthly_usd is not None else None
        policy.version = version + 1
        session.add(
            BudgetChange(
                project_id=project_id,
                actor_id=actor_id,
                content={
                    "previous": before,
                    "new": data.model_dump(mode="json"),
                    "version": policy.version,
                },
            )
        )
        session.commit()
    except Exception:
        session.rollback()
        raise
    return view(session, project_id)
