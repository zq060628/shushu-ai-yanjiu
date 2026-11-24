"use strict";
const accessState = { mode: "login", busy: false, revision: 0, clearing: false, signingOut: false };
const accessRoles = { owner: "课题所有者", reviewer: "复核成员", viewer: "只读成员" };
const accessRoleHelp = {
  owner: "管理课题和成员、发起调研；自己创建的候选仍需其他成员独立复核。",
  reviewer: "参与证据复核；只有符合独立复核要求时，才能提交正式判断。",
  viewer: "查看课题材料、候选和证据记录。修改操作由有权限的成员完成。",
};

function accessError(id, message = "") {
  $(id).textContent = message;
  $(id).hidden = !message;
}

function clearPasswords() {
  $("#account-password").value = "";
  $("#account-confirm-password").value = "";
  $("#migration-token").value = "";
}

function setAccessMode(mode, busy = false) {
  accessState.mode = mode;
  const registering = mode === "register";
  $("#account-title").textContent = registering ? "创建账号" : "登录研究工作空间";
  $("#account-register-fields").hidden = !registering;
  $("#account-password").autocomplete = registering ? "new-password" : "current-password";
  $("#account-mode-prompt").textContent = registering ? "已经有账号？" : "还没有账号？";
  $("#toggle-account-mode").textContent = registering ? "返回登录" : "创建账号";
  $("#toggle-account-mode").disabled = busy;
  $("#connect").disabled = busy;
  $("#connect").textContent = busy ? "正在验证身份…" : registering ? "注册并登录" : "登录";
}

function resetAccess() {
  state.workspaceEntered = false;
  accessState.revision++;
  sessionRevision++;
  accessState.busy = false;
  state.token = "";
  state.actorId = null;
  state.projects = [];
  state.project = null;
  $("#login-form").reset();
  $("#account-migration").open = false;
  setAccessMode("login");
  $("#enter-workspace").disabled = false;
  $("#change-credential").disabled = false;
  $("#reload-projects").hidden = true;
  $("#credentials-stage").hidden = false;
  $("#project-access-stage").hidden = true;
  $("#access-project").replaceChildren();
  $("#verified-member-name").textContent = "";
  $("#member-initial").textContent = "";
  $("#access-project-detail").replaceChildren();
  $("#access-step-1").setAttribute("aria-current", "step");
  $("#access-step-2").removeAttribute("aria-current");
  accessError("#login-error");
  accessError("#access-error");
  window.updateShushuAssistant?.();
}

function renderAccessProject() {
  const p = state.projects.find((p) => p.id === $("#access-project").value);
  const node = $("#access-project-detail");
  node.replaceChildren();
  $("#access-project").disabled = !p;
  if (!p) {
    node.append(
      el("b", "当前还没有加入课题"),
      el("p", "请课题所有者添加你的成员身份，或进入工作台创建自己的课题。"),
    );
    $("#enter-workspace").textContent = "进入工作台，创建课题 →";
    return;
  }
  node.append(
    el("span", accessRoles[p.member_role] || "课题成员", "access-role"),
    el("p", accessRoleHelp[p.member_role] || "具体操作由课题成员权限控制。"),
  );
  if (p.config.description) node.append(el("p", p.config.description, "access-project-description"));
  $("#enter-workspace").textContent = "进入课题工作台 →";
}

async function loadAccessProjects() {
  const revision = accessState.revision;
  $("#enter-workspace").disabled = true;
  $("#change-credential").disabled = true;
  $("#reload-projects").hidden = true;
  accessError("#access-error");
  try {
    const projects = await api("/api/projects");
    if (revision !== accessState.revision) return;
    state.projects = projects;
    $("#access-project").replaceChildren(
      ...projects.map((p) => {
        const option = el("option", p.name);
        option.value = p.id;
        return option;
      }),
    );
    const requested = new URLSearchParams(location.search).get("project");
    $("#access-project").value = projects.find((p) => p.id === requested)?.id || projects.at(-1)?.id || "";
    renderAccessProject();
    $("#enter-workspace").disabled = false;
    (projects.length ? $("#access-project") : $("#enter-workspace")).focus();
  } catch (error) {
    if (revision === accessState.revision) {
      accessError("#access-error", "已登录，读取课题失败。可重试获取课题。");
      $("#reload-projects").hidden = false;
      $("#reload-projects").focus();
    }
  } finally {
    if (revision === accessState.revision) $("#change-credential").disabled = false;
  }
}

