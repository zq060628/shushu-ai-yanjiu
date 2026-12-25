import hashlib
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from threading import Lock
from time import monotonic
from typing import Annotated, Literal
from urllib.parse import unquote
from uuid import UUID

from fastapi import Depends, FastAPI, Header, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import defer

from . import (
    accounts,
    assistant,
    exploration,
    exploration_agent,
    gap_exploration,
    idea_workspace,
    evaluation,
    idempotency,
    pilots,
    priorities,
    project_budget,
    request_fences,
    request_receipts,
    source_config,
    yila_mcp,
    work_relations,
)
from . import (
    credentials as member_credentials,
)
from .acquisition import MAX_BYTES, MAX_STORED_TEXT, Acquisition, parsed_document
from .call_history import CallDetail, CallPage, call_detail, call_page
from .catalog_pagination import CatalogDirectory, CatalogPage, CatalogSource, catalog_directory, catalog_page
from .config import Settings
from .dataset_lookup import dataset_source_lookup
from .db import (
    Actor,
    Candidate,
    DiscoveryJob,
    Document,
    EvaluationBatch,
    Membership,
    Project,
    Run,
    digest,
    make_engine,
    now,
    sessions,
    uid,
)
from .discovery import discovery_records_view, discovery_view, enqueue_discovery
from .discovery_resume import ResumeInput
from .discovery_resume import plan as discovery_resume_plan
from .discovery_resume import resume as resume_discovery
from .discovery_schemas import ComparisonSelection, DiscoveryInput
from .document_catalog import DocumentCatalogEntry, document_catalog
from .document_reparse import ReparseInput, read_snapshot, reparse_source
from .experiment_revision import ExperimentRevision, revise_experiment
from .handoff import handoff_bundle
from .ledger_updates import LedgerDecision, decide
from .material_followup import MaterialComparisonPlan, comparison_plan
from .model_config import ModelKeyInput, ModelSettingsInput, public_status, refresh_models, save_config, select_profile
from .operations import readiness
from .schemas import (
    CandidateInput,
    DocumentInput,
    EvidenceInput,
    MembershipInput,
    ProjectInput,
    ReviewInput,
    RunInput,
)
from .services import (
    DomainError,
    add_evidence,
    candidate_card,
    create_candidate,
    create_project,
    export_markdown,
    import_document,
    project_pending_assessments,
    queue_run,
    require_member,
    review_comparison,
    row_dict,
)
from .snapshot_store import store_snapshot
from .source_identity import document_identity_view, identifier_audit

bearer = HTTPBearer(auto_error=False)


def save_upload(session, settings, project_id, filename, raw):
    sha = hashlib.sha256(raw).hexdigest()
    identifier = "urn:sha256:" + sha
    source = dict(title=filename, kind="project_document", url=identifier, external_id=identifier,
                  license_note="用户上传，使用许可未核实")
    audit = dict(source="user_upload", raw_sha256=sha, bytes=len(raw), retrieved_at=now())
    if filename.lower().endswith(".pdf"):
        if not raw.startswith(b"%PDF-"):
            raise DomainError("not_pdf", 422)
        try:
            data, _ = parsed_document(source, raw, "application/pdf", identifier, audit, MAX_STORED_TEXT)
        except ValueError as error:
            code = str(error)
            if code not in {"encrypted_pdf", "pdf_parse_timeout", "pdf_parser_busy", "pdf_limits_unavailable",
                            "page_limit_exceeded", "no_extractable_text_ocr_required"}:
                code = "pdf_parse_failed"
            raise DomainError(code, 422) from error
    else:
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError as error:
            raise DomainError("invalid_text_file", 422) from error
        if "\x00" in text:
            raise DomainError("invalid_text_file", 422)
        if len(text) > MAX_STORED_TEXT:
            raise DomainError("upload_text_too_long", 413)
        if not text.strip():
            raise DomainError("upload_text_too_short", 422)
        data = DocumentInput(**source, text=text, text_kind="full_text", provenance={**audit, "parser": "utf8/1"})
    if len(data.text.strip()) < 10:
        raise DomainError("upload_text_too_short", 422)
    store_snapshot(settings.snapshot_dir, raw)
    doc = import_document(session, project_id, data)
    session.commit()
    return {"id": doc.id, "title": doc.content["title"]}


