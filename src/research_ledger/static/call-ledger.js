"use strict";
const LedgerCallHistory = {
  taskStatus(kind, status, labels) {
    const assistant = { answered: "已回答", unknown: "结果不确定", running: "执行中", failed: "回答失败" };
    return (kind === "assistant" ? assistant[status] : labels[status]) || "未识别的原记录状态";
  },
  sourceSummary(call) {
    const name = (value, fallback) => (typeof value === "string" && value.trim() ? value : fallback);
    const amount = (value, fallback) =>
      (typeof value === "number" || typeof value === "string") &&
      String(value).trim() &&
      Number.isFinite(Number(value)) &&
      Number(value) >= 0
        ? "$" + String(value).trim()
        : fallback;
    return {
      heading: name(call.stage, "阶段未记录") + " · " + name(call.model, "模型未记录"),
      status: call.status === "succeeded" ? "服务已返回" : "结果未确认",
      reserved: amount(call.reserved_usd, "未记录或无效"),
      actual: amount(call.actual_usd, "未报告"),
    };
  },
  create({ api, base, isCurrent, onChange }) {
    let sequence = 0,
      disposed = false,
      value = { page: null, detail: null, loading: false, error: null };
    const publish = () => {
      if (!disposed && isCurrent()) onChange(value);
    };
    const run = async (request, apply) => {
      const stamp = ++sequence;
      const current = () => !disposed && stamp === sequence && isCurrent();
      if (!current()) return;
      value = { ...value, loading: true, error: null };
      publish();
      try {
        const result = await request();
        if (!current()) return;
        value = { ...value, ...apply(result), loading: false };
      } catch (error) {
        if (!current()) return;
        const denied = [401, 403, 404].includes(error.status);
        value = {
          ...(denied ? { page: null, detail: null } : value),
          loading: false,
          error: { message: error.message, code: error.code, status: error.status },
        };
      }
      publish();
    };
    const money = (v) => typeof v === "string" && /^\d+\.\d{10}$/.test(v);
    const validMoney = (v) =>
      v &&
      typeof v.actual_known === "boolean" &&
      typeof v.active === "boolean" &&
      typeof v.state === "string" &&
      money(v.reserved_usd) &&
      money(v.accounted_usd) &&
      (v.actual_usd === null || money(v.actual_usd)) &&
      (!v.actual_known || v.actual_usd !== null);
    const validAccount = (v) =>
      v &&
      typeof v.id === "string" &&
      ["discovery", "assistant", "legacy"].includes(v.task_kind) &&
      typeof v.task_id === "string" &&
      Number.isInteger(v.revision) &&
      v.revision > 0 &&
      ["attempt", "residual"].includes(v.entry_kind) &&
      typeof v.actual_known === "boolean" &&
      typeof v.active === "boolean" &&
      money(v.reserved_usd) &&
      money(v.accounted_usd) &&
      (v.actual_usd === null || money(v.actual_usd)) &&
      (!v.actual_known || v.actual_usd !== null);
    return {
      read() {
        return value;
      },
      dispose() {
        disposed = true;
        sequence++;
        value = { page: null, detail: null };
      },
      back() {
        sequence++;
        value = { ...value, detail: null, loading: false, error: null };
        publish();
      },
      load({ page = 1, status = "all", month = "", fresh = false } = {}) {
        const query = new URLSearchParams({ page, page_size: 10, status });
        if (month) query.set("month", month);
        if (!fresh && value.page && status === value.page.status && month === (value.page.month || ""))
          query.set("known_revision", value.page.revision);
        return run(
          () => api(base + "/calls?" + query),
          (result) => {
            if (
              result?.schema_version !== "call-history-1" ||
              !Array.isArray(result.items) ||
              !Number.isInteger(result.total) ||
              result.total < 0 ||
              result.page_size !== 10 ||
              !Number.isInteger(result.page) ||
              result.page < 1 ||
              result.pages !== Math.max(1, Math.ceil(result.total / 10)) ||
              result.page !== Math.min(page, result.pages) ||
              result.items.length !== Math.min(10, Math.max(0, result.total - (result.page - 1) * 10)) ||
              result.status !== status ||
              (result.month || "") !== month ||
              typeof result.revision !== "string" ||
              result.items.some((v) => !validAccount(v)) ||
              new Set(result.items.map((v) => v.id)).size !== result.items.length
            )
              throw new Error("调用账本响应不完整，上次记录已保留。");
            return { page: result, detail: null };
          },
        );
      },
      detail(id, more = false) {
        const previous = value.detail;
        if (more && (!previous?.next_before_revision || previous.account.id !== id)) return Promise.resolve();
        const query = new URLSearchParams();
        if (more && previous?.next_before_revision) {
          query.set("before_revision", previous.next_before_revision);
          query.set("known_revision", previous.account.revision);
        }
        return run(
          () => api(base + "/calls/" + encodeURIComponent(id) + "?" + query),
          (result) => {
            const changes = result?.changes;
            if (
              result?.schema_version !== "call-detail-1" ||
              !validAccount(result.account) ||
              result.account.id !== id ||
              !Array.isArray(changes) ||
              changes.length > 20 ||
              !result.task ||
              result.task.kind !== result.account.task_kind ||
              typeof result.task.available !== "boolean" ||
              (result.task.available && typeof result.task.reference !== "string") ||
              changes.some(
                (v, i) =>
                  !Number.isInteger(v.revision) ||
                  v.revision < 1 ||
                  !["live", "historical", "repair"].includes(v.origin) ||
                  !validMoney(v.current) ||
                  (v.previous !== null && !validMoney(v.previous)) ||
                  (v.origin === "repair" &&
                    (!v.previous ||
                      ["reserved_usd", "actual_usd", "accounted_usd", "actual_known", "active", "state"].some(
                        (key) => v.previous[key] !== v.current[key],
                      ))) ||
                  (i > 0 && v.revision !== changes[i - 1].revision - 1),
              ) ||
              !changes.length ||
              changes[0].revision !== (more ? previous.next_before_revision - 1 : result.account.revision) ||
              (result.next_before_revision !== null &&
                (changes.length !== 20 || result.next_before_revision !== changes.at(-1).revision)) ||
              (more &&
                (!previous ||
                  result.account.revision !== previous.account.revision ||
                  changes.some((v) => v.revision >= previous.next_before_revision)))
            )
              throw new Error("费用变化响应不完整，上次记录已保留。");
            return { detail: { ...result, changes: more ? [...previous.changes, ...changes] : changes } };
          },
        );
      },
    };
  },
  mount({ panel, api, base, isCurrent, openTask, onDenied, el, action }) {
    const kinds = { discovery: "调研发现", assistant: "鼠鼠助手", legacy: "候选反证" };
    const states = {
      reserved: "已预占 · 等待结果",
      succeeded: "调用成功",
      unknown_outcome: "结果不确定",
      unknown: "尚未确认",
    };
    const money = (v) => (v === null ? "未确认" : "$" + v.replace(/(\.\d{2,}?)0+$/, "$1"));
    const date = (v) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toLocaleString() : "日期未记录");
    let committed = null,
      detailCommitted = null,
      detailHistoryLength = 0;
    const controller = this.create({ api, base, isCurrent, onChange: render });
    const heading = el("h3", "调用与费用变化");
    heading.tabIndex = -1;
    const note = el(
      "p",
      "查询原记录，保留当前预占额度。费用按配置单价估算，实际支出请核对服务商账单。",
      "muted",
    );
    const filter = el("form", undefined, "call-filter");
    const status = el("select");
    status.id = "call-status";
    for (const [key, text] of [
      ["all", "全部记录"],
      ["unknown", "费用未确认且仍占额度"],
    ]) {
      const option = el("option", text);
      option.value = key;
      status.append(option);
    }
    const statusLabel = el("label", "记录范围");
    statusLabel.htmlFor = status.id;
    const month = el("input");
    month.type = "month";
    month.id = "call-month";
    const monthLabel = el("label", "预算月份（可留空）");
    monthLabel.htmlFor = month.id;
    const apply = el("button", "查询");
    apply.type = "submit";
    filter.append(statusLabel, status, monthLabel, month, apply);
    const summary = el("p", "尚未读取", "muted call-summary");
    summary.setAttribute("role", "status");
    const error = el("div", undefined, "call-error");
    error.setAttribute("role", "alert");
    const content = el("div", undefined, "call-content");
    panel.append(heading, note, filter, summary, error, content);
    const query = (fresh = false, page = 1) =>
      controller.load({ status: status.value, month: month.value, fresh, page });
    filter.addEventListener("submit", (event) => {
      event.preventDefault();
      query(true);
    });
    const amounts = (v) => {
      const list = el("dl", undefined, "call-money");
      for (const [title, value] of [
        ["预占", v.reserved_usd],
        [v.actual_known ? "确认费用" : "费用记录（未确认）", v.actual_usd],
        ["计入额度", v.accounted_usd],
      ]) {
        const item = el("div");
        item.append(el("dt", title), el("dd", money(value)));
        list.append(item);
      }
      return list;
    };
    function render(value) {
      if ([401, 403, 404].includes(value.error?.status) && onDenied) {
        onDenied();
        return;
      }
      panel.setAttribute("aria-busy", String(value.loading));
      filter.hidden = !!value.detail;
      apply.disabled = value.loading;
      error.replaceChildren();
      if (value.error) {
        error.append(
          el(
            "p",
            value.error.code === "call_history_changed"
              ? "费用记录已更新。上次读取仅供参考，请重新读取当前记录。"
              : value.error.code === "call_history_incomplete"
                ? "费用变化记录缺失或不一致，请联系管理员核查。费用不会自动清零。"
                : value.error.code
                  ? "调用账本读取失败。上次记录仅供参考，请稍后重新读取。"
                  : value.error.message,
          ),
        );
        error.append(
          action("重新读取", () => (value.detail ? controller.detail(value.detail.account.id) : query(true))),
        );
      }
      content.replaceChildren();
      if (value.detail) {
        const detail = value.detail,
          account = detail.account;
        summary.textContent = value.loading
          ? "正在读取费用变化…"
          : (value.error ? "上次读取 · " : "") + "本条账目 · 版本 " + account.revision;
        content.append(
          action("返回调用列表", () => controller.back()),
          el("h4", kinds[account.task_kind] + " · " + account.task_id.slice(0, 8)),
          amounts(account),
        );
        content.append(
          el(
            "p",
            account.actual_known
              ? "已有确认费用记录；仍需与供应商账单核对。"
              : "费用未确认，保留预占；查到错误也不会自动释放额度。",
            "call-state",
          ),
        );
        if (account.entry_kind === "residual")
          content.append(el("p", "旧任务汇总预占，待核对原调用记录。", "banner"));
        if (detail.task.available) content.append(action("查看原任务", () => openTask(detail.task)));
        else
          content.append(
            el("p", "其他成员的助手会话保持私有。可核对本条费用，请由原成员查看问题与回答。", "muted"),
          );
        const meta = el("dl", undefined, "call-meta");
        for (const [name, text] of [
          ["账目编号", account.id],
          ["来源索引", account.source_key],
          ["原调用标识", account.attempt_id || "旧记录未提供，未补造"],
          ["调用时间", account.month ? date(account.at) : "日期或时区未确认"],
          ["UTC 月份", account.month || "未知，保守计入每月"],
        ]) {
          meta.append(el("dt", name), el("dd", text));
        }
        content.append(meta, el("h4", "费用变化记录（最新在前）"));
        const history = el("ol", undefined, "call-events");
        for (const event of detail.changes) {
          const item = el("li");
          item.append(
            el(
              "p",
              "V" +
                event.revision +
                " · " +
                { historical: "旧记录回填", live: "应用事务更新", repair: "派生账目受控恢复" }[event.origin] +
                " · " +
                date(event.created_at),
            ),
            el(
              "p",
              "计入额度：" +
                (event.previous ? money(event.previous.accounted_usd) : "无前一条记录") +
                " → " +
                money(event.current.accounted_usd),
            ),
            el(
              "p",
              (event.current.actual_known ? "费用已确认" : "费用未确认") +
                " · " +
                (states[event.current.state] || event.current.state),
            ),
            amounts(event.current),
          );
          if (event.origin === "repair")
            item.append(el("p", "此记录恢复派生账目，沿用有效历史金额；没有重发请求或新增结算。", "muted"));
          history.append(item);
        }
        content.append(history);
        if (detail.next_before_revision) {
          const more = action("读取更早变化", () => controller.detail(account.id, true));
          more.disabled = value.loading || !!value.error;
          content.append(more);
        }
        const detailStamp = detail.account.id + ":" + detail.account.revision;
        if (detailCommitted !== detailStamp) {
          detailCommitted = detailStamp;
          const title = content.querySelector("h4");
          title.tabIndex = -1;
          title.focus({ preventScroll: true });
        } else if (detail.changes.length > detailHistoryLength) {
          const earlier = history.children[detailHistoryLength];
          earlier.tabIndex = -1;
          earlier.focus({ preventScroll: true });
        }
        detailHistoryLength = detail.changes.length;
        return;
      }
      const page = value.page;
      summary.textContent = value.loading
        ? "正在读取调用账本…"
        : page
          ? `${value.error ? "上次结果 · " : ""}${page.status === "unknown" ? "未确认记录" : "全部记录"} · ${page.total} 条 · 第 ${page.page} / ${page.pages} 页 · ${page.month || "全部月份"} · ${date(page.observed_at)}`
          : "记录读取失败，请核对原调用与费用账本。";
      if (!page) return;
      if (committed !== page) {
        status.value = page.status;
        month.value = page.month || "";
      }
      if (page.month) content.append(el("p", "按预算口径，日期未记录的占用也计入本月查询。", "muted"));
      if (!page.total) content.append(el("p", "此范围暂无调用记录，可切换到全部记录查看费用。", "empty"));
      const list = el("ol", undefined, "call-list");
      for (const row of page.items) {
        const item = el("li", undefined, "call-row");
        const ordinal = /^call:\d+$/.test(row.source_key)
          ? ` · 第 ${Number(row.source_key.slice(5)) + 1} 次调用`
          : row.entry_kind === "residual"
            ? " · 汇总残差"
            : "";
        const title = action(
          kinds[row.task_kind] + " · " + row.task_id.slice(0, 8) + ordinal + " · 查看费用",
          () => controller.detail(row.id),
        );
        title.disabled = value.loading || !!value.error;
        item.append(
          title,
          el(
            "p",
            (row.entry_kind === "residual" ? "汇总未解释占用" : states[row.state] || row.state) +
              " · " +
              (row.month ? date(row.at) : "日期或时区未确认"),
            "muted",
          ),
          amounts(row),
        );
        if (!row.active) item.append(el("small", "历史残差已为零，当前不占额度", "muted"));
        list.append(item);
      }
      content.append(list);
      const pager = el("nav", undefined, "call-pager");
      pager.setAttribute("aria-label", "调用账本分页");
      for (const [text, number, disabled] of [
        ["上一页", page.page - 1, page.page === 1],
        ["下一页", page.page + 1, page.page === page.pages],
      ]) {
        const button = action(text, () =>
          controller.load({ page: number, status: page.status, month: page.month || "" }),
        );
        button.disabled = disabled || value.loading || !!value.error;
        pager.append(button);
      }
      pager.append(action("刷新当前账本", () => query(true)));
      content.append(pager);
      if (committed !== page) {
        committed = page;
        heading.focus({ preventScroll: true });
      }
      detailCommitted = null;
      detailHistoryLength = 0;
    }
    return {
      loadUnknown() {
        status.value = "unknown";
        return query(true);
      },
      load() {
        return query(true);
      },
      dispose() {
        controller.dispose();
        panel.replaceChildren();
      },
    };
  },
};
if (typeof module !== "undefined") module.exports = LedgerCallHistory;