function acceptAccountSession(me) {
  sessionRevision++;
  state.token = "session:" + me.session_id;
  state.actorId = me.id;
  $("#identity").textContent = me.name;
  $("#verified-member-name").textContent = me.name;
  $("#member-initial").textContent = Array.from(me.name)[0] || "研";
  $("#credentials-stage").hidden = true;
  $("#project-access-stage").hidden = false;
  $("#access-step-1").removeAttribute("aria-current");
  $("#access-step-2").setAttribute("aria-current", "step");
  return loadAccessProjects();
}

async function accountLoginRequest(path, data) {
  const revision = ++accessState.revision;
  accessState.busy = true;
  setAccessMode(accessState.mode, true);
  accessError("#login-error");
  try {
    const options = { headers: { "X-Ledger-Session": "start" } };
    if (data) {
      options.method = "POST";
      options.body = JSON.stringify(data);
    }
    const identity = await sendApi(path, options);
    if (revision !== accessState.revision) return;
    if (identity) {
      clearPasswords();
      await acceptAccountSession(identity);
    }
  } catch (error) {
    if (revision === accessState.revision) accessError("#login-error", error.message);
  } finally {
    if (revision === accessState.revision) {
      accessState.busy = false;
      setAccessMode(accessState.mode);
    }
  }
}

$("#toggle-account-mode").addEventListener("click", () => {
  if (accessState.busy) return;
  clearPasswords();
  $("#account-migration").open = false;
  accessError("#login-error");
  setAccessMode(accessState.mode === "login" ? "register" : "login");
  $("#account-username").focus();
});

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (accessState.busy) return;
  accessError("#login-error");
  showNotice("");
  const registering = accessState.mode === "register";
  const username = $("#account-username").value.trim();
  const password = $("#account-password").value;
  const length = Array.from(password.normalize("NFC")).length;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/.test(username)) {
    accessError("#login-error", "账号需为 3–32 个英文字母、数字、点、下划线或连字符，并以字母或数字开头。");
    $("#account-username").focus();
    return;
  }
  if (length < (registering ? 15 : 1) || length > 128) {
    accessError("#login-error", registering ? "请输入 15–128 个字符的密码。" : "请填写密码。");
    $("#account-password").focus();
    return;
  }
  if (registering && password !== $("#account-confirm-password").value) {
    accessError("#login-error", "两次输入的密码不一致。");
    $("#account-confirm-password").focus();
    return;
  }
  const data = { username, password };
  if (registering) {
    const displayName = $("#account-display-name").value.trim();
    const binding = $("#account-migration").open;
    const migrationToken = binding ? $("#migration-token").value.trim() : "";
    if (binding && !migrationToken) {
      accessError("#login-error", "请填写原访问令牌以绑定已有身份。");
      $("#migration-token").focus();
      return;
    }
    if (displayName && !binding) data.display_name = displayName;
    if (migrationToken) data.migration_token = migrationToken;
  }
  await accountLoginRequest(registering ? "/api/auth/register" : "/api/auth/login", data);
});

$("#reload-projects").addEventListener("click", loadAccessProjects);

