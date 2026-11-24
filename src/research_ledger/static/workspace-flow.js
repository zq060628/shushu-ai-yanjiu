"use strict";
function positionInvestigationBuilder() {
  const builder = $("#investigation-builder");
  const editing = state.view === "overview" && builder.open && !builder.hidden;
  $("#workspace").classList.toggle("editing-investigation", editing);
  $("#overview-view").classList.toggle("editing-investigation", editing);
}
function resetWorkspacePosition() {
  // Replace the visible task in place; never animate through previous sections.
  document.scrollingElement?.scrollTo({ top: 0, left: 0, behavior: "instant" });
}
$("#investigation-builder").addEventListener("toggle", positionInvestigationBuilder);
positionInvestigationBuilder();
$("#leave-investigation").addEventListener("click", () => {
  $("#investigation-builder").open = false;
  positionInvestigationBuilder();
  changeView("overview");
});
$("#new-investigation").addEventListener("click", () => {
  if (!requireProjectWrite()) return;
  const step = state.hasResearchDraft ? state.wizardStep : 1;
  startNewInvestigation();
  showWizard(step || 1, true);
});
$("#workspace-tools").append(
  action("检索服务与接入状态", sourceSettingsForm),
  action("课题权限", permissionsForm),
  action("查看操作指南", helpGuide),
);
// Session-only state. No research text or credentials are written to browser storage.
const researchDrafts = new Map();
const briefControls = () =>
  Array.from(
    document.querySelectorAll("#research-form input, #research-form select, #research-form textarea"),
  );
const readBrief = () => briefControls().map((node) => ({ value: node.value, checked: node.checked }));
const defaultBrief = readBrief();
let draftProject = null,
  draftEdited = false,
  contextSignature = "";
const draftNote = el("p", "草稿保留在本次登录内，切换课题后可继续；刷新或切换成员会清除。", "draft-note");
$("#research-form").prepend(draftNote);

function saveResearchDraft() {
  if (!draftProject || !state.token) return;
  researchDrafts.set(draftProject, { fields: readBrief(), step: state.wizardStep, edited: draftEdited });
}
function syncResearchDraft() {
  if (draftProject === state.project) return;
  saveResearchDraft();
  draftProject = state.project;
  const draft = researchDrafts.get(draftProject);
  briefControls().forEach((node, index) => {
    const field = (draft?.fields || defaultBrief)[index];
    if (!field) return;
    node.value = field.value;
    if (node.type === "checkbox" || node.type === "radio") node.checked = field.checked;
    node.removeAttribute("aria-invalid");
  });
  draftEdited = !!draft?.edited;
  state.hasResearchDraft = draftEdited;
  showWizard(draft?.step || 1);
  draftNote.textContent = draft
    ? "已恢复此课题的会话草稿；可继续编辑。刷新或切换成员会清除。"
    : "草稿保留在本次登录内，切换课题后可继续；刷新或切换成员会清除。";
}
function markResearchDraftEdited() {
  draftEdited = true;
  state.hasResearchDraft = true;
  saveResearchDraft();
}
$("#research-form").addEventListener("input", markResearchDraftEdited);
$("#research-form").addEventListener("change", markResearchDraftEdited);
$("#fill-example").addEventListener("click", markResearchDraftEdited);
$("#research-form").addEventListener("click", (event) => {
  if (event.target.closest("[data-mode]")) markResearchDraftEdited();
});
$("#project").addEventListener("change", saveResearchDraft, true);
window.addEventListener("beforeunload", (event) => {
  if (state.token && (draftEdited || [...researchDrafts.values()].some((draft) => draft.edited))) {
    event.preventDefault();
    event.returnValue = "";
  }
});
function markResearchSubmitted(expectedFields) {
  if (expectedFields && JSON.stringify(readBrief()) !== expectedFields) return false;
  draftEdited = false;
  state.hasResearchDraft = false;
  saveResearchDraft();
  return true;
}
$("#logout").addEventListener("click", () => {
  researchDrafts.clear();
  draftProject = null;
  draftEdited = false;
  contextSignature = "";
  state.hasResearchDraft = false;
  briefControls().forEach((node, i) => {
    node.value = defaultBrief[i].value;
    if (node.type === "checkbox") node.checked = defaultBrief[i].checked;
  });
});

