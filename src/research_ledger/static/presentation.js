"use strict";
// Pure presentation rules: a successful collection is not a successful gap discovery.
const ResearchUX = {
  literalMatches(text, query, limit = 200) {
    text = String(text ?? "");
    query = String(query ?? "")
      .trim()
      .toLowerCase();
    const ranges = [];
    if (!query || limit < 1) return { ranges, truncated: false };
    const folded = text.toLowerCase();
    // Lowercasing can expand a code point (e.g. İ); preserve original UTF-16 slices.
    let starts, ends;
    if (folded.length !== text.length) {
      starts = [];
      ends = [];
      let offset = 0;
      for (const point of text) {
        for (let i = 0; i < point.toLowerCase().length; i++) {
          starts.push(offset);
          ends.push(offset + point.length);
        }
        offset += point.length;
      }
    }
    let from = 0,
      index;
    while ((index = folded.indexOf(query, from)) !== -1) {
      const start = starts ? starts[index] : index;
      const end = ends ? ends[index + query.length - 1] : index + query.length;
      from = index + query.length;
      if (ranges.length && start < ranges[ranges.length - 1].end) continue;
      if (ranges.length === limit) return { ranges, truncated: true };
      ranges.push({ start, end });
    }
    return { ranges, truncated: false };
  },
  highlight(node, text, query, el, limit = 200) {
    const result = this.literalMatches(text, query, limit);
    // All content is text nodes; search input is never HTML or a regular expression.
    node.textContent = "";
    let start = 0;
    for (const range of result.ranges) {
      node.append(
        el("span", text.slice(start, range.start)),
        el("mark", text.slice(range.start, range.end), "search-hit"),
      );
      start = range.end;
    }
    node.append(el("span", text.slice(start)));
    return result;
  },
  sourceFind({ parent, source, text, query, el, showSavedText, isCurrent }) {
    const toolbar = el("div", undefined, "source-find"),
      label = el("label", "在保存文本中查找"),
      input = el("input"),
      search = el("button", "查找"),
      previous = el("button", "上一处"),
      next = el("button", "下一处"),
      status = el("span", "仅查找本版本已保存的文字。", "source-find-status");
    input.type = "search";
    input.maxLength = 200;
    input.id = "source-find-input";
    input.value = query || "";
    label.htmlFor = input.id;
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    for (const button of [search, previous, next]) button.type = "button";
    previous.disabled = next.disabled = true;
    let marks = [],
      current = -1,
      truncated = false;
    const invalidate = (message = "筛选词已修改，请重新查找。") => {
      if (!isCurrent()) return;
      if (marks.length && source.contains(marks[0])) source.textContent = text;
      marks = [];
      current = -1;
      previous.disabled = next.disabled = true;
      status.textContent = message;
    };
    const move = (step) => {
      if (!isCurrent() || !marks.length) return;
      if (current >= 0) marks[current].setAttribute("data-current", "false");
      current = (current + step + marks.length) % marks.length;
      const mark = marks[current];
      mark.setAttribute("data-current", "true");
      status.textContent = `${current + 1} / ${marks.length} 处${truncated ? "（仅定位前 200 处，请细化关键词）" : ""} · 保存文本内匹配`;
      source.scrollTop += mark.getBoundingClientRect().top - source.getBoundingClientRect().top - 32;
      source.scrollIntoView({ block: "nearest" });
    };
    const run = () => {
      if (!isCurrent()) return;
      invalidate();
      showSavedText();
      if (!input.value.trim()) {
        status.textContent = "请输入关键词，仅查找本版本保存文本。";
        return;
      }
      // A search input strips line breaks from a pasted multi-line citation.
      const result = this.highlight(source, text, query || input.value, el);
      truncated = result.truncated;
      marks = Array.from(source.querySelectorAll("mark.search-hit"));
      previous.disabled = next.disabled = !marks.length;
      if (!marks.length) status.textContent = "保存文本中暂无匹配，可打开原始论文核对。";
      else move(1);
    };
    search.addEventListener("click", run);
    input.addEventListener("input", () => {
      query = "";
      invalidate();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        run();
      }
    });
    previous.addEventListener("click", () => move(-1));
    next.addEventListener("click", () => move(1));
    parent.addEventListener("change", (event) => {
      if (["source-page", "source-section"].includes(event.target?.id))
        invalidate("阅读范围已切换，重新查找可定位全部保存文本。");
    });
    toolbar.append(label, input, search, previous, next, status);
    return { toolbar, run, invalidate };
  },
  evidenceLocation(doc, evidence) {
    const unavailable = (description) => ({ located: false, description });
    if (!evidence) return unavailable("未找到所选引文记录，无法定位。可从候选证据重新选择。");
    if (evidence.project_id !== doc.project_id || evidence.document_id !== doc.id)
      return unavailable("引文属于另一份材料或课题，无法在当前材料中定位。");
    if (typeof doc.parse_hash !== "string" || !doc.parse_hash || evidence.parse_hash !== doc.parse_hash)
      return unavailable("引文与当前解析版本不一致，无法定位。请查看引用的原版本。");
    const index = this.sourceIndex(doc.text);
    if (
      !Number.isInteger(evidence.start) ||
      !Number.isInteger(evidence.end) ||
      evidence.start < 0 ||
      evidence.end <= evidence.start ||
      evidence.end > index.length
    )
      return unavailable("引文字符范围不符合当前保存文本，无法定位；原记录保持。");
    if (typeof evidence.quote !== "string" || index.slice(evidence.start, evidence.end) !== evidence.quote)
      return unavailable("记录的引文与当前位置逐字不一致，无法定位；请核对原文版本。");
    return {
      located: true,
      start: evidence.start,
      end: evidence.end,
      quote: evidence.quote,
      description: `引文已定位：字符 [${evidence.start}, ${evidence.end})。复核时请结合上下文阅读。`,
    };
  },
  documentIdentity(doc) {
    const check = doc.identity_check;
    const conflict = check?.status === "conflict";
    return {
      conflict,
      check,
      text: conflict
        ? "来源标识存在冲突。先核对标题、作者、DOI 与原文对应关系；此版本暂不能用于支持或差异判断，自动全文与引用扩展也会暂停。"
        : check?.status === "no_conflict_detected"
          ? "未发现明确的标识冲突；标题、作者及原文所属作品尚未核实。"
          : "此版本尚未记录来源标识检查；标题、作者及原文所属作品尚未核实。",
    };
  },
  sourceIndex(text) {
    // Stored Python offsets count Unicode code points; JS slice counts UTF-16 units.
    const points = Array.from(text);
    return { length: points.length, slice: (start, end) => points.slice(start, end).join("") };
  },
};
