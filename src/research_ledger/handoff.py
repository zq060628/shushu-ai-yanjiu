"""Read-only, version-checked research handoff with saved source text and hashes."""

import hashlib
import html
import io
import json
import re
import zipfile

from sqlalchemy import select

from .db import Document, digest
from .document_coverage import reading_scope
from .policy import verify_quote
from .source_identity import identifier_audit


def source_identity_markdown(documents):
    """Explain current identifier checks without certifying or changing history."""
    lines = [
        "## 来源标识核对",
        "",
        "按导出时的来源字段重新检查；标题、作者及原文所属作品尚未核实。历史判断不会因此自动改写，复核历史结论前请先核对对应作品。",
        "来源标识存在冲突的材料暂不能用于支持或差异判断；保存文本、引句位置及哈希正确不代表作品身份正确。",
        "",
    ]
    for doc in documents:
        check = identifier_audit(doc["content"], doc.get("external_id"))
        status = "来源标识存在冲突，需核对" if check["status"] == "conflict" else "未发现明确的标识冲突"
        lines.append(f"- 来源 `{doc['id']}`：{status}。")
        for conflict in check["conflicts"]:
            for identifier, fields in conflict["identifiers"].items():
                escaped = html.escape(identifier).replace("`", "&#96;")
                lines.append(f"  - `{escaped}`（字段：{', '.join(fields)}）")
    if not documents:
        lines.append("尚无关联来源，无法核对作品身份。")
    return "\n".join(lines)


FIELD_LABELS = {
    "experiment_plan": "结构化实验方案",
    "hypothesis": "可验证假设",
    "minimum_experiment": "最小验证实验",
    "name": "名称",
    "definition": "指标定义",
    "decision_rule": "判定规则",
    "datasets": "数据集",
    "baselines": "对照基线",
    "intervention": "实验变量",
    "controlled_variables": "控制变量",
    "metrics": "指标与判据",
    "repeats": "重复次数",
    "seed_policy": "随机种子策略",
    "hardware": "设备",
    "resource_reason": "资源判断依据",
    "max_runtime_hours": "总运行时间上限",
    "steps": "执行步骤",
    "stop_rule": "停止条件",
    "hypothesis_failure_condition": "假设失败条件",
    "source_url": "数据来源链接",
    "valid_source_url": "有效的数据来源链接",
    "split": "数据划分",
    "sampling": "抽样方法",
    "sample_size": "样本数量",
    "access_evidence": "数据访问原文依据",
    "unit": "独立样本与配对单位",
    "estimand": "主要比较量",
    "reference_labels": "参考答案取得方式",
    "isolation": "实验变量隔离",
    "uncertainty": "不确定性与统计方法",
    "support_rule": "支持判据",
    "refute_rule": "反对判据",
    "inconclusive_rule": "不确定判据",
    "sample_size_basis": "样本量依据",
    "dataset_access_unverified": "数据尚未确认可访问",
    "resource_fit_unknown": "资源是否足够尚未确认",
    "resource_fit_exceeds_constraints": "方案超出可用资源",
    "resource_budget_unknown": "成员尚未补全资源需求、可用上限与依据",
    "resource_budget_exceeds": "填报资源需求超出上限",
    "experiment_outcomes_not_separated": "支持、反对与不确定判据不能相同",
    "novelty_and_effectiveness_refutation_not_separated": "须区分新颖性反证与实验失败条件",
}


def field_label(key):
    match = re.fullmatch(r"(datasets|metrics)\[(\d+)\]\.(.+)", key)
    if match:
        kind = "数据集" if match[1] == "datasets" else "指标"
        return f"第 {int(match[2]) + 1} 项{kind}：{FIELD_LABELS.get(match[3], match[3])}"
    match = re.fullmatch(r"(baselines|controlled_variables|steps)\[(\d+)\]", key)
    if match:
        return f"第 {int(match[2]) + 1} 项{FIELD_LABELS[match[1]]}"
    return FIELD_LABELS.get(key.removeprefix("inference."), key)


