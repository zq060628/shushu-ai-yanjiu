"""One durable run, three memoized LangGraph nodes; SQL is the business source of truth.

V0.1 has one polling worker per database/schema. An interrupted run is marked
failed on CLI startup; requeue remains explicit while holding worker ownership.
"""

import json
from typing import TypedDict

from langgraph.graph import END, START, StateGraph
from sqlalchemy import select, update

from . import budget
from .counter_obligations import attempt_has_gap
from .db import (
    Comparison,
    Document,
    LedgerEvent,
    ModelCall,
    NodeResult,
    Project,
    Run,
    SearchAttempt,
    digest,
    now,
)
from .document_coverage import model_reading_has_gap
from .local_query import QueryError, query_error_details, search_local
from .model import call_model, evidence_inputs, model_request, model_transport
from .model_config import for_project
from .policy import aggregate
from .providers import SearchProviders
from .schemas import PairwiseComparison, Protocol
from .services import add_evidence, import_document, validate_comparison
from .source_config import for_project as sources_for_project
from .source_identity import identifier_audit
from .worker_shutdown import WorkerStopRequested


class GraphState(TypedDict, total=False):
    run_id: str
    retrieval: dict
    comparison: dict
    report: dict


class RunEgressBlocked(Exception):
    """A current project policy prevents starting another external operation."""

    def __init__(self, reason):
        self.reason = reason
        super().__init__(reason)


