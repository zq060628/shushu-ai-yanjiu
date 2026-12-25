"use strict";

const catalogSync = LedgerCatalogSync.create();
let workspaceEpoch = 0, workspaceRequest = 0, workspaceLoading = false;
const catalogScope = () => sessionRevision + ":" + workspaceEpoch + ":" + state.project;
state.documents = [];

async function selectProject(projectId, threadId = null) {
  workspaceEpoch++;
  IdeaWorkspace.onView(null);
  ConversationDesk.reset();
  $("#modal").close();
  $("#modal-body").replaceChildren();
  $("#idea-host").replaceChildren();
  $("#idea-setup").replaceChildren();
  showNotice("");
  state.project = projectId;
  state.model = null;
  state.documents = [];
  await refresh({ threadId });
}

async function refresh({ background = false, threadId = null } = {}) {
  const scope = catalogScope(), request = ++workspaceRequest;
  const current = () => scope === catalogScope() && request === workspaceRequest;
  if (!state.project) {
    $("#idea-host").replaceChildren(el("p", "点击左侧“新对话”，开始第一个研究问题。"));
    $("#desk-import").hidden = true;
    return;
  }
  const first = !state.model;
  workspaceLoading = first;
  try {
    const [directory, model] = await Promise.all([
      catalogSync.loadDirectory(api, root(), scope, current),
      background && !first ? state.model : api(root() + "/model-settings"),
    ]);
    if (!current()) return;
    state.documents = directory.items;
    state.model = model;
    if (first) {
      await ConversationDesk.init();
      if (!current()) return;
      if (threadId) IdeaWorkspace.resume(threadId, null);
      else IdeaWorkspace.onView("idea");
    } else {
      ConversationDesk.sync();
      await IdeaWorkspace.refreshMaterials();
      if (current() && !background) renderIdeaAccess();
    }
  } finally {
    if (current()) workspaceLoading = false;
  }
}

function renderIdeaAccess() {
  const project = state.projects.find(p => p.id === state.project);
  if (!project) return;
  renderModelPicker(project);
  const setup = $("#idea-setup");
  setup.hidden = true;
  setup.replaceChildren();
  if (!isProjectReadOnly() && (!state.model?.configured || !project.config.allow_model_egress)) {
    setup.hidden = false;
    setup.append(el("span", !project.config.allow_model_egress
      ? "本课题已关闭模型分析，仍可查询已有资料。" : "可以直接找论文。需要分析时，可在左下角「设置」中连接模型。"));
  }
  for (const send of document.querySelectorAll("[data-idea-submit], .idea-chat-panel [data-send]"))
    ConversationDesk.updateSend(send, send.form.querySelector(":scope > textarea"));
}

$("#help-guide").addEventListener("click", () => {
  modal("使用指南", body => {
    const guide=el("div",undefined,"research-help");
    for (const [title, description] of [
      ["文献检索", "输入研究问题，或用「＋」上传论文。仅需讨论时，以「只讨论」开头。"],
      ["原文对照", "精读论文并生成证据矩阵。点击引文可核对原文、实验条件和指标。"],
      ["研究假设", "选择研究线索生成草稿，比较各项假设的预测和反证条件。"],
      ["先例核查", "初核仅比对所选文献。正式反查前，先采纳问题、保存核心假设并确认检索范围。"],
      ["复核与综述", "另一位成员在「功能选择」中打开「查看候选方向」，提交复核依据。复核通过后，可生成正式综述并下载研究报告。"],
    ]) guide.append(el("h3",title),el("p",description));
    guide.append(el("small","文件保存在当前课题。联网检索会发送检索词，模型分析会发送问题和材料片段。服务商按用量计费。可在「设置」中管理权限。"));
    body.append(guide);
  });
});

