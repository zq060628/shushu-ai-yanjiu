"use strict";
const ratingLabels = { supported: "原文覆盖", different: "明确不兼容", unknown: "缺失或不能判断" };
Object.assign(errors, {
  evaluation_independent_reviewers_required: "批次创建者及候选作者不能担任该批次标注者。",
  evaluation_requires_1_to_24_comparisons: "请选择已经结束且包含 1–24 项比较的运行。",
  evaluation_run_not_finished: "请等待运行结束后再冻结验收批次。",
  evaluation_not_assigned: "你不是这批材料的指定标注者。",
  evaluation_quote_required: "原文覆盖或明确不兼容的判断必须附原文引句。",
  evaluation_quote_invalid: "引句无法在冻结材料中唯一定位，请从原文复制完整且唯一的句子。",
  evaluation_already_submitted: "这项标注已经提交并冻结；如需更正，请创建新批次保留历史。",
  evaluation_independent_adjudicator_required: "裁决须由未参与本批次标注的第三人成员完成。",
  evaluation_adjudication_not_available: "尚未完成全部标注，或该题没有待裁决分歧。",
  evaluation_snapshot_integrity_failed: "验收快照完整性检查失败，请停止使用本批次结果。",
});

let evaluationRequest = 0;
function clearEvaluationView() {
  evaluationRequest++;
  $("#evaluations-content")?.replaceChildren();
}
function evaluationContext() {
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    request = ++evaluationRequest;
  const scopeCurrent = () =>
    !!token &&
    state.token === token &&
    state.actorId === actor &&
    sessionRevision === session &&
    state.project === project &&
    workspaceEpoch === epoch &&
    state.view === "evaluations";
  return {
    base: root(),
    scopeCurrent,
    current: () => scopeCurrent() && evaluationRequest === request,
  };
}
function evaluationSummary(batch) {
  const cases = batch.cases || [],
    report = batch.report || {};
  const complete = batch.all_ratings_submitted === true;
  const unresolved =
    complete && Number.isInteger(report.resolved_cases)
      ? Math.max(0, cases.length - report.resolved_cases)
      : null;
  const ready =
    complete && cases.length > 0 && unresolved === 0 && Number.isFinite(report.exact_case_match_rate);
  return {
    myPending: cases.filter((item) => item.can_rate === true).length,
    myAdjudications: cases.filter((item) => item.can_adjudicate === true).length,
    mySubmitted: cases.filter((item) => item.submitted === true).length,
    unresolved,
    ready,
    matchText: ready ? (report.exact_case_match_rate * 100).toFixed(1) + "%" : "尚未计算",
  };
}
function beginEvaluationRead(context, text) {
  const node = $("#evaluations-content"),
    loading = el("p", text, "evaluation-read-status");
  loading.setAttribute("role", "status");
  if (node.dataset.evaluationView === "batch") node.replaceChildren(loading);
  else {
    node.querySelector(".evaluation-read-status")?.remove();
    node.prepend(loading);
  }
  node.setAttribute("aria-busy", "true");
  return loading;
}
function endEvaluationRead(context, loading) {
  const node = $("#evaluations-content");
  if (context.current() || node.contains(loading)) {
    loading.remove();
    node.removeAttribute("aria-busy");
  }
}
function evaluationReadFailure(context, error, retry, saved = "") {
  if (!context.current()) return;
  const node = $("#evaluations-content"),
    message = el("p", error.message, "form-error");
  message.setAttribute("role", "alert");
  node.dataset.evaluationView = "failure";
  node.replaceChildren(
    el("h3", saved ? saved + "。报告暂未载入" : "暂时无法读取验收材料"),
    message,
    el("p", "已冻结记录保持不变。重新读取只查询已保存内容，不会创建批次或提交标注。", "muted"),
    action(saved ? "重新读取已冻结批次" : "重新读取验收批次", () => context.current() && retry()),
    action("返回验收批次", () => context.current() && renderEvaluations()),
  );
  if (saved) showNotice(saved + "，但报告读取失败。无需重复提交，可仅重新读取。", true);
}
async function evaluationRead(context, path) {
  try {
    const value = await api(path);
    return context.current() ? value : null;
  } catch (error) {
    if (context.current()) throw error;
    return null;
  }
}