$("#project-access-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (accessState.busy) return;
  accessState.busy = true;
  accessError("#access-error");
  $("#enter-workspace").disabled = true;
  $("#change-credential").disabled = true;
  $("#enter-workspace").textContent = "正在打开课题…";
  state.project = $("#access-project").value || null;
  const revision = accessState.revision;
  $("#project").replaceChildren(
    ...state.projects.map((p) => {
      const o = el("option", p.name);
      o.value = p.id;
      return o;
    }),
  );
  $("#project").value = state.project || "";
  try {
    await refresh();
    if (revision !== accessState.revision) return;
    $("#login").hidden = true;
    $("#workspace").hidden = false;
    document.body.classList.add("connected");
    state.workspaceEntered = true;
    window.updateShushuAssistant?.();
    window.updatePendingRequestBadge?.();
    showNotice("");
    const candidate = new URLSearchParams(location.search).get("candidate");
    if (candidate && state.candidates.some((c) => c.id === candidate)) {
      changeView("opportunities");
      await loadCard(candidate);
    }
    if (revision !== accessState.revision) return;
    $("#workspace-title").setAttribute("tabindex", "-1");
    $("#workspace-title").focus();
    window.scrollTo(0, 0);
  } catch (error) {
    if (revision === accessState.revision)
      accessError("#access-error", error.message + " 可重试，或更换账号。");
  } finally {
    if (revision === accessState.revision) {
      accessState.busy = false;
      $("#enter-workspace").disabled = false;
      $("#change-credential").disabled = false;
      renderAccessProject();
    }
  }
});

function clearAccountSession() {
  accessState.clearing = true;
  try {
    $("#logout").disabled = false;
    $("#logout").click();
  } finally {
    accessState.clearing = false;
  }
}

function expireAccountSession() {
  if (!accessState.signingOut) clearAccountSession();
}

async function signOutAccount() {
  if (accessState.signingOut) return;
  accessState.signingOut = true;
  $("#logout").disabled = true;
  $("#change-credential").disabled = true;
  try {
    await sendApi("/api/auth/logout", { method: "POST" });
    clearAccountSession();
  } catch (error) {
    if (error.code === "account_session_changed") clearAccountSession();
    else {
      const message = "退出登录未确认，请重试。";
      if (state.workspaceEntered) showNotice(message, true);
      else accessError("#access-error", message);
    }
  } finally {
    accessState.signingOut = false;
    $("#logout").disabled = false;
    $("#change-credential").disabled = false;
  }
}

$("#access-project").addEventListener("change", renderAccessProject);
$("#change-credential").addEventListener("click", signOutAccount);
$("#logout").addEventListener(
  "click",
  (event) => {
    if (accessState.clearing || !state.token.startsWith("session:")) return;
    event.stopImmediatePropagation();
    void signOutAccount();
  },
  true,
);
$("#logout").addEventListener("click", () => {
  resetAccess();
  $("#account-username").focus();
  window.scrollTo(0, 0);
});

async function checkAccessService() {
  const badge = $("#access-service");
  try {
    const response = await fetch("/health");
    if (!response.ok) throw new Error();
  } catch {
    badge.textContent = "服务暂不可连接";
    badge.className = "unavailable";
    badge.title = "请确认工作台服务已经启动。";
    return;
  }
  try {
    const response = await fetch("/health/ready");
    if (![200, 503].includes(response.status)) throw new Error();
    const result = await response.json();
    if (result.status === "ready") {
      badge.textContent = result.warnings?.length ? "服务就绪 · 任务等待较久" : "服务就绪";
      badge.className = "available";
      badge.title = "数据库、原文存储和调研执行服务已通过检查。外部来源与模型需在课题中单独配置。";
    } else {
      const checks = result.checks || {};
      const issue =
        checks.database === "unavailable"
          ? "数据库不可用"
          : checks.schema !== "ok"
            ? "数据库版本需检查"
            : [checks.snapshots, checks.model_config, checks.source_config].some((s) => s !== "ok")
              ? "材料存储需检查"
              : "调研执行服务未就绪";
      badge.textContent = "服务在线 · " + issue;
      badge.className = "unavailable";
      badge.title = "请联系服务管理员检查。执行服务中断时仍可尝试登录阅读已有成果，新调研需等待恢复。";
    }
  } catch {
    badge.textContent = "服务在线 · 就绪状态未知";
    badge.className = "unavailable";
    badge.title = "可以尝试登录；运行就绪检查尚未成功，请管理员核对服务版本与日志。";
  }
}
checkAccessService();

void accountLoginRequest("/api/auth/session");
