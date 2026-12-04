"use strict";
// API and review forms are shared with app.js. This file owns the research workspace.
Object.assign(state, {
  documents: [],
  directoryRevision: null,
  jobs: [],
  job: null,
  model: null,
  view: "overview",
  detailTab: "direction",
  wizardStep: 1,
});
let workspaceRequest = 0,
  workspaceEpoch = 0,
  workspaceLoading = true,
  pollTimer = null;
const researchSubmissions = LedgerSubmissionFlow.createSubmissionFlow();
const discoverySync = LedgerDiscoverySync.create();
const catalogSync = LedgerCatalogSync.create();
const catalogScope = () => `${sessionRevision}:${workspaceEpoch}:${state.project}`;
const submissionScope = () => `${workspaceEpoch}:${state.project}`;
const isResearchSubmitting = () => researchSubmissions.isPending(submissionScope());
Object.assign(labels, {
  awaiting_review: "分析完成 · 待复核",
  needs_attention: "需要处理",
  cancelled: "已停止",
});
Object.assign(errors, {
  candidate_changed_during_reassessment:
    "候选内容或活动状态已变化，本轮已暂停。请重新读取候选后再安排补证；已发生的调用与费用保留。",
  reassessment_snapshot_invalid:
    "本轮绑定的候选快照不完整或校验失败，已停止执行。请保留运行记录并核查，不要直接重发旧任务。",
  model_not_configured: "请先连接模型，或选择“先检索文献”。",
  execution_contract_changed:
    "本轮排队后执行条件发生变化，已在外发前暂停。请查看变化项目，核对配置后明确发起新一轮；原记录和费用保留。",
  execution_contract_invalid:
    "本轮执行条件记录不完整或校验失败，已停止执行。请保留运行记录并核查，不要直接重发旧任务。",
  execution_configuration_unavailable:
    "暂时无法读取或核对本轮执行配置。请检查本机模型与检索配置；本轮不会自动按其他配置执行。",
  model_key_required: "远程服务需要 API 密钥。",
  model_endpoint_not_allowed: "该模型地址未列入部署管理员的允许列表。",
  model_endpoint_unavailable: "无法连接到已批准的公开模型地址。请联系部署管理员。",
  model_endpoint_requires_direct_egress: "团队模型连接需要部署管理员配置受控直连。",
  model_cost_budget_exhausted: "达到费用上限，已保留完成结果。",
  model_call_budget_exhausted: "达到模型调用次数上限。",
  resume_task_not_paused: "任务已在排队、运行或完成，请读取当前进度，无需再次续跑。",
  resume_unsettled_calls:
    "原任务有结果未知或仍在预留中的调用。请先核查调用账本；直接续跑可能重复收费，已阻止提交。",
  resume_revision_changed: "任务记录已更新，可能已被其他页面续跑。请重新读取当前状态。",
  resume_request_id_conflict: "本次续跑标识与原提交不一致，请保留回执并重新核查任务。",
  resume_call_limit_insufficient: "追加后的调用总上限仍不高于已用次数，请增加调用额度。",
  resume_cost_limit_insufficient: "追加后的费用总上限仍不高于已用和预占费用，请增加费用额度。",
  resume_candidate_changed: "候选主张或版本已经变化，不能沿用原检查点。请读取候选后安排新的补证。",
  resume_source_changed: "保存原文版本已变化，不能沿用旧检查点，请核查原文。",
  resume_execution_conditions_changed:
    "代码、提示词、模型或检索条件已变化，当前检查点无法续跑。既有结果可以在运行记录中查看。",
  resume_contract_unavailable: "旧任务缺少完整的执行条件记录，无法证明检查点可安全续跑。",
  resume_requires_manual_review: "本轮存在费用超额或执行记录异常，请先核查调用账本。",
  resume_configuration_unavailable: "暂时无法核对续跑配置，请检查模型与检索配置后重新读取。",
  resume_checkpoint_unavailable:
    "该步骤已有成功调用，但缺少可复用的结果检查点。为避免重复收费，已停止；请核查原调用记录。",
  segmented_reading_call_budget_insufficient:
    "剩余调用不足以完成该篇的分段核对与综合比较。已保留进度；可点击“调整预算并继续”追加额度并接着处理。",
  comparison_source_not_found: "无法读取来源任务，请核对课题和任务记录。",
  comparison_source_still_running: "来源任务仍在运行，请等它结束后再选择待比较材料。",
  comparison_source_has_unsettled_calls: "来源任务有结果未确认的调用，请先核查该任务。",
  comparison_material_has_unsettled_call: "所选材料有结果未确认的比较调用，请先核查原任务。",
  comparison_source_scope_incomplete: "来源任务的材料清单未记录完整，请先查看原运行记录。",
  comparison_source_records_incomplete: "来源任务的比较记录不完整，请保留记录并核查。",
  comparison_source_candidate_mismatch: "来源任务没有记录当前候选，请重新选择。",
  comparison_source_candidate_changed: "候选研究条件已变化，请重新选择材料并核对当前版本。",
  comparison_material_not_pending: "所选材料已不在该任务的待比较清单，请重新读取清单。",
  comparison_selection_plan_changed: "材料版本或来源记录已更新，请重新读取比较计划。",
  comparison_selection_call_limit_insufficient: "调用上限低于所选材料的最低需求，请减少材料或调整上限。",
  comparison_selection_candidate_changed: "候选版本已变化，本次比较已暂停，原费用与结果保留。",
  comparison_selection_source_changed: "来源任务记录已变化，本次比较已暂停，请核查原记录。",
  comparison_selection_material_changed: "所选材料版本校验失败，本次比较已暂停，请核查原文。",
  comparison_selection_snapshot_invalid: "材料选择记录校验失败，本次比较已暂停，请保留运行记录。",
  comparison_material_not_found: "所选材料无法读取，请重新核对课题文献库。",
  comparison_material_not_scientific: "请选择有保存文字的论文或技术报告。",
  comparison_material_identity_conflict: "材料标识有冲突，请先核对版本关系。",
  comparison_material_hash_mismatch: "保存文本校验失败，请先核查原文版本。",
  project_total_budget_exhausted: "课题累计预算不足，已保留已有结果。请在“课题预算”查看占用与上限。",
  project_monthly_budget_exhausted: "课题本月预算不足，已保留已有结果。请在“课题预算”查看占用与上限。",
  budget_version_conflict: "预算已被其他页面修改。请关闭并重新打开“课题预算”，核对后再保存。",
  call_history_changed: "费用记录已更新，请重新读取账本。原占用保留。",
  call_history_incomplete: "费用变化记录缺失或不一致，请联系管理员核查。费用不会自动清零。",
  no_scientific_text_found: "未找到可分析的论文文本，请调整检索词或导入原文。",
  no_comparisons_available: "本轮没有形成已有工作比较。请检查来源连接、范围和预算，或补充论文后再核对。",
  no_scientific_text_within_scope:
    "已取得的论文均未通过本轮范围筛选。请查看筛选记录，补全文或调整明确规则；不能据此判断没有相关研究。",
  invalid_model_output:
    "模型格式或引文未通过校验，本轮已停止；已保存的材料与部分结果保留，已发生的调用仍计入费用。",
  external_call_failed: "外部服务调用失败，已完成记录保留。",
  worker_shutdown_requested:
    "后台服务停止时，本轮已在安全边界暂停，结果和费用保留。可点击“调整预算并继续”，核对检查点后续跑。",
  worker_interrupted:
    "后台进程曾中断，证据和费用预留已保留。可点击“调整预算并继续”；存在结果未知的调用时，会先要求核查。",
  candidate_not_active: "这张候选已撤销或合并，请查看历史记录。",
  invalid_merge_target: "请选择另一张活动候选作为合并目标。",
  merge_target_not_active: "目标候选已不再活动，请重新选择。",
  merge_target_version_conflict: "合并目标已更新。请刷新并检查目标最新内容后再提交。",
  unreviewed_new_documents_remain: "还有新增材料未确认阅读，不能把候选标记为已更新。",
  review_document_not_pending: "待复核材料已变化，请重新打开方向卡。",
  provider_cost_exceeded_reservation: "服务商报告费用超出预留额度，已停止后续调用。",
});
const stageNames = {
  plan: "检索规划",
  retrieve: "收集文献",
  synthesize: "发现候选",
  countercheck: "反证检查",
  finish: "研究方向",
};
const kindNames = {
  paper: "论文",
  technical_report: "技术报告",
  repository: "代码仓库",
  discussion: "讨论线索",
  project_document: "项目文档",
  source_code: "源文件",
  web_page: "网页线索",
  synthetic: "合成材料",
};
const scopeNames = {
  abstract: "摘要",
  full_text: "全文",
  manual_excerpt: "摘录",
  readme: "项目说明",
  synthetic: "合成文本",
};
function tag(text, type = "") {
  return el("span", text, "badge " + type);
}
function emptyState(title, text) {
  const n = el("div", undefined, "empty");
  n.append(el("h2", title), el("p", text));
  return n;
}
function workspaceReadState(loading, retry = true) {
  const panel = el("div", undefined, "workspace-read-state");
  panel.dataset.state = loading ? "loading" : "error";
  panel.setAttribute("role", "status");
  const mark = el("span", loading ? "" : "!", "workspace-read-mark");
  mark.setAttribute("aria-hidden", "true");
  const content = el("div", undefined, "workspace-read-copy");
  content.append(
    el("span", "当前课题", "workspace-read-caption"),
    el("h2", loading ? "正在读取调研与材料" : "课题数据尚未载入"),
    el(
      "p",
      loading
        ? "正在载入这项课题的记录，请稍候。尚未载入不表示没有研究结果。"
        : retry
          ? "读取暂时未成功。重新读取只更新页面，不会发起调研或模型调用。"
          : "请检查登录身份或课题权限后再读取。尚未载入不表示课题没有研究结果。",
    ),
  );
  panel.append(mark, content);
  if (loading) {
    const lines = el("div", undefined, "workspace-read-lines");
    lines.setAttribute("aria-hidden", "true");
    for (let i = 0; i < 3; i++) lines.append(el("span"));
    panel.append(lines);
  } else if (retry) {
    const scope = catalogScope(),
      token = state.token,
      actor = state.actorId;
    const read = action("重新读取", async () => {
      await refresh();
      if (scope === catalogScope() && token === state.token && actor === state.actorId)
        showNotice("当前课题记录已更新。");
    });
    read.classList.add("workspace-read-retry");
    panel.append(read);
  }
  return panel;
}
function changeView(view) {
  state.navigationRevision = (state.navigationRevision || 0) + 1;
  state.view = view;
  document.body.classList.toggle("exploration-active", ["exploration-start", "exploration-clues", "exploration"].includes(view));
  if (typeof Exploration !== "undefined") Exploration.onView(view);
  if (typeof IdeaWorkspace !== "undefined") IdeaWorkspace.onView(view);
  if (typeof IdeaJourney !== "undefined") IdeaJourney.onView(view);
  document.querySelectorAll(".view").forEach((n) => (n.hidden = n.id !== view + "-view"));
  document.querySelectorAll("[data-view]").forEach((n) => {
    n.classList.toggle("active", n.dataset.view === view);
    n.setAttribute("aria-current", n.dataset.view === view ? "page" : "false");
  });
  if (view === "literature") renderLiterature();
  if (view === "audit") renderAudit();
  if (view === "atlas") renderAtlas();
  if (view === "evaluations") renderEvaluations().catch((e) => showNotice(e.message, true));
  if (view === "opportunities" && !state.card) selectVisibleCandidate();
  if (typeof positionInvestigationBuilder === "function") positionInvestigationBuilder();
  if (typeof resetWorkspacePosition === "function") resetWorkspacePosition();
  if (typeof renderWorkspaceContext === "function") renderWorkspaceContext();
  const heading = $("#" + view + "-view").querySelector("h2, h3");
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
}
async function refresh({ background = false, selectId = null } = {}) {
  const request = ++workspaceRequest,
    project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch;
  const current = () =>
    request === workspaceRequest &&
    project === state.project &&
    !!token &&
    token === state.token &&
    actor === state.actorId &&
    session === sessionRevision &&
    epoch === workspaceEpoch;
  const schedule = (delay) => {
    pollTimer = setTimeout(() => {
      if (current()) refresh({ background: true }).catch(() => {});
    }, delay);
  };
  clearTimeout(pollTimer);
  if (typeof syncResearchDraft === "function") syncResearchDraft();
  if (!project) {
    workspaceLoading = false;
    $("#next-action").hidden = false;
    state.candidates = [];
    state.documents = [];
    state.jobs = [];
    state.job = null;
    renderList();
    $("#job-overview").replaceChildren(emptyState("创建第一个课题", "点击顶部“新课题”，建立独立调研空间。"));
    renderNextAction();
    renderRunPreview();
    return;
  }
  const p = state.projects.find((p) => p.id === project);
  $("#workspace-title").textContent = ResearchContext.title(p, state.job);
  $("#project-note").textContent = p?.config.description || "";
  const base = "/api/projects/" + project;
  const before = [state.candidates, state.documents, state.jobs, state.model];
  const handleRefreshError = (error) => {
    if (!current()) return;
    const retry = error.status !== 401 && error.status !== 403;
    if (typeof setWorkspaceSync === "function") setWorkspaceSync(false, retry);
    if (workspaceLoading) $("#job-overview").replaceChildren(workspaceReadState(false, retry));
    if (retry) schedule(10000);
  };
  let results;
  try {
    results = await Promise.all([
      api(base + "/candidates"),
      catalogSync.loadDirectory(api, base, catalogScope(), current),
      discoverySync.load(api, base, `${sessionRevision}:${workspaceEpoch}:${project}`, current, {
        compact: true,
        selectedId: selectId || state.job?.id,
      }),
      api(base + "/model-settings"),
    ]);
  } catch (error) {
    if (!current()) return;
    handleRefreshError(error);
    throw error;
  }
  if (!current()) return;
  const directory = results[1];
  results[1] = directory.items;
  const changes = ResearchContext.changes(before, results, state.job?.id);
  if (selectId && selectId !== state.job?.id) changes.selected = true;
  if (
    ResearchContext.shouldDefer(changes, {
      background,
      view: state.view,
      atlasMode: visualState.atlasMode,
      atlasScope: visualState.scope,
      modalOpen: $("#modal").open,
    })
  ) {
    $("#workspace-update").hidden = false;
    $("#sync-status").textContent = "检测到新结果 · 等待载入";
    if (results[2].some((job) => ["queued", "running"].includes(job.status))) schedule(4000);
    return;
  }
  $("#workspace-update").hidden = true;
  const previousJobId = state.job?.id;
  [state.candidates, state.documents, state.jobs, state.model] = results;
  const firstLoad = workspaceLoading;
  workspaceLoading = false;
  $("#next-action").hidden = false;
  state.directoryRevision = directory.revision;
  state.job = state.jobs.find((j) => j.id === (selectId || state.job?.id)) || state.jobs[0] || null;
  if (previousJobId && previousJobId !== state.job?.id) {
    resetCandidateFilters();
    clearCandidateSelection();
    state.evidenceScope = "current";
  }
  if (firstLoad || changes.model) renderReadiness();
  if (firstLoad || changes.candidates || changes.documents || changes.selected) renderList();
  if (firstLoad || changes.selected || changes.documents) renderJob();
  if (changes.documents || changes.selected) renderLiterature();
  if (changes.selected) renderAudit();
  if (
    state.view === "atlas" &&
    ResearchContext.affectsView(changes, "atlas", visualState.atlasMode, visualState.scope)
  )
    renderAtlas();
  try {
    const selection = candidateReadContext();
    if (
      state.card &&
      selection?.status === "ready" &&
      selection.id === state.card.candidate.id &&
      state.candidates.some((c) => c.id === state.card.candidate.id) &&
      (!background || changes.candidates || changes.selected || changes.documents)
    ) {
      const candidate = state.card.candidate.id;
      const detailCurrent = () => {
        const read = candidateReadContext();
        return (
          current() &&
          state.card?.candidate.id === candidate &&
          read?.id === candidate &&
          read.status === "ready" &&
          read.requestNumber === selection.requestNumber
        );
      };
      try {
        const card = await api(base + "/candidates/" + candidate);
        if (detailCurrent()) {
          if (card.candidate?.id !== candidate || card.candidate?.project_id !== project)
            throw new Error("返回候选详情不属于当前课题或候选，已保留原记录，请重新读取。");
          if (changes.selected || JSON.stringify(state.card) !== JSON.stringify(card)) {
            state.card = card;
            renderCard();
          }
        }
      } catch (error) {
        if (detailCurrent()) throw error;
      }
    } else if (state.view === "opportunities" && !state.card) {
      selectVisibleCandidate();
    }
  } catch (error) {
    if (!current()) return;
    handleRefreshError(error);
    throw error;
  }
  if (!current()) return;
  if (typeof setWorkspaceSync === "function") setWorkspaceSync(true);
  if (state.jobs.some((j) => ["queued", "running"].includes(j.status))) schedule(4000);
  if (typeof renderWorkspaceContext === "function") renderWorkspaceContext();
}
function renderReadiness() {
  const ready = !!state.model?.configured;
  $("#model-state").textContent = ready ? "模型已配置" : "连接模型";
  $(".status-dot").classList.toggle("ready", ready);
  $("#research-mode option[value=discover]").disabled = !ready;
  $("#launch-hint").textContent = ready
    ? "连接已保存；首次实际运行会验证服务兼容性。"
    : "目前可检索文献；连接模型后启用候选发现与反证分析。";
  const p = state.projects.find((p) => p.id === state.project),
    n = $("#readiness");
  n.replaceChildren();
  [
    ["外部检索", p?.config.allow_external_queries ? "已允许" : "未开启"],
    ["发现模型", ready ? state.model.model : "尚未配置"],
    ["模型资料外发", p?.config.allow_model_egress ? "已允许" : "未开启"],
  ].forEach(([k, v]) => {
    const row = el("div", undefined, "readiness-row");
    row.append(el("span", k), el("b", v));
    n.append(row);
  });
  renderRunPreview();
  renderNextAction();
}
function visibleCandidates() {
  return ResearchPriority.ordered(
    CandidateQuery.filter(
      state.candidates,
      {
        query: $("#candidate-query").value,
        scope: $("#candidate-scope").value,
        lifecycle: $("#candidate-lifecycle").value,
        gap: $("#candidate-gap").value,
      },
      state.job,
      gaps,
    ),
    state.priorityDimension,
  );
}
function clearCandidateSelection() {
  detailRequest++;
  state.card = null;
  state.candidateRead = null;
  $("#detail").removeAttribute("aria-busy");
  $("#detail").replaceChildren(
    emptyState("选择候选后查看证据", "这里仅展示当前列表中选定的候选；本轮没有候选时不会载入历史记录。"),
  );
  syncCandidateSelection();
}
function selectVisibleCandidate() {
  const read = candidateReadContext();
  if (read && ["loading", "failed"].includes(read.status)) return;
  const candidate = visibleCandidates()[0];
  if (candidate) loadCard(candidate.id).catch((e) => showNotice(e.message, true));
  else clearCandidateSelection();
}
function openCurrentCandidates(tab = "direction") {
  resetCandidateFilters();
  $("#candidate-scope").value = "current";
  state.detailTab = tab;
  const current = ResearchContext.candidates(state.job, state.candidates);
  if (!current.some((candidate) => candidate.id === state.card?.candidate.id)) clearCandidateSelection();
  renderList();
  changeView("opportunities");
  if (state.card) renderCard();
}
function renderList() {
  const values = [
    [
      state.documents.filter((d) => ["paper", "technical_report"].includes(d.content.kind)).length,
      "论文 / 报告版本",
    ],
    [state.documents.filter((d) => d.content.kind === "repository").length, "开源实现线索"],
    [state.candidates.length, "候选研究方向"],
    [
      state.candidates.filter((c) => (c.pending_assessment?.novelty || c.novelty) === "contradicted").length,
      "提示直接覆盖 · 含待复核",
    ],
  ];
  $("#stats").replaceChildren(
    ...values.map(([n, t]) => {
      const box = el("div", undefined, "stat");
      box.append(el("strong", workspaceLoading ? "—" : String(n)), el("span", t));
      return box;
    }),
  );
  const selectedSummary = ResearchUX.summarize(state.job, state.documents);
  $("#paper-count").textContent = workspaceLoading
    ? "—"
    : String(state.job ? selectedSummary.documents.length : state.documents.length);
  $("#candidate-count").textContent = workspaceLoading
    ? "—"
    : String(state.job ? selectedSummary.candidateCount : state.candidates.length);
  $("#paper-count").title = state.job ? "当前调研材料数量" : "课题材料数量";
  $("#candidate-count").title = state.job ? "当前调研候选数量" : "课题候选数量";
  const list = $("#candidate-list");
  list.replaceChildren();
  const currentIds = new Set(state.job?.result?.candidate_ids || []);
  const context = $("#candidate-context");
  context.replaceChildren();
  const filters = {
    query: $("#candidate-query").value,
    scope: $("#candidate-scope").value,
    lifecycle: $("#candidate-lifecycle").value,
    gap: $("#candidate-gap").value,
  };
  const visible = visibleCandidates();
  renderFilterSummary(
    "#candidate-active-filters",
    [
      { selector: "#candidate-query", label: "关键词", reset: "" },
      { selector: "#candidate-scope", label: "范围", reset: "current" },
      { selector: "#candidate-lifecycle", label: "状态", reset: "all" },
      { selector: "#candidate-gap", label: "类型", reset: "all" },
    ],
    renderList,
  );
  $("#candidate-list-caption").textContent = workspaceLoading
    ? "当前课题记录尚未载入"
    : `${visible.length} 项 · 选择后查看证据与验证方案`;
  if (workspaceLoading) {
    $("#candidate-results").textContent = "当前课题记录尚未载入";
    list.append(emptyState("候选记录尚未载入", "请先在顶部更新状态，不能据此认为课题没有候选。"));
    return;
  }
  $("#candidate-results").replaceChildren(
    el("strong", String(visible.length), "result-count"),
    el(
      "span",
      ` 个候选 · ${filters.scope === "current" ? "当前轮次" : "整个课题"} / 课题共 ${state.candidates.length} 个`,
    ),
  );
  renderCandidateSelectionContext(visible);
  context.append(el("p", "先按投入条件分组，再按所选维度排序；未评估项排在同组末尾。", "muted"));
  if (state.job && !currentIds.size && state.candidates.length) {
    context.append(
      el("b", "本轮尚未生成研究候选"),
      el(
        "p",
        filters.scope === "current"
          ? "本轮列表保持为空；历史候选可从范围菜单查看。"
          : "正在查看课题历史候选。",
      ),
    );
  }
  if (!state.candidates.length) {
    list.append(emptyState("尚无候选", "先完成一轮模型发现；证据不足时可以不提出候选。"));
    return;
  }
  if (!visible.length) {
    list.append(
      emptyState(
        "没有符合筛选条件的候选",
        filters.scope === "current" && !currentIds.size
          ? "当前轮次尚未关联候选。切换到“课题全部候选”可查看历史记录。"
          : "尝试缩短关键词、调整状态或重置筛选。原有记录和正在阅读的详情不会被删除。",
      ),
    );
    return;
  }
  ResearchPriority.ordered(visible, state.priorityDimension).forEach((c, index) =>
    list.append(candidateListItem(c, currentIds, index + 1)),
  );
}
function candidateSelectionContext() {
  const read = candidateReadContext();
  if (read) return read;
  const candidate = state.card?.candidate;
  return candidate ? { id: candidate.id, title: candidate.content.title, status: "ready" } : null;
}
function applyCandidateSelection(button, selection) {
  const selected = button.getAttribute("data-candidate-id") === selection?.id,
    label = button.querySelector(".candidate-item-read");
  button.className = "candidate-item" + (selected ? " active" : "");
  button.setAttribute("aria-pressed", String(selected));
  if (label) {
    label.textContent = selected ? { loading: "读取中", failed: "读取失败" }[selection.status] || "" : "";
    label.hidden = !label.textContent;
  }
}
function syncCandidateSelection() {
  const selection = candidateSelectionContext();
  document.querySelectorAll("#candidate-list .candidate-item").forEach((button) => {
    applyCandidateSelection(button, selection);
  });
  renderCandidateSelectionContext();
}
function candidateListItem(c, currentIds, position) {
  const b = action("", async () => {
      await loadCard(c.id, { focus: true, inlineError: true });
    }),
    top = el("span", undefined, "candidate-item-top"),
    number = el("span", String(position).padStart(2, "0"), "candidate-item-number"),
    meta = el("span", undefined, "candidate-item-meta"),
    reading = el("span", undefined, "candidate-item-read tag warning"),
    status = el("span", undefined, "candidate-item-status"),
    claim = el("span", c.content.claim, "candidate-item-claim"),
    scores = el("span", undefined, "candidate-item-scores"),
    priority = c.priority;
  b.setAttribute("data-candidate-id", c.id);
  b.setAttribute("aria-label", "阅读候选：" + c.content.title);
  b.setAttribute("aria-controls", "detail");
  status.id = "candidate-status-" + c.id;
  claim.id = "candidate-claim-" + c.id;
  scores.id = "candidate-scores-" + c.id;
  reading.id = "candidate-read-" + c.id;
  b.setAttribute("aria-describedby", [reading.id, status.id, claim.id, scores.id].join(" "));
  number.setAttribute("aria-hidden", "true");
  top.append(number, tag(priorityBuckets[priority?.bucket] || "待补证 / 评估"), reading);
  meta.append(
    el("span", gaps[c.content.gap_type] || "类型未记录"),
    el("span", "V" + c.version),
    el(
      "span",
      currentIds.has(c.id)
        ? state.job?.request.recheck_candidate_id
          ? "本轮重评"
          : state.job?.result.reused_candidate_ids?.includes(c.id)
            ? "本轮关联已有候选"
            : "本轮生成"
        : "历史记录",
    ),
  );
  status.append(
    tag({ active: "活动候选", withdrawn: "已撤销", merged: "已合并" }[c.lifecycle] || c.lifecycle),
    tag("正式：" + (labels[c.novelty] || c.novelty), c.novelty === "contradicted" ? "danger" : ""),
  );
  if (c.pending_assessment)
    status.append(
      tag(
        "自动评估 · 待复核：" + (labels[c.pending_assessment.novelty] || c.pending_assessment.novelty),
        "warning",
      ),
    );
  for (const [key, label] of [
    ["value", "价值"],
    ["novelty", "差异证据"],
    ["feasibility", "可行性"],
  ]) {
    const metric = el("span", undefined, "candidate-item-score"),
      value = priority?.stale ? "待重评" : (priority?.scores?.[key] ?? "待评估");
    metric.append(el("small", label), el("span", String(value)));
    scores.append(metric);
  }
  b.append(top, el("strong", c.content.title, "candidate-item-title"), meta, status, claim, scores);
  applyCandidateSelection(b, candidateSelectionContext());
  return b;
}
function focusCandidateList() {
  const selection = candidateSelectionContext();
  const items = Array.from(document.querySelectorAll("#candidate-list .candidate-item")),
    target =
      items.find((b) => b.getAttribute("data-candidate-id") === selection?.id) ||
      items[0] ||
      $("#candidate-query");
  target.scrollIntoView({ block: "center", behavior: "instant" });
  target.focus({ preventScroll: true });
}
function renderCandidateSelectionContext(visible = visibleCandidates()) {
  const selected = candidateSelectionContext(),
    selectedOutside = !!selected && !visible.some((c) => c.id === selected.id),
    reading = selected?.status === "loading",
    failed = selected?.status === "failed";
  const note = $("#candidate-selection-note");
  note.hidden = !selectedOutside;
  note.textContent = selectedOutside
    ? reading
      ? `正在读取“${selected.title}”，它不在筛选结果中。筛选不会取消这次读取。`
      : failed
        ? `“${selected.title}”尚未读取成功，也不在筛选结果中。可在详情中重试，或调整筛选。`
        : "筛选只改变列表，当前详情仍保留。详情上方可返回筛选结果或重置筛选。"
    : "";
  const context = $("#candidate-detail-selection");
  if (!context) return;
  context.hidden = !selectedOutside;
  context.replaceChildren();
  if (!selectedOutside) return;
  context.append(
    el("b", reading || failed ? "所选候选不在筛选结果中" : "当前详情不在筛选结果中"),
    el(
      "p",
      reading
        ? `正在读取“${selected.title}”，读取状态保持。`
        : failed
          ? `“${selected.title}”尚未读取成功，请重试。`
          : `仍在阅读“${selected.title}”。筛选没有切换候选或清除阅读内容。`,
    ),
  );
  const controls = el("div", undefined, "candidate-selection-actions");
  controls.append(
    action(visible.length ? "查看筛选结果" : "调整筛选条件", () => {
      const target = $("#candidate-list .candidate-item") || $("#candidate-query");
      target.scrollIntoView({ block: "center", behavior: "instant" });
      target.focus({ preventScroll: true });
    }),
    action("重置筛选", () => {
      resetCandidateFilters();
      renderList();
      const heading = $("#detail .detail-title");
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
    }),
  );
  context.append(controls);
}
function resetCandidateFilters() {
  $("#candidate-query").value = "";
  $("#candidate-scope").value = "current";
  $("#candidate-lifecycle").value = "all";
  $("#candidate-gap").value = "all";
}
for (const [selector, values] of [
  ["#candidate-gap", gaps],
  ["#candidate-priority", priorityNames],
]) {
  for (const [key, title] of Object.entries(values)) {
    const option = el("option", selector === "#candidate-priority" ? title + "优先" : title);
    option.value = key;
    $(selector).append(option);
  }
}
$("#candidate-priority").value = state.priorityDimension || "value";
$("#candidate-priority").addEventListener("change", (event) => {
  state.priorityDimension = event.target.value;
  renderList();
});
$("#candidate-query").addEventListener("input", (event) => {
  if (!event.isComposing) renderList();
});
$("#candidate-query").addEventListener("compositionend", renderList);
for (const selector of ["#candidate-scope", "#candidate-lifecycle", "#candidate-gap"])
  $(selector).addEventListener("change", renderList);