async function renderEvaluations() {
  const context = evaluationContext();
  const loading = beginEvaluationRead(context, "正在读取验收批次…仍可选择列表中另一批次。");
  let batches;
  try {
    batches = await evaluationRead(context, context.base + "/evaluations");
  } catch (error) {
    evaluationReadFailure(context, error, renderEvaluations);
    return;
  } finally {
    endEvaluationRead(context, loading);
  }
  if (!batches) return;
  const node = $("#evaluations-content");
  node.dataset.evaluationView = "list";
  node.replaceChildren(
    el(
      "p",
      "这是既有运行结束后的复核。标注完成前，验收界面隐藏机器和其他成员判断；课题其他页面可能暴露原结果，因此不宣称严格盲测。",
      "banner",
    ),
  );
  if (state.projects.find((p) => p.id === state.project)?.member_role === "owner")
    node.append(action("冻结一批待验收材料", createEvaluationForm));
  if (!batches.length)
    node.append(emptyState("还没有验收批次", "课题所有者可选取一次已结束的运行，指定至少两名成员独立标注。"));
  for (const batch of batches) {
    const entry = el("div", undefined, "entry");
    entry.append(
      el("h3", batch.name),
      el(
        "p",
        `${batch.case_count} 题 · ${batch.purpose === "automated_workflow_test" ? "自动化工程测试" : "科研成员复核"}`,
      ),
      el("p", "打开后查看自己的待办与本批次进度。", "muted"),
      action("打开验收批次", () => context.scopeCurrent() && openEvaluation(batch.id)),
    );
    node.append(entry);
  }
}

async function createEvaluationForm() {
  if (state.projects.find((p) => p.id === state.project)?.member_role !== "owner") return;
  const context = evaluationContext(),
    previousModal = modalRevision;
  const [members, me] = await Promise.all([
    evaluationRead(context, context.base + "/members"),
    evaluationRead(context, "/api/me"),
  ]);
  if (!members || !me || !context.current() || previousModal !== modalRevision) return;
  modal("冻结科研验收批次", (body) => {
    const form = el("form");
    body.append(form);
    field(form, "批次名称", "name", "科研复核 · " + new Date().toISOString().slice(0, 10));
    const jobs = {};
    for (const job of state.jobs || []) {
      const count = (job.result?.opportunities || []).reduce(
        (n, o) => n + (o.comparison_ids || []).length,
        0,
      );
      if (!["queued", "running"].includes(job.status) && count >= 1 && count <= 24)
        jobs[job.id] =
          job.created_at.slice(0, 10) + " · " + job.request.question.slice(0, 65) + ` · ${count} 项比较`;
    }
    if (!Object.keys(jobs).length) {
      body.replaceChildren(
        el(
          "p",
          "尚无可冻结的运行。需要一轮已结束、包含 1–24 项逐条件比较的候选调研；仅收集文献或没有比较的运行不能创建复核批次。",
          "banner",
        ),
      );
      return;
    }
    selectField(form, "待验收运行", "job", jobs, Object.keys(jobs)[0]);
    form.append(
      el(
        "p",
        "至少选择两名不同成员；系统会拒绝候选作者自评。标签提交后不可覆盖，修改必须另建批次。",
        "muted",
      ),
    );
    for (const member of members.filter((m) => m.role !== "viewer" && m.actor_id !== me.id))
      check(form, member.name + " · " + member.role, "reviewer_" + member.actor_id, false);
    if (members.filter((m) => m.role !== "viewer" && m.actor_id !== me.id).length < 2)
      form.append(el("p", "当前可选成员不足两名，请先由管理员添加个人身份，并加入本课题。", "banner"));
    let unconfirmed = false;
    submit(
      form,
      "冻结材料与机器结果",
      async (data) => {
        if (!context.current()) return;
        const reviewer_ids = members.filter((m) => data.has("reviewer_" + m.actor_id)).map((m) => m.actor_id);
        if (reviewer_ids.length < 2) throw new Error("至少选择两名独立标注者。");
        let batch;
        try {
          batch = await api(context.base + "/evaluations", {
            method: "POST",
            body: JSON.stringify({ name: data.get("name"), discovery_id: data.get("job"), reviewer_ids }),
          });
        } catch (error) {
          if (!context.current()) return;
          if (error.request_not_sent) throw error;
          if (!error.status || error.status >= 500 || error.status === 408) {
            unconfirmed = true;
            form.append(
              el(
                "p",
                "批次冻结结果未确认，已保留原请求标识并暂停本表单重发。请点击工作台“核查未确认请求”只读查询；刷新后用同一成员进入本课题仍可核查。",
                "banner",
              ),
              action("核查未确认请求", () => {
                if (context.current()) $("#pending-request-check")?.click();
              }),
              action("仅核对批次列表", () => {
                if (!context.current()) return;
                $("#modal").close();
                return renderEvaluations();
              }),
            );
            throw new Error("批次冻结结果未确认，请核查原请求，不要重复创建。");
          }
          throw error;
        }
        if (!context.current()) return;
        $("#modal").close();
        showNotice("复核批次已冻结。正在读取材料，无需重复创建。");
        await openEvaluation(batch.id, { saved: "复核批次已冻结" });
      },
      { isCurrent: context.current, isReady: () => !unconfirmed },
    );
  });
}

