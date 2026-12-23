import json

from sqlalchemy import select, update

from . import idempotency as _idempotency
from .comparison_review import comparison_review, comparison_review_markdown
from .dataset_lookup import source_evidence_view
from .db import (
    Candidate,
    Comparison,
    DiscoveryJob,
    Document,
    Evidence,
    LedgerEvent,
    Membership,
    ModelCall,
    Project,
    Run,
    SearchAttempt,
    digest,
)
from .discovery_read_views import discovery_records_view
from .policy import aggregate, latest_comparisons, verify_quote
from .research_contract import experiment_readiness
from .schemas import CandidateInput, DocumentInput, EvidenceInput, PairwiseComparison, ProjectInput, Protocol
from .source_identity import document_identity_view, identifier_audit


class DomainError(Exception):
    def __init__(self, code: str, status: int = 400):
        self.code, self.status = code, status


def require_member(session, project_id: str, actor_id: str, write: bool = False, owner: bool = False):
    member = session.get(Membership, (project_id, actor_id))
    if member is None:
        raise DomainError("project_not_found", 404)
    if (write and member.role == "viewer") or (owner and member.role != "owner"):
        raise DomainError("role_not_allowed", 403)
    return member


def candidate_for(session, project_id, candidate_id):
    candidate = session.get(Candidate, candidate_id)
    if candidate is None or candidate.project_id != project_id:
        raise DomainError("candidate_not_found", 404)
    return candidate


def create_project(session, actor_id: str, data: ProjectInput):
    project = Project(name=data.name, config=data.model_dump(exclude={"name"}))
    session.add(project)
    session.flush()
    session.add(Membership(project_id=project.id, actor_id=actor_id, role="owner"))
    session.commit()
    return project


def create_candidate(
    session,
    project_id: str,
    actor_id: str,
    data: CandidateInput,
    resource_id=None,
    idempotency=None,
):
    candidate = Candidate(
        **({"id": resource_id} if resource_id else {}),
        project_id=project_id,
        created_by=actor_id,
        content=data.model_dump(mode="json"),
    )
    session.add(candidate)
    _idempotency.commit_record(session, idempotency)
    session.flush()
    session.add(
        LedgerEvent(
            project_id=project_id,
            candidate_id=candidate.id,
            actor_id=actor_id,
            kind="candidate_created",
            payload={"version": 1, "content": candidate.content},
        )
    )
    session.commit()
    return candidate


def import_document(session, project_id: str, data: DocumentInput):
    text_hash = digest(data.text)
    existing = session.scalar(
        select(Document).where(
            Document.project_id == project_id,
            Document.external_id == data.external_id,
            Document.version == data.version,
            Document.text_hash == text_hash,
        )
    )
    if existing:
        return existing
    doc = Document(
        project_id=project_id,
        external_id=data.external_id,
        version=data.version,
        text_hash=text_hash,
        parse_hash=digest({"text_hash": text_hash, "parser": "plain-text/1"}),
        content=data.model_dump(mode="json", exclude={"text"}),
        text=data.text,
    )
    session.add(doc)
    session.flush()
    from .ledger_updates import record_document_update

    record_document_update(session, doc)
    return doc


def add_evidence(session, project_id: str, data: EvidenceInput):
    doc = session.get(Document, data.document_id)
    if doc is None or doc.project_id != project_id:
        raise DomainError("document_not_found", 404)
    if not verify_quote(doc.text, data.start, data.end, data.quote):
        raise DomainError("quote_does_not_match_source", 422)
    existing = session.scalar(
        select(Evidence).where(
            Evidence.document_id == doc.id, Evidence.start == data.start, Evidence.end == data.end
        )
    )
    if existing:
        return existing
    evidence = Evidence(project_id=project_id, parse_hash=doc.parse_hash, **data.model_dump())
    session.add(evidence)
    session.flush()
    return evidence