$("#clear-candidate-filters").addEventListener("click", () => {
  resetCandidateFilters();
  renderList();
  $("#candidate-query").focus();
});
async function openComparisonSource(job) {
  const source = job?.request?.comparison_selection?.source_job_id,
    candidate = job?.request?.recheck_candidate_id;
  if (
    !state.token ||
    !state.actorId ||
    !source ||
    !candidate ||
    job.id !== state.job?.id ||
    job.project_id !== state.project ||
    job.request.analysis_strategy !== "selected_materials"
  )
    return false;
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    opening = modalRevision;
  const current = () =>
    state.project === project &&
    state.token === token &&
    state.actorId === actor &&
    sessionRevision === session &&
    workspaceEpoch === epoch &&
    modalRevision === opening;
  if (!(await selectInvestigation(source))) return false;
  if (
    !current() ||
    state.job?.id !== source ||
    (state.card?.candidate.id && state.card.candidate.id !== candidate)
  )
    return false;
  state.detailTab = "evidence";
  changeView("opportunities");
  if (state.card?.candidate.id === candidate) renderCard();
  else await loadCard(candidate);
  if (!current() || state.job?.id !== source || state.card?.candidate.id !== candidate) return false;
  const detail = $("#detail"),
    list = $("#candidate-comparison-materials");
  if (!list) return false;
  for (let host = list.parentElement; host && host !== detail; host = host.parentElement)
    if (host.tagName === "DETAILS") host.open = true;
  const tabs = detail.querySelector(".detail-tabs");
  list.style.scrollMarginBlockStart = Math.ceil((tabs?.getBoundingClientRect().height || 0) + 24) + "px";
  list.focus({ preventScroll: true });
  list.scrollIntoView({ block: "start", behavior: "instant" });
  return true;
}
async function resumeInvestigationForm(job) {
  if (!job || job.project_id !== state.project || !requireProjectWrite()) return false;
  const selected = state.job?.id,
    base = root() + `/discoveries/${job.id}`;
  return configurationDialog("调整预算并继续原任务", base + "/resume-plan", (body, plan, context) => {
    const current = () => context.current() && selected === state.job?.id;
    if (plan.job_id !== job.id || plan.project_id !== context.project)
      throw new Error("续跑条件不属于当前任务，请重新读取。");
    body.append(
      el("p", `任务 ${job.id.slice(0, 8)} · ${stageNames[plan.stage] || plan.stage}`),
      el(
        "p",
        `已用 ${plan.used_model_calls} 次调用，已用与预占 ${Number(plan.used_and_reserved_usd || 0).toFixed(6)} USD。`,
      ),
      el(
        "p",
        `当前整轮上限：${plan.max_model_calls} 次调用、${plan.max_usd} USD。已完成结果和费用不会清零。`,
        "field-help",
      ),
    );
    if (!plan.can_resume) {
      body.append(
        el("p", errors[plan.blocked_reason] || "当前任务暂不能续跑，请先核查运行记录。", "form-error"),
      );
      body.append(action("重新读取续跑条件", () => context.load()));
      return;
    }
    const form = el("form"),
      cost = field(
        form,
        "追加本轮费用额度（USD，0表示不增加）",
        "resume-cost",
        job.error === "model_cost_budget_exhausted" ? "1" : "0",
        "number",
      ),
      calls = field(
        form,
        "追加本轮模型调用次数（0表示不增加）",
        "resume-calls",
        /call_budget/.test(job.error || "") ||
          job.result?.opportunities?.some(
            (item) => item.counter_stop_reason === "insufficient_calls_for_followup",
          )
          ? "8"
          : "0",
        "number",
      );
    cost.min = "0";
    cost.max = "100";
    cost.step = "0.01";
    calls.min = "0";
    calls.max = "64";
    calls.step = "1";
    const feedback = el(
      "p",
      "只执行剩余步骤。课题累计/月预算仍单独生效，可先在“课题预算”调整，再回来继续。",
      "field-help",
    );
    form.append(feedback);
    body.append(form);
    let payload = null,
      sending = false;
    const received = (value) =>
      value?.id === job.id &&
      value.project_id === context.project &&
      value.result?.resume_history?.some((row) => row.request_id === payload?.request_id);
    const accepted = async (value) => {
      if (!current()) return;
      if (!received(value)) throw new Error("尚未取得本次续跑的明确回执，请核查原任务。");
      $("#modal").close();
      showNotice("原任务已续跑，已完成结果与累计费用保留。");
      await refresh({ selectId: job.id });
    };
    const send = submit(
      form,
      "确认并继续原任务",
      async (values) => {
        if (!current() || sending) return;
        payload ||= {
          request_id: crypto.randomUUID(),
          expected_revision: plan.revision,
          additional_usd: Number(values.get("resume-cost")),
          additional_model_calls: Number(values.get("resume-calls")),
        };
        cost.disabled = calls.disabled = true;
        sending = true;
        try {
          const value = await api(base + "/resume", { method: "POST", body: JSON.stringify(payload) });
          await accepted(value);
        } catch (error) {
          if (current()) {
            if (["resume_call_limit_insufficient", "resume_cost_limit_insufficient"].includes(error.code)) {
              payload = null;
              cost.disabled = calls.disabled = false;
              feedback.textContent = "本次未受理，可以修改追加额度后再提交。";
              send.textContent = "确认并继续原任务";
            } else {
              feedback.textContent =
                "提交未取得明确回执时，请先核查；重试使用同一请求标识，不会重复追加额度。";
              send.textContent = "使用同一请求核查并重试";
            }
          }
          throw error;
        } finally {
          sending = false;
        }
      },
      { isCurrent: current, closeOnSuccess: false, isReady: () => current() && !sending },
    );
    const inspect = action("核查本次续跑回执", async () => {
      if (!payload || !current() || sending) return;
      const value = await api(base);
      if (!current()) return;
      if (received(value)) await accepted(value);
      else feedback.textContent = "暂未查到本次续跑回执。原请求标识保留，可以使用上方按钮重试同一请求。";
    });
    inspect.type = "button";
    body.append(inspect);
  });
}

async function continueInvestigation(job) {
  if (
    !state.token ||
    !state.actorId ||
    !state.project ||
    job?.project_id !== state.project ||
    !state.jobs.some((row) => row.id === job.id)
  )
    return false;
  if (!requireProjectWrite()) return false;
  if (!job.request.recheck_candidate_id) {
    fillBrief(job.request);
    startNewInvestigation();
    return true;
  }
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    opening = modalRevision,
    selected = state.job?.id,
    id = job.request.recheck_candidate_id;
  changeView("opportunities");
  const current = () =>
    project === state.project &&
    token === state.token &&
    actor === state.actorId &&
    session === sessionRevision &&
    epoch === workspaceEpoch &&
    opening === modalRevision &&
    selected === state.job?.id &&
    state.view === "opportunities";
  try {
    await loadCard(id);
    if (!current()) return false;
    const read = candidateReadContext(),
      card = state.card;
    if (
      read?.id !== id ||
      read.status !== "ready" ||
      card?.candidate.id !== id ||
      card.candidate.project_id !== project
    )
      return false;
    if (card.candidate.lifecycle !== "active") {
      showNotice("该候选已撤销或合并，可继续阅读历史与证据，不再发起补证。", true);
      return false;
    }
    if (card.can_record_pilot !== true) {
      showNotice("当前仅可阅读此候选；补证任务需要有写入权限的课题成员安排。", true);
      return false;
    }
    reassessmentForm(card, job);
    return true;
  } catch (error) {
    if (current()) throw error;
    return false;
  }
}
function prepareThemeAnalysis(job) {
  if (!state.token || !state.actorId || job?.project_id !== state.project || state.job?.id !== job.id) return;
  if (!requireProjectWrite()) return;
  if (state.hasResearchDraft) {
    startNewInvestigation();
    showNotice(
      "已保留并打开现有草稿。请将运行方式设为“发现候选并执行反证”，核对材料来源、模型与预算后继续。",
    );
    return;
  }
  fillBrief({
    ...job.request,
    mode: "discover",
    sources: ["local"],
    recheck_candidate_id: null,
    analysis_strategy: "countersearch",
    read_full_text: false,
    fetch_local_full_text: false,
    inspect_repositories: false,
    citation_hops: 0,
  });
  startNewInvestigation();
  showNotice(
    "已准备分析调研草稿：仅检索课题中已保存的材料。提交后将进行主题与候选分析；请先核对模型、资料权限与预算。",
  );
}
function fillBrief(b) {
  if (b.recheck_candidate_id)
    throw new Error("这是已有候选的补证任务，请先读取当前候选，再从候选详情安排补证。");
  fillIntake(b);
  $("#research-question").value = b.question;
  $("#research-keywords").value = (b.keywords || []).join("\n");
  $("#research-resources").value = b.resources;
  $("#research-scope").value = b.scope_notes || "";
  $("#research-require-terms").value = (b.focus_filter?.require_any || []).join("\n");
  $("#research-exclude-terms").value = (b.focus_filter?.exclude_any || []).join("\n");
  $("#research-focus-fulltext").checked = !!b.focus_filter?.full_text_only;
  $("#research-counter-from").value = b.counter_date_from || "1970-01-01";
  $("#research-from").value = b.date_from;
  $("#research-to").value = b.date_to;
  $("#research-output").value = b.deliverable;
  document.querySelectorAll('[name="research-source"]').forEach((n) => {
    n.checked = (b.sources || ["local", "openalex", "github"]).includes(n.value);
  });
  $("#research-fulltext").checked = !!b.read_full_text;
  $("#research-local-fulltext").checked = !!b.fetch_local_full_text;
  $("#research-repos").checked = !!b.inspect_repositories;
  for (const [id, key, fallback] of retrievalFields) $(id).value = b[key] ?? fallback;
  $("#research-mode").value = b.mode === "discover" ? "discover" : "collect";
  $("#research-comparison-reading").value = b.comparison_reading || "focused";
  $("#research-model-calls").value = b.max_model_calls ?? 14;
  $("#investigation-builder").open = true;
  showWizard(1);
  if (typeof markResearchDraftEdited === "function") markResearchDraftEdited();
}
function makeTable(headers, rows) {
  const wrap = el("div", undefined, "table-wrap"),
    table = el("table"),
    head = el("thead"),
    tr = el("tr"),
    body = el("tbody");
  headers.forEach((t) => {
    const cell = el("th", t);
    cell.scope = "col";
    tr.append(cell);
  });
  head.append(tr);
  rows.forEach((row) => {
    const line = el("tr");
    row.forEach((value) => {
      const cell = el("td");
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value;
      line.append(cell);
    });
    body.append(line);
  });
  table.append(head, body);
  wrap.append(table);
  wrap.tabIndex = 0;
  wrap.setAttribute("role", "region");
  wrap.setAttribute("aria-label", headers.join("、") + "表格，可横向滚动");
  return wrap;
}
let libraryPagination = null,
  libraryRequest = 0,
  libraryCommitted = null,
  libraryTypingTimer = null;
