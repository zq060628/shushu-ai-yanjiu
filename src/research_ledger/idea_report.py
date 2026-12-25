"""Read-only, workspace-scoped research report. All downloads use this same snapshot."""

import re
from html import escape
from typing import Literal
from urllib.parse import quote, urlsplit

from pydantic import Field, PrivateAttr

from . import assistant, gap_exploration, idea_handoff as handoff, idea_retrieval as retrieval
from . import idea_review as review, idea_verification as verification, priorities
from .db import Candidate, Document, digest, now
from .dataset_sources import usable_address
from .idea_scoop import AXES
from .policy import verify_quote
from .research_contract import experiment_readiness
from .research_index import citation_fields, locate_quote
from .schemas import GAP_LABELS, StrictModel
from .services import DomainError, pending_assessment_snapshot


class Direction(StrictModel):
    id: str
    node_id: str
    revision: int
    candidate_id: str
    candidate_version: int
    title: str
    gap_type: str
    gap_label: str
    analysis: dict | None = None
    minimum_claim: dict | None = None
    status: Literal["reviewed", "pending", "rejected", "inactive"]
    reason: str
    draft_version: str
    hypothesis_index: int
    identification_turn: str | None = None
    matrix_turn: str | None = None
    verification_turn: str | None = None
    job_id: str | None = None
    priority: dict | None = None
    question: str = ""
    boundary: dict | None = None
    uncertainty: list[str] = Field(default_factory=list)
    review: dict | None = None


class ResearchReport(StrictModel):
    schema_version: int = 1
    metadata: dict
    scope: list[dict] = Field(default_factory=list)
    executive_summary: dict = Field(default_factory=dict)
    landscape: list[dict] = Field(default_factory=list)
    literature_matrix: list[dict] = Field(default_factory=list)
    gaps: list[Direction] = Field(default_factory=list)
    novelty_checks: list[dict] = Field(default_factory=list)
    proposals: list[dict] = Field(default_factory=list)
    experiments: list[dict] = Field(default_factory=list)
    references: dict[str, dict] = Field(default_factory=dict)
    paper_files: list[dict] = Field(default_factory=list)
    evidence: dict[str, dict] = Field(default_factory=dict)
    rejected_directions: list[dict] = Field(default_factory=list)
    figures: list[dict] = Field(default_factory=list)
    limitations: list[str] = Field(default_factory=list)
    _spans: dict = PrivateAttr(default_factory=dict)

    def cite(self, doc, passage, turn_id):
        """A local S1.P1 or E1 is meaningful only within its original turn."""
        start, end = passage["start"], passage["end"]
        if (passage["source_id"] != doc.id or passage["version"] != doc.version
                or passage["parse_hash"] != doc.parse_hash or passage.get("text_hash", doc.text_hash) != doc.text_hash
                or not verify_quote(doc.text, start, end, passage["quote"])):
            raise DomainError("idea_material_changed", 409)
        origin = {"turn_id": turn_id, "passage_id": passage["passage_id"], "start": start, "end": end}
        # Matrix passages trim outer whitespace, while the comparison retains the original window.
        quote = passage["quote"]
        start += len(quote) - len(quote.lstrip())
        end -= len(quote) - len(quote.rstrip())
        key = (doc.id, doc.version, doc.parse_hash, start, end)
        if key not in self._spans:
            if doc.id not in self.references:
                self.references[doc.id] = {
                    "number": len(self.references) + 1, **retrieval.binding(doc),
                    **{k: doc.content.get(k) for k in ("title", "authors", "published_on", "url", "arxiv_id", "text_kind")},
                    **citation_fields(doc.content), **retrieval.paper_access(doc.content),
                }
            eid = f"E{len(self.evidence) + 1}"
            pages = [s["page"] for s in doc.content.get("segments", [])
                     if s.get("page") and s["start"] < end and start < s["end"]]
            self.evidence[eid] = {"source_id": doc.id, "version": doc.version, "parse_hash": doc.parse_hash,
                                  "start": start, "end": end, "quote": doc.text[start:end],
                                  "pages": list(dict.fromkeys(pages)), "origins": []}
            self._spans[key] = eid
        eid = self._spans[key]
        self.evidence[eid]["origins"].append(origin)
        return eid


def _inline_matrix(proof, docs):
    """Identification can read directly, with no standalone matrix turn."""
    rows, evidence = {}, []
    for field in proof["fields"]:
        did = field["document_id"]
        row = rows.setdefault(did, {"document_id": did, "fields": {}, "refs": {}, "relevance": field["relevance"]})
        row["fields"][field["field"]] = field["value"]
        row["refs"][field["field"]] = field["passage_ids"]
    for p in gap_exploration.passages(proof["sources"]):
        doc = docs.get(p["source_id"])
        if not doc:
            continue
        try:
            start, end, _ = locate_quote(doc.text, p["quote"])
        except ValueError:
            continue
        evidence.append({**p, "start": start, "end": end, "quote": doc.text[start:end],
                         "version": doc.version, "parse_hash": doc.parse_hash})
    return list(rows.values()), evidence


