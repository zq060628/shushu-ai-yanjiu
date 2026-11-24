"use strict";
// User journeys and result explanations; no scientific conclusions are fabricated here.
function showWizard(step, focus = false) {
  state.wizardStep = step;
  document
    .querySelectorAll("[data-wizard-panel]")
    .forEach((n) => (n.hidden = Number(n.dataset.wizardPanel) !== step));
  document.querySelectorAll("[data-step]").forEach((n) => {
    n.classList.toggle("active", Number(n.dataset.step) === step);
    n.setAttribute("aria-current", Number(n.dataset.step) === step ? "step" : "false");
  });
  $("#wizard-error").hidden = true;
  $("#wizard-status").textContent = `第 ${step} / 3 步 · ${["研究问题", "条件与范围", "确认产出"][step - 1]}`;
  if (step === 2 && typeof refreshIntakeSuggestions === "function") refreshIntakeSuggestions();
  renderRunPreview();
  if (typeof updateShushuAssistant === "function") updateShushuAssistant();
  if (focus) {
    positionInvestigationBuilder();
    resetWorkspacePosition();
    const heading = document.querySelector(`[data-wizard-panel="${step}"] h2`);
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }
}
function validateResearch(until) {
  let message = "",
    field = null,
    step = 1;
  const q = $("#research-question");
  if (q.value.trim().length < 5) {
    message = "请先写下至少 5 个字的研究问题，例如“低算力下如何降低 RAG 延迟”。";
    field = q;
  } else if (q.value.length > 3000) {
    message = "研究问题请控制在 3,000 字以内。";
    field = q;
  } else if (until >= 2) {
    step = 2;
    const queries = $("#research-keywords")
      .value.split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (queries.length > 3 || queries.some((s) => s.length > 500)) {
      message = "英文检索词最多三行，每行不超过 500 个字符。";
      field = $("#research-keywords");
    } else if (
      !$("#research-from").value ||
      !$("#research-to").value ||
      $("#research-from").value > $("#research-to").value
    ) {
      message = "请填写有效日期，起始日期不能晚于截止日期。";
      field = $("#research-from");
    } else if (!$("#research-from").checkValidity() || !$("#research-to").checkValidity()) {
      message = "请填写有效的调研日期。";
      field = $("#research-from");
    } else if ($("#research-scope").value.length > 3000) {
      message = "研究边界说明请控制在 3,000 字以内。";
      field = $("#research-scope");
    } else if ($("#research-resources").value.length > 2000) {
      message = "资源条件请控制在 2,000 字以内。";
      field = $("#research-resources");
    }
  }
  if (!message && until >= 2) {
    for (const input of Object.values(intakeControls)) {
      if (!input.checkValidity()) {
        message = "请检查研究条件：数值不能为负或超出上限。";
        field = input;
        step = 2;
        break;
      }
    }
    if (!message && accessSelect.value !== "unknown" && !intakeControls.data.value.trim()) {
      message = "请先说明对应的数据，再声明访问状态。";
      field = intakeControls.data;
      step = 2;
    }
  }
  if (!message && until >= 3) {
    for (const [selector] of retrievalFields) {
      const input = $(selector);
      if (!input.value.trim() || !input.checkValidity()) {
        message = "请填写有效的检索深度与数量上限；数值须在标明范围内。";
        field = input;
        step = 3;
        break;
      }
    }
    if (!message && $("#research-output").value.length > 1000) {
      message = "期望成果请控制在 1,000 字以内。";
      field = $("#research-output");
      step = 3;
    }
  }
  if (!message && until >= 3 && localFullTextRequested() && Number($("#research-texts").value) < 1) {
    message = "补取公开全文时，正文数量上限至少填写 1。";
    field = $("#research-texts");
    step = 3;
  }
  if (!message && until >= 3 && !confirmedInput.checked) {
    message = "请核对本轮问题、边界和研究条件后勾选确认；未知项可以留空。";
    field = confirmedInput;
    step = 3;
  }
  if (!message && until >= 2) {
    for (const selector of ["#research-require-terms", "#research-exclude-terms"]) {
      const input = $(selector),
        terms = input.value
          .split("\n")
          .map((v) => v.trim())
          .filter(Boolean);
      if (terms.length > 8 || terms.some((v) => v.length < 2 || v.length > 120)) {
        message = "范围筛选每组最多 8 项，每项 2–120 个字符。";
        field = input;
        step = 2;
        break;
      }
    }
    if (!message && $("#research-counter-from").value > $("#research-to").value) {
      message = "反证起始日期不能晚于本轮截止日期。";
      field = $("#research-counter-from");
      step = 2;
    }
  }
  if (
    !message &&
    until >= 3 &&
    $("#research-mode").value === "discover" &&
    (!$("#research-model-calls").checkValidity() ||
      !Number.isInteger(Number($("#research-model-calls").value)) ||
      Number($("#research-model-calls").value) < 1 ||
      Number($("#research-model-calls").value) > 16)
  ) {
    message = "模型调用上限请填写1到16之间的整数。";
    field = $("#research-model-calls");
    step = 3;
  }
  if (!message && until >= 3 && $("#research-mode").value === "discover") {
    const value = Number($("#research-budget").value);
    if (!Number.isFinite(value) || value <= 0 || value > 20) {
      message = "请填写大于 0、且不超过 20 美元的本轮模型费用上限。";
      field = $("#research-budget");
      step = 3;
    }
  }
  if (!message && until >= 3 && !selectedResearchSources().length) {
    message = "请至少选择一个检索来源。";
    field = document.querySelector('[name="research-source"]');
    step = 3;
  }
  if (message) {
    showWizard(step);
    $("#investigation-builder").open = true;
    const details = field.closest("details.search-options");
    if (details) details.open = true;
    $("#wizard-error").textContent = message;
    $("#wizard-error").hidden = false;
    field.focus();
    field.setAttribute("aria-invalid", "true");
    field.setAttribute("aria-errormessage", "wizard-error");
    return false;
  }
  document.querySelectorAll("#research-form [aria-invalid]").forEach((n) => {
    n.removeAttribute("aria-invalid");
    n.removeAttribute("aria-errormessage");
  });
  return true;
}
function startNewInvestigation() {
  if (!requireProjectWrite()) return;
  changeView("overview");
  $("#investigation-builder").open = true;
  showWizard(1, true);
  $("#research-question").focus({ preventScroll: true });
}
function viewCurrentPapers() {
  $("#library-scope").value = state.job ? "current" : "all";
  $("#paper-filter").value = "";
  $("#source-filter").value = "paper";
  changeView("literature");
}
function renderNextAction() {
  const node = $("#next-action");
  if (!node) return;
  node.replaceChildren();
  const job = state.job,
    s = ResearchUX.summarize(job, state.documents);
  const text = el("div", undefined, "next-action-text"),
    actions = el("div", undefined, "next-action-buttons");
  const readOnly = isProjectReadOnly();
  $("#investigation-builder").hidden = readOnly;
  for (const id of ["#new-investigation", "#new-candidate", "#import-paper"]) {
    $(id).disabled = readOnly;
    $(id).title = readOnly ? "当前为只读权限，可阅读与导出；写入操作由其他课题成员完成。" : "";
  }
  if (readOnly) {
    text.append(
      el("h2", "以只读身份核对研究材料"),
      el("p", "你可以阅读论文、查看候选证据、运行记录并导出。调研、修改与正式复核由有权限的成员完成。"),
    );
    actions.append(
      action("阅读论文与证据", viewCurrentPapers, false),
      action("查看运行记录", () => changeView("audit")),
    );
  } else if (!state.project) {
    text.append(el("h2", "先建立一个课题，保存研究过程"), el("p", "给课题起个名字，再输入你想研究的问题。"));
    actions.append(action("创建第一个课题", projectForm, false));
  } else if (job && ["queued", "running"].includes(job.status)) {
    text.append(
      el(
        "h2",
        job.status === "queued"
          ? "调研已入队，等待开始"
          : job.request.mode === "collect"
            ? "正在收集论文"
            : "正在围绕证据分析研究问题",
      ),
      el(
        "p",
        job.status === "queued"
          ? "任务已保存，等待后台开始执行。可先阅读课题中的已有材料；长时间停留在排队中时，请检查后台任务服务。"
          : "下方显示实际阶段。你可以先阅读已返回的论文，或停止后续步骤。",
      ),
    );
    actions.append(
      action("查看本轮进度", () => $("#job-overview").scrollIntoView({ block: "start" }), false),
    );
  } else if (job && s.completed && s.collectOnly) {
    text.append(
      el("h2", s.papers.length ? "文献已收集，先确认哪些值得读" : "这一轮没有收集到论文文本"),
      el(
        "p",
        s.papers.length
          ? "本轮有 " +
              s.papers.length +
              " 个论文/报告版本。尚未生成研究候选；下一步可以核对已有工作，或连接模型继续分析。"
          : (job.attempts || []).some((a) => a.status !== "succeeded")
            ? "部分数据源请求失败，请在运行记录中检查连接、限流或预算。"
            : "本轮暂无命中。可调整检索词、时间范围，或导入已有论文。",
      ),
    );
    actions.append(
      action(
        s.papers.length ? "阅读本轮论文" : "调整检索问题",
        s.papers.length
          ? viewCurrentPapers
          : () => {
              fillBrief(job.request);
              startNewInvestigation();
            },
        false,
      ),
      action(state.model?.configured ? "继续候选发现" : "如何发现研究候选", () => {
        if (state.model?.configured) {
          fillBrief(job.request);
          $("#research-mode").value = "discover";
          changeView("overview");
          showWizard(3, true);
        } else discoveryHelp();
      }),
    );
  } else if (job?.status === "needs_attention" || job?.status === "cancelled") {
    text.append(
      el("h2", "这轮调研尚未完成"),
      el("p", errors[job.error] || "已保留完成的材料。查看未完成原因，再决定是否开始下一轮。"),
    );
    actions.append(
      action("查看原因与已完成步骤", () => changeView("audit"), false),
      action("调整预算并继续", () => resumeInvestigationForm(job)),
      action(job.request.recheck_candidate_id ? "读取候选，重新安排补证" : "调整后重新调研", () =>
        continueInvestigation(job),
      ),
    );
    if (job.error?.startsWith("project_") && job.error.endsWith("budget_exhausted"))
      actions.prepend(action("查看课题预算", projectBudgetForm));
    else if (["model_not_configured", "model_egress_disabled_for_project"].includes(job.error))
      actions.prepend(action("检查模型与权限", modelSettingsForm));
    else if (["execution_contract_changed", "execution_configuration_unavailable"].includes(job.error)) {
      const changes = job.result?.execution_contract_check?.changed || [];
      if (changes.includes("source_policy_version"))
        actions.prepend(action("检查检索接入", sourceSettingsForm));
      else actions.prepend(action("检查执行配置", modelSettingsForm));
    } else if (job.error === "external_queries_disabled_for_project")
      actions.prepend(action("设置检索权限", permissionsForm));
  } else if (s.analysisAvailable) {
    if (
      job?.status === "awaiting_review" &&
      job.result?.opportunities?.some(
        (item) => item.counter_stop_reason === "insufficient_calls_for_followup",
      )
    )
      actions.append(action("调整预算并继续", () => resumeInvestigationForm(job)));
    text.append(
      el("h2", s.candidateCount ? "先核对候选与已有工作的差异" : "本轮没有提出可入账候选"),
      el(
        "p",
        s.candidateCount
          ? "先核对已有工作与证据，再查看最小实验方案。"
          : "本轮暂无候选。可先阅读材料，再收窄问题或补充检索。",
      ),
    );
    actions.append(
      action(
        s.candidateCount ? "检查本轮候选" : "阅读本轮材料",
        () => (s.candidateCount ? openCurrentCandidates("evidence") : viewCurrentPapers()),
        false,
      ),
    );
  } else if (job) {
    text.append(
      el("h2", "继续核对本轮材料与记录"),
      el("p", "这轮调研尚未保存可确认的分析结果。已有材料与关联候选仍可阅读，请先查看原文和运行记录。"),
    );
    actions.append(
      action(
        s.papers.length ? "阅读本轮材料" : "查看运行记录",
        s.papers.length ? viewCurrentPapers : () => changeView("audit"),
        false,
      ),
    );
    if (s.papers.length) actions.append(action("查看运行记录", () => changeView("audit")));
  } else {
    text.append(
      el("h2", "填写研究问题"),
      el("p", "用三步说明问题、资源和期望产出。没有模型也可以先收集论文。"),
    );
    actions.append(
      action("开始填写研究问题", startNewInvestigation, false),
      action("看看操作示例", helpGuide),
    );
  }
  node.append(text, actions);
  if (state.builderProject !== state.project) {
    state.builderProject = state.project;
    $("#investigation-builder").open = !job || !!state.hasResearchDraft;
  }
  if (typeof positionInvestigationBuilder === "function") positionInvestigationBuilder();
}
function renderRunPreview() {
  renderIntakePreview();
  const node = $("#run-preview");
  if (!node) return;
  const mode = $("#research-mode").value;
  $("#research-comparison-reading").disabled = mode !== "discover";
  $("#research-model-calls").disabled = mode !== "discover";
  const project = state.projects.find((p) => p.id === state.project);
  const sources = selectedResearchSources();
  const localOnly = sources.length === 1 && sources[0] === "local";
  $("#local-fulltext-option").hidden = !localOnly;
  $("#research-local-fulltext").disabled = !localOnly || !$("#research-fulltext").checked;
  $("#research-repos").disabled = localOnly;
  $("#research-hops").disabled = localOnly;
  const localFetch = localFullTextRequested();
  const gate = sources.length
    ? ResearchUX.readiness(project, state.model, mode, sources, { fetchLocalFullText: localFetch })
    : {
        ok: false,
        action: "read",
        title: "先选择检索来源",
        reason: "至少选择一个来源。只选课题文献库时不发出外部检索请求。",
      };
  document.querySelectorAll("[data-mode]").forEach((n) => {
    const yes = n.dataset.mode === mode;
    n.classList.toggle("active", yes);
    n.setAttribute("aria-pressed", String(yes));
  });
  $("#discover-mode-caption").textContent = state.model?.configured
    ? "模型已配置 · 费用受本轮上限约束"
    : "尚未连接模型 · 点选后查看接入方法";
  node.replaceChildren(
    el("b", mode === "collect" ? "这轮会交付：可阅读的文献清单" : "这轮会尝试交付：可验证的候选方向"),
  );
  const list = el("ul");
  (mode === "collect"
    ? [
        "相关论文与开源实现线索，并保留来源链接",
        "每条查询的范围、失败或截断记录",
        "不会生成研究空白、主题结论或实验建议",
      ]
    : [
        "带原文依据的主题与方法/限制整理",
        "最多三个候选及针对每个候选的已有工作检查",
        "假设、最小实验、可能推翻候选的证据；不足时可返回零候选",
      ]
  ).forEach((t) => list.append(el("li", t)));
  node.append(list);
  node.append(
    el(
      "p",
      mode === "collect"
        ? `重点调研：${$("#research-from").value} — ${$("#research-to").value}。本轮只收集文献，不执行候选反证。`
        : `重点调研：${$("#research-from").value} — ${$("#research-to").value}。已有工作反证：${$("#research-counter-from").value || "1970-01-01"} — ${$("#research-to").value}；重点词面筛选不会过滤反证材料。`,
      "field-help",
    ),
  );
  node.append(
    el(
      "p",
      !sources.length
        ? "尚未选择来源。"
        : sources.every((s) => s === "local")
          ? localFetch
            ? `仅检索课题文献库；按已有链接联网补取最多 ${$("#research-texts").value} 份公开正文，共用 ${$("#research-requests").value} 次外部请求上限。`
            : "仅在课题文献库检索，不访问外部正文、仓库或引用服务。"
          : `本轮选择 ${sources.length} 个来源，所有阶段共享 ${$("#research-requests").value} 次外部请求；最多尝试读取 ${$("#research-fulltext").checked ? $("#research-texts").value : 0} 份正文。`,
      "field-help",
    ),
  );
  node.append(
    el(
      "p",
      mode === "collect"
        ? "模型费用：本轮不调用模型。"
        : `模型费用：本轮估算上限 ${$("#research-budget").value || "未填写"} USD；同时计入课题共用额度，实际支出以服务商账单为准。`,
      "field-help",
    ),
  );
  if (mode === "discover" && $("#research-comparison-reading").value === "segmented")
    node.append(
      el(
        "p",
        `逐段核对保存文本；每段和最终比较分别计次，共用 ${$("#research-model-calls").value} 次调用上限。`,
        "field-help",
      ),
    );
  if (sources.includes("web"))
    node.append(el("p", "网页搜索需先配置 Brave API；未配置时会记录为未接入，不算检索成功。", "field-help"));
  if (!gate.ok) {
    const blocked = el("div", undefined, "run-blocker");
    blocked.append(el("b", gate.title), el("p", gate.reason));
    const fn =
      gate.action === "project"
        ? projectForm
        : gate.action === "permissions"
          ? permissionsForm
          : modelSettingsForm;
    if (gate.action !== "read")
      blocked.append(
        action(
          gate.action === "project"
            ? "创建课题"
            : gate.action === "permissions"
              ? "设置课题权限"
              : "连接模型",
          fn,
        ),
      );
    if (mode === "discover" && gate.action !== "read")
      blocked.append(
        action("暂时先收集文献", () => {
          $("#research-mode").value = "collect";
          confirmedInput.checked = false;
          markResearchDraftEdited();
          renderRunPreview();
        }),
      );
    node.append(blocked);
  }
  const start = $("#start-research");
  const submitting = isResearchSubmitting();
  start.disabled = !gate.ok || submitting;
  start.textContent = submitting
    ? "正在提交，请稍候…"
    : mode === "collect"
      ? "开始收集文献 →"
      : "开始候选发现与反证 →";
  $("#launch-hint").textContent =
    mode === "collect"
      ? "本轮不调用模型。论文只是检索命中，仍需确认是否与你的问题相关。"
      : "启动后会向已配置模型发送课题问题与论文片段，并按填写的单价记录费用。";
}
function renderJob() {
  const node = $("#job-overview"),
    j = state.job;
  node.replaceChildren();
  renderNextAction();
  if (!j) {
    node.append(
      emptyState(
        "第一轮结果会出现在这里",
        isProjectReadOnly()
          ? "课题尚无调研记录。你可以先阅读已收录的材料，等待有权限的成员发起调研。"
          : "开始前，你可以先选用表单示例，或查看“使用指南”。",
      ),
    );
    return;
  }
  const s = ResearchUX.summarize(j, state.documents);
  const status = s.completed
    ? s.collectOnly
      ? s.papers.length
        ? "文献收集完成 · 尚未分析候选"
        : "检索已结束 · 未取得论文文本"
      : "分析完成 · 结果待复核"
    : labels[j.status] || j.status;
  node.append(
    tag(status, s.completed && s.papers.length ? "positive" : "warning"),
    el("h3", j.request.question, "job-name"),
    action("查看本轮质量与覆盖报告", () => showQualityReport(j)),
  );
  node.append(renderWorkflow(j));
  const outputs = el("div", undefined, "output-cards");
  [
    [String(s.papers.length), "论文 / 报告版本", "点击阅读本轮材料", viewCurrentPapers],
    [
      s.analysisAvailable ? String(s.candidateCount) : "未分析",
      "候选研究问题",
      s.analysisAvailable ? "查看提出了哪些问题" : "需要模型分析后才会出现",
      () => (s.analysisAvailable ? openCurrentCandidates() : discoveryHelp()),
    ],
    [
      s.comparisonCount ? String(s.comparisonCount) : "未比较",
      j.request.analysis_strategy === "selected_materials"
        ? "所选材料比较"
        : j.request.analysis_strategy === "single_pass_baseline"
          ? "单轮材料比较"
          : "已有工作反证",
      s.comparisonCount ? "查看原文与覆盖条件" : "查看已有工作比较进度",
      () => (s.comparisonCount ? openCurrentCandidates("evidence") : discoveryHelp()),
    ],
  ].forEach(([value, title, caption, fn]) => {
    const b = action("", fn);
    b.className = "output-card";
    b.append(el("span", title), el("strong", value), el("small", caption + " →"));
    outputs.append(b);
  });
  node.append(outputs);
  if (j.result.analysis_material_selection) renderAnalysisMaterials(node, j);
  renderRecordedIntake(j, node);
  if (j.result.scope && !["queued", "running"].includes(j.status)) {
    node.append(action("回应范围问题，准备下一轮", () => scopeReplyForm(j)));
    node.append(
      el("p", "选择模型提出的研究分支并回应未决问题。模型假设保持待核对，不会改写上一轮。", "muted"),
    );
  }
  if (j.error) node.append(el("p", errors[j.error] || j.error, "banner"));
  if (s.analysisAvailable && j.result.summary) {
    const analysis = el("details", undefined, "analysis-summary");
    analysis.append(
      el("summary", "本轮分析记录"),
      el(
        "p",
        j.request.analysis_strategy === "selected_materials"
          ? "本轮只核对已选保存版本；来源任务的检索与覆盖记录保留。"
          : j.request.analysis_strategy === "single_pass_baseline"
            ? "固定查询单轮基线：比较初次命中材料，专门反证检索尚未执行。"
            : s.completed && j.request.recheck_candidate_id
              ? "已完成既有候选的本轮重评。请查看逐篇比较与更新建议；正式状态仍需独立复核。"
              : j.result.summary,
        "claim",
      ),
    );
    node.append(analysis);
  }
  const coverage = j.result.coverage;
  if (coverage && j.request.analysis_strategy === "selected_materials") {
    node.append(
      el("p", `本轮使用 ${j.result.paper_ids?.length || 0} 份选中的保存材料，未新增文献检索。`, "field-help"),
    );
  } else if (coverage) {
    const note = el("div", undefined, "coverage-note");
    note.append(
      el("b", coverage.with_gaps ? "部分检索记录待补充" : "本轮请求已完成"),
      el(
        "p",
        coverage.successful +
          "/" +
          coverage.attempts +
          " 条查询成功，" +
          coverage.with_gaps +
          " 条有截断、缺文或失败。可在检索记录中查看详情。",
      ),
    );
    node.append(note);
  }
  if (j.request.analysis_strategy === "selected_materials")
    node.append(action("返回来源任务的待比较清单", () => openComparisonSource(j)));
  const shortlist = ResearchUX.shortlist(j, state.documents);
  const hasScope = Object.values(j.result?.scope_screening || {}).some((s) => s.records?.length);
  if (shortlist.length) {
    const head = el("div", undefined, "section-head reading-head");
    head.append(el("div", "从这些命中文献开始核对"), el("small", "按检索命中次数与日期排列"));
    node.append(head);
    node.append(
      el(
        "p",
        hasScope
          ? "这里列出已纳入分析的材料；其余内容可在“全部材料”中查看。"
          : "本轮未保存范围筛选记录；请先核对这些材料是否符合你的研究边界。",
        "muted",
      ),
    );
    shortlist.forEach(({ doc, hits }, i) => {
      const row = el("div", undefined, "reading-row"),
        title = el("div");
      title.append(
        el("b", doc.content.title),
        el(
          "p",
          (doc.content.published_on || "日期未知") +
            " · 命中 " +
            hits +
            " 条检索式 · " +
            (scopeNames[doc.content.text_kind] || "材料"),
          "muted",
        ),
      );
      row.append(
        el("span", String(i + 1).padStart(2, "0"), "reading-index"),
        title,
        action(doc.content.text_kind === "full_text" ? "阅读全文" : "阅读来源文本", () =>
          openDocument(doc.id),
        ),
      );
      node.append(row);
    });
  } else if (hasScope) {
    node.append(
      el("p", "本轮暂无通过范围筛选的阅读推荐。可查看全部材料及筛选理由，再调整研究边界。", "muted"),
    );
  }
  const controls = el("div", undefined, "actions");
  controls.append(
    action("查看本轮全部材料", viewCurrentPapers),
    action("查看检索记录", () => changeView("audit")),
  );
  if (isProjectReadOnly()) {
    node.append(controls);
    return;
  }
  if (["queued", "running"].includes(j.status))
    controls.append(
      action("停止后续步骤", async () => {
        await api(root() + "/discoveries/" + j.id + "/cancel", { method: "POST" });
        await refresh();
        showNotice("已请求停止，当前外部调用返回后不再发起新调用。");
      }),
    );
  else
    controls.append(
      action(j.request.recheck_candidate_id ? "读取候选，重新安排补证" : "沿用问题，继续下一轮", () =>
        continueInvestigation(j),
      ),
    );
  node.append(controls);
}
function helpGuide() {
  modal("鼠鼠爱研究 · 使用指南", (body) => {
    body.append(
      el(
        "p",
        document.body.classList.contains("connected")
          ? "使用上方“本轮研究路径”依次阅读证据、核对候选和查看验证实验。轮次统一在“当前调研”切换；后台有新材料时，阅读页会提示载入，不会自动替换内容。"
          : "先使用管理员交付的个人凭据验证身份，再选择你参与的课题。进入工作台后，从问题、文献、候选和验证实验逐步推进；当前登录页面不会展示课题私有材料。",
      ),
    );
    body.append(el("p", "从具体问题出发，整理文献、核对已有工作，再形成实验方案。", "claim"));
    [
      [
        "随时问鼠鼠",
        "右下角打开“鼠鼠助手”，查看当前步骤，或用课题模型提问。来源按钮可打开保存的原文；问答按成员和课题隔离。未提交草稿不会自动发送，需要讨论的内容请写在问题中。未知响应先查询原请求，不重复发送。",
      ],
      ["1 · 描述问题", "点击“发起一轮新调研”，说明研究对象、想改善的指标，以及可用数据和设备。"],
      [
        "2 · 选择产出",
        "“收集文献”无需模型；“候选发现”需要先连接模型并允许资料外发。两种任务的产出会明确区分。",
      ],
      ["3 · 看懂结果", "“本轮进度与产出”只统计当前运行。先读命中文献；有候选后，再核对是否重复已有工作。"],
      [
        "快速定位候选",
        "进入“候选方向”，按关键词、当前轮次、活动 / 撤销 / 合并状态和空白类型组合筛选。刷新数据保留筛选；切换课题清除筛选。已打开的方向卡即使不在结果中仍可继续阅读，页面会明确提示。",
      ],
      [
        "阅读代表工作与演进",
        "进入“研究版图 → 工作演进”，按方法扩展、条件内改进、结论分歧或实现声明筛选。点“核对这条关系的原文”阅读两端材料及适用条件。图、文字列表与导出使用同一批校验记录，关联建议交由成员复核。",
      ],
      [
        "4 · 决定下一步",
        "在候选详情查看“已有工作与证据”和“验证实验”。未知条件需要补证据；由独立成员复核后才修改正式判断。",
      ],
      [
        "5 · 独立核对与交接",
        "“科研验收”由课题所有者选择已结束、含 1–24 项逐条件比较的运行，指定至少两名独立成员。成员先阅读冻结原文再标注六项条件，有分歧时由未参与标注的第三方裁决。标注不能覆盖；修改另建批次。它不会自动改变候选正式状态，也不替代实际实验。",
      ],
    ].forEach(([title, text]) => {
      const row = el("div", undefined, "guide-step");
      row.append(el("h3", title), el("p", text));
      body.append(row);
    });
    body.append(
      el(
        "p",
        "进入课题后，由课题所有者在“连接模型”中管理接入。没有 API 密钥也可以先收集和阅读论文。登录请使用管理员交付的个人 .token 文件或访问令牌；不要共用演示身份进行正式科研复核。",
        "field-help",
      ),
    );
    body.append(
      action(
        document.body.classList.contains("connected") ? "明白了，去填写研究问题" : "返回成员登录",
        () => {
          $("#modal").close();
          if (document.body.classList.contains("connected")) startNewInvestigation();
          else if (!$("#project-access-stage").hidden) $("#enter-workspace").focus();
          else $("#connect").focus();
        },
        false,
      ),
    );
  });
}
function discoveryHelp() {
  modal("怎样从论文走到研究候选？", (body) => {
    body.append(
      el("h3", "当前完成的是材料收集"),
      el(
        "p",
        "模型还需要逐篇整理方法和限制，结合你的资源条件提出候选，并检索能推翻候选的已有工作。历史示例不会计入本轮发现。",
        "claim",
      ),
    );
    const steps = el("ol");
    [
      "准备兼容 Chat Completions 的模型地址、模型名和 API 密钥。",
      "在“连接模型”填写单价与资料外发权限；保存不会触发调用。",
      "沿用当前研究问题，在第三步选择“发现值得验证的研究问题”并提交。",
    ].forEach((t) => steps.append(el("li", t)));
    body.append(steps);
    body.append(
      action(
        "打开模型设置",
        async () => {
          $("#modal").close();
          await modelSettingsForm();
        },
        false,
      ),
      action("先去阅读本轮论文", () => {
        $("#modal").close();
        viewCurrentPapers();
      }),
    );
  });
}
async function permissionsForm() {
  const p = state.projects.find((p) => p.id === state.project);
  if (!p) {
    projectForm();
    return;
  }
  modal("课题的检索与分析权限", (body) => {
    if (!state.model?.can_configure) {
      body.append(el("p", "这些设置需要由课题所有者修改。"));
      return;
    }
    const f = el("form");
    body.append(el("p", "可以只开启公开检索，暂不配置或调用模型。", "claim"));
    check(f, "允许将检索词发送到 OpenAlex 与 GitHub", "external", p.config.allow_external_queries);
    check(
      f,
      "允许将课题问题、研究条件及已保存的论文/项目材料片段发送给配置的模型",
      "model_egress",
      p.config.allow_model_egress,
    );
    submit(f, "保存课题权限", async (data) => {
      const updated = await api(root() + "/policy", {
        method: "PUT",
        body: JSON.stringify({
          name: p.name,
          description: p.config.description || "",
          allow_external_queries: data.has("external"),
          allow_model_egress: data.has("model_egress"),
        }),
      });
      state.projects = state.projects.map((x) => (x.id === updated.id ? updated : x));
      await refresh();
      showNotice("课题权限已保存。");
    });
    body.append(f);
  });
}
document.querySelectorAll("[data-next]").forEach((b) =>
  b.addEventListener("click", () => {
    const step = Number(b.dataset.next);
    if (validateResearch(step - 1)) showWizard(step, true);
  }),
);
document
  .querySelectorAll("[data-back]")
  .forEach((b) => b.addEventListener("click", () => showWizard(Number(b.dataset.back), true)));
