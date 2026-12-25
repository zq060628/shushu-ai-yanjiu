"use strict";
(() => {
  const host = $("#idea-host");
  function filter(panel) {
    const query = panel.querySelector("input").value.trim().toLowerCase();
    for (const button of panel.querySelectorAll("[data-command]")) {
      const { command, keywords } = button.dataset;
      button.hidden = !(command + " " + keywords).toLowerCase().includes(query);
    }
    panel.classList.toggle("searching", !!query);
  }
  host.addEventListener("beforetoggle", (event) => {
    if (event.target.id !== "composer-tools" || event.newState !== "open") return;
    event.target.querySelector("input").value = "";
    filter(event.target);
  }, true);
  host.addEventListener("input", (event) => {
    if (event.target.matches("#composer-tools input")) filter(event.target.closest("#composer-tools"));
  });
  document.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229 || event.altKey) return;
    const panel = $("#composer-tools");
    if (!panel) return;
    const input = panel.querySelector("input");
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      if (event.repeat || !state.workspaceEntered || workspaceLoading || !state.project ||
          document.querySelector("dialog[open]") || event.target.isContentEditable ||
          (event.target.closest("input, textarea, select") && !host.contains(event.target))) return;
      event.preventDefault();
      if (!$("#desk-scrim").hidden) $("#desk-scrim").click();
      if (!panel.matches(":popover-open")) panel.showPopover();
      input.select();
      return;
    }
    if (event.key === "Enter" && event.target === input) {
      event.preventDefault();
      panel.querySelector("button:enabled:not([hidden])")?.click();
      return;
    }
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    const group = event.target.closest("#idea-host :is(.composer-menu,.guide-options)") ||
      (event.target.matches("#idea-host button:has(+ :popover-open)") && event.target.popoverTargetElement);
    if (!group) return;
    const buttons = Array.from(group.querySelectorAll("button:enabled:not([hidden])"));
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(event.target);
    const next = event.key === "ArrowDown" ? (index + 1) % buttons.length
      : index <= 0 ? buttons.length - 1 : index - 1;
    buttons[next].focus();
  });
})();