def _read_matrix(session, report, turn, origin, turns):
    survey = turn.response.get("survey", {})
    step = origin.response.get("matrix_source") or origin.context.get("retrieval")
    inline = not step
    if inline:
        step = origin.context["identification"]["source"]
    remote = origin.response.get("temporary_papers", {})
    bindings = step["bindings"]
    records = step["request"].get("records_turn")
    if step["request"].get("read_full_text"):
        bindings = [retrieval.binding(Document(**paper)) for paper in remote.values()]
    elif records and records != origin.request_id:
        parent = turns.get(records)
        if not parent or not handoff.receipt_valid(parent, matrix=True):
            raise DomainError("idea_receipt_mismatch", 409)
        remote = parent.response["temporary_papers"]
    docs = retrieval.selected_documents(session, origin.project_id, bindings, remote)
    if inline:
        rows, evidence = _inline_matrix(origin.response["identification_input"], docs)
        matrix = {}
    else:
        matrix = survey.get("matrix") or turn.response["retrieval"]
        rows = matrix["rows"]
        evidence = survey.get("matrix_evidence", turn.response["evidence"])
    refs = {e["passage_id"]: report.cite(docs[e["source_id"]], e, origin.request_id)
            for e in evidence if e["source_id"] in docs}
    methods = {}
    for row in rows:
        did = row["document_id"]
        cited = {k: [refs[i] for i in ids] for k, ids in row["refs"].items()
                 if ids and all(i in refs and report.evidence[refs[i]]["source_id"] == did for i in ids)}
        if not cited:
            continue
        if "method" in cited:
            methods[did] = (row["fields"]["method"], cited["method"])
        entry = {
            "turn_id": origin.request_id, "node_id": origin.request["node_id"], "document_id": did,
            "title": docs[did].content["title"], "version": docs[did].version, "relevance": row["relevance"],
            "themes": [theme["name"] for theme in matrix.get("themes", [])
                       if "method" in cited and did in theme["document_ids"]],
            "fields": {k: row["fields"][k] if k in cited else "未知" for k in retrieval.FIELDS},
            "refs": cited, "reading_scope": matrix.get("reading_scope", {}).get(did),
        }
        cell = row.get("table")
        if cell and all(i in refs and report.evidence[refs[i]]["source_id"] == did for i in cell["refs"]):
            entry["table"] = {**cell, "refs": [refs[i] for i in cell["refs"]]}
        report.literature_matrix.append(entry)
    for theme in matrix.get("themes", []):
        linked = [methods[did] for did in theme["document_ids"] if did in methods]
        if linked:
            report.landscape.append({
                "turn_id": origin.request_id, "heading": "方法对照 · " + theme["name"],
                "text": " / ".join(dict.fromkeys(text for text, _ in linked)),
                "refs": list(dict.fromkeys(ref for _, ids in linked for ref in ids)),
            })
    parts = {"新问题": "new_problem", "研究重心": "shift", "研究进展": "milestone"}
    paragraphs = {label: survey["summary"][k] for label, k in parts.items() if k in survey.get("summary", {})}
    paragraphs.update(survey.get("draft", {}).get("paragraphs", {}))
    for heading, p in paragraphs.items():
        if heading in survey.get("held", []):
            continue
        for part in (p, p.get("measurement")):
            if part and part["refs"] and all(i in refs for i in part["refs"]):
                report.landscape.append({"turn_id": turn.request_id, "heading": heading, "text": part["text"],
                                         "refs": [refs[i] for i in part["refs"]]})


def _scope(turn, kind, data, attempts):
    return {
        "turn_id": turn.request_id, "node_id": turn.request["node_id"], "kind": kind, "completed_at": turn.updated_at,
        **{k: data[k] for k in ("date_from", "date_to", "sources", "analysis_strategy", "work_count",
                                "years", "primary_count", "direct_count", "returned", "max_comparisons") if k in data},
        "queries": [{k: a[k] for k in ("source", "query", "route", "status", "returned", "truncated", "request_sent", "from_year", "to_year")
                     if k in a} for a in attempts],
    }


def _literature(session, report, nodes, turns):
    active = {(n["id"], n["revision"]) for n in nodes if n["state"] == "active"}
    matrices = {}
    for turn in turns.values():
        if (turn.request["node_id"], turn.request["revision"]) not in active:
            continue
        survey, read = turn.response.get("survey"), turn.response.get("retrieval")
        proof = turn.response.get("identification_input")
        if not (survey or read or proof):
            continue
        if not handoff.receipt_valid(turn, matrix=True):
            report.limitations.append("调研回执已变化，未采用该轮材料。")
            continue
        if survey or read:
            data = survey or read
            scope = _scope(turn, "调研" if survey else "文献检索与精读", data,
                           data.get("attempts", [])[data.get("reused_attempts", 0):])
            receipt = turn.response.get("matrix_receipt") or turn.response["receipt"]
            scope["missing"] = receipt["missing"]
            scope["status"] = receipt["status"]
            if survey:
                scope["pool_count"] = len(survey["pool"])
                scope["excluded"] = [{"title": p["title"], "reason": p["excluded"]} for p in survey["pool"]
                                     if p.get("excluded")]
            report.scope.append(scope)
            if receipt["status"] == "blocked" or data.get("reused_receipt"):
                continue
            if data.get("matrix") or data.get("rows"):
                # Summary / write turns share the frozen matrix and may supersede an earlier draft.
                matrices[data.get("matrix_turn", turn.request_id)] = turn
        elif proof.get("fields") and not turn.context["identification"].get("matrix_turn"):
            matrices[turn.request_id] = turn
    for identifier, turn in matrices.items():
        origin = turns.get(identifier)
        if not origin or not handoff.receipt_valid(origin, matrix=True):
            report.limitations.append("原始矩阵回执不可用，未引用相关结论。")
            continue
        try:
            _read_matrix(session, report, turn, origin, turns)
        except DomainError as error:
            if error.code not in {"idea_material_changed", "idea_receipt_mismatch"}:
                raise
            report.limitations.append("文献版本或原文位置已变化，相关矩阵需重新核验。")