async function openEvaluation(id, { saved = "" } = {}) {
  const context = evaluationContext();
  const loading = beginEvaluationRead(context, "正在读取所选验收批次…");
  let batch;
  try {
    batch = await evaluationRead(context, context.base + "/evaluations/" + id);
    if (batch && batch.id !== id) throw new Error("返回的批次不属于本次选择，已停止显示。请重新读取。");
  } catch (error) {
    evaluationReadFailure(context, error, () => openEvaluation(id, { saved }), saved);
    return;
  } finally {
    endEvaluationRead(context, loading);
  }
  if (!batch) return;
  if (saved)
    showNotice(
      saved +
        "。报告已载入，请核对冻结内容。" +
        (saved.startsWith("查询") ? "本次查询没有重发或覆盖记录。" : "无需重复提交。"),
    );
  const node = $("#evaluations-content");
  node.dataset.evaluationView = "batch";
  node.replaceChildren(action("返回验收批次", renderEvaluations), el("h2", batch.name));
  if (batch.purpose === "automated_workflow_test")
    node.append(el("p", "自动化工程测试：多账号操作不能作为真人专家评价。", "banner"));
  const report = batch.report;
  const summary = evaluationSummary(batch),
    flow = el("ol", undefined, "evaluation-flow"),
    complete = batch.all_ratings_submitted === true;
  flow.setAttribute("aria-label", "本批次验收流程");
  for (const [title, text, status] of [
    ["冻结材料", "原文与候选已固定", "complete"],
    ["独立标注", complete ? "指定标注已齐备" : "等待指定成员提交", complete ? "complete" : "current"],
    [
      "分歧处理",
      !complete
        ? "全部标注后判断"
        : summary.unresolved === null
          ? "参考标签状态尚未取得"
          : summary.unresolved
            ? `尚有 ${summary.unresolved} 题未形成参考标签`
            : "参考标签已形成",
      !complete || summary.unresolved === null ? "waiting" : summary.unresolved ? "current" : "complete",
    ],
    [
      "核对报告",
      summary.ready ? "报告可核对，科研效力另行判断" : "等待参考标签与报告",
      summary.ready ? "current" : "waiting",
    ],
  ]) {
    const item = el("li");
    item.dataset.state = status;
    item.append(el("strong", title), el("span", text));
    flow.append(item);
  }
  node.append(flow);
  const task = el("section", undefined, "evaluation-task");
  task.setAttribute("aria-label", "我的复核任务");
  task.append(
    el("h3", "我的复核任务"),
    el(
      "p",
      `待你标注 ${summary.myPending} 题 · 可裁决 ${summary.myAdjudications} 题 · 你已提交 ${summary.mySubmitted} 题`,
      "evaluation-task-counts",
    ),
  );
  const next = batch.cases.find((item) => item.can_rate) || batch.cases.find((item) => item.can_adjudicate);
  task.append(
    el(
      "p",
      next
        ? "先阅读冻结原文，再逐项判断。提交后记录冻结；不能判断是有效答案。"
        : complete
          ? "当前身份没有待提交题目。可阅读冻结记录和报告；分歧由符合条件的第三人成员处理。"
          : "当前身份没有可提交题目。等待指定成员完成；机器与其他成员判断暂不展示。",
      "muted",
    ),
  );
  if (next)
    task.append(
      action(
        next.can_rate ? "开始我的下一题" : "处理可裁决分歧",
        () => context.current() && evaluationCase(batch, next, context),
      ),
    );
  const progress = el("progress"),
    progressText = el("p", `${batch.ratings_received}/${batch.ratings_required} 份指定标注已提交`, "muted");
  if (Number.isFinite(batch.ratings_required) && batch.ratings_required > 0) {
    progress.max = batch.ratings_required;
    progress.value = batch.ratings_received;
    progress.setAttribute("aria-label", "本批次指定标注提交进度");
    task.append(progressText, progress);
  }
  node.append(task);
  const statistics = el("details", undefined, "evaluation-statistics");
  statistics.append(
    el(
      "summary",
      summary.ready ? `核对统计 · 六条件匹配 ${summary.matchText}` : "核对统计 · 尚未完成标注或分歧处理",
    ),
  );
  statistics.append(
    makeTable(
      ["检查项", "当前结果"],
      [
        [
          "独立标注",
          batch.all_ratings_submitted ? "全部指定标注已提交" : "进行中；机器判断及其他标签尚未展示",
        ],
        ["存在分歧的题数", String(report.conflicting_cases ?? "待完成标注")],
        [
          "已形成参考标签",
          report.resolved_cases == null ? "尚未计算" : `${report.resolved_cases}/${report.total_cases}`,
        ],
        [
          "机器六条件全部匹配",
          report.exact_case_match_rate == null
            ? "待全部标注及分歧处理完成后计算"
            : `${report.exact_case_matches}/${report.total_cases}（${(report.exact_case_match_rate * 100).toFixed(1)}%）`,
        ],
      ],
    ),
  );
  statistics.append(
    el("p", "统计范围：本批次成员标签。当前采用开放复核，其他课题页面仍可查看原结果。", "muted"),
  );
  node.append(statistics);
  const filterBox = el("div", undefined, "evaluation-filter"),
    filter = el("select"),
    label = el("label", "筛选题目"),
    visible = el("p", undefined, "muted"),
    entries = [];
  filter.id = "evaluation-case-filter";
  label.htmlFor = filter.id;
  visible.setAttribute("role", "status");
  for (const [key, title] of Object.entries({
    all: "全部题目",
    mine: "待我标注",
    adjudicate: "可裁决分歧",
    submitted: "我已提交",
  })) {
    const option = el("option", title);
    option.value = key;
    filter.append(option);
  }
  filter.value = "all";
  filterBox.append(label, filter, visible);
  node.append(filterBox);
  batch.cases.forEach((item, i) => {
    const entry = el("div", undefined, "entry");
    entry.append(
      el("h3", `第 ${i + 1} 题 · ${item.document.content.title}`),
      el("p", item.candidate.title),
      tag(
        item.can_rate
          ? "待你标注"
          : item.can_adjudicate
            ? "可参与分歧裁决"
            : item.conflicting && !item.reference_labels
              ? "等待第三方裁决"
              : item.submitted
                ? "你已提交"
                : item.reference_labels
                  ? "参考标签已形成"
                  : "等待指定成员",
      ),
      action(
        item.can_rate ? "阅读材料并独立标注" : item.can_adjudicate ? "查看分歧并裁决" : "阅读冻结题目与记录",
        () => context.current() && evaluationCase(batch, item, context),
      ),
    );
    entries.push({ entry, item });
    node.append(entry);
  });
  const applyFilter = () => {
    if (!context.current()) return;
    let count = 0;
    for (const { entry, item } of entries) {
      const show =
        filter.value === "all" ||
        (filter.value === "mine" && item.can_rate) ||
        (filter.value === "adjudicate" && item.can_adjudicate) ||
        (filter.value === "submitted" && item.submitted);
      entry.hidden = !show;
      if (show) count++;
    }
    visible.textContent =
      `显示 ${count}/${entries.length} 题` + (count ? "" : "。当前筛选没有题目，可切换到全部题目。");
  };
  filter.addEventListener("change", applyFilter);
  applyFilter();
  const exportBox = el("details"),
    content = el("textarea");
  content.readOnly = true;
  content.rows = 12;
  content.value = JSON.stringify(batch, null, 2);
  content.setAttribute("aria-label", "验收报告 JSON（只读）");
  exportBox.append(
    el("summary", "完整冻结题目与当前可见报告"),
    el("p", "冻结指纹：" + batch.fingerprint, "muted"),
    content,
  );
  node.append(
    exportBox,
    action("导出当前验收报告", () => downloadObject(batch, "evaluation-" + id + ".json")),
  );
}

