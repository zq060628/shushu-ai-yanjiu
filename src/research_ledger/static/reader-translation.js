"use strict";

async function localPaperTranslator(pair, signal, progress) {
  if (!window.Translator || await Translator.availability(pair) === "unavailable") {
    throw new Error("浏览器暂不支持这个翻译方向。请使用新版桌面 Edge 或 Chrome，或更换语言。");
  }
  signal.throwIfAborted();
  try {
    return await Translator.create({...pair, signal, monitor(monitor) {
      monitor.addEventListener("downloadprogress", event => {
        if (!signal.aborted) progress(Math.round(event.loaded * 100));
      });
    }});
  } catch {
    throw new Error("本机语言包未就绪，请检查网络后重试。");
  }
}

// The local translator can return English unchanged, including a single clause in an
// otherwise translated paragraph. Leave names, identifiers and citation abbreviations alone.
function untranslatedEnglish(output, input) {
  const parts = output.match(/[A-Za-z]+(?:[ -][A-Za-z]+)*/g) || [];
  return parts.filter(part => {
    if (!input.includes(part) || /(?:^| )et al$|^(?:arXiv|doi)$/i.test(part)) return false;
    const words = part.split(" ");
    if (words.length === 1) return part === input && /^[A-Za-z][a-z]{3,}$/.test(part);
    return words.some(word => /^[a-z]{2,}$/.test(word)) || words.length >= 4 ||
      words.every(word => /^[A-Z]{3,}$/.test(word));
  });
}

async function translatePaperPassage(translator, original, direction, signal) {
  const input = original.replace(/([a-z])-\n(?=[a-z])/g, "$1").replace(/\s+/g, " ")
    .replace(/[\x00-\x1f]/g, "").normalize("NFKC").trim();
  async function request(text) {
    try { return (await translator.translate(text, {signal})).trim(); }
    catch { signal.throwIfAborted(); return ""; }
  }
  let output = await request(input);
  const english = direction === "en-zh";
  const leftovers = english ? untranslatedEnglish(output, input) : [];
  let failed = false;
  if (!output || (leftovers.length && output === input)) {
    // Re-submit smaller sentences/clauses instead of repeating the same failed request.
    const pieces = input.split(/(?<=[.!?;:,])\s+/);
    if (pieces.length > 1) {
      const results = [];
      for (const piece of pieces) {
        const result = await request(piece);
        if (!result) failed = true;
        results.push(result || piece);
      }
      output = results.join(" ");
    } else if (english) {
      const phrase = /^[A-Z -]+$/.test(input) ? input.toLowerCase() : input;
      const result = await request(/[.!?]$/.test(phrase) ? phrase.slice(0,-1) : phrase + ".");
      if (/\p{Script=Han}/u.test(result)) output = /[.!?]$/.test(input) ? result : result.replace(/[。.]$/, "");
    }
  } else {
    for (const phrase of new Set(leftovers)) {
      const replacement = await request(phrase);
      if (/\p{Script=Han}/u.test(replacement)) output = output.replaceAll(phrase, () => replacement);
    }
  }
  return {output, incomplete:failed || !output || (english && untranslatedEnglish(output, input).length > 0)};
}