def _comparison(report, session, direction, checked):
    data, source = checked["data"], checked["source"]
    direction.verification_turn = source.request_id
    direction.job_id = data["job_id"]
    scope = _scope(source, direction.id + " 正式反查", data["scope"], data["actual_queries"])
    scope["planned_complete"] = data["planned_complete"]
    report.scope.append(scope)
    aliases = {p["passage_id"]: report.cite(session.get(Document, p["source_id"]), p, source.request_id)
               for p in verification.quotations(session, data)}

    def linked(field):
        return {**field, "evidence_ids": [aliases[eid] for eid in field["evidence_ids"]]}

    claims = []
    for claim in data["claims"]:
        reviews = [{k: r[k] for k in ("event_id", "comparison_id", "reviewed_version", "after_version", "reason")}
                   for r in claim["reviews"]]
        claims.append({k: claim[k] for k in ("claim_id", "question", "coverage", "strongest", "remaining",
                                             "review_complete")} | {"reviews": reviews})
        if claim["claim_id"] == "P2":
            direction.question = claim["question"]
    comparisons = []
    for rec in data["comparisons"]:
        boundary = linked(rec["boundary"]) if rec["boundary"] else None
        if rec["claim_id"] == "P2" and rec["ref"] == claims[1]["strongest"]:
            direction.boundary = boundary
        comparisons.append({
            **{k: rec[k] for k in ("ref", "claim_id", "title", "same_experiment", "effect", "issues", "direct")},
            "document_id": rec["document"]["id"], "boundary": boundary,
            "facets": {k: linked(f) for k, f in rec["facets"].items()},
            "overlap": {k: linked(f) for k, f in rec.get("overlap", {}).items()},
            "locations": [g["location"] for g in rec["groups"]],
        })
    novelty = data["novelty"]
    if data["minimum_claim"]:
        direction.minimum_claim = linked(data["minimum_claim"])
    report.novelty_checks.append({
        "direction": direction.id, "claims": claims, "comparisons": comparisons,
        "contributions": [{**c, "papers": [linked(p) for p in c["papers"]]} for c in data["contributions"]],
        "minimum_claim": direction.minimum_claim,
        "novelty": {k: novelty[k] for k in ("closest", "level", "split", "summary")} if novelty else None,
    })
    return aliases


def _direction(session, report, root, node, number, history, turns, context):
    candidate = session.get(Candidate, node["candidate_id"])
    if not candidate or candidate.project_id != root.project_id:
        raise DomainError("idea_not_found", 404)
    choice = node["saved_choice"]
    checked = review.checked_verification(session, node, history)
    snapshot = review.review_snapshot(session, node, checked)
    inactive = candidate.lifecycle != "active" or node["state"] != "active"
    status = ("inactive" if inactive else "rejected" if snapshot.get("withdrawn")
              else "pending" if "reason" in snapshot else "reviewed")
    reason = ("已搁置、合并或撤回，原结论停用。" if inactive else
              snapshot.get("reason", "在本次核对范围内仍有未解对照，核心主张已通过独立复核。"))
    gap_type = candidate.content["gap_type"]
    d = Direction(id=f"C{number}", node_id=node["id"], revision=node["revision"],
                  candidate_id=candidate.id, candidate_version=candidate.version,
                  title=candidate.content["title"], gap_type=gap_type,
                  gap_label=GAP_LABELS.get(gap_type, {"coverage_gap": "覆盖范围不足", "unacceptable_cost": "成本过高",
                                                    "untested_combination": "未验证组合"}.get(gap_type, gap_type)),
                  status=status, reason=reason, draft_version=choice["version_id"],
                  hypothesis_index=choice["hypothesis_index"])
    report.gaps.append(d)
    if inactive:
        return
    priority = priorities.view(candidate, context, pending_assessment_snapshot(
        c for c in context[2] if c.candidate_id == candidate.id).get(candidate.id))
    if priority["assessment"] or priority["bucket"] == "blocked":
        d.priority = {k: priority[k] for k in ("scores", "stale", "bucket", "reasons")}
    preview = assistant.owned(session, root.project_id, root.actor_id, d.draft_version)
    if preview and preview.context.get("idea_workspace", {}).get("workspace_id") == root.request_id:
        origin = turns.get(preview.context["agent_run_id"])
        if origin and handoff.receipt_valid(origin):
            d.identification_turn = origin.request_id
            check = preview.context.get("identification_check")
            if check:
                d.matrix_turn = check["matrix_turn"] or origin.request_id
                clue = preview.context["gap_clue"]
                test = check.get("gap_test")
                # Identification renumbers matrix passages. Match the actual version and quote, not S1.P1.
                anchors = [e for e in origin.response["evidence"] if e["source_id"] in clue["source_ids"]
                           and (not test or e["passage_id"] in test["passage_ids"])]
                bound = {a["passage_id"]: eid for a in anchors for eid, e in report.evidence.items()
                         if a["source_id"] == e["source_id"] and a["parse_hash"] == e["parse_hash"]
                         and a["version"] == e["version"] and a["quote"].strip() in e["quote"]}
                if bound and (not test or set(test["passage_ids"]) <= bound.keys()):
                    d.analysis = {"known": test["premise"] if test else clue["known"], "unknown": clue["unknown"],
                                  "basis": clue["basis"], "inference": clue["reasoning"],
                                  "contrast": test["contrast"] if test else preview.context["idea"]["changed_assumption"],
                                  **{k: test[k] for k in ("source_domain", "target_domain") if test and k in test},
                                  "significance": clue["value"], "refs": list(dict.fromkeys(bound.values()))}
    if "data" not in checked:
        return
    aliases = _comparison(report, session, d, checked)
    if status == "rejected":
        report.rejected_directions.append({"direction": d.id, "reason": reason,
                                           "refs": [aliases[e["passage_id"]] for e in snapshot["evidence"]]})
    if status != "reviewed":
        return

    question = preview.response["exploration"]["nodes"][0]
    hypothesis = question["hypotheses"][d.hypothesis_index]
    d.uncertainty = question["unknowns"]
    plan = snapshot["plan"]
    idea = preview.context.get("idea") or {}
    proposal = {
        "direction": d.id, "hypothesis_id": snapshot["plan_id"], **hypothesis, "title_zh": d.title,
        "minimum_claim": d.minimum_claim, "method": question["experiment"]["intervention"],
        "motivation": plan["significance"], "mechanism": hypothesis["explanation"],
        "assumption": question["assumption"], "significance": plan["significance"],
        "changed_assumption": idea.get("changed_assumption"), "new_knowledge": d.minimum_claim["statement"],
        "alternatives": [h for i, h in enumerate(question["hypotheses"]) if i != d.hypothesis_index],
        "population": question["population"], "setting": question["setting"],
    }
    report.proposals.append(proposal)
    readiness = experiment_readiness(candidate.content)
    report.experiments.append({
        "direction": d.id, "minimum_experiment": plan["experiment"], "limits": plan["limits"],
        "falsification": plan["falsification"], "plan": candidate.content.get("experiment_plan"),
        "hypothesis_id": snapshot["plan_id"], "control": question["experiment"]["control"],
        "measurement": question["experiment"]["measurement"], "confound": question["experiment"]["confound"],
        "readiness": {k: readiness[k] for k in ("status", "missing", "blockers", "resources")},
    })
    latest = next((t for t in reversed(history) if t.request["node_id"] == node["id"]
                   and t.request["revision"] == node["revision"] and t.response.get("review", {}).get("sentences")
                   and t.response["review"]["judgment"]["claim_id"] == "P2"), None)
    if not latest or not handoff.receipt_valid(latest):
        return
    doc = latest.response["review"]
    if doc["fingerprint"] != review.fingerprint(snapshot):
        return
    # Use the live, checked catalogue even for a reused manuscript.
    refs = {k: aliases[e["passage_id"]] for k, e in doc["catalog"].items()}
    refs.update({"J1": d.id + "/P2", snapshot["plan_id"]: d.id + "/" + snapshot["plan_id"]})
    if doc.get("proposal"):
        proposal.update({**doc["proposal"], "refs": [refs[r] for r in doc["proposal"]["refs"]]})
    d.review = {"version": doc["version"], "turn_id": doc["turn_id"], "target": doc["target"],
                "sentences": [{**s, "refs": [refs[r] for r in s["refs"]]} for s in doc["sentences"]]}
    for sentence in d.review["sentences"]:
        if sentence["section"] == "existing":
            report.landscape.append({"turn_id": doc["turn_id"], "heading": d.id + " 已有研究",
                                     "text": sentence["text"], "refs": sentence["refs"]})


