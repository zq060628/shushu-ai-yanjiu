"use strict";
// Navigation is complete but deliberately lacks citation/provenance fields.
// Pages and full graph metadata never replace that navigation range with one page.
const LedgerCatalogSync = {
  async idsRevision(ids) {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
      throw new Error("材料范围记录不完整，请重新载入。");
    // Match Python's Unicode code-point ordering, including legacy non-BMP IDs.
    const ordered = [...new Set(ids)].sort((a, b) => {
      const left = Array.from(a, (c) => c.codePointAt(0)),
        right = Array.from(b, (c) => c.codePointAt(0));
      for (let i = 0; i < Math.min(left.length, right.length); i++)
        if (left[i] !== right[i]) return left[i] - right[i];
      return left.length - right.length;
    });
    const bytes = new TextEncoder().encode(JSON.stringify(ordered));
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, "0")).join("");
  },
  create() {
    let scope = null,
      directory = null,
      full = null,
      directorySequence = 0,
      fullSequence = 0,
      pageSequence = 0;
    const reset = () => {
      directory = full = null;
      directorySequence++;
      fullSequence++;
      pageSequence++;
    };
    const enter = (requestedScope) => {
      if (scope !== requestedScope) {
        reset();
        scope = requestedScope;
      }
    };
    const check = (ok) => {
      if (!ok) throw new Error("文献上下文已切换，已忽略旧结果。");
    };
    const validatePage = (value) => {
      const counts = (object) =>
        object &&
        typeof object === "object" &&
        !Array.isArray(object) &&
        Object.values(object).every((count) => Number.isInteger(count) && count >= 0);
      if (
        value?.schema_version !== "document-catalog-page-2" ||
        !Array.isArray(value.items) ||
        !Number.isInteger(value.total) ||
        !Number.isInteger(value.scope_total) ||
        !Number.isInteger(value.page) ||
        !Number.isInteger(value.pages) ||
        !Number.isInteger(value.page_size) ||
        value.page_size < 1 ||
        value.page_size > 100 ||
        value.total < 0 ||
        value.scope_total < value.total ||
        value.pages !== Math.max(1, Math.ceil(value.total / value.page_size)) ||
        value.page < 1 ||
        value.page > value.pages ||
        value.items.length !==
          Math.min(value.page_size, Math.max(0, value.total - (value.page - 1) * value.page_size)) ||
        !/^[a-f0-9]{64}$/.test(value.revision) ||
        !/^[a-f0-9]{64}$/.test(value.scope_ids_revision) ||
        value.items.some(
          (x) => !x || typeof x.id !== "string" || !x.content || typeof x.content !== "object",
        ) ||
        !counts(value.kind_counts) ||
        Object.values(value.kind_counts).reduce((sum, count) => sum + count, 0) !== value.scope_total ||
        !counts(value.paper_year_counts) ||
        Object.values(value.paper_year_counts).reduce((sum, count) => sum + count, 0) > value.scope_total ||
        new Set(value.items.map((x) => x.id)).size !== value.items.length
      )
        throw new Error("文献分页数据不完整，已保留上次结果。");
      return value;
    };
    return {
      clear() {
        scope = null;
        reset();
      },
      async loadDirectory(api, base, requestedScope, isCurrent) {
        enter(requestedScope);
        const sequence = ++directorySequence;
        const current = () => scope === requestedScope && sequence === directorySequence && isCurrent();
        check(current());
        const query = directory ? "?known_revision=" + encodeURIComponent(directory.revision) : "";
        const value = await api(base + "/document-catalog/index" + query);
        check(current());
        if (
          value?.schema_version !== "document-directory-1" ||
          value.metadata_scope !== "navigation_only" ||
          !/^[a-f0-9]{64}$/.test(value.revision) ||
          !Number.isInteger(value.scope_total) ||
          value.scope_total < 0
        )
          throw new Error("文献导航数据不完整，已保留上次结果。");
        let items = value.items;
        if (items === null) {
          if (
            !directory ||
            directory.revision !== value.revision ||
            directory.items.length !== value.scope_total
          )
            throw new Error("文献目录缓存不一致，请重新载入。");
          items = directory.items;
        }
        if (
          !Array.isArray(items) ||
          items.length !== value.scope_total ||
          items.some((x) => !x || typeof x !== "object") ||
          new Set(items.map((x) => x.id)).size !== items.length ||
          items.some(
            (x) =>
              typeof x.id !== "string" ||
              !/^[a-f0-9]{64}$/.test(x.metadata_hash) ||
              !x.content ||
              ["title", "url", "kind", "text_kind", "published_on"].some(
                (k) => typeof x.content[k] !== "string",
              ),
          )
        )
          throw new Error("文献导航数据不完整，已保留上次结果。");
        const next = { items, revision: value.revision };
        if (directory?.revision !== next.revision) {
          full = null;
          fullSequence++;
        }
        directory = next;
        return next;
      },
      async loadPage(api, base, requestedScope, isCurrent, parameters, expectedIds) {
        enter(requestedScope);
        const sequence = ++pageSequence;
        const current = () => scope === requestedScope && sequence === pageSequence && isCurrent();
        check(current());
        const idsRevision = await LedgerCatalogSync.idsRevision(expectedIds);
        check(current());
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(parameters))
          if (value !== null && value !== undefined) query.set(key, value);
        const result = validatePage(await api(base + "/document-catalog/page?" + query));
        if (result.scope_ids_revision !== idsRevision)
          throw new Error("本轮材料范围已更新，请先载入最新目录和调研结果。");
        check(current());
        return result;
      },
      async loadFull(api, base, requestedScope, isCurrent, requestedDirectory) {
        enter(requestedScope);
        const sequence = ++fullSequence;
        const current = () => scope === requestedScope && sequence === fullSequence && isCurrent();
        check(current());
        if (!requestedDirectory?.revision || !Array.isArray(requestedDirectory.items))
          throw new Error("请先载入课题目录，再读取图谱材料。");
        if (full?.revision === requestedDirectory.revision) return full.items;
        const expected = requestedDirectory.revision;
        const page = async (number) => {
          const result = validatePage(
            await api(
              base +
                "/document-catalog/page?" +
                new URLSearchParams({
                  page_size: 100,
                  page: number,
                  expected_revision: expected,
                }),
            ),
          );
          check(current());
          if (
            result.revision !== expected ||
            result.scope_total !== requestedDirectory.items.length ||
            result.total !== result.scope_total ||
            result.page !== number ||
            result.page_size !== 100
          )
            throw new Error("图谱材料范围已变化，请载入最新目录。");
          return result;
        };
        const first = await page(1),
          groups = [first.items];
        for (let start = 2; start <= first.pages; start += 3) {
          const batch = await Promise.all(
            Array.from({ length: Math.min(3, first.pages - start + 1) }, (_, offset) => page(start + offset)),
          );
          groups.push(...batch.map((x) => x.items));
        }
        const items = groups.flat();
        if (
          items.length !== requestedDirectory.items.length ||
          items.some((x, i) => x.id !== requestedDirectory.items[i].id)
        )
          throw new Error("图谱材料未完整读取，不能绘制部分引用网。");
        check(current());
        full = { revision: expected, items };
        return items;
      },
    };
  },
};
if (typeof module !== "undefined") module.exports = LedgerCatalogSync;