const kindNames = {
  paper: "论文",
  technical_report: "技术报告",
  repository: "代码仓库",
  discussion: "讨论线索",
  project_document: "项目文档",
  source_code: "源文件",
  web_page: "网页线索",
  synthetic: "合成材料",
};
function tag(text, type = "") {
  return el("span", text, "badge " + type);
}
let configurationRequest = 0;
async function configurationDialog(title, endpoint, build, loadValue = () => api(endpoint)) {
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    scope = catalogScope(),
    request = ++configurationRequest;
  if (!project || !token) throw new Error("请先验证身份并选择课题。");
  let body, opening;
  modal(title, (target) => {
    body = target;
  });
  opening = modalRevision;
  const current = () =>
    request === configurationRequest &&
    project === state.project &&
    token === state.token &&
    actor === state.actorId &&
    scope === catalogScope() &&
    opening === modalRevision &&
    body.isConnected &&
    $("#modal").open;
  const context = { project, endpoint, current, load: null, notice: "" };
  let readRevision = 0;
  const load = async (notice = "") => {
    if (!current()) return;
    const reading = ++readRevision,
      readCurrent = () => current() && reading === readRevision;
    context.notice = notice;
    const loading = el("p", "正在读取当前课题的保存配置…", "settings-loading");
    loading.setAttribute("role", "status");
    body.replaceChildren(loading);
    body.setAttribute("aria-busy", "true");
    try {
      const value = await loadValue();
      if (!readCurrent()) return;
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("配置记录结构不完整，请重新读取。");
      body.replaceChildren();
      build(body, value, context);
    } catch (error) {
      if (!readCurrent()) return;
      const failure = el("p", "配置读取失败：" + error.message, "settings-feedback");
      failure.setAttribute("role", "alert");
      body.replaceChildren(
        failure,
        action("重新读取配置", () => load(notice)),
      );
    } finally {
      if (readCurrent()) body.removeAttribute("aria-busy");
    }
  };
  context.load = load;
  return load();
}
function configurationSection(parent, title, description) {
  const section = el("section", undefined, "settings-section");
  section.append(el("h3", title), el("p", description, "settings-description"));
  parent.append(section);
  return section;
}
function configurationSummary(parent, title, status, description, notice = "") {
  const summary = el("div", undefined, "settings-summary");
  summary.append(el("strong", title), tag(status), el("p", description));
  if (notice) summary.append(el("p", notice, "settings-feedback"));
  parent.append(summary);
}
function configurationSave(form, label, endpoint, payload, context, onSaved, success) {
  let phase = "editing";
  const fields = el("fieldset", undefined, "settings-fields");
  fields.append(...form.children);
  form.append(fields);
  const bar = el("div", undefined, "settings-savebar"),
    feedback = el("p", "保存配置不会发起检索或模型调用。", "settings-feedback"),
    recovery = action("读取当前状态并重开表单", () => {
      if (context.current() && form.isConnected && phase === "unknown")
        return context.load(
          "已重新读取当前状态。密钥内容不回传，页面无法确认此前写入的具体密钥值；请根据当前状态重新配置。",
        );
    });
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  recovery.hidden = true;
  const save = submit(
    form,
    label,
    async (data) => {
      if (!context.current() || phase === "unknown") return;
      const value = payload(data);
      phase = "saving";
      fields.disabled = true;
      feedback.textContent = form.querySelector("[name=provider]") ? "正在向服务商获取模型列表…" : "正在保存到当前课题…";
      feedback.setAttribute("aria-busy", "true");
      try {
        const result = await api(endpoint, { method: "PUT", body: JSON.stringify(value) });
        if (!context.current() || !form.isConnected) return;
        if (!result || typeof result !== "object" || Array.isArray(result))
          throw new Error("保存响应不完整，尚未确认结果。");
        onSaved(result);
        fields.querySelectorAll('input[type="password"]').forEach((input) => {
          input.value = "";
        });
        phase = "saved";
        feedback.textContent = success;
      } catch (error) {
        if (!context.current() || !form.isConnected) return;
        const unknown =
          !error.request_not_sent && (!error.status || error.status >= 500 || error.status === 408);
        phase = unknown ? "unknown" : "editing";
        feedback.textContent = unknown
          ? "保存结果未确认。输入已锁定，不会自动重发。请先读取当前配置核对；重开会放弃本页未保存输入。密钥值不会回传，已有密钥标记不能确认本次具体写入。"
          : "未保存：" + String(error.message).replace(/[。.!！?？]+$/, "") + "。输入已保留，可修改后重试。";
        recovery.hidden = !unknown;
        feedback.focus({ preventScroll: true });
      } finally {
        if (context.current() && form.isConnected) {
          fields.disabled = phase === "unknown";
          feedback.removeAttribute("aria-busy");
        }
      }
    },
    {
      isCurrent: context.current,
      isReady: () => phase !== "saving" && phase !== "unknown",
      closeOnSuccess: false,
    },
  );
  feedback.tabIndex = -1;
  bar.append(feedback, recovery, save);
  form.append(bar);
  form.classList.add("settings-form");
  return {
    get phase() {
      return phase;
    },
  };
}