def comparison_reading_markdown(job, card):
    """Explain current and recorded coverage for this candidate, never certify absence."""
    items = [
        item
        for item in job["result"].get("opportunities", [])
        if item["candidate_id"] == card["candidate"]["id"]
    ]
    if not items:
        return "本轮未记录该候选的逐篇比较范围；无记录不表示未执行或尚无人研究。"
    labels = {
        "completed_bounded": "本轮限定操作完成",
        "partial": "已执行，存在缺口",
        "failed": "执行失败",
        "not_performed": "尚未执行",
    }
    names = {
        "targeted_prior_art": "定向检索已有工作",
        "backward_references": "追溯参考文献",
        "forward_citations": "追踪后续引用",
        "implementation_leads": "检索实现来源",
        "pairwise_comparison": "逐篇比较",
    }
    documents = {doc["id"]: doc for doc in card["documents"]}
    lines = [
        "### 当前候选的反证覆盖与模型实际读取范围",
        "",
        "仅解释该候选的本轮有限操作。全部已保存文字不等于全文完整，提供文字不等于理解正确；未读内容不能证明论文没有研究。",
        "",
    ]
    for item in items:
        coverage = item.get("counter_obligations") or {}
        recorded = (item.get("recorded_counter_obligations") or {}).get("obligations", {})
        lines.append("覆盖解释规则：" + coverage.get("interpretation_version", "未记录"))
        for key, obligation in coverage.get("obligations", {}).items():
            status = obligation.get("status")
            lines.append(f"- {names.get(key, key)}：{labels.get(status, status)}")
            old = recorded.get(key, {}).get("status")
            if old and old != status:
                lines.append(
                    f"  - 原记录判断：{labels.get(old, old)}；历史保留，当前展示按升级后的覆盖规则解释。"
                )
        material_scope = coverage.get("obligations", {}).get("pairwise_comparison", {}).get("material_scope")
        if material_scope:
            compared = material_scope["compared_document_count"]
            if material_scope["selection_scope_complete"] and material_scope["total_document_count"] == 0:
                lines.append("- 本轮比较清单为空，尚未形成逐篇比较。")
            elif material_scope["selection_scope_complete"]:
                lines.append(
                    f"- 比较清单：已比较 {compared} / {material_scope['total_document_count']} 份材料版本。"
                )
            else:
                lines.append(f"- 比较清单的完整范围未记录，总数未知；已确认比较 {compared} 份材料版本。")
            lines.append(
                "  - 清单沿用候选已记录的版本归组与排序；清单完成不认证原文完整、作品同一性或科研新颖性。"
            )
            if material_scope["pending_document_ids"]:
                lines.append("- 尚未比较的清单材料：")
                for did in material_scope["pending_document_ids"]:
                    doc = documents.get(did)
                    title = (
                        html.escape(doc["content"]["title"]).replace("`", "&#96;")
                        if doc
                        else "未载入卡片的材料"
                    )
                    lines.append(
                        f"  - {title} ({did})"
                        + (f"；sources/{did}.json" if doc else "；须到文献库核对，不推断其内容")
                    )
        else:
            lines.append("- 本轮没有记录完整比较材料范围，总数未知；不能将未记录范围当作全部比较完成。")
        scopes = item.get("source_reading_scopes", {})
        ids = sorted(
            set(scopes)
            | set(
                coverage.get("obligations", {})
                .get("pairwise_comparison", {})
                .get("compared_document_ids", [])
            )
        )
        for did in ids:
            scope = scopes.get(did) or {}
            title = documents.get(did, {}).get("content", {}).get("title", did)
            lines.extend(["", f"#### 材料：{title} ({did})", ""])
            if scope.get("source_windows_supplied") and isinstance(scope.get("provided_text_complete"), bool):
                lines.append(
                    "读取状态：" + ("全部已保存文字" if scope["provided_text_complete"] else "部分已保存文字")
                )
                lines.append(
                    f"已保存 {scope.get('saved_characters')} 字符；提供 {scope.get('provided_characters')} 字符；未提供 {scope.get('unprovided_characters')} 字符（重叠范围去重）。"
                )
                lines.extend(
                    f"- 字符 [{w['start']}, {w['end']})" for w in scope.get("source_window_ranges", [])
                )
            else:
                lines.append("阅读范围未记录：无法确定模型实际读到的文字；未知不是零，也不证明完整读取。")
            if scope.get("text_kind") == "abstract":
                lines.append("本次只提供摘要，不能代替全文核对。")
            if scope.get("reading_strategy") == "segmented-saved-text-1":
                lines.append(
                    f"分段核对：{scope.get('validated_part_count')} / {scope.get('planned_part_count')}；"
                    f"状态：{scope.get('reading_status')}。"
                )
                lines.append(f"引文校验已通过范围：{scope.get('validated_characters')} 字符。")
                if scope.get("input_outcome_uncertain") or scope.get("assessment_outcome_uncertain"):
                    lines.append("存在未确认的调用结果：保留原调用与预算，不能当作未发送或直接重放。")
                if scope.get("assessment_input_scope"):
                    lines.append(
                        "综合比较阶段使用已校验引文与各段观察；各段实际输入范围及调用标识保留在账本。"
                    )
            if scope.get("text_extraction_incomplete"):
                lines.append("原文解析存在遗漏或截断，需核对未读取内容。")
            lines.append(
                f"已保存来源：sources/{did}.json（交接包）；原文解析范围另行核对，不是全文完整性认证。"
            )
    return "\n".join(lines)


