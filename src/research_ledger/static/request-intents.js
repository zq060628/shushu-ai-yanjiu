"use strict";
// Only uncertain writes retain a key. Successful identical submissions are new
// user intentions; in-flight duplicates share the same promise.
(function (root) {
  function createRequestIntents(makeKey = () => crypto.randomUUID()) {
    const pending = new Map();
    return {
      async run(scope, path, options, send) {
        const supported =
          options.method === "POST" &&
          /\/api\/projects\/[^/]+\/(discoveries|candidates|candidates\/[^/]+\/runs)$/.test(path);
        if (!supported) return send(options);
        const identity = JSON.stringify([scope, path, options.body || ""]);
        let entry = pending.get(identity);
        if (entry?.promise) return entry.promise;
        if (!entry) {
          entry = { key: makeKey() };
          pending.set(identity, entry);
        }
        entry.promise = Promise.resolve()
          .then(() => send({ ...options, headers: { ...options.headers, "Idempotency-Key": entry.key } }))
          .then((result) => {
            if (pending.get(identity) === entry) pending.delete(identity);
            return result;
          })
          .catch((error) => {
            // No response / 5xx / unreadable success: the server may have committed.
            if (
              error.status >= 400 &&
              error.status < 500 &&
              error.status !== 408 &&
              pending.get(identity) === entry
            )
              pending.delete(identity);
            throw error;
          })
          .finally(() => {
            entry.promise = null;
          });
        return entry.promise;
      },
      clear() {
        pending.clear();
      },
    };
  }
  const journalKey = "shushu-unconfirmed-requests-v1";
  const supportedPath =
    /^\/api\/projects\/([^/]+)\/(discoveries|candidates|evaluations|candidates\/[^/]+\/runs|assistant\/turns)$/;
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
  function createDurableIntents({
    storage,
    hash,
    exclusive,
    makeKey = () => crypto.randomUUID(),
    onChange = () => {},
  }) {
    const pending = new Map();
    const fail = () =>
      new Error("浏览器无法安全保留未确认请求，本次未发送任务。请检查网站存储与浏览器支持，或先核查原任务。");
    const read = () => {
      let raw;
      try {
        raw = storage.getItem(journalKey);
      } catch {
        throw fail();
      }
      if (raw === null) return [];
      let rows;
      try {
        rows = JSON.parse(raw);
      } catch {
        throw fail();
      }
      if (
        !Array.isArray(rows) ||
        rows.length > 100 ||
        rows.some(
          (row) =>
            !row ||
            Object.keys(row).sort().join() !== "actor,created_at,hash,key,path,project" ||
            typeof row.actor !== "string" ||
            !row.actor ||
            !supportedPath.test(row.path) ||
            row.project !== supportedPath.exec(row.path)?.[1] ||
            !/^[a-f0-9]{64}$/.test(row.hash) ||
            typeof row.key !== "string" ||
            !row.key ||
            row.key.trim() !== row.key ||
            row.key.length > 200 ||
            /[\u0000-\u001f\u007f]/.test(row.key) ||
            typeof row.created_at !== "string" ||
            !Number.isFinite(Date.parse(row.created_at)),
        ) ||
        new Set(rows.map((row) => row.hash)).size !== rows.length ||
        new Set(rows.map((row) => JSON.stringify([row.actor, row.path, row.key]))).size !== rows.length
      )
        throw fail();
      return rows;
    };
    const write = (rows) => {
      try {
        storage.setItem(journalKey, JSON.stringify(rows));
      } catch {
        throw fail();
      }
      if (JSON.stringify(read()) !== JSON.stringify(rows)) throw fail();
      try {
        onChange();
      } catch {
        /* Receipt recovery remains available independently of UI refresh. */
      }
    };
    const locked = async (callback) => {
      if (typeof exclusive !== "function") throw fail();
      return exclusive(callback);
    };
    const settle = async (actor, key, path) =>
      locked(() => {
        const rows = read();
        write(rows.filter((row) => row.actor !== actor || row.key !== key || row.path !== path));
      });
    return {
      async list(actor, project = null) {
        return read().filter((row) => row.actor === actor && (!project || row.project === project));
      },
      settle,
      clear() {
        pending.clear();
      },
      async run(actor, path, options, send) {
        const route = supportedPath.exec(path);
        if (options.method !== "POST" || !route) return send(options);
        if (typeof actor !== "string" || !actor) throw new Error("请先验证成员身份，再发起任务。");
        let payload;
        try {
          payload = JSON.parse(options.body);
        } catch {
          throw new Error("请求内容格式无效，本次未发送。");
        }
        const assistant = route[2] === "assistant/turns",
          identityBody = { ...payload };
        if (assistant) delete identityBody.request_id;
        let fingerprint;
        try {
          fingerprint = await hash(JSON.stringify([actor, path, stable(identityBody)]));
        } catch (error) {
          error.request_not_sent = true;
          throw error;
        }
        if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw fail();
        let entry = pending.get(fingerprint);
        if (entry?.promise) return entry.promise;
        if (!entry) {
          entry = {};
          pending.set(fingerprint, entry);
        }
        entry.promise = Promise.resolve()
          .then(async () => {
            let created = false;
            const row = await locked(() => {
              const rows = read(),
                previous = rows.find((item) => item.hash === fingerprint);
              if (previous) {
                if (previous.actor !== actor || previous.path !== path || previous.project !== route[1])
                  throw fail();
                return previous;
              }
              if (rows.some((item) => item.actor === actor && item.project === route[1]))
                throw new Error("当前课题还有未确认请求。请先点击“核查未确认请求”读取原任务，不会另起任务。");
              if (rows.length >= 100) throw fail();
              const key = assistant ? payload.request_id : makeKey();
              const value = {
                actor,
                project: route[1],
                path,
                hash: fingerprint,
                key,
                created_at: new Date().toISOString(),
              };
              // Persist BEFORE sending. No token, question, raw source or request payload is stored.
              write([...rows, value]);
              created = true;
              return value;
            }).catch((error) => {
              error.request_not_sent = true;
              throw error;
            });
            options.onIntent?.(row.key);
            const { onIntent, ...request } = options;
            if (assistant) request.body = JSON.stringify({ ...payload, request_id: row.key });
            request.headers = { ...request.headers, "Idempotency-Key": row.key };
            try {
              const result = await send(request);
              if (
                assistant
                  ? result?.request_id !== row.key ||
                    !["running", "answered", "unknown", "invalid", "blocked"].includes(result?.status)
                  : typeof result?.id !== "string" || !result.id
              )
                throw new Error("任务响应无法核对，已保留原请求标识，请核查未确认请求。");
              if (!assistant || result.status !== "running") await settle(actor, row.key, path);
              return result;
            } catch (error) {
              // Input rejection cannot create a resource. Auth/context/409/429 and transport
              // errors may follow an earlier acceptance, and must NEVER erase its marker.
              if (created && error.status === 422 && error.code === "invalid_request")
                await settle(actor, row.key, path);
              throw error;
            }
          })
          .finally(() => {
            if (pending.get(fingerprint) === entry) pending.delete(fingerprint);
          });
        return entry.promise;
      },
    };
  }
  function createBrowserIntents() {
    root.addEventListener?.("storage", (event) => {
      if (event.key === journalKey || event.key === null) root.updatePendingRequestBadge?.();
    });
    return createDurableIntents({
      storage: {
        getItem: (key) => root.localStorage.getItem(key),
        setItem: (key, value) => root.localStorage.setItem(key, value),
      },
      hash: async (value) =>
        Array.from(
          new Uint8Array(await root.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
        )
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join(""),
      exclusive: (callback) => {
        if (!root.navigator?.locks)
          throw new Error("浏览器不支持跨页面请求保护，本次未发送任务。请使用支持 Web Locks 的浏览器。");
        return root.navigator.locks.request("shushu-unconfirmed-requests-v1", callback);
      },
      onChange: () => root.updatePendingRequestBadge?.(),
    });
  }
  root.LedgerRequestIntents = { createRequestIntents, createDurableIntents, createBrowserIntents };
  if (typeof module !== "undefined" && module.exports) module.exports = root.LedgerRequestIntents;
})(globalThis);