function setWorkspaceSync(ok, retry = true) {
  const node = $("#sync-status");
  const recovered = ok && node.classList.contains("sync-error");
  node.textContent = ok
    ? "已更新 " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : workspaceLoading
      ? retry
        ? "课题数据尚未载入；可更新状态，稍后也会自动重试"
        : "课题数据尚未载入；请检查登录身份或课题权限"
      : retry
        ? "更新失败，保留上次数据；稍后自动重试"
        : "更新失败，保留上次数据；请检查登录身份或课题权限";
  node.classList.toggle("sync-error", !ok);
  if (recovered) showNotice("连接已恢复，当前调研数据已更新。草稿与阅读位置保留。");
}
function renderWorkspaceContext() {
  const project = state.projects.find((p) => p.id === state.project);
  const title = $("#workspace-title");
  title.textContent = ResearchContext.title(project, state.job);
  title.title = title.textContent;
  const signature = JSON.stringify([
    state.project,
    workspaceLoading,
    state.jobs.map((j) => [j.id, j.status, j.request.question]),
  ]);
  const picker = $("#active-investigation");
  if (signature !== contextSignature) {
    contextSignature = signature;
    picker.replaceChildren(
      ...state.jobs.map((job) => {
        const option = el("option", ResearchUX.investigationLabel(job));
        option.value = job.id;
        return option;
      }),
    );
    if (!state.jobs.length)
      picker.append(el("option", workspaceLoading ? "课题记录尚未载入" : "尚未发起调研"));
  }
  picker.disabled = !state.jobs.length;
  if (state.job) picker.value = state.job.id;
  $("#active-investigation-status").textContent = workspaceLoading
    ? "等待读取课题记录"
    : state.job
      ? labels[state.job.status] || state.job.status
      : isProjectReadOnly()
        ? "尚无调研记录"
        : "先填写研究问题";
  $("#context-scope").textContent =
    {
      overview: "本页展示所选调研的进度与产出；新表单不会改变已提交任务。",
      literature: "论文可切换本轮 / 全课题范围；阅读后关闭原文即可回到筛选位置。",
      atlas: "版图使用所选调研，图内可切换全课题范围；点击节点可追溯材料。",
      opportunities: "候选可筛选当前轮次或整个课题；“本轮生成 / 重评 / 关联”均对应上方所选调研。",
      audit: "查询、费用、失败和覆盖缺口均属于上方所选调研。",
      evaluations: "科研验收按独立复核批次组织，不随调研轮次自动切换。",
    }[state.view] || "";
  renderResearchJourney();
  renderExecutionPulse();
  if (typeof updateShushuAssistant === "function") updateShushuAssistant();
}
function renderExecutionPulse() {
  const host = $("#execution-pulse"),
    job = state.job;
  host.hidden = !job || workspaceLoading;
  if (host.hidden) return;
  const steps = LedgerVisualData.workflowSteps(job, ResearchUX.stages(job));
  const step = steps.find((item) => item.key === job.stage);
  const running = job.status === "running";
  const stateLabel =
    job.status === "queued" ? "等待执行" : running ? "正在执行" : labels[job.status] || job.status;
  host.dataset.running = String(running);
  host.replaceChildren();
  const main = el("div", undefined, "execution-pulse-main");
  main.append(
    el("span", "", "execution-pulse-dot"),
    el("b", stateLabel),
    el("span", step ? `第 ${steps.indexOf(step) + 1} / ${steps.length} 步 · ${step.name}` : "调研任务"),
    el("small", "#" + job.id.slice(0, 8)),
  );
  const path = el("ol", undefined, "execution-mini-track");
  path.setAttribute("aria-label", "实际执行阶段");
  steps.forEach((item, index) => {
    const li = el("li", undefined, item.status);
    li.append(el("span", String(index + 1)), el("b", item.name), el("small", stageStatus[item.status]));
    if (item.key === job.stage) li.setAttribute("aria-current", "step");
    path.append(li);
  });
  const summary = ResearchUX.summarize(job, state.documents);
  const facts = el("div", undefined, "execution-pulse-facts");
  facts.append(
    el("span", `${summary.papers.length} 份论文 / 报告`),
    el("span", `${summary.candidateCount} 项本轮候选`),
    el("span", `${summary.comparisonCount} 项比较`),
  );
  host.append(main, path, facts);
}
let journeySignature = "";
function renderResearchJourney() {
  const host = $("#research-journey");
  const job = state.job;
  host.hidden = !job || ["overview", "evaluations"].includes(state.view);
  if (!job) return;
  const summary = ResearchUX.summarize(job, state.documents);
  const active =
    state.view === "opportunities"
      ? state.detailTab === "experiment"
        ? "experiment"
        : "candidates"
      : ["literature", "atlas"].includes(state.view)
        ? "papers"
        : "run";
  const signature = JSON.stringify([
    job.id,
    job.status,
    summary.papers.length,
    summary.candidateCount,
    active,
  ]);
  if (signature === journeySignature) return;
  journeySignature = signature;
  host.replaceChildren();
  [
    ["run", "问题与运行", labels[job.status] || job.status, () => changeView("overview")],
    ["papers", "阅读证据", `${summary.papers.length} 份论文 / 报告`, viewCurrentPapers],
    [
      "candidates",
      "核对候选",
      summary.candidateCount ? `${summary.candidateCount} 项本轮关联` : "尚无本轮候选",
      () => openCurrentCandidates("evidence"),
    ],
    ["experiment", "验证实验", "查看方案与执行条件", () => openCurrentCandidates("experiment")],
  ].forEach(([key, title, note, handler], index) => {
    const button = action("", handler);
    button.className = "journey-step";
    button.setAttribute("aria-current", key === active ? "step" : "false");
    button.append(
      el("span", String(index + 1).padStart(2, "0"), "journey-number"),
      el("b", title),
      el("small", note),
    );
    if (key === "experiment" && !summary.candidateCount) {
      button.disabled = true;
      button.querySelector("small").textContent = "先形成可核对的候选";
    }
    host.append(button);
  });
}
async function selectInvestigation(id) {
  if (!state.jobs.some((j) => j.id === id)) return false;
  const project = state.project,
    session = sessionRevision,
    epoch = workspaceEpoch;
  // The displayed selection must match the active data until details are ready.
  $("#active-investigation").value = state.job?.id || "";
  showNotice("正在读取所选调研，当前阅读内容暂时保留。");
  try {
    await refresh({ selectId: id });
  } catch (error) {
    if (project === state.project && session === sessionRevision && epoch === workspaceEpoch)
      showNotice(error.message, true);
    return false;
  }
  if (
    project !== state.project ||
    session !== sessionRevision ||
    epoch !== workspaceEpoch ||
    state.job?.id !== id
  )
    return false;
  const job = state.job;
  state.evidenceScope = "current";
  if (
    $("#candidate-scope").value === "current" &&
    !ResearchContext.candidates(job, state.candidates).some(
      (candidate) => candidate.id === state.card?.candidate.id,
    )
  )
    clearCandidateSelection();
  renderJob();
  renderList();
  renderLiterature();
  renderAudit();
  if (state.card) renderCard();
  else if (state.view === "opportunities") selectVisibleCandidate();
  if (state.view === "atlas") renderAtlas();
  renderWorkspaceContext();
  showNotice("已切换调研，论文、版图与运行记录已同步。填写中的研究草稿保留。");
  return true;
}
$("#active-investigation").addEventListener("change", (event) => selectInvestigation(event.target.value));
$("#retry-workspace").addEventListener("click", async () => {
  const button = $("#retry-workspace");
  button.disabled = true;
  button.textContent = "正在更新…";
  try {
    await refresh();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "更新状态";
  }
});
$("#apply-workspace-update").addEventListener("click", async () => {
  const button = $("#apply-workspace-update");
  button.disabled = true;
  try {
    await refresh();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    button.disabled = false;
  }
});