function libraryContext() {
  const currentRound = $("#library-scope").value === "current" && !!state.job;
  const navigation = state.documents;
  const roundIds = state.job?.result?.document_ids ?? [];
  const invalidScope =
    currentRound && (!Array.isArray(roundIds) || roundIds.some((id) => typeof id !== "string"));
  const ids = currentRound ? new Set(invalidScope ? [] : roundIds) : null;
  const expectedIds = navigation.filter((d) => !ids || ids.has(d.id)).map((d) => d.id);
  const query = $("#paper-filter").value.trim().toLowerCase(),
    source = $("#source-filter").value;
  return {
    scope: catalogScope(),
    project: state.project,
    job: state.job,
    currentRound,
    invalidScope,
    navigation,
    query,
    source,
    expectedIds,
    key: JSON.stringify([
      catalogScope(),
      state.directoryRevision,
      currentRound ? state.job.id : null,
      invalidScope,
      expectedIds,
      query,
      source,
    ]),
  };
}
async function renderLiterature(requestedPage = null, { focusPage = false } = {}) {
  const scope = $("#library-scope");
  scope.querySelector('[value="current"]').disabled = !state.job;
  if (!state.job) scope.value = "all";
  if (state.view !== "literature") return;
  renderFilterSummary(
    "#library-active-filters",
    [
      { selector: "#library-scope", label: "范围", reset: "all" },
      { selector: "#paper-filter", label: "关键词", reset: "" },
      { selector: "#source-filter", label: "类型", reset: "all" },
    ],
    () => {
      clearTimeout(libraryTypingTimer);
      return renderLiterature();
    },
  );
  const n = $("#literature-content"),
    context = libraryContext(),
    request = ++libraryRequest;
  const current = () =>
    request === libraryRequest &&
    state.view === "literature" &&
    !!state.token &&
    libraryContext().key === context.key;
  if (!context.project || !state.directoryRevision) {
    n.replaceChildren(emptyState("目录尚未载入", "请先选择课题并载入最新结果。"));
    return;
  }
  if (context.invalidScope) {
    n.removeAttribute("aria-busy");
    const error = emptyState("本轮材料范围记录不完整", "请重新载入调研结果；也可切换到整个课题文献库。");
    error.setAttribute("role", "alert");
    n.replaceChildren(error);
    return;
  }
  const retained = libraryPagination?.key === context.key;
  const page = Math.max(
    1,
    Number.isInteger(requestedPage) ? requestedPage : retained ? libraryPagination.page : 1,
  );
  if (libraryCommitted?.scope !== context.scope) n.replaceChildren();
  n.querySelector("#library-loading-status")?.remove();
  const status = el(
    "p",
    libraryCommitted?.scope === context.scope ? "正在读取新结果，以下暂时保留上次结果…" : "正在读取材料目录…",
    "scope-note",
  );
  status.id = "library-loading-status";
  status.setAttribute("role", "status");
  n.prepend(status);
  n.setAttribute("aria-busy", "true");
  n.querySelectorAll(".library-pagination button, .library-pagination select").forEach((x) => {
    x.disabled = true;
  });
  let changed = false;
  const parameters = {
    page,
    page_size: 30,
    q: context.query,
    source: context.source,
    discovery_id: context.currentRound ? context.job.id : null,
    expected_revision: retained ? libraryPagination.revision : null,
  };
  try {
    let data;
    try {
      data = await catalogSync.loadPage(api, root(), context.scope, current, parameters, context.expectedIds);
    } catch (error) {
      if (!current() || error.code !== "catalog_scope_changed") throw error;
      changed = true;
      data = await catalogSync.loadPage(
        api,
        root(),
        context.scope,
        current,
        { ...parameters, page: 1, expected_revision: null },
        context.expectedIds,
      );
    }
    if (!current()) return;
    libraryPagination = { key: context.key, page: data.page, revision: data.revision };
    libraryCommitted = context;
    renderLibraryPage(data, context);
    if (changed) n.prepend(el("p", "材料目录已变化，已返回第一页，请重新核对。", "banner neutral"));
    if (focusPage) {
      $("#library-page-status")?.focus();
      $("#library-page-status")?.scrollIntoView({ block: "nearest", behavior: "instant" });
    }
  } catch (error) {
    if (!current()) return;
    status.setAttribute("role", "alert");
    status.textContent =
      error.message + (libraryCommitted?.scope === context.scope ? " 上次结果仍保留。" : "");
    status.append(
      action("重试读取", () => renderLiterature(page)),
      action("载入最新结果", () =>
        refresh()
          .then(() => renderLiterature())
          .catch((e) => showNotice(e.message, true)),
      ),
    );
  } finally {
    if (current()) n.removeAttribute("aria-busy");
  }
}
function renderLibraryPage(resultPage, renderContext) {
  const n = $("#literature-content"),
    docs = resultPage.items,
    job = renderContext.job;
  const analysisOpen = n.querySelector(".library-analysis")?.open || false;
  n.replaceChildren();
  const scopeNote = el(
    "p",
    renderContext.currentRound
      ? "当前范围：本轮调研的实际命中材料。历史导入文献仅在本轮命中时出现。"
      : "当前范围：整个课题文献库，包含历史检索和手动导入。",
    "scope-note",
  );
  n.append(scopeNote);
  if (!resultPage.scope_total) {
    const status = el("p", "当前范围 0 个材料版本", "muted");
    status.id = "library-page-status";
    status.tabIndex = -1;
    status.setAttribute("role", "status");
    n.append(status);
    n.append(emptyState("这个范围内还没有材料", "可以切换到整个课题文献库，或返回调研工作台调整检索词。"));
    n.append(
      action("查看整个课题文献库", () => {
        $("#library-scope").value = "all";
        renderLiterature();
      }),
      action("调整研究问题", startNewInvestigation),
    );
    return;
  }
  const analysis = el("details", undefined, "library-analysis");
  analysis.open = analysisOpen;
  analysis.append(el("summary", "主题、方法矩阵与材料统计"));
  const summary = el("div", undefined, "library-summary"),
    counts = el("div", undefined, "panel"),
    years = el("div", undefined, "panel");
  counts.append(
    el("span", renderContext.currentRound ? "本轮命中材料" : "课题材料总览", "eyebrow"),
    el("div", String(resultPage.scope_total), "source-count"),
    el("p", "已入库材料版本；同一论文可能有多个来源。", "muted"),
  );
  const legend = el("div", undefined, "source-legend");
  Object.entries(resultPage.kind_counts).forEach(([kind, count]) => {
    if (count) legend.append(tag((kindNames[kind] || "未记录类型") + " " + count));
  });
  counts.append(legend);
  years.append(el("h3", "论文年份分布"));
  const byYear = resultPage.paper_year_counts;
  const bars = el("div", undefined, "year-bars"),
    max = Math.max(1, ...Object.values(byYear));
  Object.entries(byYear)
    .sort(([a], [b]) => a.localeCompare(b))
    .forEach(([y, count]) => {
      const b = el("div", undefined, "year-bar"),
        m = el("meter");
      m.min = 0;
      m.max = max;
      m.value = count;
      m.setAttribute("aria-label", y + " 年 " + count + " 个论文版本");
      b.append(el("strong", String(count)), m, el("span", y));
      bars.append(b);
    });
  years.append(bars);
  summary.append(counts, years);
  analysis.append(summary);
  const result = job?.result || {};
  if (result.themes?.length) {
    const themes = el("div", undefined, "themes");
    result.themes.forEach((t) => {
      const box = el("div", undefined, "theme");
      box.append(el("b", t.name), el("p", t.description), tag(t.document_ids.length + " 篇关联材料"));
      themes.append(box);
    });
    analysis.append(el("h3", "本轮主题聚类 · 待复核"), themes);
    analysis.append(
      action("查看代表工作与演进证据", () => {
        visualState.atlasMode = "evolution";
        changeView("atlas");
      }),
    );
  }
  if (result.work_notes?.length) {
    analysis.append(
      el("h3", "方法、任务与限制矩阵 · 本轮模型分析"),
      makeTable(
        ["已有工作", "任务", "方法", "数据", "发现", "限制 / 未报告"],
        result.work_notes.map((w) => [
          renderContext.navigation.find((d) => d.id === w.document_id)?.content.title || w.document_id,
          w.task,
          w.method,
          w.data,
          w.finding,
          w.limitation,
        ]),
      ),
    );
  } else
    analysis.append(
      el("p", "尚无模型语义分析：此处展示真实元数据，不把关键词匹配当作主题或研究空白。", "banner neutral"),
    );
  const filtered = docs,
    page = {
      ...resultPage,
      start: (resultPage.page - 1) * resultPage.page_size,
      end: (resultPage.page - 1) * resultPage.page_size + docs.length,
    };
  const count = el(
    "p",
    resultPage.total
      ? `匹配 ${resultPage.total} / ${resultPage.scope_total} 个材料版本 · 当前显示 ${page.start + 1}–${page.end}`
      : `匹配 0 / ${resultPage.scope_total} 个材料版本`,
    "muted",
  );
  count.id = "library-page-status";
  count.tabIndex = -1;
  count.setAttribute("role", "status");
  const pageBar = el("div", undefined, "library-page-bar");
  pageBar.append(count);
  if (renderContext.query || renderContext.source !== "all") {
    const applied = el("p", undefined, "library-applied-filters");
    applied.append(el("span", "已载入筛选："));
    if (renderContext.query) applied.append(tag(renderContext.query));
    if (renderContext.source !== "all")
      applied.append(
        tag(
          {
            paper: "论文与报告",
            full_text: "标记为全文",
            repository: "开源仓库",
            project_document: "项目文档",
            source_code: "源文件",
            discussion: "公开讨论",
            web_page: "网页线索",
          }[renderContext.source] || renderContext.source,
        ),
      );
    pageBar.append(applied);
  }
  n.append(pageBar);
  function pagination(position) {
    const nav = el("nav", undefined, "library-pagination");
    nav.setAttribute("aria-label", position === "top" ? "文献分页" : "文献分页（底部）");
    const go = (target) => renderLiterature(target, { focusPage: true });
    const previous = action("上一页", () => go(page.page - 1));
    const next = action("下一页", () => go(page.page + 1));
    previous.disabled = page.page === 1;
    next.disabled = page.page === page.pages;
    const label = el("label"),
      select = el("select");
    select.setAttribute("aria-label", position === "top" ? "文献页码" : "文献页码（底部）");
    for (let i = 1; i <= page.pages; i++) {
      const option = el("option", `第 ${i} / ${page.pages} 页`);
      option.value = String(i);
      select.append(option);
    }
    select.value = String(page.page);
    select.addEventListener("change", () => go(Number(select.value)));
    label.append(select);
    nav.append(previous, label, next);
    return nav;
  }
  if (page.pages > 1) n.append(pagination("top"));
  const list = el("div", undefined, "paper-list");
  filtered.forEach((d, i) => list.append(libraryPaper(d, page.start + i + 1, job, renderContext.query)));
  n.append(list);
  if (page.pages > 1) n.append(pagination("bottom"));
  n.append(analysis);
  if (!filtered.length) {
    n.append(emptyState("没有符合筛选条件的材料", "清空标题筛选，或切换材料类型与文献范围。"));
    n.append(
      action("清除筛选条件", () => {
        $("#paper-filter").value = "";
        $("#source-filter").value = "all";
        renderLiterature();
        $("#paper-filter").focus();
      }),
    );
  }
}
function libraryPaper(doc, number, job, query = "") {
  const content = doc.content,
    box = el("article", undefined, "paper paper-entry"),
    index = el("span", String(number).padStart(2, "0"), "paper-index"),
    body = el("div", undefined, "paper-body"),
    heading = el("h3", undefined, "paper-title"),
    title = action(content.title, () => openDocument(doc.id, null, query));
  index.setAttribute("aria-hidden", "true");
  title.className = "paper-title-button";
  title.id = "paper-title-" + doc.id;
  title.setAttribute("aria-label", "阅读保存文本：" + content.title);
  box.setAttribute("aria-labelledby", title.id);
  if (query) ResearchUX.highlight(title, content.title, query, el);
  heading.append(title);
  const meta = el("div", undefined, "paper-meta");
  meta.append(
    tag(kindNames[content.kind] || "类型未记录"),
    el("span", content.published_on || "日期未记录"),
    el(
      "span",
      content.text_kind === "full_text" ? "标记为全文" : scopeNames[content.text_kind] || "文本范围未记录",
    ),
  );
  body.append(heading, meta);
  if (query) {
    const fields = [
      ["标题", content.title],
      ["日期", content.published_on],
      ["来源网址", content.url],
    ];
    const matched = fields.filter(([, value]) => ResearchUX.literalMatches(value, query, 1).ranges.length);
    meta.append(
      el("span", (matched.map(([name]) => name).join("、") || "目录字段组合") + "匹配", "paper-match-label"),
    );
    const date = meta.children[1];
    if (content.published_on) ResearchUX.highlight(date, content.published_on, query, el);
    const urlMatch = matched.some(([name]) => name === "来源网址");
    if (urlMatch || !matched.length) {
      const value = urlMatch ? content.url : [content.title, content.published_on, content.url].join(" ");
      const hit = ResearchUX.literalMatches(value, query, 1).ranges[0];
      const start = Math.max(0, (hit?.start || 0) - 48),
        end = Math.min(value.length, (hit?.end || 0) + 96);
      const snippet = el("p", undefined, "paper-match-snippet");
      ResearchUX.highlight(
        snippet,
        (start ? "…" : "") + value.slice(start, end) + (end < value.length ? "…" : ""),
        query,
        el,
      );
      body.append(snippet);
    }
  }
  const details = el("details", undefined, "paper-details");
  details.append(
    el("summary", "版本与阅读范围"),
    el("p", "版本 " + (doc.version || "未记录"), "paper-boundary"),
  );
  const identity = ResearchUX.documentIdentity(doc);
  if (identity.conflict) {
    body.append(tag("来源标识冲突 · 先核对作品", "warning"));
    body.append(el("p", identity.text, "paper-boundary"));
  }
  const p = content.provenance || {},
    gap = p.text_extraction_incomplete || p.text_truncated || p.text_coverage?.status === "gaps_detected";
  if (gap) body.append(tag("保存文本有缺口 · 阅读时核对", "warning"));
  if (content.test_origin) body.append(tag("已知先例导入 · 非独立发现", "warning"));
  const boundary =
    content.kind === "synthetic" || content.text_kind === "synthetic"
      ? "合成工程材料，不能作为科研证据。"
      : !["paper", "technical_report"].includes(content.kind)
        ? "实现与检索线索，不能代替论文反证。"
        : content.text_kind === "full_text"
          ? gap
            ? "保存文本有缺口，请打开原始论文核对。"
            : "全文完整性仍需核对。"
          : content.text_kind === "abstract" || content.text_kind === "manual_excerpt"
            ? "摘要或摘录，不能代替全文核对。"
            : "保存文本范围未记录，请打开材料核对。";
  (gap || content.kind === "synthetic" ? body : details).append(el("p", boundary, "paper-boundary"));
  const note = job?.result?.work_notes?.find((w) => w.document_id === doc.id);
  if (note) {
    const finding = el("div", undefined, "paper-note");
    finding.append(el("small", "本轮模型笔记 · 待复核"));
    const points = Array.from(String(note.finding || ""));
    if (points.length > 180) {
      const expanded = el("details", undefined, "paper-note-full");
      expanded.append(el("summary", "展开完整笔记"), el("p", note.finding, "paper-finding"));
      finding.append(
        el("p", points.slice(0, 180).join("") + "…（摘录）", "paper-finding paper-note-excerpt"),
        expanded,
      );
    } else finding.append(el("p", note.finding, "paper-finding"));
    body.append(finding);
  }
  const matches = new Set(
    (job?.attempts || []).filter((a) => (a.document_ids || []).includes(doc.id)).map((a) => a.query),
  );
  if (matches.size)
    details.append(el("p", "命中本轮 " + matches.size + " 条检索式 · 相关性待核对", "paper-reason"));
  body.append(details);
  const actions = el("div", undefined, "paper-actions"),
    read = action("阅读保存文本", () => openDocument(doc.id, null, query)),
    original = el("a", "原始来源 ↗", "paper-original");
  original.href = content.url;
  original.target = "_blank";
  original.rel = "noopener noreferrer";
  original.setAttribute("aria-label", "打开原始来源（新窗口）：" + content.title);
  actions.append(read, original);
  box.append(index, body, actions);
  return box;
}
let documentRequest = 0;
async function openDocument(id, evidenceId = null, findText = "") {
  const project = state.project,
    base = root(),
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    candidate = state.card?.candidate.id,
    candidateRequest = detailRequest,
    job = state.job?.id;
  const reader = el("div", undefined, "source-reader");
  modal("读取保存的原文…", (body) => body.append(reader));
  const readerCurrent = () =>
    project === state.project &&
    token === state.token &&
    actor === state.actorId &&
    session === sessionRevision &&
    epoch === workspaceEpoch &&
    candidate === state.card?.candidate.id &&
    candidateRequest === detailRequest &&
    job === state.job?.id &&
    $("#modal").open &&
    reader.isConnected &&
    $("#modal-body").contains(reader);
  const render = (doc) => {
    const body = reader;
    body.replaceChildren();
    body.setAttribute("aria-busy", "false");
    $("#modal-title").textContent = doc.content.title;
    visualState.selectedDoc = id;
    const summary = el("div", undefined, "reader-summary"),
      metadata = el("details", undefined, "reader-metadata"),
      identity = ResearchUX.documentIdentity(doc),
      coverage = ResearchUX.documentCoverage(doc);
    metadata.append(el("summary", "材料说明、来源与解析记录"));
    body.append(summary, metadata);
    summary.append(
      tag(kindNames[doc.content.kind]),
      tag(scopeNames[doc.content.text_kind]),
      el("p", "版本 " + doc.version + " · " + (doc.content.published_on || "日期未知"), "muted"),
    );
    const a = el("a", "打开原始来源 ↗");
    a.href = doc.content.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    summary.append(a);
    if (identity.conflict) summary.append(tag("来源标识冲突 · 需核对", "danger"));
    if (coverage.warning) summary.append(tag("保存文本有缺口", "warning"));
    metadata.append(documentIdentityNotice(doc));
    const ev = state.card?.evidence?.find((e) => e.id === evidenceId),
      evidenceLocation = evidenceId ? ResearchUX.evidenceLocation(doc, ev) : null;
    if (evidenceLocation?.located)
      body.append(
        readingNote("本项判断使用的原文", ev.quote, 150, "blockquote"),
        el("small", "字符 [" + ev.start + ", " + ev.end + ") · " + ev.parse_hash.slice(0, 16)),
      );
    const reading = el("div", undefined, "reading-guide");
    reading.append(
      el("b", "读这篇时，先确认三件事"),
      el(
        "p",
        "① 它解决的任务是否与你相同？ ② 数据和资源条件是否一致？ ③ 哪段原文明示了限制，哪些只是没有报告？",
      ),
    );
    const provenance = doc.content.provenance || {};
    if (doc.content.text_kind === "full_text") metadata.append(documentCoverageNotice(doc));
    if (provenance.raw_sha256) {
      metadata.append(
        el(
          "p",
          "已保存来源快照 · 获取时间 " +
            (provenance.retrieved_at || "未记录") +
            " · 解析器 " +
            (provenance.parser || "来源文本"),
          "muted",
        ),
      );
      const audit = el("details");
      audit.append(el("summary", "查看快照校验值"), el("code", provenance.raw_sha256));
      metadata.append(audit);
      if (
        state.projects.find((p) => p.id === project)?.member_role !== "viewer" &&
        (provenance.parser?.startsWith("pypdf") || provenance.parser?.startsWith("html-text/"))
      ) {
        metadata.append(
          action(
            provenance.parser?.startsWith("pypdf")
              ? "重新检查已保存 PDF 的文本完整性"
              : "重新解析已保存网页与章节",
            async () => {
              if (!readerCurrent()) return;
              const updated = await api(base + "/documents/" + id + "/reparse", { method: "POST" });
              if (!readerCurrent()) return;
              showNotice(
                updated.id === id
                  ? "本版本已使用当前解析检查，原记录保持不变。"
                  : "已保存新的解析版本，旧原文与证据保留。关联候选可能需要重新复核。",
              );
              await refresh();
              if (!readerCurrent()) return;
              await openDocument(updated.id);
            },
          ),
        );
        if (provenance.text_truncated && (provenance.text_limit || 200000) < 500000) {
          metadata.append(
            el(
              "p",
              "当前保存范围不足，可从本机原始快照继续读取，最多保存 50 万字符。旧证据版本会保留；不会因此发起模型调用。",
              "muted",
            ),
            action("扩大原文读取范围至 50 万字符", async () => {
              if (!readerCurrent()) return;
              const updated = await api(base + "/documents/" + id + "/reparse", {
                method: "POST",
                body: JSON.stringify({ max_text_characters: 500000 }),
              });
              if (!readerCurrent()) return;
              showNotice("已保存扩大读取范围后的版本，请核对正文与剩余缺口；旧证据保留。");
              await refresh();
              if (!readerCurrent()) return;
              await openDocument(updated.id);
            }),
          );
        }
      }
    }
    if (provenance.text_truncated && doc.content.text_kind !== "full_text")
      metadata.append(el("p", "保存文本被标记为截断。不能据此判断全文未报告某项结果。", "banner"));
    metadata.append(reading);
    body.append(el("h3", "保存的来源文本", "reader-text-title"));
    const source = el("pre", doc.text, "source-text");
    source.id = "reader-source-text";
    source.tabIndex = 0;
    source.setAttribute("aria-label", "保存的来源文本");
    const sourceIndex = ResearchUX.sourceIndex(doc.text);
    let invalidateSearch = () => {};
    let showSavedText = () => {
      source.textContent = doc.text;
      source.scrollTop = 0;
    };
    const pageStatuses = provenance.text_coverage?.pages || [];
    const pages = pageStatuses.length
      ? pageStatuses
      : (doc.content.segments || []).filter((s) => s.page != null);
    if (pages.length) {
      const controls = el("div", undefined, "source-page-controls"),
        label = el("label", "按 PDF 页阅读"),
        select = el("select");
      label.htmlFor = "source-page";
      select.id = "source-page";
      const all = el("option", "全部保存文本");
      all.value = "all";
      select.append(all);
      pages.forEach((s, i) => {
        const option = el(
          "option",
          "第 " +
            s.page +
            " 页" +
            (s.status && s.status !== "text" ? " · " + pageReadingLabels[s.status] : ""),
        );
        option.value = String(i);
        select.append(option);
      });
      const location = el("small", "字符范围以保存的解析文本为准，PDF 排版可能与解析结果不同。");
      const sectionSelect = el("select");
      const renderPage = (heading) => {
        const segment = select.value === "all" ? null : pages[Number(select.value)];
        source.textContent = segment
          ? segment.start == null || segment.start === segment.end
            ? "此页暂无可读文本，请打开原始 PDF 查看。"
            : sourceIndex.slice(segment.start, segment.end)
          : doc.text;
        location.textContent = segment
          ? `第 ${segment.page} 页 · ${pageReadingLabels[segment.status] || "未记录逐页检查"}` +
            (segment.start == null ? " · 本页未解析" : ` · 字符 [${segment.start}, ${segment.end})`)
          : "显示全部保存文本";
        source.scrollTop = 0;
        if (heading) {
          const exact =
            segment &&
            Number.isInteger(heading.start) &&
            Number.isInteger(heading.end) &&
            heading.start >= segment.start &&
            heading.end <= segment.end &&
            heading.end > heading.start &&
            sourceIndex.slice(heading.start, heading.end) === heading.heading_text;
          if (exact) {
            source.replaceChildren(
              document.createTextNode(sourceIndex.slice(segment.start, heading.start)),
              el("mark", heading.heading_text),
              document.createTextNode(sourceIndex.slice(heading.end, segment.end)),
            );
            location.textContent += ` · 标题字符 [${heading.start}, ${heading.end})；打开标题所在页`;
          } else {
            location.textContent += " · 目录仅定位到页，未找到唯一标题位置";
          }
          source.tabIndex = 0;
          source.focus({ preventScroll: true });
          const highlight = source.querySelector("mark");
          if (highlight)
            source.scrollTop =
              highlight.getBoundingClientRect().top - source.getBoundingClientRect().top - 24;
          source.scrollIntoView({ block: "nearest" });
        }
      };
      select.addEventListener("change", () => {
        sectionSelect.value = "";
        renderPage();
      });
      showSavedText = () => {
        select.value = "all";
        sectionSelect.value = "";
        renderPage();
      };
      location.setAttribute("aria-live", "polite");
      controls.append(label, select, location);
      body.append(controls);
      const navigation = provenance.section_navigation;
      const entries = navigation?.entries || [];
      if (entries.length) {
        const sectionControls = el("div", undefined, "source-page-controls"),
          sectionLabel = el("label", "按 PDF 目录定位");
        sectionSelect.id = "source-section";
        sectionLabel.htmlFor = sectionSelect.id;
        const prompt = el("option", "选择章节标题…");
        prompt.value = "";
        sectionSelect.append(prompt);
        entries.forEach((entry, i) => {
          const pageIndex = pages.findIndex((p) => p.page === entry.page);
          const option = el(
            "option",
            "　".repeat(Math.min(15, Math.max(0, entry.level - 1))) +
              entry.title +
              (pageIndex < 0
                ? " · 无法定位"
                : ` · 第 ${entry.page} 页` +
                  (entry.location === "heading" ? " · 标题可定位" : " · 仅页定位")),
          );
          option.value = String(i);
          option.disabled = pageIndex < 0;
          sectionSelect.append(option);
        });
        sectionSelect.addEventListener("change", () => {
          if (sectionSelect.value === "") return;
          const entry = entries[Number(sectionSelect.value)];
          select.value = String(pages.findIndex((p) => p.page === entry.page));
          renderPage(entry);
        });
        sectionControls.append(
          sectionLabel,
          sectionSelect,
          el(
            "small",
            "目录取自 PDF 书签，缩进表示层级，点击标题定位页面。" +
              (navigation.status === "partial" ? "部分目录未能读取或超过上限。" : ""),
          ),
        );
        body.append(sectionControls);
      } else {
        body.append(
          el(
            "p",
            navigation?.status === "unavailable"
              ? "此 PDF 没有可用书签目录，可继续按页阅读。"
              : navigation?.status === "read_failed"
                ? "目录读取失败，已保留按页阅读。"
                : "此版本尚未记录章节目录；可重新检查已保存 PDF 获取目录。",
            "muted",
          ),
        );
      }
    }
    if (!pages.length && provenance.section_navigation?.method === "html_heading_elements") {
      const navigation = provenance.section_navigation,
        controls = el("div", undefined, "source-page-controls"),
        label = el("label", "按网页标题定位"),
        select = el("select"),
        location = el("small", "从 HTML 标题元素提取，保留原有级别；不推断完整章节范围。");
      select.id = "source-section";
      label.htmlFor = select.id;
      location.setAttribute("aria-live", "polite");
      const all = el("option", "全部保存文本");
      all.value = "";
      select.append(all);
      const entries = navigation.entries || [];
      const valid = (entry) =>
        Number.isInteger(entry.start) &&
        Number.isInteger(entry.end) &&
        entry.start >= 0 &&
        entry.end > entry.start &&
        entry.end <= sourceIndex.length &&
        sourceIndex.slice(entry.start, entry.end) === entry.heading_text;
      entries.forEach((entry, i) => {
        const option = el("option", "　".repeat(Math.min(5, Math.max(0, entry.level - 1))) + entry.title);
        option.value = String(i);
        option.disabled = !valid(entry);
        select.append(option);
      });
      select.addEventListener("change", () => {
        source.textContent = doc.text;
        source.scrollTop = 0;
        location.textContent = "正在显示全部保存文本。";
        const entry = select.value === "" ? null : entries[Number(select.value)];
        if (!entry || !valid(entry)) return;
        const mark = el("mark", entry.heading_text);
        source.replaceChildren(
          document.createTextNode(sourceIndex.slice(0, entry.start)),
          mark,
          document.createTextNode(sourceIndex.slice(entry.end)),
        );
        location.textContent = `标题字符 [${entry.start}, ${entry.end}) · 保留全部保存文本，可继续上下阅读`;
        source.tabIndex = 0;
        source.focus({ preventScroll: true });
        source.scrollTop = mark.getBoundingClientRect().top - source.getBoundingClientRect().top - 24;
        source.scrollIntoView({ block: "nearest" });
      });
      showSavedText = () => {
        select.value = "";
        source.textContent = doc.text;
        source.scrollTop = 0;
        location.textContent = "正在显示全部保存文本。";
      };
      if (entries.length) controls.append(label, select, location);
      else controls.append(el("p", "保存的网页中没有可用标题元素，可继续阅读全文。", "muted"));
      if (navigation.truncated)
        controls.append(el("p", "部分标题超过保存文本范围或目录数量上限，未列入导航。", "banner"));
      body.append(controls);
    }
    const controls = el("div", undefined, "source-reader-controls"),
      scope = ResearchUX.reviewMaterial(doc, { includeIdentity: false });
    controls.append(
      el(
        "p",
        `${doc.content.kind === "synthetic" ? "合成工程材料 · " : ""}${scope.scope} · 版本 ${scope.version} · 已保存 ${scope.characters.toLocaleString()} 字符`,
        "source-reader-scope",
      ),
    );
    if (doc.content.text_kind !== "full_text") metadata.append(el("p", scope.description, "muted"));
    else if (doc.content.kind === "synthetic")
      metadata.append(el("p", "合成测试材料 · 用于工程验证。", "muted"));
    if (evidenceLocation) {
      const location = el("p", evidenceLocation.description, "source-evidence-location");
      location.setAttribute("role", "status");
      location.setAttribute("aria-live", "polite");
      controls.append(location);
    }
    const locate = () => {
      if (!readerCurrent() || !evidenceLocation?.located) return;
      invalidateSearch("已定位证据引文；可重新查找关键词。");
      showSavedText();
      const mark = el("mark", evidenceLocation.quote);
      source.replaceChildren(
        document.createTextNode(sourceIndex.slice(0, evidenceLocation.start)),
        mark,
        document.createTextNode(sourceIndex.slice(evidenceLocation.end)),
      );
      source.focus({ preventScroll: true });
      source.scrollIntoView({ block: "nearest", behavior: "auto" });
      source.scrollTop = Math.max(
        0,
        mark.getBoundingClientRect().top - source.getBoundingClientRect().top - 24,
      );
    };
    if (evidenceLocation?.located) controls.append(action("再次定位这段引文", locate));
    controls.append(
      action("查看材料说明", () => {
        if (!readerCurrent()) return;
        metadata.open = true;
        $("#modal").scrollTop = 0;
        $("#modal-title").tabIndex = -1;
        $("#modal-title").focus({ preventScroll: true });
      }),
    );
    const find = ResearchUX.sourceFind({
      parent: body,
      source,
      text: doc.text,
      query: findText,
      el,
      showSavedText,
      isCurrent: readerCurrent,
    });
    invalidateSearch = find.invalidate;
    body.append(controls, find.toolbar, source);
    if (evidenceLocation?.located) locate();
    else if (findText) find.run();
  };
  const load = async () => {
    if (!readerCurrent()) return;
    const request = ++documentRequest,
      revision = modalRevision;
    const current = () => readerCurrent() && request === documentRequest && revision === modalRevision;
    reader.setAttribute("aria-busy", "true");
    $("#modal-title").textContent = "读取保存的原文…";
    const status = el("p", "正在读取保存材料。不会启动检索或模型请求。", "source-reader-loading");
    status.setAttribute("role", "status");
    reader.replaceChildren(status);
    try {
      const doc = await api(base + "/documents/" + id);
      if (!current()) return;
      if (doc.id !== id || doc.project_id !== project)
        throw new Error("返回材料不属于当前选择，已停止显示。请重新读取或核对来源。");
      render(doc);
    } catch (error) {
      if (!current()) return;
      $("#modal-title").textContent = "原文暂时无法读取";
      const message = el("p", error.message, "source-reader-error");
      message.setAttribute("role", "alert");
      reader.replaceChildren(
        message,
        el("p", "原材料保持不变。可以重试，或关闭后从论文库重新打开。", "muted"),
        action("重新读取材料", load),
      );
    } finally {
      if (current()) reader.setAttribute("aria-busy", "false");
    }
  };
  await load();
}
const pageReadingLabels = {
  text: "已提取文字，排版与语义待核对",
  sparse_text: "文字很少，需检查图像或扫描内容",
  no_text: "未提取到文字",
  extraction_failed: "本页解析失败",
  text_truncated: "本页文字截断",
  not_read_text_limit: "超过文字上限，未解析",
};
function documentCoverageNotice(doc) {
  const notice = ResearchUX.documentCoverage(doc);
  return el("p", notice.text, notice.warning ? "banner" : "muted");
}
function documentIdentityNotice(doc) {
  const notice = ResearchUX.documentIdentity(doc);
  const host = el(
    "section",
    undefined,
    notice.conflict ? "banner warning source-identity-notice" : "source-identity-notice muted",
  );
  host.setAttribute("aria-label", "来源标识核对");
  host.append(el("p", notice.text));
  if (notice.conflict) {
    const details = el("details");
    details.append(el("summary", "查看冲突标识与对应字段"));
    const fields = {
      doi: "DOI 字段",
      arxiv_id: "arXiv 字段",
      external_id: "来源编号",
      url: "原始来源链接",
      full_text_url: "全文链接",
    };
    for (const conflict of notice.check.conflicts || []) {
      for (const [identifier, names] of Object.entries(conflict.identifiers || {})) {
        const row = el("p");
        row.append(
          el("code", identifier),
          el("span", " · " + names.map((name) => fields[name] || name).join("、")),
        );
        details.append(row);
      }
    }
    host.append(
      details,
      el(
        "p",
        "先打开原始来源核对标题、作者和年份。确认材料对应关系后，由有权限成员导入正确来源的新版本；原记录与证据历史保留。",
      ),
    );
  }
  return host;
}
function comparisonSourceNotice(scope, doc, audited) {
  if (!audited) {
    const savedKind = scopeNames[scope.text_kind || doc?.content?.text_kind];
    return (
      (savedKind ? `已保存材料标记为${savedKind}；` : "已保存材料类型未记录；") +
      "历史模型输入范围未知，不能据此还原当时提供的文字，也不能认证全文完整性。"
    );
  }
  if (scope.text_kind === "abstract") return "本次输入来自摘要，不能代替全文核对。";
  if (scope.text_kind === "full_text")
    return "输入范围：标记为全文的保存文字。逐页提取情况可在原文详情查看。";
  if (scope.text_kind === "manual_excerpt") return "本次输入来自摘录，不能代替全文核对。";
  if (scope.text_kind === "readme") return "本次输入来自项目说明，只能作为实现线索，不能代替论文证据。";
  if (scope.text_kind === "synthetic") return "本次输入来自合成材料，仅用于工程验证，不作为真实科研证据。";
  return "模型输入的材料类型未记录；已保存来源文字仍须核对，不能认证全文完整性。";
}
function comparisonMaterialSummary(scope) {
  const compared = scope?.compared_document_count,
    total = scope?.total_document_count;
  if (
    !scope?.selection_scope_complete ||
    !Number.isSafeInteger(compared) ||
    !Number.isSafeInteger(total) ||
    compared < 0 ||
    total < compared
  )
    return `${Number.isSafeInteger(compared) && compared >= 0 ? `已确认比较 ${compared} 份材料版本；` : ""}比较清单的完整范围未记录，总数保持未知。`;
  if (total === 0) return "本轮比较清单为空，尚未形成逐篇比较。";
  return `已比较 ${compared} / ${total} 份清单内的材料版本。`;
}
function savedMaterialHistory(card, op, documentId) {
  const own = new Set(op.comparison_ids || []),
    seen = new Set();
  return (card.comparisons || [])
    .filter((row) => {
      if (
        typeof row.id !== "string" ||
        seen.has(row.id) ||
        own.has(row.id) ||
        row.project_id !== state.project ||
        row.candidate_id !== card.candidate.id ||
        row.document_id !== documentId
      )
        return false;
      seen.add(row.id);
      return true;
    })
    .sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""))
    .reverse();
}
function focusMaterialSection(target) {
  if (!target) return false;
  const tabs = $("#detail > .detail-tabs");
  target.tabIndex = -1;
  target.style.scrollMarginBlockStart = Math.ceil((tabs?.getBoundingClientRect().height || 0) + 24) + "px";
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "start", behavior: "instant" });
  return true;
}
function openSavedMaterialHistory(card, op, documentId, current) {
  if (!current()) return false;
  const latest = savedMaterialHistory(card, op, documentId)[0],
    original = $("#candidate-reading-panel .evidence-visual");
  if (!latest || !original) return false;
  visualState.confirmed = false;
  visualState.evidenceMode = "graph";
  visualState.comparisonId = latest.id;
  visualState.selectedFacet = null;
  const replacement = renderEvidenceVisual(card, op);
  const back = action("返回待比较材料", () => {
    if (current()) focusMaterialSection($("#candidate-comparison-materials"));
  });
  back.className = "secondary compact material-history-return";
  replacement.prepend(back);
  original.replaceWith(replacement);
  return focusMaterialSection(replacement);
}
function renderComparisonMaterialScope(op, card, parent) {
  const scope = op.counter_obligations?.obligations?.pairwise_comparison?.material_scope;
  const box = el("section", undefined, "experiment-step");
  box.id = "candidate-comparison-materials";
  box.tabIndex = -1;
  box.append(el("h4", "本候选的比较清单"), el("p", comparisonMaterialSummary(scope)));
  box.append(el("p", "比较范围：本候选记录的材料版本。原文读取情况与逐项差异可在下方查看。", "muted"));
  const ids = [...new Set((scope?.pending_document_ids || []).filter((id) => typeof id === "string"))];
  if (!ids.length) {
    parent.append(box);
    return;
  }
  const history = new Map(ids.map((id) => [id, savedMaterialHistory(card, op, id)])),
    historicalCount = ids.filter((id) => history.get(id).length > 0).length;
  box.append(el("p", `来源清单待比较 ${ids.length} 份材料。勾选后核对材料版本与本轮预算。`, "banner"));
  const documents = new Map(
    [...(state.documents || []), ...(card.documents || [])].map((doc) => [doc.id, doc]),
  );
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    job = state.job?.id;
  const current = () =>
    state.project === project &&
    state.token === token &&
    state.actorId === actor &&
    sessionRevision === session &&
    workspaceEpoch === epoch &&
    state.card === card &&
    state.card?.candidate.id === op.candidate_id &&
    state.job?.id === job &&
    state.view === "opportunities" &&
    state.detailTab === "evidence";
  const list = el("div"),
    nav = el("nav"),
    range = el("span");
  list.className = "pending-material-list";
  list.setAttribute("aria-label", "待比较材料列表");
  nav.setAttribute("aria-label", "待比较材料分页");
  let page = 0,
    withoutHistory = false;
  const selected = new Set();
  const hiddenSelection = el("p", undefined, "muted material-history-selection");
  hiddenSelection.setAttribute("role", "status");
  hiddenSelection.hidden = true;
  if (historicalCount > 0) {
    const tools = el("div", undefined, "material-history-tools");
    tools.append(el("span", `${historicalCount} 份有历史比较`, "material-history-count"));
    const filter = check(tools, "只看尚无历史比较的材料", "pending-history-filter", false);
    filter.setAttribute("aria-label", "只看尚无历史比较的材料");
    filter.addEventListener("change", () => {
      if (!current()) return;
      withoutHistory = filter.checked;
      page = 0;
      draw();
    });
    box.append(tools);
  }
  const sourceJob = state.job;
  const canSelect =
    scope?.selection_scope_complete &&
    card.can_record_pilot === true &&
    card.candidate.lifecycle === "active" &&
    ["completed", "awaiting_review", "needs_attention", "cancelled"].includes(sourceJob?.status);
  const choose = action("比较已选材料（0）", () => {
    if (current() && selected.size) selectedMaterialComparisonForm(card, sourceJob, [...selected]);
  });
  choose.className = "secondary";
  const clear = action("清除选择", () => {
    if (!current()) return;
    selected.clear();
    draw();
  });
  clear.className = "quiet";
  function updateSelection() {
    choose.textContent = `比较已选材料（${selected.size}）`;
    choose.disabled = !canSelect || selected.size === 0;
    clear.disabled = selected.size === 0;
    const outside = withoutHistory ? [...selected].filter((id) => history.get(id).length > 0).length : 0;
    hiddenSelection.hidden = outside === 0;
    hiddenSelection.textContent = outside ? `已选 ${outside} 份材料在当前筛选之外，确认页仍会列出。` : "";
    if (canSelect)
      list.querySelectorAll("input[type=checkbox]").forEach((input) => {
        input.disabled = !canSelect || (selected.size >= 12 && !selected.has(input.value));
      });
  }
  function pageButton(label, changePage) {
    const button = el("button", label, "secondary");
    button.type = "button";
    button.addEventListener("click", changePage);
    return button;
  }
  const previous = pageButton("上一页", () => {
    if (current() && page > 0) {
      page--;
      draw();
    }
  });
  const next = pageButton("下一页", () => {
    if (current() && (page + 1) * 8 < visibleIds().length) {
      page++;
      draw();
    }
  });
  function visibleIds() {
    return withoutHistory ? ids.filter((id) => history.get(id).length === 0) : ids;
  }
  function draw() {
    list.replaceChildren();
    const start = page * 8,
      visible = visibleIds();
    for (const [offset, id] of visible.slice(start, start + 8).entries()) {
      const doc = documents.get(id);
      const row = el("div", undefined, "experiment-step");
      row.append(el("b", doc?.content?.title || `第 ${start + offset + 1} 份待比较材料`));
      if (history.get(id).length > 0)
        row.append(el("span", `历史比较 ${history.get(id).length} 条`, "badge material-history-badge"));
      if (canSelect) {
        const input = check(row, "选择此材料", "pending-material", selected.has(id));
        input.value = id;
        input.setAttribute("aria-label", "选择待比较材料：" + (doc?.content?.title || id));
        input.addEventListener("change", () => {
          if (!current()) return;
          if (input.checked && selected.size < 12) selected.add(id);
          else selected.delete(id);
          input.checked = selected.has(id);
          updateSelection();
        });
      }
      row.append(
        action("阅读待比较材料", () => {
          if (current()) return openDocument(id);
        }),
      );
      if (history.get(id).length > 0) {
        const inspect = action("查看最近比较", () => {
          if (current()) return openSavedMaterialHistory(card, op, id, current);
        });
        inspect.className = "secondary compact";
        row.append(inspect);
      }
      list.append(row);
    }
    if (!visible.length) list.append(el("p", "当前清单内的材料都有历史比较。关闭筛选可查看记录。", "muted"));
    range.textContent = `待比较材料 ${visible.length ? start + 1 : 0}–${Math.min(start + 8, visible.length)} / ${visible.length}`;
    previous.disabled = page === 0;
    next.disabled = (page + 1) * 8 >= visible.length;
    updateSelection();
  }
  draw();
  box.append(list);
  if (ids.length > 8) {
    nav.append(previous, range, next);
    box.append(nav);
  }
  if (canSelect) {
    const controls = el("div", undefined, "actions");
    controls.append(choose, clear);
    box.append(
      controls,
      hiddenSelection,
      el("small", "每轮最多选择12份。历史比较仅供查阅；确认页会列出所选材料与预算。", "muted"),
    );
  }
  parent.append(box);
}
function renderComparisonReadingScope(op, card, parent) {
  const scopes = op.source_reading_scopes || {};
  const ids = [
    ...new Set([
      ...Object.keys(scopes),
      ...(op.counter_obligations?.obligations?.pairwise_comparison?.compared_document_ids || []),
    ]),
  ];
  if (!ids.length) {
    renderComparisonMaterialScope(op, card, parent);
    return;
  }
  const panel = el("details");
  panel.append(el("summary", `模型实际读取范围（${ids.length} 份材料）`));
  panel.append(el("p", "这里统计逐篇比较实际读取的文字；未提供部分保持未读，可结合原文继续核对。", "muted"));
  for (const id of ids) {
    const scope = scopes[id] || {};
    const doc = card.documents.find((d) => d.id === id) || state.documents.find((d) => d.id === id);
    const entry = el("div", undefined, "experiment-step");
    const audited = scope.source_windows_supplied && typeof scope.provided_text_complete === "boolean";
    entry.append(el("b", doc?.content?.title || id));
    entry.append(
      tag(
        !audited ? "阅读范围未记录" : scope.provided_text_complete ? "全部已保存文字" : "部分已保存文字",
        audited &&
          scope.provided_text_complete &&
          !scope.text_extraction_incomplete &&
          (scope.reading_strategy !== "segmented-saved-text-1" ||
            (scope.validated_text_complete &&
              scope.reading_status === "completed" &&
              !scope.input_outcome_uncertain))
          ? "neutral"
          : "warning",
      ),
    );
    entry.append(el("p", comparisonSourceNotice(scope, doc, audited), "muted"));
    if (audited) {
      entry.append(
        el(
          "p",
          `已保存 ${scope.saved_characters} 字符；提供 ${scope.provided_characters} 字符；未提供 ${scope.unprovided_characters} 字符（按合并后的原文范围去重）。`,
        ),
      );
      entry.append(
        el("pre", (scope.source_window_ranges || []).map((w) => `字符 [${w.start}, ${w.end})`).join("\n")),
      );
    } else {
      entry.append(el("p", "旧记录没有足够的模型输入审计；保留原判断，阅读原文或发起新一轮补证。", "banner"));
    }
    if (scope.text_extraction_incomplete)
      entry.append(el("p", "原文解析存在遗漏或截断，需人工核对未读取内容。", "banner"));
    if (scope.reading_strategy === "segmented-saved-text-1") {
      const status =
        {
          planned: "等待开始",
          reading: "核对中",
          awaiting_assessment: "待综合比较",
          assessment_validated: "比较已返回",
          completed: "比较已保存",
          not_started_budget: "调用上限不足，尚未开始",
          stopped: "已停止，进度保留",
          interrupted: "运行中断，进度保留",
        }[scope.reading_status] || "查看运行记录";
      entry.append(
        el("p", `分段核对 ${scope.validated_part_count} / ${scope.planned_part_count} · ${status}`),
      );
      entry.append(el("small", `引文校验已通过范围：${scope.validated_characters ?? 0} 字符。`, "muted"));
      if (scope.input_outcome_uncertain || scope.assessment_outcome_uncertain)
        entry.append(tag("存在未确认的调用结果", "warning"));
      if (scope.assessment_input_scope)
        entry.append(el("small", "综合比较使用已校验引文与各段记录。", "muted"));
    }
    entry.append(action("阅读该材料", () => openDocument(id)));
    panel.append(entry);
  }
  parent.append(panel);
  renderComparisonMaterialScope(op, card, parent);
}
function currentOpportunity() {
  return ResearchContext.opportunity(state.job, state.card?.candidate.id);
}
function renderCandidateNavigation(parent) {
  const sections = [
    ["direction", "研究问题", "核对限定条件与研究价值"],
    ["evidence", "已有工作与证据", "逐篇比较，再追溯原文"],
    ["experiment", "验证实验", "检查资源与最小验证方案"],
    ["history", "来源与历史", "追溯版本、成员与检索记录"],
  ];
  const tabs = el("nav", undefined, "detail-tabs");
  tabs.setAttribute("aria-label", "候选详情");
  sections.forEach(([key, name, description]) => {
    const button = action(undefined, () => {
      state.detailTab = key;
      renderCard();
      parent.querySelector('.detail-tabs button[aria-current="page"]')?.focus({ preventScroll: true });
      const panel = parent.querySelector("#candidate-reading-panel");
      const navigation = parent.querySelector(".detail-tabs");
      if (panel && navigation) {
        panel.style.scrollMarginBlockStart = Math.ceil(navigation.getBoundingClientRect().height + 24) + "px";
        panel.scrollIntoView({ block: "start", behavior: "instant" });
      }
    });
    button.append(el("span", name), el("small", description));
    button.className = state.detailTab === key ? "active" : "";
    button.setAttribute("aria-label", name);
    button.setAttribute("aria-current", state.detailTab === key ? "page" : "false");
    button.setAttribute("aria-controls", "candidate-reading-panel");
    tabs.append(button);
  });
  tabs.append(action("深入探索 ↗", () => IdeaWorkspace.open(state.card.candidate)));
  tabs.append(action("查看形成过程", () => IdeaJourney.history(state.card.candidate.id)));
  parent.append(tabs);
  return sections.find(([key]) => key === state.detailTab) || sections[3];
}
function renderCard() {
  const read = candidateReadContext();
  if (!state.card || read?.status !== "ready" || read.id !== state.card.candidate.id) return;
  const card = state.card,
    c = card.candidate,
    n = $("#detail"),
    op = currentOpportunity();
  n.replaceChildren();
  const selectionContext = el("div", undefined, "candidate-selection-note candidate-detail-selection");
  selectionContext.id = "candidate-detail-selection";
  selectionContext.setAttribute("role", "status");
  selectionContext.setAttribute("aria-live", "polite");
  n.append(selectionContext);
  renderCandidateSelectionContext();
  const back = action("返回候选列表", focusCandidateList);
  back.classList.add("candidate-return");
  back.setAttribute("aria-controls", "candidate-list");
  n.append(back);
  const header = el("header", undefined, "candidate-reading-header");
  const status = el("div", undefined, "candidate-reading-status");
  status.append(
    tag("正式状态：" + labels[c.novelty]),
    tag(labels[c.review_status]),
    tag({ active: "活动候选", withdrawn: "已撤销", merged: "已合并" }[c.lifecycle] || c.lifecycle),
  );
  header.append(
    el("span", gaps[c.content.gap_type] + " · V" + c.version, "eyebrow"),
    el("h2", c.content.title, "detail-title"),
    status,
    el("h3", "限定主张", "candidate-claim-label"),
    el("p", c.content.claim, "candidate-reading-claim"),
  );
  n.append(header);
  const selectedSection = renderCandidateNavigation(n);
  if (!op) {
    const context = el("div", undefined, "banner neutral");
    context.append(el("p", "当前轮次没有这项候选的分析记录，未借用其他轮次的反证进度。"));
    const related = state.jobs.filter((job) => ResearchContext.opportunity(job, c.id));
    related
      .slice(0, 3)
      .forEach((job) =>
        context.append(action("查看关联调研：" + job.request.question, () => selectInvestigation(job.id))),
      );
    n.append(context);
  }
  if (card.latest_ledger_decision) {
    const decision = card.latest_ledger_decision;
    const summary = el("div", undefined, "banner");
    summary.append(
      el(
        "b",
        {
          acknowledge: "新增材料已处理，保留候选",
          withdraw: "候选已撤销，历史与证据保留",
          merge: "候选已合并，后续工作转到目标卡片",
        }[decision.payload.action],
      ),
      el("p", decision.payload.reason),
    );
    if (card.merge_target)
      summary.append(
        action("前往合并目标：" + card.merge_target.title, () => loadCard(card.merge_target.id)),
      );
    n.append(summary);
  }
  if (card.merged_sources?.length) {
    const merged = el("div", undefined, "banner");
    merged.append(
      el("b", "合并来源与交接记录"),
      el("p", "保留原卡片的主张、比较和证据；原有科学判断不会自动套用到本候选。"),
    );
    card.merged_sources.forEach((source) =>
      merged.append(action("查看合并来源：" + source.title, () => loadCard(source.id))),
    );
    n.append(merged);
  }
  if (card.pending_document_ids?.length) {
    const update = el("div", undefined, "banner");
    update.append(
      el("b", c.lifecycle === "active" ? "新增材料待复核" : "归档时未完成复核的材料"),
      el(
        "p",
        `${card.pending_document_ids.length} 份材料可能影响这张方向卡。系统只标记过期，没有自动改变新颖性判断。`,
      ),
    );
    const additional = el("details");
    additional.append(el("summary", "展开全部待复核材料（" + card.pending_document_ids.length + " 份）"));
    for (const [index, id] of card.pending_document_ids.entries()) {
      const doc = card.documents.find((d) => d.id === id);
      if (doc) {
        const link = action("阅读：" + doc.content.title, () => openDocument(id));
        if (index < 3) update.append(link);
        else additional.append(link);
      }
    }
    if (card.pending_document_ids.length > 3) update.append(additional);
    n.append(update);
  }
  const content = el("section", undefined, "candidate-reading-panel");
  content.id = "candidate-reading-panel";
  content.setAttribute("aria-labelledby", "candidate-reading-title");
  const heading = el("h3", selectedSection[1], "candidate-reading-title");
  heading.id = "candidate-reading-title";
  content.append(heading);
  if (state.detailTab !== "evidence")
    content.append(el("p", selectedSection[2], "candidate-reading-purpose"));
  n.append(content);
  if (state.detailTab === "direction") {
    renderPriority(card, content);
    if (op) {
      if (op.update_suggestion)
        content.append(
          el(
            "p",
            (c.lifecycle === "active" ? "根据本轮比较，建议：" : "归档前的模型建议：") +
              ({
                consider_withdrawal: "核对直接覆盖证据，再考虑撤销或转为复现。",
                narrow_or_reproduce: "缩小主张范围，或明确作为复现研究。",
                seek_more_evidence: "继续补充已有工作证据。",
              }[op.update_suggestion.action] || "独立复核。") +
              " 此建议尚未改变正式状态。",
            "banner",
          ),
        );
      section("候选依据的性质", content);
      content.append(
        tag(
          {
            explicit_limitation: "来源明确报告限制",
            conflicting_results: "研究结论存在冲突",
            bounded_inference: "有限范围内的推测",
            unverified: "尚未说明依据",
          }[op.gap_basis] || "历史记录未区分依据类型",
        ),
        el("p", op.gap_reasoning || "需要补充从原文到候选的推理。"),
      );
      content.append(el("p", "下一步：结合引文上下文完成独立复核。", "muted"));
      section("为什么值得研究", content);
      content.append(el("p", op.why_this_matters || "本轮未记录研究价值理由，需要补充依据。", "claim"));
      section("资源可行性 · 初步评估", content);
      content.append(
        tag(
          { unknown: "尚不能判断", plausible: "初步可行", constrained: "受资源约束" }[op.feasibility] ||
            "尚不能判断",
          "warning",
        ),
        el("p", op.feasibility_reason || "本轮未记录资源可行性理由；不能据此判断可以执行实验。", "claim"),
      );
    }
    const facets = el("div", undefined, "facets");
    Object.entries(c.content.facets).forEach(([k, v]) => {
      const f = el("div", undefined, "facet");
      f.append(el("b", facetNames[k]), el("span", v));
      facets.append(f);
    });
    content.append(facets);
  } else if (state.detailTab === "evidence") {
    const scopeBar = el("div", undefined, "evidence-scope-bar");
    const scopeLabel = el("label", "证据关系范围"),
      scopePicker = el("select");
    scopePicker.id = "evidence-run-scope";
    for (const [value, text] of [
      ["current", "仅当前调研"],
      ["all", "候选全部历史比较"],
    ]) {
      const option = el("option", text);
      option.value = value;
      scopePicker.append(option);
    }
    scopePicker.value = state.evidenceScope || "current";
    scopePicker.addEventListener("change", () => {
      state.evidenceScope = scopePicker.value;
      visualState.comparisonId = null;
      renderCard();
      $("#evidence-run-scope")?.focus({ preventScroll: true });
    });
    scopeLabel.append(scopePicker);
    const visualCard = scopePicker.value === "all" ? card : ResearchContext.comparisonCard(card, state.job);
    scopeBar.append(
      scopeLabel,
      el(
        "span",
        `${visualCard.comparisons.length} 项比较 · ${scopePicker.value === "all" ? "候选累计记录" : "#" + (state.job?.id.slice(0, 8) || "无调研")}`,
        "muted",
      ),
    );
    content.append(scopeBar);
    if (visualCard.comparisons.length) content.append(renderEvidenceVisual(visualCard, op));
    else
      content.append(emptyState("本轮尚无逐篇比较", "可先阅读本轮材料，或切换范围查阅这项候选的历史比较。"));
    if (op?.counter_obligations) {
      renderCounterWorkPlan(op, card, state.job, content);
      section("针对这一候选，反证做到了哪一步", content);
      const titles = {
        targeted_prior_art: "定向检索已有工作",
        backward_references: "追溯参考文献",
        forward_citations: "追踪后续引用",
        implementation_leads: "检索实现来源",
        pairwise_comparison: "逐篇比较",
      };
      const status = {
        not_performed: "尚未执行",
        failed: "未成功",
        partial: "已执行，存在缺口",
        completed_bounded: "本轮限定操作完成",
      };
      content.append(
        makeTable(
          ["检查项", "实际状态", "记录数量"],
          Object.entries(op.counter_obligations.obligations).map(([key, value]) => [
            titles[key] || key,
            status[value.status] || value.status,
            String(value.attempt_count ?? value.compared_document_ids?.length ?? 0),
          ]),
        ),
      );
      content.append(el("p", "这里展示当前候选的反证记录；通用调研引用另行保留。", "muted"));
    }
    if (op) {
      renderCounterRounds(content, op);
      renderComparisonReadingScope(op, card, content);
      if (op.prior_art_leads?.length) {
        section("从来源材料追查的论文题名", content);
        op.prior_art_leads.forEach((lead) => {
          const entry = el("div", undefined, "experiment-step");
          entry.append(
            el("b", lead.title),
            el("p", "追查理由（模型推测，待核验）：" + lead.reason),
            el("blockquote", lead.quote),
            el(
              "small",
              (kindNames[lead.source_kind] || "来源文本") +
                " · 题名出处：字符 [" +
                lead.start +
                ", " +
                lead.end +
                ")；仅为检索线索，须读取论文核验。",
            ),
            action("查看题名出处", () => openDocument(lead.document_id)),
          );
          content.append(entry);
        });
      }
      section("后续反证检索式", content);
      renderCounterFollowupQueries(content, op);
      content.append(
        el(
          "p",
          "反证进度：" +
            (op.counter_status === "review_required"
              ? "待复核，请核对上述实际操作记录"
              : op.counter_status === "pending"
                ? "尚未开始"
                : "正在检查或中断") +
            "。比较数量受本轮设置和预算限制。",
          "muted",
        ),
      );
    }
  } else if (state.detailTab === "experiment") {
    if (c.lifecycle === "active" && card.can_record_pilot === true)
      content.append(action("修订实验方案与资源", () => experimentForm(card)));
    renderResourceAssessment(content, card.experiment_readiness?.resources);
    renderPilots(card, content);
    [
      ["可验证假设", c.content.hypothesis || "尚待明确"],
      ["最小验证实验", c.content.minimum_experiment || "尚待补充基线、数据和指标"],
      ["哪些已有工作会推翻新颖性", c.content.overturning_evidence],
    ].forEach(([t, v]) => {
      const e = el("div", undefined, "experiment-step");
      e.append(el("h3", t), el("p", v));
      content.append(e);
    });
    if (card.experiment_source_evidence?.length)
      renderSelectedDatasetSources(content, card.experiment_source_evidence, card.documents);
    renderExperimentPlan(
      content,
      c.content.experiment_plan,
      card.experiment_readiness,
      c.lifecycle === "active" &&
        card.can_record_pilot === true &&
        typeof experimentFieldEditor === "function"
        ? experimentFieldEditor(card)
        : null,
    );
  } else {
    content.append(
      el(
        "p",
        "正式版本 V" +
          c.version +
          " · " +
          card.documents.length +
          " 份关联材料 · " +
          card.search_attempts.length +
          " 条候选检索记录",
        "muted",
      ),
    );
    if (card.discovery || card.pending_assessment || card.latest_reassessment) {
      const record = el("details", undefined, "reading-record candidate-run-record");
      record.append(el("summary", "调研与累计比较记录"));
      if (card.discovery) {
        const job = card.discovery;
        record.append(
          el("p", "候选来源调研：" + (labels[job.status] || job.status) + " · #" + job.id.slice(0, 8)),
        );
        if (job.error) record.append(el("p", "停止原因：" + (errors[job.error] || job.error)));
      }
      if (card.pending_assessment) {
        const pending = card.pending_assessment;
        record.append(
          el(
            "p",
            "累计自动比较：" +
              (labels[pending.novelty] || pending.novelty) +
              " · " +
              pending.comparison_count +
              " 项 · 待成员复核",
          ),
        );
        if (pending.authors.includes("assistant:codex-source-reading"))
          record.append(el("small", "含助手录入的历史比较"));
      }
      if (card.latest_reassessment) {
        const job = card.latest_reassessment;
        record.append(
          el("p", "最近重评：" + (labels[job.status] || job.status) + " · " + job.created_at.slice(0, 16)),
        );
      }
      content.append(record);
    }
    content.append(renderCandidateTimeline(card));
    renderRunPolicyStops(card, content);
    const raw = el("details");
    raw.append(
      el("summary", "完整候选检索与版本记录"),
      el(
        "pre",
        JSON.stringify(
          { runs: card.runs, attempts: card.search_attempts, model_calls: card.model_calls },
          null,
          2,
        ),
      ),
    );
    content.append(raw);
  }
  renderCandidateActions(card, n);
  if (typeof renderResearchJourney === "function") renderResearchJourney();
  if (typeof updateShushuAssistant === "function") updateShushuAssistant();
}
function renderRunPolicyStops(card, parent) {
  const reasons = {
      external_queries_disabled_for_project: "外部检索许可已关闭，后续检索请求已停止。",
      model_egress_disabled_for_project: "模型资料外发许可已关闭，后续模型请求已停止。",
    },
    stopped = (card.runs || [])
      .filter((run) => run.status === "failed" && Object.hasOwn(reasons, run.blocked_reason))
      .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  if (!stopped.length) return;
  const panel = el("section", undefined, "candidate-run-policy-stops");
  panel.append(el("h3", "已停止外发的定向检索"));
  stopped.slice(0, 5).forEach((run) => {
    panel.append(
      el(
        "h4",
        "任务 " + run.id.slice(0, 8) + " · 候选快照 V" + (run.input_snapshot?.candidate_version ?? "未知"),
      ),
      el("p", reasons[run.blocked_reason]),
    );
  });
  panel.append(
    el(
      "p",
      "此前结果、已发生费用和未知结果的预留均保留。重新开启许可不会自动重启任务；如需继续，先核对当前候选和本轮记录，再明确安排新的检索。",
      "muted",
    ),
  );
  if (stopped.length > 5)
    panel.append(el("p", "这里只列出最近 5 条；其余记录可在下方完整候选检索记录中查看。", "muted"));
  parent.append(panel);
}
function renderCandidateActions(card, parent) {
  const panel = el("section", undefined, "candidate-handoff");
  panel.setAttribute("aria-labelledby", "candidate-handoff-title");
  const heading = el("h3", "继续研究与交接");
  heading.id = "candidate-handoff-title";
  panel.append(heading);
  const active = card.candidate.lifecycle === "active";
  const writable = active && card.can_record_pilot === true;
  const independent = writable && card.can_assess_priority === true;
  if (writable) {
    const research = el("div", undefined, "candidate-task-group");
    research.append(el("h4", "补证与复核"));
    research.append(
      el("p", "先核对已有工作与原文，再补检索或提交逐篇比较；这些操作不自动确认科研新颖性。", "muted"),
    );
    if (!independent)
      research.append(
        el(
          "p",
          "创建者不能独立复核或处理自己的候选状态；请将交接包交给其他有写入权限的课题成员核对。",
          "candidate-permission-note",
        ),
      );
    const primary = el("div", undefined, "actions");
    if (independent) primary.append(action("提交独立复核", reviewForm, false));
    primary.append(action("检索新证据并重评", () => reassessmentForm(card)));
    research.append(primary);
    panel.append(research);
    const advanced = el("details", undefined, "candidate-advanced-actions");
    advanced.append(el("summary", "更多研究操作"));
    advanced.append(
      el("p", "高级协议用于自行指定检索条件；候选状态处理会记录版本与理由，须由独立成员完成。", "muted"),
    );
    const extra = el("div", undefined, "actions");
    extra.append(action("高级反证协议", runForm));
    if (independent) extra.append(action("处理新证据与候选状态", () => ledgerDecisionForm(card)));
    advanced.append(extra);
    panel.append(advanced);
  } else {
    panel.append(
      el(
        "p",
        active
          ? "当前可阅读候选与证据、查看历史并导出；修改和正式复核由有权限的课题成员完成。"
          : "候选已退出活动队列；证据与版本仍可阅读、导出和交接，不再发起新调研或修改状态。",
        "candidate-permission-note",
      ),
    );
  }
  const exports = el("div", undefined, "candidate-export-group");
  exports.append(
    el("h4", "保留与交接"),
    el(
      "p",
      "方向卡（Markdown）用于阅读汇报，账本（JSON）用于结构化核对，交接包（ZIP）保留原文、实验与历史。复核状态见方向卡记录。",
      "muted",
    ),
  );
  const downloads = el("div", undefined, "actions");
  downloads.append(action("导出方向卡片", () => downloadDirectionCard(card)));
  downloads.append(action("导出完整账本 JSON", () => download(card)));
  downloads.append(action("下载科研交接包", () => downloadResearchHandoff(card)));
  exports.append(downloads);
  panel.append(exports);
  parent.append(panel);
}
function selectedMaterialComparisonForm(card, sourceJob, documentIds) {
  if (!requireProjectWrite() || !documentIds.length || documentIds.length > 12) return;
  const candidate = card.candidate,
    base = root(),
    project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch;
  const ids = [...new Set(documentIds)];
  if (
    ids.length !== documentIds.length ||
    sourceJob?.id !== state.job?.id ||
    sourceJob.project_id !== project
  )
    return;
  modal("比较选中的保存材料", (body) => {
    const opening = modalRevision;
    const current = () =>
      project === state.project &&
      token === state.token &&
      actor === state.actorId &&
      session === sessionRevision &&
      epoch === workspaceEpoch &&
      opening === modalRevision &&
      state.card?.candidate.id === candidate.id &&
      state.card?.candidate.version === candidate.version &&
      state.job?.id === sourceJob.id &&
      $("#modal").open &&
      body.contains(form);
    body.append(
      el(
        "p",
        `从任务 #${sourceJob.id.slice(0, 8)} 选择 ${ids.length} 份保存版本。先核对材料，再确认本轮调用和费用上限。`,
        "field-help",
      ),
    );
    const form = el("form");
    body.append(form);
    const reading = selectField(
      form,
      "候选比较的阅读方式",
      "selected-reading",
      {
        focused: "重点片段比较",
        segmented: "逐段核对全部保存文本",
      },
      sourceJob.request?.comparison_reading || "focused",
    );
    const planBox = el("section", undefined, "reading-note");
    planBox.setAttribute("aria-live", "polite");
    form.append(planBox);
    const controls = el("div", undefined, "grid");
    form.append(controls);
    const calls = field(
      controls,
      "本轮模型调用上限",
      "selected-calls",
      String(Math.max(8, ids.length)),
      "number",
    );
    calls.min = "1";
    calls.max = "16";
    const budget = field(controls, "本轮模型费用上限（USD）", "selected-budget", "0.25", "number");
    budget.min = "0.01";
    budget.max = "20";
    budget.step = "0.01";
    const confirm = check(form, "确认这些材料与本轮预算", "selected-confirm", false);
    confirm.required = true;
    let sequence = 0,
      verified = null,
      sending = false;
    const ready = () =>
      current() &&
      !!verified &&
      !confirm.disabled &&
      verified.comparison_reading === reading.value &&
      confirm.checked &&
      !sending &&
      !!state.model?.configured &&
      Number.isInteger(Number(calls.value)) &&
      Number(calls.value) >= verified.minimum_model_calls &&
      Number(calls.value) <= 16 &&
      Number(budget.value) >= 0.01 &&
      Number(budget.value) <= 20;
    const status = el("p", "", "field-help");
    status.setAttribute("role", "status");
    form.append(status);
    const button = submitCandidateTask(form, "开始比较选中材料", candidate, {
      isReady: ready,
      send: async (values) => {
        if (!ready()) {
          const error = new Error("请重新核对材料、调用上限和预算后再提交。");
          error.request_not_sent = true;
          throw error;
        }
        sending = true;
        try {
          return await api(base + "/discoveries", {
            method: "POST",
            body: JSON.stringify({
              question: "比较选定材料与已有候选：" + (candidate.content.title || "当前研究问题"),
              resources: candidate.content.facets.constraints,
              mode: "discover",
              sources: ["local"],
              keywords: [],
              recheck_candidate_id: candidate.id,
              analysis_strategy: "selected_materials",
              comparison_selection: {
                source_job_id: sourceJob.id,
                expected_candidate_version: candidate.version,
                document_ids: ids,
                plan_fingerprint: verified.plan_fingerprint,
              },
              ...(values.get("selected-reading") === "segmented" ? { comparison_reading: "segmented" } : {}),
              max_model_calls: Number(values.get("selected-calls")),
              max_usd: Number(values.get("selected-budget")),
              max_comparisons: ids.length,
              max_papers: Math.max(2, ids.length),
              max_candidates: 1,
              max_rounds: 1,
              max_requests: 1,
              max_full_texts: 0,
              read_full_text: false,
              inspect_repositories: false,
              citation_hops: 0,
              scope_notes: `仅核对任务 #${sourceJob.id} 待比较清单中本次选择的保存版本。`,
            }),
          });
        } finally {
          sending = false;
        }
      },
      readPath: (id) => base + "/discoveries/" + id,
      onRead: async (job, acceptedCurrent) => {
        await refresh({ selectId: job.id });
        if (acceptedCurrent()) changeView("overview");
      },
      acceptedMessage: "选中材料的比较任务已受理，可在当前调研查看进度。",
    });
    function updateReady() {
      button.disabled = !ready();
      status.textContent = !state.model?.configured
        ? "连接课题模型后可开始比较。"
        : verified && Number(calls.value) < verified.minimum_model_calls
          ? `这些材料最少需要 ${verified.minimum_model_calls} 次调用。请减少材料、提高上限或选择重点片段比较。`
          : "";
    }
    const retry = action("重新读取材料计划", () => {
      if (current()) loadPlan();
    });
    retry.className = "quiet";
    form.append(retry);
    async function loadPlan() {
      if (!current() || sending) return;
      const n = ++sequence,
        chosenReading = reading.value;
      verified = null;
      confirm.checked = false;
      confirm.disabled = true;
      updateReady();
      planBox.replaceChildren(el("p", "正在核对保存版本…", "muted"));
      const params = new URLSearchParams({
        source_job_id: sourceJob.id,
        expected_version: String(candidate.version),
        reading: chosenReading,
      });
      ids.forEach((id) => params.append("ids", id));
      try {
        const plan = await api(base + `/candidates/${candidate.id}/comparison-material-plan?` + params);
        if (!current() || n !== sequence) return;
        if (
          plan.status !== "ready" ||
          plan.source_job_id !== sourceJob.id ||
          plan.candidate_id !== candidate.id ||
          plan.candidate_version !== candidate.version ||
          plan.comparison_reading !== chosenReading ||
          !/^[0-9a-f]{64}$/.test(plan.plan_fingerprint) ||
          !Number.isSafeInteger(plan.minimum_model_calls) ||
          plan.minimum_model_calls < ids.length ||
          !Array.isArray(plan.materials) ||
          plan.materials.length !== ids.length ||
          plan.materials.some((m, i) => m.document_id !== ids[i])
        )
          throw new Error("返回的材料计划与本次选择不一致，请重新读取。");
        verified = plan;
        confirm.checked = false;
        confirm.disabled = false;
        planBox.replaceChildren(
          el("h3", `${ids.length} 份材料 · 最少 ${plan.minimum_model_calls} 次模型调用`),
        );
        const list = el("ol");
        plan.materials.forEach((m) => {
          const row = el("li");
          row.append(
            el("b", m.title),
            el(
              "p",
              `${scopeNames[m.text_kind] || m.text_kind} · ${Number(m.saved_characters).toLocaleString()} 字符`,
              "muted",
            ),
          );
          if (m.prior_comparison_count > 0)
            row.append(
              tag(`其它轮次已有 ${m.prior_comparison_count} 条比较，请核对是否仍需本次比较`, "warning"),
            );
          list.append(row);
        });
        planBox.append(
          list,
          el("small", "每段与综合比较分别计次；格式修复和长度重试也计入本轮上限。", "muted"),
        );
      } catch (error) {
        if (!current() || n !== sequence) return;
        verified = null;
        planBox.replaceChildren(el("p", error.message, "banner"));
      }
      if (current() && n === sequence) updateReady();
    }
    reading.addEventListener("change", loadPlan);
    for (const field of [calls, budget])
      field.addEventListener("input", () => {
        confirm.checked = false;
        updateReady();
      });
    confirm.addEventListener("change", updateReady);
    updateReady();
    Promise.resolve().then(loadPlan);
  });
}
function reassessmentForm(card, previousJob = null, scopeDraft = "") {
  if (!requireProjectWrite()) return;
  const candidate = card.candidate,
    base = root();
  modal("检索新证据并重评已有候选", (body) => {
    body.append(
      el(
        "p",
        `使用当前候选 V${candidate.version} 的主张并保存快照。本轮只产生比较与更新建议，正式状态仍由独立成员处理。`,
      ),
    );
    if (previousJob)
      body.append(
        el(
          "p",
          `从任务 #${previousJob.id.slice(0, 8)} 重新安排补证。请核对下方新一轮的来源与预算；原任务、费用和历史记录保留。`,
          "field-help",
        ),
      );
    body.append(el("blockquote", candidate.content.claim));
    const form = el("form");
    body.append(form);
    field(form, "补充资源条件或需核查的新证据", "scope", scopeDraft, "textarea", false);
    check(form, "同时检索 OpenAlex、arXiv 和 GitHub（未选则仅使用课题文献库）", "online", true);
    selectField(
      form,
      "候选比较的阅读方式",
      "comparison-reading",
      {
        focused: "重点片段比较",
        segmented: "逐段核对全部保存文本",
      },
      previousJob?.request?.comparison_reading || "focused",
    );
    const calls = field(
      form,
      "本轮模型调用上限（含分段与综合比较）",
      "model-calls",
      String(previousJob?.request?.max_model_calls || 8),
      "number",
    );
    calls.min = "1";
    calls.max = "16";
    const budget = field(form, "本轮模型费用上限（USD）", "budget", "1", "number");
    budget.min = "0.01";
    budget.max = "20";
    budget.step = "0.01";
    const rounds = field(form, "最多反证轮次（共享本轮预算）", "rounds", "1", "number");
    rounds.min = "1";
    rounds.max = "3";
    body.append(
      el(
        "p",
        "最多32次外部请求、获取2份正文、检查1个仓库、比较3份材料。分段及综合比较共用上方调用和费用上限。",
        "field-help",
      ),
    );
    submitCandidateTask(form, "开始重评", candidate, {
      send: async (values) => {
        const online = !!values.get("online");
        const request = {
          question: "核对已有工作是否覆盖此候选：" + candidate.content.claim,
          resources: candidate.content.facets.constraints,
          scope_notes: values.get("scope"),
          mode: "discover",
          recheck_candidate_id: candidate.id,
          sources: online ? ["local", "openalex", "arxiv", "github"] : ["local"],
          date_from: "1970-01-01",
          date_to: new Date().toISOString().slice(0, 10),
          max_results: 5,
          max_requests: 32,
          max_papers: 6,
          max_candidates: 1,
          max_model_calls: Number(values.get("model-calls")),
          ...(values.get("comparison-reading") === "segmented" ? { comparison_reading: "segmented" } : {}),
          max_usd: Number(values.get("budget")),
          read_full_text: online || values.get("comparison-reading") === "segmented",
          max_full_texts: 2,
          inspect_repositories: online,
          max_repositories: 1,
          citation_hops: online ? 1 : 0,
          max_citation_seeds: 1,
          max_comparisons: 3,
          max_rounds: Number(values.get("rounds")),
        };
        return api(base + "/discoveries", { method: "POST", body: JSON.stringify(request) });
      },
      readPath: (id) => base + "/discoveries/" + id,
      onRead: async (job, current) => {
        await refresh({ selectId: job.id });
        if (current()) changeView("overview");
      },
      acceptedMessage: "重评任务已受理，原候选和证据历史保留。",
    });
  });
}
function ledgerDecisionForm(card) {
  if (!requireProjectWrite()) return;
  const candidate = card.candidate,
    projectId = state.project;
  modal("处理新证据与候选状态", (body) => {
    body.append(
      el(
        "p",
        "由候选创建者以外的成员独立处理。保留、撤销或合并都会留下版本与理由；此操作不等同于确认科学新颖性。",
      ),
    );
    const form = el("form");
    body.append(form);
    selectField(
      form,
      "处理方式",
      "decision",
      { acknowledge: "已复核新增材料，保留候选", withdraw: "撤销候选，保留历史", merge: "合并到已有候选" },
      "acknowledge",
    );
    const targetSnapshot = state.candidates.slice();
    const targets = Object.fromEntries(
      targetSnapshot
        .filter((c) => c.id !== candidate.id && c.lifecycle === "active")
        .map((c) => [c.id, c.content.title]),
    );
    const targetInput = selectField(form, "仅合并时选择目标", "merge_target", {
      "": "选择目标候选",
      ...targets,
    });
    const preview = el("div", undefined, "field-help");
    form.append(preview);
    targetInput.addEventListener("change", () => {
      const target = targetSnapshot.find((c) => c.id === targetInput.value);
      preview.replaceChildren();
      if (target)
        preview.append(
          el("b", "目标 V" + target.version),
          el("p", target.content.claim),
          el("p", "两张卡片都会更新版本。新增来源转入目标的复核队列，科学判断不自动继承。"),
        );
    });
    for (const id of card.pending_document_ids || []) {
      const doc = card.documents.find((d) => d.id === id);
      check(form, "已阅读并判断：" + (doc?.content.title || id), "reviewed_" + id);
    }
    field(form, "处理理由（包含与已有工作的差异或重合）", "reason", "", "textarea");
    submit(form, "记录独立处理决定", async (values) => {
      if (state.project !== projectId) throw new Error("课题已切换，请重新打开方向卡。");
      const actionName = values.get("decision");
      await api(root() + "/candidates/" + candidate.id + "/ledger-decisions", {
        method: "POST",
        body: JSON.stringify({
          expected_version: candidate.version,
          action: actionName,
          reason: values.get("reason"),
          reviewed_document_ids: (card.pending_document_ids || []).filter((id) =>
            values.get("reviewed_" + id),
          ),
          merge_target_id: actionName === "merge" ? values.get("merge_target") : null,
          expected_merge_target_version:
            actionName === "merge"
              ? targetSnapshot.find((c) => c.id === values.get("merge_target"))?.version
              : null,
        }),
      });
      await refresh();
      await loadCard(candidate.id);
      showNotice("已记录处理决定与版本历史。");
    });
  });
}
function experimentFieldLabel(key) {
  const labels = {
    experiment_plan: "结构化实验方案",
    hypothesis: "可验证假设",
    minimum_experiment: "最小验证实验",
    name: "名称",
    definition: "指标定义",
    decision_rule: "判定规则",
    datasets: "数据集",
    baselines: "对照基线",
    intervention: "实验变量",
    controlled_variables: "控制变量",
    metrics: "指标与判定规则",
    repeats: "重复次数",
    seed_policy: "随机种子",
    hardware: "设备",
    resource_reason: "资源匹配依据",
    max_runtime_hours: "运行时间上限",
    steps: "执行步骤",
    stop_rule: "停止条件",
    hypothesis_failure_condition: "假设失败条件",
    source_url: "数据下载入口",
    valid_source_url: "有效的数据链接",
    split: "数据划分",
    sampling: "抽样方法",
    sample_size: "样本数量",
    access_evidence: "数据可访问的来源依据",
    dataset_access_unverified: "数据尚未确认可访问",
    resource_fit_unknown: "资源是否足够尚未确认",
    resource_fit_exceeds_constraints: "方案超出可用资源",
    resource_budget_unknown: "请由成员补充资源需求、可用上限及依据",
    resource_budget_exceeds: "资源数字核对超限，请缩小实验规模或调整资源",
    novelty_and_effectiveness_refutation_not_separated: "需要区分新颖性反证与实验失败条件",
    experiment_outcomes_not_separated: "支持、反对和不确定的判据不能相同",
  };
  if (key.startsWith("inference.")) return inferenceLabels[key.slice(10)] || key;
  const item = key.match(/^(datasets|metrics)\[(\d+)\]\.(.+)$/);
  if (item)
    return `第 ${Number(item[2]) + 1} 项${item[1] === "datasets" ? "数据集" : "指标"}：${labels[item[3]] || item[3]}`;
  const list = key.match(/^(baselines|controlled_variables|steps)\[(\d+)\]$/);
  return list ? `第 ${Number(list[2]) + 1} 项${labels[list[1]]}` : labels[key] || key;
}
function renderExperimentPlan(node, plan, readiness, onEdit = null) {
  section("实验执行清单 · 拟议方案", node);
  if (readiness?.design_review?.message)
    node.append(el("p", readiness.design_review.message, "banner neutral"));
  const status = readiness?.status || "parameters_missing";
  node.append(
    tag(
      {
        parameters_missing: "参数尚未补齐",
        prerequisites_unresolved: "先解决前置条件",
        ready_for_pilot_review: "参数齐备，待审核试跑",
      }[status],
      status === "ready_for_pilot_review" ? "positive" : "warning",
    ),
  );
  if (!plan) {
    node.append(
      el("p", "这张历史方向卡只有文字建议。尚未确定数据规模、运行上限和停止条件，不能当作可执行实验。"),
    );
    return;
  }
  renderExperimentRequirements(node, "仍需补齐的参数", readiness?.missing || [], onEdit);
  renderExperimentRequirements(node, "开始前需要确认", readiness?.blockers || [], onEdit);
  section("结果判读 · 先约定，再试验", node);
  node.append(el("p", "请报告差异、置信区间及样本量，并按相同条件的参考标签核对结果。", "muted"));
  const inference = plan.inference || {};
  node.append(
    makeTable(
      ["实验设计问题", "当前约定"],
      Object.entries(inferenceLabels).map(([key, label]) => [
        label,
        inference[key] || "待补充；当前方案不能据此作出结论",
      ]),
    ),
  );
  node.append(
    makeTable(
      ["数据集", "划分与抽样", "样本量", "访问状态"],
      (plan.datasets || []).map((d) => [
        d.name + " · " + (d.source_url || "链接待核实"),
        (d.split || "待定") + "；" + (d.sampling || "待定"),
        String(d.sample_size ?? "待定"),
        {
          verified_in_sources: "已附来源依据，待核实",
          user_provided: "用户提供",
          unverified: "尚未确认可用",
        }[d.access],
      ]),
    ),
  );
  if (readiness?.design_review?.dataset_reference_check)
    renderDatasetReferences(node, readiness.design_review.dataset_reference_check);
  for (const [title, value] of [
    ["对照基线", (plan.baselines || []).join("；")],
    ["只改变什么", plan.intervention],
    ["保持一致的条件", (plan.controlled_variables || []).join("；")],
    ["重复与随机性", `${plan.repeats ?? "待定"} 次；${plan.seed_policy || "待定"}`],
    ["设备与时间上限", `${plan.hardware || "待定"}；${plan.max_runtime_hours ?? "待定"} 小时`],
    ["资源约束检查", plan.resource_reason],
    ["何时停止试验", plan.stop_rule],
    ["哪些实验结果会否定假设", plan.hypothesis_failure_condition],
  ]) {
    const item = el("div", undefined, "experiment-step");
    item.append(el("h3", title), el("p", value || "待补充"));
    node.append(item);
  }
  node.append(
    makeTable(
      ["指标", "如何计算", "判定规则"],
      (plan.metrics || []).map((m) => [m.name, m.definition, m.decision_rule]),
    ),
  );
  section("按顺序执行", node);
  const steps = el("ol");
  (plan.steps || []).forEach((step) => steps.append(el("li", step)));
  node.append(steps);
  const next = readiness?.missing?.length
    ? `还需补充 ${readiness.missing.length} 项参数，${onEdit ? "可点击上方条目继续填写。" : "请查看上方待补清单。"}`
    : status === "ready_for_pilot_review"
      ? "参数已记录，可安排试跑前复核。"
      : "请先核对上方的执行条件。";
  node.append(el("p", next, "muted"));
}
function renderExperimentRequirements(parent, title, values, onEdit = null) {
  if (!values.length) return;
  const panel = el("section", undefined, "experiment-requirements");
  panel.append(el("h3", `${title} · ${values.length} 项`));
  const list = (items, start) => {
    const node = el("ol");
    node.setAttribute("start", String(start));
    items.forEach((value) => {
      const editable = onEdit && typeof experimentFieldTarget === "function" && experimentFieldTarget(value);
      const item = el("li", editable ? undefined : experimentFieldLabel(value));
      if (editable) item.append(action("补充：" + experimentFieldLabel(value), () => onEdit(value)));
      node.append(item);
    });
    return node;
  };
  panel.append(list(values.slice(0, 3), 1));
  if (values.length > 3) {
    const rest = el("details");
    rest.append(el("summary", `查看其余 ${values.length - 3} 项条件`), list(values.slice(3), 4));
    panel.append(rest);
  }
  parent.append(panel);
}
function renderDatasetReferences(parent, check) {
  const box = el("details");
  box.append(el("summary", "数据来源地址的出处"));
  if (check.status !== "current") {
    box.append(el("p", "地址出处记录来自旧方案，当前版本需要重新核对。", "muted"));
  } else {
    box.append(
      el("p", "只核对地址是否来自本轮输入或材料；未验证链接可访问、数据集身份、许可或实际下载。", "muted"),
    );
    for (const item of check.entries || []) {
      const row = el("div", undefined, "dataset-source-record");
      row.append(el("b", item.name), el("p", item.source_url || "缺少可追溯来源地址，请继续查找。"));
      if (item.basis) {
        row.append(
          el(
            "p",
            {
              metadata: "地址与已保存材料的来源字段一致。",
              source_text: "地址位于本轮提供给模型的原文片段中。",
              provided_brief: "地址来自本轮提交的输入，尚未由来源材料证实。",
            }[item.basis.origin] || "出处类型待核对。",
            "muted",
          ),
        );
        if (item.basis.document_id)
          row.append(action("查看地址出处", () => openDocument(item.basis.document_id)));
      }
      box.append(row);
    }
  }
  parent.append(box);
}
function counterWorkSteps(item, job) {
  const definitions = [
    [
      "targeted_prior_art",
      "定向检索已有工作",
      ["local", "openalex", "arxiv", "semantic_scholar", "web"],
      "核对最相近工作及其同义术语，保留实际检索式和来源缺口。",
    ],
    [
      "backward_references",
      "追溯参考文献",
      ["citation_chain"],
      "从最相近论文向前追溯参考文献，确认早期工作是否已覆盖主张。",
    ],
    [
      "forward_citations",
      "追踪后续引用",
      ["citation_chain"],
      "核对后续引用中的改进、复现与反驳，保留来源的时间边界。",
    ],
    [
      "implementation_leads",
      "检索实现线索",
      ["github", "github_issues", "github_detail"],
      "查阅仓库、版本与公开问题，再回到论文核对科学证据。",
    ],
    [
      "pairwise_comparison",
      "逐篇比较",
      [],
      "在同一篇工作内核对任务、对象、场景、方法、约束与结果，并检查实际读取范围。",
    ],
  ];
  const statuses = {
    not_performed: "尚未执行",
    failed: "未成功",
    partial: "存在缺口",
    completed_bounded: "限定操作已记录",
  };
  const attempts = (job?.attempts || []).filter((a) => a.stage === "counter:" + item.candidate_id);
  return definitions.map(([key, title, sources, instruction]) => {
    const obligation = item.counter_obligations?.obligations?.[key];
    const status = obligation?.status || "not_recorded";
    return {
      key,
      title,
      status,
      label: statuses[status] || "未记录，需核对",
      instruction,
      attempts: attempts.filter(
        (a) =>
          sources.includes(a.source) &&
          (key !== "backward_references" || a.direction === "references") &&
          (key !== "forward_citations" || a.direction === "citations"),
      ),
      pending_document_ids:
        key === "pairwise_comparison"
          ? [...new Set(obligation?.material_scope?.pending_document_ids || [])]
          : [],
      reading_gap_ids:
        key === "pairwise_comparison" ? [...new Set(obligation?.documents_with_reading_gaps || [])] : [],
    };
  });
}
function renderCounterWorkPlan(item, card, job, parent) {
  if (!job?.id || item.candidate_id !== card.candidate.id) return;
  const steps = counterWorkSteps(item, job);
  const pending = steps.filter((step) => step.status !== "completed_bounded");
  const panel = el("details");
  panel.open = pending.length > 0;
  panel.append(el("summary", `下一步反证工作 · ${pending.length} 项待核对`));
  panel.append(el("p", "仅使用当前候选、当前调研的反证记录。操作完成仍须核对原文和科学语义。", "muted"));
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    jobId = job.id,
    version = card.candidate.version;
  const current = () =>
    state.project === project &&
    state.token === token &&
    state.actorId === actor &&
    sessionRevision === session &&
    workspaceEpoch === epoch &&
    state.card === card &&
    state.job === job &&
    state.job?.id === jobId &&
    card.candidate.version === version &&
    state.view === "opportunities" &&
    state.detailTab === "evidence";
  const list = el("ol");
  const documents = new Map(
    [...(state.documents || []), ...(card.documents || [])].map((doc) => [doc.id, doc]),
  );
  for (const step of steps) {
    const row = el("li", undefined, "experiment-step");
    row.append(
      el("b", step.title),
      tag(step.label, step.status === "completed_bounded" ? "" : "warning"),
      el("p", step.instruction),
    );
    if (step.attempts.length) {
      const records = el("details");
      records.append(el("summary", `核对本项实际检索（${step.attempts.length} 条）`));
      step.attempts.forEach((attempt, index) =>
        records.append(auditSearchRow({ attempt, index: index + 1, summary: auditAttemptSummary(attempt) })),
      );
      row.append(records);
    } else if (step.key !== "pairwise_comparison") {
      row.append(el("p", "未找到本候选在此轮的对应检索记录，不能借用其他调研的完成度。", "muted"));
    }
    if (step.key === "pairwise_comparison") {
      const scope = item.counter_obligations?.obligations?.pairwise_comparison?.material_scope;
      row.append(el("p", comparisonMaterialSummary(scope)));
      for (const [kind, ids] of [
        ["阅读下一份待比较材料", step.pending_document_ids],
        ["核对一份读取有缺口的材料", step.reading_gap_ids],
      ]) {
        const id = ids.find((value) => documents.has(value));
        if (id)
          row.append(
            action(kind, () => {
              if (current()) return openDocument(id);
            }),
          );
      }
    }
    list.append(row);
  }
  panel.append(list);
  if (card.candidate.lifecycle === "active" && card.can_record_pilot === true) {
    panel.append(
      action("按这些缺口准备下一轮补证", async () => {
        if (!current() || card.can_record_pilot !== true || card.candidate.lifecycle !== "active") return;
        const opening = modalRevision;
        let full;
        try {
          full = await api(root() + "/discoveries/" + jobId);
        } catch (error) {
          if (current() && modalRevision === opening) throw error;
          return;
        }
        if (
          !current() ||
          modalRevision !== opening ||
          card.can_record_pilot !== true ||
          card.candidate.lifecycle !== "active"
        )
          return;
        if (full?.id !== jobId || full?.project_id !== project) {
          showNotice("返回记录与原任务或课题不一致，请重新读取原任务。", true);
          return;
        }
        if (!Array.isArray(full.calls)) {
          showNotice("调用记录未完整取得，请先核查原任务和费用，暂不准备重复任务。", true);
          return;
        }
        if (
          !["completed", "awaiting_review", "needs_attention", "cancelled"].includes(full.status) ||
          full.calls.some((call) => !["succeeded", "failed", "cancelled"].includes(call?.status))
        ) {
          showNotice("原任务仍在执行或存在未确认调用。请先核查原任务与费用，保留原请求身份。", true);
          return;
        }
        const queries = Array.isArray(item.counter_queries)
          ? item.counter_queries.filter((q) => typeof q === "string" && q.trim())
          : [];
        const draft = [
          "本轮优先核查：",
          ...pending.map((step) => `${step.title}：${step.label}。${step.instruction}`),
          "已记录的后续检索式（仍需核对）：",
          ...(queries.length ? queries : ["原记录未提供，请补充。"]),
          "原调研范围供核对，新一轮不会自动沿用：" +
            (job.request?.date_from || "未知") +
            " — " +
            (job.request?.date_to || "未知"),
        ].join("\n");
        reassessmentForm(card, full, draft);
      }),
    );
    panel.append(
      el("p", "先核查原调用，再打开可编辑草稿；确认来源和预算并提交后才执行，不自动重发。", "muted"),
    );
  }
  parent.append(panel);
}

