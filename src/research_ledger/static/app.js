"use strict";
const $ = (s) => document.querySelector(s);
const state = { token: "", projects: [], project: null, candidates: [], card: null };
let sessionRevision = 0;
let modalRevision = 0;
let detailRequest = 0;
let lastActionTrigger = null;
const facetNames = {
  task: "任务",
  population_data: "对象 / 数据",
  setting: "应用场景",
  core_mechanism: "核心方法",
  constraints: "资源与约束",
  target_outcome: "目标结果",
};
const labels = {
  source_identity_conflict: "来源标识冲突，需核对",
  unassessed: "尚未判断",
  insufficient: "证据不足",
  contradicted: "发现直接覆盖",
  partial_overlap: "部分重合",
  provisionally_open: "暂保留候选",
  unreviewed: "待复核",
  human_confirmed: "成员已复核",
  machine_checked: "自动分析 · 待复核",
  unknown: "尚未评估",
  queued: "排队中",
  running: "执行中",
  waiting_review: "等待复核",
  completed: "已完成",
  failed: "运行失败",
  partial: "部分完成",
  complete: "完整",
  succeeded: "成功",
  rate_limited: "来源限流",
  budget_exhausted: "达到请求上限",
  timeout: "请求超时",
  network_error: "连接失败",
  http_error: "接口错误",
  invalid_response: "来源响应无法解析",
  invalid_query: "检索式无法解析 · 此请求未发出",
  query_rejected: "arXiv 拒绝检索式 · 查看记录",
  non_public_address: "来源地址未通过公网校验",
  public_https_url_required: "来源需要公开 HTTPS 地址",
  document_size_limit: "原文超过大小上限",
  unpinned_destination: "来源连接地址未锁定",
  unvalidated_destination: "来源连接地址未经校验",
  unknown_outcome: "请求结果不确定",
};
const gaps = {
  method_failure: "方法在特定场景失效",
  coverage_gap: "研究对象 / 数据覆盖不足",
  evaluation_gap: "评价指标缺失",
  contradictory_findings: "研究结论矛盾",
  untested_combination: "方法组合尚未验证",
  unacceptable_cost: "成本 / 约束不可接受",
};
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
  registration_requires_member: "此工作台仅接受已有成员注册，请使用原成员凭据或联系管理员。",
  account_registration_conflict: "注册状态已变化，请尝试登录或稍后重试。",
  invalid_credentials: "凭据无效、已到期或已被吊销，请联系管理员获取新凭据。",
  authentication_rate_limited: "身份验证失败次数过多，请稍后再试。",
  model_endpoint_not_allowed: "该模型地址未列入部署管理员的允许列表。",
  model_endpoint_unavailable: "无法校验已批准的公开模型地址。请联系部署管理员。",
  model_endpoint_requires_direct_egress: "团队模型连接需要部署管理员配置受控直连。",
  pdf_parser_busy: "PDF 解析正在处理另一份文档，请稍后重试。",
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
const requestIntents =
  typeof window === "undefined"
    ? LedgerRequestIntents.createRequestIntents()
    : LedgerRequestIntents.createBrowserIntents();
