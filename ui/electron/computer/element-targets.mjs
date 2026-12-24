/**
 * Executed in an isolated world in the visible tab. No page-supplied JS, selectors or
 * IPC endpoint. Preview returns only hit rectangles. Captures retain the identity of
 * the original node, never looking a selector up again if a framework replaces it.
 */
export function elementTargets(action, options) {
  const registry = globalThis.__cleoPickedNodes ??= new Map();
  const privateContent = [
    "input", "textarea", "select", "option", "form", "iframe", "frame", "canvas",
    "video", "audio", "object", "embed", "script", "style", "noscript",
    "[role=textbox]", "[role=searchbox]", "[data-private]",
    "[data-sensitive]", "[contenteditable]:not([contenteditable=false])", "[autocomplete]",
    '[id*="password" i]', '[id*="secret" i]', '[id*="token" i]', '[id*="credit-card" i]',
    '[class*="password" i]', '[class*="secret" i]', '[class*="credit-card" i]',
  ].join(",");
  const hidden = "[hidden],[inert],[aria-hidden=true]";
  const visibility = { opacityProperty: true, visibilityProperty: true };
  const clickable = "button,a,summary,[role=button],[role=link],[role=menuitem],[role=tab],[role=switch]";
  const semantic = clickable + ",h1,h2,h3,h4,h5,h6,p,li,dt,dd,pre,blockquote,figure,img,figcaption,th,td,label,[role=heading]";
  function safe(el) {
    return el && el.isConnected && el !== document.body && el !== document.documentElement &&
      el.ownerDocument === document && !el.shadowRoot && !el.isContentEditable &&
      !el.closest(privateContent + "," + hidden) && !el.querySelector(privateContent) && el.checkVisibility(visibility);
  }
  function visibleText(el) {
    // A hidden icon should not make its entire button ineligible. Do not read
    // transparent, aria-hidden or visually suppressed descendants into that button.
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let value = "";
    for (let i = 0; i < 256 && value.length < 512; i++) {
      const node = walker.nextNode();
      if (!node) break;
      const parent = node.parentElement;
      if (!parent || parent.closest(hidden) || !parent.checkVisibility(visibility)) continue;
      value += node.data.slice(0, 512);
    }
    return value.trim() || el.getAttribute("aria-label") || el.getAttribute("alt");
  }
  function clean(raw) {
    // Omit credentials as a whole, rather than disclosing a partial value.
    const text = String(raw || "").slice(0, 1024).replace(/\s+/g, " ").trim();
    if (/(?:password|passcode|passwd|one.time.code|验证码|密码|口令|密钥|令牌|secret|private.key|api.key|bearer|token\b|authorization:|cookie:)/i.test(text)) return "[redacted]";
    return text.replace(/(?:https?:\/\/|www\.)[^\s]+/gi, "[url]")
      .replace(/[^\s@]+@[^\s@]+/g, "[email]")
      .replace(/(?:\d[ -]?){6,}/g, "[number]")
      .replace(/[a-z0-9+_=-]{24,}/gi, "[redacted]")
      .replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, 160);
  }
  function locator(el) {
    const parts = [];
    for (let n = el; n && n !== document.body && parts.length < 6; n = n.parentElement) {
      let pos = 1;
      for (let prev = n.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (prev.localName === n.localName) pos++;
      }
      parts.unshift(CSS.escape(clean(n.localName).slice(0, 32)) + ":nth-of-type(" + pos + ")");
    }
    return parts.join(" > ");
  }
  function snapshot(el) {
    const r = el.getBoundingClientRect();
    const computed = getComputedStyle(el);
    const state = {};
    for (const key of ["aria-pressed", "aria-expanded", "aria-selected", "aria-checked", "aria-disabled", "aria-current"]) {
      const value = el.getAttribute(key);
      if (value && /^(true|false|mixed|page|step|date|time|location)$/.test(value)) state[key] = value;
    }
    if (el.hasAttribute("disabled")) state.disabled = "true";
    const tag = clean(el.localName).slice(0, 32);
    return {
      tag, role: clean(el.getAttribute("role") || (tag === "a" ? "link" : /^h[1-6]$/.test(tag) ? "heading" : tag)).slice(0, 32),
      text: clean(visibleText(el)),
      locator: locator(el), state, width: Math.round(r.width), height: Math.round(r.height),
      style: { color: computed.color, background: computed.backgroundColor, fontSize: computed.fontSize, radius: computed.borderRadius.slice(0, 60) },
    };
  }
  function forget(id) {
    registry.get(id)?.observer?.disconnect();
    registry.delete(id);
  }
  if (action === "forget") {
    options.ids.forEach(forget);
    return;
  }
  if (action === "locate" || action === "watch" || action === "read") {
    return options.ids.map(id => {
      const ref = registry.get(id);
      const node = ref?.node.deref();
      if (!safe(node)) { forget(id); return { id, detached: true }; }
      if (action === "locate") {
        node.scrollIntoView({ block: "center", inline: "nearest" });
        node.animate([{ outline: "3px solid #498bff", outlineOffset: "2px" },
          { outline: "3px solid transparent", outlineOffset: "6px" }], { duration: 1050 });
        return { id };
      }
      if (action === "watch") {
        ref.observer?.disconnect();
        ref.observer = null;
        if (options.enabled) {
          ref.last = snapshot(node);
          ref.observer = new MutationObserver(() => {
            if (!safe(node)) { forget(id); return; }
            const next = snapshot(node);
            if (JSON.stringify(next) === JSON.stringify(ref.last)) return;
            ref.last = next;
            ref.log.push({ at: Date.now(), data: next });
            if (ref.log.length > 6) ref.log.shift();
          });
          ref.observer.observe(node, { subtree: true, childList: true, characterData: true,
            attributes: true, attributeFilter: ["style", "class", "disabled", "aria-pressed", "aria-expanded", "aria-checked", "aria-current", "aria-selected", "aria-disabled", "aria-label"] });
        }
      }
      return { id, log: ref.log.splice(0), latest: ref.last };
    });
  }

  const { x, y, w, h, group, zoom, key, limit } = options;
  const hits = [];
  function collect(el, rect) {
    const result = { rect };
    if (action === "capture") {
      const id = key + "-" + hits.length;
      const data = snapshot(el);
      registry.set(id, { node: new WeakRef(el), last: data, log: [] });
      Object.assign(result, { id, data });
    }
    hits.push(result);
  }
  function bounds(el) {
    const r = el.getBoundingClientRect();
    const left = Math.max(0, r.left), top = Math.max(0, r.top);
    return { x: left * zoom, y: top * zoom, w: (Math.min(innerWidth, r.right) - left) * zoom,
      h: (Math.min(innerHeight, r.bottom) - top) * zoom };
  }
  if (!group) {
    const at = document.elementFromPoint(x / zoom, y / zoom);
    if (!at || at.closest(privateContent)) return [];
    const node = at.closest(clickable) || at.closest(semantic) || at;
    if (safe(node)) collect(node, bounds(node));
    return hits;
  }
  const candidates = [];
  let seen = 0;
  for (const el of document.querySelectorAll(semantic + ",div,span")) {
    if (++seen > 6000 || candidates.length >= 100) break;
    if (!el.matches(semantic) && (el.childElementCount || !el.firstChild || el.closest(semantic))) continue;
    const r = bounds(el);
    if (r.w < 2 || r.h < 2) continue;
    const left = Math.max(x, r.x), top = Math.max(y, r.y);
    const dx = Math.min(x + w, r.x + r.w) - left, dy = Math.min(y + h, r.y + r.h) - top;
    if (dx <= 0 || dy <= 0) continue;
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    const center = cx >= x - 1 && cx <= x + w + 1 && cy >= y - 1 && cy <= y + h + 1;
    if (!center && dx * dy < r.w * r.h * .5) continue;
    if (!safe(el) || !el.contains(document.elementFromPoint((left + dx / 2) / zoom, (top + dy / 2) / zoom))) continue;
    if (candidates.some(p => p.el.matches(clickable) && p.el.contains(el))) continue;
    candidates.push({ el, rect: r });
  }
  for (const { el, rect } of candidates) {
    if (candidates.some(p => p.el !== el && el.contains(p.el))) continue;
    collect(el, rect);
    if (hits.length >= limit) break;
  }
  return hits;
}
