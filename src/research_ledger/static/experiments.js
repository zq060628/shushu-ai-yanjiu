"use strict";
function researchDownloadContext({ candidate = null, investigation = null } = {}) {
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch,
    candidateId = candidate?.id,
    candidateVersion = candidate?.version,
    candidateProject = candidate?.project_id,
    selection = candidate ? candidateReadContext()?.requestNumber : null,
    investigationId = investigation?.id,
    investigationProject = investigation?.project_id;
  return () => {
    if (
      !project ||
      !token ||
      !actor ||
      state.project !== project ||
      state.token !== token ||
      state.actorId !== actor ||
      sessionRevision !== session ||
      workspaceEpoch !== epoch
    )
      return false;
    if (candidate) {
      const read = candidateReadContext();
      if (
        candidateProject !== project ||
        state.card?.candidate.id !== candidateId ||
        state.card.candidate.project_id !== project ||
        state.card.candidate.version !== candidateVersion ||
        !Number.isInteger(selection) ||
        !read ||
        read.status !== "ready" ||
        read.id !== candidateId ||
        read.requestNumber !== selection
      )
        return false;
    }
    if (
      investigation &&
      (investigationProject !== project ||
        state.job?.id !== investigationId ||
        state.job.project_id !== project)
    )
      return false;
    return true;
  };
}
async function downloadResearchFile(card, path, filename, message) {
  const current = researchDownloadContext({ candidate: card.candidate });
  if (!current()) return false;
  let blob;
  try {
    blob = await api(path, {}, "blob");
    if (!current()) return false;
  } catch (error) {
    if (current()) throw error;
    return false;
  }
  const url = URL.createObjectURL(blob),
    a = el("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showNotice(message);
  return true;
}
async function downloadDirectionCard(card) {
  const c = card.candidate;
  return downloadResearchFile(
    card,
    `/api/projects/${c.project_id}/candidates/${c.id}/export`,
    `research-direction-${c.id.slice(0, 8)}.md`,
    "方向卡已按服务器保存内容生成（Markdown），请查看浏览器下载记录，并核对文件中的候选版本、检索范围与待验证条件。",
  );
}
async function downloadResearchHandoff(card) {
  const c = card.candidate;
  return downloadResearchFile(
    card,
    `/api/projects/${c.project_id}/candidates/${c.id}/handoff?expected_version=${c.version}`,
    `research-${c.id.slice(0, 8)}-v${c.version}.zip`,
    "科研交接包已生成并发起下载，请查看浏览器下载记录。包含实验清单、关联调研历史、已入账试跑记录、原文及校验清单；另附空白结果模板。导出不会执行实验。",
  );
}
async function downloadInvestigation(job) {
  if (!job) throw new Error("请先运行一轮调研。");
  const project = job.project_id,
    id = job.id,
    current = researchDownloadContext({ investigation: job });
  if (!current()) return false;
  try {
    const value = await api(`/api/projects/${project}/discoveries/${id}`);
    if (!current()) return false;
    if (value.id !== id || value.project_id !== project)
      throw new Error("返回的调研报告不属于本次选择，已停止导出。请重新读取原任务。");
    downloadObject(value, "research-discovery-" + id.slice(0, 8) + ".json");
    return true;
  } catch (error) {
    if (current()) throw error;
    return false;
  }
}

const resourceDimensions = {
  ram_gib: "主机内存（GiB）",
  gpu_memory_gib: "显存总量（GiB）",
  disk_gib: "磁盘空间（GiB）",
  runtime_hours: "总运行时间（小时）",
  cost_usd: "实验费用（美元）",
};
const resourceStatuses = { unknown: "待确认", exceeds: "超出上限", within_estimate: "估算内可容纳" };
const inferenceLabels = {
  unit: "独立样本与配对单位",
  estimand: "主要比较量与预期方向",
  reference_labels: "参考答案或人工标注如何取得",
  isolation: "如何隔离实验变量",
  uncertainty: "不确定性与统计方法",
  support_rule: "什么结果支持假设",
  refute_rule: "什么结果反对假设",
  inconclusive_rule: "什么结果只能保持不确定",
  sample_size_basis: "样本量依据与适用边界",
};
errors.dataset_access_evidence_invalid = "数据访问依据须引用本课题论文或报告中的原文，请检查来源与引文。";
errors.dataset_source_evidence_invalid = "链接出处与当前材料或方案不一致，请重新查找并选取。";

function experimentDatasetSources({ box, controls, candidate, prefix, current }) {
  const version = candidate.version,
    panel = el("details", undefined, "dataset-source-lookup"),
    summary = el("summary", "从课题材料查找链接"),
    query = field(panel, "数据集名称或关键词", prefix + "source_query", "", "text", false),
    status = el("p", "查询已导入的文字，不调用模型。", "muted"),
    results = el("div", undefined, "dataset-source-results");
  query.maxLength = 120;
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  panel.insertBefore(summary, panel.children[0]);
  let requestNumber = 0,
    selected = null;
  const active = () => current() && box.isConnected && state.card?.candidate.version === version;
  const lookup = async () => {
    if (!active()) return;
    const value = (query.value || controls.name.value).trim(),
      name = controls.name.value,
      request = ++requestNumber;
    if (value.length < 2 || value.length > 120) {
      status.textContent = "请输入2至120个字符；可使用数据集简称。";
      return;
    }
    results.replaceChildren();
    status.textContent = "正在查找材料中的链接…";
    status.setAttribute("aria-busy", "true");
    const valid = () =>
      active() &&
      request === requestNumber &&
      controls.name.value === name &&
      (query.value || controls.name.value).trim() === value;
    try {
      const response = await api(
        `/api/projects/${candidate.project_id}/candidates/${candidate.id}/dataset-sources?expected_version=${version}&q=${encodeURIComponent(value)}`,
      );
      if (!valid()) return;
      if (
        response.project_id !== candidate.project_id ||
        response.candidate_id !== candidate.id ||
        response.candidate_version !== version ||
        response.query !== value
      )
        throw new Error("返回的链接不属于当前查询，请重新查找。");
      const scope = response.scope,
        partial =
          scope.document_limit_reached || scope.documents_with_omitted_text || scope.result_limit_reached;
      status.textContent = `${response.entries.length}条链接 · 已查看${scope.documents_examined}份匹配材料${partial ? " · 显示部分结果，可缩小关键词" : ""}`;
      if (!response.entries.length) {
        results.append(el("p", "当前文字范围内未找到邻近链接。可换用英文名称或简称，或导入数据集说明。"));
        for (const passage of response.passages || []) {
          const note = el("details");
          note.append(el("summary", passage.title), el("blockquote", passage.quote));
          results.append(note);
        }
      }
      for (const entry of response.entries) {
        const item = el("div", undefined, "dataset-source-result"),
          context = el("details");
        context.append(el("summary", "查看链接附近原文"), el("blockquote", entry.context_quote));
        const kind =
          {
            paper: "论文",
            technical_report: "技术报告",
            repository: "代码仓库",
            discussion: "公开讨论",
            project_document: "项目文档",
            web_page: "网页",
            source_code: "源码",
            synthetic: "合成材料",
          }[entry.document_kind] || "材料";
        item.append(
          el("strong", entry.title),
          el("p", kind + " · 链接线索", "muted"),
          el("p", entry.url, "dataset-source-url"),
          context,
        );
        item.append(
          action("填入此链接", () => {
            if (!valid() || !results.contains(item)) return;
            controls.source_url.value = entry.url;
            selected = {
              document_id: entry.document_id,
              parse_hash: entry.parse_hash,
              start: entry.start,
              end: entry.end,
              url: entry.url,
            };
            status.textContent = "链接已填入草稿；保存修订后记录出处。访问状态保持原值。";
            controls.source_url.focus();
          }),
        );
        results.append(item);
      }
    } catch (error) {
      if (valid()) status.textContent = error.message + " 草稿保持，可重新查找。";
    } finally {
      if (request === requestNumber) status.setAttribute("aria-busy", "false");
    }
  };
  query.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      lookup();
    }
  });
  panel.append(action("查找链接", lookup), status, results);
  box.append(panel);
  return () => (selected && selected.url === controls.source_url.value ? selected : null);
}