class Runner:
    def __init__(
        self, session_factory, settings, providers=None, model_transport=None, *, stop_requested=None
    ):
        self.sessions, self.settings = session_factory, settings
        self.providers = providers or SearchProviders(settings)
        self.custom_providers = providers is not None
        self.model_transport = model_transport
        self.stop_requested = stop_requested or (lambda: False)
        graph = StateGraph(GraphState)
        graph.add_node(
            "retrieve", lambda s: {"retrieval": self.memo(s["run_id"], "retrieving", self.retrieve)}
        )
        graph.add_node(
            "compare", lambda s: {"comparison": self.memo(s["run_id"], "challenging", self.compare)}
        )
        graph.add_node("report", lambda s: {"report": self.memo(s["run_id"], "reporting", self.report)})
        graph.add_edge(START, "retrieve")
        graph.add_edge("retrieve", "compare")
        graph.add_edge("compare", "report")
        graph.add_edge("report", END)
        self.graph = graph.compile()

    def run_once(self, run_id=None):
        if self.stop_requested():
            return None
        with self.sessions() as session:
            query = select(Run.id).where(Run.status == "queued").order_by(Run.created_at)
            if run_id:
                query = query.where(Run.id == run_id)
            chosen = session.scalar(query.limit(1))
            if chosen is None:
                return None
            if self.stop_requested():
                return None
            if not self.custom_providers:
                run = session.get(Run, chosen)
                self.providers = SearchProviders(sources_for_project(self.settings, run.project_id))
            claimed = session.execute(
                update(Run)
                .where(Run.id == chosen, Run.status == "queued")
                .values(status="running", updated_at=now())
            )
            session.commit()
            if claimed.rowcount != 1:
                return None
        try:
            self.graph.invoke({"run_id": chosen})
        except RunEgressBlocked as error:
            with self.sessions() as session:
                run = session.get(Run, chosen)
                run.status, run.blocked_reason, run.updated_at = "failed", error.reason, now()
                session.add(
                    LedgerEvent(
                        project_id=run.project_id,
                        candidate_id=run.candidate_id,
                        actor_id="system",
                        kind="run_egress_blocked",
                        payload={
                            "run_id": run.id,
                            "reason": error.reason,
                            "input_version": run.input_snapshot["candidate_version"],
                            "requests_replayed": 0,
                            "prior_results_and_reservations_preserved": True,
                        },
                    )
                )
                session.commit()
        except WorkerStopRequested:
            with self.sessions() as session:
                run = session.get(Run, chosen)
                run.status, run.blocked_reason, run.updated_at = "failed", "worker_shutdown_requested", now()
                session.add(
                    LedgerEvent(
                        project_id=run.project_id,
                        candidate_id=run.candidate_id,
                        actor_id="operator",
                        kind="worker_shutdown",
                        payload={"run_id": run.id, "requests_replayed": 0},
                    )
                )
                session.commit()
        except Exception:
            # Never log provider errors/URLs that might contain API keys or private prompts.
            with self.sessions() as session:
                run = session.get(Run, chosen)
                run.status, run.blocked_reason, run.updated_at = "failed", "workflow_error", now()
                session.commit()
            raise
        return chosen

    def check_stop(self):
        if self.stop_requested():
            raise WorkerStopRequested()

    def check_egress(self, session, run, permission):
        self.check_stop()
        project = session.get(Project, run.project_id, populate_existing=True)
        if project is None or not project.config.get(permission):
            raise RunEgressBlocked(
                {
                    "allow_external_queries": "external_queries_disabled_for_project",
                    "allow_model_egress": "model_egress_disabled_for_project",
                }[permission]
            )

    def memo(self, run_id, node_key, operation):
        self.check_stop()
        with self.sessions() as session:
            run = session.get(Run, run_id)
            active_settings = for_project(self.settings, run.project_id, session)
            fingerprint = digest(
                {
                    "input": run.input_snapshot,
                    "protocol": run.protocol,
                    "pipeline": "0.1",
                    "node": node_key,
                    "model": active_settings.llm_model,
                    "model_base_url": active_settings.llm_base_url,
                    "input_price": active_settings.llm_input_usd_per_million,
                    "output_price": active_settings.llm_output_usd_per_million,
                }
            )
            previous = session.get(NodeResult, (run_id, node_key))
            if previous:
                if previous.input_fingerprint != fingerprint:
                    raise ValueError("node_input_fingerprint_changed")
                return previous.result
            run.stage, run.updated_at = node_key, now()
            session.commit()
            result = operation(session, run, Protocol.model_validate(run.protocol))
            session.add(
                NodeResult(run_id=run_id, node_key=node_key, input_fingerprint=fingerprint, result=result)
            )
            session.commit()
            return result

    def retrieve(self, session, run, protocol):
        document_ids, complete, budget_used = [], True, 0
        obligations = [(source, query) for source in protocol.sources for query in protocol.queries]
        for index, (source, query) in enumerate(obligations):
            self.check_stop()
            key = f"{index}:{source}"
            attempt = session.scalar(
                select(SearchAttempt).where(
                    SearchAttempt.run_id == run.id, SearchAttempt.obligation_key == key
                )
            )
            if attempt:
                if source != "local" and attempt.status not in {"budget_exhausted", "invalid_query"}:
                    budget_used += 1
                if attempt.status == "pending":
                    attempt.status = "unknown_outcome"
                    attempt.details = {**attempt.details, "reason": "worker_interrupted_during_request"}
                    session.commit()
            elif source == "local":
                rows = list(
                    session.scalars(
                        select(Document)
                        .where(
                            Document.project_id == run.project_id,
                            Document.id.in_(run.input_snapshot["local_document_ids"]),
                        )
                        .order_by(Document.imported_at)
                    )
                )
                eligible = [
                    d
                    for d in rows
                    if (
                        not d.content.get("published_on")
                        or str(protocol.date_from) <= d.content["published_on"] <= str(protocol.date_to)
                    )
                ]
                status = "succeeded"
                try:
                    matching, query_details = search_local(eligible, query, legacy_plain=True)
                except QueryError as error:
                    matching, status = [], "invalid_query"
                    query_details = query_error_details(error)
                selected = matching[: protocol.max_results_per_query]
                attempt = SearchAttempt(
                    run_id=run.id,
                    obligation_key=key,
                    source=source,
                    query=query,
                    status=status,
                    details={
                        **query_details,
                        "request_sent": False,
                        "page": 1,
                        "date_from": str(protocol.date_from),
                        "date_to": str(protocol.date_to),
                        "date_semantics": "imported_published_on",
                        "snapshot_document_count": len(rows),
                        "returned": len(selected),
                        "truncated": len(matching) > len(selected),
                        "undated_documents": sum(not d.content.get("published_on") for d in selected),
                        "document_ids": [d.id for d in selected],
                    },
                )
                session.add(attempt)
                session.commit()
            elif budget_used >= protocol.max_requests:
                attempt = SearchAttempt(
                    run_id=run.id,
                    obligation_key=key,
                    source=source,
                    query=query,
                    status="budget_exhausted",
                    details={"reason": "max_requests", "document_ids": []},
                )
                session.add(attempt)
                session.commit()
            else:
                self.check_egress(session, run, "allow_external_queries")
                # Persist reservation BEFORE sending; an uncertain request is not silently retried.
                attempt = SearchAttempt(
                    run_id=run.id,
                    obligation_key=key,
                    source=source,
                    query=query,
                    status="pending",
                    details={"document_ids": []},
                )
                session.add(attempt)
                session.commit()
                budget_used += 1
                self.check_egress(session, run, "allow_external_queries")
                result = self.providers.search(source, query, protocol)
                if result.status == "invalid_query":
                    budget_used -= 1
                ids = [import_document(session, run.project_id, item).id for item in result.documents]
                attempt.status = result.status
                attempt.details = {**result.details, "document_ids": ids}
                session.commit()
            document_ids.extend(attempt.details.get("document_ids", []))
            if attempt_has_gap(
                {"source": attempt.source, "status": attempt.status, "details": attempt.details}
            ):
                complete = False
        unique_ids = list(dict.fromkeys(document_ids))
        if len(unique_ids) > protocol.max_documents:
            complete = False
        return {
            "document_ids": unique_ids[: protocol.max_documents],
            "complete": complete,
            "planned_obligations": len(obligations),
            "requests_used": budget_used,
            "document_budget_truncated": len(unique_ids) > protocol.max_documents,
            "retrieved_unique_documents": len(unique_ids),
        }

    def compare(self, session, run, protocol):
        active_settings = for_project(self.settings, run.project_id, session)
        retrieval = session.get(NodeResult, (run.id, "retrieving")).result
        if not protocol.use_model:
            return {"comparison_ids": [], "reason": "model_disabled", "complete": False}
        comparisons, complete, total_reserved, count = [], True, 0.0, 0
        budget_block_reason = None
        identity_exclusions = []
        for document_id in retrieval["document_ids"]:
            self.check_stop()
            document = session.get(Document, document_id)
            identity = identifier_audit(document.content, document.external_id)
            if identity["status"] == "conflict":
                identity_exclusions.append(
                    {
                        "document_id": document_id,
                        "reason": "source_identity_conflict",
                        "identity_check": identity,
                    }
                )
                complete = False
                continue
            if document.content["kind"] in {"repository", "discussion", "synthetic"}:
                continue
            previous = session.scalar(
                select(ModelCall).where(ModelCall.run_id == run.id, ModelCall.document_id == document_id)
            )
            if previous:
                total_reserved += max(
                    previous.details.get("reserved_usd", 0), previous.details.get("actual_usd") or 0
                )
                count += 1
                if previous.status == "succeeded":
                    comparisons.append(previous.details["comparison_id"])
                    if model_reading_has_gap(previous.details.get("document_reading_scope")):
                        complete = False
                else:
                    if previous.status == "pending":
                        previous.status = "unknown_outcome"
                        session.commit()
                    complete = False
                continue
            try:
                body, reserve = model_request(
                    active_settings, run.input_snapshot["candidate"], document, protocol
                )
                transport = model_transport(active_settings, self.model_transport)
            except ValueError as error:
                return {"comparison_ids": comparisons, "reason": str(error), "complete": False}
            scope = json.loads(body["messages"][1]["content"])["document_reading_scope"]
            self.check_egress(session, run, "allow_model_egress")
            try:
                call, reserve = budget.reserve_run_call(
                    session,
                    run,
                    document_id,
                    body=body,
                    max_calls=protocol.max_model_calls,
                    max_usd=protocol.max_model_usd,
                    settings=active_settings,
                    detail={
                        "model": active_settings.llm_model,
                        "source_parse_hash": document.parse_hash,
                        "input_rate": active_settings.llm_input_usd_per_million,
                        "output_rate": active_settings.llm_output_usd_per_million,
                        "text_truncated": not scope["provided_text_complete"],
                        "document_reading_scope": scope,
                    },
                )
            except budget.BudgetError as error:
                budget_block_reason = error.code
                complete = False
                break
            total_reserved += reserve
            count += 1
            if model_reading_has_gap(scope):
                complete = False
            # A stop after reservation retains the pending record conservatively.
            # Never raise from inside transport settlement or mark it as a failed response.
            self.check_egress(session, run, "allow_model_egress")
            try:
                parsed, usage = call_model(
                    active_settings,
                    body,
                    document,
                    transport,
                    attempt_id=call.details["attempt_id"],
                )
                budget.lock_row(session, run)
                ids = [
                    add_evidence(session, run.project_id, ev).id
                    for ev in evidence_inputs(parsed, document_id)
                ]
                facets = parsed.facets.model_dump()
                for facet in facets.values():
                    facet["evidence_ids"] = [ids[int(eid[1:])] for eid in facet["evidence_ids"]]
                comparison = PairwiseComparison(
                    document_id=document_id, facets=facets, rationale=parsed.rationale
                )
                validate_comparison(session, run.project_id, comparison)
                row = Comparison(
                    project_id=run.project_id,
                    candidate_id=run.candidate_id,
                    document_id=document_id,
                    run_id=run.id,
                    content=comparison.model_dump(),
                    author_id=f"model:{active_settings.llm_model}"[:100],
                    review_status="machine_checked",
                )
                session.add(row)
                session.flush()
                call.status = "succeeded"
                call.details = {**call.details, **usage, "comparison_id": row.id}
                comparisons.append(row.id)
                if usage["actual_usd"] is not None and usage["actual_usd"] > reserve:
                    call.details = {**call.details, "reservation_exceeded": True}
                    total_reserved += usage["actual_usd"] - reserve
                    complete = False
                    session.commit()
                    break
            except Exception as error:
                # Keep the cost reservation even when a response was malformed or a request timed out.
                session.rollback()
                call = session.scalar(
                    select(ModelCall).where(ModelCall.run_id == run.id, ModelCall.document_id == document_id)
                )
                call.status = "invalid_or_unknown"
                call.details = {
                    **call.details,
                    "error_type": type(error).__name__,
                    "transport_attempts": getattr(error, "attempts", None),
                }
                complete = False
            session.commit()
        return {
            "comparison_ids": comparisons,
            "complete": complete and bool(comparisons),
            "calls_reserved": count,
            "usd_reserved": total_reserved,
            "identity_exclusions": identity_exclusions,
            "reason": budget_block_reason
            or ("requires_human_review" if comparisons else "no_valid_model_comparisons"),
        }

    def report(self, session, run, protocol):
        retrieval = session.get(NodeResult, (run.id, "retrieving")).result
        compared = session.get(NodeResult, (run.id, "challenging")).result
        rows = list(session.scalars(select(Comparison).where(Comparison.id.in_(compared["comparison_ids"]))))
        result = {
            "document_ids": retrieval["document_ids"],
            "retrieval": retrieval,
            "comparison": compared,
            "suggested_novelty": aggregate(
                [PairwiseComparison.model_validate(c.content) for c in rows], complete=retrieval["complete"]
            ),
            "scope": "bounded_candidate_verification",
            "recommendation_eligible": False,
            "next_queries": [f"{q} benchmark limitations" for q in protocol.queries[:3]],
        }
        run.result = result
        run.completeness = "complete" if retrieval["complete"] and compared["complete"] else "partial"
        run.status = "waiting_review" if retrieval["document_ids"] else "completed"
        run.blocked_reason = compared["reason"] if not compared["complete"] else None
        run.updated_at = now()
        session.add(
            LedgerEvent(
                project_id=run.project_id,
                candidate_id=run.candidate_id,
                actor_id="system",
                kind="run_assessment_proposed",
                payload={
                    "run_id": run.id,
                    "input_version": run.input_snapshot["candidate_version"],
                    "suggested_novelty": result["suggested_novelty"],
                    "completeness": run.completeness,
                    "candidate_state_changed": False,
                },
            )
        )
        return result


def recover_run(session, run_id):
    run = session.get(Run, run_id)
    if run is None or run.status not in {"running", "failed"}:
        raise ValueError("only_interrupted_or_failed_runs_can_be_recovered")
    run.status, run.blocked_reason, run.updated_at = "queued", None, now()
    session.add(
        LedgerEvent(
            project_id=run.project_id,
            candidate_id=run.candidate_id,
            actor_id="operator",
            kind="run_requeued",
            payload={"run_id": run.id, "requires_stopped_worker": True},
        )
    )
    session.commit()
