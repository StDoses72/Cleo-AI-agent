// Trusted transparent input layer. No preload or IPC is added to the website.
const { ipcRenderer } = require("electron");

window.addEventListener("DOMContentLoaded", () => {
  const area = document.getElementById("area"), hits = document.getElementById("matches");
  const count = document.getElementById("count"), tip = document.getElementById("tip");
  let start, latest, busy = false, generation = 0, zh = false;
  const position = (el, r) => Object.assign(el.style, {
    left: r.x + "px", top: r.y + "px", width: r.w + "px", height: r.h + "px",
  });

  function reset() {
    generation++;
    start = latest = null;
    hits.replaceChildren();
    area.hidden = count.hidden = true;
    tip.textContent = zh ? "单击选择 · 拖动成组 · Esc 取消" : "Click to pick · Drag to group · Esc to cancel";
  }
  ipcRenderer.on("cleo:picker:reset", (_event, language) => {
    if (language) zh = language === "zh-CN";
    reset();
  });

  function selection(e) {
    const x = e.clientX, y = e.clientY;
    if (!start || Math.hypot(start.x - x, start.y - y) < 5) return { x, y, w: 0, h: 0, group: false };
    if (x < 0 || x > innerWidth || y < 0 || y > innerHeight) {
      return { ...start, w: 0, h: 0, group: false, release: { x, y } };
    }
    return { x: Math.min(start.x, x), y: Math.min(start.y, y), w: Math.abs(x - start.x), h: Math.abs(y - start.y), group: true };
  }
  async function preview() {
    if (busy || !latest) return;
    const box = latest, version = generation;
    latest = null;
    busy = true;
    const rects = await ipcRenderer.invoke("cleo:picker:hit", box, false).catch(() => []);
    busy = false;
    if (version === generation) {
      hits.replaceChildren(...rects.map(rect => {
        const el = document.createElement("div");
        el.className = "hit";
        position(el, rect);
        return el;
      }));
      count.hidden = !box.group;
      count.textContent = zh ? rects.length + " 项 · 一组" : rects.length + " in group";
      count.style.left = Math.max(4, Math.min(innerWidth - count.offsetWidth - 6, box.x + box.w + 6)) + "px";
      count.style.top = Math.min(innerHeight - 32, box.y + box.h + 8) + "px";
    }
    if (latest) requestAnimationFrame(preview);
  }
  window.addEventListener("pointerdown", e => {
    if (e.button !== 0 || !e.isPrimary) return;
    start = { x: e.clientX, y: e.clientY };
    document.body.setPointerCapture(e.pointerId);
  });
  window.addEventListener("pointermove", e => {
    if (!e.isPrimary) return;
    latest = selection(e);
    area.hidden = !latest.group;
    if (latest.group) position(area, latest);
    requestAnimationFrame(preview);
  });
  window.addEventListener("pointerup", async e => {
    if (!start || !e.isPrimary || e.button !== 0) return;
    const box = selection(e);
    reset();
    const rects = await ipcRenderer.invoke("cleo:picker:hit", box, true).catch(() => []);
    if (!rects.length) tip.textContent = zh ? "未选中可引用的元素 · Esc 取消" : "No eligible element · Esc to cancel";
  });
  window.addEventListener("pointercancel", reset);
  window.addEventListener("keydown", e => {
    if (e.key === "Escape") ipcRenderer.send("cleo:picker:cancel");
  });
});
