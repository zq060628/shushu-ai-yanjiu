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
      const result = this.highlight(source, text, input.value, el);
      truncated = result.truncated;
      marks = Array.from(source.querySelectorAll("mark.search-hit"));
      previous.disabled = next.disabled = !marks.length;
      if (!marks.length) status.textContent = "保存文本中暂无匹配，可打开原始论文核对。";
      else move(1);
    };
    search.addEventListener("click", run);
    input.addEventListener("input", () => invalidate());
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
  experimentRevisionMatch(event, { candidate, actor, request }) {
    const p = event?.payload,
      after = p?.after,
      resourceCheck = {
        within_estimate: "fits_provided_constraints",
        exceeds: "exceeds_constraints",
        unknown: "unknown",
      }[p?.resource_assessment?.status];
    if (
      request.expected_version !== candidate.version ||
      typeof actor !== "string" ||
      !actor ||
      event?.project_id !== candidate.project_id ||
      event?.candidate_id !== candidate.id ||
      event?.actor_id !== actor ||
      event?.kind !== "experiment_plan_revised" ||
      p?.before_version !== request.expected_version ||
      p?.after_version !== request.expected_version + 1 ||
      p?.reason !== request.reason ||
      p?.novelty_changed !== false ||
      p?.scientifically_validated !== false ||
      !resourceCheck ||
      !Array.isArray(after?.experiment_access_evidence)
    )
      return false;
    const stable = (value) =>
      Array.isArray(value)
        ? value.map(stable)
        : value && typeof value === "object"
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, stable(value[key])]),
            )
          : value;
    const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
    const expected = {
      ...candidate.content,
      hypothesis: request.hypothesis,
      minimum_experiment: request.minimum_experiment,
      experiment_plan: { ...request.experiment_plan, resource_check: resourceCheck },
      experiment_access_evidence: after.experiment_access_evidence,
      ...(after.experiment_source_evidence
        ? { experiment_source_evidence: after.experiment_source_evidence }
        : {}),
      experiment_resources: {
        budget: request.resources,
        actor_id: actor,
        candidate_version: request.expected_version + 1,
      },
    };
    const designBasis = (content) => ({
      hypothesis: content.hypothesis ?? null,
      minimum_experiment: content.minimum_experiment ?? null,
      experiment_plan: content.experiment_plan ?? null,
      resource_budget: content.experiment_resources?.budget ?? {},
    });
    const previous = candidate.content.experiment_design_check;
    if (
      previous &&
      typeof previous === "object" &&
      !Array.isArray(previous) &&
      !same(designBasis(candidate.content), designBasis(expected))
    ) {
      expected.experiment_design_check = {
        ...previous,
        status: "stale",
        previous_status: Object.prototype.hasOwnProperty.call(previous, "previous_status")
          ? previous.previous_status
          : (previous.status ?? null),
        invalidation_reason: "experiment_content_revised",
        scientifically_validated: false,
      };
    }
    return (
      same(p.before, candidate.content) &&
      same(p.dataset_source_selections || [], request.dataset_source_selections || []) &&
      same(after, expected)
    );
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
  documentCoverage(doc) {
    const p = doc.content?.provenance || {},
      c = p.text_coverage;
    let message = !c
      ? "此版本未记录逐页解析检查，全文完整性尚未核实。"
      : c.status === "gaps_detected"
        ? "正文存在解析缺口。" +
          (c.pages_requiring_review?.length
            ? `需核对 PDF 第 ${c.pages_requiring_review.join("、")} 页。`
            : "")
        : "已记录文本提取检查，仍未验证排版、图表与科学内容完整性。";
    if (p.text_truncated) message += "保存文本被标记为截断，请核对原始材料。";
    if (p.text_limit) {
      message +=
        typeof doc.text === "string"
          ? `已保存 ${Array.from(doc.text).length.toLocaleString()} 字符，读取上限 ${p.text_limit.toLocaleString()}。`
          : `读取上限 ${p.text_limit.toLocaleString()} 字符；保存字符数请打开原文查看。`;
    }
    if (c?.locations_truncated) message += "部分段落未建立位置索引。";
    message +=
      (c
        ? c.ocr_performed
          ? "来源标记已执行 OCR，识别结果仍需核对。"
          : "本次解析未执行 OCR。"
        : "此版本未记录 OCR 状态。") + "未读到不能作为论文没有报告的证据。";
    return { text: message, warning: !!(c?.status === "gaps_detected" || p.text_truncated) };
  },
  reviewMaterial(doc, { includeIdentity = true } = {}) {
    const content = doc.content || {},
      kind = content.text_kind;
    const scope =
      {
        full_text: "全文",
        abstract: "摘要",
        manual_excerpt: "人工摘录",
        readme: "项目说明",
        synthetic: "合成文本",
      }[kind] || "范围未记录";
    let description =
      kind === "full_text"
        ? this.documentCoverage(doc).text
        : kind === "abstract" || kind === "manual_excerpt"
          ? "当前材料为摘要或摘录，不能代替全文核对。未提到某条件时应保持无法判断。"
          : kind === "readme"
            ? "项目说明只作为实现线索，不能代替论文证据。"
            : "保存范围未记录，不能把当前文字当成论文完整内容。";
    if (content.kind === "synthetic" || kind === "synthetic")
      description = "合成测试材料 · 用于工程验证。" + description;
    if (includeIdentity && this.documentIdentity(doc).conflict)
      description = this.documentIdentity(doc).text + " " + description;
    return {
      scope,
      version: doc.version || "未记录",
      characters: typeof doc.text === "string" ? Array.from(doc.text).length : null,
      description,
    };
  },

  libraryPage(key, total, previous = null, requested = null) {
    const size = 30;
    const pages = Math.max(1, Math.ceil(total / size));
    const retained = previous?.key === key ? previous.page : 1;
    const page = Math.min(pages, Math.max(1, Number.isInteger(requested) ? requested : retained));
    return { key, page, pages, size, total, start: (page - 1) * size, end: Math.min(page * size, total) };
  },
  reviewAccess(candidate, actorId, role) {
    if (!actorId) return "请先重新验证成员身份，再进行独立复核。";
    if (role === "viewer") return "当前为只读成员，无法提交正式复核。请由课题所有者或有权限的复核成员处理。";
    if (candidate.created_by === actorId)
      return "你是这一候选的创建者，需要另一位有权限的课题成员独立复核。不能复核自己的候选。";
    return null;
  },
  investigationLabel(job) {
    const mode = job.request.recheck_candidate_id
      ? "候选复查"
      : job.request.mode === "collect"
        ? "文献收集"
        : "候选发现";
    return `${job.created_at.slice(0, 10)} · ${mode} · ${job.request.question} · #${job.id.slice(0, 8)}`;
  },
  sourceIndex(text) {
    // Stored Python offsets count Unicode code points; JS slice counts UTF-16 units.
    const points = Array.from(text);
    return { length: points.length, slice: (start, end) => points.slice(start, end).join("") };
  },
  summarize(job, documents) {
    const ids = new Set(job?.result?.document_ids || []);
    const docs = documents.filter((d) => ids.has(d.id));
    const papers = docs.filter((d) => ["paper", "technical_report"].includes(d.content.kind));
    const opportunities = job?.result?.opportunities || [];
    return {
      documents: docs,
      papers,
      repositories: docs.filter((d) => d.content.kind === "repository"),
      candidateCount: (job?.result?.candidate_ids || []).length,
      analysisAvailable: !!job?.result?.analysis_available,
      comparisonCount: opportunities.reduce((n, o) => n + (o.comparison_ids || []).length, 0),
      completed: ["completed", "awaiting_review"].includes(job?.status),
      collectOnly: job?.request?.mode === "collect",
    };
  },
  stages(job) {
    const skipped = job.request.mode === "collect";
    const selected = job.request.analysis_strategy === "selected_materials";
    const noCandidates = job.result?.analysis_available && !(job.result.candidate_ids || []).length;
    return [
      ["plan", selected ? "确认选中材料" : "明确范围"],
      ["retrieve", selected ? "载入保存版本" : "收集论文"],
      ["synthesize", job.request.recheck_candidate_id ? "载入已有候选" : "提出候选"],
      [
        "countercheck",
        selected
          ? "比较选中材料"
          : job.request.analysis_strategy === "single_pass_baseline"
            ? "单轮材料比较（基线）"
            : "寻找已有工作",
      ],
      ["finish", selected ? "保存比较记录" : skipped ? "整理文献" : "形成方向卡"],
    ].map(([key, name]) => ({
      key,
      name,
      status:
        (skipped && ["synthesize", "countercheck"].includes(key)) || (key === "countercheck" && noCandidates)
          ? "skipped"
          : job.events.some((e) => e.kind === "stage_finished" && e.message === key)
            ? "done"
            : job.status === "running" && job.stage === key
              ? "active"
              : "pending",
    }));
  },
  readiness(project, model, mode, sources = ["openalex"], { fetchLocalFullText = false } = {}) {
    if (project?.member_role === "viewer")
      return {
        ok: false,
        action: "read",
        title: "当前为只读成员",
        reason: "可以阅读已有论文、候选和运行记录。新调研需由有写入权限的课题成员发起。",
      };
    if (!project)
      return {
        ok: false,
        action: "project",
        title: "先建立一个研究课题",
        reason: "课题用于保存你的问题、论文和后续比较。",
      };
    if ((sources.some((s) => s !== "local") || fetchLocalFullText) && !project.config.allow_external_queries)
      return {
        ok: false,
        action: "permissions",
        title: "先开启公开文献检索",
        reason: fetchLocalFullText
          ? "课题所有者允许外部访问后，才能按已有链接补取公开全文。"
          : "课题所有者开启后，系统才能把检索词发送到论文与代码数据库。",
      };
    if (mode === "discover" && !model?.configured)
      return {
        ok: false,
        action: "model",
        title: "需要连接模型才能发现候选",
        reason: "你仍然可以先收集文献；连接模型后再生成候选并检查已有工作。",
      };
    if (mode === "discover" && !project.config.allow_model_egress)
      return {
        ok: false,
        action: "permissions",
        title: "需要允许模型分析课题材料",
        reason: "由课题所有者确认是否将研究问题与论文片段发送给已配置的模型。",
      };
    return { ok: true, title: mode === "collect" ? "可以开始收集文献" : "可以开始候选发现" };
  },
  shortlist(job, documents, limit = 3) {
    const papers = this.summarize(job, documents).papers;
    const scopeRecords = Object.values(job.result?.scope_screening || {}).flatMap((s) => s.records || []);
    // Earlier prior art may be held aside for discovery but included for countersearch.
    const included = new Set(scopeRecords.filter((r) => r.decision === "included").map((r) => r.document_id));
    const seen = new Set();
    return papers
      .filter((d) => !scopeRecords.length || included.has(d.id))
      .map((d) => ({
        doc: d,
        hits: new Set(
          (job.attempts || []).filter((a) => (a.document_ids || []).includes(d.id)).map((a) => a.query),
        ).size,
      }))
      .sort(
        (a, b) =>
          b.hits - a.hits ||
          (b.doc.content.published_on || "").localeCompare(a.doc.content.published_on || ""),
      )
      .filter(({ doc }) => {
        const title = doc.content.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
        const key = title || doc.id;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, limit);
  },
  advice(novelty) {
    if (novelty === "contradicted")
      return {
        title: "先核对是否重复了已有工作",
        body: "比较记录提示，已有论文可能覆盖这项主张。先读对应原文，明确差异后再投入实验。",
        action: "看看哪篇工作已经做过",
        tone: "danger",
      };
    if (novelty === "partial_overlap")
      return {
        title: "把注意力放在尚未确认的条件上",
        body: "部分方法或任务已有工作覆盖。尚未报告的条件只能记为未知；它们需要进一步检索和实验。",
        action: "查看覆盖与未知条件",
        tone: "warning",
      };
    return {
      title: "先补证据，再决定是否投入",
      body: "现有记录还不足以判断重复风险。先寻找最接近的已有工作，并核对研究条件。",
      action: "查看现有证据",
      tone: "neutral",
    };
  },
};
if (typeof module !== "undefined") module.exports = ResearchUX;