def experiment_markdown(card):
    content = card["candidate"]["content"]
    plan = content.get("experiment_plan") or {}
    readiness = card.get("experiment_readiness") or {}
    states = {
        "parameters_missing": "参数待补充",
        "prerequisites_unresolved": "前置条件未解决",
        "ready_for_pilot_review": "可交付试跑方案审查（尚未批准执行）",
    }
    lines = [
        "## 实验执行清单（拟议方案，非实验结果）",
        "",
        "当前状态：" + states.get(readiness.get("status"), "尚未评估"),
        "",
        "参数齐全不代表统计方法正确、数据可用或已通过独立可行性审查。",
        "",
    ]

    def value(label, text):
        lines.extend([f"### {label}", "", str(text) if text not in (None, "", []) else "待补充", ""])

    if review := readiness.get("design_review"):
        value("模型方案校核的适用范围", review["message"])

    def items(label, values, empty="待补充"):
        value(label, "\n".join(f"- {v}" for v in values) if values else empty)

    items(
        "尚缺参数",
        [field_label(k) for k in readiness.get("missing", [])],
        "字段检查未发现缺失；仍需科研审查。",
    )
    items(
        "前置条件与阻碍",
        [field_label(k) for k in readiness.get("blockers", [])],
        "未记录阻碍；不等于已实测可行。",
    )
    value("可验证假设", content.get("hypothesis"))
    value("最小验证实验", content.get("minimum_experiment"))
    access_labels = {
        "unverified": "尚未确认可用",
        "user_provided": "成员声明已提供",
        "verified_in_sources": "已附论文或报告原文依据",
    }
    for index, dataset in enumerate(plan.get("datasets", []), 1):
        value(
            f"数据集 {index}：{dataset['name']}",
            "\n".join(
                [
                    f"- 来源：{dataset.get('source_url') or '待补充'}",
                    f"- 访问状态：{access_labels.get(dataset.get('access'), '尚未确认可用')}（仍需核实许可和实际可访问性）",
                    f"- 数据划分：{dataset.get('split') or '待补充'}",
                    f"- 抽样：{dataset.get('sampling') or '待补充'}",
                    f"- 样本数：{dataset.get('sample_size') or '待补充'}",
                    f"- 访问依据材料：{dataset.get('access_document_id') or '未提供'}",
                    f"- 访问依据原文：{dataset.get('access_quote') or '未提供'}",
                ]
            ),
        )
    if source_evidence := card.get("experiment_source_evidence", content.get("experiment_source_evidence")):
        value("成员选取的数据链接出处", "仅记录链接在材料中的位置；访问状态、许可与数据身份分别核对。")
        for record in source_evidence:
            value(
                f"数据集 {record['dataset_index'] + 1}：{record['name']}",
                f"- 链接原文：{html.escape(record['quote'])}\n"
                f"- 来源材料：{record['document_id']}；类型：{record['document_kind']}\n"
                f"- 字符位置：[{record['start']}, {record['end']})\n"
                f"- 解析指纹：{record['parse_hash']}",
            )
            if record.get("status") == "stale":
                lines.extend(["保存时的出处与当前材料版本不一致，需重新核对；原记录保留。", ""])
    items("对照基线", plan.get("baselines", []))
    value("只改变什么", plan.get("intervention"))
    items("保持一致的条件", plan.get("controlled_variables", []))
    direction_labels = {"higher": "越高越好", "lower": "越低越好", "target": "达到指定目标"}
    for index, metric in enumerate(plan.get("metrics", []), 1):
        value(
            f"指标 {index}：{metric['name']}",
            "\n".join(
                [
                    f"- 定义：{metric['definition']}",
                    f"- 方向：{direction_labels.get(metric['direction'], metric['direction'])}",
                    f"- 预设判定规则：{metric['decision_rule']}",
                ]
            ),
        )
    for key, label in {
        "repeats": "重复次数",
        "seed_policy": "随机种子策略",
        "hardware": "设备",
        "max_runtime_hours": "总运行时间上限（小时）",
        "resource_reason": "资源判断依据",
        "stop_rule": "停止条件",
        "hypothesis_failure_condition": "实验结果如何反对假设",
    }.items():
        value(label, plan.get(key))
    value("按顺序执行", "\n".join(f"{i}. {s}" for i, s in enumerate(plan.get("steps", []), 1)))
    for key, label in {
        "unit": "独立样本与配对单位",
        "estimand": "主要比较量与方向",
        "reference_labels": "参考答案取得方式",
        "isolation": "实验变量隔离",
        "uncertainty": "不确定性与统计方法",
        "support_rule": "支持假设的规则",
        "refute_rule": "反对假设的规则",
        "inconclusive_rule": "只能保持不确定的结果",
        "sample_size_basis": "样本量依据与适用边界",
    }.items():
        value(label, plan.get("inference", {}).get(key))
    resources = readiness.get("resources") or {}
    resource_states = {"unknown": "待确认", "exceeds": "超出上限", "within_estimate": "估算内可容纳"}
    names = {
        "ram_gib": "内存 GiB",
        "gpu_memory_gib": "显存 GiB",
        "disk_gib": "磁盘 GiB",
        "runtime_hours": "总时间 小时",
        "cost_usd": "费用 USD",
    }
    value(
        "成员填报的资源核对",
        "\n".join(
            f"- {names.get(r['dimension'], r['dimension'])}：需求 {r['required'] if r['required'] is not None else '未知'}；可用 {r['available'] if r['available'] is not None else '未知'}；{resource_states.get(r['status'], r['status'])}"
            for r in resources.get("rows", [])
        ),
    )
    value("资源估算依据", resources.get("estimate_basis"))
    value("可用资源依据", resources.get("availability_basis"))
    value("可能推翻新颖性的已有工作证据（与实验失败分开）", content.get("overturning_evidence"))
    return "\n".join(lines)