def build_report(session, root, history):
    nodes = root.response["nodes"]
    report = ResearchReport(metadata={"workspace_id": root.request_id, "question": nodes[0]["question"],
                                      "constraints": nodes[0]["constraints"]})
    turns = {t.request_id: t for t in history if t.status == "answered" or t.response.get("matrix_receipt")}
    _literature(session, report, nodes, turns)
    saved = [(i, n) for i, n in enumerate(nodes, 1) if n.get("candidate_id") and n.get("saved_choice")]
    if saved:
        context = priorities.project_context(session, root.project_id)
        for number, node in saved:
            _direction(session, report, root, node, number, history, turns, context)
    # Search hits are useful downloads even if screening stopped. They are never citations by default.
    files = {}
    for turn in history:
        if turn.status in {"running", "queued", "waiting_check"} or not (
                turn.response.get("survey") or turn.response.get("retrieval")):
            continue
        if turn.response.get("receipt") and not handoff.receipt_valid(turn, matrix=True):
            continue
        for paper in retrieval.linked_records(turn):
            key = (paper.get("doi") or "").lower() or paper.get("url") or paper.get("source_id") or paper.get("id")
            if not key:
                continue
            previous = files.get(key, {})
            if previous.get("pdf_saved") or previous.get("full_text_url") and not paper.get("full_text_url"):
                continue
            files[key] = {k: paper.get(k) for k in (
                "title", "authors", "year", "venue", "doi", "url", "full_text_url", "pdf_saved")}
    report.paper_files = list(files.values())
    counts = {s: sum(d.status == s for d in report.gaps) for s in STATUS}
    if counts["reviewed"]:
        conclusion = f"有 {counts['reviewed']} 个方向的核心主张已通过独立复核。立项前仍需确认资源与实施条件。"
    elif counts["rejected"] and counts["rejected"] == len(saved):
        conclusion = "所有已保存方向的核心问题或各项贡献均已有覆盖，本次没有可推荐的研究方向。"
    elif saved:
        conclusion = "本次没有可进入研究提案的方向，请先处理待核事项。"
    else:
        conclusion = "当前会话尚无确认保存的候选。调研结果仅供选题参考。"
    # Preserve the conversation's C numbers. Ordering is by next action, not a summed novelty score.
    actions = {"pilot_review": "提交试跑复核", "needs_review": "补齐实验条件与评估", "pending": "补充核查",
               "blocked": "暂缓投入", "rejected": "撤下原提案", "inactive": "停用"}
    order = []
    for d in report.gaps:
        group = (d.priority or {}).get("bucket", "needs_review") if d.status == "reviewed" else d.status
        order.append({"direction": d.id, "group": group, "action": actions[group]})
    order.sort(key=lambda item: list(actions).index(item["group"]))
    report.executive_summary = {"conclusion": conclusion, "counts": counts, "priorities": order}
    if any(t.status in {"running", "queued", "waiting_check"} for t in history):
        report.limitations.append("会话仍有任务进行中，仅列出已交付的材料。")
    report.figures = _figures(report)
    report.metadata["snapshot_id"] = digest(report.model_dump())
    report.metadata["generated_at"] = now()
    return report