def validate_comparison(session, project_id: str, data: PairwiseComparison, *, additional_evidence_ids=()):
    doc = session.get(Document, data.document_id)
    if doc is None or doc.project_id != project_id:
        raise DomainError("document_not_found", 404)
    if doc.content["kind"] not in {"paper", "technical_report", "synthetic"}:
        raise DomainError("lead_source_cannot_establish_scientific_comparison", 422)
    if identifier_audit(doc.content, doc.external_id)["status"] == "conflict" and any(
        facet["verdict"] != "unknown" for facet in data.facets.model_dump().values()
    ):
        raise DomainError("source_identity_conflict", 422)
    evidence_ids = {eid for f in data.facets.model_dump().values() for eid in f["evidence_ids"]}
    for eid in evidence_ids.union(additional_evidence_ids):
        ev = session.get(Evidence, eid)
        if ev is None or ev.project_id != project_id or ev.document_id != doc.id:
            raise DomainError("evidence_not_bound_to_comparison_document", 422)
        if ev.parse_hash != doc.parse_hash or not verify_quote(doc.text, ev.start, ev.end, ev.quote):
            raise DomainError("evidence_integrity_failed", 422)


def review_comparison(session, project_id, candidate_id, actor_id, expected_version, comparison, *, verification=None):
    candidate = candidate_for(session, project_id, candidate_id)
    if candidate.lifecycle != "active":
        raise DomainError("candidate_not_active", 409)
    if candidate.created_by == actor_id:
        raise DomainError("independent_reviewer_required", 409)
    validate_comparison(session, project_id, comparison)
    audit = None
    if verification:
        from .idea_verification import review_audit

        audit = review_audit(session, candidate, comparison, verification)
        if verification.claims == ["P1"]:
            # Background facts never supersede the candidate's core comparison.
            changed = session.execute(update(Candidate).where(
                Candidate.id == candidate_id, Candidate.version == expected_version
            ).values(version=expected_version + 1))
            if changed.rowcount != 1:
                session.rollback()
                raise DomainError("candidate_version_conflict", 409)
            event = LedgerEvent(project_id=project_id, candidate_id=candidate_id, actor_id=actor_id,
                kind="verification_background_reviewed", payload={
                    "before": {"version": expected_version}, "after": {"version": expected_version+1},
                    "verification": audit,
                })
            session.add(event)
            session.commit()
            return event
    latest = list(
        session.scalars(
            select(Comparison)
            .where(
                Comparison.project_id == project_id,
                Comparison.candidate_id == candidate_id,
                Comparison.review_status == "human_confirmed",
            )
            .order_by(Comparison.created_at)
        )
    )
    # Immutable comparison history; latest review per work is the current view.
    by_doc = {c.document_id: PairwiseComparison.model_validate(c.content) for c in latest}
    by_doc[comparison.document_id] = comparison
    novelty = aggregate(list(by_doc.values()), complete=False)
    before = {"novelty": candidate.novelty, "version": candidate.version}
    changed = session.execute(
        update(Candidate)
        .where(Candidate.id == candidate_id, Candidate.version == expected_version)
        .values(version=expected_version + 1, novelty=novelty, review_status="human_confirmed")
    )
    if changed.rowcount != 1:
        session.rollback()
        raise DomainError("candidate_version_conflict", 409)
    row = Comparison(
        project_id=project_id,
        candidate_id=candidate_id,
        document_id=comparison.document_id,
        content=comparison.model_dump(),
        author_id=actor_id,
        review_status="human_confirmed",
    )
    session.add(row)
    session.flush()
    session.add(
        LedgerEvent(
            project_id=project_id,
            candidate_id=candidate_id,
            actor_id=actor_id,
            kind="human_comparison_recorded",
            payload={
                "before": before,
                "after": {"novelty": novelty, "version": expected_version + 1},
                "comparison_id": row.id,
                **({"verification": audit} if audit else {}),
            },
        )
    )
    session.commit()
    return row


