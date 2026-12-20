/** Inline demos (#177): a reply's `cleo-demo` block runs in a sandboxed frame served from its own
 * scheme. A `srcdoc` or `blob:` frame would inherit the main window's CSP (`script-src 'self'`)
 * and lose its inline scripts; this scheme's responses carry their own, stricter policy. */
export const DEMO_SCHEME = "cleo-demo";
// Each mounted demo has its own host, so its own process: one demo that never returns (an endless
// loop) cannot hold up the demos loaded after it.
const DEMO_URL = /^cleo-demo:\/\/[a-z0-9]{8,40}\/\?d=/;
// Mirrors DEMO_MAX_BYTES in src/components/InlineDemo.tsx: UTF-8 bytes of the demo's HTML.
export const DEMO_MAX_BYTES = 256 * 1024;
export const DEMO_PRIVILEGES = { scheme: DEMO_SCHEME, privileges: { standard: true, secure: true } };
export const DEMO_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; "
  + "form-action 'none'; base-uri 'none'; sandbox allow-scripts";

// Injected before the demo, so it holds its own references to the frame's parent, postMessage,
// ResizeObserver and addEventListener before the demo's top-level names (`let parent`, `const top`,
// a global `function addEventListener`) can shadow or replace them. It says the document ran once
// the demo's own scripts have run (DOMContentLoaded), and reports its height to the reply. A demo
// whose scripts never return (an endless loop) never sends `ready`, and the reply times out.
const REPORTER = `<script>(function(){var w=window,p=w.parent,d=document,e=d.documentElement,`
  + `post=Function.prototype.call.bind(p.postMessage,p),on=EventTarget.prototype.addEventListener,ceil=Math.ceil,`
  + `RO=w.ResizeObserver;function h(){post({type:"cleo-demo:height",height:ceil(e.scrollHeight)},"*")}`
  + `on.call(w,"DOMContentLoaded",function(){post({type:"cleo-demo:ready"},"*");h();`
  + `try{new RO(h).observe(e)}catch(x){}},true);on.call(w,"load",h,true)})()</script>`;
const DOCTYPE = /<!doctype[^>]*>/iy;
const SPACE = /[\t\n\f\r ]*/y;
const COMMENT_END = /--!?>/g;

/** Purpose: Find where the demo's doctype ends, so the reporter goes after it and the demo keeps
 * standards mode. What the parser lets come before a doctype (a byte-order mark, whitespace,
 * comments, `<?…>` and `<!…>` bogus comments) is stepped over in one pass, without backtracking.
 * Input: the demo's HTML. Output: the offset just past the doctype, or 0 when there is none. */
function afterDoctype(html) {
  let at = html.startsWith("\uFEFF") ? 1 : 0;
  for (;;) {
    SPACE.lastIndex = at;
    SPACE.exec(html);
    at = SPACE.lastIndex;
    DOCTYPE.lastIndex = at;
    if (DOCTYPE.test(html)) return DOCTYPE.lastIndex;
    let end;
    if (html.startsWith("<!-->", at)) end = at + 5;
    else if (html.startsWith("<!--->", at)) end = at + 6;
    else if (html.startsWith("<!--", at)) {
      // A comment ends at the first `-->`, or `--!>`.
      COMMENT_END.lastIndex = at + 4;
      if (!COMMENT_END.exec(html)) return 0;
      end = COMMENT_END.lastIndex;
    } else if (html.startsWith("<?", at) || html.startsWith("<!", at)) {
      const close = html.indexOf(">", at + 2);
      if (close < 0) return 0;
      end = close + 1;
    } else return 0;
    at = end;
  }
}

/** Purpose: Put the reporter in front of the demo. Input: the demo's HTML. Output: the served
 * document: after its doctype (and whatever precedes it) if there is one, otherwise at the very start. */
function withReporter(html) {
  const split = afterDoctype(html);
  return `${html.slice(0, split)}${REPORTER}${html.slice(split)}`;
}

const headers = { "Content-Security-Policy": DEMO_CSP, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer" };

/** Purpose: Serve one demo. Input: a `cleo-demo://<id>/?d=<base64url HTML>` request.
 * Output: the HTML under the demo CSP, or a plain error the reply reports as a failed load. */
export function demoResponse(request) {
  const url = new URL(request.url);
  const encoded = DEMO_URL.test(request.url) && url.pathname === "/" ? url.searchParams.get("d") : null;
  const html = encoded && /^[A-Za-z0-9_-]+$/.test(encoded) ? Buffer.from(encoded, "base64url") : null;
  if (!html?.length || html.length > DEMO_MAX_BYTES) {
    return new Response("Demo unavailable", { status: 404, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
  }
  return new Response(withReporter(html.toString("utf8")),
    { status: 200, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
}

/** Purpose: Keep a demo frame on its own scheme. The main window's `frame-src` also admits
 * `cleo-file:` (PDF previews), so a demo could otherwise navigate itself onto workspace files.
 * Input: the main window's webContents. Output: subframe navigations away from a demo are cancelled. */
export function guardDemoFrames(webContents) {
  webContents.on("will-frame-navigate", event => {
    if (event.isMainFrame) return;
    const current = event.frame?.url ?? "";
    if (current.startsWith(`${DEMO_SCHEME}:`) && !DEMO_URL.test(event.url)) event.preventDefault();
  });
}
