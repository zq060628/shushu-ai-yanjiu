"use strict";
// Navigation only: never submits a research job or sends material to a model.
(() => {
  const trigger = document.querySelector("#workspace-switcher-open");
  if (!trigger) return;
  const destinations = [
    ["overview", "调研工作台", "查看所选调研的进度、产出与下一步", "任务 进度 概览 home"],
    ["literature", "论文与证据", "阅读原文，核对来源与引文", "文献 材料 原文 paper"],
    ["atlas", "研究版图", "查看主题、引用和工作之间的关系", "关系网 引用网 图谱 map"],
    ["observation", "现象与疑问", "从你的观察和困惑中澄清研究问题", "观察 异常 困惑 现象"],
    ["transfer", "跨领域启发", "比较其他领域的方法、迁移条件与差异", "跨领域 方法 迁移 类比"],
    ["idea", "点子探索", "围绕问题树与 AI 讨论，发展自己的研究判断", "兴趣 起点 对话 树 想法 探索"],
    ["opportunities", "候选方向", "核对反证、实验方案和候选状态", "反证 空白 实验 机会 gap"],
    ["audit", "运行记录", "查看调研记录、探索历史、版本和费用", "预算 费用 日志 查询 历史 版本 探索 log"],
    ["evaluations", "科研验收", "组织独立复核，核对验收记录", "复核 评审 交接 review"],
  ];
  const dialog = el("dialog", undefined, "workspace-switcher");
  dialog.id = "workspace-switcher";
  dialog.setAttribute("aria-labelledby", "workspace-switcher-title");
  const header = el("header", undefined, "switcher-header");
  const title = el("h2", "前往工作区");
  title.id = "workspace-switcher-title";
  const close = action("关闭", () => dialog.close());
  close.className = "quiet";
  header.append(title, close);
  const label = el("label", "搜索工作区或任务");
  label.htmlFor = "workspace-switcher-query";
  const input = el("input");
  input.id = "workspace-switcher-query";
  input.type = "search";
  input.autocomplete = "off";
  input.placeholder = "如：论文、反证、费用、引用网";
  input.setAttribute("aria-controls", "workspace-switcher-results");
  const results = el("div", undefined, "switcher-results");
  results.id = "workspace-switcher-results";
  const status = el("p", undefined, "switcher-status");
  status.setAttribute("role", "status");
  const hint = el("p", "输入筛选，按 ↓ 选择，Enter 前往，Esc 关闭。", "switcher-hint");
  dialog.append(header, label, input, status, results, hint);
  document.body.append(dialog);
  let origin = null,
    scope = null;
  const available = () => !!state.token && !!state.project && document.body.classList.contains("connected");
  const entries = () => Array.from(results.querySelectorAll("button"));
  function render() {
    const query = input.value.trim().toLocaleLowerCase();
    const selected = destinations.filter((row) => row.join(" ").toLocaleLowerCase().includes(query));
    results.replaceChildren();
    for (const [view, name, description] of selected) {
      const button = action("", () => {
        if (
          !available() ||
          scope !== JSON.stringify([state.token, state.actorId, state.project, sessionRevision])
        ) {
          dialog.close();
          return;
        }
        dialog.close("navigate");
        changeView(view);
      });
      button.className = "switcher-destination";
      button.dataset.destination = view;
      if (view === state.view) button.setAttribute("aria-current", "page");
      const text = el("span");
      text.append(el("b", name), el("small", description));
      button.append(text, el("span", view === state.view ? "当前" : "前往", "switcher-target"));
      results.append(button);
    }
    status.textContent = selected.length
      ? `${selected.length} 个工作区`
      : "没有匹配的工作区。试试“论文”“反证”或“费用”。";
  }
  function open() {
    if (!available() || document.querySelector("dialog[open]")) return;
    origin = document.activeElement;
    scope = JSON.stringify([state.token, state.actorId, state.project, sessionRevision]);
    dialog.returnValue = "";
    input.value = "";
    render();
    dialog.showModal();
    input.focus();
  }
  trigger.addEventListener("click", open);
  input.addEventListener("input", render);
  dialog.addEventListener("close", () => {
    if (dialog.returnValue !== "navigate" && origin?.isConnected) origin.focus({ preventScroll: true });
    origin = null;
    scope = null;
    input.value = "";
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    const buttons = entries();
    if (!buttons.length) return;
    const index = buttons.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next =
        event.key === "ArrowDown"
          ? (index + 1) % buttons.length
          : index <= 0
            ? buttons.length - 1
            : index - 1;
      buttons[next].focus();
    } else if (event.key === "Enter" && document.activeElement === input) {
      event.preventDefault();
      buttons[0].click();
    }
  });
  document.addEventListener("keydown", (event) => {
    const target = event.target;
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      event.repeat ||
      event.altKey ||
      target?.isContentEditable ||
      target?.closest?.("input, textarea, select") ||
      !(event.ctrlKey || event.metaKey) ||
      event.key.toLowerCase() !== "k" ||
      !available() ||
      document.querySelector("dialog[open]")
    )
      return;
    event.preventDefault();
    open();
  });
})();
