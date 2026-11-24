"use strict";
const relationLabels = {
  unresolved: "待核对 / 撤回关联",
  same_work: "同一工作的相关版本",
  distinct_work: "不同工作",
};
Object.assign(errors, {
  relation_requires_distinct_versions: "请选择两个不同的材料版本。",
  relation_requires_scientific_materials: "版本核对仅适用于论文与技术报告。",
  relation_conflicts_with_shared_identifier:
    "两份材料存在共同标识，请先核对来源元数据，不能直接标为不同工作。",
  relation_revision_conflict:
    "这对材料已被其他成员更新。请重新读取当前关系、核对差异后再保存；你的提交未覆盖他人记录，草稿仍保留。",
  relation_source_integrity_failed: "原文校验未通过，请先检查材料快照。",
  relation_history_integrity_failed: "关系历史校验未通过，请先检查保存的记录。",
  relation_page_changed: "关系记录已更新。请刷新列表，从第一页重新读取；已填写的核对草稿保留。",
  relation_record_not_found: "该关系记录不存在或不属于当前课题。",
});

function relationSummary(record, members = [], titles = new Map()) {
  const node = el("div", undefined, "entry");
  const title = (id) => record.snapshot?.[id]?.content?.title || titles.get(id) || id;
  node.append(
    el("h3", title(record.left_id) + " ↔ " + title(record.right_id)),
    tag(relationLabels[record.decision]),
    el(
      "p",
      `修订 ${record.revision} · ${members.find((m) => m.actor_id === record.actor_id)?.name || record.actor_id} · ${record.created_at}`,
    ),
    el("p", "核对理由：" + record.reason),
    el("p", "版本差异：" + record.differences),
  );
  if (record.integrity === "not_checked")
    node.append(el("p", "列表摘要 · 尚未校验原文与记录指纹。查看完整记录后再判断来源是否有效。", "muted"));
  else if (!record.sources_unchanged) node.append(el("p", "校验未通过：此记录不能用于比较排序。", "banner"));
  return node;
}

function relationPageValid(value, project, mode, offset, limit, revision) {
  const count = (n) => Number.isInteger(n) && n >= 0;
  return (
    value?.schema_version === "work-relation-page-1" &&
    value.project_id === project &&
    value.mode === mode &&
    value.offset === offset &&
    value.limit === limit &&
    /^[a-f0-9]{64}$/.test(value.revision) &&
    (!revision || revision === value.revision) &&
    count(value.total) &&
    count(value.current_total) &&
    count(value.history_total) &&
    value.current_total <= value.history_total &&
    value.total === (mode === "current" ? value.current_total : value.history_total) &&
    Array.isArray(value.items) &&
    value.items.length === Math.min(limit, Math.max(0, value.total - offset)) &&
    new Set(value.items.map((item) => item.id)).size === value.items.length &&
    value.items.every(
      (item) =>
        item.project_id === project &&
        typeof item.id === "string" &&
        item.id.length > 0 &&
        typeof item.left_id === "string" &&
        typeof item.right_id === "string" &&
        item.left_id < item.right_id &&
        Number.isInteger(item.revision) &&
        item.revision > 0 &&
        Object.hasOwn(relationLabels, item.decision) &&
        typeof item.reason === "string" &&
        typeof item.differences === "string" &&
        typeof item.actor_id === "string" &&
        typeof item.created_at === "string" &&
        typeof item.fingerprint === "string" &&
        item.integrity === "not_checked" &&
        item.scientific_equivalence_certified === false &&
        !Object.hasOwn(item, "snapshot") &&
        !Object.hasOwn(item, "sources_unchanged"),
    )
  );
}

