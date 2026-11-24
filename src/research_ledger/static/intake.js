"use strict";
function localFullTextRequested() {
  const sources = selectedResearchSources();
  return (
    sources.length === 1 &&
    sources[0] === "local" &&
    $("#research-fulltext").checked &&
    $("#research-local-fulltext").checked
  );
}
const intakeLabels = {
  domain: "领域与研究对象",
  data: "已有或计划使用的数据",
  equipment: "设备说明",
  ram_gib: "可用内存（GiB）",
  gpu_memory_gib: "可用显存（GiB；无 GPU 填 0）",
  skills: "个人或团队能力",
  available_hours: "可投入研究工时（小时）",
  experiment_budget_usd: "实验费用上限（美元；与 Agent 调研预算分开）",
};
const intakeNumeric = new Set(["ram_gib", "gpu_memory_gib", "available_hours", "experiment_budget_usd"]);
const intakeAccessLabels = {
  unknown: "尚未核对",
  available: "成员声明可使用",
  permission_needed: "仍需许可或申请",
};
const intakeControls = {};
const intakeBox = el("fieldset");
intakeBox.id = "research-conditions";
intakeBox.append(
  el("legend", "本轮研究条件"),
  el(
    "p",
    "空白表示未知；0 表示明确没有该资源。以下均为成员声明，系统不会据此声称已验证资源或数据许可。",
    "field-help",
  ),
);
const intakeGroups = [
  ["研究对象与数据", "先说明准备研究什么、使用哪些数据。数据许可按你的声明保留。", ["domain", "data"]],
  [
    "设备与投入",
    "只填写已知资源；留空表示未知，0 表示明确没有。",
    ["equipment", "ram_gib", "gpu_memory_gib", "available_hours", "experiment_budget_usd"],
  ],
  ["个人或团队能力", "说明熟悉的方法、工具，以及需要补足的能力。", ["skills"]],
];
const intakeSections = [];
for (const [title, description, keys] of intakeGroups) {
  const section = el("section", undefined, "intake-section");
  section.append(el("h3", title), el("p", description, "field-help"));
  const grid = el("div", undefined, "intake-fields");
  for (const key of keys) {
    const cell = el(
      "div",
      undefined,
      intakeNumeric.has(key) ? "intake-field" : "intake-field intake-field-wide",
    );
    const input = field(
      cell,
      intakeLabels[key],
      "intake-" + key,
      "",
      intakeNumeric.has(key) ? "number" : "textarea",
      false,
    );
    if (intakeNumeric.has(key)) {
      input.min = 0;
      input.max = key === "available_hours" ? 100000 : 1000000;
      input.step = "any";
    } else {
      input.rows = 2;
      input.maxLength = key === "data" ? 2000 : key === "skills" ? 1500 : 1000;
    }
    intakeControls[key] = input;
    grid.append(cell);
  }
  section.append(grid);
  intakeSections.push(section);
  intakeBox.append(section);
}
const accessLabel = el("label", "数据访问状态"),
  accessSelect = el("select");