def create_app(settings=None, session_factory=None):
    settings = settings or Settings()
    engine = None if session_factory else make_engine(settings.database_url)
    factory = session_factory or sessions(engine)

    @asynccontextmanager
    async def lifespan(app):
        yield
        if engine:
            engine.dispose()

    app = FastAPI(title="鼠鼠爱研究 · 研究机会账本 API", version="0.1.0", lifespan=lifespan)

    def db_session():
        with factory() as session:
            yield session

    def actor(
        request: Request,
        credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
        session=Depends(db_session),
    ):
        client = request.client.host if request.client else "unknown"
        if credentials is not None:
            user = member_credentials.authenticate(
                session, credentials.credentials, require_expiry=settings.require_expiring_credentials
            )
            if user:
                return user
        elif request.headers.get(accounts.SESSION_HEADER):
            if user := accounts.authenticate(session, request):
                return user
            raise DomainError("account_session_expired", 401)
        retry = auth_limiter.reject(client)
        if retry:
            raise member_credentials.AuthenticationLimited(retry)
        raise DomainError("authentication_required" if credentials is None else "invalid_credentials", 401)

    auth_limiter = member_credentials.FailureLimiter()
    app.include_router(accounts.account_routes(settings, db_session))
    app.include_router(exploration.routes(settings, db_session, actor))
    app.include_router(exploration_agent.routes(settings, db_session, actor))
    app.include_router(gap_exploration.routes(settings, db_session, actor))
    app.include_router(idea_workspace.routes(settings, db_session, actor))
    app.include_router(yila_mcp.routes(settings, db_session, actor))

    @app.exception_handler(member_credentials.AuthenticationLimited)
    async def authentication_limited(request: Request, error: member_credentials.AuthenticationLimited):
        return JSONResponse(
            status_code=429,
            content={"error": {"code": "authentication_rate_limited"}},
            headers={"Retry-After": str(error.retry_after)},
        )

    @app.post("/api/projects/{project_id}/assistant/turns", response_model=assistant.TurnView)
    def assistant_ask(
        project_id: str, data: assistant.TurnInput, user=Depends(actor), session=Depends(db_session)
    ):
        return assistant.ask(session, settings, project_id, user.id, data)

    @app.get("/api/projects/{project_id}/assistant/turns", response_model=list[assistant.TurnView])
    def assistant_history(project_id: str, user=Depends(actor), session=Depends(db_session)):
        return assistant.history(session, project_id, user.id)

    @app.get("/api/projects/{project_id}/assistant/turns/{request_id}", response_model=assistant.TurnView)
    def assistant_turn(project_id: str, request_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        turn = assistant.owned(session, project_id, user.id, request_id)
        if not turn or turn.status == "deleted":
            raise DomainError("assistant_turn_not_found", 404)
        return assistant.observe(session, turn)

    @app.get(
        "/api/projects/{project_id}/request-receipts/{key}", response_model=request_receipts.RequestReceipt
    )
    def request_receipt(
        project_id: str,
        key: str,
        endpoint: str = Query(pattern=r"^(discoveries|candidates|candidates/[^/]+/runs|assistant/turns)$"),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        return request_receipts.receipt(session, project_id, user.id, endpoint, key)

    @app.get("/api/projects/{project_id}/request-intents/{key}", response_model=request_fences.IntentReceipt)
    def intent_state(
        project_id: str,
        key: str,
        endpoint: str = Query(pattern=request_fences.ENDPOINT_PATTERN, max_length=120),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return request_fences.inspect(session, project_id, user.id, endpoint, key)

    @app.post(
        "/api/projects/{project_id}/request-intents/{key}/seal", response_model=request_fences.IntentReceipt
    )
    def seal_intent(
        project_id: str,
        key: str,
        data: request_fences.SealInput,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return request_fences.seal(session, project_id, user.id, data.endpoint, key)

    @app.exception_handler(DomainError)
    async def domain_error(request: Request, error: DomainError):
        return JSONResponse(status_code=error.status, content={"error": {"code": error.code}})

    @app.exception_handler(idempotency.IdempotencyConflict)
    async def idempotency_conflict(request: Request, error: idempotency.IdempotencyConflict):
        return JSONResponse(status_code=409, content={"error": {"code": error.code}, "detail": error.detail})

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, error: RequestValidationError):
        # Pydantic's default error includes the submitted input, potentially including API keys.
        return JSONResponse(
            status_code=422,
            content={
                "error": {"code": "invalid_request"},
                "fields": [{"loc": list(e["loc"]), "type": e["type"]} for e in error.errors()],
            },
        )

    access_logger = logging.getLogger("uvicorn.error")

    @app.middleware("http")
    async def headers(request, call_next):
        start = monotonic()
        request_id = uid()
        status = 500
        try:
            response = await call_next(request)
            status = response.status_code
        finally:
            route = getattr(request.scope.get("route"), "path", None) or "<unmatched>"
            access_logger.info(
                "http_request request_id=%s route=%s status=%d duration_ms=%.1f",
                request_id, route, status, (monotonic() - start) * 1000,
            )
        response.headers["X-Request-ID"] = request_id
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Cache-Control"] = "no-store"
        if not request.url.path.startswith(("/docs", "/redoc")):
            response.headers["Content-Security-Policy"] = (
                "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
                "connect-src 'self'; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
            )
        return response

    @app.get("/health", response_model=dict)
    @app.get("/health/live", response_model=dict)
    def health(response: Response):
        from .execution_contract import code_fingerprint

        response.headers["X-Ledger-Code-Fingerprint"] = code_fingerprint()
        return {"status": "ok", "version": "0.1.0"}

    readiness_lock = Lock()
    readiness_cache = {"until": 0.0, "result": None}

    @app.get("/health/ready", response_model=dict)
    def ready():
        with readiness_lock:
            if monotonic() >= readiness_cache["until"]:
                readiness_cache["result"] = readiness(settings)
                readiness_cache["until"] = monotonic() + 5
            result = readiness_cache["result"]
        return JSONResponse(result, status_code=200 if result["status"] == "ready" else 503)

    def idempotent(response, session, endpoint, project_id, key, payload, actor_id, creation, model):
        try:
            normalized = idempotency.normalize_key(key)
        except ValueError:
            raise DomainError("idempotency_key_invalid", 400) from None
        with request_fences.acceptance_guard(session, project_id, actor_id, endpoint, normalized):
            return idempotent_unlocked(
                response, session, endpoint, project_id, normalized, payload, actor_id, creation, model
            )

    def idempotent_unlocked(response, session, endpoint, project_id, key, payload, actor_id, creation, model):
        """Run a create operation once per Idempotency-Key and replay the first result.

        A dropped connection made "created" and "never arrived" indistinguishable; a
        naive retry silently enqueued a second paid job or a duplicate candidate.
        """
        try:
            normalized = idempotency.normalize_key(key)
        except ValueError:
            raise DomainError("idempotency_key_invalid", 400) from None
        # Reuse a pre-upgrade record only for its original authorized actor.
        legacy = idempotency.existing_record(session, project_id, endpoint, normalized)
        if legacy and legacy.actor_id == actor_id:
            resource = idempotency.replay_result(
                session, legacy, idempotency.request_fingerprint(payload), model
            )
            if resource is not None:
                response.headers.update(idempotency.replay_headers(resource.id, True))
                return row_dict(resource)
        # Existing keys are project-scoped. Add the caller to the logical route
        # without rewriting historical records or changing the key constraint.
        endpoint = f"{endpoint}:{actor_id}"
        resource_id = uid()
        record, replayed = idempotency.accept(
            session,
            project_id=project_id,
            endpoint=endpoint,
            key=normalized,
            payload=payload,
            actor_id=actor_id,
            resource_id=resource_id,
            model=model,
        )
        if replayed:
            payload, headers = row_dict(record), idempotency.replay_headers(record.id, True)
        else:
            try:
                resource = creation(resource_id, record)
            except IntegrityError:
                # A concurrent request with the same key won the unique constraint.
                session.rollback()
                prior = idempotency.existing_record(session, project_id, endpoint, normalized)
                if prior is None:
                    raise
                replay = idempotency.replay_result(
                    session, prior, idempotency.request_fingerprint(payload), model
                )
                if replay is None:  # pragma: no cover - only on an unrelated constraint
                    raise
                payload, headers = row_dict(replay), idempotency.replay_headers(prior.resource_id, True)
            else:
                payload, headers = row_dict(resource), idempotency.replay_headers(resource_id, False)
        response.headers.update(headers)
        return payload

    @app.get("/api/me", response_model=dict)
    def me(user=Depends(actor)):
        return member_credentials.public_actor(user)

    @app.get("/api/projects", response_model=list[dict])
    def projects(user=Depends(actor), session=Depends(db_session)):
        return [
            {**row_dict(p), "member_role": role}
            for p, role in session.execute(
                select(Project, Membership.role)
                .join(Membership)
                .where(Membership.actor_id == user.id)
                .order_by(Project.created_at)
            )
        ]

    @app.post("/api/projects", response_model=dict, status_code=201)
    def project_create(data: ProjectInput, user=Depends(actor), session=Depends(db_session)):
        return row_dict(create_project(session, user.id, data))

    @app.post("/api/projects/{project_id}/members", response_model=dict)
    def member_add(project_id: str, data: MembershipInput, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id, owner=True)
        if not session.get(Actor, data.actor_id):
            raise DomainError("actor_not_found", 404)
        if data.actor_id == user.id:
            raise DomainError("cannot_change_own_owner_role", 409)
        member = session.get(Membership, (project_id, data.actor_id))
        if member:
            member.role = data.role
        else:
            member = Membership(project_id=project_id, **data.model_dump())
            session.add(member)
        session.commit()
        return row_dict(member)

    @app.get("/api/projects/{project_id}/members", response_model=list[dict])
    def member_list(project_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        return [
            {"actor_id": a.id, "name": a.name, "role": m.role}
            for a, m in session.execute(
                select(Actor, Membership).join(Membership).where(Membership.project_id == project_id)
            )
        ]

    @app.get("/api/projects/{project_id}/work-relations", response_model=dict)
    def relation_list(project_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        return {
            "current": work_relations.current_relations(session, project_id),
            "history": [work_relations.view(session, r) for r in work_relations.records(session, project_id)],
        }

    @app.post("/api/projects/{project_id}/work-relations", response_model=dict, status_code=201)
    def relation_save(
        project_id: str, data: work_relations.RelationInput, user=Depends(actor), session=Depends(db_session)
    ):
        return work_relations.save_relation(session, project_id, user.id, data)

    @app.get("/api/projects/{project_id}/work-relations/page", response_model=work_relations.RelationPage)
    def relation_page(
        project_id: str,
        mode: Literal["current", "history"] = "current",
        offset: int = Query(default=0, ge=0, le=1000000),
        limit: int = Query(default=20, ge=1, le=50),
        revision: str | None = Query(default=None, pattern="^[a-f0-9]{64}$"),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        return work_relations.relation_page(session, project_id, mode, offset, limit, revision)

    @app.get(
        "/api/projects/{project_id}/work-relations/records/{record_id}",
        response_model=work_relations.RelationDetail,
    )
    def relation_detail(project_id: str, record_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        return work_relations.relation_detail(session, project_id, record_id)

    @app.get("/api/projects/{project_id}/work-relations/pair", response_model=work_relations.RelationPair)
    def relation_pair(
        project_id: str,
        left_id: str = Query(min_length=1, max_length=200),
        right_id: str = Query(min_length=1, max_length=200),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        return work_relations.pair_relation(session, project_id, left_id, right_id)

    @app.get("/api/projects/{project_id}/evaluations", response_model=list[dict])
    def evaluation_list(project_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        return [
            {
                "id": b.id,
                "name": b.name,
                "created_at": b.created_at,
                "purpose": b.snapshot["purpose"],
                "case_count": len(b.snapshot["cases"]),
            }
            for b in session.scalars(
                select(EvaluationBatch)
                .where(EvaluationBatch.project_id == project_id)
                .order_by(EvaluationBatch.created_at.desc())
            )
        ]

    @app.post("/api/projects/{project_id}/evaluations", response_model=dict, status_code=201)
    def evaluation_create(
        project_id: str,
        data: evaluation.EvaluationCreate,
        response: Response,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id, owner=True)
        try:
            key = idempotency.normalize_key(idempotency_key)
        except ValueError:
            raise DomainError("idempotency_key_invalid", 400) from None
        with request_fences.acceptance_guard(session, project_id, user.id, "evaluations", key):
            require_member(session, project_id, user.id, owner=True)
            result = idempotent_unlocked(
                response,
                session,
                "evaluations",
                project_id,
                key,
                data.model_dump(),
                user.id,
                lambda resource_id, record: evaluation.create_batch(
                    session,
                    project_id,
                    user.id,
                    data,
                    batch_id=resource_id,
                    idempotency_record=record,
                    return_resource=True,
                ),
                EvaluationBatch,
            )
            if digest(result["snapshot"]) != result["fingerprint"]:
                raise DomainError("evaluation_snapshot_integrity_failed", 409)
            response.headers["Location"] = f"/api/projects/{project_id}/evaluations/{result['id']}"
            return {name: result[name] for name in ("id", "name", "fingerprint")}

    @app.get("/api/projects/{project_id}/evaluations/{batch_id}", response_model=dict)
    def evaluation_get(project_id: str, batch_id: str, user=Depends(actor), session=Depends(db_session)):
        batch = evaluation.get_batch(session, project_id, batch_id, user.id)
        return evaluation.batch_view(session, batch, user.id)

    @app.post(
        "/api/projects/{project_id}/evaluations/{batch_id}/cases/{case_id}/ratings", response_model=dict
    )
    def evaluation_rate(
        project_id: str,
        batch_id: str,
        case_id: str,
        data: evaluation.RatingInput,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return evaluation.submit_rating(session, project_id, batch_id, case_id, user.id, data)

    @app.post(
        "/api/projects/{project_id}/evaluations/{batch_id}/cases/{case_id}/adjudication", response_model=dict
    )
    def evaluation_adjudicate(
        project_id: str,
        batch_id: str,
        case_id: str,
        data: evaluation.RatingInput,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return evaluation.submit_rating(
            session, project_id, batch_id, case_id, user.id, data, adjudicate=True
        )

    @app.get("/api/projects/{project_id}/candidates", response_model=list[dict])
    def candidates(project_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        # One grouped query for the whole project; previously every row rebuilt a
        # full candidate card (about twelve queries each).
        assessments = project_pending_assessments(session, project_id)
        priority_context = priorities.project_context(session, project_id)
        return [
            {
                **row_dict(c),
                "pending_assessment": assessments.get(c.id),
                "priority": priorities.view(c, priority_context, assessments.get(c.id)),
            }
            for c in session.scalars(
                select(Candidate).where(Candidate.project_id == project_id).order_by(Candidate.created_at)
            )
        ]

    @app.post("/api/projects/{project_id}/candidates/{candidate_id}/priority", response_model=dict)
    def assess_priority(
        project_id: str,
        candidate_id: str,
        data: priorities.PriorityInput,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return priorities.assess(session, project_id, candidate_id, user.id, data)

    @app.get("/api/projects/{project_id}/budget", response_model=project_budget.BudgetView)
    def budget_status(project_id: str, user=Depends(actor), session=Depends(db_session)):
        member = require_member(session, project_id, user.id)
        return {**project_budget.view(session, project_id), "can_configure": member.role == "owner"}

    @app.put("/api/projects/{project_id}/budget", response_model=project_budget.BudgetView)
    def budget_save(
        project_id: str, data: project_budget.BudgetInput, user=Depends(actor), session=Depends(db_session)
    ):
        require_member(session, project_id, user.id, owner=True)
        return {**project_budget.configure(session, project_id, user.id, data), "can_configure": True}

    @app.get("/api/projects/{project_id}/calls", response_model=CallPage)
    def call_history_list(
        project_id: str,
        page: int = Query(1, ge=1, le=1_000_000),
        page_size: int = Query(20, ge=1, le=100),
        status: Literal["all", "unknown"] = "all",
        month: str | None = Query(None, max_length=7),
        known_revision: str | None = Query(None, max_length=100),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        return call_page(
            session,
            project_id,
            page=page,
            page_size=page_size,
            status=status,
            month=month,
            known_revision=known_revision,
        )

    @app.get("/api/projects/{project_id}/calls/{account_id}", response_model=CallDetail)
    def call_history_detail(
        project_id: str,
        account_id: str,
        before_revision: int | None = Query(None, ge=1, le=2_147_483_647),
        known_revision: int | None = Query(None, ge=1, le=2_147_483_647),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        return call_detail(
            session,
            project_id,
            account_id,
            user.id,
            before_revision=before_revision,
            known_revision=known_revision,
        )

    @app.get("/api/projects/{project_id}/model-settings", response_model=dict)
    def model_status(project_id: str, user=Depends(actor), session=Depends(db_session)):
        member = require_member(session, project_id, user.id)
        owner = member.role == "owner"
        return {**public_status(settings, project_id, session, include_profiles=owner), "can_configure": owner}

    @app.put("/api/projects/{project_id}/model-settings", response_model=dict)
    def model_save(
        project_id: str, data: ModelSettingsInput | ModelKeyInput, user=Depends(actor), session=Depends(db_session)
    ):
        require_member(session, project_id, user.id, owner=True)
        return {**save_config(settings, project_id, data, session), "can_configure": True}

    @app.post("/api/projects/{project_id}/model-settings/profiles/{connection}/refresh", response_model=dict)
    def model_refresh(project_id: str, connection: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id, owner=True)
        return {**refresh_models(settings, project_id, connection, session), "can_configure": True}

    @app.put("/api/projects/{project_id}/model-settings/profiles/{profile_id}", response_model=dict)
    def model_activate(project_id: str, profile_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id, owner=True)
        return {**select_profile(settings, project_id, profile_id, session), "can_configure": True}

    @app.delete("/api/projects/{project_id}/model-settings/profiles/{profile_id}", response_model=dict)
    def model_remove(project_id: str, profile_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id, owner=True)
        return {**select_profile(settings, project_id, profile_id, session, remove=True), "can_configure": True}

    @app.get("/api/projects/{project_id}/source-settings", response_model=dict)
    def source_status(project_id: str, user=Depends(actor), session=Depends(db_session)):
        member = require_member(session, project_id, user.id)
        return {**source_config.public_status(settings, project_id), "can_configure": member.role == "owner"}

    @app.put("/api/projects/{project_id}/source-settings", response_model=dict)
    def source_save(
        project_id: str,
        data: source_config.SourceSettingsInput,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id, owner=True)
        return source_config.save_config(settings, project_id, data)

    @app.put("/api/projects/{project_id}/policy", response_model=dict)
    def project_policy(project_id: str, data: ProjectInput, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id, owner=True)
        project = session.get(Project, project_id)
        project.name = data.name
        project.config = {**project.config, **data.model_dump(exclude={"name"}, exclude_unset=True)}
        session.commit()
        return row_dict(project)

    @app.get("/api/projects/{project_id}/discovery-index", response_model=list[dict])
    def discovery_index(project_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        return [
            dict(row)
            for row in session.execute(
                select(DiscoveryJob.id, DiscoveryJob.sync_revision)
                .where(DiscoveryJob.project_id == project_id)
                .order_by(DiscoveryJob.created_at.desc(), DiscoveryJob.id.desc())
            ).mappings()
        ]

    @app.get("/api/projects/{project_id}/discovery-records", response_model=list[dict])
    def discovery_records(
        project_id: str,
        ids: Annotated[list[str], Query(min_length=1, max_length=20)],
        view: Literal["full", "workspace"] = "full",
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        if any(len(identifier) > 36 for identifier in ids):
            raise DomainError("invalid_discovery_ids", 422)
        if view == "workspace":
            # Retain scientific relations for cross-round views, but never load
            # operational traces into the initial history list.
            columns = [c for c in DiscoveryJob.__table__.columns if c.name not in {"events", "calls"}]
            rows = list(
                session.execute(
                    select(*columns).where(DiscoveryJob.project_id == project_id, DiscoveryJob.id.in_(ids))
                ).mappings()
            )
            if len(rows) != len(set(ids)):
                raise DomainError("discovery_not_found", 404)
            return discovery_records_view(session, project_id, rows, include_reading_steps=False)
        jobs = list(
            session.scalars(
                select(DiscoveryJob).where(DiscoveryJob.project_id == project_id, DiscoveryJob.id.in_(ids))
            )
        )
        if len(jobs) != len(set(ids)):
            raise DomainError("discovery_not_found", 404)
        return discovery_records_view(session, project_id, [row_dict(job) for job in jobs])

    @app.get("/api/projects/{project_id}/discoveries", response_model=list[dict])
    def discovery_list(project_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        return discovery_records_view(
            session,
            project_id,
            [
                row_dict(job)
                for job in session.scalars(
                    select(DiscoveryJob)
                    .where(DiscoveryJob.project_id == project_id)
                    .order_by(DiscoveryJob.created_at.desc())
                )
            ],
        )

    @app.post("/api/projects/{project_id}/discoveries", response_model=dict, status_code=202)
    def discovery_create(
        project_id: str,
        data: DiscoveryInput,
        response: Response,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id, write=True)
        payload = data.model_dump(mode="json")
        for key in ("conditions", "scope_reply"):
            if payload[key] is None:
                payload.pop(key)
        return idempotent(
            response,
            session,
            "discoveries",
            project_id,
            idempotency_key,
            payload,
            user.id,
            lambda resource_id, record: enqueue_discovery(
                session=session,
                settings=settings,
                project_id=project_id,
                actor_id=user.id,
                request=data,
                resource_id=resource_id,
                idempotency=record,
            ),
            DiscoveryJob,
        )

    @app.get("/api/projects/{project_id}/discoveries/{job_id}", response_model=dict)
    def discovery_get(project_id: str, job_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        job = session.get(DiscoveryJob, job_id)
        if not job or job.project_id != project_id:
            raise DomainError("discovery_not_found", 404)
        return discovery_view(session, job)

    @app.get("/api/projects/{project_id}/discoveries/{job_id}/quality", response_model=dict)
    def discovery_quality_get(project_id: str, job_id: str, user=Depends(actor), session=Depends(db_session)):
        from .quality_report import discovery_quality

        require_member(session, project_id, user.id)
        job = session.get(DiscoveryJob, job_id)
        if not job or job.project_id != project_id:
            raise DomainError("discovery_not_found", 404)
        return discovery_quality(session, job)

    @app.get("/api/projects/{project_id}/discoveries/{job_id}/resume-plan", response_model=dict)
    def discovery_resume_get(project_id: str, job_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id, write=True)
        job = session.get(DiscoveryJob, job_id)
        if not job or job.project_id != project_id:
            raise DomainError("discovery_not_found", 404)
        return discovery_resume_plan(session, settings, job)

    @app.post("/api/projects/{project_id}/discoveries/{job_id}/resume", response_model=dict, status_code=202)
    def discovery_resume_post(
        project_id: str, job_id: str, data: ResumeInput, user=Depends(actor), session=Depends(db_session)
    ):
        require_member(session, project_id, user.id, write=True)
        job = resume_discovery(session, settings, project_id, job_id, user.id, data)
        return discovery_view(session, job)

    @app.post("/api/projects/{project_id}/discoveries/{job_id}/cancel", response_model=dict)
    def discovery_cancel(project_id: str, job_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id, write=True)
        job = session.get(DiscoveryJob, job_id)
        if not job or job.project_id != project_id:
            raise DomainError("discovery_not_found", 404)
        if job.status in {"queued", "running"}:
            job.cancel_requested = True
            if job.status == "queued":
                job.status = "cancelled"
            session.commit()
        return row_dict(job)

    @app.post("/api/projects/{project_id}/candidates", response_model=dict, status_code=201)
    def candidate_create(
        project_id: str,
        data: CandidateInput,
        response: Response,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id, write=True)
        return idempotent(
            response,
            session,
            "candidates",
            project_id,
            idempotency_key,
            data.model_dump(mode="json"),
            user.id,
            lambda resource_id, record: create_candidate(
                session=session,
                project_id=project_id,
                actor_id=user.id,
                data=data,
                resource_id=resource_id,
                idempotency=record,
            ),
            Candidate,
        )

    @app.get(
        "/api/projects/{project_id}/candidates/{candidate_id}/comparison-material-plan",
        response_model=MaterialComparisonPlan,
    )
    def selected_comparison_plan(
        project_id: str,
        candidate_id: str,
        source_job_id: Annotated[str, Query(min_length=36, max_length=36)],
        expected_version: Annotated[int, Query(ge=1)],
        ids: Annotated[list[str], Query(min_length=1, max_length=12)],
        reading: Literal["focused", "segmented"] = "focused",
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        try:
            selection = ComparisonSelection(
                source_job_id=source_job_id, expected_candidate_version=expected_version, document_ids=ids
            )
        except ValueError:
            raise DomainError("comparison_selection_invalid", 422) from None
        return comparison_plan(session, project_id, session.get(Candidate, candidate_id), selection, reading)

    @app.get("/api/projects/{project_id}/candidates/{candidate_id}/dataset-sources", response_model=dict)
    def experiment_source_lookup(
        project_id: str,
        candidate_id: str,
        q: str = Query(min_length=2, max_length=120),
        expected_version: int = Query(ge=1),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return dataset_source_lookup(
            session,
            project_id,
            candidate_id,
            user.id,
            expected_version,
            q,
        )

    @app.put("/api/projects/{project_id}/candidates/{candidate_id}/experiment", response_model=dict)
    def experiment_update(
        project_id: str,
        candidate_id: str,
        data: ExperimentRevision,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return row_dict(revise_experiment(session, project_id, candidate_id, user.id, data))

    @app.get("/api/projects/{project_id}/candidates/{candidate_id}", response_model=dict)
    def card(project_id: str, candidate_id: str, user=Depends(actor), session=Depends(db_session)):
        member = require_member(session, project_id, user.id)
        result = candidate_card(session, project_id, candidate_id)
        result["can_assess_priority"] = (
            member.role != "viewer"
            and result["candidate"]["created_by"] != user.id
            and result["candidate"]["lifecycle"] == "active"
        )
        result["can_record_pilot"] = member.role != "viewer" and result["candidate"]["lifecycle"] == "active"
        trial = result["pilots"]["latest"]
        result["can_review_pilot"] = bool(
            result["can_assess_priority"]
            and trial
            and trial["actor_id"] != user.id
            and result["pilots"]["status"] != "stale"
        )
        return result

    @app.post(
        "/api/projects/{project_id}/candidates/{candidate_id}/pilots", response_model=dict, status_code=201
    )
    def pilot_record(
        project_id: str,
        candidate_id: str,
        data: pilots.PilotInput,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return pilots.record(session, project_id, candidate_id, user.id, data)

    @app.post(
        "/api/projects/{project_id}/candidates/{candidate_id}/pilots/{pilot_id}/review", response_model=dict
    )
    def pilot_review(
        project_id: str,
        candidate_id: str,
        pilot_id: str,
        data: pilots.PilotReview,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return pilots.review(session, project_id, candidate_id, pilot_id, user.id, data)

    @app.get("/api/projects/{project_id}/candidates/{candidate_id}/export", response_class=PlainTextResponse)
    def export(project_id: str, candidate_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        return PlainTextResponse(
            export_markdown(candidate_card(session, project_id, candidate_id)),
            headers={"Content-Disposition": f'attachment; filename="{candidate_id}.md"'},
        )

    @app.post(
        "/api/projects/{project_id}/candidates/{candidate_id}/runs", response_model=dict, status_code=202
    )
    def run_create(
        project_id: str,
        candidate_id: str,
        data: RunInput,
        response: Response,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id, write=True)
        return idempotent(
            response,
            session,
            f"candidates/{candidate_id}/runs",
            project_id,
            idempotency_key,
            {"candidate_id": candidate_id, **data.model_dump(mode="json")},
            user.id,
            lambda resource_id, record: queue_run(
                session=session,
                project_id=project_id,
                candidate_id=candidate_id,
                protocol=data.protocol,
                resource_id=resource_id,
                idempotency=record,
            ),
            Run,
        )

    @app.get("/api/projects/{project_id}/candidates/{candidate_id}/handoff")
    def handoff_export(
        project_id: str,
        candidate_id: str,
        expected_version: int = Query(ge=1),
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        return Response(
            handoff_bundle(session, project_id, candidate_id, expected_version),
            media_type="application/zip",
            headers={
                "Content-Disposition": f'attachment; filename="research-{candidate_id}-v{expected_version}.zip"'
            },
        )

    @app.get("/api/projects/{project_id}/runs/{run_id}", response_model=dict)
    def run_get(project_id: str, run_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        run = session.get(Run, run_id)
        if run is None or run.project_id != project_id:
            raise DomainError("run_not_found", 404)
        return row_dict(run)

    @app.post(
        "/api/projects/{project_id}/candidates/{candidate_id}/ledger-decisions",
        response_model=dict,
        status_code=201,
    )
    def ledger_decision(
        project_id: str,
        candidate_id: str,
        data: LedgerDecision,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id, write=True)
        return row_dict(decide(session, project_id, candidate_id, user.id, data))

    @app.get("/api/projects/{project_id}/document-catalog/index", response_model=CatalogDirectory)
    def catalog_navigation(
        project_id: str,
        known_revision: Annotated[str | None, Query(pattern=r"^[a-f0-9]{64}$")] = None,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        return catalog_directory(session, project_id, known_revision)

    @app.get("/api/projects/{project_id}/document-catalog/page", response_model=CatalogPage)
    def catalog_paged(
        project_id: str,
        page: Annotated[int, Query(ge=1)] = 1,
        page_size: Annotated[int, Query(ge=1, le=100)] = 30,
        q: Annotated[str, Query(max_length=200)] = "",
        source: CatalogSource = "all",
        grouped: bool = False,
        discovery_id: str | None = None,
        expected_revision: Annotated[str | None, Query(pattern=r"^[a-f0-9]{64}$")] = None,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        result = catalog_page(
            session,
            project_id,
            page=page,
            page_size=page_size,
            q=q,
            source=source,
            grouped=grouped,
            discovery_id=discovery_id,
            expected_revision=expected_revision,
        )
        for item in result.items:
            item.identity_check = identifier_audit(item.content, item.external_id)
        return result

    def legacy_document_page(session, project_id, response, page, page_size):
        ids = session.scalars(
            select(Document.id)
            .where(Document.project_id == project_id)
            .order_by(Document.imported_at, Document.id)
            .offset((page - 1) * page_size)
            .limit(page_size + 1)
        ).all()
        if len(ids) > page_size:
            response.headers["X-Next-Page"] = str(page + 1)
        return ids[:page_size]

    @app.get("/api/projects/{project_id}/document-catalog", response_model=list[DocumentCatalogEntry])
    def catalog(
        project_id: str,
        response: Response,
        page: Annotated[int, Query(ge=1, le=1_000_000)] = 1,
        page_size: Annotated[int, Query(ge=1, le=100)] = 100,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        ids = legacy_document_page(session, project_id, response, page, page_size)
        return [document_identity_view(row) for row in document_catalog(session, project_id, document_ids=ids)]

    @app.get("/api/projects/{project_id}/documents", response_model=list[dict])
    def documents(
        project_id: str,
        response: Response,
        page: Annotated[int, Query(ge=1, le=1_000_000)] = 1,
        page_size: Annotated[int, Query(ge=1, le=100)] = 100,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id)
        ids = legacy_document_page(session, project_id, response, page, page_size)
        statement = (
            select(Document)
            .options(defer(Document.text, raiseload=True))
            .where(Document.project_id == project_id, Document.id.in_(ids))
            .order_by(Document.imported_at, Document.id)
        )
        return [row_dict(doc, exclude={"text"}) for doc in session.scalars(statement)]

    @app.get("/api/projects/{project_id}/documents/{document_id}", response_model=dict)
    def document_get(project_id: str, document_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        doc = session.get(Document, document_id)
        if doc is None or doc.project_id != project_id:
            raise DomainError("document_not_found", 404)
        return row_dict(doc)

    @app.post("/api/projects/{project_id}/documents/{document_id}/pdf")
    def document_pdf(
        project_id: str, document_id: str, online: bool = False, user=Depends(actor), session=Depends(db_session)
    ):
        require_member(session, project_id, user.id, write=online)
        doc = session.get(Document, document_id)
        if doc is None or doc.project_id != project_id:
            raise DomainError("document_not_found", 404)
        return pdf_response(session, project_id, doc, online)

    @app.post("/api/projects/{project_id}/idea-workspaces/{workspace_id}/turns/{turn_id}/papers/{document_id}/pdf")
    def workspace_paper_pdf(
        project_id: str, workspace_id: UUID, turn_id: UUID, document_id: UUID, online: bool = False,
        user=Depends(actor), session=Depends(db_session),
    ):
        doc = idea_workspace.paper_document(session, project_id, user.id, workspace_id, turn_id, document_id)
        if online:
            require_member(session, project_id, user.id, write=True)
        return pdf_response(session, project_id, doc, online)

    def pdf_response(session, project_id, doc, online):
        if online:
            if not session.get(Project, project_id).config.get("allow_external_queries"):
                raise DomainError("external_queries_disabled_for_project", 403)
            if doc.content.get("kind") not in {"paper", "technical_report"}:
                raise DomainError("pdf_unavailable", 404)
            result, raw = Acquisition(source_config.for_project(settings, project_id)).paper(doc, preview=True)
            if result.status == "source_identity_conflict":
                raise DomainError(result.status, 409)
            if raw is None:
                if result.status in {"no_public_copy", "not_pdf", "document_size_limit"}:
                    raise DomainError(result.status, 422)
                raise DomainError("pdf_unavailable", 502)
        else:
            provenance = doc.content.get("provenance", {})
            sha = provenance.get("raw_sha256")
            if not isinstance(sha, str) or not doc.version.startswith("body:" + sha[:32] + ":"):
                raise DomainError("raw_snapshot_unavailable", 409)
            raw = read_snapshot(settings, provenance)
        if not raw.startswith(b"%PDF-"):
            raise DomainError("pdf_unavailable", 422)
        return Response(raw, media_type="application/pdf", headers={
            "Content-Disposition": 'inline; filename="original.pdf"', "Cache-Control": "private, no-store"})

    @app.post("/api/projects/{project_id}/documents/{document_id}/reparse", response_model=dict)
    def document_reparse(
        project_id: str,
        document_id: str,
        data: ReparseInput | None = None,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        return row_dict(reparse_source(session, settings, project_id, user.id, document_id, data))

    @app.post("/api/projects/{project_id}/documents/upload", status_code=201)
    async def document_upload(
        project_id: str, request: Request, x_file_name: Annotated[str, Header()],
        user=Depends(actor), session=Depends(db_session),
    ):
        await run_in_threadpool(require_member, session, project_id, user.id, write=True)
        filename = Path(unquote(x_file_name)).name.strip()
        suffix = Path(filename).suffix.lower()
        if len(filename) > 1000 or "\x00" in filename or suffix not in {".pdf", ".txt", ".md", ".csv", ".tsv", ".json"}:
            raise DomainError("unsupported_upload_type", 415)
        limit = MAX_BYTES if suffix == ".pdf" else 4 * MAX_STORED_TEXT
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > limit:
                raise DomainError("document_size_limit" if suffix == ".pdf" else "upload_text_too_long", 413)
            raw.extend(chunk)
        return await run_in_threadpool(save_upload, session, settings, project_id, filename, raw)

    @app.post("/api/projects/{project_id}/documents", response_model=dict, status_code=201)
    def document_import(
        project_id: str, data: DocumentInput, user=Depends(actor), session=Depends(db_session)
    ):
        require_member(session, project_id, user.id, write=True)
        doc = import_document(session, project_id, data)
        session.commit()
        return row_dict(doc)

    @app.post("/api/projects/{project_id}/evidence", response_model=dict, status_code=201)
    def evidence_create(
        project_id: str, data: EvidenceInput, user=Depends(actor), session=Depends(db_session)
    ):
        require_member(session, project_id, user.id, write=True)
        evidence = add_evidence(session, project_id, data)
        session.commit()
        return row_dict(evidence)

    @app.post(
        "/api/projects/{project_id}/candidates/{candidate_id}/reviews", response_model=dict, status_code=201
    )
    def review(
        project_id: str,
        candidate_id: str,
        data: ReviewInput,
        user=Depends(actor),
        session=Depends(db_session),
    ):
        require_member(session, project_id, user.id, write=True)
        return row_dict(
            review_comparison(
                session, project_id, candidate_id, user.id, data.expected_candidate_version, data.comparison,
                verification=data.verification,
            )
        )

    static = Path(__file__).parent / "static"
    app.mount("/static", StaticFiles(directory=static), name="static")

    @app.get("/", include_in_schema=False)
    def index():
        return FileResponse(static / "workbench.html")

    return app
