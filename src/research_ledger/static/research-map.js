"use strict";
const researchLinkNames = {
  extends: "方法扩展",
  improves: "条件内改进",
  challenges: "结论分歧",
  implements: "实现声明",
};
let researchMapView = { scope: null, kind: "all", relation: null };
function researchMapReadingScope(job) {
  return catalogScope() + ":" + state.actorId + ":" + job.id;
}
function researchMapSelection(map, docs, kind, relation) {
  const rows = LedgerVisualData.researchLinks(map, docs, kind);
  return {
    rows,
    selected: rows.find((r) => r.id === relation) || rows[0] || null,
    total: LedgerVisualData.researchLinks(map, docs, "all").length,
  };
}
function exportResearchMap(payload, name) {
  modal("导出关系与证据", (body) => {
    body.append(
      el(
        "p",
        "包含本轮检索边界、关系声明、原文位置及校验状态。未通过校验的历史记录也会保留。下载不可用时可复制下方 JSON。",
      ),
    );
    const text = el("textarea");
    text.readOnly = true;
    text.rows = 16;
    text.value = JSON.stringify(payload, null, 2);
    text.setAttribute("aria-label", "关系证据 JSON");
    const status = el("p");
    status.setAttribute("role", "status");
    body.append(
      action("下载 JSON 文件", () => downloadObject(payload, name)),
      action("复制 JSON", async () => {
        try {
          await navigator.clipboard.writeText(text.value);
          status.textContent = "已复制，可粘贴到本机文件保存。";
        } catch {
          text.focus();
          text.select();
          status.textContent = "浏览器未允许自动复制，已选中文本，请手动复制保存。";
        }
      }),
      status,
      text,
    );
  });
}
function showResearchLink(inspector, row, job, reveal = true, options = {}) {
  inspector.replaceChildren(
    el("h3", row.theme ? "代表工作 · " + row.theme : researchLinkNames[row.kind]),
    tag("自动关联 · 待复核", "warning"),
    readingNote("关系主张", row.claim || row.reason, 120),
  );
  if (options.onReturn)
    inspector.append(
      action("返回演进关系", () => {
        if (!options.isCurrent || options.isCurrent()) options.onReturn();
      }),
    );
  if (row.qualification) inspector.append(readingNote("适用条件与限制", row.qualification, 120));
  inspector.append(
    el("p", "以下片段已通过位置与版本校验；片段是否足以支持关系，仍需成员阅读判断。", "muted"),
  );
  row.quotes.forEach((q) => {
    const doc = row.sources.find((d) => d.document_id === q.document_id),
      section = el("section", undefined, "map-proof");
    section.append(
      el("h4", doc.title),
      tag(kindNames[doc.kind] || doc.kind),
      readingNote("关系引文", q.quote, 150, "blockquote"),
      el("p", "版本 " + doc.version + " · 原文字符 " + q.start + "–" + q.end, "muted"),
      action("阅读这份原文", () => {
        if (!options.isCurrent || options.isCurrent()) return openDocument(q.document_id);
      }),
    );
    const technical = el("details");
    technical.append(
      el("summary", "追溯记录"),
      el("p", "调研轮次：" + job.id),
      el("p", "原文指纹：" + q.text_hash),
      el("p", "解析指纹：" + q.parse_hash),
    );
    section.append(technical);
    inspector.append(section);
  });
  if (row.kind === "implements")
    inspector.append(
      el(
        "p",
        "实现声明只表示文档这样描述。尚未执行代码，也未验证作者身份、功能或复现效果。",
        "banner neutral",
      ),
    );
  if (reveal) revealInspector(inspector);
}
async function renderResearchMap(main, inspector, job, docs, choose) {
  main.append(
    el("h3", "代表工作与演进关系"),
    el(
      "p",
      "关系来自所选调研轮次的模型阅读。时间先后、引用次数和检索命中不会自动生成演进关系。",
      "visual-scope",
    ),
  );
  if (!job?.result?.research_map) {
    main.append(
      emptyState(
        "这一轮尚无可追溯的演进记录",
        "旧调研、仅收集文献和候选重评不会补写演进关系。新建“发现候选”调研后，系统会在已有材料中寻找有明确出处的关系；证据不足时允许零条。",
      ),
    );
    return;
  }
  const project = state.project,
    scope = researchMapReadingScope(job),
    token = state.token;
  if (researchMapView.scope !== scope) researchMapView = { scope, kind: "all", relation: null };
  const loading = el("p", "正在核对关系原文与版本…", "muted");
  loading.setAttribute("role", "status");
  main.append(loading);
  const current = () =>
    main.isConnected &&
    project === state.project &&
    scope === researchMapReadingScope(job) &&
    token === state.token &&
    job.id === state.job?.id &&
    state.view === "atlas";
  let detail;
  try {
    detail = await api(root() + "/discoveries/" + job.id);
    if (detail.id !== job.id || detail.project_id !== project)
      throw new Error("关系记录不属于当前课题与调研，已停止显示。请重新核对。");
  } catch (error) {
    if (!current()) return;
    loading.replaceWith(
      el("p", "无法核对关系记录：" + error.message, "banner"),
      action("重新核对", renderAtlas),
    );
    return;
  }
  if (!current()) return;
  loading.remove();
  const map = detail.research_map;
  if (map?.status !== "available") {
    main.append(emptyState("关系协议暂不可用", "请保留原始导出记录，检查服务版本。"));
    return;
  }
  const available = new Set(docs.map((d) => d.id));
  const representatives = map.representatives.filter(
    (r) => r.integrity === "verified" && available.has(r.document_id),
  );
  const invalid = [...map.relations, ...map.representatives].filter((r) => r.integrity !== "verified").length;
  const context = detail.result.map_context;
  inspector.id = "research-map-inspector";
  const onReturn = () => {
    if (!current() || $("#modal").open) return;
    const target =
      [...main.querySelectorAll("[data-research-link]")].find(
        (b) => b.dataset.researchLink === researchMapView.relation,
      ) || filter;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest", behavior: "instant" });
  };
  const readLink = (row, reveal = true) => {
    if (current()) showResearchLink(inspector, row, job, reveal, { isCurrent: current, onReturn });
  };
  const header = el("div", undefined, "section-head");
  header.append(
    el("p", representatives.length + " 项主题代表工作 · " + map.relations.length + " 条关系提议", "muted"),
    action("导出关系与证据", () => {
      if (!current()) return;
      exportResearchMap(
        {
          job_id: job.id,
          project_id: project,
          created_at: detail.created_at,
          request: detail.request,
          map_context: context,
          research_map: map,
        },
        "research-map-" + job.id.slice(0, 8) + ".json",
      );
    }),
  );
  main.append(header);
  if (invalid)
    main.append(
      el(
        "p",
        invalid + " 项记录的原文或指纹未通过校验，已从图与有效列表中隔离；原始记录仍保留在导出中。",
        "banner",
      ),
    );
  if (representatives.length) {
    const section = el("details", undefined, "map-representatives");
    section.append(
      el("summary", "代表工作与阅读起点 · " + representatives.length + " 项"),
      el("p", "代表性仅限本轮材料与主题，属于模型提议。点选查看选取理由和原文。", "muted"),
    );
    representatives.forEach((r) => {
      const item = el("div", undefined, "map-representative");
      item.append(
        tag(r.theme),
        action(r.sources[0].title, () => readLink(r)),
        el("p", r.reason),
      );
      section.append(item);
    });
    main.append(section);
  }
  const rejected = (map.rejected_relations?.length || 0) + (map.rejected_representatives?.length || 0);
  const coverage = el("details", undefined, "atlas-coverage");
  coverage.append(
    el("summary", "阅读与校验边界 · " + rejected + " 项提议未通过入账校验"),
    el("p", "当前图使用本轮分析材料与已记录关系；切换范围可查看其他轮次。"),
  );
  if (context)
    coverage.append(
      el(
        "p",
        "实现线索材料共 " +
          context.available_count +
          " 份，本轮选读 " +
          context.selected_count +
          " 份。" +
          (context.truncated ? "受片段预算限制，仍有材料未进入关系分析。" : "") +
          " 项目文档归入实现线索；论文证据单独记录。",
      ),
    );
  main.append(coverage);
  const filter = el("select");
  filter.setAttribute("aria-label", "关系类型");
  [["all", "全部关系"], ...Object.entries(researchLinkNames)].forEach(([value, label]) => {
    const option = el("option", label);
    option.value = value;
    filter.append(option);
  });
  filter.value = researchMapView.kind;
  main.append(atlasLabeledSelect("关系类型", "research-map-kind", filter));
  const content = el("div");
  main.append(content);
  const draw = () => {
    if (!current()) return;
    researchMapView.kind = filter.value;
    content.replaceChildren();
    const { rows, selected, total } = researchMapSelection(map, docs, filter.value, researchMapView.relation);
    researchMapView.relation = selected?.id || null;
    const count = el(
      "p",
      rows.length + " / " + total + " 条原文校验通过且在当前范围内的关系 · 全部语义待独立复核",
      "research-map-count",
    );
    count.setAttribute("role", "status");
    content.append(count);
    if (!rows.length) {
      inspector.replaceChildren(
        el("h3", "当前筛选没有关系"),
        el("p", "当前类型暂无关系记录，可切换类型或阅读原文。"),
        action("返回演进关系", onReturn),
      );
      content.append(
        emptyState(
          "当前筛选没有可展示的关系",
          "请查看其他关系类型或阅读材料原文。系统不会用年份、引用或相似标题补齐连线。",
        ),
      );
      return;
    }
    const picker = el("select");
    picker.setAttribute("aria-label", "选择关系");
    rows.forEach((row, index) => {
      const option = el(
        "option",
        index +
          1 +
          ". " +
          researchLinkNames[row.kind] +
          " · " +
          row.sources[0].title +
          " → " +
          row.sources[1].title,
      );
      option.value = row.id;
      picker.append(option);
    });
    picker.value = researchMapView.relation;
    const graph = el("div");
    content.append(atlasLabeledSelect("当前关系", "research-map-relation", picker), graph);
    const drawPair = (reveal = false) => {
      if (!current()) return;
      const row = rows.find((r) => r.id === picker.value);
      if (!row) return;
      researchMapView.relation = row.id;
      content
        .querySelectorAll("[data-research-link]")
        .forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.researchLink === row.id)));
      graph.replaceChildren(
        el("p", row.claim, "map-claim"),
        tag(researchLinkNames[row.kind] + " · 自动关联，待复核", "warning"),
        atlasRelationshipCanvas(
          row.sources.map((source, index) => ({
            id: source.document_id,
            label: source.title,
            atlas: true,
            role: index ? "关系所指工作" : row.kind === "implements" ? "实现声明来源" : "提出结果的工作",
            meta:
              (kindNames[source.kind] || source.kind) +
              " · " +
              (scopeNames[source.text_kind] || source.text_kind),
          })),
          [
            {
              from: row.source_id,
              to: row.target_id,
              description: researchLinkNames[row.kind] + " → 关系所指工作（待复核）",
            },
          ],
          (node) => {
            if (!current()) return;
            choose(docs.find((d) => d.id === node.id));
            inspector.append(action("返回演进关系", onReturn));
          },
        ),
        el("p", "适用条件：" + row.qualification),
        action("核对这条关系的原文", () => readLink(row)),
      );
      readLink(row, reveal);
    };
    picker.addEventListener("change", () => drawPair());
    drawPair();
    const list = el("details", undefined, "graph-list research-relation-list");
    list.open = true;
    list.append(el("summary", "用列表核对全部 " + rows.length + " 条关系"));
    const entries = el("div", undefined, "research-relation-entries");
    list.append(entries);
    rows.forEach((r) => {
      const row = el("div", undefined, "map-relation-row");
      const read = action("查看关系证据", () => {
        if (!current()) return;
        picker.value = r.id;
        drawPair(true);
      });
      read.dataset.researchLink = r.id;
      read.setAttribute(
        "aria-label",
        "查看关系证据：" +
          researchLinkNames[r.kind] +
          " · " +
          r.sources[0].title +
          " → " +
          r.sources[1].title,
      );
      read.setAttribute("aria-pressed", String(r.id === researchMapView.relation));
      read.setAttribute("aria-controls", inspector.id);
      row.append(
        tag(researchLinkNames[r.kind]),
        el("p", r.sources[0].title + " → " + r.sources[1].title),
        el("p", r.claim),
        el("p", "适用条件：" + r.qualification, "muted"),
        read,
      );
      entries.append(row);
    });
    content.append(list);
  };
  filter.addEventListener("change", draw);
  draw();
}