document.querySelectorAll("[data-step]").forEach((b) =>
  b.addEventListener("click", () => {
    const step = Number(b.dataset.step);
    if (step <= state.wizardStep || validateResearch(step - 1)) showWizard(step, true);
  }),
);
document.querySelectorAll("[data-mode]").forEach((b) =>
  b.addEventListener("click", () => {
    $("#research-mode").value = b.dataset.mode;
    renderRunPreview();
  }),
);
$("#research-form").addEventListener("input", renderRunPreview);
$("#help-guide").addEventListener("click", helpGuide);
$("#library-scope").addEventListener("change", renderLiterature);
$("#fill-example").addEventListener("click", () => {
  $("#research-question").value = "低算力环境下，怎样在保持回答质量的同时降低 RAG 的内存占用和响应延迟？";
  $("#research-keywords").value =
    "resource efficient retrieval augmented generation\nretrieval augmented generation CPU memory latency";
  $("#research-resources").value = "公开问答数据集；单台 CPU、4GB 内存；4 周内完成最小验证实验。";
  $("#wizard-error").hidden = true;
  $("#research-question").removeAttribute("aria-invalid");
  showNotice("示例已填入，你可以自由修改。尚未提交任务或调用模型。");
});
$("#project").addEventListener("change", () => {
  state.builderProject = null;
  showWizard(state.wizardStep || 1);
});