// The reader owns the translator, extracted PDF and translations for one paper version.
function createPaperTranslation({doc, scopeLabel, page, heading, text, translateTab, current}) {
  const panel = el("section", undefined, "reader-translation");
  panel.hidden = true;
  panel.setAttribute("aria-label", "论文翻译");
  const tools = el("div", undefined, "translation-tools");
  const language = el("select");
  language.setAttribute("aria-label", "翻译方向");
  for (const [value, label] of [["en-zh","英译中"], ["zh-en","中译英"], ["ja-zh","日译中"],
    ["de-zh","德译中"], ["fr-zh","法译中"], ["ko-zh","韩译中"]]) {
    language.append(new Option(label, value));
  }
  const pager = el("div", undefined, "translation-pages");
  const pages = el("select"), previous = el("button", "‹"), next = el("button", "›");
  pages.setAttribute("aria-label", "选择翻译页");
  previous.setAttribute("aria-label", "上一页");
  next.setAttribute("aria-label", "下一页");
  pager.append(previous, pages, next);
  pager.hidden = true;
  const toggle = action("只看译文", () => {
    if (pdfBlob) {
      const original = content.classList.toggle("pdf-original");
      toggle.textContent = original ? "看译文" : "看原文";
      heading.textContent = original ? doc.content.title : cache.get(language.value + ":" + doc.content.title) || doc.content.title;
    } else {
      const only = panel.classList.toggle("translation-only");
      toggle.textContent = only ? "双语对照" : "只看译文";
    }
  });
  const mode = el("select"), zoom = el("select");
  mode.setAttribute("aria-label", "PDF 翻译排版");
  mode.append(new Option("原版译文", "page"), new Option("双语对照", "both"), new Option("只看译文", "text"));
  mode.onchange = () => render();
  zoom.setAttribute("aria-label", "PDF 缩放");
  for (const scale of [100,125,150,200,250]) zoom.append(new Option(scale === 100 ? "适宽" : scale + "%", scale));
  zoom.onchange = () => {
    const sheet = content.children[pageNumber - 1];
    const fraction = (content.scrollTop - sheet.offsetTop) / sheet.offsetHeight;
    content.style.setProperty("--pdf-width", zoom.value + "%");
    content.scrollTop = sheet.offsetTop + fraction * sheet.offsetHeight;
  };
  const status = el("div", undefined, "translation-status");
  status.setAttribute("role", "status");
  const retry = action("重试", () => { render(); });
  retry.hidden = true;
  const content = el("div", undefined, "translation-content");
  content.tabIndex = 0;
  tools.append(language, pager, mode, zoom, toggle);
  panel.append(tools, status, retry, content);

  const provenance = doc.content.provenance || {};
  const savedPages = provenance.text_coverage?.pages?.length ? provenance.text_coverage.pages :
    (doc.content.segments || []).filter(s => s.page != null);
  const cache = new Map(), scans = new Map();
  let run, pdfjs, pdfTask, sourceIndex, pdfBlob, selection, pageNumber = page || 1;
  function selectedText() {
    const range = window.getSelection();
    return range && text.contains(range.anchorNode) && text.contains(range.focusNode)
      ? range.toString().trim() : "";
  }
  function updateSelection() {
    translateTab.textContent = panel.hidden && selectedText() ? "翻译选段" : "翻译";
  }
  translateTab.title = "翻译当前内容。也可先在保存文本中选中一段。";
  translateTab.addEventListener("mousedown", event => {
    if (selectedText()) event.preventDefault();
  });
  document.addEventListener("selectionchange", updateSelection);

  function connectPages(sheets) {
    const count = sheets.length;
    pager.hidden = count < 2;
    if (count > 1 && pages.length !== count) {
      pages.replaceChildren();
      for (let i = 1; i <= count; i++) pages.append(new Option("第 " + i + " / " + count + " 页", i));
    }
    function select(number) {
      pageNumber = number;
      pages.value = number;
      previous.disabled = number === 1;
      next.disabled = number === count;
      status.replaceChildren(sheets[number - 1].status);
    }
    function pageTop(number) {
      const offset = sheets[number - 1].root.offsetTop - sheets[0].root.offsetTop;
      return Math.min(offset, content.scrollHeight - content.clientHeight);
    }
    function jump(number) {
      select(number);
      content.scrollTop = pageTop(number);
    }
    previous.onclick = () => jump(pageNumber - 1);
    next.onclick = () => jump(pageNumber + 1);
    pages.onchange = () => jump(Number(pages.value));
    jump(pageNumber <= count ? pageNumber : 1);
    content.onscroll = () => {
      if (count < 2) return;
      const top = content.scrollTop, bottom = top + content.clientHeight;
      // Several short pages can share the same scroll position at the end.
      if (Math.abs(top - pageTop(pageNumber)) <= 1) return;
      const middle = (top + bottom) / 2;
      let i = pageNumber - 1;
      if (top <= 1) i = 0;
      else if (bottom >= content.scrollHeight - 1) i = count - 1;
      else {
        while (i > 0 && sheets[i].root.offsetTop > middle) i--;
        while (i + 1 < count && sheets[i + 1].root.offsetTop <= middle) i++;
      }
      if (i + 1 !== pageNumber) select(i + 1);
    };
  }
  language.onchange = () => render();

  async function openPDF(signal) {
    // Saved text has no glyph positions. Both saved and public PDF views use the exact open bytes.
    pdfjs = await import("./vendor/pdfjs/pdf.min.mjs");
    signal.throwIfAborted();
    if (!pdfTask) {
      const data = await pdfBlob.arrayBuffer();
      signal.throwIfAborted();
      pdfjs.GlobalWorkerOptions.workerSrc = "/static/vendor/pdfjs/pdf.worker.min.mjs";
      const standardFontDataUrl = new URL("/static/vendor/pdfjs/", location.href).href;
      pdfTask = pdfjs.getDocument({data, useWasm: false, useSystemFonts: true, fontExtraProperties: true, standardFontDataUrl});
    }
    return pdfTask.promise;
  }

  async function readPage(pdf, number, paper, signal) {
    if (selection) return selection;
    if (!pdf) {
      if (!savedPages.length) return doc.text;
      sourceIndex ??= ResearchUX.sourceIndex(doc.text);
      const segment = savedPages[number - 1];
      return segment.start == null ? "" : sourceIndex.slice(segment.start, segment.end);
    }
    const sheet = await pdf.getPage(number);
    try {
      signal.throwIfAborted();
      if (!paper) {
        const {items} = await sheet.getTextContent();
        const raw = items.map(item => item.str + (item.hasEOL ? "\n" : "")).join("");
        if (raw.trim() || language.value !== "en-zh" || scans.has(number)) return raw;
      }
      const {pdfTranslationPage} = await import("./pdf-translation.js");
      signal.throwIfAborted();
      return await pdfTranslationPage(sheet, pdfjs, paper || el("div"), signal);
    } finally {
      sheet.cleanup();
    }
  }

  function paragraphs(raw) {
    const blocks = [];
    for (let part of raw.replace(/\r\n?/g, "\n").split(/\n\s*\n|(?<=[.!?。！？])\n/)) {
      part = part.trim();
      while (part.length > 900) {
        const sentence = part.lastIndexOf(". ", 900);
        const space = part.lastIndexOf(" ", 900);
        const end = sentence > 300 ? sentence + 1 : space > 300 ? space : 900;
        blocks.push(part.slice(0, end));
        part = part.slice(end).trimStart();
      }
      if (part) blocks.push(part);
    }
    return blocks;
  }

  async function render() {
    run?.abort();
    run = new AbortController();
    const {signal} = run;
    const [sourceLanguage, targetLanguage] = language.value.split("-");
    const pair = {sourceLanguage, targetLanguage};
    const label = selection ? "选中内容" : pdfBlob ? "当前 PDF" : scopeLabel;
    const active = () => !signal.aborted && current();
    const layout = !!pdfBlob && mode.value === "page";
    mode.hidden = !pdfBlob;
    zoom.hidden = !layout;
    zoom.disabled = true;
    toggle.hidden = !!pdfBlob && !layout;
    content.classList.remove("pdf-original");
    content.classList.toggle("pdf-layout", layout);
    if (pdfBlob) panel.classList.toggle("translation-only", mode.value === "text");
    toggle.textContent = layout ? "看原文" : panel.classList.contains("translation-only") ? "双语对照" : "只看译文";
    heading.textContent = doc.content.title;
    content.replaceChildren();
    content.scrollTop = 0;
    content.scrollLeft = 0;
    retry.hidden = true;
    pager.hidden = true;
    status.textContent = "正在准备本机翻译，首次使用需要下载语言包…";
    try {
      const translator = await localPaperTranslator(pair, signal, percent => {
        if (active()) status.textContent = "本机语言包下载中 · " + percent + "%";
      });
      if (!active()) { translator.destroy(); return; }
      signal.addEventListener("abort", () => translator.destroy(), {once:true});
      status.textContent = "正在读取" + label + "…";
      const pdf = pdfBlob ? await openPDF(signal) : null;
      if (!active()) return;
      const count = pdf ? pdf.numPages : selection ? 1 : savedPages.length || 1;
      if (layout) {
        const first = await pdf.getPage(1);
        if (!active()) return;
        const size = first.getViewport({scale:1});
        content.style.setProperty("--page-ratio", size.width + " / " + size.height);
      }
      const sheets = Array.from({length:count}, (_, index) => {
        const number = index + 1;
        const root = el("div", undefined, "translation-sheet");
        root.dataset.page = number;
        root.setAttribute("aria-label", "第 " + number + " 页");
        const paper = layout ? el("div", undefined, "pdf-translation-page") : null;
        if (paper) root.append(paper);
        return {number, root, paper, status:el("span", "正在读取" + label + "…")};
      });
      content.append(...sheets.map(sheet => sheet.root));
      connectPages(sheets);
      zoom.disabled = false;

      async function load(sheet) {
        sheet.job = new AbortController();
        const task = sheet.job.signal;
        sheet.status.textContent = "正在读取" + label + "…";
        sheet.root.setAttribute("aria-busy", "true");
        const failed = await renderPage(sheet, pdf, translator, label);
        if (task.aborted) return;
        sheet.root.removeAttribute("aria-busy");
        if (failed) sheet.status.append(" ", action("重试", () => {
          (sheet.paper || sheet.root).replaceChildren();
          return load(sheet);
        }));
      }
      // Keep page positions in the document, but release distant high-resolution canvases.
      const observer = new IntersectionObserver(entries => {
        if (!active()) return;
        for (const entry of entries) {
          const sheet = sheets[entry.target.dataset.page - 1];
          if (entry.isIntersecting) {
            if (!sheet.job) load(sheet);
          } else if (sheet.paper && sheet.job) {
            sheet.job.abort();
            sheet.job = null;
            sheet.paper.replaceChildren();
            sheet.status.textContent = "正在读取" + label + "…";
          }
        }
      }, {root:content, rootMargin:"320px 0px"});
      for (const sheet of sheets) observer.observe(sheet.root);
      signal.addEventListener("abort", () => {
        observer.disconnect();
        content.onscroll = previous.onclick = next.onclick = pages.onchange = null;
        for (const sheet of sheets) sheet.job?.abort();
      }, {once:true});
    } catch (error) {
      if (!active()) return;
      run.abort();
      status.textContent = error.message;
      retry.hidden = false;
    }
  }

  async function renderPage({number, root, paper, status, job}, pdf, translator, label) {
    const {signal} = job;
    const active = () => !signal.aborted && current();
    const [sourceLanguage, targetLanguage] = language.value.split("-");
    const layout = !!paper;
    let translating = false;
    try {
      const source = await readPage(pdf, number, paper, signal);
      if (!active()) return;
      translating = true;
      const blocks = layout ? source.blocks : paragraphs(typeof source === "string" ? source : "");
      const scan = pdf && language.value === "en-zh" && (source.scan || scans.has(number));
      if (!blocks.length && !scan) {
        status.textContent = layout && source.hasText ? "本页没有可安全替换的正文，已保留原页。" :
          "此页没有可提取的文字。图片识别目前仅支持英译中。";
        return;
      }
      let failed = 0, scanFailed = false;
      async function translate(original) {
        const key = language.value + ":" + original;
        if (cache.has(key)) return {output:cache.get(key)};
        const result = await translatePaperPassage(translator, original, language.value, signal);
        if (result.incomplete) failed++;
        else cache.set(key, result.output);
        return result;
      }
      if (!selection) {
        const {output:title} = await translate(doc.content.title);
        if (!active()) return;
        if (title && !content.classList.contains("pdf-original")) heading.textContent = title;
      }
      let translatedCount = 0, recognized = 0;
      const labels = new Set();
      async function renderBlocks(batch, progress) {
        for (const [i, block] of batch.entries()) {
          status.textContent = progress + (i + 1) + " / " + batch.length;
          const original = block.text ?? block;
          const {output, incomplete} = await translate(original);
          if (!active()) return;
          // Unchanged acronyms or names already have the right glyphs in the original.
          if (layout && !incomplete && output === original.trim()) continue;
          if (!incomplete) {
            translatedCount++;
            if (block.image) recognized++;
            if (layout && source.place(block, output)) continue;
          }
          const translated = incomplete ? "待核对 · " + (output || "未返回译文，请重试") : output;
          if (layout) {
            source.annotate(block, translated);
            continue;
          }
          if (block.image && block.lines[0].below) {
            if (labels.has(original)) continue;
            labels.add(original);
          }
          const row = el("section"), originalText = el("p", original, "translation-source");
          const result = el("p", translated, "translation-result");
          originalText.lang = sourceLanguage;
          result.lang = targetLanguage;
          row.append(originalText, result);
          root.append(row);
        }
      }
      await renderBlocks(blocks, label + " · 正在翻译 ");
      if (!active()) return;
      if (scan) {
        status.textContent = (blocks.length ? "正文已处理 · " : "") + "正在本机识别图中英文…";
        if (!scans.has(number)) {
          try {
            const images = await source.scan();
            if (!active()) return;
            scans.set(number, images);
          } catch {
            if (!active()) return;
            scanFailed = true;
          }
        }
        await renderBlocks(scans.get(number) || [], "正在补译图中文字 ");
        if (!active()) return;
      }
      status.textContent = failed || scanFailed ? "已翻译 " + translatedCount + " 处" :
        layout ? "原版翻译完成 · 共 " + translatedCount + " 处" : label + " · 本机翻译完成";
      if (recognized) status.append(" · 含图中文字 " + recognized + " 处");
      if (!blocks.length && !recognized && !failed && !scanFailed) status.textContent = "本页未识别出可翻译的英文，已保留原页。";
      if (paper?.querySelector(".pdf-annotation")) status.append(" · 点虚线看译文");
      if (failed) status.append(" · " + failed + " 处待核对");
      if (scanFailed) status.append(" · 图片识别失败");
      return failed || scanFailed;
    } catch {
      if (!active()) return;
      status.textContent = translating ? "本段翻译失败，已保留前面的译文。" : "此页解析失败，可切换到保存文本再翻译。";
      return true;
    }
  }

  function hide() {
    run?.abort();
    if (pdfBlob) content.replaceChildren();
    heading.textContent = doc.content.title;
    panel.hidden = true;
  }
  return {
    panel,
    open(blob) {
      selection = blob ? "" : selectedText();
      if (selection) window.getSelection().removeAllRanges();
      pdfBlob = blob;
      panel.hidden = false;
      panel.classList.remove("translation-only");
      translateTab.textContent = "翻译";
      render();
    },
    hide,
    destroy() {
      hide();
      document.removeEventListener("selectionchange", updateSelection);
      pdfTask?.destroy();
    },
  };
}