function mountRelationHistory(body, base, project, members, directory, initial, contextCurrent) {
  const panel = el("section"),
    controls = el("div", undefined, "resource-input-row"),
    list = el("div"),
    status = el("p", "", "muted");
  panel.id = "relation-history-panel";
  status.setAttribute("role", "status");
  status.tabIndex = -1;
  const mode = selectField(
    controls,
    "查看关系记录",
    "relation_history_mode",
    { current: "当前关系", history: "全部修订历史" },
    "current",
  );
  const titles = new Map(directory.items.map((doc) => [doc.id, doc.content.title]));
  let sequence = 0,
    page = initial,
    busy = false;
  const current = () =>
    contextCurrent() && panel.isConnected && $("#modal").open && $("#modal-body").contains(panel);
  const historyAction = (text, callback) => {
    const button = el("button", text, "secondary");
    button.type = "button";
    button.addEventListener("click", async () => {
      if (!current() || button.disabled) return;
      lastActionTrigger = button;
      try {
        await callback();
      } catch (error) {
        if (current()) showNotice(error.message, true);
      }
    });
    return button;
  };
  const previous = historyAction("上一页", () => load(Math.max(0, page.offset - page.limit))),
    next = historyAction("下一页", () => load(page.offset + page.limit)),
    refresh = historyAction("刷新关系列表", () => load(0, true));
  const lock = () => {
    previous.disabled = busy || page.offset === 0;
    next.disabled = busy || page.offset + page.items.length >= page.total;
    refresh.disabled = busy;
    mode.disabled = busy;
  };
  const render = () => {
    list.replaceChildren();
    if (!page.items.length) list.append(el("p", "此列表暂无核对记录。未记录不能解释为不同工作。", "muted"));
    page.items.forEach((record) => {
      const card = relationSummary(record, members, titles),
        content = el("div");
      let reading = false,
        loaded = false;
      const read = historyAction("校验并查看完整记录", async () => {
        if (reading || !current()) return;
        if (loaded) {
          content.hidden = !content.hidden;
          read.textContent = content.hidden ? "展开完整记录" : "收起完整记录";
          return;
        }
        reading = true;
        read.disabled = true;
        const request = sequence;
        content.replaceChildren(el("p", "正在读取并校验此修订的来源快照…", "muted"));
        content.setAttribute("aria-busy", "true");
        try {
          const detail = await api(base + "/work-relations/records/" + encodeURIComponent(record.id));
          if (!current() || request !== sequence || !list.contains(card)) return;
          const value = detail?.record;
          if (
            detail.schema_version !== "work-relation-detail-1" ||
            !value ||
            [
              "id",
              "project_id",
              "left_id",
              "right_id",
              "revision",
              "fingerprint",
              "decision",
              "reason",
              "differences",
              "actor_id",
              "created_at",
            ].some((key) => value[key] !== record[key]) ||
            typeof value.sources_unchanged !== "boolean" ||
            value.scientific_equivalence_certified !== false ||
            !value.snapshot ||
            !value.snapshot[record.left_id] ||
            !value.snapshot[record.right_id]
          )
            throw new Error("完整记录与列表摘要不一致。请刷新关系列表；此记录暂不能确认有效。");
          content.replaceChildren(
            el(
              "p",
              value.sources_unchanged
                ? "记录指纹与来源校验通过，可打开两份记录对照内容。"
                : "记录或来源校验未通过，请联系管理员核查。",
              value.sources_unchanged ? "muted" : "banner",
            ),
          );
          content.append(el("p", "校验的是此条历史修订，不将它替换为该材料对的最新结论。", "muted"));
          const raw = el("details");
          raw.append(
            el("summary", "查看此修订保存的完整来源快照"),
            el("pre", JSON.stringify(value.snapshot, null, 2), "source-text"),
          );
          content.append(raw);
          loaded = true;
          read.textContent = "收起完整记录";
        } catch (error) {
          if (current() && request === sequence && list.contains(card)) {
            content.replaceChildren(el("p", error.message, "banner"));
            read.textContent = "重试读取完整记录";
          }
        } finally {
          reading = false;
          if (current() && list.contains(card)) {
            read.disabled = false;
            content.removeAttribute("aria-busy");
            if (request !== sequence && !loaded) {
              content.replaceChildren(el("p", "列表读取已切换，请重新校验此记录。", "muted"));
              read.textContent = "重试读取完整记录";
            }
          }
        }
      });
      card.append(read, content);
      list.append(card);
    });
    status.textContent =
      `${page.mode === "current" ? "当前关系" : "修订历史"} · 共 ${page.total} 条 · ` +
      (page.total ? `显示 ${page.offset + 1}–${page.offset + page.items.length}` : "暂无记录") +
      `。共 ${page.current_total} 对材料、${page.history_total} 条历史。摘要尚未校验来源。`;
    lock();
  };
  const load = async (offset, reset = false) => {
    if (busy || !current()) return;
    const request = ++sequence,
      requestedMode = mode.value,
      revision = reset || requestedMode !== page.mode ? null : page.revision;
    busy = true;
    lock();
    panel.setAttribute("aria-busy", "true");
    status.textContent = "正在读取关系摘要…下方保留的是上次读取结果。";
    try {
      const query = new URLSearchParams({ mode: requestedMode, offset, limit: page.limit });
      if (revision) query.set("revision", revision);
      const value = await api(base + "/work-relations/page?" + query);
      if (!current() || request !== sequence) return;
      if (!relationPageValid(value, project, requestedMode, offset, page.limit, revision))
        throw new Error("关系分页响应范围不一致，请刷新列表。");
      page = value;
      busy = false;
      render();
      status.focus();
    } catch (error) {
      if (current() && request === sequence) {
        status.textContent = error.message + " 下方为上次读取结果，可点击刷新关系列表重试；核对草稿保留。";
        mode.value = page.mode;
      }
    } finally {
      if (current() && request === sequence) {
        busy = false;
        lock();
        panel.removeAttribute("aria-busy");
      }
    }
  };
  mode.addEventListener("change", () => load(0, true));
  controls.append(previous, next, refresh);
  panel.append(el("h3", "关系记录"), controls, status, list);
  body.append(panel);
  render();
}