function evaluationRatingMatches(record, wanted, document) {
  if (!record || record.note !== wanted.note || !record.facets) return false;
  const points = Array.from(document.text);
  return Object.keys(facetNames).every((key) => {
    const saved = record.facets[key],
      expected = wanted.facets[key];
    if (!saved || saved.verdict !== expected.verdict || saved.reasoning !== expected.reasoning) return false;
    if (!expected.quote) return saved.quote === "";
    if (
      saved.parse_hash !== document.parse_hash ||
      !Number.isInteger(saved.start) ||
      !Number.isInteger(saved.end) ||
      saved.start < 0 ||
      saved.end <= saved.start ||
      saved.end > points.length ||
      points.slice(saved.start, saved.end).join("") !== saved.quote
    )
      return false;
    // The API retains exact source text and only repairs unique PDF whitespace.
    // Never erase letters, punctuation or hyphens while comparing a receipt.
    return (
      saved.quote === expected.quote ||
      saved.quote
        .replace(/-\s*[\r\n]\s*/g, "-")
        .trim()
        .replace(/\s+/g, " ") === expected.quote.trim().replace(/\s+/g, " ")
    );
  });
}

function evaluationCase(batch, item, context) {
  if (!context.current()) return;
  modal("冻结材料 · " + item.document.content.title, (body) => {
    const editable = item.can_rate || item.can_adjudicate,
      form = editable ? el("form", undefined, "evaluation-editor experiment-editor") : null,
      editorRevision = modalRevision,
      actor = state.actorId;
    const current = () =>
      context.current() &&
      modalRevision === editorRevision &&
      $("#modal").open &&
      (!form || (form.isConnected && body.contains(form)));
    const sections = [],
      fields = editable ? el("div", undefined, "experiment-fields") : body,
      navigation = editable ? el("nav", undefined, "experiment-navigation") : null,
      jump = editable ? el("select") : null;
    const navigate = (box) => {
      if (!current()) return;
      jump.value = box.id;
      for (const section of sections)
        section.button.setAttribute("aria-current", section.box === box ? "location" : "false");
      box.focus({ preventScroll: true });
      box.scrollIntoView({ block: "start", behavior: "auto" });
    };
    const group = (title) => {
      const box = el("fieldset", undefined, "evaluation-section experiment-section"),
        option = el("option", title),
        button = action(title, () => navigate(box));
      box.id = "evaluation-section-" + (sections.length + 1);
      box.tabIndex = -1;
      box.append(el("legend", title));
      option.value = box.id;
      jump.append(option);
      button.setAttribute("aria-controls", box.id);
      button.setAttribute("aria-current", sections.length ? "false" : "location");
      navigation.append(button);
      sections.push({ box, button });
      fields.append(box);
      return box;
    };
    if (editable) {
      body.append(form);
      form.append(
        el("p", item.candidate.title, "evaluation-editor-context"),
        el(
          "p",
          item.can_adjudicate
            ? "对照冻结原文与成员分歧，独立填写裁决。不能覆盖既有记录。"
            : "先阅读冻结材料，再独立填写六项判断。提交后冻结；更正需要新建批次。",
          "muted",
        ),
      );
      navigation.setAttribute("aria-label", item.can_adjudicate ? "第三方裁决章节" : "独立标注章节");
      jump.id = "evaluation-section";
      const jumpLabel = el("label", "定位到章节");
      jumpLabel.htmlFor = jump.id;
      navigation.append(el("strong", item.can_adjudicate ? "分歧裁决" : "独立标注"), jumpLabel, jump);
      jump.addEventListener("change", () => {
        const section = sections.find((s) => s.box.id === jump.value);
        if (section) navigate(section.box);
      });
      const layout = el("div", undefined, "experiment-layout");
      layout.append(navigation, fields);
      form.append(layout);
    } else body.append(el("h3", item.candidate.title));
    const material = editable ? group("1 · 冻结材料") : body;
    material.append(el("p", item.candidate.claim));
    material.append(
      makeTable(
        ["条件", "候选要求"],
        Object.entries(item.candidate.facets).map(([key, value]) => [facetNames[key], value]),
      ),
    );
    const source = el("details"),
      text = el("textarea");
    text.readOnly = true;
    text.rows = editable ? 10 : 16;
    text.value = item.document.text;
    text.setAttribute("aria-label", "冻结来源原文（可复制）");
    source.append(
      el(
        "summary",
        `阅读冻结${item.document.content.text_kind === "full_text" ? "全文" : "摘要或摘录"} · ${item.document.version}`,
      ),
      text,
    );
    const scope = ResearchUX.reviewMaterial(item.document);
    material.append(
      el(
        "p",
        `材料范围：${scope.scope} · 冻结版本 ${scope.version} · ${scope.characters ?? "未知"} 字符`,
        "evaluation-material-meta",
      ),
      el("p", scope.description, "banner"),
      source,
      el("p", "来源解析指纹：" + item.document.parse_hash, "evaluation-source-fingerprint muted"),
    );
    if (item.machine_comparison) {
      material.append(el("h3", "标注已冻结：现在展示机器与成员判断"));
      material.append(
        makeTable(
          ["条件", "机器", ...item.ratings.map((_, i) => "标注者 " + (i + 1)), "参考标签"],
          Object.keys(facetNames).map((key) => [
            facetNames[key],
            ratingLabels[item.machine_comparison.facets[key].verdict],
            ...item.ratings.map((r) => ratingLabels[r.content.facets[key].verdict]),
            ratingLabels[item.reference_labels?.[key]] || "待裁决",
          ]),
        ),
      );
      const audit = el("details");
      audit.append(
        el("summary", "查看逐项理由、原文及记录者"),
        el(
          "pre",
          JSON.stringify(
            { machine: item.machine_comparison, ratings: item.ratings, adjudication: item.adjudication },
            null,
            2,
          ),
        ),
      );
      material.append(audit);
    }
    if (!item.can_rate && !item.can_adjudicate) {
      body.append(el("p", item.submitted ? "你的标注已冻结；更正请另建批次。" : "当前身份不能提交本题。"));
      if (item.own_rating) body.append(el("pre", JSON.stringify(item.own_rating, null, 2)));
      return;
    }
    material.append(
      el(
        "p",
        "原文覆盖：明确涵盖候选条件。明确不兼容：原文明确描述不兼容条件。缺失、摘要未提及或尚未验证：选不能判断。请独立阅读全文，不从机器猜标签。",
        "banner",
      ),
    );
    for (const [key, label] of Object.entries(facetNames)) {
      const box = group(`${sections.length + 1} · ${label}`);
      box.append(el("p", "候选要求：" + (item.candidate.facets[key] || "该项范围尚未记录"), "muted"));
      const choice = selectField(box, label + " · 判断", key, { "": "请独立选择", ...ratingLabels }, "");
      choice.required = true;
      const reason = field(box, label + " · 理由", key + "_reason", "", "textarea");
      reason.minLength = 5;
      reason.maxLength = 1800;
      reason.rows = 3;
      const quote = field(box, label + " · 原文引句", key + "_quote", "", "textarea", false);
      quote.maxLength = 2500;
      quote.rows = 3;
      box.append(
        el(
          "p",
          "选择原文覆盖或明确不兼容时，请附唯一引句；无法判断时可留空。",
          "evaluation-field-help muted",
        ),
      );
      choice.addEventListener("change", () => {
        quote.required = choice.value !== "unknown";
      });
    }
    const final = group("8 · 检查与提交");
    final.append(
      el(
        "p",
        "逐项核对判断、理由与原文。缺失、摘要未提及或未验证应保持不能判断；提交后记录冻结，更正请新建批次。",
        "muted",
      ),
    );
    const note = field(final, "补充说明", "note", "", "textarea", false);
    note.maxLength = 2000;
    note.rows = 3;
    let unconfirmed = null,
      queryButton = null;
    const status = el("p", "提交后记录冻结，不会修改候选的新颖性结论。", "experiment-save-status"),
      feedback = el("p", "", "form-error"),
      actions = el("div", undefined, "evaluation-actions experiment-actions"),
      copy = el("div", undefined, "experiment-action-copy"),
      buttons = el("div", undefined, "evaluation-buttons");
    status.setAttribute("role", "status");
    feedback.setAttribute("role", "alert");
    copy.append(el("strong", item.can_adjudicate ? "第三方裁决" : "独立标注"), status, feedback);
    actions.append(copy, buttons);
    const lockPayload = (locked) => {
      for (const control of fields.querySelectorAll("input, select, textarea"))
        if (control.name && !control.readOnly) control.disabled = locked;
    };
    const confirmSubmission = async () => {
      if (!current() || !unconfirmed) return;
      status.textContent = "正在只读核查冻结批次，不会重复提交…";
      try {
        const latest = await evaluationRead(context, context.base + "/evaluations/" + batch.id);
        if (!latest || !current()) return;
        if (latest.id !== batch.id || latest.fingerprint !== batch.fingerprint)
          throw new Error("返回记录不属于原冻结批次，提交结果仍未确认。");
        const received = latest.cases.find((c) => c.id === item.id),
          row = item.can_adjudicate ? received?.adjudication : received?.own_rating,
          content = item.can_adjudicate ? row?.content : row;
        if (!row) {
          feedback.textContent = "尚未查到冻结记录，请保留草稿继续查询。本次没有重发标注或裁决。";
          showNotice(feedback.textContent, true);
          status.textContent = "原提交状态待确认，请继续查询。";
          return;
        }
        if (
          (item.can_adjudicate && row.actor_id !== actor) ||
          !evaluationRatingMatches(content, unconfirmed, item.document)
        ) {
          feedback.textContent =
            "查询发现已冻结记录，但记录者或内容与本次提交不一致，不能确认本次提交。原草稿保留且禁止重发；请核对冻结记录，更正需要新批次。";
          showNotice(feedback.textContent, true);
          status.textContent = "已有冻结记录；原提交仍未确认。";
          const record = el("details");
          record.append(el("summary", "查看已冻结记录（只读）"), el("pre", JSON.stringify(row, null, 2)));
          if (!final.querySelector(".evaluation-recovered-record")) {
            record.className = "evaluation-recovered-record";
            final.append(record);
          }
          return;
        }
        $("#modal").close();
        showNotice("查询发现已冻结记录，与本次提交内容相符。本次没有重发，也没有覆盖原标注。");
        await openEvaluation(batch.id, { saved: "查询发现与本次提交相符的已冻结记录" });
      } catch (error) {
        if (current()) {
          feedback.textContent = error.message + " 原提交仍未确认，草稿保留；可继续只读查询。";
          status.textContent = "核查失败，原提交仍未确认。";
          showNotice(feedback.textContent, true);
        }
      }
    };
    const button = submit(
      form,
      item.can_adjudicate ? "提交第三方裁决并冻结" : "提交独立标注并冻结",
      async (data) => {
        if (!current() || unconfirmed) return;
        const facets = Object.fromEntries(
          Object.keys(facetNames).map((key) => [
            key,
            { verdict: data.get(key), reasoning: data.get(key + "_reason"), quote: data.get(key + "_quote") },
          ]),
        );
        const payload = { facets, note: data.get("note") };
        lockPayload(true);
        status.textContent = "正在提交并等待冻结确认，请勿重复提交。";
        feedback.textContent = "";
        try {
          await api(
            `${context.base}/evaluations/${batch.id}/cases/${item.id}/${item.can_adjudicate ? "adjudication" : "ratings"}`,
            { method: "POST", body: JSON.stringify(payload) },
          );
        } catch (error) {
          if (!current()) return;
          if (
            !error.request_not_sent &&
            (!error.status ||
              error.status >= 500 ||
              error.status === 408 ||
              ["evaluation_already_submitted", "evaluation_adjudication_not_available"].includes(error.code))
          ) {
            unconfirmed = payload;
            button.hidden = true;
            status.textContent = "提交状态待确认，原内容暂时锁定。请核对原提交记录。";
            queryButton = action("仅查询提交状态", confirmSubmission);
            buttons.append(queryButton);
            queryButton.focus({ preventScroll: true });
            queryButton.scrollIntoView({ block: "nearest", behavior: "auto" });
            feedback.textContent = "提交结果未确认，请仅查询提交状态，不要重复提交。";
            showNotice(feedback.textContent, true);
            return;
          }
          lockPayload(false);
          status.textContent = "提交未被接受，草稿保留；请核对错误后修改。";
          feedback.textContent = error.message;
          showNotice(feedback.textContent, true);
          return;
        }
        if (!current()) return;
        $("#modal").close();
        const saved = item.can_adjudicate ? "第三方裁决已提交并冻结" : "独立标注已提交并冻结";
        showNotice(saved + "，无需重复提交。");
        await openEvaluation(batch.id, { saved });
      },
      { isCurrent: current, isReady: () => !unconfirmed, closeOnSuccess: false },
    );
    buttons.append(button);
    form.append(actions);
    if (typeof ResizeObserver === "function") {
      const dialog = $("#modal"),
        header = dialog.querySelector(".section-head");
      if (header) {
        const stop = () => {
            observer.disconnect();
            dialog.removeEventListener("close", stop);
          },
          observer = new ResizeObserver(() => {
            if (!current()) {
              stop();
              return;
            }
            form.style.setProperty(
              "--evaluation-header-height",
              header.getBoundingClientRect().height + "px",
            );
            form.style.setProperty(
              "--evaluation-nav-height",
              navigation.getBoundingClientRect().height + "px",
            );
          });
        observer.observe(header);
        observer.observe(navigation);
        dialog.addEventListener("close", stop, { once: true });
      }
    }
  });
}
