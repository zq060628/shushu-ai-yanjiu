"use strict";
const ConversationDesk = (() => {
  const left = $("#thread-sidebar"), right = $("#file-sidebar");
  const small = matchMedia("(max-width: 720px)");
  const compact = matchMedia("(max-width: 960px)");
  const workspace = $("#workspace");
  const reader = $("#desk-reader"), readerBody = $("#reader-body"), readerLinks = $("#reader-links");
  let pdfUrl = null, readerTrigger = null, activeTranslation = null;
  const histories = new Map();
  let currentId = null, sources = [], eligible = new Map(), chosen = new Set();
  const matches = (value, input) => value.toLocaleLowerCase().includes(input.value.trim().toLocaleLowerCase());

  function resizablePanel(panel, property, direction, minimum) {
    const divider = panel.querySelector(".desk-divider");
    const reading = () => panel === right && !reader.hidden;
    const storageKey = () => "desk-width:" + (reading() ? reader.id : panel.id);
    const saveWidth = (width) => localStorage.setItem(storageKey(), width);
    let startX, startWidth, maximum;
    divider.setAttribute("aria-valuemin", minimum);
    function applyWidth(width) {
      const size = Math.max(minimum, Math.min(maximum, Math.round(width)));
      workspace.style.setProperty(property, size + "px");
      divider.setAttribute("aria-valuenow", size);
      return size;
    }
    function layout() {
      if (panel.hidden || !workspace.clientWidth || (panel === left ? small : compact).matches) return;
      // Keep 460 px for the conversation even when both panels are wide.
      const count = !left.hidden && !right.hidden && !compact.matches ? 2 : 1;
      const space = workspace.clientWidth - left.offsetWidth;
      maximum = reading() ? space - 420 : Math.min(480, Math.floor((workspace.clientWidth - 460) / count));
      divider.setAttribute("aria-valuemax", maximum);
      const preferred = Number(localStorage.getItem(storageKey()));
      if (reading()) applyWidth(preferred || space * 0.52);
      else if (preferred) applyWidth(preferred);
      else {
        workspace.style.removeProperty(property);
        divider.setAttribute("aria-valuenow", panel.offsetWidth);
      }
    }
    divider.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      startX = event.clientX;
      startWidth = panel.offsetWidth;
      divider.setPointerCapture(event.pointerId);
    });
    divider.addEventListener("pointermove", (event) => {
      if (divider.hasPointerCapture(event.pointerId))
        applyWidth(startWidth + direction * (event.clientX - startX));
    });
    divider.addEventListener("pointerup", (event) => {
      if (divider.hasPointerCapture(event.pointerId) && startWidth !== panel.offsetWidth) {
        saveWidth(panel.offsetWidth);
      }
    });
    divider.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      saveWidth(applyWidth(panel.offsetWidth + direction * (event.key === "ArrowRight" ? 12 : -12)));
    });
    divider.addEventListener("dblclick", () => {
      localStorage.removeItem(storageKey());
      layout();
    });
    return layout;
  }
  const layoutLeft = resizablePanel(left, "--thread-width", 1, 200);
  const layoutRight = resizablePanel(right, "--file-width", -1, 216);
  function layoutPanels() {
    layoutLeft();
    layoutRight();
  }
  new ResizeObserver(layoutPanels).observe(workspace);
  new ResizeObserver(() => { if (!reader.hidden) layoutRight(); }).observe(left);

  function setPanels(threads, files) {
    left.hidden = !threads;
    right.hidden = !files;
    layoutPanels();
    $("#toggle-threads").setAttribute("aria-expanded", String(threads));
    $("#toggle-files").setAttribute("aria-expanded", String(files));
    $("#toggle-files").title = files ? "收起文件栏" : "打开文件栏";
    $("#toggle-threads").title = threads ? "收起历史对话" : "打开历史对话";
    $("#desk-scrim").hidden = !(small.matches && threads || compact.matches && files && reader.hidden);
  }
  function closeDrawers() {
    setPanels(!small.matches && !left.hidden, !compact.matches && !right.hidden);
  }
  function defaults() {
    const reading = !reader.hidden && !right.hidden;
    setPanels(!small.matches && !(compact.matches && reading), !compact.matches || reading);
  }
  small.addEventListener("change", defaults);
  compact.addEventListener("change", defaults);
  defaults();
  $("#toggle-threads").addEventListener("click", () => setPanels(left.hidden, !compact.matches && !right.hidden));
  $("#toggle-files").addEventListener("click", () =>
    setPanels(!small.matches && !left.hidden && !(compact.matches && !reader.hidden), right.hidden));
  $("#desk-scrim").addEventListener("click", closeDrawers);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#desk-scrim").hidden && !document.querySelector("dialog[open]")) {
      const trigger = !right.hidden ? $("#toggle-files") : $("#toggle-threads");
      closeDrawers();
      trigger.focus();
    }
  });
  function updateSend(send, input) {
    send.disabled = !input.value.trim() || isProjectReadOnly() ||
      !!input.closest('[data-waiting="true"]') || !!$("#idea-host .desk-model")?.disabled;
  }
  $("#idea-host").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229 ||
        !event.target.matches(".idea-start-form > textarea, .idea-composer > textarea")) return;
    event.preventDefault();
    const send = event.target.form.querySelector("button[type=submit]");
    if (event.repeat) return;
    if (send && !send.disabled) event.target.form.requestSubmit(send);
  });
  $("#new-thread").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      closeDrawers();
      $("#thread-search").value = "";
      await createConversationProject();
    } catch (error) {
      showNotice(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
  $("#desk-import").addEventListener("click", () => {
    closeDrawers();
    IdeaWorkspace.importText();
  });

  function paintHistory() {
    const list = $("#thread-list");
    const rows = state.projects.flatMap((project) => {
      const threads = histories.get(project.id);
      const items = threads?.length ? threads : [{question: project.name, created_at: project.created_at}];
      return items.filter((row) => matches(row.question, $("#thread-search")) || matches(project.name, $("#thread-search")))
        .map((row) => ({...row, project}));
    });
    rows.sort((a,b) => (b.created_at || "").localeCompare(a.created_at || ""));
    list.replaceChildren();
    for (const row of rows) {
      const item = action("", async () => {
        closeDrawers();
        if (row.project.id !== state.project) {
          await selectProject(row.project.id, row.id);
        } else if (row.id && currentId !== row.id) {
          IdeaWorkspace.resume(row.id, null);
        }
      });
      item.title = row.id ? row.project.name + " · " + row.question : row.question;
      item.append(el("span", row.question));
      if (row.created_at) {
        const date = new Date(row.created_at);
        item.append(el("time", date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })));
      }
      if (row.project.id === state.project && (row.id || null) === currentId)
        item.setAttribute("aria-current", "page");
      list.append(item);
    }
    if (!rows.length) list.append(el("p", "没有匹配的对话"));
  }
  async function loadHistory(project) {
    const revision = sessionRevision;
    try {
      const rows = await api("/api/projects/" + project.id + "/idea-workspaces");
      if (revision !== sessionRevision) return;
      histories.set(project.id, rows);
      paintHistory();
    } catch (error) {
      if (revision === sessionRevision) showNotice(project.name + " 的对话记录未能读取。" + error.message, true);
    }
  }
  $("#thread-search").addEventListener("input", paintHistory);
  function sourceLink(url, label) {
    if (!url || !URL.canParse(url)) return null;
    const to = new URL(url);
    if (!["https:", "http:"].includes(to.protocol) || to.username || to.password) return null;
    const link = el("a", label === undefined ? undefined : label + " ↗");
    link.href = to.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = "在新标签页打开 · " + to.hostname;
    return link;
  }

  function closeReader() {
    if (reader.hidden) return;
    activeTranslation?.destroy();
    activeTranslation = null;
    reader.hidden = true;
    readerLinks.replaceChildren();
    readerBody.replaceChildren();
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    pdfUrl = null;
    layoutPanels();
  }
  $("#reader-back").addEventListener("click", () => {
    closeReader();
    const focus = readerTrigger?.isConnected ? readerTrigger : $("#file-search");
    if (compact.matches) setPanels(!small.matches, true);
    focus.focus({preventScroll: true});
  });

  function primaryId(id) {
    return state.documents.find((d) => d.id === id)?.work_id || id;
  }

  async function readAlong(id, quote = "", exactVersion = false, evidence = null) {
    const primary = primaryId(id);
    // A citation always opens the exact saved version from which the quote was taken.
    if (!quote && !exactVersion) id = primary;
    const versions = state.documents.filter((d) => d.work_id === primary);
    const hasBody = versions.some((d) => d.content.text_kind === "full_text");
    const scope = catalogScope(), path = root() + "/documents/" + encodeURIComponent(id);
    closeReader();
    readerTrigger = document.activeElement;
    reader.hidden = false;
    setPanels(!compact.matches && !left.hidden, true);
    const panel = el("div", undefined, "reader-panel");
    readerBody.append(panel);
    const current = () => panel.isConnected && scope === catalogScope();
    const status = el("p", "正在读取材料…", "reader-note");
    status.setAttribute("role", "status");
    panel.append(status);
    let doc;
    try {
      doc = await api(path);
      if (!current()) return;
      if (doc.id !== id || doc.project_id !== state.project) throw new Error("材料与当前课题不符，已停止显示。");
    } catch (error) {
      if (current()) {
        status.textContent = error.message;
        panel.append(action("重新读取", () => readAlong(id, quote, exactVersion, evidence)));
      }
      return;
    }
    const c = doc.content, provenance = c.provenance || {};
    const paper = ["paper","technical_report"].includes(c.kind);
    const code = ["repository","source_code"].includes(c.kind);
    const original = sourceLink(c.url, paper ? "论文主页" : code ? "原始代码" : "原始来源");
    if (original) readerLinks.append(original);
    const full = sourceLink(c.full_text_url, "全文");
    if (full && full.href !== original?.href) readerLinks.append(full);
    const local = !!provenance.raw_sha256 && provenance.parser?.startsWith("pypdf");
    const publicPdf = paper && (full || c.doi || c.arxiv_id || doc.external_id?.startsWith("https://openalex.org/")
      || doc.external_id?.startsWith("s2:") || original?.hostname === "doi.org" || /^(?:export\.)?arxiv\.org$/.test(original?.hostname) && original.pathname.startsWith("/abs/")
      || original?.pathname.toLowerCase().endsWith(".pdf"));
    const conflict = ResearchUX.documentIdentity(doc).conflict;
    const online = !isProjectReadOnly() && state.projects.find((p) => p.id === state.project)?.config.allow_external_queries;
    const canPreview = local || (online && publicPdf && !conflict && !(hasBody && c.text_kind === "abstract"));
    const heading = el("h2", c.title);
    heading.title = c.title;
    const bar = el("div", undefined, "reader-tabs");
    const saved = el("div", undefined, "reader-saved");
    const file = el("div", undefined, "reader-original");
    const scopeLabel = provenance.text_truncated ? "已保存节选" : ({
      abstract:hasBody ? "摘要" : "仅摘要", manual_excerpt:"已保存节选", full_text:"保存文本", readme:"项目说明"
    })[c.text_kind] || "保存文本";
    const textTab = action(scopeLabel, () => show("text"));
    const pdfTab = action(local ? "原始 PDF" : "公开全文", () => show("pdf"));
    const translateTab = action("翻译", () => show("translation"));
    if (canPreview) bar.append(pdfTab);
    bar.append(textTab);
    if (paper) bar.append(translateTab);
    const other = versions.find((d) => d.content.text_kind === (c.text_kind === "abstract" ? "full_text" : "abstract"));
    if (other) bar.append(action(hasBody && c.text_kind === "abstract" ? "查看全文" : "摘要",
      () => readAlong(c.text_kind === "abstract" ? primary : other.id, "", true)));
    if (versions.length > 2 || (versions.length > 1 && !other)) {
      const select = el("select");
      select.setAttribute("aria-label", "选择原始版本");
      versions.forEach((v) => select.append(new Option(
        (v.content.text_kind === "full_text" ? "正文" : "摘要") + " · " + new Date(v.imported_at).toLocaleDateString("zh-CN"),
        v.id, false, v.id === id)));
      select.onchange = () => readAlong(select.value, "", true);
      bar.append(select);
    }

    panel.replaceChildren(heading, bar, status, saved, file);
    const text = el("pre", doc.text, "source-text");
    text.classList.toggle("reader-code", c.kind === "source_code");
    text.tabIndex = 0;
    text.setAttribute("aria-label", "已保存的来源文本");
    const find = ResearchUX.sourceFind({
      parent: saved, source: text, text: doc.text, query: quote, el, isCurrent: current,
      showSavedText: () => { text.textContent = doc.text; text.scrollTop = 0; },
    });
    find.toolbar.querySelector("input").id = "desk-find-text";
    find.toolbar.querySelector("input").placeholder = "查找文本";
    find.toolbar.querySelector("label").htmlFor = "desk-find-text";
    saved.append(find.toolbar);
    if (provenance.text_truncated || provenance.text_coverage?.pages_requiring_review?.length) {
      const count = provenance.text_coverage?.pages_requiring_review?.length;
      const note = [provenance.text_truncated ? "保存文字有截断" : "", count ? count + " 页需要核对" : ""].filter(Boolean);
      saved.append(el("small", note.join("，") + "。请结合原始文件复核。", "reader-note"));
    }
    saved.append(text);
    const index = quote && local ? doc.text.indexOf(quote) : -1;
    const location = evidence && ResearchUX.evidenceLocation(doc, evidence);
    const offset = location ? location.start : index === -1 ? -1 : Array.from(doc.text.slice(0, index)).length;
    const page = provenance.text_coverage?.pages?.find((p) => p.start <= offset && offset < p.end)?.page;
    const translation = paper ? createPaperTranslation({doc, scopeLabel, page, heading, text, translateTab, current}) : null;
    if (translation) {
      activeTranslation = translation;
      panel.append(translation.panel);
    }
    status.textContent = "";
    if (conflict) status.textContent = "来源标识有冲突，请先核对原始链接和文献版本。";
    else if (!local && publicPdf && !online && !hasBody) status.textContent = "当前仅显示已保存的内容。可从上方链接打开原站。";
    else if (paper && !hasBody && !canPreview && c.text_kind !== "full_text")
      status.textContent = "未收录可预览的 PDF，可打开论文主页查看全文。";
    let loading = false, pdfBlob = null;
    async function show(view) {
      const usePDF = view === "pdf";
      const fromPDF = !file.hidden;
      if (view === "translation" && !translation.panel.hidden) return;
      if (view === "translation") translation.open(fromPDF ? pdfBlob : null);
      else translation?.hide();
      saved.hidden = view !== "text";
      file.hidden = !usePDF;
      textTab.setAttribute("aria-pressed", String(view === "text"));
      pdfTab.setAttribute("aria-pressed", String(usePDF));
      translateTab.setAttribute("aria-pressed", String(view === "translation"));
      translateTab.disabled = usePDF && !pdfBlob;
      if (!usePDF || pdfUrl || loading) return;
      loading = true;
      file.textContent = local ? "正在打开原始 PDF…" : "正在读取公开 PDF…";
      try {
        const blob = await api(path + "/pdf" + (local ? "" : "?online=true"), {method:"POST"}, "blob");
        if (!current()) return;
        if (blob.type !== "application/pdf") throw new Error("没有可用的 PDF");
        pdfBlob = blob;
        pdfUrl = URL.createObjectURL(blob);
        const frame = el("iframe");
        frame.title = "原文 PDF · " + c.title;
        status.textContent = conflict ? ResearchUX.documentIdentity(doc).text : "";
        pdfTab.textContent = local ? "原始 PDF" : "公开全文";
        frame.src = pdfUrl + "#navpanes=0&view=FitH" + (page ? "&page=" + page : "");
        file.replaceChildren(frame);
      } catch (error) {
        if (!current()) return;
        if (error.status === 404 && !error.code)
          status.textContent = "当前服务尚未加载 PDF 预览功能。可先从上方链接打开原文。";
        else if (error.code === "raw_snapshot_integrity_failed")
          status.textContent = "原始 PDF 校验失败，已停止预览。";
        else if (error.code === "document_size_limit") status.textContent = "原文件超过单份 64 MiB 的预览范围，可从上方链接打开。";
        else if (error.code === "not_pdf") status.textContent = "来源返回了网页，未取得可预览的 PDF。可从上方链接核对。";
        else status.textContent = "暂未取得可预览的 PDF。已保留保存文本和原站链接。";
        pdfTab.textContent = "重试 PDF";
        if (!file.hidden) show("text");
      } finally {
        loading = false;
        translateTab.disabled = false;
      }
    }
    show(canPreview && !quote ? "pdf" : "text");
    if (location) {
      status.textContent = location.description;
      if (location.located) {
        const source = ResearchUX.sourceIndex(doc.text);
        const mark = el("mark", location.quote);
        text.replaceChildren(source.slice(0, location.start), mark, source.slice(location.end, source.length));
        mark.scrollIntoView({ block: "center" });
      }
    } else if (quote) find.run();
  }

  const titleToggle = $("#translate-titles"), translatedTitles = new Map();
  let titleRun, titleTranslator;
  function stopTitleTranslation() {
    titleRun?.abort();
    titleTranslator?.destroy();
    titleRun = titleTranslator = null;
    translatedTitles.clear();
    titleToggle.textContent = "译标题";
    titleToggle.title = "在本机将英文论文标题翻成中文";
    titleToggle.setAttribute("aria-pressed", "false");
  }
  titleToggle.addEventListener("click", async () => {
    if (titleRun) {
      stopTitleTranslation();
      paintFiles();
      return;
    }
    titleRun = new AbortController();
    const {signal} = titleRun;
    titleToggle.setAttribute("aria-pressed", "true");
    titleToggle.textContent = "准备中";
    titleToggle.title = "取消标题翻译";
    try {
      const translator = await localPaperTranslator({sourceLanguage:"en", targetLanguage:"zh"}, signal,
        percent => { titleToggle.textContent = "下载 " + percent + "%"; });
      if (signal.aborted) return;
      titleTranslator = translator;
      titleToggle.textContent = "原标题";
      titleToggle.title = "恢复论文原始标题";
      paintFiles();
    } catch (error) {
      if (signal.aborted) return;
      stopTitleTranslation();
      showNotice(error.message, true);
    }
  });

  function fileRow(doc, canSelect) {
    const row = el("div", undefined, "desk-file");
    const content = doc.content || state.documents.find((item) => item.id === doc.id)?.content || doc;
    const title = content.title;
    const open = action("", () => readAlong(doc.id));
    open.title = "同屏阅读 · " + title;
    open.setAttribute("aria-label", open.title);
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("class", "cover-icon");
    icon.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(icon.namespaceURI, "use");
    use.setAttribute("href", "#cover-file");
    icon.append(use);
    const label = el("span");
    const code = ["repository", "source_code"].includes(content.kind);
    const kind = content.text_kind === "full_text" ? "已取正文" :
      content.text_kind === "abstract" ? "仅存摘要" : kindNames[content.kind] || "参考文献";
    const name = el("b", title);
    if (titleTranslator && ["paper", "technical_report"].includes(content.kind) && /[a-z]/i.test(title)) {
      // Reuse in-flight work when the live file list is repainted.
      let entry = translatedTitles.get(title);
      if (!entry) {
        entry = {};
        entry.ready = titleTranslator.translate(title, {signal: titleRun.signal})
          .then(value => entry.text = value).catch(() => title);
        translatedTitles.set(title, entry);
      }
      entry.ready.then(value => {
        if (!name.isConnected) return;
        name.textContent = value;
        open.setAttribute("aria-label", "同屏阅读 · " + value);
      });
    }
    label.append(name, el("small", kind + " · 同屏阅读"));
    open.append(icon, label);
    row.append(open);
    const original = sourceLink(content.url || doc.url, code ? "代码" : "原文");
    if (original) row.append(original);
    if (canSelect) {
      const picked = chosen.has(doc.id);
      const toggle = action(picked ? "✓" : "＋", () => {
        if (chosen.has(doc.id)) chosen.delete(doc.id);
        else chosen.add(doc.id);
        paintFiles();
      });
      toggle.className = "desk-pick";
      toggle.disabled = !picked && chosen.size >= 6;
      toggle.title = picked ? "移出本次对话" : toggle.disabled ? "最多选择 6 篇论文" : "加入本次对话";
      toggle.setAttribute("aria-label", toggle.title + " · " + title);
      toggle.setAttribute("aria-pressed", String(picked));
      row.append(toggle);
    }
    return row;
  }
  function paintFiles() {
    const creating = !currentId && !isProjectReadOnly();
    const all = state.documents.filter((d) => !d.work_id || d.work_id === d.id);
    const items = new Map(all.map((d) => [d.id, d]));
    const selected = creating ? [...chosen].map((id) => eligible.get(id)) :
      [...new Map(sources.map((d) => {
        const id = primaryId(d.id);
        return [id, items.get(id) || d];
      })).values()];
    const section = $("#thread-files");
    section.hidden = !selected.length;
    section.querySelector("div").replaceChildren(...selected.map((doc) => fileRow(doc, creating)));
    const chips = $("#idea-host .desk-attachments");
    if (chips && creating) {
      chips.replaceChildren(...selected.map((doc) => {
        const remove = action("", () => { chosen.delete(doc.id); paintFiles(); });
        remove.append(el("span", doc.title), el("b", "×"));
        remove.title = "移出本次对话 · " + doc.title;
        remove.setAttribute("aria-label", remove.title);
        return remove;
      }));
    }
    const attach = $("#idea-host .desk-attach");
    if (attach) attach.textContent = chosen.size ? "选择论文 · 已选 " + chosen.size + " 篇" : "选择论文";
    const rows = all.filter((doc) => (matches(doc.content.title, $("#file-search")) ||
      matches(translatedTitles.get(doc.content.title)?.text || "", $("#file-search"))) &&
      !selected.some((item) => item.id === doc.id));
    $("#file-total").textContent = all.length;
    const list = $("#file-list");
    list.replaceChildren();
    if (!all.length) {
      list.append(el("p", isProjectReadOnly() ? "课题里还没有文件。" : "还没有文件。可以导入原文，或先找论文。"));
      return;
    }
    if (!rows.length) list.append(el("p", $("#file-search").value ? "没有匹配的文件" : "已全部列在本次对话中。"));
    let index = 0;
    const more = action("显示更多文件", () => append());
    function append() {
      more.remove();
      const end = Math.min(index + 40, rows.length);
      while (index < end) {
        const doc = rows[index++];
        list.append(fileRow(doc, creating && eligible.has(doc.id)));
      }
      if (index < rows.length) list.append(more);
    }
    append();
  }
  $("#file-search").addEventListener("input", paintFiles);

  function reset() {
    closeReader();
    stopTitleTranslation();
    currentId = null;
    sources = [];
    eligible.clear();
    chosen.clear();
    $("#thread-search").value = $("#file-search").value = "";
    $("#thread-list").replaceChildren();
    $("#file-list").replaceChildren();
    $("#thread-files").hidden = true;
    $("#thread-files div").replaceChildren();
    $("#file-total").textContent = "";
    closeDrawers();
  }
  $("#logout").addEventListener("click", () => {
    histories.clear();
    reset();
  });
  async function init() {
    reset();
    $("#desk-import").hidden = isProjectReadOnly();
    paintFiles();
    paintHistory();
    const project = state.projects.find((p) => p.id === state.project);
    if (!histories.has(project.id)) await loadHistory(project);
    for (const other of state.projects) {
      if (other.id !== project.id && !histories.has(other.id)) {
        histories.set(other.id, []);
        loadHistory(other);
      }
    }
  }
  function latest() { return histories.get(state.project)?.[0]?.id; }
  function remember(record) {
    const rows = histories.get(state.project) || [];
    const found = rows.find((row) => row.id === record.id);
    if (!found) rows.unshift({ id: record.id, question: record.nodes[0].question, created_at: record.created_at });
    else found.question = record.nodes[0].question;
    histories.set(state.project, rows);
    paintHistory();
  }
  function display(record) {
    if (currentId && currentId !== record?.id) closeReader();
    currentId = record?.id || null;
    const documents = new Map((record?.sources || []).map((doc) => [doc.id, doc]));
    const cited = new Set(record?.turns.flatMap((turn) => turn.evidence.map((item) => item.source_id)));
    for (const doc of state.documents) if (cited.has(doc.id)) documents.set(doc.id, doc);
    sources = [...documents.values()];
    if (record) remember(record);
    else paintHistory();
    paintFiles();
  }
  function materials(docs, newDraft) {
    const usable = new Map(docs.filter((doc) => doc.available).map((doc) => [doc.id, doc]));
    eligible = new Map();
    for (const doc of usable.values()) {
      const preferred = usable.get(primaryId(doc.id)) || doc;
      eligible.set(preferred.id, {...preferred, related: doc.related || eligible.get(preferred.id)?.related});
    }
    chosen = new Set(newDraft
      ? [...eligible.keys()].filter((id) => eligible.get(id).related).slice(0, 6)
      : [...chosen].map(primaryId).filter((id) => eligible.has(id)));
    paintFiles();
  }
  function selectFiles() {
    closeReader();
    setPanels(!small.matches && !left.hidden, true);
    if (!state.documents.length) $("#desk-import").focus();
    else $("#file-search").focus();
  }
  return { init, reset, display, latest, materials, selectFiles, readAlong, sourceLink, updateSend,
    selected: () => [...chosen], sync() { paintHistory(); paintFiles(); } };
})();
