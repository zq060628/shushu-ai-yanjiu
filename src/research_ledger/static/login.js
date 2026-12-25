"use strict";
const accessState = { mode: "login", busy: false, revision: 0, clearing: false, signingOut: false };
function accessError(id, message = "") {
  $(id).textContent = message;
  $(id).hidden = !message;
}

function setPasswordVisible(visible) {
  $("#account-password").type = visible ? "text" : "password";
  $("#toggle-password").setAttribute("aria-pressed", String(visible));
}

$("#toggle-password").addEventListener("click", () => {
  setPasswordVisible($("#account-password").type === "password");
});

function clearPasswords() {
  setPasswordVisible(false);
  $("#account-password").value = "";
  $("#account-confirm-password").value = "";
  $("#migration-token").value = "";
}

function setAccessMode(mode, busy = false) {
  accessState.mode = mode;
  const registering = mode === "register";
  $("#account-title").textContent = registering ? "创建账号" : "登录鼠鼠爱研究";
  $("#account-register-fields").hidden = !registering;
  $("#account-password-help").hidden = !registering;
  $("#account-password").autocomplete = registering ? "new-password" : "current-password";
  $("#account-mode-prompt").textContent = registering ? "已经有账号？" : "还没有账号？";
  $("#toggle-account-mode").textContent = registering ? "返回登录" : "创建账号";
  $("#toggle-account-mode").disabled = busy;
  $("#connect").disabled = busy;
  $("#connect").textContent = busy ? "正在登录…" : registering ? "注册并登录" : "登录";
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
  $("#change-credential").disabled = false;
  $("#reload-projects").hidden = true;
  $("#credentials-stage").hidden = false;
  $("#project-access-stage").hidden = true;
  $("#verified-member-name").textContent = "";
  $("#member-initial").textContent = "";
  accessError("#login-error");
  accessError("#access-error");
  IdeaWorkspace.onView(null);
  state.model = null;
  state.documents = [];
  document.querySelectorAll("dialog[open]").forEach(dialog => dialog.close());
  $("#modal-body").replaceChildren();
  $("#idea-host").replaceChildren();
  $("#idea-setup").replaceChildren();
  $("#workspace").hidden = true;
  $("#login").hidden = false;
  document.body.classList.remove("connected");
  showNotice("");
}

async function loadAccessProjects() {
  const revision = accessState.revision;
  $("#change-credential").disabled = true;
  $("#reload-projects").hidden = true;
  accessError("#access-error");
  try {
    const projects = await api("/api/projects");
    if (revision !== accessState.revision) return;
    state.projects = projects;
    const requested = new URLSearchParams(location.search).get("project");
    state.project = projects.find((p) => p.id === requested)?.id || projects.at(-1)?.id || null;
    await enterWorkspace();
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
    const identity = await api(path, options);
    if (revision !== accessState.revision) return;
    if (identity) {
      if (data && $("#remember-password").checked && window.PasswordCredential && navigator.credentials?.store) {
        const credential = new PasswordCredential({ id: data.username, password: data.password });
        // Declining the browser's save prompt must not block sign-in.
        navigator.credentials.store(credential).catch(() => {});
      }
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
  if (length < (registering ? 8 : 1)) {
    accessError("#login-error", registering ? errors.registration_password_too_short : "请填写密码。");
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
    const migrationToken = $("#account-migration").open ? $("#migration-token").value.trim() : "";
    if (displayName && !migrationToken) data.display_name = displayName;
    if (migrationToken) data.migration_token = migrationToken;
  }
  await accountLoginRequest(registering ? "/api/auth/register" : "/api/auth/login", data);
});

$("#reload-projects").addEventListener("click", loadAccessProjects);

async function enterWorkspace() {
  accessState.busy = true;
  accessError("#access-error");
  $("#change-credential").disabled = true;
  const revision = accessState.revision;
  try {
    await refresh();
    if (revision !== accessState.revision) return;
    $("#login").hidden = true;
    $("#workspace").hidden = false;
    document.body.classList.add("connected");
    state.workspaceEntered = true;
    showNotice("");
    if (state.project) $("#idea-host .idea-start-form textarea")?.focus({ preventScroll: true });
    else $("#new-thread").focus();
    window.scrollTo(0, 0);
  } catch (error) {
    if (revision === accessState.revision)
      accessError("#access-error", error.message + " 可重试，或更换账号。");
      $("#reload-projects").hidden = false;
  } finally {
    if (revision === accessState.revision) {
      accessState.busy = false;
      $("#change-credential").disabled = false;
    }
  }
}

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
    await api("/api/auth/logout", { method: "POST" });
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
      badge.title = "数据库、原文存储和调研执行服务已通过检查。同一所有者的独立课题共用模型，联网和外发权限按课题设置。";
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

document.addEventListener("DOMContentLoaded", () => accountLoginRequest("/api/auth/session"));