STATUS = {"reviewed": "已复核", "pending": "待核查", "rejected": "已有覆盖", "inactive": "已停用"}
FACETS = {"task": "任务", "population_data": "对象与数据", "setting": "场景", "core_mechanism": "核心方法",
          "constraints": "约束", "target_outcome": "目标结果"}
VERDICTS = {"supported": "覆盖", "different": "不同", "unknown": "未定", "match": "重合", "partial": "部分重合"}
COVERAGE = {"answered": "已有直接回答", "bounded_gap": "有明确研究边界", "unresolved": "证据不足"}


def _text(value):
    # Keep pasted source text inside its paragraph or table cell.
    value = " ".join(str(value).splitlines())
    return re.sub(r"([\\|\[\]*_~\x60])", r"\\\1", escape(value, quote=False))


def _marks(refs):
    return "〔" + "、".join(refs) + "〕" if refs else ""


def _paper_links(paper):
    urls = []
    home, full = paper.get("url"), paper.get("full_text_url")
    for url in dict.fromkeys((home, full)):
        if not usable_address(url) or urlsplit(url).username is not None:
            continue
        label = "论文主页"
        if url == full:
            path = urlsplit(url)
            pdf = path.path.lower().endswith(".pdf") or (
                path.hostname in {"arxiv.org", "export.arxiv.org"} and path.path.startswith("/pdf/"))
            label = "打开 PDF" if pdf else "全文入口"
        urls.append(f"[{label}](" + quote(url, safe=":/?#%&=+;,~@!$") + ")")
    return " · ".join(urls)


def _figures(report):
    """Use only cited fields and reviewed plans. No chronological inference from ingestion dates."""
    def excerpt(value):
        # Keep a whole figure on one printed page. The matrix and proposal carry the unabridged text.
        text = " ".join(value.split())
        return text if len(text) <= 120 else text[:119] + "…"

    routes, dated, observations = {}, [], {}
    for row in report.literature_matrix:
        book = report.references[row["document_id"]]
        fields, refs = row["fields"], row["refs"]
        if refs.get("finding"):
            observations[row["document_id"]] = excerpt(fields["finding"]) + _marks(refs["finding"])
        if refs.get("method"):
            task = fields["task"] if refs.get("task") else book["title"]
            result = excerpt(fields["finding"]) + _marks(refs["finding"]) if refs.get("finding") else "结果待核"
            theme = "、".join(row.get("themes", []))
            prefix = (excerpt(theme) + " · ") if theme else ""
            route = [f"{prefix}[{book['number']}] {excerpt(task)}", excerpt(fields["method"]) + _marks(refs["method"]), result]
            group = routes.setdefault(theme, [])
            if route not in group:
                group.append(route)
    for did, book in report.references.items():
        if book.get("year"):
            title = f"[{book['number']}] {excerpt(book['title'])}"
            if did in observations:
                title += "　" + observations[did]
            dated.append([str(book["year"]), title])
    dated.sort(key=lambda item: item[0])
    figures = []
    if routes:
        figures.append({"kind": "routes", "title": "技术路线图",
                        "rows": [row for group in routes.values() for row in group],
                        "caption": "按已有分类对照任务、方法与结果。完整记录见第 03 章，证据编号对应文末引文。"})
    if len({item[0] for item in dated}) >= 2:
        figures.append({"kind": "timeline", "title": "研究发展时间线", "rows": dated,
                        "caption": "依发表年份排列已引用文献，未标年份的工作不入图。先后顺序不代表因果关系。"})
    experiments = {exp["direction"]: exp for exp in report.experiments}
    for p in report.proposals:
        exp = experiments[p["direction"]]
        figures.append({"kind": "method", "title": f"方法框架图 · {p['direction']} / {p['hypothesis_id']}",
                        "caption": "拟议实验。比较干预与对照，完整测量口径和判据见第 07 章。",
                        "rows": [["研究对象", excerpt(p["population"] + " · " + p["setting"])],
                                 ["干预", excerpt((exp["plan"] or {}).get("intervention") or p["method"])],
                                 ["对照", excerpt(exp["control"])], ["测量", excerpt(exp["measurement"])],
                                 ["预测", excerpt(p["prediction"])], ["证伪", excerpt(exp["falsification"])]]})
    return figures


def _diagram(figure):
    # Encode Mermaid delimiters and directives in untrusted titles and quotations.
    def label(value):
        return "".join(ch if ch.isalnum() or ch in " ，。？、·" else f"#{ord(ch)};" for ch in " ".join(value.split()))

    kind = figure["kind"]
    graph = ["flowchart LR" if kind == "routes" else "flowchart TD"]
    for i, row in enumerate(figure["rows"]):
        if kind == "routes":
            graph.append(" --> ".join(f'n{i}_{j}["{label(text)}"]' for j, text in enumerate(row)))
        else:
            graph.append(f'n{i}["{label(row[0])}　{label(row[1])}"]')
            if kind == "timeline" and i:
                graph.append(f"n{i-1} --- n{i}")
    if kind == "method":
        graph.extend(["n0 --> n1 & n2", "n1 & n2 --> n3", "n3 --> n4 & n5"])
    return ["", "### " + _text(figure["title"]), "", figure["caption"], "", "```mermaid", *graph, "```", ""]