function renderSelectedDatasetSources(node, records, documents) {
  if (!records?.length) return;
  const box = el("details"),
    byId = new Map((documents || []).map((doc) => [doc.id, doc]));
  box.append(el("summary", `成员选取的链接出处 · ${records.length}项`));
  for (const record of records) {
    const item = el("div", undefined, "dataset-source-result");
    item.append(
      el("strong", record.name),
      el("p", byId.get(record.document_id)?.content.title || record.document_id),
      el("p", record.quote, "dataset-source-url"),
      el(
        "p",
        `字符 [${record.start}, ${record.end}) · ${record.status === "current" ? "出处位置一致" : "材料版本已变化，待核对"}`,
        "muted",
      ),
    );
    box.append(item);
  }
  node.append(box);
}

function renderResourceAssessment(node, assessment) {
  if (!assessment) return;
  section("设备与预算核对", node);
  node.append(
    tag(
      resourceStatuses[assessment.status],
      assessment.status === "within_estimate" ? "positive" : "warning",
    ),
  );
  node.append(
    makeTable(
      ["资源", "预计需求", "可用上限", "核对结果"],
      assessment.rows.map((r) => [
        resourceDimensions[r.dimension],
        String(r.required ?? "待补充"),
        String(r.available ?? "待确认"),
        resourceStatuses[r.status],
      ]),
    ),
  );
  if (assessment.runtime_cap_exceeded)
    node.append(el("p", "预计总运行时间超过方案的停止时间上限。", "form-error"));
  node.append(
    el("p", "需求估算依据：" + (assessment.estimate_basis || "尚未填写")),
    el("p", "可用资源依据：" + (assessment.availability_basis || "尚未填写")),
  );
  node.append(
    el(
      "p",
      "按成员填报的数字核对；尚未经实测或独立核验。请把预处理、索引构建、基线和全部重复运行计入总量；多卡显存仍需检查单卡装载和并行条件。",
      "muted",
    ),
  );
}