def queue_run(
    session, project_id, candidate_id, protocol: Protocol, resource_id=None, idempotency=None
):
    candidate = candidate_for(session, project_id, candidate_id)
    if candidate.lifecycle != "active":
        raise DomainError("candidate_not_active", 409)
    project = session.get(Project, project_id)
    if protocol.mode == "online" and not project.config.get("allow_external_queries"):
        raise DomainError("external_queries_disabled_for_project", 409)
    if protocol.use_model and not project.config.get("allow_model_egress"):
        raise DomainError("model_egress_disabled_for_project", 409)
    docs = list(
        session.scalars(
            select(Document).where(Document.project_id == project_id).order_by(Document.imported_at)
        )
    )
    run = Run(
        **({"id": resource_id} if resource_id else {}),
        project_id=project_id,
        candidate_id=candidate_id,
        protocol=protocol.model_dump(mode="json"),
        input_snapshot={
            "candidate_version": candidate.version,
            "candidate": candidate.content,
            "local_document_ids": [d.id for d in docs],
        },
    )
    session.add(run)
    _idempotency.commit_record(session, idempotency)
    session.commit()
    return run


def row_dict(row, *, exclude=()):
    value = {c.name: getattr(row, c.name) for c in row.__table__.columns if c.name not in exclude}
    return document_identity_view(value) if isinstance(row, Document) else value


def record_assisted_comparison(session, project_id, candidate_id, run_id, comparison):
    """Import an explicitly attributed assistant reading; never claim human confirmation."""
    candidate_for(session, project_id, candidate_id)
    run = session.get(Run, run_id)
    if run is None or run.project_id != project_id or run.candidate_id != candidate_id:
        raise DomainError("run_not_found", 404)
    if run.status not in {"completed", "waiting_review"}:
        raise DomainError("retrieval_must_finish_before_assisted_comparison", 409)
    if comparison.document_id not in (run.result or {}).get("document_ids", []):
        raise DomainError("comparison_document_outside_run", 422)
    validate_comparison(session, project_id, comparison)
    content = comparison.model_dump()
    author = "assistant:codex-source-reading"
    existing = list(
        session.scalars(
            select(Comparison).where(
                Comparison.run_id == run_id,
                Comparison.document_id == comparison.document_id,
                Comparison.author_id == author,
            )
        )
    )
    if any(row.content == content for row in existing):
        return next(row for row in existing if row.content == content)
    row = Comparison(
        project_id=project_id,
        candidate_id=candidate_id,
        document_id=comparison.document_id,
        run_id=run_id,
        content=content,
        author_id=author,
        review_status="machine_checked",
    )
    session.add(row)
    session.flush()
    session.add(
        LedgerEvent(
            project_id=project_id,
            candidate_id=candidate_id,
            actor_id=author,
            kind="assistant_comparison_proposed",
            payload={
                "run_id": run_id,
                "comparison_id": row.id,
                "method": "assistant reading of fetched source text; not the application's configured model endpoint",
                "candidate_state_changed": False,
                "human_review_required": True,
            },
        )
    )
    session.commit()
    return row


def pending_assessment_snapshot(comparisons):
    """Aggregate the latest machine comparison per document, per candidate.

    Sole implementation: a human review supersedes the machine suggestion for that
    same document, and only the newest comparison counts. Order by (created_at, id)
    here as well as in SQL: callers may supply iterators or equal-timestamp history
    in a different order. The candidate card and list must agree.
    """
    grouped = {}
    for comparison in latest_comparisons(comparisons):
        if comparison.review_status == "machine_checked":
            grouped.setdefault(comparison.candidate_id, []).append(comparison)
    return {
        candidate_id: {
            "novelty": aggregate(
                [PairwiseComparison.model_validate(c.content) for c in rows], complete=False
            ),
            "comparison_count": len(rows),
            "authors": sorted({c.author_id for c in rows}),
            "human_review_required": True,
        }
        for candidate_id, rows in grouped.items()
    }


def project_pending_assessments(session, project_id):
    """One query for every candidate in a project instead of one card per candidate."""
    comparisons = session.scalars(
        select(Comparison)
        .where(Comparison.project_id == project_id)
        .order_by(Comparison.created_at, Comparison.id)
    )
    return pending_assessment_snapshot(comparisons)