// Keep the view users are reading stable when routine background polling has no new data.
const modalTrail = [];
const originalModal = modal;
let modalTrigger = null;
const back = action("返回上一层", () => {
  const previous = modalTrail.pop();
  if (!previous) return;
  $("#modal-title").textContent = previous.title;
  $("#modal-body").replaceChildren(...previous.nodes);
  $("#modal").scrollTop = previous.scroll;
  back.hidden = !modalTrail.length;
  if (previous.focus?.isConnected) previous.focus.focus({ preventScroll: true });
});
back.id = "modal-back";
back.hidden = true;
$("#close-modal").before(back);
modal = (title, build) => {
  if ($("#modal").open) {
    modalTrail.push({
      title: $("#modal-title").textContent,
      nodes: Array.from($("#modal-body").childNodes),
      scroll: $("#modal").scrollTop,
      focus: document.activeElement === document.body ? lastActionTrigger : document.activeElement,
    });
  } else {
    modalTrail.length = 0;
    const trigger = document.activeElement === document.body ? lastActionTrigger : document.activeElement;
    modalTrigger = {
      node: trigger,
      id: trigger?.id,
      scope: catalogScope(),
      actor: state.actorId,
      token: state.token,
      view: state.view,
    };
  }
  originalModal(title, build);
  back.hidden = !modalTrail.length;
  $("#modal").scrollTop = 0;
};
$("#modal").addEventListener("close", () => {
  if ($("#modal").open) return; // A transition may already have opened the next dialog.
  modalTrail.length = 0;
  back.hidden = true;
  $("#modal-body").replaceChildren();
  const origin = modalTrigger;
  modalTrigger = null;
  if (
    !origin ||
    origin.scope !== catalogScope() ||
    origin.actor !== state.actorId ||
    origin.token !== state.token ||
    origin.view !== state.view
  )
    return;
  // A pending filter read can replace the original control while the reader is
  // open. Recover by stable ID only within the unchanged workspace and view.
  const trigger = origin.node?.isConnected
    ? origin.node
    : origin.id
      ? document.getElementById(origin.id)
      : null;
  if (trigger?.isConnected && !trigger.disabled && !trigger.closest("[hidden]"))
    trigger.focus({ preventScroll: true });
});
