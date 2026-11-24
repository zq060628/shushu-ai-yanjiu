"use strict";
const pilotStates = {
  none: "尚无试跑记录",
  needs_review: "待独立成员核对",
  accepted: "试跑记录已获独立核对",
  rejected: "试跑记录未通过核对",
  stale: "方案已变化，旧试跑不再适用",
};
const pilotOutcomes = { completed: "完成", failed: "失败", incomplete: "未完成" };
const pilotTextLabels = {
  environment: "实际设备与软件版本",
  command: "执行命令与代码版本",
  data_version: "数据版本、划分与实际样本量",
  results: "指标结果、重复次数与失败信息",
  deviations: "与原方案的偏离（无偏离也须说明）",
  artifact_reference: "已归档原始日志与结果的位置",
  reason: "核对依据与意见",
};
function hasPilotText(value) {
  return typeof value === "string" && /[^\s\p{Cc}\p{Cf}]/u.test(value);
}
Object.assign(errors, {
  pilot_plan_required: "请先保存实验方案，再记录与该方案对应的试跑。",
  pilot_not_current: "已有较新的试跑记录，请更新后核对最新记录。",
  pilot_plan_changed: "候选或实验方案已变化，需要按新方案记录试跑。",
  pilot_checks_required: "通过前须核对原始产物及其哈希、方案覆盖和资源测量。",
  pilot_not_ready: "试跑未完成，或实验方案仍有前置条件，暂不能通过。",
  pilot_measurements_not_fit: "实际资源测量不完整或超过预算/停止上限，暂不能通过。",
  pilot_record_incomplete: "试跑记录缺少可核对内容。请补充登记结果、执行信息或产物位置，再由独立成员核对。",
});
function pilotResourceRows(trial) {
  const budget = trial.candidate_snapshot?.experiment_resources?.budget || {};
  return Object.entries(resourceDimensions).map(([key, label]) => [
    label,
    String(trial.measurements?.[key] ?? "未知"),
    String(budget[key]?.required ?? "未知"),
    String(budget[key]?.available ?? "未知"),
  ]);
}
function appendPilotSummary(trial, node) {
  node.append(el("h4", "结果与失败信息"), el("p", trial.results, "pilot-results"));
  node.append(el("h4", "偏离方案"), el("p", trial.deviations, "pilot-results"));
  const execution = el("details", undefined, "pilot-record-details");
  execution.append(
    el("summary", "执行环境、数据与原始产物"),
    el("p", "环境：" + trial.environment),
    el("p", "数据与版本：" + trial.data_version),
    el("pre", trial.command),
    el("p", "原始产物位置（未自动核验）：" + trial.artifact_reference),
    el("pre", "SHA-256（成员填报）：" + trial.artifact_sha256),
  );
  node.append(execution, el("h4", "资源核对 · 提交时方案"));
  node.append(makeTable(["资源", "实际测量", "预计需求", "可用上限"], pilotResourceRows(trial)));
  node.append(el("p", "方案取自提交时快照；实测由成员填报，缺失项标记为未知。", "muted"));
  const snapshot = trial.candidate_snapshot || {},
    plan = snapshot.experiment_plan || {},
    protocol = el("details", undefined, "pilot-record-details");
  protocol.append(
    el("summary", "提交时最小实验方案（快照）"),
    el("p", "假设：" + (snapshot.hypothesis || "未知")),
    el("p", "最小实验：" + (snapshot.minimum_experiment || "未知")),
    el("p", "对照基线：" + (plan.baselines?.join("；") || "未知")),
    el("p", "只改变什么：" + (plan.intervention || "未知")),
    el("p", "保持一致的条件：" + (plan.controlled_variables?.join("；") || "未知")),
    el("p", `重复：${plan.repeats ?? "未知"} 次；${plan.seed_policy || "随机策略未知"}`),
    el("p", "停止条件：" + (plan.stop_rule || "未知")),
    el("p", "否定假设的结果：" + (plan.hypothesis_failure_condition || "未知")),
  );
  if (plan.datasets?.length)
    protocol.append(
      makeTable(
        ["数据集", "划分与抽样", "样本量"],
        plan.datasets.map((d) => [
          d.name,
          [d.split, d.sampling].filter(Boolean).join("；") || "未知",
          String(d.sample_size ?? "未知"),
        ]),
      ),
    );
  if (plan.metrics?.length)
    protocol.append(
      makeTable(
        ["指标", "计算方式", "判定规则"],
        plan.metrics.map((m) => [m.name, m.definition || "未知", m.decision_rule || "未知"]),
      ),
    );
  node.append(protocol);
}
function renderPilots(card, node) {
  const p = card.pilots;
  if (!p) return;
  section("实际试跑与独立核对", node);
  node.append(tag(pilotStates[p.status], p.eligible_for_f3 ? "positive" : "warning"));
  if (p.eligibility_blockers?.includes("current_plan_not_ready"))
    node.append(
      el(
        "p",
        "当前实验参数或前置条件尚未补齐，原核对记录保留；补齐方案并重新试跑核对后才能用于高可行性评估。",
        "banner",
      ),
    );
  if (p.record_missing_fields?.length)
    node.append(
      el(
        "p",
        "试跑记录缺少可核对内容：" +
          p.record_missing_fields.map((key) => pilotTextLabels[key.split(".").at(-1)] || key).join("、") +
          "。原提交和核对决定保留；请补充登记可核对的内容，当前不能用于高可行性评估。",
        "banner",
      ),
    );
  node.append(
    el("p", "记录绑定提交时的候选与实验方案，产物由成员核查。系统保存记录，运行与下载由成员完成。", "muted"),
  );
  if (p.latest) {
    const trial = p.latest.payload;
    node.append(el("p", `试跑：${pilotOutcomes[trial.outcome]} · 提交于 ${p.latest.created_at}`));
    node.append(el("p", "提交成员标识：" + p.latest.actor_id, "muted"));
    appendPilotSummary(trial, node);
    if (p.review)
      node.append(
        el("p", "核对成员标识：" + p.review.actor_id, "muted"),
        el("p", "最新复核意见：" + p.review.payload.reason),
      );
    const history = el("details");
    history.append(el("summary", `试跑与复核历史（${p.history.length} 条）`));
    p.history.forEach((e) => {
      const item = el("details");
      item.append(
        el(
          "summary",
          `${e.kind === "pilot_recorded" ? "提交试跑" : "独立核对"} · ${e.created_at} · V${e.payload.after_version}`,
        ),
        el("pre", JSON.stringify(e, null, 2)),
      );
      history.append(item);
    });
    node.append(history);
  }
  if (card.can_record_pilot) node.append(action("记录实际试跑结果", () => pilotForm(card)));
  if (card.can_review_pilot) node.append(action("独立核对试跑记录", () => pilotForm(card, true)));
}
function pilotForm(card, reviewing = false) {
  if (!requireProjectWrite()) return;
  const c = card.candidate,
    project = state.project,
    token = state.token,
    actor = state.actorId,
    session = sessionRevision,
    epoch = workspaceEpoch;
  const current = () =>
    state.project === project &&
    state.token === token &&
    state.actorId === actor &&
    sessionRevision === session &&
    workspaceEpoch === epoch &&
    state.card?.candidate.id === c.id;
  modal(reviewing ? "独立核对试跑记录" : "记录实际试跑结果", (body) => {
    const form = el("form", undefined, "pilot-editor experiment-editor");
    body.append(form);
    const editorRevision = modalRevision;
    const formCurrent = () =>
      current() &&
      modalRevision === editorRevision &&
      $("#modal").open &&
      form.isConnected &&
      body.contains(form);
    const savedCurrent = () => current() && modalRevision === editorRevision;
    const textInputs = [];
    form.append(
      el("p", c.content.title + " · 候选 V" + c.version, "pilot-form-context"),
      el(
        "p",
        reviewing
          ? "请先查看原始产物，对照提交时的方案检查结果与资源。你不能核对自己提交的试跑或自己创建的候选。"
          : "填写已实际执行的结果，失败和未完成也应记录。请先归档原始日志与结果文件，再填写位置和 SHA-256；不要填写令牌或密钥。",
        "muted",
      ),
    );
    const layout = el("div", undefined, "experiment-layout"),
      navigation = el("nav", undefined, "experiment-navigation"),
      fields = el("div", undefined, "experiment-fields"),
      jump = el("select"),
      jumpLabel = el("label", "定位到章节"),
      sections = [];
    navigation.setAttribute("aria-label", reviewing ? "试跑复核章节" : "试跑记录章节");
    jump.id = "pilot-section";
    jumpLabel.htmlFor = jump.id;
    navigation.append(el("strong", reviewing ? "独立核对" : "试跑记录"), jumpLabel, jump);
    layout.append(navigation, fields);
    form.append(layout);
    const navigate = (box) => {
      if (!formCurrent()) return;
      jump.value = box.id;
      for (const item of sections)
        item.button.setAttribute("aria-current", item.box === box ? "location" : "false");
      box.focus({ preventScroll: true });
      box.scrollIntoView({ block: "start", behavior: "auto" });
    };
    jump.addEventListener("change", () => {
      const section = sections.find((item) => item.box.id === jump.value);
      if (section) navigate(section.box);
    });
    const group = (title) => {
      const box = el("fieldset", undefined, "pilot-section experiment-section"),
        option = el("option", title),
        button = action(title, () => navigate(box));
      box.id = "pilot-section-" + (sections.length + 1);
      box.tabIndex = -1;
      box.append(el("legend", title));
      option.value = box.id;
      jump.append(option);
      button.setAttribute("aria-controls", box.id);
      button.setAttribute("aria-current", sections.length ? "false" : "location");
      navigation.append(button);
      sections.push({ box, button });
      fields.append(box);
      return box;
    };
    const lockPayload = (locked) => {
      for (const control of fields.querySelectorAll("input, select, textarea")) control.disabled = locked;
    };
    if (reviewing) {
      const recorded = group("1 · 对照已记录的试跑");
      recorded.append(el("p", "提交成员标识：" + card.pilots.latest.actor_id, "muted"));
      if (card.pilots.latest.payload) appendPilotSummary(card.pilots.latest.payload, recorded);
      const checklist = group("2 · 核对清单");
      check(checklist, "已打开原始产物并核对 SHA-256 与结果", "artifact_checked");
      check(checklist, "已核对数据、基线、指标、重复次数及偏离项，覆盖当前最小实验方案", "matches_plan");
      check(checklist, "已核对全部资源测量及其依据", "measurements_checked");
      const conclusion = group("3 · 复核结论");
      selectField(
        conclusion,
        "复核决定",
        "decision",
        { rejected: "未通过 / 需要补充", accepted: "通过试跑记录核对" },
        "rejected",
      );
      const reason = field(conclusion, "核对依据与意见", "reason", "", "textarea");
      reason.minLength = 5;
      textInputs.push(reason);
    } else {
      const execution = group("1 · 本次执行");
      selectField(
        execution,
        "执行结果",
        "outcome",
        { incomplete: "未完成", failed: "失败", completed: "完成" },
        "incomplete",
      );
      for (const [key, label] of Object.entries({
        environment: "实际设备与软件版本",
        command: "执行命令与代码版本",
        data_version: "数据版本、划分与实际样本量",
      }))
        textInputs.push(field(execution, label, key, "", "textarea"));
      const results = group("2 · 结果与偏离");
      for (const [key, label] of Object.entries({
        results: "指标结果、重复次数与失败信息",
        deviations: "与原方案的偏离（无偏离也须说明）",
      }))
        textInputs.push(field(results, label, key, "", "textarea"));
      const artifacts = group("3 · 原始产物");
      artifacts.append(
        el("p", "只登记归档位置和成员填报的哈希，不上传、不下载或执行文件。请自行核对原始日志。", "muted"),
      );
      for (const [key, label] of Object.entries({
        artifact_reference: "已归档原始日志与结果的位置",
        artifact_sha256: "归档文件 SHA-256",
      })) {
        const input = field(artifacts, label, key, "", key === "artifact_sha256" ? "text" : "textarea");
        if (key === "artifact_sha256") {
          input.pattern = "[a-fA-F0-9]{64}";
          input.maxLength = 64;
        } else textInputs.push(input);
      }
      const resources = group("4 · 资源实测");
      resources.append(
        el("p", "当前保存方案的资源边界", "muted"),
        makeTable(
          ["资源", "预计需求", "可用上限"],
          pilotResourceRows({ candidate_snapshot: c.content }).map(([label, , required, available]) => [
            label,
            required,
            available,
          ]),
        ),
      );
      resources.append(
        el(
          "p",
          "实际资源用量：未知留空，没有使用填 0。未填齐或超上限的记录可保存，但不能通过试跑核对。",
          "muted",
        ),
      );
      for (const [key, label] of Object.entries(resourceDimensions)) {
        const input = field(resources, label, key, "", "number", false);
        input.min = 0;
        input.max = 1e12;
        input.step = "any";
      }
    }
    const feedback = el("p", "", "form-error"),
      button = el("button", reviewing ? "保存独立核对" : "保存试跑记录", "submit"),
      actions = el("div", undefined, "experiment-actions pilot-actions"),
      copy = el("div", undefined, "experiment-action-copy"),
      buttons = el("div", undefined, "pilot-buttons"),
      status = el("p", "保存只登记结果与版本，不会执行实验或改变新颖性判断。", "experiment-save-status");
    feedback.setAttribute("role", "alert");
    feedback.tabIndex = -1;
    status.setAttribute("role", "status");
    copy.append(
      el("strong", (reviewing ? "独立核对" : "试跑记录") + " · 候选 V" + c.version),
      status,
      feedback,
    );
    button.type = "submit";
    buttons.append(button);
    actions.append(copy, buttons);
    form.append(actions);
    let busy = false,
      unconfirmed = null,
      queryButton = null;
    const savedMessage = reviewing ? "独立核对记录已保存" : "试跑记录已保存";
    const finishSaved = async () => {
      if (!formCurrent()) return;
      $("#modal").close();
      showNotice(savedMessage + "。正在读取当前状态，不必重复保存。");
      try {
        await refresh();
        if (savedCurrent()) await loadCard(c.id);
      } catch {
        if (savedCurrent()) {
          showNotice(savedMessage + "，但页面更新失败；可重新读取这张候选，不必重复保存。", true);
          $("#notice").append(
            action("读取这张候选的新版本", async () => {
              if (!savedCurrent()) return;
              await refresh();
              if (savedCurrent()) await loadCard(c.id);
              if (savedCurrent()) showNotice("已读取试跑记录的新版本，无需重复保存。");
            }),
          );
        }
        return;
      }
      if (savedCurrent()) showNotice(savedMessage + "。请阅读当前版本和后续更新；正式科研结论未改变。");
    };
    const stableValue = (value) =>
      Array.isArray(value)
        ? value.map(stableValue)
        : value && typeof value === "object"
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, stableValue(value[key])]),
            )
          : value;
    const equal = (left, right) => JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));
    const confirmSave = async () => {
      if (!formCurrent() || !unconfirmed || busy) return;
      busy = true;
      queryButton.disabled = true;
      feedback.textContent = "正在只读核查本次保存，不会重复提交…";
      try {
        const latest = await api(`/api/projects/${project}/candidates/${c.id}`);
        if (!formCurrent()) return;
        if (latest.candidate?.id !== c.id || latest.candidate?.project_id !== project)
          throw new Error("返回记录不属于当前候选，保存结果仍未确认。");
        const { expected_version, ...wanted } = unconfirmed;
        const matches = latest.pilots?.history?.some(
          (event) =>
            event.project_id === project &&
            event.candidate_id === c.id &&
            event.actor_id === actor &&
            event.kind === (reviewing ? "pilot_reviewed" : "pilot_recorded") &&
            event.payload?.after_version === expected_version + 1 &&
            Object.entries(wanted).every(([key, value]) => equal(event.payload[key], value)) &&
            (reviewing
              ? event.payload.pilot_id === card.pilots.latest.id
              : equal(event.payload.candidate_snapshot, c.content)),
        );
        if (!matches) {
          feedback.textContent = "保存状态待确认，草稿已保留。请继续查询原记录或候选历史，避免重复提交。";
          return;
        }
        await finishSaved();
      } catch (error) {
        if (formCurrent())
          feedback.textContent = error.message + " 原保存结果仍未确认，草稿保留；可再次只读查询。";
      } finally {
        if (formCurrent()) {
          busy = false;
          queryButton.disabled = false;
        }
      }
    };
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (busy || unconfirmed || !formCurrent()) return;
      busy = true;
      button.disabled = true;
      status.textContent = "正在保存，请等待确认；不要重复提交。";
      const data = new FormData(form),
        payload = { expected_version: c.version };
      for (const input of textInputs) {
        const missing = !hasPilotText(data.get(input.name));
        input.setAttribute("aria-invalid", String(missing));
        if (missing) {
          const label = pilotTextLabels[input.name];
          feedback.textContent = "请补充“" + label + "”，不能只填写空白或隐藏字符。";
          status.textContent = "尚未提交，请补充具体内容。";
          busy = false;
          button.disabled = false;
          input.focus();
          return;
        }
      }
      feedback.textContent = "";
      if (reviewing) {
        payload.decision = data.get("decision");
        payload.reason = data.get("reason").trim();
        for (const key of ["artifact_checked", "matches_plan", "measurements_checked"])
          payload[key] = data.has(key);
      } else {
        for (const key of [
          "outcome",
          "environment",
          "command",
          "data_version",
          "results",
          "deviations",
          "artifact_reference",
          "artifact_sha256",
        ])
          payload[key] = data.get(key).trim();
        payload.measurements = Object.fromEntries(
          Object.keys(resourceDimensions).map((k) => [k, data.get(k) === "" ? null : Number(data.get(k))]),
        );
      }
      lockPayload(true);
      try {
        await api(
          `/api/projects/${project}/candidates/${c.id}/pilots` +
            (reviewing ? `/${card.pilots.latest.id}/review` : ""),
          { method: "POST", body: JSON.stringify(payload) },
        );
      } catch (error) {
        if (formCurrent()) {
          const uncertain =
            !error.request_not_sent &&
            (!error.status ||
              error.status >= 500 ||
              error.status === 408 ||
              (error.status === 409 && error.code === "candidate_version_conflict"));
          if (uncertain) {
            unconfirmed = payload;
            feedback.textContent =
              "保存结果未确认，已暂停重发并保留草稿。请只读查询本次保存；其他成员或不同内容的记录不会被视为本次成功。刷新会丢失本表单草稿，请先核查历史。";
            queryButton = action("只读核查本次保存", confirmSave);
            buttons.append(queryButton);
            button.hidden = true;
            status.textContent = "保存结果未确认。提交内容已锁定，先查询原记录。";
            queryButton.focus();
            busy = false;
            return;
          }
          feedback.textContent = error.message;
          status.textContent = "本次保存未通过，请按错误说明修改后提交。";
          lockPayload(false);
          button.disabled = false;
          button.hidden = false;
          busy = false;
          feedback.focus();
        }
        return;
      }
      await finishSaved();
    });
  });
}
