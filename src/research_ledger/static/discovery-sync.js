"use strict";
// Cache only within the current member/project epoch. No browser persistence.
const LedgerDiscoverySync = {
  create() {
    let scope = null,
      sequence = 0,
      cache = new Map();
    return {
      clear() {
        scope = null;
        sequence++;
        cache.clear();
      },
      async load(api, base, requestedScope, isCurrent, { compact = false, selectedId = null } = {}) {
        if (scope !== requestedScope) {
          scope = requestedScope;
          cache = new Map();
        }
        const request = ++sequence;
        const current = () => request === sequence && scope === requestedScope && isCurrent();
        const check = () => {
          if (!current()) throw new Error("调研上下文已切换，忽略旧的同步结果。");
        };
        check();
        const index = await api(base + "/discovery-index");
        check();
        const next = new Map();
        const missing = [];
        for (const item of index) {
          const saved = cache.get(item.id);
          if (saved?.sync_revision === item.sync_revision && (compact || Array.isArray(saved.events)))
            next.set(item.id, saved);
          else missing.push(item.id);
        }
        // At most three concurrent bounded batches, including initial population.
        for (let start = 0; start < missing.length; start += 60) {
          check();
          const requests = [];
          for (let offset = start; offset < Math.min(start + 60, missing.length); offset += 20) {
            const ids = missing.slice(offset, offset + 20);
            requests.push(
              api(
                base +
                  "/discovery-records?" +
                  ids.map((id) => "ids=" + encodeURIComponent(id)).join("&") +
                  (compact ? "&view=workspace" : ""),
              ),
            );
          }
          const groups = await Promise.all(requests);
          check();
          for (const row of groups.flat()) next.set(row.id, row);
        }
        check();
        if (index.some((item) => !next.has(item.id))) throw new Error("调研同步不完整，请更新状态后重试。");
        if (compact && index.length) {
          const id = next.has(selectedId) ? selectedId : index[0].id;
          const selected = next.get(id);
          if (!Array.isArray(selected.events) || !Array.isArray(selected.calls)) {
            const rows = await api(base + "/discovery-records?ids=" + encodeURIComponent(id));
            check();
            if (
              rows.length !== 1 ||
              rows[0].id !== id ||
              !Array.isArray(rows[0].events) ||
              !Array.isArray(rows[0].calls)
            )
              throw new Error("调研详情未完整载入，已保留上次数据，请重试。");
            next.set(id, rows[0]);
          }
        }
        check();
        // Use the revision returned with the body, never the earlier index revision.
        cache = next;
        return index.map((item) => next.get(item.id));
      },
    };
  },
};
if (typeof module !== "undefined") module.exports = LedgerDiscoverySync;
