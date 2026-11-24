"use strict";
const visualState = {
  atlasMode: "tree",
  treeMode: "queries",
  selectedDoc: null,
  comparisonId: null,
  selectedFacet: null,
  confirmed: false,
  evidenceMode: "graph",
  stage: null,
  jobId: null,
  scope: "current",
};
const verdictText = { supported: "已有覆盖", different: "条件不同", unknown: "证据不足" };
const stageStatus = {
  done: "执行完成",
  active: "执行中",
  skipped: "本轮未启用",
  pending: "尚未执行",
  failed: "中断 / 待处理",
  partial: "已执行 · 有缺口",
  empty: "未形成比较",
};
let atlasReadingState = { scope: null, documents: {}, choices: {} };
function atlasReadingScope(job) {
  const scope = JSON.stringify([catalogScope(), state.actorId, job?.id || null]);
  if (atlasReadingState.scope !== scope) atlasReadingState = { scope, documents: {}, choices: {} };
  return scope;
}
function atlasReadingSelection(key, ids) {
  const selected = atlasReadingState.documents[key];
  if (!ids.includes(selected)) atlasReadingState.documents[key] = null;
  return atlasReadingState.documents[key];
}
function visualTabs(options, current, onSelect) {
  const bar = el("div", undefined, "visual-tabs");
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "选择可视化视图");
  const group = options.map(([id]) => id).join(":");
  bar.dataset.viewGroup = group;
  options.forEach(([id, title]) => {
    const b = action(title, async () => {
      const host = bar.closest(".view") || bar.parentElement;
      const project = state.project,
        token = state.token,
        actor = state.actorId;
      const scope = typeof catalogScope === "function" ? catalogScope() : null;
      const opening = typeof modalRevision === "number" ? modalRevision : null;
      await onSelect(id);
      // The view is rebuilt after selection; keep keyboard users on the chosen control.
      if (
        !host?.isConnected ||
        state.project !== project ||
        state.token !== token ||
        state.actorId !== actor ||
        (scope !== null && scope !== catalogScope()) ||
        (opening !== null && opening !== modalRevision) ||
        $("#modal")?.open
      )
        return;
      const updated = [...host.querySelectorAll(".visual-tabs")].find(
        (node) => node.dataset.viewGroup === group,
      );
      [...(updated?.querySelectorAll("button") || [])]
        .find((node) => node.dataset.viewKey === id)
        ?.focus({ preventScroll: true });
    });
    b.dataset.viewKey = id;
    b.setAttribute("aria-pressed", String(id === current));
    bar.append(b);
  });
  return bar;
}
function atlasLabeledSelect(title, id, input) {
  const label = el("label", title, "atlas-select-field");
  input.id = id;
  label.htmlFor = id;
  label.append(input);
  return label;
}
function atlasViewSwitcher(current, onSelect) {
  const options = [
    ["tree", "研究树", "按检索路径或主题展开材料"],
    ["network", "检索关系网", "查看查询命中或主题归属"],
    ["citations", "论文引用网", "追踪已记录的有向引用"],
    ["evolution", "工作演进", "阅读关系提议与两端原文"],
    ["rounds", "跨轮次变化", "对比新增、共同与未再命中"],
  ];
  const tabs = visualTabs(options, current, onSelect);
  tabs.classList.add("atlas-view-switcher");
  tabs.setAttribute("aria-label", "研究版图视图");
  options.forEach(([id, title, description], index) => {
    const button = tabs.children[index],
      note = el("small", description);
    note.id = "atlas-mode-help-" + id;
    button.setAttribute("aria-label", title);
    button.setAttribute("aria-describedby", note.id);
    button.append(note);
  });
  return tabs;
}
function visualInspector() {
  const n = el("aside", undefined, "visual-inspector");
  n.setAttribute("aria-live", "polite");
  return n;
}
function revealInspector(node) {
  node.setAttribute("tabindex", "-1");
  node.focus({ preventScroll: true });
  const bounds = node.getBoundingClientRect();
  if (bounds.top < 120 || bounds.top >= window.innerHeight - 96)
    node.scrollIntoView({ block: "start", behavior: "instant" });
}
function visualScope(job) {
  return el(
    "p",
    job
      ? "选中调研：" +
          job.created_at.slice(0, 10) +
          " · " +
          job.request.date_from +
          " 至 " +
          job.request.date_to +
          " · " +
          (job.request.mode === "collect" ? "材料收集" : "模型分析，判断待复核")
      : "当前课题 · 尚无调研记录",
    "visual-scope",
  );
}
function renderWorkflow(job) {
  const wrap = el("section", undefined, "workflow-visual");
  wrap.append(el("h3", "调研执行流程"), el("p", "点击步骤，查看实际产出、检索范围与下一步操作。", "muted"));
  if (visualState.jobId !== job.id) {
    visualState.stage = null;
    visualState.jobId = job.id;
    visualState.followExecution = true;
  }
  const steps = LedgerVisualData.workflowSteps(job, ResearchUX.stages(job));
  const flow = el("ol", undefined, "workflow-track"),
    detail = visualInspector();
  detail.classList.add("workflow-detail");
  detail.setAttribute("tabindex", "0");
  detail.setAttribute("aria-label", "步骤产出与检索记录，可滚动阅读");
  const follow = action("跟随当前进度", () => {
    visualState.followExecution = true;
    select(job.stage);
    follow.setAttribute("aria-pressed", "true");
  });
  follow.classList.add("follow-execution");
  follow.setAttribute("aria-pressed", String(visualState.followExecution !== false));
  follow.disabled = !steps.some((step) => step.key === job.stage);
  wrap.append(follow);
  const select = (key) => {
    visualState.stage = key;
    flow
      .querySelectorAll("button")
      .forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.stage === key)));
    const step = steps.find((s) => s.key === key);
    detail.replaceChildren(el("h3", step.name + " · " + stageStatus[step.status]));
    if (step.status === "empty")
      detail.append(
        el("p", "没有形成已有工作比较。请检查来源连接、范围和预算，或补充论文后重新核对。", "banner"),
      );
    if (step.status === "skipped") {
      detail.append(
        el(
          "p",
          job.request.mode === "collect"
            ? "这轮只收集文献。该步骤没有产生分析结论。"
            : "本轮没有提出候选，因此未执行针对候选的反证。已有工作检查仍应在后续形成候选时补做。",
        ),
        action("了解候选发现", discoveryHelp),
      );
      return;
    }
    if (step.status === "failed")
      detail.append(
        el(
          "p",
          errors[job.error] || job.error || "这一步未成功取得材料。请检查下方来源状态和运行记录。",
          "banner",
        ),
      );
    if (key === "plan") {
      detail.append(el("p", job.request.question));
      if (job.request.conditions) {
        const conditions = job.request.conditions;
        detail.append(
          el(
            "p",
            "本轮结构化条件（成员声明）：" +
              Object.entries(intakeLabels)
                .map(
                  ([key, label]) =>
                    `${label}：${conditions[key] === null || conditions[key] === "" ? "未知" : conditions[key]}`,
                )
                .join("；"),
          ),
        );
      }
      detail.append(el("p", "补充条件与周期：" + job.request.resources));
      const queries = job.result.queries || [...new Set((job.attempts || []).map((a) => a.query))];
      queries.forEach((q) => detail.append(el("pre", q)));
      detail.append(
        el(
          "p",
          "边界：" +
            job.request.date_from +
            " 至 " +
            job.request.date_to +
            "；数据源：" +
            job.request.sources.join("、"),
          "muted",
        ),
      );
    } else if (key === "retrieve" || key === "countercheck") {
      const attempts = (job.attempts || []).filter((a) =>
        key === "retrieve" ? a.stage === "discovery" : a.stage?.startsWith("counter:"),
      );
      if (!attempts.length) detail.append(el("p", "该步骤尚无检索记录。"));
      if (attempts.length)
        detail.append(
          el(
            "p",
            `${attempts.length} 条检索记录 · ${attempts.filter((a) => a.status === "succeeded").length} 条成功 · ${attempts.filter((a) => a.status === "rate_limited").length} 条限流`,
            "flow-attempt-summary",
          ),
        );
      const remaining = el("details", undefined, "flow-more-attempts");
      remaining.append(el("summary", `展开其余 ${Math.max(0, attempts.length - 3)} 条检索记录`));
      attempts.forEach((a, index) => {
        const row = el("div", undefined, "flow-attempt");
        row.append(
          tag(a.source),
          tag(labels[a.status] || a.status),
          el("b", a.query),
          el(
            "p",
            (a.document_ids || []).length +
              " 个材料版本 · " +
              LedgerVisualData.coverageLabel(a) +
              " · " +
              a.date_from +
              " 至 " +
              a.date_to,
          ),
        );
        (index < 3 ? detail : remaining).append(row);
      });
      if (attempts.length > 3) detail.append(remaining);
      detail.append(
        action("打开研究版图", () => changeView("atlas")),
        action("查看完整运行记录", () => changeView("audit")),
      );
    } else if (key === "synthesize") {
      detail.append(
        el("p", job.result.analysis_available ? job.result.summary : "尚无可展示的语义分析结果。"),
        el("p", (job.result.candidate_ids || []).length + " 个本轮候选。"),
        action("查看候选方向", () => changeView("opportunities")),
      );
    } else {
      const s = ResearchUX.summarize(job, state.documents);
      detail.append(
        el(
          "p",
          s.papers.length +
            " 个论文/报告版本，" +
            s.candidateCount +
            " 个本轮候选。下一步：核对已有工作与证据。",
        ),
        action("阅读本轮论文", viewCurrentPapers),
      );
    }
  };
  steps.forEach((step, i) => {
    const li = el("li", undefined, step.status),
      b = action("", () => {
        visualState.followExecution = false;
        follow.setAttribute("aria-pressed", "false");
        select(step.key);
      });
    b.dataset.stage = step.key;
    if (step.key === job.stage) b.setAttribute("aria-current", "step");
    b.append(el("small", "0" + (i + 1)), el("b", step.name), el("span", stageStatus[step.status]));
    li.append(b);
    flow.append(li);
  });
  wrap.append(flow, detail);
  select(
    LedgerVisualData.selectedStage(
      steps,
      visualState.followExecution === false ? visualState.stage : null,
      job.stage,
    ),
  );
  return wrap;
}
// Fixed-position SVG relationships plus an equivalent keyboard-accessible list.
function relationshipCanvas(nodes, edges, onSelect, compact = false) {
  if (nodes[0]?.atlas) return atlasRelationshipCanvas(nodes, edges, onSelect);
  const wrap = el("div", undefined, "relationship-canvas" + (compact ? " compact-graph" : ""));
  const ns = "http://www.w3.org/2000/svg",
    svg = document.createElementNS(ns, "svg");
  const height = Math.max(320, ...nodes.map((n) => n.y + 82));
  svg.setAttribute("viewBox", `0 0 ${compact ? 560 : 900} ${height}`);
  svg.setAttribute("role", "group");
  svg.setAttribute("aria-label", "关系图，节点可使用 Tab 和回车选择");
  const make = (tag, attrs, text) => {
    const n = document.createElementNS(ns, tag);
    Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, String(v)));
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const lookup = new Map(nodes.map((n) => [n.id, n])),
    nodeElements = new Map(),
    edgeElements = [];
  const select = (n) => {
    svg.setAttribute("data-has-selection", "true");
    nodeElements.forEach((element, id) => element.setAttribute("aria-pressed", String(id === n.id)));
    edgeElements.forEach(({ edge, path }) =>
      path.setAttribute("data-linked", String(edge.from === n.id || edge.to === n.id)),
    );
    onSelect(n);
  };
  edges.forEach((e) => {
    const a = lookup.get(e.from),
      b = lookup.get(e.to);
    if (!a || !b) return;
    const x1 = a.x + (compact ? 110 : 220),
      y1 = a.y + (compact ? 64 : 30),
      x2 = b.x + (compact ? 110 : 0),
      y2 = b.y + (compact ? 0 : 30);
    const path = make("path", {
      d: compact
        ? `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`
        : `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`,
      class: "graph-edge " + (e.kind || ""),
      fill: "none",
    });
    svg.append(path);
    edgeElements.push({ edge: e, path });
    if (e.label)
      svg.append(
        make(
          "text",
          { x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 5, class: "edge-label", "text-anchor": "middle" },
          e.label,
        ),
      );
  });
  nodes.forEach((n) => {
    const g = make("g", {
      transform: `translate(${n.x},${n.y})`,
      class: "graph-node " + (n.kind || ""),
      tabindex: 0,
      role: "button",
      "aria-label": n.label,
      "aria-pressed": "false",
    });
    g.append(make("title", {}, n.label), make("rect", { width: 220, height: 64, rx: 7 }));
    const chars = Array.from(n.label),
      lines = [];
    let line = "",
      width = 0;
    for (const char of chars) {
      const size = /[^\x00-\x7F]/.test(char) ? 2 : 1;
      if (width + size > 28) {
        lines.push(line);
        line = "";
        width = 0;
      }
      line += char;
      width += size;
    }
    if (line) lines.push(line);
    for (let i = 0; i < 2; i++)
      g.append(
        make("text", { x: 12, y: 25 + i * 20 }, (lines[i] || "") + (i === 1 && lines.length > 2 ? "…" : "")),
      );
    nodeElements.set(n.id, g);
    g.addEventListener("click", () => select(n));
    g.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        select(n);
      }
    });
    svg.append(g);
  });
  wrap.append(svg);
  const list = el("details", undefined, "graph-list");
  list.open = false;
  list.append(el("summary", "用列表浏览图中节点"));
  nodes.forEach((n) => list.append(action(n.label, () => select(n))));
  wrap.append(list);
  return wrap;
}
const atlasGraphObservers = new Set();
let atlasGraphSerial = 0;
function atlasPaperMeta(doc) {
  return (
    (doc.content.published_on || "日期未知") +
    " · " +
    (scopeNames[doc.content.text_kind] || "材料") +
    " · " +
    (kindNames[doc.content.kind] || "文献")
  );
}
function atlasRelationshipCanvas(nodes, edges, onSelect) {
  atlasGraphObservers.forEach((o) => o.disconnect());
  atlasGraphObservers.clear();
  // Native text cards keep long research titles readable at the actual container width.
  const wrap = el("section", undefined, "atlas-map");
  const legend = el("div", undefined, "atlas-map-legend");
  const relation =
    edges[0]?.description ||
    (edges[0]?.label === "引用 →"
      ? "引用方 → 被引用方"
      : edges[0]?.label === "归入主题"
        ? "分析主题 → 归入材料"
        : "检索式 → 命中材料");
  legend.append(el("b", relation), el("span", "点选卡片，查看来源与原文"));
  const canvas = el("div", undefined, "atlas-map-canvas");
  canvas.setAttribute("role", "group");
  canvas.setAttribute("aria-label", relation + "关系图");
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("atlas-map-lines");
  const make = (name, attrs) => {
    const node = document.createElementNS(ns, name);
    Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
    return node;
  };
  const markerId = "atlas-arrow-" + ++atlasGraphSerial;
  const defs = make("defs", {}),
    marker = make("marker", {
      id: markerId,
      viewBox: "0 0 10 10",
      refX: 9,
      refY: 5,
      markerWidth: 6,
      markerHeight: 6,
      orient: "auto-start-reverse",
    });
  marker.append(make("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: "var(--accent)" }));
  defs.append(marker);
  svg.append(defs);
  const targets = el("div", undefined, "atlas-map-targets"),
    buttons = new Map(),
    lines = [];
  let selected = nodes.some((n) => n.id === visualState.selectedDoc) ? visualState.selectedDoc : null;
  const select = (n) => {
    selected = n.id;
    buttons.forEach((b, id) => b.setAttribute("aria-pressed", String(id === n.id)));
    lines.forEach(({ edge, path }) =>
      path.classList.toggle("is-linked", edge.from === n.id || edge.to === n.id),
    );
    onSelect(n);
  };
  nodes.forEach((n, i) => {
    const card = action("", () => select(n));
    card.className = "atlas-paper" + (i === 0 ? " atlas-paper-origin" : "");
    card.setAttribute("aria-label", n.label);
    card.dataset.atlasNode = n.id;
    card.setAttribute("aria-pressed", String(n.id === selected));
    card.title = n.label;
    const header = el("span", undefined, "atlas-paper-heading");
    header.append(
      el("span", n.role || (i === 0 ? "起点" : "关联材料")),
      el("span", i === 0 ? "起点" : String(i).padStart(2, "0"), "atlas-paper-number"),
    );
    card.append(
      header,
      el("strong", n.label, "atlas-paper-title"),
      el("span", n.meta || (i === 0 ? "选择关联，追溯证据" : "点击查看材料详情"), "atlas-paper-meta"),
    );
    buttons.set(n.id, card);
    if (i === 0) canvas.append(card);
    else targets.append(card);
  });
  canvas.prepend(svg);
  canvas.append(targets);
  edges.forEach((edge) => {
    const path = make("path", {
      fill: "none",
      class: "atlas-map-edge",
      "marker-end": "url(#" + markerId + ")",
    });
    svg.append(path);
    lines.push({ edge, path });
  });
  const draw = () => {
    if (!canvas.isConnected || !canvas.clientWidth) return;
    const bounds = canvas.getBoundingClientRect(),
      narrow = bounds.width < 620;
    canvas.classList.toggle("is-narrow", narrow);
    svg.setAttribute("viewBox", `0 0 ${canvas.clientWidth} ${canvas.clientHeight}`);
    lines.forEach(({ edge, path }) => {
      const from = buttons.get(edge.from)?.getBoundingClientRect(),
        to = buttons.get(edge.to)?.getBoundingClientRect();
      if (!from || !to) return;
      const y1 = from.top - bounds.top + from.height / 2,
        y2 = to.top - bounds.top + to.height / 2;
      const x1 = (narrow ? from.left : from.right) - bounds.left,
        x2 = to.left - bounds.left;
      const mid = narrow ? 16 : (x1 + x2) / 2;
      path.setAttribute(
        "d",
        narrow
          ? `M ${x1} ${y1} H ${mid + 10} Q ${mid} ${y1} ${mid} ${y1 + 10} V ${y2 - 10} Q ${mid} ${y2} ${mid + 10} ${y2} H ${x2 - 4}`
          : `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2 - 4} ${y2}`,
      );
      path.classList.toggle("is-linked", edge.from === selected || edge.to === selected);
    });
  };
  const observer = new ResizeObserver(draw);
  observer.observe(canvas);
  buttons.forEach((b) => observer.observe(b));
  atlasGraphObservers.add(observer);
  wrap.append(legend, canvas);
  return wrap;
}
function showDocumentInspector(node, doc, job, options = {}) {
  visualState.selectedDoc = doc.id;
  node.replaceChildren(
    el("h3", doc.content.title),
    tag(scopeNames[doc.content.text_kind] || doc.content.text_kind),
    el(
      "p",
      (doc.content.published_on || "日期未知") + " · " + (kindNames[doc.content.kind] || doc.content.kind),
    ),
  );
  if (options.context) node.prepend(el("p", options.context, "atlas-reading-context"));
  if (options.onReturn) node.append(action("返回图中材料", options.onReturn));
  const note = job?.result?.work_notes?.find((w) => w.document_id === doc.id);
  if (doc.content.text_kind === "full_text") node.append(documentCoverageNotice(doc));
  if (note) {
    node.append(tag("模型阅读笔记 · 待复核"));
    ["task", "method", "data", "finding", "limitation"].forEach((k) =>
      node.append(
        readingNote(
          { task: "任务", method: "方法", data: "数据", finding: "发现", limitation: "限制 / 未报告" }[k],
          note[k],
          110,
        ),
      ),
    );
    (note.quotes || []).forEach((q) => node.append(readingNote("笔记引文", q.quote, 150, "blockquote")));
  } else node.append(el("p", "尚无阅读笔记，可先查看原文并标记相关性。"));
  node.append(
    action("阅读保存的原文与来源", () => {
      if (options.isCurrent && !options.isCurrent()) return;
      return openDocument(doc.id);
    }),
  );
  if (doc.content.reference_source) {
    const link = el("a", "查看引用元数据来源 ↗");
    link.href = doc.content.reference_source;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    node.append(el("p", "引用字段取自当前文档版本的来源元数据。"), link);
  }
}
let atlasMetadataRequest = 0;
async function renderAtlas() {
  const host = $("#atlas-content");
  if (!host || state.view !== "atlas") return;
  const request = ++atlasMetadataRequest,
    project = state.project,
    epoch = catalogScope(),
    job = state.job,
    jobSnapshot = JSON.stringify(job),
    revision = state.directoryRevision;
  const current = () =>
    request === atlasMetadataRequest &&
    project === state.project &&
    epoch === catalogScope() &&
    (job === state.job || jobSnapshot === JSON.stringify(state.job)) &&
    revision === state.directoryRevision &&
    state.view === "atlas" &&
    !!state.token;
  atlasGraphObservers.forEach((observer) => observer.disconnect());
  atlasGraphObservers.clear();
  const loading = el("p", "正在读取完整材料元数据…", "scope-note");
  loading.setAttribute("role", "status");
  host.replaceChildren(loading);
  host.setAttribute("aria-busy", "true");
  try {
    const documents = await catalogSync.loadFull(api, root(), epoch, current, {
      items: state.documents,
      revision,
    });
    if (!current()) return;
    renderAtlasContent(documents);
  } catch (error) {
    if (!current()) return;
    const failure = emptyState("图谱材料尚未完整载入", error.message);
    failure.setAttribute("role", "alert");
    host.replaceChildren(
      failure,
      action("重试读取", renderAtlas),
      action("载入最新目录", () =>
        refresh()
          .then(renderAtlas)
          .catch((e) => showNotice(e.message, true)),
      ),
    );
  } finally {
    if (current()) host.removeAttribute("aria-busy");
  }
}
function renderAtlasContent(documents) {
  atlasGraphObservers.forEach((o) => o.disconnect());
  atlasGraphObservers.clear();
  const host = $("#atlas-content");
  if (!host) return;
  host.replaceChildren();
  const job = state.job,
    all = documents;
  const readingScope = atlasReadingScope(job),
    token = state.token,
    project = state.project,
    mode = visualState.atlasMode,
    treeMode = visualState.treeMode,
    materialScope = visualState.scope;
  let docs = visualState.scope === "current" && job ? ResearchUX.summarize(job, all).documents : all;
  const toolbar = el("div", undefined, "visual-toolbar"),
    scope = el("select");
  scope.setAttribute("aria-label", "版图材料范围");
  [
    ["current", "本轮材料"],
    ["all", "整个课题"],
  ].forEach(([v, t]) => {
    const o = el("option", t);
    o.value = v;
    scope.append(o);
  });
  scope.value = visualState.scope;
  scope.addEventListener("change", () => {
    visualState.scope = scope.value;
    renderAtlas();
  });
  toolbar.append(
    atlasLabeledSelect("材料范围", "atlas-material-scope", scope),
    el(
      "p",
      docs.length + " / " + all.length + " 份已载入材料版本 · 图中关系按各视图的真实记录展示",
      "atlas-material-count",
    ),
  );
  host.append(
    toolbar,
    visualScope(job),
    atlasViewSwitcher(visualState.atlasMode, (id) => {
      visualState.atlasMode = id;
      return renderAtlas();
    }),
  );
  if (!docs.length && visualState.atlasMode !== "rounds") {
    host.append(emptyState("当前范围没有材料", "先发起一轮文献收集，或导入论文。"));
    return;
  }
  const split = el("div", undefined, "visual-split"),
    main = el("div", undefined, "visual-main"),
    inspector = visualInspector();
  split.append(main, inspector);
  host.append(split);
  inspector.id = "atlas-document-inspector";
  const current = () =>
    inspector.isConnected &&
    state.view === "atlas" &&
    state.token === token &&
    state.project === project &&
    atlasReadingScope(state.job) === readingScope &&
    visualState.atlasMode === mode &&
    visualState.treeMode === treeMode &&
    visualState.scope === materialScope;
  const prefix = JSON.stringify([mode, treeMode, materialScope]);
  let readingKey,
    visibleIds = [],
    context = "当前阅读范围：研究版图";
  const returnToNode = () => {
    if (!current() || $("#modal")?.open) return;
    const button = [...main.querySelectorAll("[data-atlas-node]")].find(
      (n) => n.dataset.atlasNode === visualState.selectedDoc,
    );
    if (!button) return;
    const group = button.closest("details");
    if (group) group.open = true;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "nearest" });
  };
  const paintSelection = () =>
    main
      .querySelectorAll("[data-atlas-node]")
      .forEach((n) =>
        n.setAttribute("aria-pressed", String(n.dataset.atlasNode === visualState.selectedDoc)),
      );
  const show = (doc) =>
    showDocumentInspector(inspector, doc, job, {
      context,
      isCurrent: current,
      onReturn: mode === "evolution" ? null : returnToNode,
    });
  const bindReading = (key, ids, description, restore = true) => {
    readingKey = prefix + ":" + key;
    visibleIds = ids;
    context = "当前阅读范围：" + description;
    visualState.selectedDoc = restore ? atlasReadingSelection(readingKey, ids) : null;
    inspector.replaceChildren(
      el("p", context, "atlas-reading-context"),
      el("h3", "点选当前图中材料"),
      el("p", "在这里阅读所选材料的来源、笔记与原文。切换范围后，不会沿用图外材料。"),
    );
    const previous = all.find((d) => d.id === visualState.selectedDoc);
    if (previous) show(previous);
  };
  const choose = (doc) => {
    if (!current() || !doc || !visibleIds.includes(doc.id)) return;
    atlasReadingState.documents[readingKey] = doc.id;
    show(doc);
    paintSelection();
    revealInspector(inspector);
  };
  bindReading("empty", [], "尚未选择材料");
  if (visualState.atlasMode === "tree" || visualState.atlasMode === "network") {
    main.append(
      visualTabs(
        [
          ["queries", "按检索路径"],
          ["themes", "按分析主题"],
        ],
        visualState.treeMode,
        (id) => {
          visualState.treeMode = id;
          return renderAtlas();
        },
      ),
    );
    const branches = LedgerVisualData.branches(job, docs, visualState.treeMode);
    const themeCoverage = treeMode === "themes" ? LedgerVisualData.themeCoverage(job, docs) : null;
    if (themeCoverage) {
      const summary = el("section", undefined, "theme-overview");
      summary.id = "atlas-theme-summary";
      summary.setAttribute("aria-label", "分析主题与论文归类");
      summary.append(el("h3", "分析主题"));
      if (themeCoverage.themes) summary.append(tag("主题归类 · 待复核"));
      const counts = el("div", undefined, "theme-counts");
      for (const [value, label] of [
        [themeCoverage.themes, "个已保存主题"],
        [themeCoverage.assigned + " / " + themeCoverage.papers, "份论文已归类"],
        [themeCoverage.unassignedIds.length, "份论文未归类"],
      ]) {
        const metric = el("div");
        metric.append(el("strong", String(value)), el("span", label));
        counts.append(metric);
      }
      summary.append(counts);
      main.append(summary);
    }
    main.append(
      el(
        "p",
        visualState.treeMode === "queries"
          ? "连线表示材料命中的检索式。"
          : "仅展示所选调研保存的主题；同一论文可属于多个主题，论文数按版本去重。未归类材料单独列出。",
        "visual-scope",
      ),
    );
    if (!branches.length) {
      if (themeCoverage) {
        main.setAttribute("data-theme-empty", "true");
        inspector.hidden = true;
        renderThemeRecovery(main, job, themeCoverage, current);
        return;
      }
      main.append(
        emptyState(
          "尚无" + (visualState.treeMode === "themes" ? "语义主题" : "检索路径"),
          visualState.treeMode === "themes"
            ? "需要模型分析或补充材料；这里不会用关键词假装主题。"
            : "当前没有执行记录。",
        ),
      );
      return;
    }
    if (visualState.atlasMode === "tree") {
      const treeBranches = [...branches];
      if (themeCoverage?.unassignedIds.length)
        treeBranches.push({
          id: "unassigned",
          title: "未归类论文",
          semantic: false,
          description: "这些论文未列入所选调研保存的主题，保留为独立材料清单。",
          documentIds: themeCoverage.unassignedIds,
          attempts: [],
        });
      bindReading(
        "tree",
        [...new Set(treeBranches.flatMap((b) => b.documentIds))],
        treeMode === "themes" ? "研究树 · 分析主题" : "研究树 · 检索路径",
      );
      const tree = el("div", undefined, "research-tree");
      const question = el("details", undefined, "tree-root");
      question.append(
        el("summary", "查看本轮研究问题"),
        el("p", job?.request.question || "当前课题", "tree-question"),
      );
      tree.append(question);
      treeBranches.forEach((branch, i) => {
        const group = el("details", undefined, "tree-branch");
        group.open = i === 0;
        group.append(el("summary", branch.title + " · " + branch.documentIds.length + " 个材料版本"));
        if (branch.description) group.append(el("p", branch.description));
        branch.attempts.forEach((a) =>
          group.append(
            el(
              "p",
              a.source + " · " + (labels[a.status] || a.status) + " · " + LedgerVisualData.coverageLabel(a),
              "tree-source",
            ),
          ),
        );
        branch.documentIds.forEach((id) => {
          const doc = docs.find((d) => d.id === id);
          const leaf = action(doc.content.title, () => choose(doc));
          leaf.className = "tree-leaf";
          leaf.dataset.atlasNode = doc.id;
          leaf.setAttribute("aria-pressed", String(doc.id === visualState.selectedDoc));
          leaf.setAttribute("aria-controls", inspector.id);
          leaf.append(
            el(
              "small",
              (kindNames[doc.content.kind] || doc.content.kind) +
                " · " +
                (scopeNames[doc.content.text_kind] || doc.content.text_kind),
            ),
          );
          group.append(leaf);
        });
        if (!branch.documentIds.length)
          group.append(
            el(
              "p",
              treeMode === "themes"
                ? "该主题关联的材料不在当前范围，可切换到整个课题查看。"
                : "当前范围暂无命中材料，可调整检索范围。",
            ),
          );
        tree.append(group);
      });
      main.append(tree);
    } else {
      if (themeCoverage?.unassignedIds.length)
        main.append(
          action("在研究树阅读未归类论文", () => {
            if (!current()) return;
            visualState.atlasMode = "tree";
            return renderAtlas();
          }),
        );
      const picker = el("select");
      picker.setAttribute("aria-label", "选择关系网分支");
      branches.forEach((b, i) => {
        const o = el("option", b.title);
        o.value = String(i);
        picker.append(o);
      });
      const rememberedBranch = atlasReadingState.choices[prefix];
      const branchIndex = branches.findIndex((b) => b.id === rememberedBranch);
      if (branchIndex >= 0) picker.value = String(branchIndex);
      main.append(atlasLabeledSelect("关系网分支", "atlas-network-branch", picker));
      const graph = el("div");
      main.append(graph);
      const draw = () => {
        if (!current()) return;
        const branch = branches[Number(picker.value)],
          shown = branch.documentIds.slice(0, 12);
        atlasReadingState.choices[prefix] = branch.id;
        bindReading(branch.id, shown, "检索关系网 · " + branch.title);
        graph.replaceChildren(
          el(
            "p",
            "展示本分支前 " +
              shown.length +
              " / " +
              branch.documentIds.length +
              " 个材料版本；完整材料见研究树。",
            "muted",
          ),
        );
        const nodes = [
          {
            id: "branch",
            label: branch.title,
            x: 20,
            y: Math.max(0, (shown.length - 1) * 42),
            kind: "root",
            atlas: true,
            role: branch.semantic ? "分析主题" : "检索式",
            meta: branch.documentIds.length + " 个关联材料版本",
          },
          ...shown.map((id, i) => ({
            id,
            label: docs.find((d) => d.id === id).content.title,
            role: branch.semantic ? "主题材料" : "命中文献",
            meta: atlasPaperMeta(docs.find((d) => d.id === id)),
            x: 640,
            y: i * 84,
          })),
        ];
        graph.append(
          relationshipCanvas(
            nodes,
            shown.map((id) => ({ from: "branch", to: id, label: branch.semantic ? "归入主题" : "命中" })),
            (n) => {
              if (!current()) return;
              const doc = docs.find((d) => d.id === n.id);
              if (doc) choose(doc);
              else {
                atlasReadingState.documents[readingKey] = null;
                visualState.selectedDoc = null;
                inspector.replaceChildren(
                  el("p", context, "atlas-reading-context"),
                  el("h3", branch.title),
                  el("p", branch.description || "查询命中关系；不表示引用、支持或新颖性。"),
                );
                revealInspector(inspector);
              }
            },
          ),
        );
      };
      picker.addEventListener("change", draw);
      draw();
    }
  } else if (visualState.atlasMode === "citations") {
    const attempts =
      visualState.scope === "current" ? job?.attempts || [] : state.jobs.flatMap((j) => j.attempts || []);
    const citations = LedgerVisualData.citationEdges(docs, attempts);
    const chainAttempts = attempts.filter((a) => a.source === "citation_chain");
    const incompletePages = chainAttempts.filter((a) => LedgerVisualData.hasUnfetchedPage(a)).length;
    const failed = chainAttempts.filter((a) => a.status !== "succeeded").length;
    const incompleteRecords = chainAttempts.filter((a) => LedgerVisualData.hasMetadataGap(a)).length;
    main.append(
      el("h3", "已记录的论文引用关系"),
      el(
        "p",
        citations.recorded +
          " 篇工作有引用元数据；已收集材料中有 " +
          citations.edges.length +
          " 条引用，另有 " +
          citations.outside +
          " 条关系的另一端未在当前材料中。箭头：引用方 → 被引用方。",
        "visual-scope",
      ),
    );
    const coveragePanel = el("details", undefined, "atlas-coverage");
    coveragePanel.append(
      el(
        "summary",
        "局部引用网络 · " + incompletePages + " 处待翻页 · " + failed + " 次引用请求未成功 · 展开覆盖边界",
      ),
    );
    coveragePanel.append(
      el(
        "p",
        chainAttempts.length
          ? "引用接口共 " +
              chainAttempts.length +
              " 次记录；" +
              incompletePages +
              " 次仍有未获取分页，" +
              failed +
              " 次未成功，" +
              incompleteRecords +
              " 次记录需补充元数据或来源。"
          : "当前展示已保存的引用字段，引用接口尚无执行记录。",
        "visual-scope",
      ),
      el(
        "p",
        "图中保留范围外材料，纳入情况见筛选记录。预印本与发表版本的归组可在“核对版本关系”中查看。",
        "visual-scope",
      ),
    );
    const otherFailures = attempts.filter(
      (a) => a.source !== "citation_chain" && a.status !== "succeeded",
    ).length;
    if (otherFailures)
      coveragePanel.append(
        el(
          "p",
          "其他材料检索有 " + otherFailures + " 次未成功；请在运行记录中查看来源和原因。",
          "visual-scope",
        ),
      );
    main.append(coveragePanel);
    if (!citations.edges.length) {
      main.append(
        emptyState(
          "当前范围没有可连接的引用记录",
          "旧材料可能未保存引用元数据。引用来自已保存的参考文献字段或成功的引用接口记录；普通检索命中不会生成引用边。",
        ),
      );
      return;
    }
    const sources = [...new Set(citations.edges.map((e) => e.source))];
    const picker = el("select");
    picker.setAttribute("aria-label", "选择引用论文");
    sources.forEach((id) => {
      const o = el("option", docs.find((d) => d.id === id).content.title);
      o.value = id;
      picker.append(o);
    });
    const rememberedSource = atlasReadingState.choices[prefix];
    if (sources.includes(rememberedSource)) picker.value = rememberedSource;
    main.append(atlasLabeledSelect("引用方论文", "atlas-citation-source", picker));
    const graph = el("div");
    main.append(graph);
    const draw = () => {
      if (!current()) return;
      const edges = citations.edges.filter((e) => e.source === picker.value),
        shown = edges.slice(0, 12),
        source = docs.find((d) => d.id === picker.value);
      atlasReadingState.choices[prefix] = source.id;
      bindReading(
        source.id,
        [source.id, ...shown.map((e) => e.target)],
        "论文引用网 · " + source.content.title,
      );
      graph.replaceChildren(
        el("p", "本图显示所选论文在已收集材料中的 " + shown.length + " / " + edges.length + " 条引用"),
      );
      graph.append(
        relationshipCanvas(
          [
            {
              id: source.id,
              label: source.content.title,
              x: 20,
              y: 0,
              atlas: true,
              role: "引用方",
              meta: atlasPaperMeta(source),
            },
            ...shown.map((e, i) => ({
              id: e.target,
              label: docs.find((d) => d.id === e.target).content.title,
              role: "被引用文献",
              meta: atlasPaperMeta(docs.find((d) => d.id === e.target)),
              x: 640,
              y: i * 84,
            })),
          ],
          shown.map((e) => ({ from: e.source, to: e.target, label: "引用 →" })),
          (n) => choose(docs.find((d) => d.id === n.id)),
        ),
      );
    };
    picker.addEventListener("change", draw);
    draw();
  } else if (visualState.atlasMode === "evolution") {
    bindReading(
      "evolution",
      docs.map((d) => d.id),
      "工作演进 · 所选调研",
      false,
    );
    const researchMap = el("section");
    main.append(researchMap);
    renderResearchMap(researchMap, inspector, job, docs, choose);
    const chronology = el("details");
    chronology.append(el("summary", "展开发表时间线（时间顺序不表示改进）"));
    main.append(chronology);
    chronology.append(
      el("h3", "工作发表与方法记录"),
      el(
        "p",
        "按发表日期展示材料与已有方法笔记。时间先后不表示继承或改进；未有原文支持的演进关系不画连线。",
        "visual-scope",
      ),
    );
    const timeline = el("ol", undefined, "visual-timeline");
    [...docs]
      .filter((d) => ["paper", "technical_report"].includes(d.content.kind))
      .sort((a, b) => (a.content.published_on || "9999").localeCompare(b.content.published_on || "9999"))
      .forEach((doc) => {
        const li = el("li"),
          note = job?.result?.work_notes?.find((w) => w.document_id === doc.id);
        li.append(
          el("time", doc.content.published_on || "日期未知"),
          action(doc.content.title, () => choose(doc)),
          el("p", note?.method || "暂无方法分析笔记"),
        );
        timeline.append(li);
      });
    chronology.append(timeline);
  } else {
    main.append(
      el("h3", "材料跨轮次变化"),
      el("p", "比较材料版本集合，不自动推断候选被撤销或研究方向失效。", "visual-scope"),
    );
    const others = state.jobs.filter((j) => j.id !== job?.id);
    if (!others.length) {
      main.append(emptyState("需要至少两轮调研", "运行下一轮后，即可对比新增、共同与未再命中的材料。"));
      return;
    }
    const picker = el("select");
    picker.setAttribute("aria-label", "选择对比轮次");
    others.forEach((j) => {
      const o = el("option", j.created_at.slice(0, 16) + " · " + j.request.question);
      o.value = j.id;
      picker.append(o);
    });
    const rememberedRound = atlasReadingState.choices[prefix];
    if (others.some((j) => j.id === rememberedRound)) picker.value = rememberedRound;
    main.append(atlasLabeledSelect("对比轮次", "atlas-previous-round", picker));
    const result = el("div");
    main.append(result);
    const draw = () => {
      if (!current()) return;
      const delta = LedgerVisualData.roundDelta(
        job,
        others.find((j) => j.id === picker.value),
      );
      atlasReadingState.choices[prefix] = picker.value;
      bindReading(
        picker.value,
        [...delta.added, ...delta.common, ...delta.absent].filter((id) => all.some((d) => d.id === id)),
        "跨轮次变化 · 与 " + others.find((j) => j.id === picker.value).created_at.slice(0, 10) + " 对比",
      );
      result.replaceChildren();
      [
        ["added", "相对对比轮次，本轮新增"],
        ["common", "两轮共同材料"],
        ["absent", "本轮未出现 · 保留历史记录"],
      ].forEach(([key, label]) => {
        const group = el("details");
        group.open = true;
        group.append(el("summary", label + " · " + delta[key].length));
        const list = el("div", undefined, "atlas-round-materials");
        delta[key].forEach((id) => {
          const doc = all.find((d) => d.id === id);
          if (doc) {
            const button = action(doc.content.title, () => choose(doc));
            button.dataset.atlasNode = doc.id;
            button.setAttribute("aria-pressed", String(doc.id === visualState.selectedDoc));
            button.setAttribute("aria-controls", inspector.id);
            list.append(button);
          }
        });
        group.append(list);
        result.append(group);
      });
    };
    picker.addEventListener("change", draw);
    draw();
  }
}
function renderThemeRecovery(main, job, coverage, current) {
  const messages = {
    collected: [
      "本轮只收集了文献，尚未进行主题分析",
      "可以先阅读已收集论文，再准备一轮基于已保存材料的分析调研。",
    ],
    pending: ["主题分析尚未完成", "本轮仍在排队或执行，可在运行记录查看进度。"],
    recheck: ["本轮是候选补证，没有重新生成主题", "主题记录保留在此前的分析调研中。"],
    no_run: ["先选择一轮调研", "选择已保存的分析调研，或先收集论文。"],
    no_themes: ["本轮没有保存分析主题", "可查看分析记录与材料范围，或准备新一轮分析。"],
  };
  const [title, description] = messages[coverage.status] || messages.no_themes;
  main.append(emptyState(title, description));
  const actions = el("div", undefined, "theme-recovery-actions");
  if (job)
    actions.append(
      action("阅读本轮材料", () => {
        if (current()) viewCurrentPapers();
      }),
    );
  const project = state.projects?.find((p) => p.id === state.project);
  if (job && project && project.member_role !== "viewer" && coverage.status !== "pending") {
    actions.append(
      action(
        "准备分析调研",
        () => {
          if (current()) prepareThemeAnalysis(job);
        },
        false,
      ),
    );
    if (!state.model?.configured)
      actions.append(
        action("配置分析模型", () => {
          if (current()) return modelSettingsForm();
        }),
      );
  }
  if (job)
    actions.append(
      action("查看本轮运行记录", () => {
        if (current()) changeView("audit");
      }),
    );
  main.append(actions);
  const previous = (state.jobs || []).filter(
    (row) => row.project_id === state.project && row.id !== job?.id && row.result?.themes?.length,
  );
  if (previous.length) {
    const select = el("select"),
      prompt = el("option", "选择一轮已有主题的调研…");
    prompt.value = "";
    select.append(prompt);
    previous.forEach((row) => {
      const option = el(
        "option",
        `${row.created_at.slice(0, 10)} · ${row.result.themes.length} 个主题 · #${row.id.slice(0, 8)}`,
      );
      option.value = row.id;
      select.append(option);
    });
    select.addEventListener("change", () => {
      if (current() && select.value)
        selectInvestigation(select.value).catch((e) => showNotice(e.message, true));
    });
    main.append(atlasLabeledSelect("本课题已有分析主题", "atlas-theme-investigation", select));
  }
  if (project?.member_role === "viewer")
    main.append(el("p", "当前为只读权限，可阅读已有主题；新一轮分析需由课题成员安排。", "muted"));
}
function renderEvidenceChain(card, comparison, inspector, inspect, isCurrent) {
  const chain = LedgerVisualData.evidenceChain(card, comparison.id, facetNames);
  if (!chain.valid)
    return emptyState("比较来源需要重新核对", "这份记录与当前候选或论文版本不匹配，请重新读取候选。");
  const wrap = el("section", undefined, "evidence-chain");
  wrap.setAttribute("aria-label", "六项条件的对照证据链");
  const work = el("div", undefined, "chain-work");
  work.append(
    el("b", chain.document.content.title),
    el(
      "small",
      "同一篇工作 · " +
        (chain.document.content.text_kind === "full_text" ? "保存全文" : "摘要 / 节选") +
        " · " +
        labels[comparison.review_status],
    ),
  );
  const filters = el("div", undefined, "chain-filters");
  filters.setAttribute("role", "group");
  filters.setAttribute("aria-label", "筛选对照条件");
  const status = el("span", "共 6 项条件，点击查看判断理由与引文。", "chain-status");
  status.setAttribute("role", "status");
  const headings = el("div", undefined, "chain-headings");
  headings.setAttribute("aria-hidden", "true");
  headings.append(
    el("span", "候选要求"),
    el("span", "对照"),
    el("span", "比较记录"),
    el("span", "依据"),
    el("span", "已有工作的原文"),
  );
  const list = el("ol", undefined, "chain-lanes");
  list.setAttribute("aria-label", "条件、比较与原文依据");
  const lanes = [];
  const select = (item, lane, reveal = true) => {
    visualState.selectedFacet = item.key;
    lanes.forEach(({ row, buttons }) => {
      row.dataset.active = String(row === lane);
      buttons.forEach((button) => button.setAttribute("aria-expanded", String(row === lane)));
    });
    inspect(comparison, item.key, false);
    lane.append(inspector);
    inspector.classList.add("chain-inline-inspector");
    if (reveal) status.textContent = `正在核对：${item.label} · ${verdictText[item.verdict]}`;
  };
  const connector = (label, kind, linked = true) => {
    const node = el("span", undefined, "chain-connector " + kind + (linked ? "" : " missing"));
    node.setAttribute("aria-hidden", "true");
    node.append(el("small", label), el("span", "", "chain-connector-line"));
    return node;
  };
  for (const item of chain.facets) {
    const row = el("li", undefined, "chain-lane " + item.verdict);
    row.dataset.facet = item.key;
    row.dataset.verdict = item.verdict;
    const choose = () => {
      if (isCurrent() && wrap.isConnected) select(item, row);
    };
    const requirement = action("", choose);
    requirement.className = "chain-node chain-requirement";
    requirement.setAttribute("aria-label", item.label + " · 查看候选要求和对照理由");
    requirement.append(el("b", item.label), el("p", item.condition, "chain-preview"));
    const result = action("", choose);
    result.className = "chain-node chain-verdict " + item.verdict;
    result.setAttribute("aria-label", item.label + " · " + verdictText[item.verdict] + " · 查看依据");
    result.append(
      el("strong", verdictText[item.verdict]),
      el("small", item.evidence.length ? `${item.evidence.length} 条关联引文` : "原文依据待补"),
    );
    for (const button of [requirement, result]) button.setAttribute("aria-expanded", "false");
    let quote;
    if (item.evidence.length) {
      const source = item.evidence[0];
      quote = action("", () => {
        if (isCurrent() && wrap.isConnected) openDocument(chain.document.id, source.id);
      });
      quote.className = "chain-node chain-source";
      quote.dataset.evidenceId = source.id;
      quote.dataset.documentId = chain.document.id;
      quote.setAttribute("aria-label", item.label + " · 打开原文引文");
      quote.append(
        el("span", source.quote, "chain-preview"),
        el("small", `字符 ${source.start}–${source.end} · 定位原文`),
      );
    } else {
      quote = el("div", undefined, "chain-source-empty");
      quote.append(
        el("b", item.missingEvidenceCount ? "引文关联待核对" : "尚未关联原文"),
        el("small", "查看比较理由，安排补证"),
      );
    }
    row.append(
      requirement,
      connector("对照", "condition"),
      result,
      connector(item.evidence.length ? "依据" : "待补", item.verdict, !!item.evidence.length),
      quote,
    );
    lanes.push({ row, item, buttons: [requirement, result] });
    list.append(row);
  }
  for (const [key, label] of [
    ["all", "全部"],
    ["supported", "已有覆盖"],
    ["different", "条件不同"],
    ["unknown", "证据不足"],
  ]) {
    const button = action(`${label} ${key === "all" ? chain.facets.length : chain.counts[key]}`, () => {
      if (!isCurrent() || !wrap.isConnected) return;
      filters
        .querySelectorAll("button")
        .forEach((node) => node.setAttribute("aria-pressed", String(node === button)));
      lanes.forEach(({ row, item }) => {
        row.hidden = key !== "all" && item.verdict !== key;
      });
      status.textContent = `显示 ${key === "all" ? chain.facets.length : chain.counts[key]} 项${key === "all" ? "条件" : label}；比较范围不变。`;
    });
    button.setAttribute("aria-pressed", String(key === "all"));
    filters.append(button);
  }
  wrap.append(work, filters, status, headings, list);
  const selected = lanes.find(({ item }) => item.key === visualState.selectedFacet);
  if (selected) select(selected.item, selected.row, false);
  return wrap;
}
function renderEvidenceVisual(card, op) {
  const wrap = el("section", undefined, "evidence-visual");
  const controls = el("div", undefined, "visual-toolbar");
  const checkLabel = el("label", undefined, "inline-check"),
    checkBox = el("input");
  checkBox.type = "checkbox";
  checkBox.checked = visualState.confirmed;
  checkLabel.append(checkBox, document.createTextNode("仅看已复核比较"));
  checkBox.addEventListener("change", () => {
    visualState.confirmed = checkBox.checked;
    renderCard();
  });
  controls.append(checkLabel);
  wrap.append(
    controls,
    visualTabs(
      [
        ["graph", "证据关系图"],
        ["matrix", "逐条件比较矩阵"],
      ],
      visualState.evidenceMode,
      (id) => {
        visualState.evidenceMode = id;
        renderCard();
      },
    ),
  );
  const scope = [state.project, state.job?.id, state.card?.candidate.id, state.token, sessionRevision];
  const current = () =>
    wrap.isConnected &&
    scope.every(
      (value, index) =>
        value ===
        [state.project, state.job?.id, state.card?.candidate.id, state.token, sessionRevision][index],
    );
  const comparisons = LedgerVisualData.latestComparisons(card, visualState.confirmed);
  const reviewItems = LedgerVisualData.comparisonReviewItems(card).filter((item) =>
    comparisons.some((cmp) => cmp.id === item.comparison_id),
  );
  if (reviewItems.length) {
    const documents = new Set(reviewItems.map((item) => item.comparison_id));
    wrap.append(
      action(`核对资源条件（${documents.size} 份）`, () => {
        const item = reviewItems[reviewItems.length - 1];
        visualState.comparisonId = item.comparison_id;
        visualState.selectedFacet = item.facet;
        visualState.evidenceMode = "graph";
        renderCard();
        const target = document.querySelector(".evidence-visual .visual-inspector");
        if (target) revealInspector(target);
      }),
    );
  }
  const split = el("div", undefined, "visual-split"),
    main = el("div", undefined, "visual-main"),
    inspector = visualInspector();
  split.append(main, inspector);
  wrap.append(split);
  inspector.append(
    el("h3", "选择一项关系查看原文"),
    el("p", "覆盖、不同与未知由当前比较记录决定；正式判断仍以独立复核为准。"),
  );
  const inspect = (cmp, key, reveal = true) => {
    visualState.comparisonId = cmp.id;
    visualState.selectedFacet = key;
    const f = cmp.content.facets[key],
      doc = card.documents.find((d) => d.id === cmp.document_id);
    inspector.replaceChildren(
      el("h3", facetNames[key] + " · " + verdictText[f.verdict]),
      tag(labels[cmp.review_status]),
      el("p", "候选要求：" + card.candidate.content.facets[key]),
      el("b", doc?.content.title || cmp.document_id),
      el("small", "本次比较材料：" + (doc?.content.text_kind === "full_text" ? "全文" : "摘要或节选")),
    );
    const hints = reviewItems.filter((item) => item.comparison_id === cmp.id && item.facet === key);
    if (hints.length) {
      const notes = el("section", undefined, "comparison-review-hints");
      notes.append(el("h4", "复核重点"));
      hints.forEach((item) => {
        const line = el("div", undefined, "comparison-review-item");
        line.append(el("strong", item.title), el("p", item.action));
        if (item.reasoning_match)
          line.append(el("small", `机器理由中的用语：“${item.reasoning_match.text}”`));
        if (item.source_match) line.append(el("small", `主机配置引文：${item.source_match.quote}`));
        notes.append(line);
      });
      const linked = hints.find((item) => item.source_match) || hints[0];
      notes.append(
        action(linked.source_match ? "查看 RAM 原文" : "核对对应引文", () =>
          openDocument(cmp.document_id, linked.source_match?.evidence_id || linked.evidence_ids[0]),
        ),
      );
      inspector.append(notes);
    }
    if (f.reasoning) inspector.append(readingNote("此项判断依据", f.reasoning, 120));
    const evidence =
      LedgerVisualData.evidenceChain(card, cmp.id, facetNames).facets.find((item) => item.key === key)
        ?.evidence || [];
    if (!evidence.length) inspector.append(el("p", "原文待补充。可查找全文或继续检索。"));
    evidence.forEach((e) =>
      inspector.append(
        readingNote("证据引文", e.quote, 150, "blockquote"),
        el("small", "字符 [" + e.start + ", " + e.end + ") · " + (doc?.version || "")),
        action("打开原文位置", () => openDocument(cmp.document_id, e.id)),
      ),
    );
    inspector.append(
      action("阅读这份材料", () => openDocument(cmp.document_id)),
      action("返回比较视图", () => {
        (
          main.querySelector('.chain-requirement[aria-expanded="true"]') ||
          main.querySelector('.graph-node[aria-pressed="true"]')
        )?.focus({ preventScroll: true });
        main.scrollIntoView({ block: "start", behavior: "instant" });
      }),
      readingNote("比较理由", cmp.content.rationale, 120),
    );
    const record = el("details", undefined, "reading-record");
    record.append(
      el("summary", "比较记录与时间"),
      el("small", "记录时间：" + cmp.created_at + " · 记录者：" + cmp.author_id),
    );
    inspector.append(record);
    if (reveal) revealInspector(inspector);
  };
  if (!comparisons.length)
    main.append(emptyState("当前筛选没有比较记录", "可关闭“仅看已复核比较”，或完成已有工作检索与独立复核。"));
  else if (visualState.evidenceMode === "matrix") {
    main.append(el("p", "每行是一篇工作的最新比较，历史记录在时间线保留。", "muted"));
    const rows = comparisons.map((c) => [
      (card.documents.find((d) => d.id === c.document_id)?.content.title || c.document_id) +
        " · " +
        (card.documents.find((d) => d.id === c.document_id)?.content.text_kind === "full_text"
          ? "全文"
          : "摘要或节选"),
      ...Object.keys(facetNames).map((key) => {
        const flagged = reviewItems.some((item) => item.comparison_id === c.id && item.facet === key);
        const b = action(verdictText[c.content.facets[key].verdict] + (flagged ? " · 待核对" : ""), () =>
          inspect(c, key),
        );
        b.className = "matrix-cell " + c.content.facets[key].verdict;
        b.setAttribute(
          "aria-label",
          (card.documents.find((d) => d.id === c.document_id)?.content.title || "文献") +
            " · " +
            facetNames[key] +
            " · " +
            verdictText[c.content.facets[key].verdict],
        );
        return b;
      }),
    ]);
    main.append(makeTable(["已有工作", ...Object.values(facetNames)], rows));
    const selected = comparisons.find((c) => c.id === visualState.comparisonId);
    if (selected && visualState.selectedFacet) inspect(selected, visualState.selectedFacet, false);
  } else {
    const picker = el("select");
    picker.setAttribute("aria-label", "选择已有工作进行比较");
    comparisons.forEach((c) => {
      const o = el(
        "option",
        (card.documents.find((d) => d.id === c.document_id)?.content.title || c.document_id) +
          " · " +
          (card.documents.find((d) => d.id === c.document_id)?.content.text_kind === "full_text"
            ? "全文"
            : "摘要或节选") +
          (reviewItems.some((item) => item.comparison_id === c.id) ? " · 资源待核对" : ""),
      );
      o.value = c.id;
      picker.append(o);
    });
    picker.value = comparisons.find((c) => c.id === visualState.comparisonId)?.id || comparisons[0].id;
    main.append(picker);
    const graph = el("div");
    main.append(graph);
    const draw = () => {
      const cmp = comparisons.find((c) => c.id === picker.value);
      visualState.comparisonId = cmp.id;
      const doc = card.documents.find((d) => d.id === cmp.document_id);
      graph.replaceChildren(tag(labels[cmp.review_status]));
      graph.append(renderEvidenceChain(card, cmp, inspector, inspect, current));
    };
    picker.addEventListener("change", draw);
    draw();
  }
  if (op?.support?.length) {
    const support = el("details");
    support.append(el("summary", "候选提出依据 · " + op.support.length));
    op.support.forEach((q) =>
      support.append(
        el("blockquote", q.quote),
        action("查看依据来源", () => openDocument(q.document_id, q.evidence_id)),
      ),
    );
    wrap.append(support);
  }
  return wrap;
}
function renderCandidateTimeline(card) {
  const wrap = el("section");
  wrap.append(
    el("h3", "协作与判断时间线"),
    el(
      "p",
      "显示账本中的真实事件，保留记录者与版本。尚未记录的复核、分派或实验不会补成完成状态。",
      "visual-scope",
    ),
  );
  const list = el("ol", undefined, "visual-timeline");
  const names = {
    candidate_created: "提出候选",
    experiment_plan_revised: "修订实验方案与资源",
    ledger_decision_recorded: "处理新增证据与候选状态",
    priority_assessed: "成员评估研究优先级",
    candidate_merged_in: "接收合并候选",
    new_evidence_review_needed: "新材料进入复核队列",
    reassessment_requested: "发起已有工作重评",
    human_comparison_recorded: "独立成员复核",
    assistant_comparison_proposed: "助手比较入账",
    discovery_comparison_proposed: "Agent 比较建议",
    run_assessment_proposed: "运行判断建议",
    run_egress_blocked: "外发许可关闭，停止后续请求",
  };
  LedgerVisualData.timeline(card).forEach((event) => {
    const li = el("li");
    li.append(
      el("time", new Date(event.created_at).toLocaleString("zh-CN")),
      el("h4", names[event.kind] || event.kind),
      el("p", "记录者：" + event.actor_id),
    );
    if (event.payload?.version) li.append(tag("版本 " + event.payload.version));
    if (event.kind === "experiment_plan_revised" || event.kind === "candidate_merged_in") {
      li.append(
        el(
          "p",
          `V${event.payload.before_version} → V${event.payload.after_version} · ${event.payload.reason} · 新颖性判断未改变`,
        ),
      );
    } else if (event.payload?.after) {
      const before = event.payload.before || {},
        after = event.payload.after;
      li.append(
        el(
          "p",
          "正式判断：" +
            (labels[before.novelty] || before.novelty || "未记录") +
            " → " +
            (labels[after.novelty] || after.novelty || "未记录") +
            "；版本 " +
            (before.version || "—") +
            " → " +
            (after.version || "—"),
        ),
      );
    }
    const detail = el("details");
    detail.append(el("summary", "查看本次变化依据"), el("pre", JSON.stringify(event.payload, null, 2)));
    li.append(detail);
    list.append(li);
  });
  wrap.append(list);
  return wrap;
}