function renderCounterRounds(node, item) {
  if (!item.counter_rounds?.length) return;
  const queriesRecorded = (round) =>
    Array.isArray(round.queries) &&
    round.queries.every((query) => typeof query === "string" && query.trim().length > 0);
  const stopReasons = {
    single_pass_baseline: "固定查询基线，不追加检索",
    selected_materials: "比较选中的保存版本，不新增检索",
    direct_coverage_found: "已发现单篇直接覆盖的比较，交由成员复核",
    max_rounds_reached: "达到用户设置的轮次上限",
    comparison_limit_reached: "达到全程材料比较上限",
    no_new_comparable_material: "本轮没有新增可比较材料",
    insufficient_calls_for_followup: "剩余调用不足以完成补检索规划与比较",
    no_new_queries: "没有可执行的新检索式",
  };
  node.append(el("h3", "逐轮补检索与停止原因"), el("p", item.candidate.title, "muted"));
  node.append(
    makeTable(
      ["轮次", "实际检索式", "新增比较", "状态"],
      item.counter_rounds.map((r) => [
        String(r.number),
        queriesRecorded(r)
          ? r.queries.join("；") || (r.mode === "saved_materials" ? "继续比较已保存材料" : "使用首轮检索材料")
          : "本轮检索式未记录",
        Array.isArray(r.new_comparison_ids) ? String(r.new_comparison_ids.length) : "未记录",
        { running: "进行中", completed: "本轮操作结束", interrupted: "中断，已保留部分结果" }[r.status] ||
          r.status,
      ]),
    ),
  );
  for (const r of item.counter_rounds) {
    const reason = el("details");
    reason.append(
      el("summary", `第 ${r.number} 轮：为什么执行这些检索`),
      el(
        "p",
        !queriesRecorded(r)
          ? "本轮检索式未完整记录，请结合原始检索记录核对。"
          : r.number === 1
            ? "先使用本次规定的初始材料与检索式进行比较，后续检索由结果和剩余预算决定。"
            : r.rationale,
      ),
    );
    node.append(reason);
    if (r.material_selection?.version_deferrals?.length) {
      const selection = el("details");
      selection.append(el("summary", `第 ${r.number} 轮：版本与疑似重复材料的比较顺序`));
      selection.append(
        el(
          "p",
          "按共同标识归组，标题与作者用于比较排序。材料版本全部保留，有剩余额度时可继续比较。",
          "muted",
        ),
      );
      for (const entry of r.material_selection.version_deferrals) {
        const doc = (state.documents || []).find((d) => d.id === entry.document_id);
        const related = (state.documents || []).find((d) => d.id === entry.related_document_id);
        selection.append(
          el(
            "p",
            `${doc?.content.title || entry.document_id} → ${entry.identity_confirmed ? "已有共同标识" : "标题与作者相同，疑似同一工作"}；优先让出位置给其他线索。关联材料：${related?.content.title || entry.related_document_id}`,
          ),
        );
        selection.append(action("阅读该版本", () => openDocument(entry.document_id)));
      }
      node.append(selection);
    }
  }
  if (item.counter_stop_reason)
    node.append(
      el(
        "p",
        "停止原因：" +
          (stopReasons[item.counter_stop_reason] ||
            errors[item.counter_stop_reason] ||
            item.counter_stop_reason),
        "banner",
      ),
    );
  node.append(el("p", "各轮共享费用、请求、调用和比较上限。停止原因见本轮记录。", "muted"));
}
function renderCounterFollowupQueries(node, item) {
  const queries = item.counter_queries;
  if (!Array.isArray(queries) || !queries.every((q) => typeof q === "string" && q.trim())) {
    node.append(el("p", "本轮后续反证检索式未记录。请核对已有工作与原始运行记录。", "muted"));
    return;
  }
  if (!queries.length) {
    node.append(el("p", "本轮未给出后续反证检索式。", "muted"));
    return;
  }
  queries.forEach((q) => node.append(el("pre", q)));
}
function renderScopeScreening(node, job) {
  const screens = Object.values(job.result.scope_screening || {});
  if (!screens.length) return;
  section("实际执行的范围筛选", node);
  node.append(
    el("p", "规则用于安排已取得论文版本的分析顺序。其余材料保留在文献库，反证检索保持原有范围。", "muted"),
  );
  for (const screen of screens) {
    const box = el("details");
    box.append(
      el(
        "summary",
        `${screen.stage === "discovery" ? "重点分析" : job.request.analysis_strategy === "single_pass_baseline" ? "单轮比较范围（基线）" : "已有工作反证"} · 纳入 ${screen.included_count}，暂不纳入 ${screen.held_aside_count} · ${screen.date_from} — ${screen.date_to}`,
      ),
    );
    const reasons = {
      publication_date_unknown: "发布日期未知",
      outside_date_range: "超出本阶段日期范围",
      required_terms_not_observed: "未出现要求的词或短语",
      excluded_term_observed: "出现明确排除词",
      full_text_required: "尚未取得全文",
    };
    for (const record of screen.records) {
      const row = el("div", undefined, "audit-row");
      row.append(
        el("b", record.title),
        el(
          "p",
          record.decision === "included"
            ? "满足本阶段显式规则"
            : record.reasons.map((r) => reasons[r] || r).join("；"),
        ),
      );
      const hits = [...record.required_hits, ...record.excluded_hits];
      if (hits.length)
        row.append(
          el(
            "p",
            hits
              .map((h) => `${h.field === "title" ? "题名" : "正文"} [${h.start}, ${h.end})：${h.quote}`)
              .join("；"),
            "muted",
          ),
        );
      row.append(action("阅读筛选来源", () => openDocument(record.document_id)));
      box.append(row);
    }
    node.append(box);
  }
}
function renderAnalysisMaterials(node, job) {
  const plan = job.result?.analysis_material_selection;
  if (!plan) return;
  const box = el("details"),
    selected = plan.selected_document_ids || [],
    unselected = plan.unselected_document_ids || [],
    deferrals = plan.version_deferrals || [];
  box.append(el("summary", `本轮分析材料安排 · ${selected.length} 份 / 上限 ${plan.limit} 份`));
  box.append(
    el(
      "p",
      `范围内 ${plan.input_document_count} 份版本按明确标识归组后，共有 ${plan.candidate_count} 份候选材料；${unselected.length} 份未进入本轮分析名额。`,
      "muted",
    ),
  );
  box.append(
    el(
      "p",
      plan.strategy === "distinct_leads_first"
        ? "名额有限时先安排不同书目线索。相似题名与作者只用于调整顺序，不确认同一论文；所有原始版本保留。"
        : "本轮沿用相关性排序；基线、仅收集材料或名额充足时不调整顺序。",
      "muted",
    ),
  );
  const docs = new Map((job.documents || state.documents || []).map((d) => [d.id, d]));
  for (const item of deferrals.slice(0, 6)) {
    const row = el("div", undefined, "audit-row"),
      doc = docs.get(item.document_id);
    row.append(el("b", doc?.content?.title || "一份已保存的材料版本"));
    row.append(
      el(
        "p",
        selected.includes(item.document_id)
          ? "顺序暂后，但仍进入本轮名额。"
          : "顺序暂后，未进入本轮名额；可以继续阅读核对。",
        "muted",
      ),
    );
    row.append(action("阅读此版本", () => openDocument(item.document_id)));
    box.append(row);
  }
  if (deferrals.length > 6)
    box.append(el("p", `另有 ${deferrals.length - 6} 份顺序暂后的版本，完整安排保留在调研记录中。`, "muted"));
  if (plan.reading_scope_protected?.length)
    box.append(
      el(
        "p",
        `${plan.reading_scope_protected.length} 份材料的读取范围不同（如摘要与全文），保留其原排序。`,
        "muted",
      ),
    );
  box.append(el("p", "材料安排与实际阅读分别记录，可查看读取范围和调用记录。", "muted"));
  node.append(box);
}
let auditRecordFilters = { scope: null, query: "", source: "all", status: "all", page: 1 };
function auditAttemptSummary(a) {
  const messages = [
    ["missing_abstract_count", "缺少摘要"],
    ["unknown_date_count", "日期未知"],
    ["undated_documents", "已取得但日期未知"],
    ["invalid_edge_count", "引用关系记录无效"],
    ["not_saved_count", "本批符合日期但未保存"],
  ]
    .filter(([key]) => a.details?.[key])
    .map(([key, label]) => label + " " + a.details[key] + " 条");
  if (a.details?.pagination_error) messages.push("分页标识异常");
  if (a.details?.pagination_unknown) messages.push("来源未确认分页边界");
  if (a.details?.source_incomplete) messages.push("来源返回不完整或超出请求数量");
  if (a.source === "arxiv" && a.details?.adapter_version === "0.3")
    messages.push("旧版 arXiv 检索会改变布尔逻辑或短语，覆盖需重新检索核对；原记录保留");
  else if (LedgerVisualData.hasLegacyLocalQuery(a))
    messages.push("旧版本地检索未按布尔逻辑或短语执行，覆盖需重新检索核对；原记录保留");
  else if (LedgerVisualData.hasLegacySemanticQuery(a))
    messages.push("旧版 Semantic Scholar 将逻辑、短语或连字符直接用于纯文本检索，覆盖需重新核对；原记录保留");
  else if (LedgerVisualData.hasLegacyCoverage(a))
    messages.push("旧版来源记录缺少覆盖审计字段，需重新检索核对");
  if (["invalid_query", "query_rejected"].includes(a.status)) {
    const queryErrors = {
      empty_query: "检索式为空",
      query_too_long: "检索式过长",
      invalid_quote_or_escape: "引号未闭合或使用了不支持的转义",
      too_many_tokens: "检索项过多",
      nesting_limit: "括号嵌套过深",
      unmatched_parenthesis: "括号未配对",
      expected_search_term: "运算符后缺少检索词或括号内为空",
      expected_field_term: "字段后缺少检索词，字段内分组请拆成完整字段表达式",
      unsupported_field: "字段不受支持，日期请在本轮协议中设置",
      empty_phrase: "引号内的短语为空",
      unsupported_operator: "运算符不受支持",
      unsupported_native_operator:
        "请将 + 改写为 AND，将排除词 -word 改写为 AND NOT word；符号作为词项时请加英文引号",
      unsupported_term_syntax: "词项包含不支持的检索语法",
      unsupported_character: "检索式包含不支持的字符",
      unsupported_quote_style: "短语请使用英文双引号",
      unsupported_prefix_term: "前缀匹配只支持不含标点的单词",
      continuation_required: "此接口续页需要上一批返回的游标，页号不能替代游标",
      continuation_context_mismatch: "游标与当前检索式、日期、结果上限或页号不一致",
    };
    messages.push(
      a.status === "invalid_query"
        ? (queryErrors[a.details?.query_error] || "检索式无法解析") + "；本次未发出请求"
        : "arXiv 返回检索错误，请修改检索式后新建检索；此次请求已计入调用数量",
    );
    messages.push(
      a.source === "local"
        ? "本地支持英文引号、括号、AND / OR / ANDNOT 和 AND NOT；字段仅支持 ti:题名与 all:题名或保存正文。普通关键词按原词面规则召回，明确表达式的相邻词按 AND；仅覆盖本课题已保存材料"
        : a.source === "semantic_scholar"
          ? "Semantic Scholar 支持英文引号、括号与 AND / OR / ANDNOT；仅支持 all:题名与摘要，不支持 ti: 等其他来源字段。关键词按相关性召回，明确逻辑使用批量匹配与原生游标；日期仍由本轮协议固定"
          : "支持英文引号、括号及 AND / OR / ANDNOT；排除词可用 AND NOT，字段可用 ti:、abs:、au:、cat:。日期范围由本轮协议固定",
    );
  }
  if (a.details?.text_extraction_incomplete || a.details?.text_truncated)
    messages.push("保存文本存在解析缺口或截断");
  if (LedgerVisualData.hasUnfetchedPage(a)) messages.push("仍有未获取的后续页");
  const gap = a.status !== "succeeded" || messages.length > 0;
  return {
    messages,
    gap,
    label:
      a.status === "succeeded"
        ? gap
          ? "已返回 · 有缺口"
          : "已返回材料"
        : a.details?.request_skipped === "rate_limit_observed_this_job"
          ? "本任务已遇限流，暂停此来源"
          : labels[a.status] || "原记录状态：" + a.status,
  };
}
function auditSearchPage(attempts, filters = {}) {
  const query = String(filters.query || "")
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase();
  const matching = attempts
    .map((attempt, index) => ({ attempt, index: index + 1, summary: auditAttemptSummary(attempt) }))
    .filter(
      ({ attempt, summary }) =>
        (filters.source === "all" || !filters.source || attempt.source === filters.source) &&
        (filters.status === "all" ||
          !filters.status ||
          (filters.status === "gaps" ? summary.gap : !summary.gap)) &&
        (!query ||
          [attempt.query, attempt.source].join(" ").normalize("NFKC").toLocaleLowerCase().includes(query)),
    );
  const pages = Math.max(1, Math.ceil(matching.length / 20)),
    page = Math.min(pages, Math.max(1, Number.isInteger(filters.page) ? filters.page : 1)),
    start = (page - 1) * 20;
  return {
    items: matching.slice(start, start + 20),
    total: matching.length,
    scopeTotal: attempts.length,
    pages,
    page,
    start,
    end: Math.min(start + 20, matching.length),
  };
}
function auditSearchRow({ attempt: a, index, summary }) {
  const row = el("article", undefined, "audit-record"),
    head = el("div", undefined, "audit-record-head");
  head.append(
    el("span", String(index).padStart(2, "0"), "audit-record-index"),
    el("strong", a.source),
    tag(summary.label, summary.gap ? "warning" : ""),
  );
  row.append(
    head,
    el("h3", a.query || "检索式未记录"),
    el(
      "p",
      (a.date_from || "起始日期未记录") +
        " — " +
        (a.date_to || "截止日期未记录") +
        " · " +
        (a.at ? a.at.slice(0, 19) + " UTC" : "执行时间未记录") +
        " · " +
        (Array.isArray(a.document_ids) ? a.document_ids.length + " 份材料版本" : "材料数量未记录"),
      "audit-record-meta",
    ),
  );
  if (summary.messages.length)
    row.append(el("p", summary.messages.join("；") + "。未取得项标记为待补充。", "audit-record-gap"));
  const sentQuery = a.source === "arxiv" && a.details?.parameters?.search_query;
  if (typeof sentQuery === "string" && sentQuery) {
    const request = el("details");
    request.append(el("summary", "实际请求检索式（含日期范围）"), el("p", sentQuery, "audit-record-meta"));
    row.append(request);
  }
  if (a.source === "semantic_scholar" && typeof a.details?.compiled_query === "string") {
    const interpretation = el("details");
    interpretation.append(
      el("summary", "Semantic Scholar 实际检索式与分页"),
      el("p", a.details.compiled_query, "audit-record-meta"),
      el(
        "p",
        a.details.search_mode === "bulk_boolean"
          ? "使用批量接口按题名与摘要匹配，英文词干化；按 paperId 顺序返回，不按相关性排名。每批最多1000条，本轮保存上限之外的材料仍记为缺口。"
          : "使用纯文本相关性接口；连字符按来源规则转为空格，不按布尔命令或严格短语执行。",
        "audit-record-meta",
      ),
      el("p", "来源总数为估计值，实际返回数量见检索记录。", "audit-record-meta"),
    );
    if (a.details?.query_input_kind === "research_question")
      interpretation.append(
        el("p", "本轮仅填写研究问题，按关键词召回；问题中的连词和引号不作为检索命令。", "audit-record-meta"),
      );
    row.append(interpretation);
  }
  if (a.source === "local" && typeof a.details?.compiled_query === "string") {
    const interpretation = el("details");
    interpretation.append(
      el("summary", "本地匹配式与检索范围"),
      el("p", a.details.compiled_query, "audit-record-meta"),
      el(
        "p",
        "先按表达式筛选，再按相关性排序；仅检索本课题已保存的题名与正文，日期沿用本轮协议。未保存的全文和语义近似内容可能漏检。",
        "audit-record-meta",
      ),
    );
    row.append(interpretation);
  }
  if (a.source === "local" && a.details?.query_input_kind === "research_question")
    row.append(
      el(
        "p",
        "本轮未填写检索词，使用研究问题进行关键词召回；问题中的 and、or 等不作为布尔命令。需要逻辑条件时，请在检索词中明确填写检索式。",
        "audit-record-meta",
      ),
    );
  if (a.source === "citation_chain") {
    const stop = a.details?.citation_stop_reason,
      names = {
        end_of_results: "接口已到末页",
        page_limit: "达到所设页数上限",
        invalid_continuation: "分页标识异常",
        budget_exhausted: "整轮请求预算已用完",
        rate_limited: "来源限流",
      };
    row.append(
      el(
        "p",
        "第 " +
          (a.page || 1) +
          " 页 · 引用第 " +
          (a.hop || 1) +
          " 层" +
          (a.details?.pagination_followed_by_attempt_index != null ? " · 下一页已成功获取" : "") +
          (stop ? " · 停止原因：" + (names[stop] || labels[stop] || stop) : ""),
        "audit-record-meta",
      ),
    );
  }
  return row;
}
function renderAuditSearch(n, job) {
  const scope = catalogScope() + ":" + job.id;
  if (auditRecordFilters.scope !== scope)
    auditRecordFilters = { scope, query: "", source: "all", status: "all", page: 1 };
  const controls = el("div", undefined, "audit-record-controls"),
    query = el("input"),
    source = el("select"),
    status = el("select"),
    content = el("div");
  controls.setAttribute("role", "search");
  controls.setAttribute("aria-label", "筛选已载入检索记录");
  const field = (name, id, input) => {
    const wrap = el("label", name);
    input.id = id;
    wrap.htmlFor = id;
    wrap.append(input);
    controls.append(wrap);
  };
  query.type = "search";
  query.maxLength = 200;
  query.value = auditRecordFilters.query;
  query.placeholder = "检索式或来源";
  field("查找记录", "audit-record-query", query);
  for (const name of ["all", ...new Set(job.attempts.map((a) => a.source))]) {
    const option = el("option", name === "all" ? "所有已记录来源" : name);
    option.value = name;
    source.append(option);
  }
  source.value = auditRecordFilters.source;
  field("来源", "audit-record-source", source);
  for (const [key, name] of [
    ["all", "全部记录"],
    ["gaps", "失败或存在缺口"],
    ["returned", "已返回且无已记录缺口"],
  ]) {
    const option = el("option", name);
    option.value = key;
    status.append(option);
  }
  status.value = auditRecordFilters.status;
  field("记录状态", "audit-record-status", status);
  n.append(
    el("p", "筛选范围：本轮已载入记录。全文状态与后续检索入口见材料详情。", "muted"),
    controls,
    content,
  );
  const current = () => scope === catalogScope() + ":" + state.job?.id && n.isConnected;
  const draw = (page = auditRecordFilters.page, focus = false) => {
    if (!current()) return;
    auditRecordFilters = {
      ...auditRecordFilters,
      query: query.value,
      source: source.value,
      status: status.value,
      page,
    };
    const data = auditSearchPage(job.attempts, auditRecordFilters);
    auditRecordFilters.page = data.page;
    const count = el(
      "p",
      `匹配 ${data.total} / ${data.scopeTotal} 条已载入检索记录` +
        (data.total ? ` · 显示 ${data.start + 1}–${data.end}` : ""),
      "audit-record-count",
    );
    count.id = "audit-record-count";
    count.tabIndex = -1;
    count.setAttribute("role", "status");
    content.replaceChildren(count);
    if (data.pages > 1) {
      const nav = el("nav", undefined, "audit-record-pagination"),
        previous = action("上一页", () => draw(data.page - 1, true)),
        next = action("下一页", () => draw(data.page + 1, true));
      nav.setAttribute("aria-label", "检索记录分页");
      previous.disabled = data.page === 1;
      next.disabled = data.page === data.pages;
      nav.append(previous, el("span", `第 ${data.page} / ${data.pages} 页`), next);
      content.append(nav);
    }
    data.items.forEach((entry) => content.append(auditSearchRow(entry)));
    if (!data.items.length)
      content.append(
        emptyState(
          data.scopeTotal ? "没有匹配的检索记录" : "本轮尚无检索记录",
          "当前条件下暂无记录。可清除筛选或调整本轮检索范围。",
        ),
      );
    if (focus) {
      count.focus({ preventScroll: true });
      count.scrollIntoView({ block: "nearest", behavior: "instant" });
    }
  };
  controls.append(
    action("清除记录筛选", () => {
      if (!current()) return;
      query.value = "";
      source.value = "all";
      status.value = "all";
      draw(1);
      query.focus({ preventScroll: true });
    }),
  );
  query.addEventListener("input", () => draw(1));
  source.addEventListener("change", () => draw(1));
  status.addEventListener("change", () => draw(1));
  draw();
}
function auditMoney(value, digits = 4) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? "$" + value.toFixed(digits)
    : "未记录";
}
function renderExecutionContract(job, target) {
  const contract = job.result?.execution_contract;
  const check = job.result?.execution_contract_check;
  const invalid = job.execution_contract_status === "invalid" || check?.status === "invalid";
  const detail = el("details", undefined, "entry");
  detail.append(el("summary", contract ? "本轮执行条件与版本" : "旧记录的执行条件未留档"));
  if (!contract) {
    detail.append(
      el("p", "这轮旧记录没有任务级执行配置快照。原始材料和调用记录保留，系统没有补写当时的配置。", "muted"),
    );
    target.append(detail);
    return;
  }
  const names = {
    request_schema_version: "输入格式",
    protocol_version: "执行协议",
    code_fingerprint: "程序版本",
    model_config_fingerprint: "模型、服务地址或估算价格",
    prompt_version: "分析提示版本",
    source_policy_version: "检索策略或来源接入能力",
    input_fingerprint: "本轮问题与条件",
    execution_contract: "执行条件记录",
  };
  if (invalid || check?.status === "changed") {
    detail.open = true;
    detail.append(
      el(
        "p",
        "已暂停外发，请先核对变化项目：" +
          (check?.changed || ["execution_contract"]).map((name) => names[name] || "未识别项目").join("、"),
        "banner",
      ),
      el("p", "检查配置后，通过“调整后重新调研”建立新一轮。原任务、已取得材料和费用记录保留。"),
    );
  }
  detail.append(
    el(
      "p",
      invalid
        ? "执行条件记录未通过校验，无法据此确认当时配置。请保留原始记录并核查。"
        : contract.basis === "claim_legacy"
          ? "旧排队任务在首次领取时记录执行条件；没有声称入队时已固定。"
          : "执行条件在本轮入队时记录，领取时检查变化。密钥不写入此记录。",
      "muted",
    ),
    el("p", "记录时间：" + (contract.recorded_at || "未记录"), "muted"),
    el("p", "文献版本关联本轮取得的材料，检索参数和处理状态见对应记录。", "muted"),
    action("下载本轮执行条件", () =>
      downloadObject(
        {
          discovery_id: job.id,
          contract,
          check: check || null,
          document_version_ids: job.execution_document_version_ids || job.result.document_ids || [],
        },
        "execution-conditions.json",
      ),
    ),
  );
  if (!invalid && contract.public_configuration?.model?.model) {
    const model = contract.public_configuration.model;
    detail.append(
      el("p", "模型：" + model.model + "；服务：" + model.endpoint),
      el(
        "p",
        "入队时估算单价（USD / 百万 token）：输入 " +
          model.input_price +
          "，输出 " +
          model.output_price +
          "。实际用量与费用见调用账本。",
        "muted",
      ),
    );
  }
  target.append(detail);
}
function renderAudit() {
  const n = $("#audit-content"),
    j = state.job;
  const scope = catalogScope() + ":" + j?.id;
  const active =
    n.dataset.scope === scope && n.contains(document.activeElement) ? document.activeElement : null;
  const focused = active?.id,
    selection = active?.selectionStart;
  n.dataset.scope = scope;
  n.replaceChildren();
  if (!j) {
    n.append(emptyState("还没有调研运行", "历史候选审计在其“来源与历史”中保留。"));
    return;
  }
  if (![j.calls, j.attempts, j.events].every(Array.isArray)) {
    n.append(
      emptyState("运行明细尚未载入", "尚未载入不表示本轮没有调用或检索。请读取保存的运行记录。"),
      action("读取运行明细", () => refresh().then(renderAudit)),
    );
    return;
  }
  const nav = el("nav", undefined, "audit-section-nav"),
    sections = new Map();
  nav.setAttribute("aria-label", "运行记录章节");
  for (const [id, label] of [
    ["overview", "运行概览"],
    ["search", "检索记录"],
    ["model", "模型调用"],
    ["scope", "反证与范围"],
    ["protocol", "协议与事件"],
  ]) {
    const panel = el("section", undefined, "audit-section"),
      heading = el("h2", label, "audit-section-title");
    panel.id = "audit-" + id;
    heading.id = "audit-heading-" + id;
    heading.tabIndex = -1;
    panel.setAttribute("aria-labelledby", heading.id);
    panel.append(heading);
    sections.set(id, panel);
    const button = action(label, () => {
      heading.style.scrollMarginTop = nav.getBoundingClientRect().height + 20 + "px";
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: "start", behavior: "instant" });
      nav.querySelectorAll("button").forEach((b) => b.removeAttribute("aria-current"));
      button.setAttribute("aria-current", "location");
    });
    button.id = "audit-nav-" + id;
    button.setAttribute("aria-controls", panel.id);
    nav.append(button);
  }
  n.append(nav, ...sections.values());
  const intro = sections.get("overview"),
    title = el("div", undefined, "audit-overview-head");
  title.append(el("h3", j.request.question), tag(labels[j.status] || j.status));
  intro.append(title);
  if (j.request.analysis_strategy === "single_pass_baseline")
    intro.append(
      el(
        "p",
        "评测基线：固定查询后进行单轮材料比较，未执行专门反证检索。不能将此运行当作完整反证流程。",
        "banner",
      ),
    );
  if (j.request.analysis_strategy === "selected_materials")
    intro.append(
      el(
        "p",
        `本轮仅比较已选材料。来源任务 #${j.request.comparison_selection.source_job_id.slice(0, 8)} 的检索与覆盖记录保持原样。`,
        "field-help",
      ),
    );
  const metrics = el("div", undefined, "audit-overview-metrics");
  for (const [name, value, note] of [
    ["本轮账本占用", auditMoney(j.reserved_usd), "含已记账费用与未确认预留"],
    ["费用上限", auditMoney(j.request.max_usd, 2), "本轮模型预占预算"],
    ["检索记录", String(j.attempts.length), "本轮已保存的检索尝试"],
    ["模型调用记录", String(j.calls.length), "查看调用结果与处理状态"],
  ]) {
    const metric = el("div", undefined, "audit-overview-metric");
    metric.append(el("span", name), el("strong", value), el("small", note));
    metrics.append(metric);
  }
  intro.append(
    metrics,
    el("p", "费用待确认或结果未知的调用仍保留预占额度。候选复核进度单独记录。", "muted"),
    action("查看本轮质量与覆盖报告", () => showQualityReport(j)),
  );
  if (j.error) intro.append(el("p", errors[j.error] || j.error, "banner"));
  renderExecutionContract(j, intro);
  renderAuditSearch(sections.get("search"), j);
  {
    const n = sections.get("model");
    if (!j.calls.length) n.append(el("p", "本轮未调用应用模型。", "muted"));
    j.calls.forEach((c) => {
      const e = el("div", undefined, "entry");
      const summary = LedgerCallHistory.sourceSummary(c);
      e.append(
        el("strong", summary.heading),
        el("p", summary.status + " · 预留 " + summary.reserved + " · 报告费用 " + summary.actual, "muted"),
      );
      if (c.response_diagnostic) {
        const d = c.response_diagnostic;
        const labels = {
          received: "已保存返回内容，尚未完成格式校验",
          schema_valid: "格式通过；证据有效性另行核验",
          schema_repaired: "经过格式修正；证据有效性另行核验",
          schema_invalid: "格式校验失败",
          incomplete: "模型输出未完整结束",
          invalid_envelope: "服务未返回文本内容",
        };
        const diagnostic = el("details");
        diagnostic.append(
          el("summary", "查看模型输出诊断 · " + (labels[d.validation] || "状态未识别")),
          el(
            "p",
            "用于定位运行故障，不作为论文证据。仅课题成员可查看。" +
              (d.redacted ? " 已遮盖当前模型凭据。" : "") +
              (d.truncated
                ? " 内容过长，仅保存开头和结尾，中间省略 " + d.omitted_characters + " 个字符。"
                : ""),
            "muted",
          ),
          action("下载本次诊断", () =>
            downloadObject(
              { stage: c.stage, request_sha256: c.request_sha256, ...d },
              "model-diagnostic.json",
            ),
          ),
          el("pre", d.text ?? "未返回可记录的文本"),
        );
        if (d.truncated)
          diagnostic.append(el("p", "以下为保存的结尾，中间内容已省略。", "muted"), el("pre", d.text_tail));
        if (d.errors?.length) diagnostic.append(el("pre", JSON.stringify(d.errors, null, 2)));
        e.append(diagnostic);
      } else {
        e.append(el("p", "本次调用没有保存返回文本，无法还原其格式问题。", "muted"));
      }
      n.append(e);
    });
  }
  {
    const n = sections.get("scope");
    renderScopeScreening(n, j);
    renderAnalysisMaterials(n, j);
    for (const item of j.result.opportunities || []) renderCounterRounds(n, item);
    if (j.result.scope) {
      section("模型建议的研究分支 · 不作为自动排除规则", n);
      n.append(el("p", j.result.scope.interpretation));
      n.append(
        makeTable(
          ["研究分支", "建议纳入条件", "建议排除条件", "检索式", "执行记录"],
          j.result.scope.branches.map((b) => [
            b.question,
            b.inclusion,
            b.exclusion,
            b.query,
            j.attempts.some((a) => a.query.trim().toLowerCase() === b.query.trim().toLowerCase())
              ? "存在实际查询记录"
              : "仅规划，尚未执行",
          ]),
        ),
      );
      for (const [title, values] of [
        ["采用的假设", j.result.scope.assumptions],
        ["仍需澄清", j.result.scope.unresolved_questions],
      ]) {
        if (values?.length) {
          section(title, n);
          const list = el("ul");
          values.forEach((v) => list.append(el("li", v)));
          n.append(list);
        }
      }
    }

    if (n.children.length === 1)
      n.append(el("p", "本轮尚未记录范围分析或补检索轮次。不能据此认为没有已有工作。", "muted"));
  }
  {
    const n = sections.get("protocol");
    const detail = el("details");
    detail.append(
      el("summary", "完整运行协议与事件"),
      el("pre", JSON.stringify({ request: j.request, events: j.events, attempts: j.attempts }, null, 2)),
    );
    n.append(detail);
  }
  if (focused && state.view === "audit" && !$("#modal").open) {
    const restored = n.querySelector("#" + focused);
    restored?.focus({ preventScroll: true });
    if (selection != null && restored?.type === "search") restored.setSelectionRange(selection, selection);
  }
}
let qualityReadRequest = 0;
async function showQualityReport(job) {
  const request = ++qualityReadRequest,
    project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    base = root();
  let body;
  modal("读取本轮质量与覆盖报告", (node) => {
    body = node;
  });
  const opening = modalRevision;
  const current = () =>
    request === qualityReadRequest &&
    project === state.project &&
    token === state.token &&
    actor === state.actorId &&
    session === sessionRevision &&
    epoch === workspaceEpoch &&
    opening === modalRevision &&
    $("#modal").open &&
    state.job?.id === job.id &&
    body.isConnected;
  const load = async () => {
    if (!current()) return;
    $("#modal-title").textContent = "读取本轮质量与覆盖报告";
    const loading = el("p", "正在读取保存的质量报告，不会补检索或调用模型。", "quality-read-status");
    loading.setAttribute("role", "status");
    body.replaceChildren(loading);
    try {
      const report = await api(base + "/discoveries/" + job.id + "/quality");
      if (!current()) return;
      if (
        report?.job_id !== job.id ||
        report.schema_version !== 1 ||
        !report.metrics ||
        !Array.isArray(report.sources) ||
        !Array.isArray(report.candidates) ||
        !Array.isArray(report.invalid_references) ||
        !report.materials
      )
        throw new Error("返回报告不属于当前调研，或记录结构不完整。已停止显示，请重新读取。");
      $("#modal-title").textContent = "本轮质量与覆盖报告";
      body.replaceChildren();
      renderQualityReport(report, job, body, current);
    } catch (error) {
      if (!current()) return;
      $("#modal-title").textContent = "质量报告暂时无法读取";
      const message = el("p", error.message, "form-error");
      message.setAttribute("role", "alert");
      body.replaceChildren(
        message,
        el("p", "原运行与费用记录保持不变。重新读取只查询保存的报告，不补检索或重发模型。", "muted"),
        action("重新读取质量报告", load),
      );
    }
  };
  await load();
}
function renderQualityReport(report, job, body, isCurrent) {
  body.append(el("p", "指标统计记录与执行情况；缺少分母时显示“未适用”。"));
  const names = {
    source_execution: "已选来源执行率",
    countersearch_completion: "候选反证义务完成率",
    evidence_traceability: "证据可追溯率",
    card_parameter_completeness: "方向卡参数完整率",
    material_version_consolidation: "材料版本归并比例",
    candidate_exact_deduplication: "候选精确去重比例",
    hidden_prior_art_detection: "隐藏已有工作发现率",
    research_map_traceability: "演进与代表工作记录可追溯率",
  };
  const missing = {
    not_applicable: "无适用对象",
    not_recorded: "本轮未记录",
    requires_labeled_evaluation: "需要标注测试集",
  };
  body.append(
    makeTable(
      ["检查项", "结果 / 分子与分母", "计算范围与限制"],
      Object.entries(report.metrics).map(([key, value]) => [
        names[key] || key,
        value.ratio == null
          ? missing[value.status] || "尚不可计算"
          : `${(100 * value.ratio).toFixed(1)}%（${value.numerator}/${value.denominator}）`,
        value.definition,
      ]),
    ),
  );
  if (report.research_map?.status === "available") {
    const map = report.research_map;
    section("研究版图记录", body);
    body.append(
      el(
        "p",
        `${map.relation_count} 条关系、${map.representative_count} 项代表工作；${map.rejected_relation_count + map.rejected_representative_count} 项提议未通过入账校验，${map.invalid_record_count} 项已入账记录当前校验失败。全部语义仍待独立阅读判断。`,
      ),
    );
    body.append(
      action("去核对演进关系", async () => {
        if (!isCurrent()) return;
        $("#modal").close();
        if (!(await selectInvestigation(job.id))) return;
        visualState.atlasMode = "evolution";
        changeView("atlas");
      }),
    );
  }
  section("各来源实际状态", body);
  const statuses = {
    not_performed: "未执行",
    failed: "未成功",
    partial: "存在缺口",
    completed_bounded: "本轮限定操作完成",
  };
  body.append(
    makeTable(
      ["来源", "状态", "成功 / 尝试", "有缺口的尝试"],
      report.sources.map((s) => [
        s.source,
        statuses[s.status] || s.status,
        `${s.successful}/${s.attempt_count}`,
        String(s.gap_count),
      ]),
    ),
  );
  body.append(
    el(
      "p",
      `${report.materials.versions} 个材料版本；${report.materials.scientific_work_groups} 个按标识归并的论文/报告组。`,
    ),
  );
  if (report.materials.suspected_work_duplicates?.length) {
    section("疑似同一工作的不同出版版本", body);
    body.append(
      el(
        "p",
        "以下标题与作者顺序相同，但缺少共同标识；自动分组仍保留为不同组。成员复核若存在，会在下方单独展示。比较次数不能直接当作独立已有工作的数量。",
        "banner",
      ),
    );
    for (const group of report.materials.suspected_work_duplicates) {
      body.append(el("h3", group.title));
      for (const id of group.document_ids) {
        const doc = (state.documents || []).find((d) => d.id === id);
        body.append(
          action(
            `阅读${doc?.content.text_kind === "full_text" ? "全文" : "摘要"}版本 · ${doc?.content.arxiv_id || doc?.content.doi || doc?.version || id}`,
            () => {
              if (isCurrent()) return openDocument(id);
            },
          ),
        );
      }
    }
  }
  if (report.materials.reviewed_version_relations?.length) {
    section("本轮冻结的成员版本核对", body);
    body.append(
      el(
        "p",
        "以下为调研入队时的记录。" +
          (report.materials.reviewed_relation_policy === "collection_only"
            ? "本轮仅收集文献，未应用比较排序。"
            : report.materials.reviewed_relation_policy === "not_used_baseline"
              ? "本轮为固定查询基线，未应用成员关系排序。"
              : "反证流程可据此调整明确版本对的比较排序。") +
          "不会改变自动标识分组或认证科学结论。",
        "muted",
      ),
    );
    report.materials.reviewed_version_relations.forEach((r) => body.append(relationSummary(r)));
  }
  if (report.materials.reading_coverage?.length) {
    section("论文原文读取范围", body);
    body.append(el("p", "逐页检查提取文本、图表与扫描页；需补充的页面会单独标记。", "muted"));
    body.append(
      makeTable(
        ["材料", "解析检查", "需核对页", "操作"],
        report.materials.reading_coverage.map((r) => [
          r.title,
          r.text_extraction_incomplete
            ? "存在解析缺口"
            : r.parser_check === "not_recorded"
              ? "未记录检查"
              : "未发现已检测的缺口，完整性未验证",
          r.pages_requiring_review?.join("、") || "未标记；不保证全部内容可读",
          action("查看原文读取范围", () => {
            if (isCurrent()) return openDocument(r.document_id);
          }),
        ]),
      ),
    );
  }
  if (report.invalid_references.length)
    body.append(el("p", "发现不可完整追溯的引用，应先检查原文及材料版本。", "banner"));
  if (report.candidates.length) {
    section("优先补齐哪些缺口", body);
    const obligations = {
      targeted_prior_art: "定向检索",
      backward_references: "参考文献追溯",
      forward_citations: "后续引用追踪",
      implementation_leads: "实现线索",
      pairwise_comparison: "逐篇比较",
    };
    for (const candidate of report.candidates) {
      const item = job.result.opportunities.find((o) => o.candidate_id === candidate.candidate_id);
      const panel = el("div", undefined, "experiment-step");
      const title = (state.candidates || []).find((c) => c.id === candidate.candidate_id)?.content?.title;
      panel.append(el("b", item?.candidate?.title || title || candidate.candidate_id));
      const gaps = Object.entries(candidate.counter_obligations.obligations)
        .filter(([, v]) => v.status !== "completed_bounded")
        .map(([k, v]) => `${obligations[k]}：${statuses[v.status] || v.status}`);
      panel.append(el("p", gaps.length ? gaps.join("；") : "本轮限定反证义务已完成，仍须核对科学语义。"));
      panel.append(
        el(
          "p",
          comparisonMaterialSummary(
            candidate.counter_obligations.obligations.pairwise_comparison?.material_scope,
          ),
        ),
      );
      const missing = candidate.experiment_readiness.missing.map(experimentFieldLabel);
      panel.append(
        el(
          "p",
          missing.length
            ? "实验参数待补充：" + missing.join("、")
            : "实验参数齐备，仍须核实数据和资源是否可用。",
        ),
      );
      if (candidate.experiment_readiness.blockers.length)
        panel.append(
          el(
            "p",
            "前置条件：" + candidate.experiment_readiness.blockers.map(experimentFieldLabel).join("；"),
          ),
        );
      panel.append(
        action("打开这张方向卡", async () => {
          if (!isCurrent()) return;
          $("#modal").close();
          changeView("opportunities");
          state.detailTab = "evidence";
          await loadCard(candidate.candidate_id);
        }),
      );
      body.append(panel);
    }
  }
  body.append(
    action("导出质量报告 JSON", () => {
      if (!isCurrent()) return;
      details.open = true;
      downloadObject(report, "research-quality-" + job.id.slice(0, 8) + ".json");
      showNotice("已请求浏览器下载。若未保存，可从展开的只读文本框复制完整 JSON。");
    }),
  );
  const details = el("details");
  const jsonText = el("textarea");
  jsonText.readOnly = true;
  jsonText.rows = 12;
  jsonText.setAttribute("aria-label", "完整质量报告 JSON（只读，可复制）");
  jsonText.value = JSON.stringify(report, null, 2);
  details.append(el("summary", "完整指标、候选缺口与计算时间"), jsonText);
  body.append(details);
}

