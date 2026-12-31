/* CPI Global Search - window: move by the title bar, resize from the edges, maximize. The size is remembered in this browser. */
globalThis.CPIWIN = { mount({ shadow, $, getMeta, setMeta }) {
  const p = $("panel"), bar = shadow.querySelector(".titlebar"), MINW = 420, MINH = 320;
  const css = document.createElement("style");
  css.textContent = `#panel.sized { left: var(--wx); top: var(--wy); right: auto; } #panel.sized:not(.min) { width: var(--ww); height: var(--wh); }
    .titlebar { cursor: move; touch-action: none; } .titlebar .tb { cursor: pointer; }
    .rz { position: absolute; z-index: 9; touch-action: none; } .rz.l, .rz.r { top: 24px; bottom: 14px; width: 5px; cursor: ew-resize; } .rz.l { left: 0; } .rz.r { right: 0; } .rz.b { left: 14px; right: 14px; bottom: 0; height: 5px; cursor: ns-resize; }
    .rz.lb, .rz.rb { bottom: 0; width: 14px; height: 14px; } .rz.lb { left: 0; cursor: nesw-resize; } .rz.rb { right: 0; cursor: nwse-resize; background: linear-gradient(135deg, transparent 50%, var(--t-ac) 50% 58%, transparent 58% 70%, var(--t-ac) 70% 78%, transparent 78%); }`;
  shadow.appendChild(css);
  const max = document.createElement("button"); max.className = "tb"; max.id = "max"; max.title = "Maximize"; max.setAttribute("aria-label", "Maximize or restore the window"); max.textContent = "\u25a1"; $("close").before(max);
  let box = null, before = null;
  const fit = (b) => { const vw = innerWidth, vh = innerHeight, w = Math.min(Math.max(b.w, MINW), vw), h = Math.min(Math.max(b.h, MINH), vh); return { w, h, x: Math.min(Math.max(b.x, 0), vw - w), y: Math.min(Math.max(b.y, 0), vh - h) }; };
  const put = (b) => { box = fit(b); Object.entries(box).forEach(([k, v]) => p.style.setProperty("--w" + k, v + "px")); p.classList.add("sized"); };
  const now = () => { const r = p.getBoundingClientRect(); return { x: r.left, y: r.top, w: p.classList.contains("min") && box ? box.w : r.width, h: p.classList.contains("min") ? (box ? box.h : Math.min(innerHeight * .86, 900)) : r.height }; };
  const save = () => setMeta("win", { box }).catch(() => {});
  function drag(el, move) {
    el.addEventListener("pointerdown", (e) => {
      if (e.button || (e.target.closest && e.target.closest("button"))) return;
      e.preventDefault(); const s = now(), x0 = e.clientX, y0 = e.clientY; let moved = false; try { el.setPointerCapture(e.pointerId); } catch (x) {}
      const go = (v) => { const dx = v.clientX - x0, dy = v.clientY - y0; if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return; moved = true; before = null; put(move(s, dx, dy)); };
      const end = () => { ["pointermove", "pointerup", "pointercancel"].forEach((t, i) => el.removeEventListener(t, i ? end : go)); if (moved) save(); };
      el.addEventListener("pointermove", go); el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
    });
  }
  const left = (s, dx) => { const w = Math.min(Math.max(s.w - dx, MINW), s.x + s.w); return { x: s.x + s.w - w, w }; }, right = (s, dx) => ({ w: Math.min(s.w + dx, innerWidth - s.x) }), down = (s, dy) => ({ h: Math.min(s.h + dy, innerHeight - s.y) });
  drag(bar, (s, dx, dy) => ({ ...s, x: s.x + dx, y: s.y + dy }));
  Object.entries({ l: (s, dx) => ({ ...s, ...left(s, dx) }), r: (s, dx) => ({ ...s, ...right(s, dx) }), b: (s, dx, dy) => ({ ...s, ...down(s, dy) }), lb: (s, dx, dy) => ({ ...s, ...left(s, dx), ...down(s, dy) }), rb: (s, dx, dy) => ({ ...s, ...right(s, dx), ...down(s, dy) }) }).forEach(([k, f]) => { const h = document.createElement("div"); h.className = "rz " + k; p.appendChild(h); drag(h, f); });
  const toggle = () => { if (p.classList.contains("min")) p.classList.remove("min"); if (before) { const b = before; before = null; put(b); } else { const b = now(); put({ x: 8, y: 8, w: innerWidth - 16, h: innerHeight - 16 }); before = b; } save(); };
  max.onclick = toggle; bar.addEventListener("dblclick", (e) => { if (!e.target.closest("button")) toggle(); });
  addEventListener("resize", () => { if (box) put(box); });
  getMeta("win").then((s) => { if (s && s.box && ["x", "y", "w", "h"].every((k) => Number.isFinite(s.box[k]))) put(s.box); }).catch(() => {});
} };