function modelConnections(profiles) {
  const unique = new Map();
  for (const item of profiles) if (!unique.has(item.connection)) unique.set(item.connection, item);
  return [...unique.values()];
}

function connectionTitle(item, connections, providers) {
  const name = providers[item.provider] || new URL(item.base_url).hostname;
  const same = connections.filter((row) => row.provider === item.provider);
  return same.length > 1 ? name + " · 密钥 " + (same.findIndex((row) => row.connection === item.connection) + 1) : name;
}

async function refreshModelList(connection) {
  const scope = catalogScope();
  const result = await api(root() + "/model-settings/profiles/" + encodeURIComponent(connection) + "/refresh", {method: "POST"});
  if (scope !== catalogScope()) return;
  state.model = result;
  renderIdeaAccess();
  return result;
}

function renderModelPicker(project) {
  const trigger = $("#idea-host .desk-model");
  if (!trigger || !project) return;
  const model = state.model;
  const list = $("#composer-models");
  const profiles = model?.profiles || [];
  const connections = modelConnections(profiles);
  const current = profiles.find((row) => row.id === model?.active_profile);
  const direct = model?.can_configure && !profiles.length;
  trigger.textContent = model?.name || model?.model || (profiles.length ? "选择模型" : "配置模型");
  trigger.title = direct ? "配置模型" : "切换模型 · " + trigger.textContent +
    (model?.name ? " · " + model.model : "") +
    (current ? " · " + connectionTitle(current, connections, model.providers) : "");
  trigger.setAttribute("aria-label", trigger.title);
  if (direct) trigger.removeAttribute("popovertarget");
  else trigger.setAttribute("popovertarget", "composer-models");
  trigger.onclick = direct ? () => modelSettingsForm().catch((e) => showNotice(e.message, true)) : null;

  const draw = () => {
    const search = el("input");
    search.type = "search";
    search.placeholder = "搜索服务商、模型名或 ID";
    search.setAttribute("aria-label", search.placeholder);
    const results = el("div", undefined, "model-options");
    const filter = () => {
      results.replaceChildren();
      const query = search.value.trim().toLowerCase();
      for (const connection of connections) {
        const title = connectionTitle(connection, connections, model.providers);
        const group = profiles.filter((item) => item.connection === connection.connection &&
          [title, item.name, item.model].some((text) => text?.toLowerCase().includes(query)));
        if (!group.length) continue;
        results.append(el("small", title, "model-group"));
        for (const item of group) {
          const option = action("", async () => {
            list.hidePopover();
            if (item === current) return;
            const scope = catalogScope();
            trigger.disabled = true;
            renderIdeaAccess();
            try {
              const result = await api(root() + "/model-settings/profiles/" + encodeURIComponent(item.id), {method: "PUT"});
              if (scope === catalogScope()) state.model = result;
            } finally {
              trigger.disabled = false;
              if (scope === catalogScope()) renderIdeaAccess();
            }
          });
          const label = el("span", item.name || item.model);
          if (item.name) label.append(el("small", item.model));
          option.append(label);
          option.setAttribute("aria-pressed", String(item === current));
          option.title = title + " · " + item.model;
          results.append(option);
        }
      }
      if (!results.childElementCount) results.append(el("small", query ? "没有匹配的对话模型" : trigger.textContent, "model-group"));
    };
    search.oninput = filter;
    search.onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        if (!event.isComposing) results.querySelector("button")?.click();
      }
    };
    list.replaceChildren();
    if (profiles.length > 5) list.append(search);
    list.append(results);
    filter();
    const manage = action(model?.can_configure ? "服务商与 API Key" : "查看模型设置", () => {
      list.hidePopover();
      return modelSettingsForm();
    });
    manage.className = "manage-models";
    list.append(manage);
    results.querySelector('[aria-pressed="true"]')?.scrollIntoView({block:"nearest"});
  };
  list.ontoggle = async (event) => {
    if (event.newState !== "open") return;
    draw();
    if (current?.provider && !current.cached && !list.dataset.checked) {
      list.dataset.checked = "true";
      const hint = el("small", "正在获取官方模型列表…");
      list.prepend(hint);
      try { await refreshModelList(current.connection); }
      catch (error) { hint.textContent = error.message; }
    }
  };
  if (list.matches(":popover-open")) draw();
}