let configurationRequest = 0;
async function configurationDialog(title, endpoint, build, loadValue = () => api(endpoint)) {
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    scope = catalogScope(),
    request = ++configurationRequest;
  if (!project || !token) throw new Error("请先验证身份并选择课题。");
  let body, opening;
  modal(title, (target) => {
    body = target;
  });
  opening = modalRevision;
  const current = () =>
    request === configurationRequest &&
    project === state.project &&
    token === state.token &&
    actor === state.actorId &&
    scope === catalogScope() &&
    opening === modalRevision &&
    body.isConnected &&
    $("#modal").open;
  const context = { project, endpoint, current, load: null, notice: "" };
  let readRevision = 0;
  const load = async (notice = "") => {
    if (!current()) return;
    const reading = ++readRevision,
      readCurrent = () => current() && reading === readRevision;
    context.notice = notice;
    const loading = el("p", "正在读取当前课题的保存配置…", "settings-loading");
    loading.setAttribute("role", "status");
    body.replaceChildren(loading);
    body.setAttribute("aria-busy", "true");
    try {
      const value = await loadValue();
      if (!readCurrent()) return;
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("配置记录结构不完整，请重新读取。");
      body.replaceChildren();
      build(body, value, context);
    } catch (error) {
      if (!readCurrent()) return;
      const failure = el("p", "配置读取失败：" + error.message, "settings-feedback");
      failure.setAttribute("role", "alert");
      body.replaceChildren(
        failure,
        action("重新读取配置", () => load(notice)),
      );
    } finally {
      if (readCurrent()) body.removeAttribute("aria-busy");
    }
  };
  context.load = load;
  return load();
}
function configurationSection(parent, title, description) {
  const section = el("section", undefined, "settings-section");
  section.append(el("h3", title), el("p", description, "settings-description"));
  parent.append(section);
  return section;
}
function configurationSummary(parent, title, status, description, notice = "") {
  const summary = el("div", undefined, "settings-summary");
  summary.append(el("strong", title), tag(status), el("p", description));
  if (notice) summary.append(el("p", notice, "settings-feedback"));
  parent.append(summary);
}
function configurationSave(form, label, endpoint, payload, context, onSaved, success) {
  let phase = "editing";
  const fields = el("fieldset", undefined, "settings-fields");
  fields.append(...form.children);
  form.append(fields);
  const bar = el("div", undefined, "settings-savebar"),
    feedback = el("p", "保存配置不会发起检索或模型调用。", "settings-feedback"),
    recovery = action("读取当前状态并重开表单", () => {
      if (context.current() && form.isConnected && phase === "unknown")
        return context.load(
          "已重新读取当前状态。密钥内容不回传，页面无法确认此前写入的具体密钥值；请根据当前状态重新配置。",
        );
    });
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  recovery.hidden = true;
  const save = submit(
    form,
    label,
    async (data) => {
      if (!context.current() || phase === "unknown") return;
      const value = payload(data);
      phase = "saving";
      fields.disabled = true;
      feedback.textContent = "正在保存到当前课题…";
      feedback.setAttribute("aria-busy", "true");
      try {
        const result = await api(endpoint, { method: "PUT", body: JSON.stringify(value) });
        if (!context.current() || !form.isConnected) return;
        if (!result || typeof result !== "object" || Array.isArray(result))
          throw new Error("保存响应不完整，尚未确认结果。");
        onSaved(result);
        fields.querySelectorAll('input[type="password"]').forEach((input) => {
          input.value = "";
        });
        phase = "saved";
        feedback.textContent = success;
      } catch (error) {
        if (!context.current() || !form.isConnected) return;
        const unknown =
          !error.request_not_sent && (!error.status || error.status >= 500 || error.status === 408);
        phase = unknown ? "unknown" : "editing";
        feedback.textContent = unknown
          ? "保存结果未确认。输入已锁定，不会自动重发。请先读取当前配置核对；重开会放弃本页未保存输入。密钥值不会回传，已有密钥标记不能确认本次具体写入。"
          : "未保存：" + String(error.message).replace(/[。.!！?？]+$/, "") + "。输入已保留，可修改后重试。";
        recovery.hidden = !unknown;
        feedback.focus({ preventScroll: true });
      } finally {
        if (context.current() && form.isConnected) {
          fields.disabled = phase === "unknown";
          feedback.removeAttribute("aria-busy");
        }
      }
    },
    {
      isCurrent: context.current,
      isReady: () => phase !== "saving" && phase !== "unknown",
      closeOnSuccess: false,
    },
  );
  feedback.tabIndex = -1;
  bar.append(feedback, recovery, save);
  form.append(bar);
  form.classList.add("settings-form");
  return {
    get phase() {
      return phase;
    },
  };
}