def _experiment_lines(plan, readiness):
    lines = ["", "**实验方案（拟议）**", ""]
    for dataset in plan["datasets"]:
        access = {"unverified": "获取权限待核", "user_provided": "用户提供", "verified_in_sources": "有原文依据"}
        lines.append("- 数据集　" + _text(dataset["name"]) + " · " + access[dataset["access"]]
                     + " · " + _text(dataset["source_url"] or "地址待核"))
        lines.append("  - 抽样　" + _text(dataset["sampling"] or "待定") + " · 样本量 "
                     + str(dataset["sample_size"] or "待定") + " · 划分　" + _text(dataset["split"] or "待定"))
    if not plan["datasets"]:
        lines.append("- 数据集及获取条件待核。")
    lines.extend(["- 对照基线　" + _text("、".join(plan["baselines"]) or "待定"),
                  "- 控制变量　" + _text("、".join(plan["controlled_variables"]) or "待定")])
    for metric in plan["metrics"]:
        direction = {"higher": "越高越好", "lower": "越低越好", "target": "按目标判断"}[metric["direction"]]
        lines.append("- " + _text(metric["name"]) + "（" + direction + "）　" + _text(metric["definition"])
                     + "　判据　" + _text(metric["decision_rule"]))
    lines.append("- 重复次数　" + str(plan["repeats"] or "待定") + " · 随机种子　" + _text(plan["seed_policy"] or "待定"))
    for i, step in enumerate(plan["steps"], 1):
        lines.append(f"- 步骤 {i}　" + _text(step))
    for key, label in (("ablation", "消融实验"), ("generalization", "泛化实验"), ("robustness", "鲁棒性实验")):
        lines.append("- " + label + "　" + _text(plan.get(key) or "尚未设计"))
    lines.extend(["", "**统计判据与失败处理**", ""])
    for key, label in (("unit", "独立单位"), ("estimand", "目标效应"), ("reference_labels", "参考真值"),
                       ("isolation", "混杂控制"), ("uncertainty", "不确定性"), ("sample_size_basis", "样本量依据"),
                       ("support_rule", "支持假设"), ("refute_rule", "证伪条件"), ("inconclusive_rule", "保留未定")):
        lines.append("- " + label + "　" + _text(plan["inference"][key] or "待定"))
    lines.extend(["- 停止规则　" + _text(plan["stop_rule"] or "待定"),
                  "- 失败备用方案　" + _text(plan.get("fallback") or "待补充"),
                  "- 硬件　" + _text(plan["hardware"] or "待定") + " · 时间上限（小时）　"
                  + str(plan["max_runtime_hours"] or "待定"),
                  "- 资源估算依据　" + _text(plan["resource_reason"] or "待核实")])
    for r in readiness["resources"]["rows"]:
        if r["required"] is not None or r["available"] is not None:
            label = {"ram_gib": "内存 GiB", "gpu_memory_gib": "显存 GiB", "disk_gib": "存储 GiB",
                     "runtime_hours": "耗时（小时）", "cost_usd": "费用（美元）"}[r["dimension"]]
            quantities = [str(r[k]) if r[k] is not None else "未知" for k in ("required", "available")]
            lines.append(f"- {label}（估计需求 / 可用量）　" + " / ".join(quantities))
    state = {"parameters_missing": "实验参数待补充", "prerequisites_unresolved": "实施前提待核",
             "ready_for_pilot_review": "可提交试跑复核"}[readiness["status"]]
    lines.append(f"- 可行性　{state}，缺失 {len(readiness['missing'])} 项，未满足条件 {len(readiness['blockers'])} 项。")
    lines.extend("- 待确认　" + _text(item) for item in plan["unresolved_prerequisites"])
    return lines


