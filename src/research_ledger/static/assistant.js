"use strict";
(() => {
  const panel = $("#shushu-assistant"),
    launcher = $("#assistant-launcher");
  const sessions = new Map();
  const canUse = () => !!state.token && !!state.actorId && state.workspaceEntered === true;
  const floating = ShushuFloating.create({
    launcher,
    panel,
    handle: $("#assistant-drag-handle"),
    environment: window,
    canUse,
  });
  let generation = 0,
    lastProject = null,
    guideSignature = "",
    opened = false;
  const names = {
    overview: "查看研究工作台",
    literature: "阅读论文与证据",
    atlas: "查看研究版图",
    candidates: "核对候选证据",
    experiment: "查看验证实验",
    audit: "查看运行记录",
    model: "模型设置",
    guide: "使用指南",
  };
  const errorText = {
    assistant_outcome_unknown: "服务响应不确定，未自动重试。费用预占保留；请查看原请求状态。",
    assistant_invalid_answer: "回答格式或来源未通过校验，未展示内容。已发生的调用仍计入费用。",
    assistant_request_conflict: "请求标识与问题不一致，请重新打开助手。",
  };
  function current() {
    if (!sessions.has(state.project))
      sessions.set(state.project, {
        turns: [],
        pending: null,
        draft: "",
        loaded: false,
        selectedId: null,
        expanded: new Set(),
        historyOpen: false,
      });
    return sessions.get(state.project);
  }
  // Previews are excerpts only. Exact saved answers and their original basis remain expandable.
  function preview(text, limit = 94) {
    const value = String(text || "")
      .replace(/\s+/g, " ")
      .trim();
    return value.length > limit ? value.slice(0, limit) + "…" : value;
  }
  function disclosure(label, key, data) {
    const node = el("details", undefined, "assistant-fold");
    node.open = data.expanded.has(key);
    node.append(el("summary", label));
    node.addEventListener("toggle", () => {
      if (node.isConnected === false) return;
      if (node.open) data.expanded.add(key);
      else data.expanded.delete(key);
    });
    return node;
  }
  async function navigate(key, context = null) {
    if (!canUse()) return;
    if (window.innerWidth < 1400) close();
    if (context?.job_id && state.jobs.some((j) => j.id === context.job_id)) {
      if (!(await selectInvestigation(context.job_id))) return;
    }
    if (key === "guide") return helpGuide();
    if (!state.token || !state.project) return helpGuide();
    if (key === "model") return modelSettingsForm();
    if (key === "candidates" || key === "experiment") {
      if (context?.candidate_id && state.candidates.some((c) => c.id === context.candidate_id)) {
        state.detailTab = key === "experiment" ? "experiment" : "evidence";
        await loadCard(context.candidate_id);
        changeView("opportunities");
      } else openCurrentCandidates(key === "experiment" ? "experiment" : "evidence");
    } else if (key === "literature") viewCurrentPapers();
    else if (["overview", "atlas", "audit"].includes(key)) changeView(key);
  }
  function formStep() {
    return state.token &&
      state.project &&
      state.view === "overview" &&
      !$("#investigation-builder").hidden &&
      $("#investigation-builder").open
      ? state.wizardStep || 1
      : null;
  }
  function guideContext() {
    return {
      loggedIn: !!state.token,
      project: state.projects.find((p) => p.id === state.project),
      job: state.job,
      page: state.view,
      detailTab: state.detailTab,
      candidate: state.card?.candidate,
      candidateRead: typeof candidateReadContext === "function" ? candidateReadContext() : null,
      formStep: formStep(),
    };
  }
  function updateComposer() {
    if (!canUse()) {
      $("#assistant-send").disabled = true;
      return;
    }
    const research = $("#assistant-mode").value === "research";
    $("#assistant-form").dataset.mode = research ? "research" : "help";
    const availability = ShushuGuide.availability({ ...guideContext(), configured: state.model?.configured });
    $("#assistant-budget-label").hidden = !research;
    $("#assistant-budget").disabled = !research;
    $("#assistant-availability").textContent = research
      ? availability.text
      : "操作问题可直接问，例如“我应该怎么使用”“下一步做什么”。";
    $("#assistant-availability").hidden = !research;
    $("#assistant-setup-actions").replaceChildren(
      ...(research ? availability.actions : []).map((key) => action(names[key], () => navigate(key))),
    );
    $("#assistant-send-note").textContent = research
      ? "费用按配置单价预占，实际支出请核对服务商账单。"
      : "本地回答，不外发问题、不消耗模型额度。";
    $("#assistant-question").placeholder = research
      ? "例如：依据《完整论文题名》核对原文与候选差异…"
      : "例如：我应该怎么使用？下一步做什么？";
    $("#assistant-send").textContent = research ? "发送问题" : "问鼠鼠";
    $("#assistant-send").disabled = research && (!!current().pending || !availability.ready);
  }
  function controls(turn, container, project) {
    const actions = el("div", undefined, "assistant-links");
    (turn.sources || []).forEach((source) =>
      actions.append(
        action("来源：" + source.title, () => {
          if (state.project === project) {
            if (window.innerWidth < 1400) close();
            return openDocument(source.id);
          }
        }),
      ),
    );
    (turn.actions || [])
      .filter((key) => names[key])
      .forEach((key) =>
        actions.append(
          action(names[key], () => {
            if (state.project === project) return navigate(key, turn.context);
          }),
        ),
      );
    container.append(actions);
  }
  function renderConversation({ focusLatest = false } = {}) {
    const data = current(),
      list = $("#assistant-messages"),
      project = state.project;
    const body = panel.querySelector(".assistant-body"),
      scroll = body.scrollTop || 0;
    list.replaceChildren();
    const selected = data.turns.find((turn) => turn.request_id === data.selectedId);
    const renderTurn = (turn) => {
      const entry = el("article", undefined, "assistant-turn");
      entry.append(el("p", preview(turn.question, 78), "assistant-question"));
      const ctx = turn.context || {};
      const basis = disclosure("来源与回答依据", "basis:" + turn.request_id, data);
      basis.append(el("p", turn.question, "assistant-full-question"));
      basis.append(
        el(
          "small",
          [
            ctx.form_step ? `新调研 · 步骤 ${ctx.form_step}` : ctx.job_question || "课题概览",
            ctx.candidate_title,
          ]
            .filter(Boolean)
            .join(" · "),
          "assistant-context",
        ),
      );
      if (turn.status === "answered") {
        if ((turn.answer || "").length > 160) {
          entry.append(el("p", preview(turn.answer), "assistant-preview"));
          const full = disclosure("展开完整回答", "answer:" + turn.request_id, data);
          full.append(el("p", turn.answer, "assistant-answer"));
          entry.append(full);
        } else entry.append(el("p", turn.answer, "assistant-answer"));
      } else
        entry.append(
          el(
            "p",
            errorText[turn.error] ||
              errors[turn.error] ||
              {
                running: "请求已登记，等待答复。未重复发起调用。",
                unknown: "响应不确定，请查询原请求。",
                blocked: "当前无法调用模型。",
              }[turn.status] ||
              "回答暂不可用。",
            "assistant-answer",
          ),
        );
      if (turn.status === "answered") {
        controls({ ...turn, sources: [] }, entry, project);
        if (turn.sources?.length) controls({ ...turn, actions: [] }, basis, project);
      }
      if (!turn.local && ShushuGuide.snapshotNote)
        basis.append(el("p", ShushuGuide.snapshotNote(ctx.research_state), "assistant-context"));
      if (turn.context?.source_identity_exclusions?.length) {
        const excluded = el("div", undefined, "assistant-identity-exclusions");
        excluded.append(el("p", "以下材料有来源标识冲突，正文未提供给本次问答：", "muted"));
        turn.context.source_identity_exclusions.forEach((source) =>
          excluded.append(
            action("核对来源：" + source.title, () => {
              if (state.project === project) return openDocument(source.id);
            }),
          ),
        );
        basis.append(excluded);
      }
      entry.append(basis);
      if (turn.local) entry.append(el("small", "本地使用帮助 · 未调用模型 · 仅本次登录保留", "muted"));
      if (turn.accounted_usd > 0)
        entry.append(
          el(
            "small",
            `${turn.cost_known ? "记录费用" : "保留预占"} $${turn.accounted_usd.toFixed(6)} · 辅助回答，未经独立科研复核`,
            "muted",
          ),
        );
      if (["running", "unknown"].includes(turn.status))
        entry.append(action("查询原请求状态", () => recover(turn.request_id)));
      return entry;
    };
    if (data.pending) {
      list.append(
        el(
          "p",
          data.pending.sent
            ? "鼠鼠正在阅读当前上下文…你可以继续浏览工作台。"
            : "连接中断，尚未确认请求结果。请先查询原请求，不要重复发送。",
          "assistant-progress",
        ),
      );
      if (!data.pending.sent) list.append(action("查询原请求状态", () => recover(data.pending.request_id)));
    }
    if (selected) list.append(renderTurn(selected));
    if (!selected && !data.pending)
      list.append(el("p", "点上方“下一步”继续，或在下方问鼠鼠。", "assistant-empty"));
    const older = data.turns.filter((turn) => turn !== selected);
    if (older.length) {
      const history = el("details", undefined, "assistant-history");
      history.open = data.historyOpen;
      history.append(el("summary", `历史问答 · ${older.length} 条`));
      older
        .slice()
        .reverse()
        .forEach((turn) => {
          const item = disclosure(preview(turn.question, 50), "turn:" + turn.request_id, data);
          item.append(renderTurn(turn));
          history.append(item);
        });
      history.addEventListener("toggle", () => {
        if (history.isConnected !== false) data.historyOpen = history.open;
      });
      list.append(history);
    }
    updateComposer();
    // Background history refresh never steals the task or the member's reading position.
    body.scrollTop = focusLatest ? 0 : scroll;
  }
  function merge(turn) {
    const data = current();
    const index = data.turns.findIndex((t) => t.request_id === turn.request_id);
    if (index >= 0 && data.turns[index].status !== "running" && turn.status === "running") return;
    if (index >= 0) data.turns[index] = turn;
    else data.turns.push(turn);
    data.selectedId = turn.request_id;
  }
  async function recover(id) {
    const project = state.project,
      stamp = generation;
    try {
      const turn = await api(`/api/projects/${project}/assistant/turns/${id}`);
      if (project !== state.project || stamp !== generation) return;
      const data = current();
      // An older turn's status query must not unlock another paid request.
      // A running reply is not settlement of the matching request either.
      if (data.pending?.request_id === id && turn.status !== "running") data.pending = null;
      merge(turn);
      renderConversation({ focusLatest: true });
      $("#assistant-error").textContent = "已查询原请求，未发起新的模型调用。";
    } catch (error) {
      if (project !== state.project || stamp !== generation) return;
      $("#assistant-error").textContent =
        error.status === 404 ? "原请求状态待确认。请稍后查询，或打开“核查未确认请求”。" : error.message;
    }
  }
  async function loadHistory() {
    if (!state.token || !state.project || current().loaded) return;
    const project = state.project,
      stamp = generation;
    try {
      const turns = await api(`/api/projects/${project}/assistant/turns`);
      if (project !== state.project || stamp !== generation) return;
      const data = current();
      // Do not overwrite a response which arrived while history was loading.
      const byId = new Map(turns.map((t) => [t.request_id, t]));
      data.turns.forEach((t) => {
        const saved = byId.get(t.request_id);
        if (!saved || (saved.status === "running" && t.status !== "running")) byId.set(t.request_id, t);
      });
      data.turns = [...byId.values()];
      data.loaded = true;
      renderConversation();
    } catch (error) {
      if (project === state.project && stamp === generation)
        $("#assistant-error").textContent = error.message;
    }
  }
  window.recoverShushuAssistant = async (id) => {
    if (!canUse()) return;
    launcher.click();
    await recover(id);
  };
  window.updateShushuAssistant = () => {
    launcher.hidden = !canUse() || opened;
    launcher.disabled = !canUse();
    if (!canUse()) {
      close({ restoreFocus: false });
      $("#assistant-send").disabled = true;
      return;
    }
    floating.sync();
    if (lastProject !== state.project) {
      if (sessions.has(lastProject)) sessions.get(lastProject).draft = $("#assistant-question").value;
      lastProject = state.project;
      generation++;
      $("#assistant-question").value = current().draft;
      $("#assistant-error").textContent = "";
      renderConversation();
      if (opened) loadHistory();
    }
    const project = state.projects.find((p) => p.id === state.project);
    const context = guideContext(),
      read = context.candidateRead,
      blocked = state.view === "opportunities" && ["loading", "failed"].includes(read?.status),
      guide = ShushuGuide.forContext(context);
    const scope = [
      project?.name || "未进入课题",
      formStep() ? `新调研 · 步骤 ${formStep()}` : state.job?.request?.question,
      state.view === "opportunities" ? (blocked ? read.title : state.card?.candidate.content.title) : null,
    ]
      .filter(Boolean)
      .join(" / ");
    const signature = JSON.stringify([
      guide,
      ShushuGuide.taskMetrics(context),
      scope,
      state.model?.configured,
      state.view,
      state.job?.id,
      state.job?.status,
      state.detailTab,
    ]);
    const scopeNote = blocked
      ? read.status === "loading"
        ? "正在读取所选候选。研究问答暂缓，输入的问题会保留；使用帮助仍可提问。"
        : "所选候选尚未读取成功。请在详情中重新读取，再围绕这张候选提问。使用帮助仍可用。"
      : state.view === "opportunities" && state.card?.candidate
        ? "围绕这张候选的已保存材料回答。切换候选会更新范围，已有回答保留原范围。"
        : "围绕当前课题与所选调研回答。未提交的表单草稿不会自动附带。";
    $("#assistant-context-note").textContent = scopeNote;
    $("#assistant-scope-state").textContent = blocked ? scopeNote : "";
    panel.dataset.contextState = blocked ? read.status : "ready";
    if (signature !== guideSignature) {
      guideSignature = signature;
      if ($("#assistant-scope").textContent !== scope) $("#assistant-scope-details").open = false;
      $("#assistant-scope").textContent = scope;
      $("#assistant-scope-summary").textContent = [
        project?.name || "未进入课题",
        formStep()
          ? `新调研 · 步骤 ${formStep()}`
          : state.job?.id
            ? `调研 #${state.job.id.slice(0, 8)}`
            : null,
        state.view === "opportunities" ? (blocked ? read.title : state.card?.candidate.content.title) : null,
      ]
        .filter(Boolean)
        .join(" · ");
      $("#assistant-step-title").textContent = guide.title;
      const metrics = ShushuGuide.taskMetrics(context);
      $("#assistant-task-metrics").replaceChildren(
        ...metrics.map(({ label, value }) => {
          const item = el("div");
          item.append(el("strong", value), el("span", label));
          return item;
        }),
      );
      $("#assistant-task-metrics").hidden = !metrics.length;
      $("#assistant-step-text").textContent = metrics.length
        ? state.detailTab === "experiment"
          ? "核对设备与数据条件，再按方案试跑。"
          : "逐篇阅读材料，核对原文与研究条件。"
        : preview(guide.text, 60);
      $("#assistant-step-full").textContent = guide.text;
      const pageIndex = { literature: 1, atlas: 1, opportunities: 2, evaluations: 3 };
      const stage =
        state.view === "opportunities" &&
        state.detailTab === "experiment" &&
        state.card?.candidate &&
        !blocked
          ? 3
          : formStep()
            ? 0
            : (pageIndex[state.view] ?? (state.job ? (state.job.result?.candidate_ids?.length ? 2 : 1) : 0));
      $("#assistant-task-status").textContent = blocked
        ? read.status === "loading"
          ? "读取中"
          : "读取失败"
        : {
            queued: "等待执行",
            running: "调研进行中",
            needs_attention: "需要处理",
            cancelled: "已停止",
            awaiting_review: "待复核",
          }[state.job?.status] || "操作指引";
      $("#assistant-workflow").replaceChildren(
        ...["理清问题", "读材料", "核对候选", "验证与复核"].map((label, index) => {
          const item = el("li", label);
          if (index === stage) item.setAttribute("aria-current", "step");
          return item;
        }),
      );
      const keys = [...guide.actions];
      if (
        state.view === "overview" &&
        state.job?.result?.candidate_ids?.length &&
        keys.includes("candidates")
      )
        keys.unshift(...keys.splice(keys.indexOf("candidates"), 1));
      $("#assistant-step-actions").replaceChildren(
        ...keys.slice(0, 2).map((key, index) => {
          const button = action((index === 0 ? "下一步：" : "") + names[key], () => navigate(key));
          button.classList.add(index === 0 ? "assistant-next" : "assistant-alternative");
          return button;
        }),
      );
      $("#assistant-model-note").textContent = state.model?.configured
        ? "发送时使用课题模型，附带当时的候选反证状态、最多六份材料节选及相同研究状态最近两次问答；未提供范围会说明，不实时联网检索。"
        : "操作指引免费可用。研究问答需要先配置课题模型并开启资料外发权限。";
    }
    updateComposer();
  };
  launcher.addEventListener("click", (event) => {
    if (!canUse() || floating.consumeClick(event)) return;
    opened = true;
    panel.hidden = false;
    launcher.hidden = true;
    launcher.setAttribute("aria-expanded", "true");
    document.body.classList.add("assistant-floating-open");
    floating.sync();
    updateShushuAssistant();
    renderConversation();
    loadHistory();
    $("#assistant-drag-handle").focus({ preventScroll: true });
  });
  function close({ restoreFocus = true } = {}) {
    opened = false;
    panel.hidden = true;
    launcher.setAttribute("aria-expanded", "false");
    document.body.classList.remove("assistant-floating-open");
    launcher.hidden = !canUse();
    floating.sync();
    if (restoreFocus && canUse()) launcher.focus();
  }
  $("#assistant-close").addEventListener("click", close);
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  });
  $("#assistant-question").addEventListener("input", () => {
    current().draft = $("#assistant-question").value;
  });
  $("#assistant-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!canUse()) return;
    const data = current(),
      project = state.project,
      stamp = generation;
    const question = $("#assistant-question").value.trim();
    if (!question) return;
    const local = ShushuGuide.answer(question, guideContext());
    if ($("#assistant-mode").value === "help" || local) {
      const response = local || {
        answer:
          "这个问题超出了本地使用帮助的范围，我还没有分析它。\n可以问我“如何使用”“下一步做什么”或“如何配置模型”。如果需要分析论文、候选或实验，请切换到“研究问答”；界面会先显示模型与权限是否就绪。",
        actions: ["guide"],
      };
      merge({
        request_id: crypto.randomUUID(),
        question,
        status: "answered",
        local: true,
        ...response,
        sources: [],
        context: {
          job_id: formStep() ? null : state.job?.id,
          job_question: state.job?.request?.question,
          form_step: formStep(),
          candidate_title:
            state.view === "opportunities"
              ? guideContext().candidateRead?.title || state.card?.candidate.content.title
              : null,
          candidate_id:
            state.view === "opportunities" &&
            !["loading", "failed"].includes(guideContext().candidateRead?.status)
              ? state.card?.candidate.id || null
              : null,
        },
      });
      $("#assistant-question").value = "";
      data.draft = "";
      $("#assistant-error").textContent = "";
      renderConversation({ focusLatest: true });
      return;
    }
    if (
      data.pending ||
      !ShushuGuide.availability({ ...guideContext(), configured: state.model?.configured }).ready
    )
      return;
    const request = {
      request_id: crypto.randomUUID(),
      question,
      job_id: formStep() ? null : state.job?.id || null,
      form_step: formStep(),
      candidate_id: state.view === "opportunities" ? state.card?.candidate.id || null : null,
      page: state.view,
      max_usd: Number($("#assistant-budget").value),
    };
    data.pending = { ...request, sent: true };
    data.selectedId = null;
    $("#assistant-error").textContent = "";
    renderConversation({ focusLatest: true });
    try {
      const turn = await api(`/api/projects/${project}/assistant/turns`, {
        method: "POST",
        body: JSON.stringify(request),
        onIntent: (id) => {
          request.request_id = id;
          if (data.pending) data.pending.request_id = id;
        },
      });
      if (project !== state.project || stamp !== generation) {
        if (data.pending?.request_id === request.request_id) data.pending = null;
        data.loaded = false;
        if (sessions.get(project) === data && project === state.project && opened) loadHistory();
        return;
      }
      if (data.pending?.request_id === request.request_id) {
        if (turn.status === "running") data.pending.sent = false;
        else data.pending = null;
      }
      merge(turn);
      if ($("#assistant-question").value.trim() === question) {
        $("#assistant-question").value = "";
        data.draft = "";
      }
      renderConversation({ focusLatest: true });
    } catch (error) {
      if (project !== state.project || stamp !== generation) {
        if (data.pending?.request_id === request.request_id) data.pending.sent = false;
        data.loaded = false;
        if (sessions.get(project) === data && project === state.project && opened) {
          renderConversation();
          loadHistory();
        }
        return;
      }
      // Recovery may have settled this request while the POST was still in
      // transit. Ignore that late transport failure and keep the saved answer.
      if (data.pending?.request_id !== request.request_id) return;
      if (error.request_not_sent || (error.status && error.status < 500)) data.pending = null;
      else data.pending.sent = false;
      $("#assistant-error").textContent = error.message;
      renderConversation();
    }
  });
  $("#logout").addEventListener("click", () => {
    generation++;
    sessions.clear();
    floating.reset();
    $("#assistant-mode").value = "help";
    lastProject = null;
    guideSignature = "";
    $("#assistant-question").value = "";
    $("#assistant-error").textContent = "";
    updateShushuAssistant();
    renderConversation();
  });
  $("#investigation-builder").addEventListener("toggle", () => updateShushuAssistant());
  $("#assistant-mode").addEventListener("change", () => {
    $("#assistant-error").textContent = "";
    updateComposer();
  });
  $("#assistant-prompts").replaceChildren(
    ...["下一步做什么", "如何阅读论文证据"].map((question) =>
      action(question, () => {
        if (!canUse()) return;
        $("#assistant-question").value = question;
        current().draft = question;
        $("#assistant-question").focus();
      }),
    ),
  );
  updateShushuAssistant();
})();