async function projectBudgetForm() {
  if (!state.project) throw new Error("请先选择课题。");
  const project = state.project,
    epoch = workspaceEpoch,
    identity = sessionRevision;
  const scopeCurrent = () =>
    project === state.project && epoch === workspaceEpoch && identity === sessionRevision && !!state.token;
  const path = root() + "/budget";
  return configurationDialog("课题预算与调用费用", path, (body, value, context) => {
    const current = () => scopeCurrent() && context.current();
    body.append(
      el(
        "p",
        "所有成员的新调研和候选反证共用此额度。每次模型请求发送前检查；不会中断已发送的请求。",
        "muted",
      ),
    );
    const table = el("table", undefined, "budget-summary");
    const head = el("tr");
    ["范围", "已用与预占（USD）", "上限（USD）", "可用（USD）"].forEach((t) => head.append(el("th", t)));
    table.append(head);
    [
      ["total", "课题累计"],
      ["monthly", `${value.month} · UTC`],
    ].forEach(([key, title]) => {
      const row = el("tr");
      [
        title,
        value[key + "_used_usd"].replace(/(\.\d{2,}?)0+$/, "$1"),
        value[key + "_usd"]?.replace(/(\.\d{2,}?)0+$/, "$1") ?? "未设置",
        value[key + "_remaining_usd"]?.replace(/(\.\d{2,}?)0+$/, "$1") ?? "未限制",
      ].forEach((t) => row.append(el("td", t)));
      table.append(row);
    });
    body.append(table);
    body.append(
      el(
        "p",
        `额度概览读取于 ${new Date().toLocaleString("zh-CN")}，为本次打开时的快照。下方调用账本单独刷新；重新打开课题预算可更新概览。`,
        "field-help",
      ),
    );
    body.append(
      el(
        "p",
        `费用未确认记录 ${value.unknown_calls} 条；日期缺失记录 ${value.undated_calls} 条。未知用量继续占额度，日期缺失的历史费用保守计入每月。`,
        "muted",
      ),
    );
    body.append(
      el("p", "本机按配置单价估算并预占额度，服务商费用以账单为准。旧反证运行沿用原预占口径。", "muted"),
    );
    const details = el("details", undefined, "call-investigation");
    details.append(el("summary", "查看调用与费用变化"));
    const panel = el("section", undefined, "call-ledger");
    details.append(panel);
    body.append(details);
    const dialog = $("#modal");
    const inspector = LedgerCallHistory.mount({
      panel,
      api,
      base: "/api/projects/" + project,
      isCurrent: () => current() && panel.isConnected && dialog.open,
      onDenied: () => {
        dialog.close();
        body.replaceChildren();
        showNotice("调用账本暂不能访问，原记录未删除。请重新选择课题或核查成员权限。", true);
      },
      openTask: async (task) => {
        if (!current()) return;
        if (task.kind === "discovery") {
          const navigation = state.navigationRevision,
            opening = modalRevision,
            token = state.token,
            actor = state.actorId;
          dialog.close();
          const selected = await selectInvestigation(task.reference);
          // Closing this dialog is expected; later navigation or a new dialog is not.
          if (
            selected &&
            scopeCurrent() &&
            navigation === state.navigationRevision &&
            opening === modalRevision &&
            token === state.token &&
            actor === state.actorId
          )
            changeView("audit");
          return;
        }
        const record = await api(
          "/api/projects/" +
            project +
            (task.kind === "assistant" ? "/assistant/turns/" : "/runs/") +
            encodeURIComponent(task.reference),
        );
        if (!current() || !panel.isConnected || !dialog.open) return;
        modal(task.kind === "assistant" ? "原助手会话" : "原候选反证运行", (target) => {
          target.append(
            el("p", "原记录状态：" + LedgerCallHistory.taskStatus(task.kind, record.status, labels), "muted"),
          );
          if (task.kind === "assistant") {
            target.append(
              el("h3", "成员问题"),
              el("p", record.question),
              el("h3", "助手回答"),
              el("p", record.answer || "本次没有可展示的回答；费用状态请返回账本核对。"),
            );
          } else {
            target.append(el("p", "运行编号：" + record.id));
            if (record.candidate_id)
              target.append(
                action("查看关联方向卡", async () => {
                  if (!current()) return;
                  dialog.close();
                  changeView("opportunities");
                  await loadCard(record.candidate_id);
                }),
              );
          }
          target.append(action("返回课题费用", () => current() && projectBudgetForm()));
        });
        cleanup();
      },
      el,
      action,
    });
    const cleanup = () => {
      inspector.dispose();
      dialog.removeEventListener("close", cleanup);
      $("#logout").removeEventListener("click", cleanup);
      $("#project").removeEventListener("change", cleanup);
    };
    dialog.addEventListener("close", cleanup);
    $("#logout").addEventListener("click", cleanup);
    $("#project").addEventListener("change", cleanup);
    let loaded = false;
    details.addEventListener("toggle", () => {
      if (details.open && !loaded) {
        loaded = true;
        inspector.load();
      }
    });
    const unknown = action("核对未确认费用", () => {
      loaded = true;
      details.open = true;
      return inspector.loadUnknown();
    });
    if (value.unknown_calls) details.before(unknown);
    if (!value.can_configure) {
      body.append(el("p", "仅课题所有者可修改预算。", "banner"));
      return;
    }
    const form = el("form");
    [
      ["total_usd", "累计额度（USD）"],
      ["monthly_usd", "每月额度（USD，UTC 自然月）"],
    ].forEach(([key, title]) => {
      const input = field(form, title, key, value[key] ?? "", "number", false);
      input.min = "0";
      input.max = "1000000";
      input.step = "0.0000000001";
    });
    form.append(
      el(
        "p",
        "留空表示未限制；填 0 阻止新增有费用的请求。下调额度不会清除历史占用；保存后对下一次请求生效。",
        "muted",
      ),
    );
    const reason = field(form, "修改原因（至少 5 个字符）", "reason", "", "textarea");
    reason.minLength = 5;
    reason.maxLength = 1000;
    submit(
      form,
      "保存课题预算",
      async (data) => {
        await api(path, {
          method: "PUT",
          body: JSON.stringify({
            expected_version: value.version,
            total_usd: data.get("total_usd") || null,
            monthly_usd: data.get("monthly_usd") || null,
            reason: data.get("reason"),
          }),
        });
        if (current()) showNotice("课题预算已保存。历史费用保留，下一次模型请求按新额度检查。");
      },
      { isCurrent: current },
    );
    body.append(form);
  });
}
const projectBudgetButton = action("课题预算", projectBudgetForm);
projectBudgetButton.id = "project-budget";
$("#model-settings").before(projectBudgetButton);