def candidate_card(session, project_id, candidate_id):
    from . import pilots, priorities

    candidate = candidate_for(session, project_id, candidate_id)
    from .ledger_updates import pending_documents

    events = list(
        session.scalars(
            select(LedgerEvent)
            .where(LedgerEvent.project_id == project_id, LedgerEvent.candidate_id == candidate.id)
            .order_by(LedgerEvent.created_at)
        )
    )
    pending_ids = pending_documents(events)
    outgoing = [e for e in events if e.kind == "ledger_decision_recorded"]
    latest_decision = outgoing[-1] if outgoing else None
    merge_target = None
    if latest_decision and latest_decision.payload.get("merge_target_id"):
        target = candidate_for(session, project_id, latest_decision.payload["merge_target_id"])
        merge_target = {"id": target.id, "title": target.content["title"], "lifecycle": target.lifecycle}
    merged_sources = []
    for event in events:
        if event.kind == "candidate_merged_in":
            source = candidate_for(session, project_id, event.payload["source_candidate_id"])
            merged_sources.append(
                {
                    "id": source.id,
                    "title": source.content["title"],
                    "event_id": event.id,
                    "reason": event.payload["reason"],
                }
            )
    reassessment_ids = [
        e.payload["discovery_id"]
        for e in events
        if e.kind in {"reassessment_requested", "candidate_duplicate_linked"}
    ]
    origin = candidate.content.get("discovery_origin") or {}
    history_ids = set(reassessment_ids)
    if origin.get("job_id"):
        history_ids.add(origin["job_id"])
    history_ids.update(e.payload["discovery_id"] for e in events if e.payload.get("discovery_id"))
    discovery_history = list(
        session.scalars(
            select(DiscoveryJob)
            .where(DiscoveryJob.project_id == project_id, DiscoveryJob.id.in_(history_ids))
            .order_by(DiscoveryJob.created_at, DiscoveryJob.id)
        )
    )
    history_by_id = {j.id: j for j in discovery_history}
    latest_reassessment = next(
        (history_by_id[jid] for jid in reversed(reassessment_ids) if jid in history_by_id), None
    )
    runs = list(
        session.scalars(
            select(Run)
            .where(Run.project_id == project_id, Run.candidate_id == candidate.id)
            .order_by(Run.created_at)
        )
    )
    comparisons = list(
        session.scalars(
            select(Comparison)
            .where(Comparison.project_id == project_id, Comparison.candidate_id == candidate.id)
            .order_by(Comparison.created_at, Comparison.id)
        )
    )
    doc_ids = {c.document_id for c in comparisons} | pending_ids
    # Acknowledgement resolves an obligation; it must not erase its source from the card.
    doc_ids.update(e.payload["document_id"] for e in events if e.kind == "new_evidence_review_needed")
    doc_ids.update(e["document_id"] for e in candidate.content.get("experiment_access_evidence", []))
    doc_ids.update(e["document_id"] for e in candidate.content.get("experiment_source_evidence", []))
    priority_eids = {eid for event in events if event.kind == "priority_assessed"
                     for key in ("value", "novelty", "feasibility")
                     for eid in event.payload[key]["evidence_ids"]}
    doc_ids.update(session.scalars(select(Evidence.document_id).where(
        Evidence.project_id == project_id, Evidence.id.in_(priority_eids)
    )))
    for job in discovery_history:
        doc_ids.update(job.result.get("document_ids", []))
        for attempt in job.attempts:
            doc_ids.update(attempt.get("document_ids", []))
    discovery = history_by_id.get(origin.get("job_id"))
    history_views = discovery_records_view(session, project_id, [row_dict(job) for job in discovery_history])
    views_by_id = {job["id"]: job for job in history_views}
    for run in runs:
        doc_ids.update((run.result or {}).get("document_ids", []))
    docs = list(
        session.scalars(select(Document).where(Document.project_id == project_id, Document.id.in_(doc_ids)))
    )
    evidence = list(
        session.scalars(
            select(Evidence).where(Evidence.project_id == project_id, Evidence.document_id.in_(doc_ids))
        )
    )
    run_ids = [r.id for r in runs]
    attempts = list(
        session.scalars(
            select(SearchAttempt).where(SearchAttempt.run_id.in_(run_ids)).order_by(SearchAttempt.created_at)
        )
    )
    calls = list(session.scalars(select(ModelCall).where(ModelCall.run_id.in_(run_ids))))
    events = list(
        session.scalars(
            select(LedgerEvent)
            .where(LedgerEvent.project_id == project_id, LedgerEvent.candidate_id == candidate.id)
            .order_by(LedgerEvent.created_at)
        )
    )
    # A later human review supersedes the machine suggestion for that same document.
    pending_assessment = pending_assessment_snapshot(comparisons).get(candidate.id)
    verification = None
    if latest_reassessment and latest_reassessment.result.get("verification_frame"):
        from .idea_verification import current_review

        verification = current_review(session, latest_reassessment, candidate, events,
                                      {c.id: c for c in comparisons})
    return {
        "verification": verification,
        "priority": priorities.view(candidate, priorities.project_context(session, project_id), pending_assessment),
        "pilots": pilots.summary(candidate, events),
        "latest_ledger_decision": row_dict(latest_decision) if latest_decision else None,
        "merge_target": merge_target,
        "merged_sources": merged_sources,
        "pending_document_ids": sorted(pending_ids),
        "latest_reassessment": views_by_id[latest_reassessment.id] if latest_reassessment else None,
        "pending_assessment": pending_assessment,
        "schema_version": "0.1",
        "experiment_readiness": experiment_readiness(candidate.content),
        "experiment_source_evidence": source_evidence_view(candidate.content, docs),
        "discovery": views_by_id[discovery.id] if discovery else None,
        "discovery_history": history_views,
        "candidate": row_dict(candidate),
        "runs": [row_dict(r) for r in runs],
        "comparisons": [row_dict(c) for c in comparisons],
        "comparison_review": comparison_review(project_id, candidate.id, comparisons, docs, evidence),
        "documents": [row_dict(d, exclude={"text"}) for d in docs],
        "evidence": [row_dict(e) for e in evidence],
        "search_attempts": [row_dict(a) for a in attempts],
        "model_calls": [row_dict(c) for c in calls],
        "events": [row_dict(e) for e in events],
        "recommendation_eligible": False,
        "limitations": [
            "V0.1 不认证研究空白或推荐资格；资源可行性尚待评估。",
            "未检索到不等于无人研究；原文匹配不等于语义成立。",
            "模型比较是待复核建议；独立成员复核后才修改候选判断。",
        ],
    }