async function api(path, options = {}, responseType = "json") {
  // Capture the session before async fingerprint/lock preparation, including
  // logout/relogin with the same credential while preparation is still pending.
  const token = state.token;
  const revision = sessionRevision;
  const scope = typeof window === "undefined" ? token : state.actorId;
  return requestIntents.run(scope, path, options, (requestOptions) =>
    sendApi(path, requestOptions, responseType, token, revision),
  );
}
function validationFieldLabel(loc, path) {
  if (!Array.isArray(loc) || loc[0] !== "body" || loc.length > 6) return null;
  const names = {
      username: "账号",
      password: "密码",
      display_name: "显示名称",
      migration_token: "原访问令牌",
      hypothesis: "可验证假设",
      minimum_experiment: "最小验证实验",
      expected_version: "候选版本",
      outcome: "执行结果",
      environment: "实际设备与软件版本",
      command: "执行命令与代码版本",
      data_version: "数据版本、划分与实际样本量",
      results: "指标结果、重复次数与失败信息",
      deviations: "与原方案的偏离",
      artifact_reference: "原始日志与结果的位置",
      artifact_sha256: "归档文件 SHA-256",
      decision: "复核决定",
      artifact_checked: "原始产物核对",
      matches_plan: "实验方案覆盖核对",
      measurements_checked: "资源测量核对",
    },
    dimensions = {
      ram_gib: "主机内存（GiB）",
      gpu_memory_gib: "显存总量（GiB）",
      disk_gib: "磁盘空间（GiB）",
      runtime_hours: "总运行时间（小时）",
      cost_usd: "实验费用（美元）",
    },
    lookup = (labels, key) => (typeof key === "string" && Object.hasOwn(labels, key) ? labels[key] : null),
    itemNumber = (index) => (Number.isInteger(index) && index >= 0 && index < 100 ? index + 1 : null);
  if (loc.length === 2) {
    if (loc[1] === "reason")
      return /\/pilots\/[^/]+\/review$/.test(path)
        ? "核对依据与意见"
        : /\/experiment$/.test(path)
          ? "修改原因"
          : "原因说明";
    return lookup(names, loc[1]);
  }
  if (loc[1] === "measurements" && loc.length === 3) {
    const label = lookup(dimensions, loc[2]);
    return label ? "实际测量 · " + label : null;
  }
  if (loc[1] === "resources") {
    if (loc.length === 3)
      return lookup({ estimate_basis: "需求估算依据", availability_basis: "可用资源依据" }, loc[2]);
    const dimension = lookup(dimensions, loc[2]),
      quantity = lookup({ required: "预计需求", available: "可用上限" }, loc[3]);
    return loc.length === 4 && dimension && quantity ? `${dimension} · ${quantity}` : null;
  }
  if (loc[1] !== "experiment_plan") return null;
  if (["datasets", "metrics"].includes(loc[2]) && loc.length === 5) {
    const index = itemNumber(loc[3]),
      dataset = loc[2] === "datasets",
      label = lookup(
        dataset
          ? {
              name: "名称",
              source_url: "来源链接",
              split: "数据划分",
              sampling: "抽样方法",
              sample_size: "样本数量",
              access: "访问状态",
              access_document_id: "访问依据来源",
              access_quote: "访问依据原文",
            }
          : {
              name: "名称",
              definition: "定义与计算方式",
              direction: "指标方向",
              decision_rule: "判定规则与阈值",
            },
        loc[4],
      );
    return index && label ? `${dataset ? "数据集" : "指标"} ${index} · ${label}` : null;
  }
  if (loc[2] === "inference" && loc.length === 4)
    return lookup(
      {
        unit: "独立样本与配对单位",
        estimand: "主要比较量与预期方向",
        reference_labels: "参考答案或人工标注",
        isolation: "实验变量隔离",
        uncertainty: "不确定性与统计方法",
        support_rule: "支持假设的规则",
        refute_rule: "反对假设的规则",
        inconclusive_rule: "不确定结果的规则",
        sample_size_basis: "样本量依据与边界",
      },
      loc[3],
    );
  const label = lookup(
    {
      datasets: "数据集",
      metrics: "评价指标",
      baselines: "对照基线",
      intervention: "只改变什么",
      controlled_variables: "保持一致的条件",
      repeats: "重复次数",
      seed_policy: "随机种子与重复策略",
      hardware: "设备与运行环境",
      resource_reason: "资源匹配说明",
      max_runtime_hours: "方案总运行时间上限",
      steps: "执行步骤",
      stop_rule: "停止条件",
      hypothesis_failure_condition: "否定假设的结果",
      unresolved_prerequisites: "待解决的前置条件",
    },
    loc[2],
  );
  return label && (loc.length === 3 || (loc.length === 4 && itemNumber(loc[3]))) ? label : null;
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
async function sendApi(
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
    body.append(el("p", "你可以阅读材料、核对候选、查看运行记录及导出结果。", "claim"));
    body.append(el("p", "发起调研、导入材料、修改候选与实验方案，需要由有写入权限的课题成员操作。"));
  });
  return false;
}
function action(text, fn, secondary = true) {
  const b = el("button", text, secondary ? "secondary" : "");
  b.type = "button";
  b.addEventListener("click", async () => {
    lastActionTrigger = b;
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
function renderFilterSummary(id, fields, refresh) {
  const host = $(id);
  host.replaceChildren();
  const context = [state.token, state.project, state.actorId, state.view, sessionRevision];
  const current = () =>
    context.every(
      (value, index) =>
        value === [state.token, state.project, state.actorId, state.view, sessionRevision][index],
    );
  for (const { selector, label, reset } of fields) {
    const input = $(selector);
    if (!input.value.trim() || input.value === reset) continue;
    const value = input.tagName === "SELECT" ? input.selectedOptions[0]?.textContent : input.value.trim();
    const button = action(undefined, async () => {
      if (!host.contains(button) || !current()) return;
      const focused = document.activeElement;
      input.value = reset;
      await refresh();
      if (current() && (document.activeElement === focused || document.activeElement === document.body))
        input.focus({ preventScroll: true });
    });
    button.className = "filter-chip";
    button.setAttribute("aria-label", "取消筛选：" + label + " · " + value);
    const close = el("span", "×", "filter-chip-close");
    close.setAttribute("aria-hidden", "true");
    button.append(el("span", label + "：" + value, "filter-chip-label"), close);
    host.append(button);
  }
  host.hidden = host.children.length === 0;
}
function readingNote(title, text, limit = 160, contentTag = "p") {
  const section = el("section", undefined, "reading-note");
  const value = String(text ?? "");
  const points = Array.from(value);
  section.append(el("h4", title));
  if (points.length <= limit) section.append(el(contentTag, value));
  else {
    section.append(el(contentTag, points.slice(0, limit).join("") + "…", "reading-note-excerpt"));
    const full = el("details", undefined, "reading-note-details");
    full.append(
      el("summary", "展开完整" + title + " · 摘录见上"),
      el(contentTag, value, "reading-note-full"),
    );
    section.append(full);
  }
  return section;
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
async function loadCard(id, { focus = false, inlineError = false } = {}) {
  const requestNumber = ++detailRequest;
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    investigation = state.job?.id,
    openingModal = modalRevision,
    previous = state.card?.candidate,
    requested = state.candidates.find((candidate) => candidate.id === id),
    base = root();
  const detail = $("#detail");
  const current = () =>
    requestNumber === detailRequest &&
    project === state.project &&
    token === state.token &&
    actor === state.actorId &&
    session === sessionRevision &&
    epoch === workspaceEpoch &&
    (!investigation || investigation === state.job?.id);
  const focusTarget = (node) => {
    if (
      !focus ||
      !current() ||
      state.view !== "opportunities" ||
      openingModal !== modalRevision ||
      $("#modal").open ||
      !node?.isConnected ||
      node.closest("[hidden]")
    )
      return;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "start", behavior: "auto" });
  };
  detail.setAttribute("aria-busy", "true");
  const loading = el("div", undefined, "loading-placeholder");
  loading.setAttribute("aria-label", "正在读取候选");
  loading.setAttribute("role", "status");
  loading.append(el("p", "正在读取“" + (requested?.content.title || "所选候选") + "”…", "muted"));
  loading.append(el("div", "", "skeleton heading"), el("div", "", "skeleton"), el("div", "", "skeleton"));
  detail.replaceChildren(loading);
  state.candidateRead = {
    project,
    token,
    actor,
    session,
    epoch,
    requestNumber,
    id,
    title: requested?.content.title || "所选候选",
    status: "loading",
  };
  if (typeof syncCandidateSelection === "function") syncCandidateSelection();
  if (typeof updateShushuAssistant === "function") updateShushuAssistant();
  try {
    const card = await api(base + `/candidates/${id}`);
    if (!current()) return;
    if (card.candidate?.id !== id || card.candidate?.project_id !== project)
      throw new Error("返回的候选不属于本次选择，已停止显示。请重新读取或核对课题。");
    state.card = card;
    state.candidateRead.status = "ready";
  } catch (error) {
    if (!current()) return;
    state.candidateRead.status = "failed";
    const panel = el("div", undefined, "candidate-read-state"),
      message = el("p", error.message, "form-error"),
      controls = el("div", undefined, "candidate-selection-actions"),
      retry = action("重新读取这张候选", () => {
        if (current() && detail.contains(panel)) return loadCard(id, { focus, inlineError });
      });
    message.setAttribute("role", "alert");
    panel.append(
      el("h3", "暂时无法读取“" + (requested?.content.title || "所选候选") + "”"),
      message,
      el("p", "已有研究记录保持不变。重新读取只查询保存的候选，不会执行检索或模型分析。", "muted"),
    );
    controls.append(retry);
    if (previous?.id !== id && previous?.project_id === project)
      controls.append(
        action("重新读取上一张候选", () => {
          if (current() && detail.contains(panel)) return loadCard(previous.id, { focus, inlineError });
        }),
      );
    panel.append(controls);
    detail.replaceChildren(panel);
    focusTarget(retry);
    if (inlineError) return;
    throw error;
  } finally {
    if (current()) {
      detail.removeAttribute("aria-busy");
      if (typeof syncCandidateSelection === "function") syncCandidateSelection();
      if (typeof updateShushuAssistant === "function") updateShushuAssistant();
    }
  }
  renderList();
  renderCard();
  const heading = detail.querySelector(".detail-title");
  if (heading) heading.tabIndex = -1;
  focusTarget(heading);
}
function candidateReadContext() {
  const read = state.candidateRead;
  return read &&
    read.project === state.project &&
    read.token === state.token &&
    read.actor === state.actorId &&
    read.session === sessionRevision &&
    read.epoch === workspaceEpoch &&
    read.requestNumber === detailRequest
    ? read
    : null;
}
function section(title, parent) {
  parent.append(el("h3", title));
}
function projectForm() {
  if (!state.token) throw new Error("请先连接成员凭据。");
  modal("创建研究课题", (body) => {
    const f = el("form");
    field(f, "课题名称", "name");
    field(f, "领域、团队资源与边界说明", "description", "", "textarea", false);
    check(f, "允许把检索式发送给公开文献与代码检索服务", "queries");
    check(f, "允许将候选和文档片段发送给已配置的模型", "model");
    submit(f, "创建课题", async (data) => {
      const p = await api("/api/projects", {
        method: "POST",
        body: JSON.stringify({
          name: data.get("name"),
          description: data.get("description"),
          allow_external_queries: data.has("queries"),
          allow_model_egress: data.has("model"),
        }),
      });
      state.projects.push(p);
      const o = el("option", p.name);
      o.value = p.id;
      $("#project").append(o);
      $("#project").value = p.id;
      state.project = p.id;
      state.card = null;
      if (typeof resetWorkspaceProject === "function") resetWorkspaceProject();
      await refresh();
      showNotice("课题已创建。");
    });
    body.append(f);
  });
}
function candidateForm() {
  if (!requireProjectWrite()) return;
  if (!state.project) throw new Error("请先创建或选择课题。");
  modal("录入一个可判定的候选", (body) => {
    const f = el("form");
    field(f, "候选标题", "title");
    selectField(f, "空白类型", "gap_type", gaps);
    field(f, "具体主张：在什么范围内，缺少什么？", "claim", "", "textarea");
    const grid = el("div", undefined, "grid");
    Object.entries(facetNames).forEach(([k, v]) => field(grid, v, k));
    f.append(grid);
    field(f, "哪些已有结果会推翻该候选？", "overturning_evidence", "", "textarea");
    field(f, "可验证假设", "hypothesis", "", "textarea", false);
    field(f, "最小验证实验", "minimum_experiment", "", "textarea", false);
    submit(f, "保存候选", async (data) => {
      const content = Object.fromEntries(
        ["title", "gap_type", "claim", "overturning_evidence", "hypothesis", "minimum_experiment"].map(
          (k) => [k, data.get(k)],
        ),
      );
      content.facets = Object.fromEntries(Object.keys(facetNames).map((k) => [k, data.get(k)]));
      const c = await api(root() + "/candidates", { method: "POST", body: JSON.stringify(content) });
      await refresh();
      await loadCard(c.id);
      showNotice("候选已保存；尚未作新颖性判断。");
    });
    body.append(f);
  });
}
function submitCandidateTask(form, text, candidate, options) {
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    opening = modalRevision,
    version = candidate.version;
  let accepted = null,
    unconfirmed = false,
    reading = false;
  const current = () =>
    project === state.project &&
    token === state.token &&
    actor === state.actorId &&
    session === sessionRevision &&
    epoch === workspaceEpoch &&
    candidate.id === state.card?.candidate?.id &&
    opening === modalRevision &&
    form.isConnected &&
    $("#modal").open &&
    $("#modal-body").contains(form);
  const status = el("p", "", "field-help");
  status.setAttribute("role", "status");
  form.append(status);
  const lock = () => {
    button.hidden = true;
    form.querySelectorAll("input, select, textarea").forEach((control) => (control.disabled = true));
  };
  const readAccepted = async () => {
    if (!current() || !accepted || reading) return;
    reading = true;
    retry.disabled = true;
    status.textContent = `任务 ${accepted.id} 已受理，正在读取原任务进度。`;
    try {
      const task = await api(options.readPath(accepted.id));
      if (!current()) return;
      if (
        task.id !== accepted.id ||
        task.project_id !== project ||
        (task.candidate_id && task.candidate_id !== candidate.id)
      )
        throw new Error("返回的任务范围不一致，请保留任务标识并核查运行记录。");
      await options.onRead(task, current);
      if (!current()) return;
      showNotice(options.acceptedMessage);
      $("#modal").close();
    } catch (error) {
      if (!current()) return;
      status.textContent = `任务 ${accepted.id} 已受理，进度暂未载入。${error.message} 请重新读取原任务，无需再次提交。`;
      retry.hidden = false;
      showNotice("任务已受理，进度暂未载入。请重新读取原任务，无需再次提交。", true);
    } finally {
      reading = false;
      if (current()) retry.disabled = false;
    }
  };
  const retry = action("重新读取已受理任务", readAccepted);
  retry.hidden = true;
  form.append(retry);
  const button = submit(
    form,
    text,
    async (values) => {
      const previousError = form.querySelector(".form-error");
      if (previousError) previousError.textContent = "";
      if (state.card?.candidate?.version !== version)
        throw new Error("候选版本已更新，请关闭表单并重新读取候选后再提交。");
      try {
        accepted = await options.send(values);
      } catch (error) {
        if (!current()) return;
        if (error.request_not_sent || (error.status === 422 && error.code === "invalid_request")) throw error;
        unconfirmed = true;
        lock();
        status.textContent = "任务是否受理尚未确认。" + error.message + " 请核查原请求；当前窗口已暂停重发。";
        form.append(
          action("核查未确认请求", () => {
            if (current()) $("#pending-request-check").click();
          }),
        );
        showNotice("任务是否受理尚未确认，已暂停重发。请核查未确认请求。", true);
        return;
      }
      if (!current()) return;
      lock();
      await readAccepted();
    },
    {
      isCurrent: current,
      isReady: () => !accepted && !unconfirmed && (!options.isReady || options.isReady()),
      closeOnSuccess: false,
    },
  );
  return button;
}
function runForm() {
  if (!requireProjectWrite()) return;
  const candidate = state.card?.candidate,
    base = root();
  if (!candidate) return;
  modal("冻结本轮检索边界", (body) => {
    const f = el("form");
    field(f, "检索式（每行一条，最多 6 条）", "queries", candidate.content.facets.task, "textarea");
    const source = selectField(f, "检索来源", "source", {
      local: "本课题已导入原文（离线）",
      openalex: "OpenAlex 论文 + 本地原文",
      both: "OpenAlex + GitHub + 本地原文",
    });
    const grid = el("div", undefined, "grid");
    field(grid, "起始日期", "from", "2020-01-01", "date");
    field(grid, "截止日期", "to", new Date().toISOString().slice(0, 10), "date");
    field(grid, "最多外部请求数", "requests", "6", "number");
    field(grid, "最多进入比较的文档数", "documents", "12", "number");
    f.append(grid);
    check(f, "启用已配置模型进行逐要素比较（将使用课题外发许可）", "model");
    field(f, "本轮模型费用上限（USD；未启用时填 0）", "usd", "0", "number").step = "0.01";
    body.append(el("p", "首版每个来源、每条检索式执行一页。截断、限流和预算不足会保留为覆盖缺口。", "muted"));
    submitCandidateTask(f, "提交检索任务", candidate, {
      send: async (data) => {
        const online = source.value !== "local";
        const p = {
          mode: online ? "online" : "offline",
          sources:
            source.value === "both"
              ? ["local", "openalex", "github"]
              : online
                ? ["local", "openalex"]
                : ["local"],
          queries: String(data.get("queries"))
            .split("\n")
            .map((q) => q.trim())
            .filter(Boolean),
          date_from: data.get("from"),
          date_to: data.get("to"),
          max_requests: Number(data.get("requests")),
          max_documents: Number(data.get("documents")),
          use_model: data.has("model"),
          max_model_usd: Number(data.get("usd")),
        };
        return api(base + `/candidates/${candidate.id}/runs`, {
          method: "POST",
          body: JSON.stringify({ protocol: p }),
        });
      },
      readPath: (id) => base + "/runs/" + id,
      onRead: () => loadCard(candidate.id),
      acceptedMessage: "任务已受理。运行中的 worker 会处理任务；稍后更新状态查看结果。",
    });
    body.append(f);
  });
}
function documentForm() {
  if (!requireProjectWrite()) return;
  modal("导入可复核原文", (body) => {
    const f = el("form");
    field(f, "文档标题", "title");
    field(f, "原始来源链接", "url", "", "url");
    field(f, "DOI、arXiv ID 或稳定来源标识", "external_id");
    const grid = el("div", undefined, "grid");
    field(grid, "文档版本", "version", "1");
    field(grid, "发表日期（未知可留空）", "published_on", "", "date", false);
    f.append(grid);
    selectField(f, "来源类别", "kind", {
      paper: "论文",
      technical_report: "技术报告",
      repository: "代码仓库（仅线索）",
      discussion: "讨论（仅线索）",
      synthetic: "合成测试材料",
    });
    selectField(f, "文本范围", "text_kind", {
      manual_excerpt: "人工摘录",
      full_text: "全文纯文本",
      abstract: "摘要",
      synthetic: "合成文本",
    });
    field(f, "使用权限或来源许可说明", "license_note");
    field(f, "原文（保留原始字符，最多 20 万字符）", "text", "", "textarea");
    submit(f, "保存文档版本", async (data) => {
      const content = Object.fromEntries(data);
      content.published_on = content.published_on || null;
      await api(root() + "/documents", { method: "POST", body: JSON.stringify(content) });
      showNotice("原文已保存。新检索会使用该版本；历史运行保持原范围。");
    });
    body.append(f);
  });
}
async function reviewForm() {
  const projectId = state.project,
    base = root(),
    token = state.token,
    actorId = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    openingRevision = modalRevision,
    candidate = state.card?.candidate;
  if (!candidate) return;
  const current = () =>
    state.project === projectId &&
    state.token === token &&
    state.actorId === actorId &&
    sessionRevision === session &&
    workspaceEpoch === epoch &&
    state.card?.candidate.id === candidate.id;
  const assertCurrent = () => {
    if (!current()) throw new Error("课题、成员或候选已切换，请重新打开复核表单。");
  };
  const blocked = ResearchUX.reviewAccess(
    candidate,
    state.actorId,
    state.projects.find((p) => p.id === projectId)?.member_role,
  );
  if (blocked) {
    modal("独立复核的参与条件", (body) => {
      body.append(el("p", blocked, "claim"));
      body.append(el("p", "你仍可阅读原文、查看比较记录和导出方向卡，交给有权限的独立成员复核。"));
    });
    return;
  }
  let docs;
  try {
    const directory = await LedgerCatalogSync.create().loadDirectory(
      api,
      base,
      projectId,
      () => current() && modalRevision === openingRevision,
    );
    docs = directory.items.filter((d) => ["paper", "technical_report", "synthetic"].includes(d.content.kind));
  } catch (error) {
    if (current() && modalRevision === openingRevision) throw error;
    return;
  }
  if (!current() || modalRevision !== openingRevision) return;
  if (!docs.length) throw new Error("请先导入论文或技术报告原文。");
  const candidateId = candidate.id,
    version = candidate.version;
  modal("独立成员逐要素复核", (body) => {
    body.append(
      el(
        "p",
        "只判断这份文档是否覆盖候选的具体条件。未提到某条件时选择“无法判断”。非未知判断必须逐项粘贴支持它的原文。",
        "muted",
      ),
    );
    const f = el("form", undefined, "review-editor"),
      material = el("aside", undefined, "review-material"),
      judgments = el("div", undefined, "review-judgments");
    material.append(el("h3", "本次比较材料"));
    const choice = selectField(
        material,
        "选择一份已有工作",
        "document",
        Object.fromEntries(docs.map((d) => [d.id, d.content.title])),
      ),
      source = el("pre", "正在读取原文…", "source-text"),
      sourceStatus = el("p", "正在读取材料范围…", "review-material-status"),
      sourceTitle = el("p", "", "review-material-title"),
      sourceDetails = el("details", undefined, "review-source-details");
    sourceStatus.setAttribute("role", "status");
    sourceStatus.setAttribute("aria-live", "polite");
    source.setAttribute("aria-label", "所选已有工作的保存文本");
    source.tabIndex = 0;
    sourceDetails.open = true;
    sourceDetails.append(el("summary", "查看保存的来源文本"), source);
    material.append(sourceTitle, sourceStatus, sourceDetails);
    f.append(material, judgments);
    const editorRevision = modalRevision;
    const formCurrent = () =>
      current() && modalRevision === editorRevision && $("#modal").open && f.isConnected && body.contains(f);
    const savedCurrent = () => current() && modalRevision === editorRevision;
    const assertForm = () => {
      assertCurrent();
      if (!formCurrent()) throw new Error("复核表单已关闭或替换，请重新打开当前候选的复核表单。");
    };
    const fieldErrors = new Map();
    const trackField = (input) => {
      const error = el("p", "", "review-field-error");
      error.id = input.id + "-error";
      error.hidden = true;
      error.setAttribute("role", "alert");
      input.setAttribute("aria-describedby", error.id);
      input.parentElement.append(error);
      const clear = () => {
        error.hidden = true;
        error.textContent = "";
        input.setAttribute("aria-invalid", "false");
      };
      input.addEventListener("input", clear);
      fieldErrors.set(input, { error, clear });
      return input;
    };
    const failField = (input, message) => {
      const { error } = fieldErrors.get(input);
      error.textContent = message;
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.focus();
      throw new Error(message);
    };
    trackField(choice);
    let unconfirmed = null,
      recoveryStatus = null,
      reviewActions = null,
      saveButton = null;
    const reportRecovery = (message, error = false) => {
      if (!formCurrent() || !recoveryStatus) return;
      recoveryStatus.textContent = message;
      if (error) showNotice(message, true);
    };
    const finishSaved = async () => {
      if (!formCurrent()) return;
      $("#modal").close();
      showNotice("复核已记录。正在读取最新版本，无需重复提交。");
      try {
        await refresh();
      } catch {
        if (savedCurrent())
          showNotice("复核已记录，但页面更新失败。请更新状态读取新版本，无需重复提交。", true);
        return;
      }
      if (savedCurrent()) showNotice("复核已记录，候选版本和判断已更新；历史记录保留。");
    };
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
    const same = (left, right) => JSON.stringify(stable(left)) === JSON.stringify(stable(right));
    const confirmSave = async () => {
      if (!formCurrent() || !unconfirmed) return;
      reportRecovery("正在核查本次成员、候选版本与完整比较记录…");
      recoveryStatus.setAttribute("aria-busy", "true");
      try {
        const latest = await api(base + `/candidates/${candidateId}`);
        if (!formCurrent()) return;
        if (latest.candidate?.id !== candidateId || latest.candidate?.project_id !== projectId)
          throw new Error("核查记录不属于原候选，保存结果仍未确认。");
        // PairwiseComparison stores FacetVerdict.reasoning="" when omitted.
        // Reproduce that known default; do not discard any stored fields.
        const expectedComparison = {
          ...unconfirmed.comparison,
          facets: Object.fromEntries(
            Object.entries(unconfirmed.comparison.facets).map(([key, value]) => [
              key,
              { reasoning: "", ...value },
            ]),
          ),
        };
        const matches = latest.events?.some(
          (event) =>
            event.project_id === projectId &&
            event.candidate_id === candidateId &&
            event.actor_id === actorId &&
            event.kind === "human_comparison_recorded" &&
            event.payload?.before?.version === version &&
            event.payload?.after?.version === version + 1 &&
            latest.comparisons?.some(
              (comparison) =>
                comparison.id === event.payload.comparison_id &&
                comparison.project_id === projectId &&
                comparison.candidate_id === candidateId &&
                comparison.author_id === actorId &&
                comparison.document_id === unconfirmed.comparison.document_id &&
                comparison.review_status === "human_confirmed" &&
                same(comparison.content, expectedComparison),
            ),
        );
        if (matches) await finishSaved();
        else reportRecovery("复核记录待确认，请继续查询原记录或查看历史，避免重复提交。", true);
      } catch (error) {
        reportRecovery(error.message + " 原复核结果仍未确认，可继续只读核查。", true);
      } finally {
        if (formCurrent()) recoveryStatus.setAttribute("aria-busy", "false");
      }
    };
    const verdictInputs = {};
    let doc = null,
      sourceRevision = 0;
    async function load() {
      const revision = ++sourceRevision,
        selected = choice.value;
      doc = null;
      sourceStatus.className = "review-material-status";
      sourceTitle.textContent = "";
      sourceStatus.textContent = "正在读取所选材料，上一份材料范围已清除…";
      source.textContent = "正在读取所选原文，请等待后再提交…";
      try {
        const loaded = await api(base + `/documents/${selected}`);
        if (revision !== sourceRevision || !formCurrent() || choice.value !== selected) return;
        doc = loaded;
        const scope = ResearchUX.reviewMaterial(loaded);
        const identity = ResearchUX.documentIdentity(loaded);
        sourceStatus.className = identity.conflict
          ? "review-material-status warning"
          : "review-material-status";
        for (const input of Object.values(verdictInputs)) {
          for (const option of input.children)
            option.disabled = identity.conflict && option.value !== "unknown";
          if (identity.conflict) input.value = "unknown";
        }
        sourceTitle.textContent = loaded.content?.title || "所选已有工作";
        sourceStatus.textContent =
          `材料标记：${scope.scope} · 版本 ${scope.version}` +
          (scope.characters === null ? "" : ` · 已保存 ${scope.characters.toLocaleString()} 字符`) +
          "。" +
          scope.description;
        source.textContent = loaded.text;
      } catch (error) {
        if (revision !== sourceRevision || !formCurrent()) return;
        source.textContent = "原文读取失败：" + error.message + " 可重新选择此材料后再试。";
        sourceStatus.textContent = "材料尚未读取，范围不能确认。可重新选择此材料后再试。";
      }
    }
    choice.addEventListener("change", load);
    load();
    const quoteInputs = {};
    Object.entries(facetNames).forEach(([k, v], index) => {
      const group = el("fieldset", undefined, "review-facet");
      group.append(
        el("legend", `${String(index + 1).padStart(2, "0")} ${v}`),
        el("p", candidate.content.facets[k] || "候选未明确此条件", "review-condition"),
      );
      const verdict = selectField(group, `${v} · 比较结果`, `${k}-verdict`, {
        unknown: "无法判断",
        supported: "已有工作覆盖该条件",
        different: "原文明示条件不同",
      });
      verdictInputs[k] = verdict;
      quoteInputs[k] = trackField(
        field(group, `${v} · 原文依据（精确粘贴；无法判断可留空）`, `${k}-quote`, "", "textarea", false),
      );
      verdict.addEventListener("change", fieldErrors.get(quoteInputs[k]).clear);
      judgments.append(group);
    });
    const rationaleInput = trackField(field(judgments, "综合比较理由", "rationale", "", "textarea"));
    saveButton = submit(
      f,
      "提交独立复核",
      async (data) => {
        assertForm();
        if (unconfirmed) return;
        fieldErrors.forEach(({ clear }) => clear());
        const previousError = f.querySelector(".form-error");
        if (previousError) previousError.textContent = "";
        if (!doc || doc.id !== choice.value) failField(choice, "所选原文尚未读取完成，请稍后再提交。");
        if (
          ResearchUX.documentIdentity(doc).conflict &&
          Object.keys(facetNames).some((k) => data.get(`${k}-verdict`) !== "unknown")
        )
          failField(
            choice,
            "来源标识存在冲突，请先核对材料；当前只能记录“无法判断”，不能提交覆盖或差异判断。",
          );
        const rationale = String(data.get("rationale") || "").trim();
        if (Array.from(rationale).length < 5 || Array.from(rationale).length > 5000)
          failField(rationaleInput, "综合比较理由需为 5–5000 个字符，请说明判断依据。");
        // Freeze the selected version throughout all evidence writes. Changing
        // the dropdown while a request is in flight must not mix two documents.
        const reviewed = doc;
        const facets = {},
          spans = [];
        for (const k of Object.keys(facetNames)) {
          const verdict = data.get(`${k}-verdict`),
            quote = String(data.get(`${k}-quote`));
          let ids = [];
          if (verdict !== "unknown") {
            if (!quote) failField(quoteInputs[k], `${facetNames[k]}需要原文证据。`);
            const index = reviewed.text.indexOf(quote);
            if (index < 0) failField(quoteInputs[k], `${facetNames[k]}的引文与原文不匹配。`);
            if (reviewed.text.indexOf(quote, index + 1) >= 0)
              failField(quoteInputs[k], `${facetNames[k]}的引文出现多次，请增加上下文使位置唯一。`);
            const start = Array.from(reviewed.text.slice(0, index)).length,
              end = start + Array.from(quote).length;
            spans.push({ key: k, content: { document_id: reviewed.id, start, end, quote } });
          }
          facets[k] = { verdict, evidence_ids: ids };
        }
        // Validate the whole form before making the first citation write.
        for (const span of spans) {
          assertForm();
          try {
            const ev = await api(base + "/evidence", { method: "POST", body: JSON.stringify(span.content) });
            facets[span.key].evidence_ids = [ev.id];
          } catch (error) {
            if (!formCurrent()) return;
            throw new Error(
              error.message + " 正式复核尚未发送；部分引文可能已保存。核对原文后可重新提交，相同引文会复用。",
            );
          }
        }
        assertForm();
        const payload = {
          expected_candidate_version: version,
          comparison: { document_id: reviewed.id, facets, rationale },
        };
        try {
          await api(base + `/candidates/${candidateId}/reviews`, {
            method: "POST",
            body: JSON.stringify(payload),
          });
        } catch (error) {
          if (!formCurrent()) return;
          if (
            error.request_not_sent ||
            (error.status &&
              error.status < 500 &&
              error.status !== 408 &&
              !(error.status === 409 && error.code === "candidate_version_conflict"))
          )
            throw error;
          unconfirmed = payload;
          f.querySelectorAll?.("input, select, textarea").forEach((control) => (control.disabled = true));
          saveButton.hidden = true;
          reviewActions.className = "review-actions recovery-pending";
          const query = action("只读核查本次复核", confirmSave, false);
          query.setAttribute("aria-describedby", recoveryStatus.id);
          reviewActions.append(query);
          reportRecovery(
            "保存结果未确认，已暂停重发。本次内容保留在当前窗口；请只读核查。关闭或刷新后，请到候选历史核对，不要重复提交。",
          );
          query.focus();
          showNotice("正式复核结果未确认，请只读核查，不要重复提交。", true);
          return;
        }
        await finishSaved();
      },
      { isCurrent: formCurrent, isReady: () => !unconfirmed, closeOnSuccess: false },
    );
    reviewActions = el("div", undefined, "review-actions");
    const copy = el("div", undefined, "review-action-copy");
    copy.append(el("strong", `逐要素复核 · 候选 V${version}`));
    recoveryStatus = el("p", "提交后保留判断依据与版本历史。", "review-save-status");
    recoveryStatus.id = "review-save-status";
    recoveryStatus.setAttribute("role", "status");
    recoveryStatus.setAttribute("aria-live", "polite");
    recoveryStatus.setAttribute("aria-atomic", "true");
    copy.append(recoveryStatus);
    reviewActions.append(copy, saveButton);
    f.append(reviewActions);
    body.append(f);
  });
}
function download(card) {
  const blob = new Blob([JSON.stringify(card, null, 2)], { type: "application/json;charset=utf-8" }),
    url = URL.createObjectURL(blob),
    a = el("a");
  a.href = url;
  a.download = `research-ledger-${card.candidate.id.slice(0, 8)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showNotice("账本已导出，包含版本、检索日志、证据和判断历史。");
}
$("#logout").addEventListener("click", () => {
  if (typeof clearEvaluationView === "function") clearEvaluationView();
  sessionRevision += 1;
  requestIntents.clear();
  lastActionTrigger = null;
  state.token = "";
  state.actorId = null;
  state.card = null;
  state.project = null;
  if (typeof window !== "undefined") window.updatePendingRequestBadge?.();
  detailRequest += 1;
  document.body.classList.remove("connected");
  $("#identity").textContent = "尚未登录";
  $("#login").hidden = false;
  $("#workspace").hidden = true;
  $("#project").replaceChildren();
  $("#detail").replaceChildren();
  $("#modal").close();
  $("#modal-title").textContent = "";
  $("#modal-body").replaceChildren();
  showNotice("");
});
$("#project").addEventListener("change", async (e) => {
  if (typeof clearEvaluationView === "function") clearEvaluationView();
  state.project = e.target.value;
  if (typeof window !== "undefined") window.updatePendingRequestBadge?.();
  state.card = null;
  state.candidates = [];
  detailRequest += 1;
  $("#modal").close();
  $("#modal-title").textContent = "";
  $("#modal-body").replaceChildren();
  $("#detail").removeAttribute("aria-busy");
  $("#detail").replaceChildren(el("p", "请选择一个候选。", "muted"));
  if (typeof resetWorkspaceProject === "function") resetWorkspaceProject();
  else renderList();
  try {
    await refresh();
  } catch (error) {
    showNotice(error.message, true);
  }
});
$("#new-project").addEventListener("click", () => {
  try {
    projectForm();
  } catch (e) {
    showNotice(e.message, true);
  }
});
$("#new-candidate").addEventListener("click", () => {
  try {
    candidateForm();
  } catch (e) {
    showNotice(e.message, true);
  }
});
$("#refresh").addEventListener("click", () => refresh().catch((e) => showNotice(e.message, true)));
$("#close-modal").addEventListener("click", () => $("#modal").close());