async function modelSettingsForm() {
  if (!state.project) throw new Error("请先创建课题。");
  const projectId = state.project,
    endpoint = root() + "/model-settings",
    policyEndpoint = root() + "/policy";
  return configurationDialog(
    "模型连接与资料权限",
    endpoint,
    (body, loaded, context) => {
      const { value, project } = loaded;
      if (!project || project.id !== projectId || typeof value?.can_configure !== "boolean")
        throw new Error("课题配置范围不完整，请重新读取。");
      const wrapper = el("div", undefined, "settings-editor");
      body.append(wrapper);
      configurationSummary(
        wrapper,
        project.name,
        value.configured ? "已配置 · 未做连接测试" : "尚未完成配置",
        "模型连接与资料外发权限分别保存。保存不调用模型；实际调研会记录服务成功、失败和费用。",
        context.notice,
      );
      const connection = configurationSection(
        wrapper,
        "模型服务与费用",
        "使用兼容 OpenAI Chat Completions 的服务地址。填写供应商提供的完整 API 基础地址与模型名称。",
      );
      if (value.can_configure) {
        const form = el("form");
        field(form, "API 基础地址", "base_url", value.base_url || "", "url");
        field(form, "模型名称", "model", value.model || "");
        const key = field(
          form,
          value.has_key ? "API 密钥 · 同一地址留空沿用" : "API 密钥 · 本机服务可留空",
          "api_key",
          "",
          "password",
          false,
        );
        key.autocomplete = "new-password";
        form.append(
          el(
            "p",
            "密钥只保存到服务端本机配置，不回传页面或进入调研导出。更换地址时需要对应服务的密钥。",
            "field-help",
          ),
        );
        const grid = el("div", undefined, "settings-price-grid");
        [
          field(grid, "输入单价 / 百万 token（USD）", "input_price", value.input_price ?? "", "number"),
          field(grid, "输出单价 / 百万 token（USD）", "output_price", value.output_price ?? "", "number"),
        ].forEach((input) => {
          input.min = "0";
          input.max = "1000";
          input.step = "0.0001";
        });
        form.append(
          grid,
          el(
            "p",
            "单价用于预占估算，实际费用请核对服务商账单；本机免费服务可填 0。累计 / 每月额度在“课题预算”设置。",
            "field-help",
          ),
        );
        connection.append(form);
        configurationSave(
          form,
          "保存模型连接",
          endpoint,
          (data) => ({
            base_url: data.get("base_url"),
            model: data.get("model"),
            api_key: data.get("api_key"),
            input_price: Number(data.get("input_price")),
            output_price: Number(data.get("output_price")),
          }),
          context,
          (result) => {
            state.model = result;
            wrapper.querySelector(".settings-summary .badge").textContent = result.configured
              ? "已配置 · 未做连接测试"
              : "尚未完成配置";
            renderReadiness();
          },
          "模型连接已保存，未调用模型。资料权限未在此操作中修改。",
        );
      } else
        connection.append(
          el(
            "p",
            "仅课题所有者可配置。当前模型：" +
              (value.model || "未配置") +
              "；地址：" +
              (value.base_url || "未配置") +
              "；密钥：" +
              (value.has_key ? "已存在，内容不回传" : "未配置"),
            "settings-description",
          ),
        );
      const permissions = configurationSection(
        wrapper,
        "课题资料权限",
        "启用前确认科研组允许的资料范围。连接配置与权限是两个独立操作。",
      );
      if (!value.can_configure) {
        permissions.append(
          el(
            "p",
            "外部检索：" +
              (project.config.allow_external_queries ? "已允许" : "未开启") +
              "；模型资料外发：" +
              (project.config.allow_model_egress ? "已允许" : "未开启") +
              "。由课题所有者修改。",
          ),
        );
        return;
      }
      const form = el("form");
      check(
        form,
        "允许将检索词发送给已选择的外部检索服务",
        "external",
        project.config.allow_external_queries,
      );
      check(
        form,
        "允许将课题问题、研究条件和已保存材料片段发送给所配置的模型",
        "model_egress",
        project.config.allow_model_egress,
      );
      permissions.append(form);
      configurationSave(
        form,
        "保存资料权限",
        policyEndpoint,
        (data) => ({
          name: project.name,
          description: project.config.description || "",
          allow_external_queries: data.has("external"),
          allow_model_egress: data.has("model_egress"),
        }),
        context,
        (result) => {
          if (result.id !== projectId) throw new Error("权限返回记录不属于当前课题。");
          state.projects = state.projects.map((p) => (p.id === result.id ? result : p));
          renderReadiness();
        },
        "课题资料权限已保存。模型连接和来源密钥未在此操作中修改。",
      );
    },
    async () => {
      const [value, projects] = await Promise.all([api(endpoint), api("/api/projects")]);
      return { value, project: projects.find((p) => p.id === projectId) };
    },
  );
}
function downloadObject(value, filename) {
  const url = URL.createObjectURL(
      new Blob([JSON.stringify(value, null, 2)], { type: "application/json;charset=utf-8" }),
    ),
    a = el("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const retrievalFields = [
  ["#research-requests", "max_requests", 48],
  ["#research-pages", "max_pages", 1],
  ["#research-texts", "max_full_texts", 6],
  ["#research-repositories", "max_repositories", 2],
  ["#research-comparisons", "max_comparisons", 3],
  ["#research-rounds", "max_rounds", 1],
  ["#research-hops", "citation_hops", 1],
];
function selectedResearchSources() {
  return [...document.querySelectorAll('[name="research-source"]:checked')].map((n) => n.value);
}
async function sourceSettingsForm() {
  if (!state.project) throw new Error("请先建立课题。");
  const endpoint = root() + "/source-settings";
  return configurationDialog("检索服务接入", endpoint, (body, status, context) => {
    if (typeof status.can_configure !== "boolean" || !status.has_key || !status.sources)
      throw new Error("检索配置记录不完整，请重新读取。");
    const wrapper = el("div", undefined, "settings-editor");
    body.append(wrapper);
    configurationSummary(
      wrapper,
      "当前课题检索服务",
      "保存配置状态 · 未做联网测试",
      "匿名检索可能限流。连接测试、分页和材料缺口可在每轮运行记录中查看。",
      context.notice,
    );
    const form = el("form"),
      inputs = {},
      cards = el("div", undefined, "settings-source-grid");
    const entries = [
      ["openalex_api_key", "OpenAlex", "论文元数据与引用关系", "可匿名使用，覆盖受服务限制"],
      ["semantic_scholar_api_key", "Semantic Scholar", "论文与已有工作线索", "可匿名使用，覆盖受服务限制"],
      ["github_token", "GitHub", "仓库、Issue、Release 与活跃度", "可匿名使用，覆盖受服务限制"],
      ["brave_api_key", "Brave 网页搜索", "公开技术文章与项目文档", "需要服务密钥"],
    ];
    entries.forEach(([name, title, purpose, anonymous]) => {
      const card = el("section", undefined, "settings-source-card");
      card.append(
        el("h3", title),
        tag(status.has_key[name] ? "已有密钥 · 未测试" : "未配置密钥"),
        el("p", purpose),
        el("p", anonymous, "field-help"),
      );
      if (status.can_configure) {
        const input = field(card, title + " 密钥 · 留空保留", name, "", "password", false);
        input.autocomplete = "new-password";
        input.placeholder = "留空保留现有配置";
        inputs[name] = input;
        const clear = check(card, "清除此课题的 " + title + " 密钥", "clear_" + name);
        clear.parentElement.hidden = !status.has_key[name];
      }
      cards.append(card);
    });
    form.append(
      cards,
      el(
        "p",
        "arXiv 无需密钥；本地已保存材料不需联网。外部检索是否允许，由课题资料权限控制。",
        "settings-description",
      ),
    );
    wrapper.append(form);
    if (!status.can_configure) {
      wrapper.append(
        el("p", "仅课题所有者可修改检索密钥。当前页面仅显示保存状态，不显示密钥内容。", "settings-feedback"),
      );
      return;
    }
    configurationSave(
      form,
      "保存检索配置",
      endpoint,
      (data) => {
        const payload = {};
        Object.entries(inputs).forEach(([name]) => {
          if (data.has("clear_" + name)) payload[name] = "";
          else if (String(data.get(name) || "").trim()) payload[name] = String(data.get(name)).trim();
        });
        return payload;
      },
      context,
      (result) => {
        if (!result.has_key || !result.sources) throw new Error("检索配置保存响应不完整。");
        status.has_key = result.has_key;
        cards.querySelectorAll(".settings-source-card").forEach((card, index) => {
          const name = entries[index][0];
          card.querySelector(".badge").textContent = result.has_key[name]
            ? "已有密钥 · 未测试"
            : "未配置密钥";
          const clear = card.querySelector('input[type="checkbox"]');
          clear.checked = false;
          clear.parentElement.hidden = !result.has_key[name];
        });
        Object.values(inputs).forEach((input) => {
          input.value = "";
        });
      },
      "检索配置已保存，未发起联网测试。下一轮任务读取新配置，密钥输入已清空。",
    );
  });
}
$("#source-settings").addEventListener("click", () =>
  sourceSettingsForm().catch((e) => showNotice(e.message, true)),
);
document
  .querySelectorAll(
    ".retrieval-sources input, .retrieval-sources select, .search-options input, #research-comparison-reading",
  )
  .forEach((n) => n.addEventListener("change", () => renderRunPreview()));
$("#research-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (isResearchSubmitting()) return;
  if (!validateResearch(3)) return;
  const gate = ResearchUX.readiness(
    state.projects.find((p) => p.id === state.project),
    state.model,
    $("#research-mode").value,
    selectedResearchSources(),
    { fetchLocalFullText: localFullTextRequested() },
  );
  if (!gate.ok) {
    renderRunPreview();
    return;
  }
  const b = $("#start-research");
  const scope = submissionScope(),
    token = state.token,
    project = state.project,
    submittedBrief = JSON.stringify(readBrief());
  const isCurrent = () => submissionScope() === scope && state.token === token;
  b.disabled = true;
  try {
    if (!state.project) throw new Error("请先点击顶部“新课题”。");
    const p = state.projects.find((p) => p.id === state.project);
    if (
      (selectedResearchSources().some((s) => s !== "local") || localFullTextRequested()) &&
      !p.config.allow_external_queries
    )
      throw new Error("此课题未允许外部检索，请让所有者创建允许外部检索的课题。");
    const data = {
      question: $("#research-question").value,
      keywords: $("#research-keywords")
        .value.split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      resources: $("#research-resources").value || "尚未明确；可行性保持未知",
      conditions: readIntake(),
      scope_reply: replyInput.value ? JSON.parse(replyInput.value) : null,
      scope_notes: $("#research-scope").value,
      focus_filter: {
        require_any: $("#research-require-terms")
          .value.split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
        exclude_any: $("#research-exclude-terms")
          .value.split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
        full_text_only: $("#research-focus-fulltext").checked,
      },
      counter_date_from: $("#research-counter-from").value || null,
      deliverable: $("#research-output").value || "研究方向与最小实验",
      date_from: $("#research-from").value,
      date_to: $("#research-to").value,
      mode: $("#research-mode").value,
      max_usd: $("#research-mode").value === "collect" ? 2 : Number($("#research-budget").value),
      sources: selectedResearchSources(),
      ...($("#research-mode").value === "discover" && $("#research-comparison-reading").value === "segmented"
        ? { comparison_reading: "segmented" }
        : {}),
      ...($("#research-mode").value === "discover" && Number($("#research-model-calls").value) !== 14
        ? { max_model_calls: Number($("#research-model-calls").value) }
        : {}),
      read_full_text: $("#research-fulltext").checked,
      ...(localFullTextRequested() ? { fetch_local_full_text: true } : {}),
      inspect_repositories: $("#research-repos").checked,
      ...Object.fromEntries(retrievalFields.map(([id, key]) => [key, Number($(id).value)])),
    };
    const operation = researchSubmissions.run(scope, {
      isCurrent,
      send: () =>
        api("/api/projects/" + project + "/discoveries", { method: "POST", body: JSON.stringify(data) }),
      onAccepted: (job) => {
        state.job = job;
        resetCandidateFilters();
        clearCandidateSelection();
        state.evidenceScope = "current";
        markResearchSubmitted(submittedBrief);
      },
      refresh,
      onSettled: (job, refreshError) => {
        const edited = JSON.stringify(readBrief()) !== submittedBrief;
        $("#wizard-error").hidden = true;
        if (!edited) $("#investigation-builder").open = false;
        showNotice(
          `任务 ${job.id.slice(0, 8)} 已提交。` +
            (refreshError
              ? "进度暂未更新，请点击“更新状态”核对，无需重新提交。"
              : "已进入本轮进度，可查看检索与分析结果。") +
            (edited ? " 提交期间修改的内容已保留为下一轮草稿。" : ""),
          !!refreshError,
        );
        if (!edited && state.view === "overview") changeView("overview");
      },
      onRejected: (error) => {
        const uncertain = !error.status || error.status >= 500 || error.status === 408;
        const message = uncertain
          ? error.request_not_sent
            ? error.message
            : "尚未确认任务是否提交成功。请点击工作台顶部“核查未确认请求”读取原任务；重试完全相同的内容会沿用原标识。表单已保留。"
          : error.message + " 表单已保留，可修改后重试。";
        showNotice(message, true);
        $("#wizard-error").textContent = message;
        $("#wizard-error").hidden = false;
      },
      onFinally: renderRunPreview,
    });
    renderRunPreview();
    await operation;
  } catch (error) {
    if (!isCurrent()) return;
    showNotice(error.message, true);
    $("#wizard-error").textContent = error.message + " 表单已保留，可修改后重试。";
    $("#wizard-error").hidden = false;
  } finally {
    if (isCurrent()) renderRunPreview();
  }
});
document
  .querySelectorAll("[data-view]")
  .forEach((b) => b.addEventListener("click", () => changeView(b.dataset.view)));