def handoff_bundle(session, project_id, candidate_id, expected_version):
    from .services import DomainError, candidate_card, export_markdown, row_dict

    card = candidate_card(session, project_id, candidate_id)
    if card["candidate"]["version"] != expected_version:
        raise DomainError("candidate_version_conflict", 409)
    ids = [d["id"] for d in card["documents"]]
    documents = list(
        session.scalars(
            select(Document)
            .where(Document.project_id == project_id, Document.id.in_(ids))
            .order_by(Document.id)
        )
    )
    if any(digest(d.text) != d.text_hash for d in documents):
        raise DomainError("handoff_source_integrity_failed", 409)
    by_id = {d.id: d for d in documents}
    invalid = []
    for evidence in card["evidence"]:
        doc = by_id.get(evidence["document_id"])
        if (
            not doc
            or evidence["parse_hash"] != doc.parse_hash
            or not verify_quote(doc.text, evidence["start"], evidence["end"], evidence["quote"])
        ):
            invalid.append(evidence["id"])
    files = {}

    def text(name, value):
        files[name] = value.encode("utf-8")

    def data(name, value):
        text(name, json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n")

    text("direction.md", export_markdown(card))
    text("experiment.md", "# 实验交接清单\n\n" + experiment_markdown(card))
    data("ledger.json", card)
    for doc in documents:
        data(f"sources/{doc.id}.json", {**row_dict(doc), "reading_scope": reading_scope(doc)})
    text(
        "results-template.csv",
        "指标,数据划分,实验条件,重复编号,样本数,指标值,实际耗时小时,峰值内存GiB,实际费用USD,原始结果路径,偏离方案说明\n",
    )
    text(
        "README.md",
        """# 科研方向交接包

1. 阅读 direction.md，核对候选版本、已有工作比较、检索边界和失败记录。
2. 阅读 experiment.md，先解决缺失参数、数据权限、资源与统计设计问题，再由科研成员决定是否试跑。
3. sources/ 包含本课题已保存的解析文本、版本、原文位置和读取缺口；不是出版商完整原始文件。摘要或解析缺口不能当作整篇未报告。先阅读 direction.md 的“来源标识核对”，解决冲突后再复核支持与差异判断；历史记录不会自动改写。
4. ledger.json 保留结构化账本、试跑与独立核对历史及关联调研历史。counter_obligations 是导出时的覆盖解释，recorded_counter_obligations 保留原始判断，两者可能不同；direction.md 说明本候选的反证状态及模型实际读取范围。试跑原始产物仅记录位置与成员填报的哈希，不下载打包或自动验证。单次调研可能同时生成多张卡片，整轮上下文不表示每项检索都针对当前候选；候选反证须按其 ID 和阶段核对。
5. results-template.csv 只有表头，没有预填实验结果。请保留每次重复、失败和偏离方案的记录，不要看到结果后修改预设判据。
6. manifest.json 记录文件字节 SHA-256、候选版本、引文核验和进行中的调研。哈希仅用于完整性核对，不是数字签名或科学有效性认证。

导出不会运行代码、模型或实验，也不会改变候选状态。此包只反映导出时已提交的数据；运行中的调研后续可能增加材料。引句位置按 Unicode 码点计数，从零开始、左闭右开。
""",
    )
    data(
        "manifest.json",
        {
            "schema_version": 1,
            "project_id": project_id,
            "candidate_id": candidate_id,
            "candidate_version": expected_version,
            "candidate_content_hash": digest(card["candidate"]["content"]),
            "source_count": len(documents),
            "evidence_count": len(card["evidence"]),
            "invalid_evidence_ids": invalid,
            "source_identity_conflict_ids": [
                doc.id
                for doc in documents
                if identifier_audit(doc.content, doc.external_id)["status"] == "conflict"
            ],
            "bibliographic_identity_verified": False,
            "discovery_ids": [j["id"] for j in card["discovery_history"]],
            "active_discovery_ids": [
                j["id"] for j in card["discovery_history"] if j["status"] in {"queued", "running"}
            ],
            "active_legacy_run_ids": [r["id"] for r in card["runs"] if r["status"] in {"queued", "running"}],
            "scientifically_validated": False,
            "results_recorded": bool(card.get("pilots", {}).get("latest")),
            "pilot_review_status": card.get("pilots", {}).get("status", "none"),
            **(
                {
                    "pilot_record_missing_fields": card["pilots"]["record_missing_fields"],
                    "pilot_eligible_for_f3": card["pilots"]["eligible_for_f3"],
                }
                if card.get("pilots", {}).get("record_missing_fields")
                else {}
            ),
            "files": {
                name: {"sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
                for name, raw in sorted(files.items())
            },
        },
    )
    return zip_files(files)


def zip_files(files):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, raw in sorted(files.items()):
            archive.writestr(zipfile.ZipInfo(name), raw, compress_type=zipfile.ZIP_DEFLATED)
    return output.getvalue()
