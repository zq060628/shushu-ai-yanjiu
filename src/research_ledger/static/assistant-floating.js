"use strict";
// Session-only geometry. No research data, credentials or browser storage.
const ShushuFloating = {
  create({ launcher, panel, handle, environment, canUse }) {
    const margin = 8;
    let compact = null,
      expanded = null,
      drag = null,
      suppressClick = false,
      compactSize = { width: 132, height: 52 };
    const listeners = [];
    const listen = (node, name, handler) => {
      node.addEventListener(name, handler);
      listeners.push(() => node.removeEventListener(name, handler));
    };
    const viewport = () => {
      const v = environment.visualViewport;
      return {
        x: v?.offsetLeft || 0,
        y: v?.offsetTop || 0,
        width: v?.width || environment.innerWidth,
        height: v?.height || environment.innerHeight,
      };
    };
    const clamp = (point, width, height, v = viewport()) => ({
      x: Math.max(v.x + margin, Math.min(point.x, v.x + v.width - width - margin)),
      y: Math.max(v.y + margin, Math.min(point.y, v.y + v.height - height - margin)),
    });
    const place = (node, point) => {
      node.style.left = point.x + "px";
      node.style.top = point.y + "px";
      node.style.right = "auto";
      node.style.bottom = "auto";
    };
    const position = (node) => (node === launcher ? compact : expanded);
    const remember = (node, point) => {
      if (node === launcher) {
        compact = point;
        expanded = null;
      } else expanded = point;
      place(node, point);
    };
    const sync = () => {
      if (!canUse()) {
        finish(true);
        return;
      }
      const v = viewport();
      panel.style.maxHeight = Math.max(1, v.height - margin * 2) + "px";
      panel.style.maxWidth = Math.max(1, v.width - margin * 2) + "px";
      panel.dataset.compactView = String(v.height < 500);
      if (!launcher.hidden) {
        const size = launcher.getBoundingClientRect();
        compactSize = size;
        compact = clamp(
          compact || { x: v.x + v.width - size.width - 24, y: v.y + v.height - size.height - 22 },
          size.width,
          size.height,
          v,
        );
        place(launcher, compact);
      }
      if (!panel.hidden) {
        const size = panel.getBoundingClientRect(),
          button = compactSize;
        const anchor = compact || { x: v.x + v.width - button.width - 24, y: v.y + v.height - 74 };
        expanded = clamp(
          expanded || { x: anchor.x + button.width + 12, y: anchor.y + 52 - size.height },
          size.width,
          size.height,
          v,
        );
        place(panel, expanded);
      }
    };
    function finish(cancelled = false) {
      if (!drag) return;
      const saved = drag;
      drag = null;
      saved.handle.dataset.dragging = "false";
      if (saved.moved) suppressClick = true;
      if (cancelled) remember(saved.node, saved.origin);
      else if (saved.moved) {
        if (saved.node === panel) compact = { ...expanded };
      }
      if (saved.handle.hasPointerCapture?.(saved.id)) saved.handle.releasePointerCapture(saved.id);
    }
    const reset = () => {
      finish(true);
      compact = expanded = null;
      suppressClick = false;
      sync();
    };
    for (const [grip, node] of [
      [launcher, launcher],
      [handle, panel],
    ]) {
      listen(grip, "pointerdown", (event) => {
        if (!canUse() || drag || event.button !== 0 || event.isPrimary === false) return;
        if (grip !== launcher && event.target.closest?.("button, a, input, select, textarea")) return;
        suppressClick = false;
        sync();
        const rect = node.getBoundingClientRect();
        drag = {
          node,
          handle: grip,
          id: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          origin: { ...position(node) },
          width: rect.width,
          height: rect.height,
          moved: false,
        };
        grip.setPointerCapture(event.pointerId);
        grip.focus({ preventScroll: true });
      });
      listen(grip, "pointermove", (event) => {
        if (!drag || drag.handle !== grip || drag.id !== event.pointerId) return;
        if (!canUse()) {
          finish(true);
          return;
        }
        const dx = event.clientX - drag.startX,
          dy = event.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dx, dy) < 6) return;
        drag.moved = true;
        grip.dataset.dragging = "true";
        event.preventDefault();
        remember(node, clamp({ x: drag.origin.x + dx, y: drag.origin.y + dy }, drag.width, drag.height));
      });
      listen(grip, "pointerup", (event) => {
        if (drag?.id === event.pointerId) finish();
      });
      for (const name of ["pointercancel", "lostpointercapture"])
        listen(grip, name, (event) => {
          if (drag?.id === event.pointerId) finish(true);
        });
      listen(grip, "keydown", (event) => {
        if (!canUse() || event.target !== grip) return;
        if (event.key === "Escape" && drag) {
          event.preventDefault();
          event.stopPropagation();
          finish(true);
          return;
        }
        if (!event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
        if (event.key === "Home") {
          event.preventDefault();
          reset();
          return;
        }
        const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[
          event.key
        ];
        if (!direction) return;
        event.preventDefault();
        sync();
        const point = position(node),
          size = node.getBoundingClientRect(),
          step = event.shiftKey ? 48 : 16;
        remember(
          node,
          clamp(
            { x: point.x + direction[0] * step, y: point.y + direction[1] * step },
            size.width,
            size.height,
          ),
        );
        if (node === panel) compact = { ...expanded };
      });
    }
    const resize = () => {
      finish(true);
      sync();
    };
    listen(environment, "resize", resize);
    if (environment.visualViewport) {
      listen(environment.visualViewport, "resize", resize);
      listen(environment.visualViewport, "scroll", resize);
    }
    return {
      sync,
      reset,
      consumeClick(event) {
        const consumed = suppressClick && event.detail !== 0;
        suppressClick = false;
        if (consumed) {
          event.preventDefault();
          event.stopPropagation();
        }
        return consumed;
      },
      dispose() {
        finish(true);
        listeners.forEach((remove) => remove());
      },
    };
  },
};
if (typeof module !== "undefined") module.exports = ShushuFloating;