def export_markdown(card):
    from .handoff import comparison_reading_markdown, experiment_markdown, source_identity_markdown

    c = card["candidate"]
    content = c["content"]
    lines = [
        f"# 候选方向：{content['title']}",
        "",
        f"- 版本：{c['version']}",
        f"- 空白类型：{content['gap_type']}",
        f"- 判断：{c['novelty']}",
        f"- 复核：{c['review_status']}",
        f"- 可行性：{c['feasibility']}",
        f"- 生命周期 / 新鲜度：{c['lifecycle']} / {c['freshness']}",
        "",
        content["claim"],
        "",
        "## 可推翻该候选的证据",
        "",
        content["overturning_evidence"],
        "",
        "## 假设与最小实验",
        "",
        content.get("hypothesis") or "待补充",
        "",
        content.get("minimum_experiment") or "待补充",
        "",
        "## 逐要素范围",
        "",
    ]
    lines.extend(f"- {k}：{v}" for k, v in content["facets"].items())
    priority = card.get("priority", {})
    rating = priority.get("assessment")
    lines.extend(["", "## 成员优先级评估", "", "分项量表不是概率，不相加；评分不认证科研新颖性。"])
    if rating:
        lines.append(f"评估人：{rating['actor_name']}；候选版本：{rating['candidate_version']}；"
                     f"时间：{rating['created_at']}；待重评：{priority['stale']}")
        for key in ("value", "novelty", "feasibility"):
            lines.append(f"- {key}：{rating[key]['score']}；{rating[key]['reason']}；"
                         f"证据：{', '.join(rating[key]['evidence_ids'])}")
    else:
        lines.append("尚无成员评分，保持未知。")
    lines.extend(["", "## 候选处理与合并交接", ""])
    decision = card.get("latest_ledger_decision")
    if decision:
        lines.append(f"- {decision['payload']['action']}：{decision['payload']['reason']}")
    target = card.get("merge_target")
    if target:
        lines.append(f"- 合并目标：{target['title']} ({target['id']})")
    for source in card.get("merged_sources", []):
        lines.append(f"- 合并来源：{source['title']} ({source['id']})；{source['reason']}")
    lines.append("处理操作不认证科学新颖性；原始卡片、证据与判断分别保留。")
    lines.extend(["", experiment_markdown(card), ""])
    pilot = card.get("pilots", {})
    lines.extend(["## 实际试跑与独立核对", "", f"记录状态：{pilot.get('status', 'none')}。成员填报/核对不认证科学结论；原始产物未自动下载或核验。"])
    if pilot.get("record_missing_fields"):
        lines.extend([
            "试跑记录缺少可核对内容：" + "、".join(pilot["record_missing_fields"]),
            "历史提交和核对决定保留；补充登记可核对的内容前，不能用于高可行性评估。",
            "",
        ])
    for event in pilot.get("history", []):
        payload = event["payload"]
        lines.append(f"- {event['kind']} · {event['created_at']} · {event['actor_id']} · V{payload['after_version']}")
        if event["kind"] == "pilot_recorded":
            lines.extend([f"  结果：{payload['outcome']}；{payload['results']}",
                          f"  原始产物：{payload['artifact_reference']}；SHA-256：{payload['artifact_sha256']}"])
        else:
            lines.append(f"  复核：{payload['decision']}；{payload['reason']}")
    lines.extend(["", "## 比较与原文证据", ""])
    for comparison in card["comparisons"]:
        lines.extend(
            [f"- {comparison['id']} / {comparison['review_status']}：{comparison['content']['rationale']}"]
        )
        lines.extend(
            f"  - {k}: {v['verdict']} ({', '.join(v['evidence_ids'])})"
            for k, v in comparison["content"]["facets"].items()
        )
    if card.get("comparison_review"):
        lines.extend(["", comparison_review_markdown(card["comparison_review"]), ""])
    for ev in card["evidence"]:
        lines.extend(
            [
                "",
                f"证据 {ev['id']}，文档 {ev['document_id']}，字符 [{ev['start']}, {ev['end']})",
                "",
                ev["quote"],
            ]
        )
    lines.extend(["", source_identity_markdown(card["documents"]), "", "## 来源与版本", ""])
    lines.extend(
        f"- {d['id']}: {d['content']['title']} ({d['content']['url']}); "
        f"version={d['version']}; sha256={d['text_hash']}"
        for d in card["documents"]
    )
    lines.extend(["", "## 实际检索记录", ""])
    lines.extend(
        f"- {a['created_at']} | {a['source']} | {a['query']} | {a['status']} | {a['details']}"
        for a in card["search_attempts"]
    )
    for job in card.get("discovery_history", []):
        lines.extend(
            [
                "",
                f"### 调研 {job['id']} · {job['status']}",
                "",
                f"- 创建时间：{job['created_at']}；最后更新时间：{job['updated_at']}",
                f"- 停止或错误原因：{job.get('error') or '未记录'}",
                f"- 请求边界与预算：{json.dumps(job['request'], ensure_ascii=False)}",
                f"- 已计费用或预留（USD）：{job['reserved_usd']}",
                "- 以下为整轮上下文，具体候选反证应按阶段中的候选 ID 核对。",
                "",
            ]
        )
        lines.extend(
            f"- {a.get('at', '未记录时间')} | {a.get('stage', '')} | {a['source']} | {a.get('query', '')} | {a['status']} | {a.get('details', {})}"
            for a in job["attempts"]
        )
        if not job["attempts"]:
            lines.append("本轮没有保存检索尝试，不等于完成检索。")
        lines.extend(["", comparison_reading_markdown(job, card), ""])
        lines.extend(["", f"- 模型调用记录数：{len(job['calls'])}；完整用量与预留见结构化账本。"])
    lines.extend(["", "## 限制", "", *card["limitations"], ""])
    return "\n".join(lines)