def markdown(report):
    meta, summary = report.metadata, report.executive_summary
    lines = ["# 科研空白分析与研究提案报告", "", f"**{_text(meta['question'])}**", "",
             f"生成时间 {meta['generated_at']} · 数据版本 {meta['snapshot_id'][:12]}", "",
             "## 01 研究结论摘要", "", summary["conclusion"], ""]
    if meta["constraints"]:
        lines.extend(["研究条件　" + _text(meta["constraints"]), ""])
    if report.gaps:
        lines.extend(["| 候选 | 科学问题 | 当前判断 | 依据与限制 | 下一步 |", "| --- | --- | --- | --- | --- |"])
        directions = {d.id: d for d in report.gaps}
        for item in summary["priorities"]:
            d = directions[item["direction"]]
            lines.append(f"| {d.id} · v{d.candidate_version} | {_text(d.title)} | {STATUS[d.status]} | "
                         f"{_text(d.reason)} | {item['action']} |")
    lines.extend(["", "判断仅限于本次已核材料。未发现反例不能证明创新性。"])
    lines.extend("- " + _text(note) for note in report.limitations)

    lines.extend(["", "## 02 研究现状与技术路线", ""])
    for part in report.landscape:
        lines.extend([f"**{_text(part['heading'])}**　{_text(part['text'])}{_marks(part['refs'])}", ""])
    if not report.landscape:
        lines.append("尚无可引用的综合分析。已有逐篇方法与结果见下表。" if report.literature_matrix
                     else "尚无可引用的研究现状分析。")
    for figure in report.figures:
        if figure["kind"] in {"routes", "timeline"}:
            lines.extend(_diagram(figure))
    if report.literature_matrix and not any(f["kind"] == "routes" for f in report.figures):
        lines.extend(["", "缺少能定位到原文的方法记录，暂不绘制技术路线图。"])
    if report.references and not any(f["kind"] == "timeline" for f in report.figures):
        lines.extend(["", "已核文献不足两个发表年份，暂不绘制研究发展时间线。"])

    lines.extend(["", "## 03 核心文献对比矩阵", ""])
    if report.literature_matrix:
        lines.extend(["| 论文 | " + " | ".join(retrieval.FIELDS.values()) + " |",
                      "| --- " * (len(retrieval.FIELDS) + 1) + "|"])
    else:
        lines.append("尚无能够定位到原文的文献矩阵。")
    for row in report.literature_matrix:
        ref = report.references[row["document_id"]]
        cells = {k: _text(row["fields"][k]) + _marks(row["refs"].get(k)) for k in retrieval.FIELDS}
        t = row.get("table")
        if t and t["value"] + t["unit"] not in row["fields"]["finding"]:
            cells["finding"] += "　" + _text(f"{t['table']} · {t['row']} · {t['column']} {t['value']}{t['unit']}") + _marks(t["refs"])
        lines.append(f"| [{ref['number']}] {_text(row['title'])} | " + " | ".join(cells.values()) + " |")

    lines.extend(["", "## 04 科研空白发现", ""])
    if not report.gaps:
        lines.append("尚无已保存方向，未将草稿或检索线索列为科研空白。")
    for d in report.gaps:
        lines.extend([f"### {d.id}　{_text(d.title)}", "", f"**{STATUS[d.status]}**　{_text(d.reason)}"])
        lines.append("- 空白类型　" + _text(d.gap_label))
        if d.analysis:
            a = d.analysis
            if a.get("source_domain") and a.get("target_domain"):
                lines.append("- 迁移范围　" + _text(a["source_domain"]) + " → " + _text(a["target_domain"]))
            lines.extend(["- 原文观察　" + _text(a["known"]) + _marks(a["refs"]),
                          "- 未解问题　" + _text(a["unknown"]), "- 原因推测（待检验）　" + _text(a["inference"]),
                          "- 拟核对的差别　" + _text(a["contrast"]), "- 科学意义　" + _text(a["significance"])])
        if d.question:
            lines.append("- 核心对照　" + _text(d.question))
        if d.boundary:
            lines.append("- 与已有工作的差异　" + _text(d.boundary["difference"]) + _marks(d.boundary["evidence_ids"]))
            lines.append("- 拟验证的研究价值　" + _text(d.boundary["value"]))
        if d.review:
            lines.extend("- " + _text(s["text"]) + _marks(s["refs"])
                         for s in d.review["sentences"] if s["section"] == "gap")
        lines.extend("- 候选提出时的未决项　" + _text(item) for item in d.uncertainty)
        if d.priority:
            scores = d.priority["scores"]
            values = "、".join(label + " " + str(scores[k] if scores[k] is not None else "未评")
                               for label, k in (("价值", "value"), ("新颖性", "novelty"), ("可行性", "feasibility")))
            lines.append("- 成员评估已过期，需重评。" if d.priority["stale"] else "- 成员分项评估（0–3）　" + values)
        lines.append("")

    lines.extend(["## 05 创新性反证与查重", ""])
    if not report.novelty_checks:
        lines.append("没有当前版本可用的正式反查记录。")
    for check in report.novelty_checks:
        lines.extend([f"### {check['direction']}　逐项核查", ""])
        for claim in check["claims"]:
            state = "独立复核完成" if claim["review_complete"] else "独立复核未完成"
            lines.append(f"- {claim['claim_id']}　{_text(claim['question'])}　{COVERAGE[claim['coverage']]}，{state}")
        if check["novelty"]:
            lines.extend(["", _text(check["novelty"]["summary"])])
        for c in check["contributions"]:
            label = verification.CONTRIBUTION_LABELS[c["verdict"]]
            lines.extend(["", f"**{c['claim_id']} · {label}**　" + _text(c["statement"]), "",
                          "- 反证条件　" + _text(c["defeat_if"])])
            for paper in c["papers"]:
                lines.append("- " + _text(paper["title"]) + " · " + verification.CONTRIBUTION_LABELS[paper["verdict"]]
                             + "　" + _text(paper["reasoning"]) + _marks(paper["evidence_ids"]))
                if paper["scientific_value"]:
                    lines.append("  - 科学价值　" + _text(paper["scientific_value"]))
        minimum = check["minimum_claim"]
        if minimum:
            heading = "当前核查范围内的最小创新主张（待验证）" if minimum["claim_id"] != "P2" else "已核核心问题（原反查未拆分贡献）"
            lines.extend(["", "**" + heading + "**　" + minimum["claim_id"]
                          + " · " + _text(minimum["statement"]) + _marks(minimum["evidence_ids"])])
        else:
            lines.extend(["", "当前没有可保留的最小创新主张。"])
        for rec in check["comparisons"]:
            book = report.references.get(rec["document_id"])
            number = f"[{book['number']}] " if book else ""
            lines.extend(["", f"**{rec['claim_id']}　{number}{_text(rec['title'])}**", "",
                          "原文位置　" + _text("、".join(rec["locations"]) or "待核对")])
            for fields, labels in ((rec["facets"], FACETS), (rec["overlap"], AXES)):
                for key, item in fields.items():
                    lines.append(f"- {labels[key]} · {VERDICTS[item['verdict']]}　"
                                 + _text(item["reasoning"]) + _marks(item["evidence_ids"]))
            lines.append("- 结果与限制　" + _text(rec["effect"]))
            lines.extend("- 待核　" + _text(issue) for issue in rec["issues"])
        lines.append("")

    lines.extend(["## 06 研究假设与创新方案", ""])
    if not report.proposals:
        lines.append("暂无通过核心主张复核的研究提案。")
    for p in report.proposals:
        lines.extend([f"### {p['direction']}　{p['hypothesis_id']}（待验证）", "", "**" + _text(p["title_zh"]) + "**", ""])
        if p.get("title_en"):
            lines.extend([_text(p["title_en"]), "", "**预期摘要**　" + _text(p["abstract"]), ""])
        else:
            lines.extend(["当前为已复核方案提纲。生成正式综述后可补充英文拟题和摘要。", ""])
        lines.extend(["- 研究动机　" + _text(p["motivation"]) + _marks(p.get("refs")),
                      "- 对象与场景　" + _text(p["population"] + " · " + p["setting"]),
                      "- 原有假设　" + _text(p["assumption"]), "- 核心解释　" + _text(p["explanation"]),
                      "- 拟议方法　" + _text(p["method"]),
                      "- 可观察预测　" + _text(p["prediction"])])
        if p.get("scope"):
            lines.extend(["- 方法可能有效的原因　" + _text(p["mechanism"]), "- 适用边界　" + _text(p["scope"])])
        for alt in p["alternatives"]:
            lines.append("- 竞争解释　" + _text(alt["explanation"]) + "　预测　" + _text(alt["prediction"]))
        if p["changed_assumption"]:
            lines.append("- 待检验的假设变化　" + _text(p["changed_assumption"]))
        if p["new_knowledge"]:
            label = "预期贡献" if p["minimum_claim"]["claim_id"] != "P2" else "待验证问题"
            lines.append("- " + label + "　" + _text(p["new_knowledge"]))
        lines.append("")
    for figure in report.figures:
        if figure["kind"] == "method":
            lines.extend(_diagram(figure))

    lines.extend(["## 07 实验设计与可行性分析", ""])
    if not report.experiments:
        lines.append("暂无可进入实验设计的方向。")
    for exp in report.experiments:
        lines.extend([f"### {exp['direction']}　最小验证实验", ""])
        lines.extend("- " + _text(item) for item in exp["minimum_experiment"].splitlines())
        lines.append("- 实施限制　" + _text(exp["limits"]))
        plan = exp["plan"]
        if plan:
            lines.extend(_experiment_lines(plan, exp["readiness"]))
        else:
            lines.append("- 证伪条件　" + _text(exp["falsification"]))
            lines.append("- 完整实验参数尚未登记，不能据此确认可行性。")
        lines.append("")

    lines.extend(["## 08 参考文献与证据附录", "", "### 检索与阅读范围", ""])
    if not report.scope:
        lines.append("当前没有独立检索记录。")
    for item in report.scope:
        limits = ""
        if item.get("date_to"):
            limits = " · 检索区间 " + item["date_from"] + " 至 " + item["date_to"]
        elif item.get("years"):
            limits = " · 发表年份 " + "–".join(map(str, item["years"]))
        lines.extend([f"**{item['kind']}**　{item['completed_at']}{limits}", ""])
        if item.get("analysis_strategy") == "selected_materials":
            lines.append("- 仅核对指定版本的材料。")
        if "planned_complete" in item:
            lines.append("- 计划范围已完成。" if item["planned_complete"] else "- 计划范围尚未完成。")
        for key, label in (("pool_count", "文献池"), ("work_count", "去重后"), ("primary_count", "初筛相关")):
            if key in item:
                lines.append(f"- {label} {item[key]} 篇")
        for q in item["queries"]:
            source = "课题库" if q.get("source") == "local" else q.get("source")
            status = {"succeeded": "成功", "failed": "失败", "rate_limited": "限流"}.get(q["status"], q["status"])
            lines.append("- " + _text(" · ".join(str(x) for x in (source, q.get("query"), status) if x))
                         + ("（结果截断）" if q.get("truncated") else ""))
        lines.extend("- 排除　" + _text(p["title"] + " · " + p["reason"]) for p in item.get("excluded", []))
        lines.extend("- 限制　" + _text(note) for note in item.get("missing", []))
        lines.append("")
    if report.rejected_directions:
        lines.extend(["### 已否决方向", ""])
        for r in report.rejected_directions:
            lines.append(f"- {r['direction']}　{_text(r['reason'])}{_marks(r['refs'])}")
    lines.extend(["", "### 参考文献与原文定位", ""])
    if not report.references:
        lines.append("没有可核验的原文引用。")
    for book in report.references.values():
        fields = ["、".join(book["authors"] or []), book["year"], book["title"], book["venue"], book["version"],
                  book["doi"], book["arxiv_id"]]
        details = [_text(x) for x in fields if x]
        lines.append(f"- [{book['number']}] " + " · ".join(filter(None, [*details, _paper_links(book)])))
    for eid, e in report.evidence.items():
        number = report.references[e["source_id"]]["number"]
        pages = " · 第 " + "、".join(map(str, e["pages"])) + " 页" if e["pages"] else ""
        lines.extend(["", f"**{eid}**　[{number}]{pages} · 字符 [{e['start']}, {e['end']})", "",
                      "> " + _text(e["quote"])])
    if report.paper_files:
        lines.extend(["", f"### 检索文献与下载（{len(report.paper_files)} 篇）", "",
                      "以下为去重后的检索记录，含未精读文献。引用依据见上方原文定位，全文以来源实际提供的版本为准。", ""])
        for paper in report.paper_files:
            authors = paper["authors"] or []
            fields = [paper["title"], "、".join(authors[:3]) + (" 等" if len(authors) > 3 else ""),
                      paper["year"], paper["venue"], paper["doi"]]
            links = _paper_links(paper)
            if not paper["full_text_url"]:
                links += (" · " if links else "") + ("已保存 PDF，可在工作台下载" if paper["pdf_saved"] else "暂无全文直链")
            lines.append("- " + " · ".join([*(_text(x) for x in fields if x), links]))
    return "\n".join(lines).rstrip() + "\n"