function experimentFieldTarget(key) {
  if (typeof key !== "string") return null;
  const direct = {
    experiment_plan: [1, null],
    hypothesis: [1, "hypothesis"],
    minimum_experiment: [1, "minimum_experiment"],
    datasets: [2, null],
    baselines: [3, "baselines"],
    intervention: [3, "intervention"],
    controlled_variables: [3, "controlled_variables"],
    metrics: [4, null],
    repeats: [4, "repeats"],
    seed_policy: [4, "seed_policy"],
    hardware: [5, "hardware"],
    resource_reason: [5, "resource_reason"],
    max_runtime_hours: [5, "max_runtime_hours"],
    reason: [8, "reason"],
    steps: [6, "steps"],
    stop_rule: [6, "stop_rule"],
    hypothesis_failure_condition: [6, "hypothesis_failure_condition"],
    resource_fit_unknown: [5, null],
    resource_fit_exceeds_constraints: [5, null],
    resource_budget_exceeds: [5, null],
    novelty_and_effectiveness_refutation_not_separated: [6, "hypothesis_failure_condition"],
    experiment_outcomes_not_separated: [7, "inference_support_rule"],
  };
  if (Object.hasOwn(direct, key)) return { section: direct[key][0], field: direct[key][1] };
  if (key === "resource_budget_unknown") return { section: 5, field: null, resource: true };
  if (key === "dataset_access_unverified") return { section: 2, field: null, access: true };
  if (key.startsWith("inference.") && Object.hasOwn(inferenceLabels, key.slice(10)))
    return { section: 7, field: "inference_" + key.slice(10) };
  const item = key.match(/^(datasets|metrics)\[(0|[1-9]\d*)\]\.([a-z_]+)$/);
  if (item) {
    const dataset = item[1] === "datasets",
      index = Number(item[2]);
    if (index >= (dataset ? 4 : 6)) return null;
    const fields = dataset
      ? {
          name: "name",
          source_url: "source_url",
          valid_source_url: "source_url",
          split: "split",
          sampling: "sampling",
          sample_size: "sample_size",
          access_evidence: "document",
          access_document_id: "document",
          access_quote: "quote",
        }
      : { name: "name", definition: "definition", decision_rule: "decision_rule" };
    return Object.hasOwn(fields, item[3])
      ? { section: dataset ? 2 : 4, field: (dataset ? "dataset" : "metric") + index + fields[item[3]] }
      : null;
  }
  const list = key.match(/^(baselines|controlled_variables|steps)\[(0|[1-9]\d*)\]$/);
  if (list && Number(list[2]) < { baselines: 6, controlled_variables: 8, steps: 12 }[list[1]])
    return { section: list[1] === "steps" ? 6 : 3, field: list[1] };
  return null;
}
function experimentFieldEditor(card) {
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    revision = sessionRevision,
    epoch = workspaceEpoch,
    version = card.candidate.version;
  return (key) => {
    if (
      !experimentFieldTarget(key) ||
      state.project !== project ||
      state.token !== token ||
      state.actorId !== actor ||
      sessionRevision !== revision ||
      workspaceEpoch !== epoch ||
      state.card !== card ||
      card.candidate.project_id !== project ||
      card.candidate.version !== version ||
      card.can_record_pilot !== true ||
      card.candidate.lifecycle !== "active" ||
      state.view !== "opportunities" ||
      state.detailTab !== "experiment"
    )
      return;
    return experimentForm(card, { focusField: key });
  };
}