$("#model-settings").addEventListener("click", () =>
  modelSettingsForm().catch((e) => showNotice(e.message, true)),
);
$("#import-paper").addEventListener("click", () => {
  if (!state.project) showNotice("请先创建课题。", true);
  else documentForm();
});
$("#paper-filter").addEventListener("input", (event) => {
  clearTimeout(libraryTypingTimer);
  if (!event.isComposing) libraryTypingTimer = setTimeout(renderLiterature, 180);
});
$("#paper-filter").addEventListener("compositionend", () => {
  clearTimeout(libraryTypingTimer);
  renderLiterature();
});
$("#source-filter").addEventListener("change", renderLiterature);
$("#library-reset").addEventListener("click", async () => {
  const button = $("#library-reset");
  button.disabled = true;
  clearTimeout(libraryTypingTimer);
  $("#paper-filter").value = "";
  $("#source-filter").value = "all";
  const scope = catalogScope(),
    token = state.token,
    actor = state.actorId;
  try {
    await renderLiterature();
    if (scope === catalogScope() && token === state.token && actor === state.actorId)
      $("#paper-filter").focus();
  } finally {
    button.disabled = false;
  }
});
$("#export-investigation").addEventListener("click", async () => {
  try {
    await downloadInvestigation(state.job);
  } catch (e) {
    showNotice(e.message, true);
  }
});
$("#logout").addEventListener("click", () => {
  discoverySync.clear();
  catalogSync.clear();
  libraryRequest++;
  libraryPagination = null;
  libraryCommitted = null;
  clearTimeout(libraryTypingTimer);
  $("#literature-content").replaceChildren();
  $("#literature-content").removeAttribute("aria-busy");
  $("#atlas-content").replaceChildren();
  $("#atlas-content").removeAttribute("aria-busy");
  state.directoryRevision = null;
  $("#workspace-update").hidden = true;
  resetCandidateFilters();
  workspaceEpoch++;
  workspaceLoading = true;
  clearTimeout(pollTimer);
  workspaceRequest++;
  state.documents = [];
  state.jobs = [];
  state.job = null;
  state.model = null;
  changeView("overview");
});
function resetWorkspaceProject() {
  workspaceRequest++;
  workspaceEpoch++;
  workspaceLoading = true;
  clearTimeout(pollTimer);
  discoverySync.clear();
  catalogSync.clear();
  libraryRequest++;
  libraryPagination = null;
  libraryCommitted = null;
  clearTimeout(libraryTypingTimer);
  $("#literature-content").replaceChildren();
  $("#literature-content").removeAttribute("aria-busy");
  $("#atlas-content").replaceChildren();
  $("#atlas-content").removeAttribute("aria-busy");
  state.directoryRevision = null;
  $("#workspace-update").hidden = true;
  resetCandidateFilters();
  showNotice("");
  $("#sync-status").textContent = "正在读取当前课题…";
  $("#sync-status").classList.remove("sync-error");
  visualState.selectedDoc = null;
  visualState.comparisonId = null;
  state.documents = [];
  state.jobs = [];
  state.candidates = [];
  state.card = null;
  detailRequest++;
  $("#detail").removeAttribute("aria-busy");
  $("#detail").replaceChildren(el("p", "请选择一个候选。", "muted"));
  state.model = null;
  state.job = null;
  state.detailTab = "direction";
  renderList();
  changeView("overview");
  renderJob();
  renderLiterature();
  renderReadiness();
  $("#next-action").hidden = true;
  $("#investigation-builder").open = false;
  $("#paper-filter").value = "";
  $("#source-filter").value = "all";
  $("#library-scope").value = "all";
  $("#job-overview").replaceChildren(workspaceReadState(true));
  if (typeof renderWorkspaceContext === "function") renderWorkspaceContext();
}
$("#research-to").value = new Date().toISOString().slice(0, 10);
