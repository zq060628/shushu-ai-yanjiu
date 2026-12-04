"use strict";
// Research content stays server-side or in this login's memory. Storage holds only recovery IDs.
const Exploration = (() => {
  let scope = "", rows = [], selected = null, material = null, busy = false, demo = false, timer, readVersion = 0;
  let status, tree, content, evidence, picker, form, note, budgetInput, checks, selectedCandidate, questionInput, constraintsInput;
  const host = () => document.querySelector("#exploration-host");
  const identity = () => JSON.stringify([state.actorId, state.project, sessionRevision]);
  const pendingKey = () => "shushu-exploration-pending:" + state.actorId + ":" + state.project;
  const current = (s) => s === scope && s === identity();
  const titles = { start: "初始探索", mechanism: "追问机制", boundary: "改变条件", challenge: "挑战解释" };
  const messages = {
    exploration_invalid_answer: "模型输出的结构或原文引用未通过校验。本次已停止，没有自动重试；可查看费用后决定是否重新生成。",
    assistant_outcome_unknown: "模型请求结果未知。为避免重复费用，本次不自动重试。",
    exploration_sources_required: "请至少选择一份有文本的材料。",
    exploration_depth_limit: "此分支已达到 3 层，请保存为候选后继续研究。",
    model_cost_budget_exhausted: "本次预算不足以预留模型费用，请调整单次预算。",
    exploration_request_conflict: "请求编号已用于其他内容，请刷新记录。",
  };
  function text(tag, value, css) { return el(tag, value, css); }
  function say(value) { if (status) status.textContent = value; }
  function field(label, control, parent) { const node = text("label", label); node.append(control); parent.append(node); return control; }
  function button(label, fn) { const b = action(label, fn); b.disabled = busy; return b; }
  function sectionHead(number, title, detail) {
    const head = text("div", undefined, "ex-section-head"), copy = text("div");
    copy.append(text("h3", title));
    if (detail) copy.append(text("p", detail, "ex-note"));
    head.append(text("span", number, "ex-section-number"), copy); return head;
  }
  function build() {
    host().replaceChildren();
    const hero = text("div", undefined, "ex-hero"), heroCopy = text("div", undefined, "ex-hero-copy");
    heroCopy.append(text("span", "从文献线索出发", "ex-eyebrow"), text("h2", "科学问题探索"), text("p", "比较不同解释，把一个研究方向推进为可检验的科学问题。", "ex-intro"));
    const journey = text("ol", undefined, "ex-journey"); journey.setAttribute("aria-label", "探索流程");
    ["选定问题与材料", "比较不同解释", "保存研究候选"].forEach((label, i) => {
      const step = text("li"); step.append(text("span", String(i + 1).padStart(2, "0")), text("b", label)); journey.append(step);
    });
    hero.append(heroCopy, journey); host().append(hero);
    const toolbar = text("div", undefined, "ex-toolbar");
    picker = text("select"); picker.setAttribute("aria-label", "选择探索起点候选");
    picker.append(new Option("从新研究问题开始（不需要已有候选）", ""));
    state.candidates.forEach(c => picker.append(new Option(c.content.title, c.id)));
    picker.addEventListener("change", () => { form.open = true; choose(picker.value).catch(e => say(e.message)); });
    const origin = text("label", "探索起点", "ex-origin"); origin.append(picker);
    toolbar.append(origin, button("刷新记录", load), button("查看离线示例 · 免费", showDemo));
    host().append(toolbar);
    status = text("p", "", "ex-status"); status.setAttribute("role", "status"); host().append(status);
    form = text("details", undefined, "ex-panel ex-form"); form.open = true;
    const summary = text("summary"); summary.append(text("span", "研究问题与材料"), text("small", "填写问题 · 选择文献 · 设置预算")); form.append(summary);
    host().append(form);
    const layout = text("div", undefined, "ex-layout");
    tree = text("nav", undefined, "ex-panel ex-tree"); tree.setAttribute("aria-label", "探索分支");
    content = text("section", undefined, "ex-content");
    evidence = text("aside", undefined, "ex-panel ex-evidence");
    layout.append(tree, content, evidence); host().append(layout);
    renderForm(); render();
  }
  function renderForm() {
    while (form.children.length > 1) form.lastChild.remove();
    if (!material) { form.append(text("p", state.explorationPreview ? "此页仅供查看示例。进入开发工作台后可填写研究问题、选择文献并生成可保存的结果。" : "正在读取课题文献…")); return; }
    const fields = text("fieldset"); fields.disabled = busy || isProjectReadOnly();
    const grid = text("div", undefined, "ex-form-grid"), inputs = text("div"), sources = text("div", undefined, "ex-source-picker");
    grid.append(inputs, sources); fields.append(grid);
    questionInput = field("想研究什么？（至少 10 个字）", text("textarea"), inputs);
    questionInput.rows = 3; questionInput.maxLength = 1800;
    questionInput.placeholder = "例如：时变 OFDM 信道中，导频密度和同频干扰如何共同影响信道估计误差？";
    questionInput.value = material.candidate?.content.title || "";
    if (material.candidate) inputs.append(text("p", material.candidate.content.claim, "ex-note"));
    constraintsInput = field("研究条件与资源限制（选填）", text("textarea"), inputs);
    constraintsInput.rows = 2; constraintsInput.maxLength = 1000;
    constraintsInput.value = (material.candidate?.content.facets?.constraints || "").slice(0, 1000);
    checks = text("div", undefined, "ex-materials");
    material.documents.forEach((d, i) => {
      const label = text("label"), input = text("input"); input.type = "checkbox"; input.value = d.id;
      input.disabled = !d.available; input.checked = d.available && d.related && i < 3;
      const info = text("span", `${d.related ? "关联材料 · " : "课题材料 · "}${d.title}`);
      info.append(text("small", ` ${d.text_kind === "abstract" ? "摘要" : d.text_kind === "full_text" ? "正文节选" : "文本类型未标明"} · 本次最多读取前 2400 字符${d.available ? "" : " · 无可读文本"}`, "ex-note"));
      label.append(input, info); checks.append(label);
    });
    sources.append(text("h3", "作为起点的文献"), text("p", "选择 1–6 份材料，关联文献优先显示。", "ex-note"), checks);
    if (!material.documents.some(d => d.available)) sources.append(button("去论文与证据添加材料", () => changeView("literature")));
    note = field("你的补充、不同解释或要修正的前提（选填）", text("textarea"), inputs);
    note.rows = 3; note.maxLength = 2500;
    const footer = text("div", undefined, "ex-form-footer"); fields.append(footer);
    budgetInput = field("本次预算上限 · 美元", text("input"), footer);
    budgetInput.type = "number"; budgetInput.min = "0.001"; budgetInput.max = "1"; budgetInput.step = "0.001"; budgetInput.value = "0.1";
    footer.append(text("p", "所选片段与补充将发送给已配置模型。按配置价格估算费用，每次只调用一次，不自动重试。", "ex-note"));
    const generateButton = button("生成问题与竞争假设", () => generate("start")); generateButton.classList.add("ex-primary"); footer.append(generateButton);
    form.append(fields);
  }
  async function choose(id) {
    const s = scope, wasDemo = demo;
    material = null; selectedCandidate = id; demo = false; renderForm();
    say("正在读取候选与可选材料…");
    const result = await api(root() + "/explorations/materials" + (id ? "/" + id : ""));
    if (!current(s) || selectedCandidate !== id) return;
    material = result; picker.value = id; renderForm(); say("");
    if (wasDemo) await load();
  }
  async function load() {
    if (!state.project || !state.token) return;
    const s = scope, version = ++readVersion;
    const result = await api(root() + "/explorations");
    if (!current(s) || version !== readVersion) return;
    const firstLoad = !rows.length;
    demo = false; rows = result;
    if (firstLoad && rows.length && !questionInput?.value.trim()) form.open = false;
    if (!selected || !rows.some(r => r.request_id === selected.id)) selected = rows.length ? { id: rows[0].request_id, index: 0 } : null;
    const pending = localStorage.getItem(pendingKey());
    if (pending) {
      const row = rows.find(r => r.request_id === pending);
      if (row && row.status !== "running") localStorage.removeItem(pendingKey());
      else if (!row) say("上次生成的状态尚未确认。请点击“查询上次生成状态”，避免重复调用模型。");
    }
    render();
    clearTimeout(timer);
    if (rows.some(r => r.status === "running") && state.view === "exploration") timer = setTimeout(() => load().catch(e => say(e.message)), 6000);
  }
  async function recover() {
    const id = localStorage.getItem(pendingKey()); if (!id) { say("没有未确认请求。"); return; }
    const s = scope;
    const result = await api(root() + "/request-intents/" + id + "?endpoint=assistant%2Fturns");
    if (!current(s)) return;
    if (result.state === "accepted") { await load(); say("请求已受理，结果见探索记录。"); }
    else if (result.state === "sealed") { localStorage.removeItem(pendingKey()); render(); say("该请求已关闭，可发起新探索。"); }
    else if (result.state === "missing") {
      say("服务端尚未发现这个请求。可关闭此编号，防止延迟请求稍后执行，然后重新发起。");
      status.append(button("关闭未受理请求", async () => {
        if (!current(s)) return;
        const sealed = await api(root()+"/request-intents/"+id+"/seal", {method:"POST", body:JSON.stringify({endpoint:"assistant/turns"})});
        if (!current(s)) return;
        if(sealed.state === "sealed") {localStorage.removeItem(pendingKey()); render(); say("未受理请求已关闭，可以重新生成。");}
        else await load();
      }));
    } else say("请求正在处理，请稍后核查。请求编号：" + id);
  }
  async function generate(mode, row, index) {
    if (demo && mode !== "start") { demoBranch(mode, row, index); return; }
    if (busy || !requireProjectWrite() || !material) return;
    if (localStorage.getItem(pendingKey())) { await recover(); return; }
    if (questionInput.value.trim().length < 10) { say("请先填写至少 10 个字的研究问题。"); form.open = true; questionInput.focus(); return; }
    const docs = [...checks.querySelectorAll("input:checked")].map(n => n.value);
    if (!docs.length || docs.length > 6) { say("请选择 1–6 份有文本的材料。"); form.open = true; return; }
    const amount = Number(budgetInput.value);
    if (!(amount > 0 && amount <= 1)) { say("单次预算需大于 0 且不超过 1 美元。"); return; }
    const request = {
      request_id: crypto.randomUUID(), candidate_id: material.candidate?.id || null, document_ids: docs,
      question: questionInput.value.trim(),
      constraints: constraintsInput.value.trim(),
      context: note.value.trim(), mode, max_usd: amount,
      parent_request_id: row?.request_id || null, parent_index: row ? index : null,
    };
    const s = scope, key = pendingKey(), endpoint = root() + "/explorations";
    if (demo) { demo = false; rows = []; selected = null; }
    readVersion++;
    localStorage.setItem(key, request.request_id);
    busy = true; picker.disabled = true; form.querySelector("fieldset").disabled = true; render();
    say("正在分析所选片段并生成探索分支。你可以留在本页等待；刷新后可查询已受理结果。");
    try {
      const result = await api(endpoint, { method: "POST", body: JSON.stringify(request) });
      if (!current(s)) return;
      if (result.status !== "running") localStorage.removeItem(key);
      rows = [result, ...rows.filter(r => r.request_id !== result.request_id)];
      selected = { id: result.request_id, index: 0 }; form.open = result.status !== "answered";
      say(result.status === "answered" ? "探索已保存。选择一个问题，检查依据后继续深入。" : messages[result.error] || result.error || "请稍后刷新记录。");
    } catch (e) {
      if (!current(s)) return;
      if (e.status >= 400 && e.status < 500 && ![408, 409].includes(e.status)) localStorage.removeItem(key);
      say(messages[e.code] || e.message);
    } finally {
      if (current(s)) { busy = false; picker.disabled = false; form.querySelector("fieldset").disabled = isProjectReadOnly(); render(); }
    }
  }
  function render() {
    if (!tree) return;
    const treeHead = text("div", undefined, "ex-tree-head");
    treeHead.append(text("h3", "探索路径"), text("span", String(rows.reduce((sum, r) => sum + (r.result?.nodes.length || 1), 0)), "ex-count"));
    tree.replaceChildren(treeHead);
    tree.append(text("p", "选择问题，沿着线索继续", "ex-note"));
    if (!demo && !busy && localStorage.getItem(pendingKey())) {
      const recovery = text("div", undefined, "ex-recovery");
      recovery.append(text("p", "上次生成还有待确认的状态。"), button("查询上次生成状态", recover)); tree.append(recovery);
    }
    if (demo) tree.append(text("span", "离线演示 · 不保存", "ex-badge"));
    if (!rows.length) tree.append(text("p", "生成后，每一次追问都会留在这里。", "ex-tree-empty"));
    // Each immutable generation keeps its parent. New input produces a sibling/child, never rewrites history.
    rows.slice().reverse().forEach(row => {
      const branch = text("div", undefined, "ex-branch");
      branch.append(text("small", `${titles[row.request.mode]} · 第 ${row.depth} 层`));
      const nodes = row.result?.nodes || [{ question: row.request.question }];
      nodes.forEach((n, index) => {
        const b = button("", () => { selected = { id: row.request_id, index }; render(); });
        const saved = Object.keys(row.saved_candidates || {}).some(k => k.startsWith(`${index}:`));
        const label = row.status === "answered" ? (saved ? "已保存候选" : "待探索") : ({running:"生成中",invalid:"校验未通过",unknown:"结果未知",blocked:"预算阻止"}[row.status] || row.status);
        b.append(text("span", `问题 ${String(index + 1).padStart(2, "0")} · ${label}`, "ex-node-meta"), text("span", n.question, "ex-node-title"));
        b.setAttribute("aria-label", n.question); b.title = n.question;
        b.setAttribute("aria-current", String(selected?.id === row.request_id && selected?.index === index)); branch.append(b);
      }); tree.append(branch);
    });
    content.replaceChildren(); evidence.replaceChildren(sectionHead("↗", "证据依据", "回到材料，核对每一条线索"));
    const row = rows.find(r => r.request_id === selected?.id), node = row?.result?.nodes[selected.index];
    if (!row) {
      const empty = text("div", undefined, "ex-empty ex-panel");
      empty.append(text("span", "?", "ex-empty-mark"), text("h3", "从一个值得追问的问题开始"), text("p", "选择文献，写下你的疑问。这里会展开不同解释、可观察的预测，以及区分它们的实验。")); content.append(empty);
      evidence.append(text("p", "生成后，在这里查看实际使用的文献片段。", "ex-note")); return;
    }
    const question = text("div", undefined, "ex-question ex-panel"), meta = text("div", undefined, "ex-question-meta");
    meta.append(text("span", demo ? "演示数据 · 非真实研究结论" : "待检验问题 · 尚未核查新颖性", "ex-badge"), text("span", `${row.cost_known ? "估算" : "预留"} $${Number(row.accounted_usd || 0).toFixed(6)}`, "ex-cost"));
    if (!row.cost_known) meta.lastChild.title = "实际费用可能未知";
    question.append(meta); content.append(question);
    if (!node) { question.append(text("p", messages[row.error] || row.error || "请求仍在处理，请刷新记录。")); }
    if (!node) return;
    if (row.parent_request_id) question.append(button("← 返回父问题", () => { selected = {id: row.parent_request_id, index: row.parent_index}; render(); }));
    question.append(text("h3", node.question), text("p", node.significance, "ex-significance"));
    const assumption = text("div", undefined, "ex-assumption"); assumption.append(text("b", "待验证前提"), text("p", node.assumption)); question.append(assumption);
    if (row.request.context) { const supplement = text("details", undefined, "ex-supplement"); supplement.append(text("summary", "本轮的研究补充"), text("p", row.request.context), text("small", "用户补充，未独立核实。")); question.append(supplement); }
    content.append(sectionHead("01", "比较竞争假设", "哪一种解释更有说服力？让预测和反证条件来区分。"));
    const alternatives = text("div", undefined, "ex-hypotheses");
    node.hypotheses.forEach((h, i) => {
      const card = text("article", undefined, "ex-hypothesis");
      const cardHead = text("div", undefined, "ex-hypothesis-head"); cardHead.append(text("span", `H${i+1}`, "ex-hypothesis-id"), text("h4", "推测性解释"));
      card.append(cardHead, text("p", h.explanation, "ex-explanation"));
      for (const [label, value] of [["可观察预测", h.prediction], ["反证条件", h.falsification]]) {
        const item = text("div", undefined, "ex-hypothesis-detail"); item.append(text("b", label), text("p", value)); card.append(item);
      }
      const saved = row.saved_candidates?.[`${selected.index}:${i}`], saveButton = button(saved ? "查看已保存候选" : "以此假设保存候选", () => save(row, selected.index, i));
      saveButton.classList.add(saved ? "ex-saved" : "ex-save"); card.append(saveButton);
      alternatives.append(card);
    }); content.append(alternatives);
    const experiment = text("section", undefined, "ex-experiment ex-panel"); experiment.append(sectionHead("02", "设计区分性实验", "待执行 · 用什么结果判断哪种解释成立"));
    Object.entries({intervention:"干预",control:"对照",measurement:"测量",interpretation:"结果如何区分解释",confound:"混杂与限制"}).forEach(([key,label], i) => {
      const step = text("div", undefined, "ex-experiment-step"), copy = text("div"); copy.append(text("b", label), text("p", node.experiment[key]));
      step.append(text("span", String(i + 1).padStart(2, "0"), "ex-step-number"), copy); experiment.append(step);
    }); content.append(experiment);
    const unknowns = text("details", undefined, "ex-unknowns ex-panel"); unknowns.open = true;
    unknowns.append(text("summary", `尚待核查 · ${node.unknowns.length} 项`)); const list = text("ul"); node.unknowns.forEach(u => list.append(text("li", u))); unknowns.append(list); content.append(unknowns);
    const next = text("section", undefined, "ex-next ex-panel"); next.append(sectionHead("03", "继续向下探索", "选择一个角度，为当前问题展开新的分支。"));
    const controls = text("div", undefined, "ex-actions");
    if (row.depth < 3) for (const mode of ["mechanism","boundary","challenge"]) controls.append(button(titles[mode], async () => {
      if (!demo && ((material?.candidate?.id || null) !== row.request.candidate_id || !questionInput?.value.trim())) {
        const s = scope;
        await choose(row.request.candidate_id || "");
        if (!current(s)) return;
        questionInput.value = row.request.question; constraintsInput.value = row.request.constraints || "";
        note.value = row.request.context || "";
        checks.querySelectorAll("input").forEach(input => input.checked = row.request.document_ids.includes(input.value));
        form.open = true; say("已恢复这次探索的研究问题和材料。可补充自己的解释，然后点击对应探索动作。"); return;
      }
      await generate(mode, row, selected.index);
    }));
    controls.append(button("修改前提／补充自己的解释", () => { form.open = true; if(note) {note.focus(); say("填写你的修正，再选择追问机制、改变条件或挑战解释。新结果另存分支，旧记录保留。 ");} }));
    if (row.depth >= 3) next.append(text("p", "此分支已达到 3 层。可以保存为候选，从候选继续研究。", "ex-note"));
    next.append(controls); content.append(next);
    evidence.append(text("p", demo ? "下面是人为构造的示例片段，没有发送给模型。" : "下面展示本次实际发送的节选；引文通过逐字匹配校验，不等于科学主张已被证实。", "ex-note"));
    row.result.observations.filter(o => node.source_ids.includes(o.source_id)).forEach((o, i) => {
      const source = row.sources.find(s => s.id === o.source_id);
      const sourceCard = text("article", undefined, "ex-source-card");
      sourceCard.append(text("span", `线索 ${String(i + 1).padStart(2, "0")} · ${source?.text_kind === "abstract" ? "摘要" : "文本节选"}`, "ex-source-meta"), text("h4", source?.title || o.source_id), text("p", o.observation), text("blockquote", o.quote));
      if (source) { const d = text("details"); d.append(text("summary", "查看本次读取片段"), text("p", source.text), text("small", `读取 ${source.text.length} / ${source.total_characters} 字符`)); sourceCard.append(d); }
      evidence.append(sourceCard);
    });
  }
  async function save(row, index, hypothesis) {
    if (demo) { say("这是离线演示，不能写入正式候选。请填写研究问题、选择真实文献后点击生成。"); form.open = true; status.scrollIntoView({block:"center", behavior:"smooth"}); return; }
    const s = scope, candidate = row.saved_candidates?.[`${index}:${hypothesis}`];
    if (candidate) { await showCandidate(candidate); return; }
    if (!requireProjectWrite()) return;
    modal("编辑并保存为新候选", body => {
      const title = field("科学问题标题", text("textarea"), body); title.value = row.result.nodes[index].question; title.maxLength = 220;
      body.append(text("p", "保存所选假设、预测、区分性实验及探索来源。新候选保持未评估状态。"));
      const feedback = text("p", ""); feedback.setAttribute("role", "status"); body.append(feedback);
      const submit = action("保存候选", async () => {
        if (!current(s)) return;
        if (title.value.trim().length < 10) { feedback.textContent = "标题至少需要 10 个字符。"; title.focus(); return; }
        feedback.textContent = "正在保存候选…";
        try {
          const result = await api(root()+"/explorations/"+row.request_id+"/candidate", {method:"POST",body:JSON.stringify({node_index:index,hypothesis_index:hypothesis,title:title.value.trim()})});
          if (!current(s)) return;
          row.saved_candidates = {...row.saved_candidates, [`${index}:${hypothesis}`]:result.candidate_id};
          rows = rows.map(r => r.request_id === row.request_id ? row : r);
          render(); submit.hidden = true; title.disabled = true;
          feedback.textContent = "已保存到候选方向。你现在可以打开详情，继续核对证据。";
          body.append(action("打开已保存的候选", async () => {
            if (!current(s)) return;
            document.querySelector("#modal").close(); await showCandidate(result.candidate_id);
          }));
        } catch (error) { if (current(s)) feedback.textContent = error.message + "；未确认时可使用同一按钮核查保存结果。"; }
      });
      body.append(submit);
    });
  }
  async function showCandidate(id) { const s = scope; await refresh(); if (!current(s)) return; document.querySelector("#candidate-scope").value="all"; document.querySelector("#candidate-query").value=""; document.querySelector("#candidate-lifecycle").value="all"; document.querySelector("#candidate-gap").value="all"; renderList(); changeView("opportunities"); await loadCard(id); }
  async function showDemo() {
    if (busy) return;
    readVersion++; clearTimeout(timer);
    const s = scope, response = await fetch("/static/exploration-example.json");
    const sample = await response.json(); if (!current(s)) return;
    demo = true; rows = [sample]; selected = {id: sample.request_id, index: 0}; form.open = false;
    say("离线示例：全部材料与结果均为人为构造，用于体验交互，不代表真实文献结论，不调用 API。"); render();
  }
  function demoBranch(mode, row, index) {
    if (!row) return;
    const branch = structuredClone(row); branch.request_id = crypto.randomUUID(); branch.request.mode = mode;
    branch.depth = row.depth+1; branch.parent_request_id = row.request_id; branch.parent_index = index;
    branch.result.nodes = [structuredClone(row.result.nodes[index])];
    branch.result.nodes[0].question = ({mechanism:"信道估计误差如何转化为 OFDM 链路中的成簇误码？",boundary:"同频干扰主导误码的条件，如何随信道变化速度而改变？",challenge:"突发误码是否也可能来自频偏或定时误差，而非上述两种机制？"})[mode];
    branch.result.nodes[0].significance = "演示分支：这里只展示路径如何展开，假设和实验内容仍沿用示例，正式生成才会针对问题重新分析。";
    rows.unshift(branch); selected={id:branch.request_id,index:0}; render();
  }
  function onView(view) {
    if (identity() !== scope) { clearTimeout(timer); scope=identity(); rows=[]; selected=null; material=null; busy=false; demo=false; build(); }
    if(view === "exploration") {
      const chosen=picker.value;
      picker.replaceChildren(new Option("从新研究问题开始（不需要已有候选）", ""));
      state.candidates.forEach(c => picker.append(new Option(c.content.title, c.id)));
      picker.value=chosen;
      load().catch(e => say(e.message));
      if (!material && !state.explorationPreview) choose(chosen).catch(e => say(e.message));
    } else clearTimeout(timer);
  }
  async function open(id) { changeView("exploration"); await choose(id); form.open = true; }
  return { onView, open };
})();