function experimentPrerequisites(value, original = []) {
  const text = String(value ?? "");
  const normalized = (value) => value.replace(/\r\n?/g, "\n").trim();
  if (normalized(text) === normalized(original.join("\n"))) return [...original];
  const lines = text
    .split(/\r\n?|\n/)
    .map((value) => value.trim())
    .filter(Boolean);
  return lines.length <= 12
    ? lines
    : [...lines.slice(0, 11), "其余待确认条件（逐项保留）：\n" + lines.slice(11).join("\n")];
}
function experimentForm(card, { focusField = "" } = {}) {
  if (!requireProjectWrite()) return;
  const c = card.candidate,
    plan = c.content.experiment_plan || {},
    expectedVersion = c.version;
  const projectRoot = root();
  const project = state.project,
    token = state.token,
    actor = state.actorId,
    revision = sessionRevision,
    epoch = workspaceEpoch;
  const contextCurrent = () =>
    project === state.project &&
    token === state.token &&
    actor === state.actorId &&
    revision === sessionRevision &&
    epoch === workspaceEpoch &&
    state.card?.candidate.id === c.id;
  let locateField = null,
    initializeStep = null;
  modal("修订实验方案 · V" + c.version, (body) => {
    const form = el("form", undefined, "experiment-editor");
    form.noValidate = true;
    body.append(form);
    const editorRevision = modalRevision;
    const current = () => contextCurrent() && modalRevision === editorRevision;
    const formCurrent = () =>
      current() &&
      state.card?.candidate.version === expectedVersion &&
      $("#modal").open &&
      form.isConnected &&
      body.contains(form);
    form.append(el("p", "每次填写一步，上一页内容保留。最后统一保存；未确定的字段可以留空。", "muted"));
    const layout = el("div", undefined, "experiment-layout"),
      navigation = el("nav", undefined, "experiment-navigation"),
      fields = el("div", undefined, "experiment-fields"),
      jump = el("select"),
      jumpLabel = el("label", "切换步骤"),
      sections = [];
    let activeStep = 0,
      saving = false,
      unconfirmed = null,
      syncStepActions = () => {};
    const editable = () => formCurrent() && !saving && !unconfirmed;
    navigation.setAttribute("aria-label", "实验方案章节");
    jump.id = "experiment-section";
    jumpLabel.htmlFor = jump.id;
    navigation.append(el("strong", "实验方案"), jumpLabel, jump);
    layout.append(navigation, fields);
    form.append(layout);
    const navigate = (section, focus = true) => {
      if (!formCurrent() || saving || unconfirmed) return;
      const index = sections.findIndex((item) => item.box === section);
      if (index < 0) return;
      activeStep = index;
      jump.value = section.id;
      for (const item of sections) {
        item.box.hidden = item.box !== section;
        item.button.setAttribute("aria-current", item.box === section ? "step" : "false");
      }
      fields.scrollTop = 0;
      body.scrollTop = 0;
      $("#modal").scrollTop = 0;
      syncStepActions();
      if (focus) section.focus({ preventScroll: true });
    };
    jump.addEventListener("change", () => {
      const section = sections.find((item) => item.box.id === jump.value);
      if (section) navigate(section.box);
    });
    const group = (title) => {
      const box = el("fieldset", undefined, "experiment-section");
      box.id = `experiment-section-${sections.length + 1}`;
      box.tabIndex = -1;
      box.hidden = sections.length > 0;
      box.append(el("legend", title));
      const button = action(title, () => navigate(box));
      button.setAttribute("aria-controls", box.id);
      button.setAttribute("aria-current", sections.length ? "false" : "step");
      const option = el("option", title);
      option.value = box.id;
      jump.append(option);
      navigation.append(button);
      sections.push({ box, button });
      fields.append(box);
      return box;
    };
    const input = (box, label, name, value = "", type = "textarea") =>
      field(box, label, name, value ?? "", type, false);
    const numeric = (box, label, name, value, min = 0, step = "any") => {
      const i = input(box, label, name, value, "number");
      i.min = min;
      i.step = step;
      return i;
    };
    const a = group("1 · 假设与最小实验");
    input(a, "可验证假设", "hypothesis", c.content.hypothesis);
    input(a, "最小验证实验", "minimum_experiment", c.content.minimum_experiment);
    const datasets = group("2 · 数据与访问依据");
    datasets.append(
      el("p", "先导入材料即可选择来源；附上原文仅能证明引用存在，仍需核实访问条件和许可。", "muted"),
    );
    const datasetRows = [],
      metricRows = [];
    let datasetCounter = 0,
      metricCounter = 0;
    const addDataset = (d = {}) => {
      if (datasetRows.filter((r) => r.box.isConnected).length >= 4) throw new Error("最多保留 4 个数据集。");
      const prefix = "dataset" + datasetCounter++,
        box = el("fieldset");
      box.append(el("legend", "数据集"));
      datasets.insertBefore(box, addDatasetButton);
      const controls = {};
      for (const [key, label] of Object.entries({
        name: "数据集名称",
        source_url: "来源或下载链接",
        split: "训练、验证与测试划分",
        sampling: "抽样方法",
      }))
        controls[key] = input(
          box,
          label,
          prefix + key,
          d[key],
          key === "name" || key === "source_url" ? "text" : "textarea",
        );
      controls.sample_size = numeric(box, "样本数量", prefix + "sample_size", d.sample_size, 1, "1");
      controls.access = selectField(
        box,
        "数据访问状态",
        prefix + "access",
        {
          unverified: "尚未确认可用",
          user_provided: "成员声明已提供",
          verified_in_sources: "已附论文或报告原文依据",
        },
        d.access || "unverified",
      );
      const docs = { "": "请选择已导入的来源" };
      (state.documents || [])
        .filter((doc) => ["paper", "technical_report"].includes(doc.content.kind))
        .forEach((doc) => {
          docs[doc.id] = doc.content.title;
        });
      if (d.access_document_id && !docs[d.access_document_id])
        docs[d.access_document_id] = "原有来源 · " + d.access_document_id;
      controls.access_document_id = selectField(
        box,
        "数据访问依据来源",
        prefix + "document",
        docs,
        d.access_document_id || "",
      );
      controls.access_quote = input(box, "访问依据原文（逐字引用）", prefix + "quote", d.access_quote);
      const sourceSelection = experimentDatasetSources({
        box,
        controls,
        candidate: c,
        prefix,
        current: editable,
      });
      box.append(
        action("移除此数据集", () => {
          if (editable()) box.remove();
        }),
      );
      datasetRows.push({ box, controls, sourceSelection });
    };
    const addDatasetButton = action("添加数据集", () => {
      if (editable()) addDataset();
    });
    datasets.append(addDatasetButton);
    (plan.datasets || []).forEach(addDataset);
    const b = group("3 · 基线与控制条件");
    input(b, "对照基线（每行一项）", "baselines", (plan.baselines || []).join("\n"));
    input(b, "只改变什么", "intervention", plan.intervention);
    input(
      b,
      "保持一致的条件（每行一项）",
      "controlled_variables",
      (plan.controlled_variables || []).join("\n"),
    );
    const metrics = group("4 · 指标与重复运行");
    const addMetric = (m = {}) => {
      if (metricRows.filter((r) => r.box.isConnected).length >= 6) throw new Error("最多保留 6 项指标。");
      const prefix = "metric" + metricCounter++,
        box = el("fieldset"),
        controls = {};
      box.append(el("legend", "评价指标"));
      metrics.insertBefore(box, addMetricButton);
      for (const [key, label] of Object.entries({
        name: "指标名称",
        definition: "指标定义与计算方式",
        decision_rule: "判定规则与阈值",
      }))
        controls[key] = input(box, label, prefix + key, m[key], key === "name" ? "text" : "textarea");
      controls.direction = selectField(
        box,
        "指标方向",
        prefix + "direction",
        { higher: "越高越好", lower: "越低越好", target: "达到指定目标" },
        m.direction || "higher",
      );
      box.append(
        action("移除此指标", () => {
          if (editable()) box.remove();
        }),
      );
      metricRows.push({ box, controls });
    };
    const addMetricButton = action("添加评价指标", () => {
      if (editable()) addMetric();
    });
    metrics.append(addMetricButton);
    (plan.metrics || []).forEach(addMetric);
    numeric(metrics, "重复次数", "repeats", plan.repeats, 1, "1");
    input(metrics, "随机种子与重复策略", "seed_policy", plan.seed_policy);
    const resources = group("5 · 设备、时间与费用");
    input(resources, "设备与运行环境", "hardware", plan.hardware);
    input(resources, "资源匹配说明", "resource_reason", plan.resource_reason);
    numeric(resources, "方案总运行时间上限（小时）", "max_runtime_hours", plan.max_runtime_hours, 0.001);
    resources.append(
      el("p", "空白表示未知；确实不使用的资源填 0。需求应覆盖整个实验及全部重复次数。", "muted"),
    );
    const budget = c.content.experiment_resources?.budget || {};
    for (const [key, label] of Object.entries(resourceDimensions)) {
      const row = el("div", undefined, "resource-input-row");
      resources.append(row);
      numeric(row, label + " · 预计需求", key + "_required", budget[key]?.required);
      numeric(row, label + " · 可用上限", key + "_available", budget[key]?.available);
    }
    input(resources, "需求估算依据（测算方法、参考来源与余量）", "estimate_basis", budget.estimate_basis);
    input(resources, "可用资源依据（设备配置、配额或预算）", "availability_basis", budget.availability_basis);
    const steps = group("6 · 执行步骤与失败判据");
    input(steps, "执行步骤（每行一步）", "steps", (plan.steps || []).join("\n"));
    input(steps, "何时停止试验", "stop_rule", plan.stop_rule);
    input(steps, "哪些实验结果会否定假设", "hypothesis_failure_condition", plan.hypothesis_failure_condition);
    input(
      steps,
      "尚待解决的前置条件（每行一项）",
      "unresolved_prerequisites",
      (plan.unresolved_prerequisites || []).join("\n"),
    );
    const inference = group("7 · 结果究竟能说明什么");
    inference.append(
      el(
        "p",
        "明确比较对象、独立样本与参考标签，记录支持、反对或不确定三种结果。重复调用归入同一样本。",
        "muted",
      ),
    );
    for (const [key, label] of Object.entries(inferenceLabels))
      input(inference, label, "inference_" + key, plan.inference?.[key]);
    const reason = field(group("8 · 修改说明"), "本次修改原因", "reason", "", "textarea", true);
    reason.minLength = 5;
    reason.maxLength = 2000;
    const actions = el("div", undefined, "experiment-actions"),
      copy = el("div", undefined, "experiment-action-copy"),
      stepLabel = el("strong"),
      status = el("p", "可分次保存。空白仍表示未知；保存不会执行实验。", "experiment-save-status");
    status.id = "experiment-save-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    stepLabel.setAttribute("aria-live", "polite");
    copy.append(stepLabel, status);
    actions.append(copy);
    const validateControls = (controls) => {
      const invalid = [...controls].find((control) => control.checkValidity?.() === false);
      if (!invalid) return true;
      const section = sections.find((item) => item.box.contains(invalid));
      if (section) navigate(section.box);
      invalid.focus({ preventScroll: true });
      invalid.reportValidity?.();
      return false;
    };
    const advanceStep = () => {
      if (!formCurrent() || saving || unconfirmed || activeStep >= sections.length - 1) return;
      if (validateControls(sections[activeStep].box.querySelectorAll("input, select, textarea")))
        navigate(sections[activeStep + 1].box);
    };
    const stepControls = el("div", undefined, "experiment-step-controls"),
      previous = action("上一步", () => navigate(sections[activeStep - 1]?.box)),
      toSave = action("前往保存", () => navigate(sections[sections.length - 1].box)),
      next = action("下一步", advanceStep, false);
    const finishSaved = async () => {
      if (!formCurrent()) return;
      $("#modal").close();
      showNotice("实验方案已保存，正在读取新版本，无需重复保存。");
      try {
        await refresh();
        if (current()) await loadCard(c.id);
      } catch {
        if (current()) {
          showNotice("实验方案已保存，但页面更新失败。可重新读取这张候选，无需重复保存。", true);
          $("#notice").append(
            action("读取这张候选的新版本", async () => {
              if (!current()) return;
              await refresh();
              if (current()) await loadCard(c.id);
              if (current()) showNotice("已读取实验方案的新版本。原修订保持，无需重复保存。");
            }),
          );
        }
        return;
      }
      if (current()) showNotice("实验方案已保存，新版本和资源核对已入账。");
    };
    const query = action(
      "只读核查本次修订",
      async () => {
        if (!formCurrent() || !unconfirmed) return;
        status.textContent = "正在核查本次成员、原版本与完整实验修订…";
        status.setAttribute("aria-busy", "true");
        try {
          const latest = await api(projectRoot + `/candidates/${c.id}`);
          if (!formCurrent()) return;
          if (latest.candidate?.id !== c.id || latest.candidate?.project_id !== project)
            throw new Error("返回记录不属于原候选，结果仍未确认。");
          if (
            !latest.events?.some((event) =>
              ResearchUX.experimentRevisionMatch(event, { candidate: c, actor, request: unconfirmed }),
            )
          ) {
            status.textContent = "记录保存状态待确认，请查询原记录或查看候选历史，避免重复提交。";
            return;
          }
          await finishSaved();
        } catch (error) {
          if (formCurrent()) status.textContent = error.message + " 保存结果仍未确认，可再次只读核查。";
        } finally {
          status.setAttribute("aria-busy", "false");
        }
      },
      false,
    );
    query.hidden = true;
    query.setAttribute("aria-describedby", status.id);
    const save = submit(
      form,
      "保存修订并核对资源",
      async (data) => {
        if (!formCurrent() || unconfirmed) return;
        if (activeStep < sections.length - 1) {
          advanceStep();
          return;
        }
        if (!validateControls(form.querySelectorAll("input, select, textarea"))) return;
        const previousError = form.querySelector(".form-error");
        if (previousError) previousError.textContent = "";
        status.textContent = "正在保存修订，请等待结果。";
        const string = (key) => String(data.get(key) || "").trim();
        const number = (key) => (string(key) === "" ? null : Number(string(key)));
        const lines = (key) =>
          string(key)
            .split("\n")
            .map((v) => v.trim())
            .filter(Boolean);
        const collect = (rows) =>
          rows
            .filter((r) => r.box.isConnected)
            .map((r) =>
              Object.fromEntries(
                Object.entries(r.controls).map(([key, control]) => [
                  key,
                  key === "sample_size"
                    ? control.value === ""
                      ? null
                      : Number(control.value)
                    : control.value,
                ]),
              ),
            );
        const revised = {
          ...plan,
          datasets: collect(datasetRows),
          metrics: collect(metricRows),
          resource_check: "unknown",
          design_status: "proposed",
          inference: Object.fromEntries(
            Object.keys(inferenceLabels).map((key) => [key, string("inference_" + key)]),
          ),
        };
        for (const key of ["baselines", "controlled_variables", "steps"]) revised[key] = lines(key);
        revised.unresolved_prerequisites = experimentPrerequisites(
          string("unresolved_prerequisites"),
          plan.unresolved_prerequisites || [],
        );
        for (const key of [
          "intervention",
          "seed_policy",
          "hardware",
          "resource_reason",
          "stop_rule",
          "hypothesis_failure_condition",
        ])
          revised[key] = string(key);
        revised.repeats = number("repeats");
        revised.max_runtime_hours = number("max_runtime_hours");
        const updatedBudget = {
          estimate_basis: string("estimate_basis"),
          availability_basis: string("availability_basis"),
        };
        for (const key of Object.keys(resourceDimensions))
          updatedBudget[key] = { required: number(key + "_required"), available: number(key + "_available") };
        const request = {
          expected_version: expectedVersion,
          reason: string("reason"),
          hypothesis: string("hypothesis"),
          minimum_experiment: string("minimum_experiment"),
          experiment_plan: revised,
          resources: updatedBudget,
        };
        const selections = datasetRows
          .filter((row) => row.box.isConnected)
          .flatMap((row, dataset_index) => {
            const selected = row.sourceSelection();
            return selected ? [{ ...selected, dataset_index }] : [];
          });
        if (selections.length) request.dataset_source_selections = selections;
        const enabledControls = [...form.querySelectorAll("input, select, textarea, button")].filter(
          (control) => !control.disabled && control !== query && control !== save,
        );
        saving = true;
        enabledControls.forEach((control) => {
          control.disabled = true;
        });
        syncStepActions();
        try {
          await api(projectRoot + `/candidates/${c.id}/experiment`, {
            method: "PUT",
            body: JSON.stringify(request),
          });
        } catch (error) {
          if (!formCurrent()) return;
          if (
            error.code !== "request_not_sent" &&
            (!error.status || error.status >= 500 || error.status === 408)
          ) {
            unconfirmed = request;
            for (const input of form.querySelectorAll("input, select, textarea")) input.disabled = true;
            save.hidden = true;
            query.hidden = false;
            query.focus();
            status.textContent =
              "保存结果未确认，已暂停重发。当前窗口保留修订；请只读核查。关闭或刷新后请到候选历史核对。";
            return;
          }
          status.textContent = error.message + " 填写仍保留，请修正或读取最新候选版本。";
          throw error;
        } finally {
          saving = false;
          if (!unconfirmed)
            enabledControls.forEach((control) => {
              control.disabled = false;
            });
          syncStepActions();
        }
        await finishSaved();
      },
      { isCurrent: formCurrent, isReady: () => formCurrent() && !unconfirmed, closeOnSuccess: false },
    );
    save.setAttribute("aria-describedby", status.id);
    stepControls.append(previous, toSave, next, save, query);
    actions.append(stepControls);
    form.append(actions);
    syncStepActions = () => {
      if (!formCurrent()) return;
      const last = activeStep === sections.length - 1;
      stepLabel.textContent = `第 ${activeStep + 1} / ${sections.length} 步 · 候选 V${expectedVersion}`;
      previous.hidden = activeStep === 0 || !!unconfirmed;
      next.hidden = last || !!unconfirmed;
      toSave.hidden = last || !!unconfirmed;
      save.hidden = !last || !!unconfirmed;
      if (!last)
        next.textContent =
          "下一步：" +
          sections[activeStep + 1].box.querySelector("legend").textContent.replace(/^\d+\s*·\s*/, "");
      for (const control of [previous, next, toSave, jump, ...sections.map((item) => item.button)])
        control.disabled = saving || !!unconfirmed;
    };
    initializeStep = () => navigate(sections[0].box, false);
    locateField = () => {
      if (!formCurrent()) return;
      const target = experimentFieldTarget(focusField);
      if (!target) return;
      const controls = [...form.querySelectorAll("input, textarea, select")];
      let control = target.field ? controls.find((item) => item.id === "f-" + target.field) : null;
      if (target.resource) {
        const names = [
          ...Object.keys(resourceDimensions).flatMap((key) => [key + "_required", key + "_available"]),
          "estimate_basis",
          "availability_basis",
        ];
        control = names
          .map((name) => controls.find((item) => item.id === "f-" + name))
          .find((item) => item && item.value === "");
      }
      if (target.access)
        control = datasetRows.find((row) => row.controls.access.value === "unverified")?.controls.access;
      const section =
        sections.find((item) => control && item.box.contains(control)) || sections[target.section - 1];
      if (!section) return;
      navigate(section.box);
      if (control && form.contains(control)) {
        control.focus({ preventScroll: true });
        control.scrollIntoView({ block: "center", behavior: "auto" });
      }
    };
  });
  initializeStep?.();
  if (focusField) locateField?.();
}