let workRelationsOpening = 0;
async function openWorkRelations() {
  const project = state.project,
    base = root(),
    token = state.token,
    session = sessionRevision,
    epoch = workspaceEpoch,
    request = ++workRelationsOpening;
  const contextCurrent = () =>
    project === state.project &&
    token === state.token &&
    session === sessionRevision &&
    epoch === workspaceEpoch &&
    request === workRelationsOpening;
  const navigation = LedgerCatalogSync.create();
  const [data, members, directory] = await Promise.all([
    api(base + "/work-relations/page?mode=current&offset=0&limit=20"),
    api(base + "/members"),
    navigation.loadDirectory(api, base, `${session}:${epoch}:${project}`, contextCurrent),
  ]);
  if (!contextCurrent()) return;
  if (!relationPageValid(data, project, "current", 0, 20, null))
    throw new Error("关系分页响应范围不一致，请重试打开。");
  const docs = directory.items.filter((d) => ["paper", "technical_report"].includes(d.content.kind));
  modal("核对论文版本关系", (body) => {
    body.append(
      el(
        "p",
        "同一论文的预印本和发表版可能占用多次比较。请核对这两个具体版本的来源、作者和正文，再留下理由。关联只调整下一轮比较顺序，两个版本的原文与证据均保留。",
        "banner",
      ),
    );
    body.append(el("p", "书目关系与版本内容分别核对。已开始的调研保留当时的关系快照。", "muted"));
    if (state.projects.find((p) => p.id === project)?.member_role !== "viewer" && docs.length >= 2) {
      const form = el("form"),
        selectors = el("div", undefined, "resource-input-row");
      const choices = { "": "请选择材料版本" };
      docs.forEach((d) => {
        choices[d.id] = `${d.content.title} · ${d.content.published_on || "日期未知"} · #${d.id.slice(0, 8)}`;
      });
      const leftBox = el("div"),
        rightBox = el("div");
      selectors.append(leftBox, rightBox);
      const leftFilter = field(leftBox, "筛选材料 A（标题、年份或来源）", "left_filter", "", "search", false);
      const rightFilter = field(
        rightBox,
        "筛选材料 B（标题、年份或来源）",
        "right_filter",
        "",
        "search",
        false,
      );
      leftFilter.maxLength = rightFilter.maxLength = 200;
      const left = selectField(leftBox, "材料 A", "left_id", choices, "");
      const right = selectField(rightBox, "材料 B", "right_id", choices, "");
      const filterChoices = (input, select) => {
        const selected = select.value,
          query = input.value.trim().toLowerCase();
        select.replaceChildren();
        const placeholder = el("option", "请选择材料版本");
        placeholder.value = "";
        select.append(placeholder);
        docs.forEach((d) => {
          const matches = [d.content.title, d.content.published_on, d.content.url, d.id]
            .join(" ")
            .toLowerCase()
            .includes(query);
          if (matches || d.id === selected) {
            const option = el("option", choices[d.id] + (!matches ? " · 已选材料" : ""));
            option.value = d.id;
            select.append(option);
          }
        });
        select.value = selected;
      };
      leftFilter.addEventListener("input", () => filterChoices(leftFilter, left));
      rightFilter.addEventListener("input", () => filterChoices(rightFilter, right));
      const comparison = el("div", undefined, "relation-columns"),
        status = el("p", "先选择两份材料，再阅读下方的原文。", "muted");
      status.setAttribute("role", "status");
      status.id = "relation-reading-status";
      form.append(selectors, status, comparison);
      const decision = selectField(form, "本次核对结论", "decision", relationLabels, "unresolved");
      const reason = field(form, "核对理由（至少 10 字）", "reason", "", "textarea");
      reason.minLength = 10;
      reason.maxLength = 3000;
      const differences = field(form, "版本差异或尚不确定的内容（至少 5 字）", "differences", "", "textarea");
      differences.minLength = 5;
      differences.maxLength = 3000;
      let selection = 0,
        ready = null,
        revision = 0,
        pairDocuments = null,
        pendingConfirmation = null,
        saveButton;
      const formCurrent = () =>
        contextCurrent() && form.isConnected && $("#modal").open && $("#modal-body").contains(form);
      const assertCurrent = () => {
        if (!formCurrent()) throw new Error("课题、成员或核对页面已切换，请重新打开版本核对。");
      };
      const pairPath = (ids) =>
        base + "/work-relations/pair?" + new URLSearchParams({ left_id: ids[0], right_id: ids[1] });
      const checkPair = (value, ids) => {
        const ordered = [...ids].sort();
        if (
          value?.schema_version !== "work-relation-pair-1" ||
          value.left_id !== ordered[0] ||
          value.right_id !== ordered[1] ||
          (value.current !== null &&
            (!value.current ||
              value.current.project_id !== project ||
              value.current.left_id !== ordered[0] ||
              value.current.right_id !== ordered[1] ||
              !Number.isInteger(value.current.revision) ||
              value.current.revision < 1))
        )
          throw new Error("版本关系响应范围不一致，请重新读取。");
        return value.current;
      };
      const lockInputs = (locked) =>
        [left, right, leftFilter, rightFilter, decision, reason, differences].forEach((input) => {
          input.disabled = locked;
        });
      const loadPair = async (preserveDraft = false) => {
        if (pendingConfirmation) throw new Error("上次保存结果尚未确认，请先核查上次保存；不会重复提交。");
        const request = ++selection,
          ids = [left.value, right.value];
        ready = null;
        pairDocuments = null;
        saveButton.disabled = true;
        comparison.replaceChildren();
        if (!preserveDraft) {
          reason.value = "";
          differences.value = "";
          decision.value = "unresolved";
        }
        if (!ids[0] || !ids[1] || ids[0] === ids[1]) {
          status.textContent = "请选择两个不同的材料版本。";
          return;
        }
        status.textContent = "正在读取两份保存的原文…";
        comparison.setAttribute("aria-busy", "true");
        try {
          const [a, b, record] = await Promise.all([
            ...ids.map((id) => api(base + "/documents/" + id)),
            api(pairPath(ids)),
          ]);
          if (request !== selection || !formCurrent() || left.value !== ids[0] || right.value !== ids[1])
            return;
          const pair = [a, b];
          if (
            pair.some(
              (doc, i) =>
                doc.id !== ids[i] ||
                doc.project_id !== project ||
                typeof doc.text !== "string" ||
                !["paper", "technical_report"].includes(doc.content?.kind),
            )
          )
            throw new Error("原文读取范围不一致，请重新读取。");
          const current = checkPair(record, ids);
          revision = current?.revision || 0;
          status.textContent = current
            ? `当前：${relationLabels[current.decision]} · 修订 ${revision}。提交将追加新记录。`
            : "这对材料尚无成员核对记录。";
          if (preserveDraft) status.textContent += " 草稿仍保留，请对照最新关系核对后再保存。";
          pair.forEach((doc, index) => {
            const column = el("section", undefined, "relation-source"),
              c = doc.content;
            column.append(el("h3", `材料 ${index ? "B" : "A"} · ${c.title}`));
            column.append(
              makeTable(
                ["项目", "来源记录"],
                [
                  ["作者", (c.authors || []).join("、") || "未提供"],
                  ["日期 / 版本", `${c.published_on || "未提供"} / ${doc.version}`],
                  ["DOI / arXiv", [c.doi, c.arxiv_id].filter(Boolean).join(" / ") || "未提供"],
                  ["材料范围", scopeNames[c.text_kind] || c.text_kind],
                ],
              ),
            );
            const link = el("a", `打开材料 ${index ? "B" : "A"} 原始来源 ↗`);
            link.href = c.url;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            const reading = el("details");
            reading.append(
              el("summary", `阅读材料 ${index ? "B" : "A"} 保存的原文`),
              el("pre", doc.text, "source-text"),
            );
            column.append(link, documentCoverageNotice(doc), reading);
            comparison.append(column);
          });
          if (current && !current.sources_unchanged) {
            status.textContent += " 当前关系或原文校验未通过，暂不能保存，请联系管理员核查。";
          } else {
            ready = ids;
            pairDocuments = pair;
            form.querySelector(".form-error")?.remove();
          }
        } catch (error) {
          if (request === selection && formCurrent())
            status.textContent = error.message + " 可重新读取，填写内容仍保留。";
        } finally {
          if (request === selection && formCurrent()) {
            comparison.removeAttribute("aria-busy");
            saveButton.disabled = !ready;
          }
        }
      };
      left.addEventListener("change", () => loadPair());
      right.addEventListener("change", () => loadPair());
      form.append(action("重新读取材料与当前关系", () => loadPair(true)));
      const confirmSave = async () => {
        assertCurrent();
        const intent = pendingConfirmation;
        const record = checkPair(await api(pairPath([intent.left_id, intent.right_id])), [
          intent.left_id,
          intent.right_id,
        ]);
        assertCurrent();
        const matches =
          record &&
          record.revision === intent.expected_revision + 1 &&
          record.actor_id === state.actorId &&
          record.sources_unchanged &&
          ["decision", "reason", "differences"].every((key) => record[key] === intent[key]) &&
          pairDocuments.every(
            (doc) =>
              record.snapshot?.[doc.id]?.text_hash === doc.text_hash &&
              record.snapshot?.[doc.id]?.parse_hash === doc.parse_hash,
          );
        if (!matches) {
          const error = new Error(
            "上次保存结果仍未确认。请核查当前关系或联系管理员；不会重复提交，也不会假定保存失败。",
          );
          error.code = "relation_confirmation_mismatch";
          throw error;
        }
        pendingConfirmation = null;
        showNotice("已读取当前记录，确认核对内容已保存。");
      };
      submit(
        form,
        "保存本次核对",
        async (values) => {
          assertCurrent();
          if (pendingConfirmation) return confirmSave();
          if (!ready || ready[0] !== values.get("left_id") || ready[1] !== values.get("right_id"))
            throw new Error("请先完成两份材料的读取。");
          const intent = {
            left_id: ready[0],
            right_id: ready[1],
            expected_revision: revision,
            decision: values.get("decision"),
            reason: values.get("reason").trim(),
            differences: values.get("differences").trim(),
          };
          lockInputs(true);
          try {
            await api(base + "/work-relations", { method: "POST", body: JSON.stringify(intent) });
            assertCurrent();
            showNotice("版本核对已保存。下一轮调研会冻结最新关系；历史运行保持原记录。");
          } catch (error) {
            assertCurrent();
            const conflict = error.status === 409 && error.code === "relation_revision_conflict";
            if (error.status === undefined || error.status >= 500 || error.status === 408 || conflict) {
              pendingConfirmation = intent;
              saveButton.textContent = "核查上次保存";
              status.textContent = "保存响应未确认，正在读取当前记录核查；不会重复提交。";
              try {
                await confirmSave();
              } catch (confirmationError) {
                if (conflict && confirmationError.code === "relation_confirmation_mismatch") {
                  pendingConfirmation = null;
                  ready = null;
                  saveButton.textContent = "保存本次核对";
                  status.textContent =
                    "当前关系与本次草稿不同。请重新读取材料与当前关系、核对差异后再保存；草稿保留。";
                  throw error;
                }
                status.textContent = "保存结果尚未确认。选择与草稿已保留，可只读核查上次保存。";
                throw new Error(
                  "保存结果尚未确认，草稿和选择已保留。请点击“核查上次保存”；该操作只读取记录，不会再次保存。",
                );
              }
            } else throw error;
          } finally {
            if (!pendingConfirmation && formCurrent()) lockInputs(false);
          }
        },
        { isCurrent: formCurrent, isReady: () => !!ready || !!pendingConfirmation },
      );
      saveButton = form.querySelector(".submit");
      saveButton.disabled = true;
      body.append(form);
    } else if (docs.length < 2)
      body.append(el("p", "课题文献库至少需要两份论文或报告，才可核对版本关系。", "muted"));
    body.append(
      el(
        "p",
        "下方列表按页读取摘要；点击具体记录校验来源。翻页期间若有人追加修订，请刷新列表。所选两篇保存前仍会读取当前修订。导出会读取全部最新记录，数据较多时需要等待。",
        "muted",
      ),
    );
    mountRelationHistory(body, base, project, members, directory, data, contextCurrent);
    body.append(
      action("导出版本核对记录", async () => {
        const latest = await api(base + "/work-relations");
        if (contextCurrent()) downloadObject(latest, "work-relations-" + project + ".json");
      }),
    );
  });
}
$("#work-relations").addEventListener("click", () =>
  openWorkRelations().catch((e) => showNotice(e.message, true)),
);
