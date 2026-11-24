"use strict";
const priorityNames = { value: "研究价值 V", novelty: "差异证据 N", feasibility: "可行性 F" };
const priorityBuckets = {
  pilot_review: "可进入试验方案复核",
  needs_review: "待补证 / 评估",
  blocked: "暂缓投入",
};
const priorityReasons = {
  archived: "候选已归档",
  prior_work_overlap: "已有工作直接覆盖或成员判为无差异",
  resource_exceeded: "资源需求超出上限",
  feasibility_rejected: "成员判为不可行",
  assessment_stale: "研究记录或审核规则已变化，旧评分待重评",
  scores_unknown: "评分存在未知项",
  new_evidence_pending: "新增材料尚待复核",
  experiment_prerequisites: "实验条件尚未齐备",
  limited_evidence: "至少一项评估依据有限",
  countersearch_incomplete: "反证义务尚未完整完成",
};
const priorityRubric = {
  value: [
    "未提出可判定问题",
    "痛点有材料，价值待核对",
    "影响对象与可测改善明确",
    "独立成员确认价值与比较目标",
  ],
  novelty: [
    "已有工作直接覆盖",
    "存在差异设想，反证尚不足",
    "反证义务完成，仍有可定位差异",
    "差异另经独立逐篇复核",
  ],
  feasibility: [
    "硬约束不满足",
    "关键资源或数据待核对",
    "方案和资源就绪，尚未试跑",
    "当前方案试跑经独立成员核对",
  ],
};
Object.assign(errors, {
  priority_context_changed: "研究记录或审核规则已更新。请关闭表单、更新状态后重新评估；此次没有覆盖原记录。",
  priority_evidence_required: "每个确定的评分至少需要一条论文或技术报告原文依据。",
  priority_evidence_invalid: "依据不属于本课题的有效论文或技术报告引文。",
  priority_prior_art_conflict: "已有直接覆盖判断，请先逐篇复核冲突，不能用高差异分覆盖。",
  priority_countersearch_incomplete: "反证或新材料复核尚未完成，差异证据只能保持未知、0 或 1。",
  priority_independent_comparisons_required: "差异证据 3 级需要独立成员完成对应逐篇比较。",
  priority_experiment_not_ready: "实验参数或资源条件尚未就绪，不能评为可行性 2 级。",
  priority_pilot_record_required: "需要当前方案的最新试跑通过独立核对，才能评为可行性 3 级。",
});
function prioritySummary(p) {
  return Object.entries(priorityNames)
    .map(([k, label]) => `${label}：${p?.scores?.[k] ?? "待评估"}`)
    .join(" · ");
}
function renderPriority(card, node) {
  const p = card.priority;
  if (!p) return;
  section("研究投入优先级", node);
  node.append(tag(priorityBuckets[p.bucket], p.bucket === "blocked" ? "danger" : "warning"));
  node.append(el("p", prioritySummary(p), "claim"));
  node.append(el("p", "分项按 0–3 记录依据，未知项留空。", "muted"));
  if (p.reasons.length) node.append(el("p", p.reasons.map((r) => priorityReasons[r] || r).join("；")));
  if (p.assessment) {
    const a = p.assessment;
    node.append(
      el("p", `评估人：${a.actor_name} · 候选 V${a.candidate_version} · ${a.created_at.slice(0, 10)}`),
    );
    for (const [key, label] of Object.entries(priorityNames)) {
      node.append(
        el(
          "p",
          `${label}（${a[key].score ?? "未知"}${p.stale ? "，历史评分不参与排序" : ""}）：${a[key].reason}`,
        ),
      );
      for (const id of a[key].evidence_ids) {
        const e = card.evidence.find((item) => item.id === id);
        if (e) node.append(el("blockquote", e.quote));
        else node.append(el("p", "引用依据：" + id, "muted"));
      }
    }
  }
  if (card.can_assess_priority)
    node.append(action(p.assessment ? "重评研究优先级" : "评估研究优先级", () => priorityForm(card)));
  else node.append(el("p", "评分由非候选作者的课题所有者或复核成员填写。", "muted"));
}
function priorityForm(card) {
  if (!requireProjectWrite()) return;
  const c = card.candidate,
    p = card.priority,
    project = state.project,
    token = state.token,
    epoch = workspaceEpoch;
  const current = () =>
    state.project === project &&
    state.token === token &&
    workspaceEpoch === epoch &&
    state.card?.candidate.id === c.id;
  modal("评估研究优先级 · V" + c.version, (body) => {
    const form = el("form");
    body.append(form);
    form.append(
      el(
        "p",
        "每项注明判断依据；无法判断时保持未知并说明缺少什么。保存会留下署名历史，但不改变正式新颖性结论。",
      ),
    );
    const refs = card.evidence.filter((e) =>
      card.documents.some(
        (d) => d.id === e.document_id && ["paper", "technical_report"].includes(d.content.kind),
      ),
    );
    for (const [key, label] of Object.entries(priorityNames)) {
      const box = el("fieldset"),
        legend = el("legend", label);
      box.append(legend);
      form.append(box);
      const wrap = el("label", "评分"),
        select = el("select");
      select.name = key;
      wrap.append(select);
      box.append(wrap);
      for (const [val, title] of [
        ["", "未知 · 待评估"],
        ...priorityRubric[key].map((t, i) => [String(i), `${i} · ${t}`]),
      ]) {
        const option = el("option", title);
        option.value = val;
        if (key === "feasibility" && val === "3" && !p.pilot_review_valid) option.disabled = true;
        if (key === "feasibility" && val === "2" && !p.experiment_ready) option.disabled = true;
        if (key === "novelty" && Number(val) >= 2 && (!p.countersearch_complete || c.freshness === "stale"))
          option.disabled = true;
        if (key === "novelty" && val === "3" && !p.human_comparisons_complete) option.disabled = true;
        if (key === "novelty" && Number(val) > 0 && p.novelty_conflict) option.disabled = true;
        select.append(option);
      }
      select.value = p.stale ? "" : String(p.scores[key] ?? "");
      if (key === "novelty")
        box.append(
          el("p", "2 级需完成反证与新材料复核；3 级另需独立逐篇比较。直接覆盖冲突需先处理。", "muted"),
        );
      if (key === "feasibility")
        box.append(
          el("p", "2 级需实验方案与资源就绪；3 级需最新试跑通过独立核对。可到实验页记录与复核。", "muted"),
        );
      const reason = field(
        box,
        "理由或未决问题",
        key + "_reason",
        p.assessment?.[key]?.reason || "",
        "textarea",
      );
      reason.minLength = 5;
      reason.maxLength = 2000;
      box.append(el("p", "勾选支撑该项判断的原文（确定评分必选）", "muted"));
      if (!refs.length)
        box.append(el("p", "尚无可选的论文引文。请先在已有工作比较中补充证据；当前可保存未知及理由。"));
      for (const e of refs) {
        const row = el("label"),
          input = el("input");
        input.type = "checkbox";
        input.name = key + "_evidence";
        input.value = e.id;
        input.checked = !p.stale && (p.assessment?.[key]?.evidence_ids || []).includes(e.id);
        row.append(input, document.createTextNode(e.quote.slice(0, 180)));
        box.append(row);
      }
    }
    const button = el("button", "保存成员评估");
    button.type = "submit";
    form.append(button);
    const feedback = el("p", "", "form-error");
    feedback.setAttribute("role", "alert");
    form.append(feedback);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (button.disabled || !current()) return;
      button.disabled = true;
      feedback.textContent = "";
      const fields = new FormData(form),
        payload = { expected_candidate_version: c.version, expected_context: p.context };
      for (const k of Object.keys(priorityNames))
        payload[k] = {
          score: fields.get(k) === "" ? null : Number(fields.get(k)),
          reason: fields.get(k + "_reason"),
          evidence_ids: fields.getAll(k + "_evidence"),
        };
      try {
        await api(`/api/projects/${project}/candidates/${c.id}/priority`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
      } catch (error) {
        if (current()) {
          feedback.textContent = error.message;
          button.disabled = false;
        }
        return;
      }
      if (!current()) return;
      if (form.isConnected) $("#modal").close();
      try {
        await refresh();
        if (current()) await loadCard(c.id);
      } catch {
        if (current()) showNotice("评分已保存，页面更新失败。请更新状态，无需重复保存。", true);
        return;
      }
      if (current()) showNotice("成员评估已保存。分项评分和排序已更新，正式新颖性结论未改变。");
    });
  });
}
