"use strict";
(function () {
  let generation = 0;
  const badge = $("#pending-request-notice"),
    button = $("#pending-request-check");
  const labels = {
    discoveries: "调研创建",
    candidates: "候选创建",
    evaluations: "科研验收批次",
    "assistant/turns": "助手研究问答",
  };
  const states = {
    queued: "排队中",
    running: "执行中",
    completed: "已完成",
    failed: "执行失败",
    cancelled: "已取消",
    created: "已创建",
    answered: "已回答",
    unknown: "结果未知",
    invalid: "回答未通过校验",
    blocked: "受约束阻止",
  };
  window.updatePendingRequestBadge = async () => {
    const revision = ++generation,
      actor = state.actorId,
      project = state.project;
    badge.hidden = true;
    if (!actor || !project || !state.token) return;
    try {
      const rows = await requestIntents.list(actor, project);
      if (revision !== generation || actor !== state.actorId || project !== state.project) return;
      if (rows.length) {
        $("#pending-request-count").textContent =
          `当前课题有 ${rows.length} 项未确认请求。请先核查原任务；未受理的标识可在服务端封存后继续工作。`;
        badge.hidden = false;
      }
    } catch (error) {
      if (revision === generation) {
        $("#pending-request-count").textContent = error.message;
        badge.hidden = false;
      }
    }
  };
  button.addEventListener("click", async () => {
    const actor = state.actorId,
      project = state.project,
      token = state.token,
      session = sessionRevision;
    const context = () =>
      actor === state.actorId &&
      project === state.project &&
      token === state.token &&
      session === sessionRevision;
    try {
      const rows = await requestIntents.list(actor, project);
      if (!context()) return;
      modal("核查未确认请求", (body) => {
        body.append(
          el(
            "p",
            "查询只读取原记录，不调用模型、不另起任务。封存会在服务端阻止此标识晚到的请求；不会取消已经受理的任务，也不会释放模型费用。",
            "muted",
          ),
        );
        if (!rows.length)
          body.append(
            el(
              "p",
              "本浏览器没有当前成员、当前课题的未确认标识。仍可在运行记录和助手历史中查看已受理任务。",
              "muted",
            ),
          );
        rows.forEach((row) => {
          const endpoint = row.path.split(`/api/projects/${project}/`)[1],
            card = el("section", undefined, "entry"),
            status = el("p", "尚未查询", "muted"),
            check = el("button", "查询原任务", "secondary");
          check.type = "button";
          status.setAttribute("role", "status");
          card.append(
            el("h3", labels[endpoint] || "候选分析任务"),
            el("p", `发起于 ${row.created_at} · 标识 #${row.key.slice(0, 8)}`, "muted"),
            status,
            check,
          );
          body.append(card);
          let settled = false,
            operation = 0,
            pending = false,
            allowSeal = false,
            closeButton = null,
            assistantLink = null;
          const current = () => context() && card.isConnected && $("#modal-body").contains(card);
          const buttons = () => {
            check.disabled = pending || settled;
            if (closeButton) closeButton.disabled = pending || settled || !allowSeal;
          };
          const showAssistant = () => {
            if (assistantLink) return;
            assistantLink = action("查看助手记录", async () => {
              if (!current()) return;
              $("#modal").close();
              await window.recoverShushuAssistant(row.key);
            });
            card.append(assistantLink);
          };
          const validate = (value) => {
            const accepted = value.state === "accepted",
              sealed = value.state === "sealed";
            if (
              value.schema_version !== "request-intent-1" ||
              value.project_id !== project ||
              value.actor_id !== actor ||
              value.key !== row.key ||
              value.endpoint !== endpoint ||
              !["accepted", "missing", "sealed", "busy"].includes(value.state) ||
              value.accepted !== accepted ||
              (accepted
                ? typeof value.resource_id !== "string" ||
                  !value.resource_id ||
                  typeof value.status !== "string"
                : value.resource_id !== null || value.status !== null) ||
              (sealed
                ? typeof value.seal_id !== "string" ||
                  !value.seal_id ||
                  typeof value.sealed_at !== "string" ||
                  !Number.isFinite(Date.parse(value.sealed_at))
                : value.seal_id !== null || value.sealed_at !== null)
            )
              throw new Error("回执范围或状态无法核对，原标识仍保留。");
          };
          const apply = async (value) => {
            validate(value);
            allowSeal = false;
            if (value.state === "busy") {
              status.textContent =
                "暂时无法封存：请求可能仍在受理，或数据库正在忙碌。本次没有封存，原标识保留，请稍后查询。";
              return;
            }
            if (value.state === "missing") {
              status.textContent =
                "受理状态待确认，可继续查询或封存此标识。封存将拦截尚未受理的请求；已受理请求请核对原结果。无需重填问题。";
              allowSeal = true;
              if (!closeButton) {
                closeButton = el("button", "封存此标识，继续工作", "secondary");
                closeButton.type = "button";
                closeButton.addEventListener("click", () => run(true));
                card.append(closeButton);
              }
              return;
            }
            if (value.state === "accepted" && endpoint === "assistant/turns" && value.status === "running") {
              status.textContent = "原助手请求仍在执行，未重新调用模型。请稍后查询或查看原助手记录。";
              showAssistant();
              return;
            }
            await requestIntents.settle(actor, row.key, row.path);
            if (!current()) return;
            settled = true;
            if (value.state === "sealed") {
              status.textContent = `服务端已封存 · #${value.seal_id.slice(0, 8)}。此标识晚到的创建请求会被拒绝；没有取消已受理任务，没有模型调用或费用退还。本机标记已解除，可以继续工作。`;
              check.textContent = "已核查";
              return;
            }
            status.textContent = `已确认受理 · #${value.resource_id.slice(0, 8)} · ${states[value.status] || "状态待核对"}。未创建新任务，本机未确认标记已解除；费用与未知结果仍以服务端记录为准。`;
            check.textContent = "已核查";
            if (endpoint === "discoveries")
              card.append(
                action("查看原调研", async () => {
                  if (!current()) return;
                  $("#modal").close();
                  await refresh();
                  if (context()) {
                    await selectInvestigation(value.resource_id);
                    changeView("overview");
                  }
                }),
              );
            if (endpoint === "assistant/turns") showAssistant();
            if (endpoint === "evaluations")
              card.append(
                action("查看原验收批次", async () => {
                  if (!current()) return;
                  $("#modal").close();
                  await changeView("evaluations");
                  if (context()) await openEvaluation(value.resource_id);
                }),
              );
          };
          const run = async (sealing) => {
            if (pending || settled || !current() || (sealing && !allowSeal)) return;
            const stamp = ++operation;
            pending = true;
            buttons();
            status.textContent = sealing ? "正在请求服务端封存；不会发起研究任务…" : "正在查询原标识…";
            try {
              const base = `/api/projects/${project}/request-intents/${encodeURIComponent(row.key)}`;
              const value = await api(
                sealing ? base + "/seal" : base + "?" + new URLSearchParams({ endpoint }),
                sealing ? { method: "POST", body: JSON.stringify({ endpoint }) } : undefined,
              );
              if (!current() || stamp !== operation) return;
              await apply(value);
              if (current()) window.updatePendingRequestBadge();
            } catch (error) {
              if (current() && stamp === operation) {
                allowSeal = false;
                status.textContent =
                  error.message +
                  (sealing
                    ? " 封存结果尚未确认，原标识保留；请查询原标识，不要另起研究任务。"
                    : " 原标识保留，可再次查询。");
              }
            } finally {
              if (current() && stamp === operation) {
                pending = false;
                buttons();
              }
            }
          };
          check.addEventListener("click", () => run(false));
        });
      });
    } catch (error) {
      if (context()) showNotice(error.message, true);
    }
  });
})();
