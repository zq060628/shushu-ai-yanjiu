"use strict";
const ConversationDesk = (() => {
  const left = $("#thread-sidebar"), right = $("#file-sidebar");
  const small = matchMedia("(max-width: 720px)");
  const compact = matchMedia("(max-width: 960px)");
  const workspace = $("#workspace");
  const reader = $("#desk-reader"), readerBody = $("#reader-body"), readerLinks = $("#reader-links");
  let pdfUrl = null, readerTrigger = null, activeTranslation = null;
  const histories = new Map();
  const paperTurns = new Map(), fileGroups = new Map();
  let research = null, researchKey = "";
  let currentId = null, sources = [], eligible = new Map(), chosen = new Set();
  let removedFiles = new Set();
  const removedKey = () => "desk-removed:" + state.actorId + ":" + state.project;
  const removedList = $("#removed-files");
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
      document.body.style.setProperty(property, size + "px");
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
        document.body.style.removeProperty(property);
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
    setPanels(!small.matches && !(compact.matches && reading), reading || (!compact.matches && !right.hidden));
  }
  small.addEventListener("change", defaults);
  compact.addEventListener("change", defaults);
  defaults();
  $("#toggle-threads").addEventListener("click", () => setPanels(left.hidden, !compact.matches && !right.hidden));
  $("#toggle-files").addEventListener("click", () =>
    setPanels(!small.matches && !left.hidden && !(compact.matches && !reader.hidden), right.hidden));
  $("#desk-scrim").addEventListener("click", closeDrawers);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#desk-scrim").hidden && !document.querySelector("dialog[open], :popover-open")) {
      const trigger = !right.hidden ? $("#toggle-files") : $("#toggle-threads");
      closeDrawers();
      trigger.focus();
    }
  });
  function updateSend(send, input) {
    const waiting = !!input.closest('[data-waiting="true"]') || !!input.form.dataset.uploading;
    input.form.querySelector(".desk-plus").disabled = waiting || !!input.form.dataset.importing;
    send.disabled = waiting || !input.value.trim() || input.validity.customError || isProjectReadOnly() ||
      !!$("#idea-host .desk-model")?.disabled;
  }
  $("#idea-host").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229 ||
        !event.target.matches(".idea-start-form > textarea, .idea-composer > textarea")) return;
    event.preventDefault();
    const send = event.target.form.querySelector("button[type=submit]");
    if (event.repeat) return;
    if (send && !send.disabled) event.target.form.requestSubmit(send);
    else if (!send?.hidden && !event.target.value.trim()) {
      const form = event.target.form;
      const shortcut = form.querySelector(".composer-guide button");
      form.querySelector(".composer-feedback").textContent = form.dataset.importing
        ? "这一步需要填写。请按提示输入，或点「取消导入」。"
        : shortcut ? "空白消息未发送。可以先点「" + shortcut.textContent + "」。"
        : "请先写下研究对象，再按回车发送。";
    }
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

  function forgetThread(projectId, id) {
    const threads = histories.get(projectId) || [];
    histories.set(projectId, threads.filter((thread) => thread.id !== id));
    if (projectId === state.project && id === currentId) closeDrawers();
    IdeaWorkspace.forget(projectId, id);
    paintHistory();
  }
  function confirmDelete(row) {
    modal("删除这条对话？", (body) => {
      const form = el("form", undefined, "delete-thread-form");
      form.append(el("p", row.question, "thread-name"),
        el("p", "对话和草稿将被永久删除。课题文件、已保存的研究成果和费用记录会保留。"),
        action("取消", () => $("#modal").close()));
      submit(form, "删除对话", async () => {
        try {
          await api("/api/projects/" + row.project.id + "/idea-workspaces/" + row.id, { method: "DELETE" });
        } catch (error) {
          if (error.code === "idea_delete_busy" || error.code === "assistant_request_in_progress")
            throw new Error("对话中还有任务正在处理，请等任务完成或先停止任务再删除。");
          if (error.code !== "idea_not_found") throw error;
        }
        forgetThread(row.project.id, row.id);
        showNotice("");
      });
      body.append(form);
    });
  }
  function paintHistory() {
    const list = $("#thread-list");
    const rows = state.projects.flatMap((project) => {
      const threads = histories.get(project.id) || [];
      return threads.filter((row) => matches(row.question, $("#thread-search")) || matches(project.name, $("#thread-search")))
        .map((row) => ({...row, project}));
    });
    rows.sort((a,b) => (b.created_at || "").localeCompare(a.created_at || ""));
    list.replaceChildren();
    for (const row of rows) {
      const item = action("", async () => {
        closeDrawers();
        if (row.project.id !== state.project) {
          await selectProject(row.project.id, row.id);
        } else if (currentId !== row.id) {
          IdeaWorkspace.resume(row.id, null);
        }
      });
      item.title = row.project.name + " · " + row.question;
      item.append(el("span", row.question));
      if (row.created_at) {
        const date = new Date(row.created_at);
        item.append(el("time", date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })));
      }
      if (row.project.id === state.project && row.id === currentId)
        item.setAttribute("aria-current", "page");
      const entry = el("div", undefined, "thread-row");
      entry.append(item);
      if (row.project.member_role !== "viewer") {
        const remove = action("", () => confirmDelete(row));
        remove.className = "thread-delete";
        remove.title = "删除对话";
        remove.setAttribute("aria-label", "删除对话“" + row.question + "”");
        entry.append(remove);
      }
      list.append(entry);
    }
    if (!list.childElementCount)
      list.append(el("p", $("#thread-search").value.trim() ? "没有匹配的对话" : "暂无历史对话"));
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

  function fullTextLink(content) {
    const link = sourceLink(content.full_text_url);
    if (!link) return null;
    link.textContent = /\.pdf$/i.test(link.pathname) ||
      /^(?:export\.)?arxiv\.org$/.test(link.hostname) && link.pathname.startsWith("/pdf/") ? "PDF ↗" : "全文 ↗";
    return link;
  }

  function savedPDF(content) {
    const source = content.provenance;
    return content.pdf_saved || source?.raw_sha256 && source.parser?.startsWith("pypdf");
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
    const turn = paperTurns.get(id);
    const scope = catalogScope(), path = turn
      ? root() + "/idea-workspaces/" + currentId + "/turns/" + turn + "/papers/" + encodeURIComponent(id)
      : root() + "/documents/" + encodeURIComponent(id);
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
    const full = fullTextLink(c);
    if (full && full.href !== original?.href) readerLinks.append(full);
    const local = savedPDF(c);
    const publicPdf = paper && (full || provenance.open_access_urls?.length || c.doi || c.arxiv_id || doc.external_id?.startsWith("https://openalex.org/")
      || doc.external_id?.startsWith("s2:") || original?.hostname === "doi.org" || /^(?:export\.)?arxiv\.org$/.test(original?.hostname) && original.pathname.startsWith("/abs/")
      || original?.pathname.toLowerCase().endsWith(".pdf"));
    const conflict = ResearchUX.documentIdentity(doc).conflict;
    const online = !isProjectReadOnly() && state.projects.find((p) => p.id === state.project)?.config.allow_external_queries;
    const canPreview = local || (online && publicPdf && !conflict && (turn || !(hasBody && c.text_kind === "abstract")));
    const heading = el("h2", c.title);
    heading.title = c.title;
    const bar = el("div", undefined, "reader-tabs");
    const saved = el("div", undefined, "reader-saved");
    const file = el("div", undefined, "reader-original");
    const scopeLabel = provenance.metadata_only ? "仅题录" : provenance.text_truncated ? "已保存节选" : ({
      abstract:hasBody ? "摘要" : "仅摘要", manual_excerpt:"已保存节选", full_text:"保存文本", readme:"项目说明"
    })[c.text_kind] || "保存文本";
    const textTab = action(scopeLabel, () => show("text"));
    const pdfTab = action(local ? "原始 PDF" : "公开 PDF", () => show("pdf"));
    const translateTab = action("翻译", () => show("translation"));
    if (canPreview) bar.append(pdfTab);
    bar.append(textTab);
    if (paper) bar.append(translateTab);
    if (paper && !provenance.metadata_only) {
      const analyze = IdeaWorkspace.paperAnalysis(id, () => { closeReader(); closeDrawers(); });
      if (analyze) bar.append(analyze);
    }
    if (turn && !isProjectReadOnly()) {
      const stored = state.documents.some(d => d.external_id === doc.external_id &&
        d.version === doc.version && d.text_hash === doc.text_hash);
      const save = action("存入课题", async () => {
        const saved = await api(root() + "/documents", {method:"POST", body:JSON.stringify({...c, text:doc.text})});
        if (!current()) return;
        restoreFile(saved);
        save.replaceWith(el("small","已存入课题"));
        await refresh({background:true});
      });
      bar.append(stored ? el("small","已存入课题") : save);
    }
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
    const changed = evidence && ((evidence.version && evidence.version !== doc.version) ||
      (evidence.text_hash && evidence.text_hash !== doc.text_hash) ||
      (evidence.parse_hash && evidence.parse_hash !== doc.parse_hash));
    const location = changed ? {located:false, description:"论文版本已变化，无法核对这段引文。"}
      : evidence && evidence.start != null && ResearchUX.evidenceLocation(doc, {
        project_id:state.project, document_id:id, parse_hash:doc.parse_hash, ...evidence
      });
    const offset = location ? location.start : index === -1 ? -1 : Array.from(doc.text.slice(0, index)).length;
    const page = provenance.text_coverage?.pages?.find((p) => p.start <= offset && offset < p.end)?.page ||
      (location?.located && evidence.pages?.[0]);
    const translation = paper ? createPaperTranslation({doc, scopeLabel, page, heading, text, translateTab, current}) : null;
    if (translation) {
      activeTranslation = translation;
      panel.append(translation.panel);
    }
    status.textContent = "";
    if (provenance.metadata_only) status.textContent = "本次仅取得题录，尚无摘要或正文。";
    else if (conflict) status.textContent = "来源标识有冲突，请先核对原始链接和文献版本。";
    else if (turn && !canPreview) status.textContent = c.text_kind === "abstract" ? "本次只取得摘要，可从上方链接查阅原文。" : "本次研究使用的原文版本";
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
        const download = el("a", "下载 PDF");
        download.href = pdfUrl;
        download.download = c.title.replace(/\.pdf$/i, "").replace(/[\\/:*?"<>|]/g, "_").slice(0, 100) + ".pdf";
        readerLinks.append(download);
        const frame = el("iframe");
        frame.title = "原文 PDF · " + c.title;
        if (!quote) status.textContent = conflict ? ResearchUX.documentIdentity(doc).text :
          !local && c.text_kind === "abstract" && provenance.metadata_only ? "正在预览公开 PDF。本轮分析使用的是题录。" : "";
        pdfTab.textContent = local ? "原始 PDF" : "公开 PDF";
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
        else if (error.code === "no_public_copy") status.textContent = "未找到公开 PDF，可从论文主页核对其他获取方式。";
        else if (error.code === "source_identity_conflict") status.textContent = "来源与论文标识不一致，已停止预览。";
        else status.textContent = "暂未取得 PDF，已保留本次研究材料。可重试或从上方链接打开原站。";
        pdfTab.textContent = "重试 PDF";
        if (!file.hidden) show("text");
      } finally {
        loading = false;
        translateTab.disabled = false;
      }
    }
    show(canPreview && !quote ? "pdf" : "text");
    if (location) {
      const pages = evidence.pages?.length ? evidence.pages : page ? [page] : [];
      status.textContent = (c.text_kind === "abstract" ? "摘要 · " : "") +
        (location.located && pages.length ? "第 " + pages.join("、") + " 页 · " : "") + location.description;
      if (location.located) {
        const source = ResearchUX.sourceIndex(doc.text);
        const mark = el("mark", location.quote);
        mark.className = "citation-hit";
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

  function fileKey(doc) {
    return doc.work_id || doc.id || doc.key;
  }
  function restoreFile(doc) {
    if (removedFiles.delete(fileKey(doc))) localStorage.setItem(removedKey(), JSON.stringify([...removedFiles]));
  }
  function removeButton(doc, title) {
    const remove = action("×", () => {
      removedFiles.add(fileKey(doc));
      localStorage.setItem(removedKey(), JSON.stringify([...removedFiles]));
      paintFiles();
      removedList.querySelector("summary").focus({preventScroll:true});
    });
    remove.className = "desk-remove";
    remove.title = "从文件栏移除，保留原文和引用";
    remove.setAttribute("aria-label", "从文件栏移除“" + title + "”");
    return remove;
  }
  function paintRemoved(files) {
    const rows = [...files].filter(([key]) => removedFiles.has(key));
    removedList.hidden = !rows.length;
    if (!rows.length) removedList.open = false;
    removedList.querySelector("summary span").textContent = rows.length;
    removedList.querySelector("div").replaceChildren(...rows.map(([, doc]) => {
      const title = doc.content?.title || doc.title;
      const restore = action("恢复", () => {
        restoreFile(doc);
        paintFiles();
        (removedList.hidden ? $("#file-search") : removedList.querySelector("summary")).focus({preventScroll:true});
      });
      restore.setAttribute("aria-label", "恢复到文件栏“" + title + "”");
      const row = el("div", undefined, "desk-file");
      const name = el("b", title);
      name.title = title;
      row.append(name, restore);
      return row;
    }));
  }
  function fileRow(doc, canSelect, note) {
    const row = el("div", undefined, "desk-file");
    const content = doc.content || state.documents.find((item) => item.id === doc.id)?.content || doc;
    const title = content.title;
    const open = action("", () => readAlong(doc.id, "", !!note));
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
    const kind = savedPDF(content) ? "已保存 PDF" : content.text_kind === "full_text" ? "已取正文" :
      content.text_kind === "abstract" ? (content.full_text_url ? "摘要 · 有全文链接" : "仅存摘要") : kindNames[content.kind] || "参考文献";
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
    label.append(name, el("small", note || kind + " · 同屏阅读"));
    open.append(icon, label);
    row.append(open);
    const original = fullTextLink(content) || sourceLink(content.url || doc.url, code ? "代码" : "主页");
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
      toggle.title = picked ? "移出本次对话" : toggle.disabled ? "最多选择 6 份材料" : "加入本次对话";
      toggle.setAttribute("aria-label", toggle.title + " · " + title);
      toggle.setAttribute("aria-pressed", String(picked));
      row.append(toggle);
    }
    row.append(removeButton(doc, title));
    return row;
  }
  function indexResearch(record) {
    paperTurns.clear();
    const papers = new Map(), byId = new Map(), outputs = new Map();
    const library = new Map(state.documents.map(d => [d.id, d]));
    function add(item, id, kind, flags = {}) {
      const saved = library.get(id)?.content;
      const title = item.title || saved?.title;
      if (!title || !(id || item.url)) return;
      const doi = item.doi || saved?.doi;
      const key = byId.get(id) || (doi ? "doi:" + doi.toLowerCase() : item.url || id);
      const paper = papers.get(key) || {key};
      if (id) byId.set(id, key);
      kind = kind || saved?.text_kind;
      if (!paper.id || kind === "full_text" || !paper.content?.text_kind && kind) {
        const previous = paper.id === id ? paper.content : null;
        paper.id = id;
        paper.work_id = library.get(id)?.work_id;
        paper.content = {kind:"paper", title, url:item.url || saved?.url || paper.content?.url, text_kind:kind,
          full_text_url:item.full_text_url || saved?.full_text_url || previous?.full_text_url,
          pdf_saved:item.pdf_saved || saved && savedPDF(saved) || previous?.pdf_saved};
        paper.year = item.year || saved?.published_on?.slice(0,4) || paper.year;
        paper.metadata = item.metadata_only || saved?.provenance?.metadata_only;
      }
      paper.authors = item.authors || saved?.authors || paper.authors;
      paper.venue = item.venue || saved?.provenance?.venue || paper.venue;
      paper.doi = doi || paper.doi;
      paper.note = item.fields?.finding || item.reason || item.excluded || paper.note;
      for (const [flag, value] of Object.entries(flags)) if (value) paper[flag] = value;
      papers.set(key, paper);
      return paper;
    }
    for (const t of record.turns) {
      for (const id of t.paper_ids || []) paperTurns.set(id, t.id);
      const s = t.survey, r = t.retrieval, v = t.verification, info = t.identification;
      const matrix = s?.matrix || r;
      const read = new Map(s?.matrix?.rows.map(row => [row.number, row.document_id]));
      for (const p of s?.pool || []) {
        const body = read.get(p.number) || p.read_id;
        const item = add(p, body || p.source_id, body ? "full_text" : p.text_kind,
          {primary:p.primary && !p.earlier, reading:s.reading_number === p.number && t.status === "running"});
        if (item && p.source_id) byId.set(p.source_id, item.key);
      }
      for (const p of r?.records || t.pending_papers || []) add(p, p.id, p.kind);
      for (const p of t.checked_papers || []) add(p, p.id, p.kind, {verified:true});
      for (const p of t.guide?.papers || []) add(p, p.id, p.text_kind);
      for (const p of t.guide?.works || []) add(p, p.id, p.kind, {core:true});
      for (const row of matrix?.rows || []) {
        add(row, row.document_id, matrix.reading_scope[row.document_id].text_kind, {core:true});
      }
      for (const c of v?.comparisons || []) {
        add(c, c.document.id, c.reading_scope?.text_kind, {verified:true});
      }
      if (!t.reply && !s) continue;
      function result(label, section, title = t.message) {
        if (!outputs.has(label)) outputs.set(label, []);
        outputs.get(label).unshift({turn:t.id, section, title, round:t.automatic?.round});
      }
      if (s?.matrix?.rows.length || r?.deliverable === "matrix" && r.rows?.length) result("证据矩阵","matrix");
      if (r?.deliverable === "evidence" && r.rows?.length) result("单项补证","evidence");
      if (s?.draft) result("调研综述","survey",s.draft.title);
      else if (s?.summary) result("阶段总结","summary");
      if (info?.variable_table) result("跨论文变量","variables");
      if (info?.diagnosis || t.guide?.focus) result("空白分析","analysis");
      for (const draft of info?.drafts || []) {
        if (draft.duplicate_of == null) result("候选假设",draft.version_id,draft.idea.node.question);
      }
      if (t.reply?.candidate) result("候选假设","candidate",t.reply.candidate.question);
      if (v) result(v.formal ? "正式反查" : "只读初核","verification",v.claims[1].question);
      if (t.review?.sentences) {
        result(t.review.judgment.claim_id === "P1" ? "实验边界" : "缺口综述","review");
        if (t.review.proposal) result("研究提案","proposal",t.review.proposal.title_zh);
      }
      if (t.review?.plan?.experiment_plan || t.reply?.candidate || info?.drafts?.length) result("实验方案","experiment");
    }
    return {papers:[...papers.values()], outputs};
  }

  function appendPaperDownloads(container) {
    if (!research?.papers.length) return;
    const papers = research.papers;
    const links = papers.filter(p => p.content.full_text_url).length;
    const list = el("details", undefined, "paper-downloads");
    const summary = el("summary", "文献与下载");
    summary.append(el("span", papers.length + " 篇 · " + links + " 个全文链接"));
    list.append(summary);
    list.ontoggle = () => {
      if (!list.open || list.childElementCount > 1) return;
      list.append(el("small","点击论文标题对照阅读。PDF 打开后可直接下载，外部链接以原站实际提供的版本为准。"));
      for (const p of papers) {
        const row = el("div");
        const c = p.content;
        const open = p.id ? action(c.title, () => readAlong(p.id, "", true)) : el("strong", c.title);
        const role = p.core ? "核心精读" : p.verified ? "反查文献" : p.primary ? "初筛通过" : "检索文献";
        const authors = p.authors?.length > 3 ? p.authors.slice(0, 3).join("、") + " 等" : p.authors?.join("、");
        row.append(open, el("small", [role, authors, p.year, p.venue, p.doi && "DOI " + p.doi].filter(Boolean).join(" · ")));
        if (p.note) row.append(el("p", p.note));
        const full = fullTextLink(c), home = sourceLink(c.url, "论文主页");
        if (full) row.append(full);
        if (home && home.href !== full?.href) row.append(home);
        if (c.pdf_saved) row.append(el("small", "已保存 PDF，可在阅读器下载"));
        else if (!full) row.append(el("small", "暂无全文直链"));
        list.append(row);
      }
    };
    container.append(list);
  }

  function paintResearch(visiblePapers) {
    const panel = $("#research-files"), papers = $("#research-papers"), outputs = $("#research-outputs");
    const input = $("#file-search"), query = input.value.trim();
    papers.replaceChildren();
    outputs.replaceChildren();
    panel.hidden = !research;
    if (!research) return;
    function group(container, name, rows, draw, open = false) {
      if (!rows.length) return;
      const list = el("details", undefined, "file-group");
      list.dataset.group = name;
      const summary = el("summary");
      summary.append(el("span",name),el("small",rows.length));
      list.append(summary);
      const append = () => {
        if (!list.open || list.childElementCount > 1) return;
        for (const row of rows) list.append(draw(row));
      };
      list.open = !!query || (fileGroups.get(name) ?? open);
      let wasOpen = list.open;
      list.ontoggle = () => {
        if (list.open !== wasOpen && !query && list.isConnected) fileGroups.set(name, list.open);
        wasOpen = list.open;
        append();
      };
      append();
      container.append(list);
    }
    const heading = el("h3","研究成果");
    const report = action("完整报告",()=>{ closeDrawers(); return IdeaWorkspace.readReport(); });
    heading.append(report);
    if (research.outputs.size || visiblePapers.length) outputs.append(heading);
    for (const [name, entries] of research.outputs) {
      const rows = entries.filter(row => matches(name + " " + row.title, input));
      const jump = (row, label) => {
        const open = action(label,()=>{ closeDrawers(); IdeaWorkspace.openResult(row.turn, row.section); });
        open.title = row.title;
        open.className = "desk-result";
        return open;
      };
      if (rows.length === 1) outputs.append(jump(rows[0], name));
      if (rows.length > 1) group(outputs, name, rows, row => jump(row,
        (row.round ? "第 " + row.round + " 版 · " : "") + row.title));
    }
    const rows = visiblePapers.filter(p => matches(p.content.title, input) ||
      matches(translatedTitles.get(p.content.title)?.text || "", input));
    const core = rows.filter(p => p.core);
    const draw = p => {
      if (!p.id) {
        const row = el("div", undefined, "desk-file");
        row.append(sourceLink(p.content.url, p.content.title) || el("span", p.content.title), removeButton(p, p.content.title));
        return row;
      }
      const label = p.reading ? "正在精读" : p.content.pdf_saved ? "已保存 PDF" :
        p.content.text_kind === "full_text" ? "已取正文" : p.metadata ? "仅题录" :
        p.content.text_kind === "abstract" ? p.content.full_text_url ? "摘要 · 有全文链接" : "仅摘要" : "来源材料";
      const row = fileRow(p, false, [p.year, label].filter(Boolean).join(" · "));
      if (p.reading) row.classList.add("reading-now");
      return row;
    };
    if (rows.length) papers.append(el("h3","本次研究"));
    group(papers,"检索文献",rows,draw,!core.length && !rows.some(p=>p.primary));
    group(papers,"初筛通过",rows.filter(p => p.primary),draw);
    group(papers,"已获取全文",rows.filter(p => p.content.text_kind === "full_text"),draw);
    group(papers,"核心精读",core,draw,true);
    group(papers,"反查文献",rows.filter(p => p.verified),draw);
    panel.hidden = !outputs.childElementCount && !papers.childElementCount && $("#file-progress").hidden;
  }

  function updateResearch(record) {
    const progress = $("#file-progress");
    const active = record?.turns.find(t => ["queued","running","waiting_check"].includes(t.status));
    progress.hidden = !active;
    const text = active ? IdeaWorkspace.progressText(active) : "";
    if (progress.textContent !== text) progress.textContent = text;
    const key = JSON.stringify(record?.turns.map(t=>[t.id,t.status,t.events.length,t.checked_papers?.length,t.waiting?.compared,t.review?.state]));
    if (key === researchKey) return;
    researchKey = key;
    research = record ? indexResearch(record) : null;
    if (!record) paperTurns.clear();
    paintFiles();
  }
  function paintFiles() {
    const creating = !currentId && !isProjectReadOnly();
    const library = state.documents.filter((d) => !d.work_id || d.work_id === d.id);
    const items = new Map(library.map((d) => [d.id, d]));
    const papers = research?.papers || [];
    const visible = doc => !removedFiles.has(fileKey(doc));
    const all = library.filter(visible);
    paintResearch(papers.filter(visible));
    for (const id of chosen) if (!visible(items.get(id) || eligible.get(id))) chosen.delete(id);
    const pending = [...chosen].map((id) => eligible.get(id));
    const linked = creating ? pending.map(doc => items.get(doc.id) || doc) :
      [...new Map(sources.map((d) => {
        const id = primaryId(d.id);
        return [id, items.get(id) || d];
      })).values()];
    const selected = linked.filter(visible);
    const files = new Map([...papers, ...linked, ...library].map(doc => [fileKey(doc), doc]));
    paintRemoved(files);
    const section = $("#thread-files");
    section.hidden = !selected.length;
    section.querySelector("div").replaceChildren(...selected.map((doc) => fileRow(doc, creating)));
    const chips = $("#idea-host .desk-attachments");
    if (chips) {
      chips.replaceChildren(...pending.map((doc) => {
        const remove = action("", () => { chosen.delete(doc.id); paintFiles(); });
        remove.append(el("span", doc.title), el("b", "×"));
        remove.title = "移出本条消息 · " + doc.title;
        remove.setAttribute("aria-label", remove.title);
        return remove;
      }));
    }
    const attach = $("#idea-host .desk-attach");
    if (attach) attach.textContent = chosen.size ? "已选 " + chosen.size + " 份材料" : "选择课题文件";
    const rows = all.filter((doc) => (matches(doc.content.title, $("#file-search")) ||
      matches(translatedTitles.get(doc.content.title)?.text || "", $("#file-search"))) &&
      !selected.some((item) => item.id === doc.id));
    $("#file-total").textContent = [...files.values()].filter(visible).length;
    const list = $("#file-list");
    list.replaceChildren();
    if (!all.length) {
      list.append(el("p", $("#file-search").value ? "没有匹配的课题文件。" : library.length ? "课题文件已移除，可在下方恢复。" :
        isProjectReadOnly() ? "课题里还没有文件。" : "点输入框的「＋」上传文件，或点「导入」粘贴原文。"));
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
    research = null;
    researchKey = "";
    paperTurns.clear();
    fileGroups.clear();
    $("#file-progress").hidden = true;
    paintResearch();
    sources = [];
    removedFiles.clear();
    removedList.hidden = true;
    removedList.open = false;
    removedList.querySelector("div").replaceChildren();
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
    removedFiles = new Set(JSON.parse(localStorage.getItem(removedKey()) || "[]"));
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
    if (currentId && currentId !== record?.id) {
      closeReader();
      fileGroups.clear();
      $("#file-search").value = "";
      $("#research-papers").replaceChildren();
      $("#research-outputs").replaceChildren();
    }
    currentId = record?.id || null;
    if (record) chosen.clear();
    const documents = new Map((record?.sources || []).map((doc) => [doc.id, doc]));
    const cited = new Set(record?.turns.flatMap((turn) => [
      ...(turn.document_ids || []), ...turn.evidence.map((item) => item.source_id)
    ]));
    for (const doc of state.documents) if (cited.has(doc.id)) documents.set(doc.id, doc);
    sources = [...documents.values()];
    if (record) remember(record);
    else paintHistory();
    researchKey = "";
    updateResearch(record);
  }
  function materials(docs, newDraft) {
    const usable = new Map(docs.filter((doc) => doc.available).map((doc) => [doc.id, doc]));
    eligible = new Map();
    for (const doc of usable.values()) {
      const preferred = usable.get(primaryId(doc.id)) || doc;
      eligible.set(preferred.id, {...preferred, related: doc.related || eligible.get(preferred.id)?.related});
    }
    for (const { id, content } of state.documents) {
      if (content.kind === "project_document" && content.url.startsWith("urn:sha256:"))
        eligible.set(id, { id, title: content.title });
    }
    chosen = new Set(newDraft
      ? [...eligible.keys()].filter((id) => eligible.get(id).related).slice(0, 6)
      : [...chosen].map(primaryId).filter((id) => eligible.has(id)));
    paintFiles();
  }
  function attach(doc) {
    restoreFile(state.documents.find(d => d.id === doc.id) || doc);
    eligible.set(doc.id, doc);
    chosen.add(doc.id);
    paintFiles();
  }
  function selectFiles() {
    closeReader();
    setPanels(!small.matches && !left.hidden, true);
    if (!state.documents.length) $("#desk-import").focus();
    else $("#file-search").focus();
  }
  return { init, reset, display, updateResearch, latest, forgetThread, materials, attach, restoreFile, selectFiles, readAlong, sourceLink, updateSend,
    appendPaperDownloads,
    selected: () => [...chosen], sync() { paintHistory(); paintFiles(); } };
})();