accessSelect.name = "intake-data-access";
for (const [value, label] of [
  ["unknown", "尚未核对"],
  ["available", "成员声明可使用"],
  ["permission_needed", "仍需许可或申请"],
]) {
  const option = el("option", label);
  option.value = value;
  accessSelect.append(option);
}
accessLabel.append(accessSelect);
intakeSections[0].append(accessLabel);
document.querySelector('[data-wizard-panel="2"] .brief-scope-section').before(intakeBox);
const replyInput = el("input");
replyInput.type = "hidden";
replyInput.name = "scope-reply";
$("#research-form").append(replyInput);
const confirmBox = el("section", undefined, "intake-confirm");
const intakePreview = el("div");
confirmBox.append(intakePreview);
const confirmedInput = check(
  confirmBox,
  "我已核对本轮问题、边界和研究条件；空白项仍为未知",
  "intake-confirmed",
  false,
);
confirmedInput.required = true;
$("#fill-example").addEventListener("click", () => {
  confirmedInput.checked = false;
  replyInput.value = "";
});
document.querySelector('[data-wizard-panel="3"] .wizard-footer').before(confirmBox);
function readIntake() {
  return {
    ...Object.fromEntries(
      Object.entries(intakeControls).map(([k, n]) => [
        k,
        intakeNumeric.has(k) ? (n.value === "" ? null : Number(n.value)) : n.value.trim(),
      ]),
    ),
    data_access: accessSelect.value,
    confirmed: confirmedInput.checked,
  };
}
function fillIntake(brief) {
  for (const [key, input] of Object.entries(intakeControls)) input.value = brief.conditions?.[key] ?? "";
  accessSelect.value = brief.conditions?.data_access || "unknown";
  confirmedInput.checked = false;
  replyInput.value = "";
  renderIntakePreview();
}
// Suggestions are never values until the member accepts them.
const suggestionHelp = el(
  "p",
  "浅色文字是按题目整理的填写建议。按 Tab 采纳，Esc 忽略；也可直接输入。",
  "intake-suggestion-help",
);
suggestionHelp.id = "intake-suggestion-help";
intakeBox.querySelector("legend").after(suggestionHelp);
const suggestionGhosts = new Map();
const suggestionRefreshers = [];
function refreshIntakeSuggestions() {
  suggestionRefreshers.forEach((refresh) => refresh());
}
let dismissedSuggestions = new Map();
for (const [key, input] of Object.entries(intakeControls)) {
  const wrap = el("div", undefined, "suggestion-field");
  input.before(wrap);
  wrap.append(input);
  const ghost = el("div", undefined, "suggestion-ghost");
  ghost.setAttribute("aria-hidden", "true");
  if (!intakeNumeric.has(key)) wrap.append(ghost);
  suggestionGhosts.set(key, ghost);
  input.setAttribute("aria-describedby", "intake-suggestion-help");
  const refreshSuggestion = () => {
    const question = $("#research-question").value;
    const suggestion =
      dismissedSuggestions.get(key) === question ? "" : IntakeSuggestions.propose(question)[key] || "";
    const suffix = IntakeSuggestions.remaining(input.value, suggestion);
    input.dataset.suggestion = suffix ? suggestion : "";
    const styles = getComputedStyle(input);
    for (const key of [
      "font",
      "lineHeight",
      "letterSpacing",
      "paddingTop",
      "paddingRight",
      "paddingBottom",
      "paddingLeft",
      "borderTopWidth",
      "borderRightWidth",
      "borderBottomWidth",
      "borderLeftWidth",
      "boxSizing",
    ])
      ghost.style[key] = styles[key];
    input.placeholder = intakeNumeric.has(key) ? (suffix && !input.value ? suggestion : "") : "";
    ghost.replaceChildren(el("span", input.value, "suggestion-prefix"), el("span", suffix));
    ghost.hidden = !suffix;
    ghost.scrollTop = input.scrollTop;
    input.setAttribute("aria-description", suffix ? "有填写建议，按 Tab 采纳，Esc 忽略。" : "");
  };
  input.addEventListener("focus", refreshSuggestion);
  suggestionRefreshers.push(refreshSuggestion);
  input.addEventListener("input", refreshSuggestion);
  input.addEventListener("scroll", () => {
    ghost.scrollTop = input.scrollTop;
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && input.dataset.suggestion) {
      dismissedSuggestions.set(key, $("#research-question").value);
      refreshSuggestion();
    } else if (IntakeSuggestions.accepts(event, input, input.dataset.suggestion)) {
      event.preventDefault();
      input.value = input.dataset.suggestion;
      if (input.setSelectionRange && !intakeNumeric.has(key))
        input.setSelectionRange(input.value.length, input.value.length);
      confirmedInput.checked = false;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  $("#research-question").addEventListener("input", refreshSuggestion);
}
$("#logout").addEventListener("click", () => {
  dismissedSuggestions = new Map();
});
function renderIntakePreview() {
  const expanded = intakePreview.querySelector("details")?.open || false;
  const values = readIntake(),
    mode = $("#research-mode").value;
  intakePreview.replaceChildren(el("h3", "本轮提交内容"));
  intakePreview.append(el("p", "请核对研究问题、检索范围与可用条件后提交。", "field-help"));
  const question = el("p", $("#research-question").value.trim() || "尚未填写研究问题", "brief-question");
  question.tabIndex = 0;
  question.setAttribute("aria-label", "本轮研究问题全文");
  intakePreview.append(question);
  const summary = el("dl", undefined, "brief-summary");
  const row = (label, value) => {
    const box = el("div");
    box.append(el("dt", label), el("dd", value));
    summary.append(box);
  };
  const keywords = $("#research-keywords")
    .value.split("\n")
    .map((v) => v.trim())
    .filter(Boolean);
  row(
    "检索词",
    keywords.length
      ? keywords.join("；")
      : mode === "collect"
        ? "未单独填写：按研究问题原文检索，不自动翻译。"
        : "未单独填写：模型将尝试规划检索词，实际执行式见运行记录。",
  );
  row(
    "重点调研时间",
    ($("#research-from").value || "未填写") + " — " + ($("#research-to").value || "未填写"),
  );
  row(
    "已有工作反证",
    mode === "collect"
      ? "本轮为文献收集，不执行候选反证。"
      : ($("#research-counter-from").value || "1970-01-01") + " — " + ($("#research-to").value || "未填写"),
  );
  row("研究边界说明", $("#research-scope").value.trim() || "未填写；纳入 / 排除规则待成员确认。");
  const sourceNames = {
    local: "课题文献库",
    openalex: "OpenAlex",
    arxiv: "arXiv",
    semantic_scholar: "Semantic Scholar",
    github: "GitHub",
    github_issues: "GitHub Issues",
    web: "网页搜索",
  };
  const sources = selectedResearchSources();
  row(
    "检索来源",
    sources.length ? sources.map((k) => sourceNames[k] || k).join(" · ") : "尚未选择来源，请至少选一项。",
  );
  row(
    "资料发送范围",
    (sources.some((k) => k !== "local")
      ? "检索词发送给已选择的外部服务；"
      : "仅在课题文献库检索，不发外部检索请求；") +
      (localFullTextRequested() ? "按材料中已有链接联网补取公开全文；" : "") +
      (mode === "collect"
        ? "本轮不调用模型。"
        : $("#research-comparison-reading").value === "segmented"
          ? "研究问题、条件及选中材料的保存文本按段发送给课题模型。"
          : "研究问题、条件和保存的材料片段发送给课题模型。"),
  );
  if (mode === "discover")
    row(
      "比较阅读方式",
      ($("#research-comparison-reading").value === "segmented" ? "逐段核对全部保存文本" : "重点片段比较") +
        `；共用${$("#research-model-calls").value}次模型调用上限`,
    );
  for (const [selector, label] of [
    ["#research-require-terms", "重点材料须包含"],
    ["#research-exclude-terms", "重点材料排除"],
  ]) {
    const terms = $(selector)
      .value.split("\n")
      .map((v) => v.trim())
      .filter(Boolean);
    if (terms.length) row(label, terms.join("；") + "（逐字匹配，不限制候选反证）");
  }
  if ($("#research-focus-fulltext").checked)
    row(
      "重点候选材料",
      mode === "collect"
        ? "全文筛选已设置；本轮不分析候选。"
        : "只采用已获得全文的论文；未获得全文保留为缺口。",
    );
  row("补充条件与周期", $("#research-resources").value.trim() || "尚未明确；可行性保持未知");
  row("期望成果（成员填写）", $("#research-output").value || "研究方向与最小实验");
  intakePreview.append(summary);
  const conditions = el("details", undefined, "intake-confirm-details");
  conditions.open = expanded;
  conditions.append(el("summary", "展开核对数据、设备、能力与投入（8 项条件）"));
  const list = el("dl", undefined, "brief-summary");
  for (const [key, label] of Object.entries(intakeLabels)) {
    const box = el("div");
    box.append(
      el("dt", label),
      el("dd", values[key] === null || values[key] === "" ? "未知" : String(values[key])),
    );
    list.append(box);
  }
  const access = el("div");
  access.append(el("dt", "数据访问状态"), el("dd", intakeAccessLabels[values.data_access]));
  list.append(access);
  conditions.append(
    list,
    el("p", "以上均为成员声明，尚未独立核对数据许可、资源可用性或实验可行性。", "field-help"),
  );
  intakePreview.append(conditions);
  const edits = el("div", undefined, "brief-edit-actions");
  for (const [label, step, selector] of [
    ["修改研究问题", 1, "#research-question"],
    ["修改条件与范围", 2, "#research-scope"],
  ]) {
    edits.append(
      action(label, () => {
        showWizard(step, true);
        $(selector).focus();
      }),
    );
  }
  intakePreview.append(edits);
  if (replyInput.value) {
    intakePreview.append(el("p", "已附上一轮范围回复。提交只创建下一轮，不更改上一轮记录。", "field-help"));
    intakePreview.append(
      action("移除范围回复", () => {
        replyInput.value = "";
        confirmedInput.checked = false;
        markResearchDraftEdited();
        renderIntakePreview();
      }),
    );
  }
}
function invalidateIntake(event) {
  if (event.target === confirmedInput) return;
  confirmedInput.checked = false;
  renderIntakePreview();
}
$("#research-form").addEventListener("input", invalidateIntake, true);
$("#research-form").addEventListener("change", invalidateIntake, true);
$("#research-form").addEventListener(
  "click",
  (event) => {
    if (event.target.closest("[data-mode]")) confirmedInput.checked = false;
  },
  true,
);
Object.assign(errors, {
  research_conditions_unconfirmed: "请在确认产出步骤核对本轮条件并勾选确认。",
  scope_source_not_found: "范围回复不属于当前课题，请重新选择上一轮调研。",
  scope_source_changed: "上一轮范围记录已变化，请重新打开范围回复。",
  scope_source_still_running: "上一轮仍在运行，请结束后再回复范围问题。",
  scope_reply_invalid_selection: "范围分支或问题编号已失效，请重新打开范围回复。",
});
function scopeReplyForm(job) {
  const scope = job.result.scope,
    project = state.project,
    epoch = workspaceEpoch;
  if (!scope || !job.scope_fingerprint) return;
  modal("回应范围问题 · 准备下一轮", (body) => {
    const form = el("form");
    body.append(form);
    form.append(
      el("p", "选择接下来要研究的分支，逐项回应待澄清问题。留空仍为未知；上一轮假设不会自动获得确认。"),
    );
    if (state.hasResearchDraft)
      form.append(
        el("p", "当前已有草稿：保留现有问题与条件，只附加本次范围回复。请核对二者是否一致。", "banner"),
      );
    const branches = scope.branches.map((b, i) => {
      const input = check(form, b.question, "branch-" + i, false);
      form.append(
        el(
          "p",
          `纳入：${b.inclusion}；排除：${b.exclusion}。这是研究重点，反证仍会查找相邻和更早的工作。`,
          "muted",
        ),
      );
      return input;
    });
    const answers = (scope.unresolved_questions || []).map((q, i) =>
      field(form, q + "（可留空）", "scope-answer-" + i, "", "textarea", false),
    );
    answers.forEach((n) => (n.maxLength = 1500));
    submit(form, "加入下一轮草稿，继续核对", async () => {
      if (state.project !== project || workspaceEpoch !== epoch)
        throw new Error("课题已切换，请重新打开范围回复。");
      const selected = branches.flatMap((b, i) => (b.checked ? [i] : []));
      if (!selected.length) throw new Error("请至少选择一个研究分支。");
      if (!state.hasResearchDraft) fillBrief(job.request);
      replyInput.value = JSON.stringify({
        source_job_id: job.id,
        scope_fingerprint: job.scope_fingerprint,
        selected_branches: selected,
        answers: answers.map((n, i) => ({ question_index: i, answer: n.value.trim() })),
      });
      confirmedInput.checked = false;
      changeView("overview");
      $("#investigation-builder").open = true;
      showWizard(2, true);
      markResearchDraftEdited();
      renderIntakePreview();
      showNotice("范围回复已加入草稿。请核对研究条件，再确认并提交下一轮；尚未执行检索。");
    });
  });
}
function renderRecordedIntake(job, node) {
  const snapshot = job.result.intake;
  if (!snapshot) return;
  const box = el("details");
  box.append(el("summary", "成员确认的研究条件与范围回复"));
  box.append(
    el(
      "p",
      snapshot.declaration_status === "member_confirmed"
        ? `确认人：${snapshot.actor_name}；记录时间：${snapshot.recorded_at}`
        : "历史输入未进行结构化确认，保持未核验。",
    ),
  );
  if (snapshot.conditions)
    for (const [key, label] of Object.entries(intakeLabels)) {
      const value = snapshot.conditions[key];
      box.append(el("p", `${label}：${value === null || value === "" ? "未知" : value}`));
    }
  if (snapshot.scope_reply) {
    box.append(el("p", "回复来源：上一轮 " + snapshot.scope_reply.source_job_id));
    box.append(
      el("p", "选定分支：" + snapshot.scope_reply.selected_branches.map((b) => b.question).join("；")),
    );
    snapshot.scope_reply.answers.forEach((a) =>
      box.append(el("p", `${a.question}：${a.answer || "仍未确定"}`)),
    );
  }
  if (snapshot.conditions)
    box.append(el("p", "数据访问状态：" + intakeAccessLabels[snapshot.conditions.data_access]));
  box.append(el("p", "资源实测、数据许可与规划假设分别记录。", "muted"));
  node.append(box);
}