async function modelSettingsForm(initialPanel = "model") {
  if (!state.project) throw new Error("请先创建课题。");
  const projectId = state.project,
    endpoint = root() + "/model-settings",
    policyEndpoint = root() + "/policy";
  return configurationDialog(
    "设置",
    endpoint,
    (body, loaded, context) => {
      const { value, project } = loaded;
      if (!project || project.id !== projectId || typeof value?.can_configure !== "boolean")
        throw new Error("课题配置范围不完整，请重新读取。");
      const wrapper = el("div", undefined, "settings-editor model-editor");
      const tabs = el("div", undefined, "model-tabs");
      tabs.setAttribute("role", "group");
      tabs.setAttribute("aria-label", "设置类别");
      wrapper.append(tabs);
      body.append(wrapper);
      const connection = configurationSection(wrapper, "模型",
        value.shared ? "同一所有者的独立课题共用这些配置。切换后，新消息使用所选模型。"
          : "这些配置只用于当前课题。");
      const permissions = configurationSection(wrapper, "课题权限",
        "「" + project.name + "」的对话、查证和调研共用以下权限。");
      const modelTab = action("模型", () => selectPanel(false));
      const policyTab = action("课题权限", () => selectPanel(true));
      function selectPanel(policy) {
        connection.hidden = policy;
        permissions.hidden = !policy;
        modelTab.setAttribute("aria-pressed", String(!policy));
        policyTab.setAttribute("aria-pressed", String(policy));
      }
      tabs.append(modelTab, policyTab);
      selectPanel(initialPanel === "permissions");
      if (context.notice) tabs.after(el("p", context.notice, "settings-feedback"));
      if (value.can_configure) {
        const profiles = value.profiles;
        const saved = modelConnections(profiles);
        const current = profiles.find((item) => item.id === value.active_profile);
        const form = el("form");
        const provider = selectField(form, "服务商", "provider", value.providers, current?.provider || "deepseek");
        const key = field(form, "API Key", "api_key", "", "password");
        const label = form.querySelector('label[for="f-api_key"]');
        provider.onchange = () => { key.value = ""; key.focus(); };
        key.placeholder = "粘贴对应服务商的 API Key";
        key.autocomplete = "new-password";
        key.maxLength = 2000;
        $("#modal").addEventListener("close", () => { key.value = ""; }, {once: true});
        const cancel = action("取消更换", () => {
          delete form.dataset.profile;
          label.textContent = "API Key";
          provider.disabled = false;
          key.value = "";
          cancel.hidden = true;
        });
        cancel.hidden = true;
        const message = el("p", "", "settings-feedback");
        message.setAttribute("role", "status");
        for (const item of saved) {
          const active = value.active_profile?.split(":")[0] === item.connection;
          const title = connectionTitle(item, saved, value.providers);
          const row = el("div", undefined, "model-account");
          const count = profiles.filter((p) => p.connection === item.connection).length;
          row.append(el("strong", title), el("small", (active ? "使用中 · " : "") + count + " 个模型"));
          if (item.provider) row.append(action("刷新", async () => {
            message.textContent = "正在获取 " + title + " 模型列表…";
            try {
              const result = await refreshModelList(item.connection);
              if (!context.current() || !result) return;
              const total = result.profiles.filter((p) => p.connection === item.connection).length;
              row.querySelector("small").textContent = (active ? "使用中 · " : "") + total + " 个模型";
              message.textContent = "已更新 " + title + " 的模型列表。";
            } catch (error) { if (context.current()) message.textContent = error.message; }
          }), action("更换", () => {
            form.dataset.profile = active && current ? current.id : item.id;
            provider.value = item.provider;
            provider.disabled = true;
            label.textContent = "更换并使用 " + title + " API Key";
            cancel.hidden = false;
            key.value = "";
            key.focus();
          }));
          if (!active) row.append(action("移除", async () => {
            if (!confirm("从所有共用此配置的课题移除「" + title + "」？")) return;
            const result = await api(endpoint + "/profiles/" + encodeURIComponent(item.id), {method: "DELETE"});
            if (!context.current()) return;
            state.model = result;
            renderIdeaAccess();
            await context.load("已移除此密钥。");
          }));
          connection.append(row);
        }
        form.append(cancel, el("p", "保存前仅向所选服务商查询模型列表，不发送对话或论文。密钥只保存在服务端。", "field-help"));
        connection.append(message, form);
        configurationSave(
          form,
          "保存并获取模型",
          endpoint,
          (data) => ({provider: provider.value, api_key: data.get("api_key"), profile_id: form.dataset.profile}),
          context,
          (result) => {
            state.model = result;
            renderIdeaAccess();
            const trigger = $("#idea-host .desk-model");
            if (trigger?.getClientRects().length) {
              $("#modal").close();
              trigger.click();
            } else context.load("已获取模型列表，当前使用 " + (result.name || result.model) + "。");
          },
          "密钥和模型列表已保存。",
        );
      } else connection.append(el("p", "当前模型为 " + (value.model || "未配置") + "。由课题所有者设置。"));
      if (!value.can_configure) {
        permissions.append(
          el(
            "p",
            "外部检索：" +
              (project.config.allow_external_queries ? "已允许" : "未开启") +
              "；模型资料外发：" +
              (project.config.allow_model_egress ? "已允许" : "未开启") +
              "。由课题所有者修改。",
          ),
        );
        return;
      }
      const form = el("form");
      check(
        form,
        "允许联网检索和获取公开全文，检索词会发送给外部服务",
        "external",
        project.config.allow_external_queries,
      );
      check(
        form,
        "允许模型接收提问、研究条件和材料片段",
        "model_egress",
        project.config.allow_model_egress,
      );
      permissions.append(form);
      configurationSave(
        form,
        "保存资料权限",
        policyEndpoint,
        (data) => ({
          name: project.name,
          description: project.config.description || "",
          allow_external_queries: data.has("external"),
          allow_model_egress: data.has("model_egress"),
        }),
        context,
        (result) => {
          if (result.id !== projectId) throw new Error("权限返回记录不属于当前课题。");
          state.projects = state.projects.map((p) => (p.id === result.id ? {...p, ...result} : p));
          renderIdeaAccess();
        },
        "已保存该课题的权限。",
      );
    },
    async () => {
      const [value, projects] = await Promise.all([api(endpoint), api("/api/projects")]);
      return { value, project: projects.find((p) => p.id === projectId) };
    },
  );
}
async function sourceSettingsForm() {
  if (!state.project) throw new Error("请先建立课题。");
  const endpoint = root() + "/source-settings";
  return configurationDialog("检索服务接入", endpoint, (body, status, context) => {
    if (typeof status.can_configure !== "boolean" || !status.has_key || !status.sources)
      throw new Error("检索配置记录不完整，请重新读取。");
    const wrapper = el("div", undefined, "settings-editor");
    body.append(wrapper);
    configurationSummary(
      wrapper,
      "当前课题检索服务",
      "保存配置状态 · 未做联网测试",
      "匿名检索可能限流。连接测试、分页和材料缺口可在每轮运行记录中查看。",
      context.notice,
    );
    const form = el("form"),
      inputs = {},
      cards = el("div", undefined, "settings-source-grid");
    const entries = [
      ["openalex_api_key", "OpenAlex", "论文元数据与引用关系", "可匿名使用，覆盖受服务限制"],
      ["semantic_scholar_api_key", "Semantic Scholar", "论文与已有工作线索", "可匿名使用，覆盖受服务限制"],
      ["github_token", "GitHub", "仓库、Issue、Release 与活跃度", "可匿名使用，覆盖受服务限制"],
      ["brave_api_key", "Brave 网页搜索", "公开技术文章与项目文档", "需要服务密钥"],
    ];
    entries.forEach(([name, title, purpose, anonymous]) => {
      const card = el("section", undefined, "settings-source-card");
      card.append(
        el("h3", title),
        tag(status.has_key[name] ? "已有密钥 · 未测试" : "未配置密钥"),
        el("p", purpose),
        el("p", anonymous, "field-help"),
      );
      if (status.can_configure) {
        const input = field(card, title + " 密钥 · 留空保留", name, "", "password", false);
        input.autocomplete = "new-password";
        input.placeholder = "留空保留现有配置";
        inputs[name] = input;
        const clear = check(card, "清除此课题的 " + title + " 密钥", "clear_" + name);
        clear.parentElement.hidden = !status.has_key[name];
      }
      cards.append(card);
    });
    form.append(
      cards,
      el(
        "p",
        "arXiv 无需密钥；本地已保存材料不需联网。外部检索是否允许，由课题资料权限控制。",
        "settings-description",
      ),
    );
    wrapper.append(form);
    if (!status.can_configure) {
      wrapper.append(
        el("p", "仅课题所有者可修改检索密钥。当前页面仅显示保存状态，不显示密钥内容。", "settings-feedback"),
      );
      return;
    }
    configurationSave(
      form,
      "保存检索配置",
      endpoint,
      (data) => {
        const payload = {};
        Object.entries(inputs).forEach(([name]) => {
          if (data.has("clear_" + name)) payload[name] = "";
          else if (String(data.get(name) || "").trim()) payload[name] = String(data.get(name)).trim();
        });
        return payload;
      },
      context,
      (result) => {
        if (!result.has_key || !result.sources) throw new Error("检索配置保存响应不完整。");
        status.has_key = result.has_key;
        cards.querySelectorAll(".settings-source-card").forEach((card, index) => {
          const name = entries[index][0];
          card.querySelector(".badge").textContent = result.has_key[name]
            ? "已有密钥 · 未测试"
            : "未配置密钥";
          const clear = card.querySelector('input[type="checkbox"]');
          clear.checked = false;
          clear.parentElement.hidden = !result.has_key[name];
        });
        Object.values(inputs).forEach((input) => {
          input.value = "";
        });
      },
      "检索配置已保存，未发起联网测试。下一轮任务读取新配置，密钥输入已清空。",
    );
  });
}
