"use strict";
const $ = (s) => document.querySelector(s);
const state = { token: "", projects: [], project: null };
let sessionRevision = 0;
let modalRevision = 0;
const el = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};
const showNotice = (text, error = false) => {
  $("#notice").textContent = text;
  $("#notice").className = error ? "error" : "";
};
const errors = {
  invalid_request: "输入不符合要求，请检查必填项、内容长度和数字范围。",
  source_identity_conflict: "这份材料的来源标识存在冲突。请先核对来源；当前只能记录“无法判断”。",
  request_intent_sealed: "此请求标识已封存，晚到的请求已被阻止。请核查未确认请求后开始新的任务。",
  request_intent_in_progress: "原请求正在处理，请稍后核查原任务。",
  request_intent_inconsistent: "受理与封存记录不一致，保护标识仍保留。请联系管理员核查记录。",
  catalog_scope_changed: "材料目录已更新，请重新读取并核对当前范围。",
  catalog_scope_invalid: "本轮材料范围记录不完整，请重新载入调研结果；也可切换到整个课题文献库。",
  catalog_index_incomplete: "文献目录暂时无法读取，原科研记录仍保留。请联系管理员修复后刷新。",
  handoff_source_integrity_failed: "已保存原文的校验值不一致，已停止打包；请先核查来源记录。",
  cannot_reduce_saved_reading_limit: "此版本已使用更大的读取范围，请保留该范围重新解析。",
  raw_snapshot_unavailable: "本机没有可用的原始文件快照，请通过新调研重新获取来源。",
  raw_snapshot_integrity_failed: "原始文件校验失败，已停止重新解析。",
  reparse_requires_supported_snapshot: "该快照不是可重新解析的 PDF 或已记录的 HTML 来源。",
  saved_source_not_extractable: "保存的来源无法提取文字，请核对原始文件；旧材料保留。",
  authentication_required: "请先登录账号。",
  invalid_account_credentials: "账号或密码不正确。",
  account_session_expired: "登录已过期或已切换账号，请重新登录。",
  account_session_changed: "浏览器会话已切换。",
  account_https_required: "请通过 HTTPS 地址登录团队工作台。",
  account_request_required: "无法验证登录请求。请刷新页面后重试。",
  username_unavailable: "这个账号已被使用，请换一个账号。",
  account_already_bound: "原成员已绑定账号，请使用已绑定的账号登录。",
  migration_credential_invalid: "原凭据无效、已过期或被停用，请核对后重试。",
  registration_password_too_short: "密码至少需要 8 个字符。",
  account_registration_conflict: "注册状态已变化，请尝试登录或稍后重试。",
  invalid_credentials: "凭据无效、已到期或已被吊销，请联系管理员获取新凭据。",
  authentication_rate_limited: "身份验证失败次数过多，请稍后再试。",
  model_endpoint_not_allowed: "该模型地址未列入部署管理员的允许列表。",
  model_endpoint_unavailable: "无法校验已批准的公开模型地址。请联系部署管理员。",
  model_endpoint_requires_direct_egress: "团队模型连接需要部署管理员配置受控直连。",
  pdf_parser_busy: "PDF 解析正在处理另一份文档，请稍后重试。",
  unsupported_upload_type: "请选择 PDF、TXT、Markdown、CSV、TSV 或 JSON 文件。",
  invalid_text_file: "请将文本文件另存为 UTF-8 编码后上传。",
  upload_text_too_short: "文件至少需要 10 个可读取的字符。",
  upload_text_too_long: "文本文件超过 50 万字，请拆分后上传。",
  document_size_limit: "单个 PDF 不能超过 64 MiB。",
  not_pdf: "文件内容与 PDF 格式不符。",
  encrypted_pdf: "请上传未加密的 PDF。",
  page_limit_exceeded: "PDF 页数超出限制，请拆分后上传。",
  no_extractable_text_ocr_required: "未提取到文字。扫描件请先识别文字再上传。",
  pdf_parse_failed: "无法读取 PDF，请检查文件是否完整。",
  pdf_limits_unavailable: "当前无法启用 PDF 解析资源限制。请联系部署管理员。",
  pdf_parse_timeout: "PDF 解析超时，已保存的原文和版本可继续查看。",
  independent_reviewer_required: "需要另一位课题成员复核。请切换到复核员凭据后提交。",
  candidate_version_conflict: "候选已被其他成员更新。请刷新后重新复核。",
  external_queries_disabled_for_project: "该课题尚未允许外部检索。",
  model_egress_disabled_for_project: "该课题尚未允许将证据发送给模型。",
  quote_does_not_match_source: "引文或字符位置与原文不一致。",
  role_not_allowed: "当前成员没有执行此操作的权限。",
  lead_source_cannot_establish_scientific_comparison:
    "仓库或讨论仅能作为线索，请使用论文或技术报告做科学比较。",
};
function validationFieldLabel(loc) {
  if (!Array.isArray(loc) || loc[0] !== "body") return null;
  const labels = {
    username: "账号", password: "密码", display_name: "显示名称", migration_token: "原访问令牌",
    message: "对话内容", question: "研究问题", constraints: "研究条件", document_ids: "已选材料",
    title: "文档标题", external_id: "来源标识", published_on: "发表日期", url: "来源链接",
    text: "保存文本", license_note: "许可说明", reason: "复核依据", api_key: "API Key",
  };
  return Object.hasOwn(labels,loc.at(-1)) ? labels[loc.at(-1)] : null;
}
function validationFailureMessage(fields, path) {
  const types = {
      missing: "请填写",
      string_too_short: "内容过短，请补充",
      string_too_long: "内容过长，请缩短",
      too_short: "项目不足，请补充",
      too_long: "项目过多，请减少",
      greater_than: "数值需大于允许下限",
      greater_than_equal: "数值小于允许下限",
      less_than: "数值需小于允许上限",
      less_than_equal: "数值超过允许上限",
      int_parsing: "请填写整数",
      int_from_float: "请填写整数",
      int_type: "请填写整数",
      float_parsing: "请填写数字",
      float_type: "请填写数字",
      finite_number: "请填写有限数字",
      literal_error: "请选择允许的选项",
      enum: "请选择允许的选项",
      string_pattern_mismatch: "格式不符合要求",
      string_type: "请填写文本",
      bool_parsing: "请选择是或否",
      bool_type: "请选择是或否",
      list_type: "请检查列表格式",
      extra_forbidden: "包含不支持的字段",
    },
    lines = [];
  if (Array.isArray(fields)) {
    for (const field of fields.slice(0, 24)) {
      if (!field || typeof field !== "object") continue;
      const label = validationFieldLabel(field.loc, path);
      if (!label) continue;
      if (field.loc.at(-1) === "password" && ["too_short", "string_too_short"].includes(field.type)) {
        return path === "/api/auth/register" ? errors.registration_password_too_short : "请填写密码。";
      }
      const hint =
          typeof field.type === "string" && Object.hasOwn(types, field.type)
            ? types[field.type]
            : "格式不符合要求",
        line = `${label}：${hint}`;
      if (!lines.includes(line)) lines.push(line);
    }
  }
  return lines.length
    ? "输入需要修改：" +
        lines.slice(0, 6).join("；") +
        (lines.length > 6 ? "；还有其他输入项需要检查。" : "。")
    : errors.invalid_request;
}
async function api(
  path,
  options = {},
  responseType = "json",
  token = state.token,
  revision = sessionRevision,
) {
  const checkIdentity = () => {
    if (token !== state.token || revision !== sessionRevision) {
      const error = new Error("成员身份已切换，已忽略上一身份的响应。已受理的任务可在原课题历史中查看。");
      error.status = 409;
      throw error;
    }
  };
  let r;
  checkIdentity();
  try {
    const memberHeaders = token.startsWith("session:")
      ? { "X-Ledger-Session": token.slice("session:".length) }
      : token
        ? { Authorization: `Bearer ${token}` }
        : {};
    r = await fetch(path, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...memberHeaders,
        ...options.headers,
      },
    });
  } catch {
    checkIdentity();
    throw new Error("无法连接本机服务，请确认服务正在运行后重试。");
  }
  if (!r.ok) {
    let b;
    try {
      b = await r.json();
    } catch {
      b = {};
    }
    checkIdentity();
    const code = b.error?.code;
    const error = new Error(
      (r.status === 422 && code === "invalid_request"
        ? validationFailureMessage(b.fields, path)
        : errors[code]) ||
        code ||
        (r.status === 422 ? "输入不符合要求，请检查必填项、日期和长度。" : `请求失败 (${r.status})`),
    );
    error.status = r.status;
    error.code = code;
    if (r.status === 429 && code === "authentication_rate_limited") {
      const seconds = Number(r.headers.get("Retry-After"));
      if (Number.isFinite(seconds) && seconds > 0) error.message += ` 请在 ${seconds} 秒后重试。`;
    }
    if (r.status === 401 && token && state.actorId) {
      if (typeof expireAccountSession === "function") expireAccountSession();
      else $("#logout").click();
      document.querySelector("dialog[open]")?.close();
      $("#login-error").textContent = error.message;
      $("#login-error").hidden = false;
      $("#connect").focus();
    }
    throw error;
  }
  const payload = await (responseType === "blob" ? r.blob() : r.json());
  checkIdentity();
  return payload;
}
const root = () => `/api/projects/${state.project}`;
function isProjectReadOnly() {
  return state.projects.find((p) => p.id === state.project)?.member_role === "viewer";
}
function requireProjectWrite() {
  if (!isProjectReadOnly()) return true;
  modal("当前课题为只读权限", (body) => {
    body.append(el("p", "你可以阅读已有对话和课题文件。", "claim"));
    body.append(el("p", "发起调研、导入材料、修改候选与实验方案，需要由有写入权限的课题成员操作。"));
  });
  return false;
}
function action(text, fn, secondary = true) {
  const b = el("button", text, secondary ? "secondary" : "");
  b.type = "button";
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      await fn();
    } catch (e) {
      showNotice(e.message, true);
    } finally {
      b.disabled = false;
    }
  });
  return b;
}
function field(form, label, name, value = "", type = "text", required = true) {
  const wrap = el("div");
  const id = `f-${name}`;
  const l = el("label", label);
  l.htmlFor = id;
  const input = el(type === "textarea" ? "textarea" : "input");
  input.id = id;
  input.name = name;
  input.value = value;
  if (type !== "textarea") input.type = type;
  input.required = required;
  wrap.append(l, input);
  form.append(wrap);
  return input;
}
function selectField(form, label, name, choices, value) {
  const wrap = el("div"),
    l = el("label", label),
    s = el("select");
  s.id = `f-${name}`;
  s.name = name;
  l.htmlFor = s.id;
  Object.entries(choices).forEach(([v, t]) => {
    const o = el("option", t);
    o.value = v;
    s.append(o);
  });
  if (value) s.value = value;
  wrap.append(l, s);
  form.append(wrap);
  return s;
}
function check(form, label, name, checked = false) {
  const l = el("label", undefined, "inline-check"),
    i = el("input");
  i.type = "checkbox";
  i.name = name;
  i.checked = checked;
  l.append(i, document.createTextNode(label));
  form.append(l);
  return i;
}
function modal(title, build) {
  modalRevision++;
  $("#modal-title").textContent = title;
  $("#modal-body").replaceChildren();
  build($("#modal-body"));
  if (!$("#modal").open) $("#modal").showModal();
}
function submit(form, text, fn, options = {}) {
  const revision = sessionRevision;
  const token = state.token;
  const current = options.isCurrent || (() => revision === sessionRevision && token === state.token);
  const b = el("button", text, "submit");
  b.type = "submit";
  form.append(b);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (b.disabled || !current() || !form.isConnected || !$("#modal").open) return;
    b.disabled = true;
    try {
      await fn(new FormData(form));
      if (
        options.closeOnSuccess !== false &&
        current() &&
        form.isConnected &&
        $("#modal-body").contains(form)
      )
        $("#modal").close();
    } catch (error) {
      if (!current() || !form.isConnected || !$("#modal").open || !$("#modal-body").contains(form)) return;
      showNotice(error.message, true);
      const err = form.querySelector(".form-error") || el("p", undefined, "form-error");
      err.textContent = error.message;
      err.setAttribute("role", "alert");
      form.append(err);
    } finally {
      b.disabled = options.isReady ? !options.isReady() : false;
    }
  });
  return b;
}
async function createConversationProject() {
  const scope = catalogScope();
  const project = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: "新对话 " + (state.projects.length + 1),
      allow_external_queries: true,
      allow_model_egress: true,
    }),
  });
  if (scope !== catalogScope()) return;
  state.projects.push(project);
  await selectProject(project.id);
  if (state.project === project.id) $("#idea-host .idea-start-form textarea")?.focus();
}
$("#close-modal").addEventListener("click", () => $("#modal").close());
