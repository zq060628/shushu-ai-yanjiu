"""Read-only, denominator-explicit operational metrics; no inferred research accuracy."""

from collections import Counter

from sqlalchemy import select

from .counter_obligations import counter_obligations, summarize
from .db import Comparison, Document, Evidence, now
from .document_coverage import reading_scope
from .policy import verify_quote
from .research_contract import experiment_readiness
from .research_index import suspected_work_duplicates, work_groups
from .research_map import inspect_map


def ratio(numerator, denominator, definition, *, status=None):
    return {
        "numerator": numerator,
        "denominator": denominator,
        "ratio": numerator / denominator if denominator else None,
        "status": status or ("measured" if denominator else "not_applicable"),
        "definition": definition,
    }


def discovery_quality(session, job):
    ids = set(job.result.get("document_ids", []))
    docs = list(
        session.scalars(select(Document).where(Document.project_id == job.project_id, Document.id.in_(ids)))
    )
    sources = []
    for name in job.request.get("sources", []):
        attempts = [a for a in job.attempts if a["source"] == name]
        sources.append({"source": name, **summarize(attempts)})
    opportunities = job.result.get("opportunities", [])
    candidates, references, comparison_rows = [], set(), []
    for item in opportunities:
        comparisons = []
        for cid in item.get("comparison_ids", []):
            row = session.get(Comparison, cid)
            if row and row.project_id == job.project_id and row.candidate_id == item["candidate_id"]:
                comparisons.append(row)
                comparison_rows.append(row)
                for facet in row.content["facets"].values():
                    references.update((eid, row.document_id) for eid in facet["evidence_ids"])
        for quote in item.get("support", []):
            references.add((quote.get("evidence_id"), quote.get("document_id")))
        obligations = counter_obligations(job, item, [c.document_id for c in comparisons])
        readiness = experiment_readiness(item.get("candidate", {}))
        candidates.append(
            {
                "candidate_id": item["candidate_id"],
                "counter_obligations": obligations,
                "comparison_count": len(comparisons),
                "counter_rounds": item.get("counter_rounds", []),
                "counter_stop_reason": item.get("counter_stop_reason"),
                "experiment_readiness": readiness,
                "card_parameters_complete": not readiness["missing"]
                and all(item.get("candidate", {}).get(k) for k in ("hypothesis", "overturning_evidence")),
            }
        )
    traceable, invalid = 0, []
    for eid, expected_doc in references:
        evidence = session.get(Evidence, eid) if eid else None
        doc = session.get(Document, expected_doc) if expected_doc else None
        valid = (
            evidence
            and doc
            and evidence.project_id == job.project_id
            and doc.project_id == job.project_id
            and evidence.document_id == expected_doc
            and evidence.parse_hash == doc.parse_hash
            and verify_quote(doc.text, evidence.start, evidence.end, evidence.quote)
        )
        if valid:
            traceable += 1
        else:
            invalid.append({"evidence_id": eid, "document_id": expected_doc})
    dedup = job.result.get("candidate_deduplication")
    completed = sum(c["counter_obligations"]["all_operations_completed"] for c in candidates)
    papers = [d for d in docs if d.content["kind"] in {"paper", "technical_report"}]
    work_count = len(work_groups(papers))
    research_map = inspect_map(session, job)
    map_records = [*research_map["relations"], *research_map["representatives"]]
    metrics = {
        "source_execution": ratio(
            sum(s["successful"] > 0 for s in sources),
            len(sources),
            "至少一次请求成功的已选来源数 / 本轮已选来源数；不代表该领域文献覆盖率，也不保证返回材料。",
        ),
        "countersearch_completion": ratio(
            completed,
            len(candidates),
            "五项反证义务均在本轮限定范围内完成且无已知缺口的候选数 / 本轮候选数。未启用的义务仍显示未执行。",
        ),
        "evidence_traceability": ratio(
            traceable,
            len(references),
            "来源课题、材料、解析指纹和字符引文均匹配的引用关系数 / 本轮候选支持与比较中的引用关系数；不评价语义支持。",
        ),
        "card_parameter_completeness": ratio(
            sum(c["card_parameters_complete"] for c in candidates),
            len(candidates),
            "假设、推翻条件及结构化实验参数齐全的候选数 / 本轮候选数；不代表实验已可行或科学有效。",
        ),
        "material_version_consolidation": ratio(
            len(papers) - work_count,
            len(papers),
            "按 DOI、arXiv 或来源标识归入已有工作的冗余材料版本数 / 本轮论文与报告版本数；标题相似不自动归并。",
        ),
        "candidate_exact_deduplication": ratio(
            len(dedup["duplicate_records"]) if dedup else 0,
            dedup["proposed_count"] if dedup else 0,
            "被精确去重或关联既有卡片的提案数 / 模型原始提案数；除标题与排版空白外，正文和所有条件必须相同，不衡量语义重复。",
            status=None if dedup else "not_recorded",
        ),
        "hidden_prior_art_detection": {
            "numerator": None,
            "denominator": None,
            "ratio": None,
            "status": "requires_labeled_evaluation",
            "definition": "需要独立标注的已有工作测试集与目标论文标识，普通调研运行不能自行估计该成功率。",
        },
        "research_map_traceability": ratio(
            sum(row["integrity"] == "verified" for row in map_records),
            len(map_records),
            "当前原文、版本与记录指纹校验通过的关系/代表工作数 / 本轮已入账的关系/代表工作数；不认证关系语义、领域代表性或代码复现。",
            status="not_recorded" if research_map["status"] == "not_recorded" else None,
        ),
    }
    return {
        "schema_version": 1,
        "computed_at": now(),
        "job_id": job.id,
        "job_status": job.status,
        "snapshot_scope": "本轮已保存的材料、候选与比较；未完成任务的指标也保留，不补齐未执行步骤。",
        "metrics": metrics,
        "research_map": {
            "status": research_map["status"],
            "relation_count": len(research_map["relations"]),
            "representative_count": len(research_map["representatives"]),
            "rejected_relation_count": len(research_map.get("rejected_relations", [])),
            "rejected_representative_count": len(research_map.get("rejected_representatives", [])),
            "invalid_record_count": sum(row["integrity"] != "verified" for row in map_records),
            "semantic_status": "requires_independent_review",
        },
        "sources": sources,
        "scope_screening": job.result.get("scope_screening", {}),
        "candidates": candidates,
        "invalid_references": invalid,
        "materials": {
            "versions": len(docs),
            "scientific_versions": len(papers),
            "scientific_work_groups": work_count,
            "suspected_work_duplicates": suspected_work_duplicates(papers),
            "reviewed_version_relations": job.result.get("work_relations", []),
            "reviewed_relation_policy": (
                "collection_only"
                if job.request.get("mode") == "collect"
                else "explicit_selected_versions_no_grouping"
                if job.request.get("analysis_strategy") == "selected_materials"
                else "not_used_baseline"
                if job.request.get("analysis_strategy") == "single_pass_baseline"
                else "counter_comparison_order"
            ),
            "work_identity_complete": False,
            "by_kind": dict(Counter(d.content["kind"] for d in docs)),
            "by_text_kind": dict(Counter(d.content["text_kind"] for d in docs)),
            "reading_coverage": [
                {"document_id": d.id, "title": d.content["title"], **reading_scope(d)} for d in papers
            ],
        },
        "model_calls": len(job.calls),
        "accounted_usd": job.reserved_usd,
        "scientific_quality_validated": False,
        "benchmark_accuracy": None,
    }
