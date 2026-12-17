import { CircleAlert, LoaderCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { t as tr } from "../i18n";

/** Inline demos (#177): an assistant reply's `cleo-demo` fenced block, a self-contained HTML
 * document, runs in place in a sandboxed frame. The frame loads from the `cleo-demo:` scheme
 * (electron/demo-frame.mjs), whose responses carry the demo's own CSP: no network, no files. */
export const DEMO_LANGUAGE = "cleo-demo";
// Mirrors DEMO_MAX_BYTES in electron/demo-frame.mjs: UTF-8 bytes of the demo's HTML.
export const DEMO_MAX_BYTES = 256 * 1024;
export const DEMO_LOAD_TIMEOUT_MS = 10_000;
const MIN_HEIGHT = 80;
const MAX_HEIGHT = 720;
const DEFAULT_HEIGHT = 320;

type DemoSource = { query: string } | { error: "empty" | "too_large" };

/** Purpose: Encode one demo. Input: its HTML. Output: the frame URL's query, or why it cannot load. */
export function demoSource(html: string): DemoSource {
  if (!html.trim()) return { error: "empty" };
  const bytes = new TextEncoder().encode(html);
  if (bytes.length > DEMO_MAX_BYTES) return { error: "too_large" };
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return { query: `?d=${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}` };
}

/** Purpose: Whether a fenced block in `source` has its closing fence, so a reply still streaming
 * never runs half a demo. Input: the markdown and the block's offsets. Output: closed or not. */
export function fenceClosed(source: string, start?: number, end?: number): boolean {
  if (start === undefined || end === undefined) return false;
  const lines = source.slice(start, end).split("\n");
  const strip = (line: string) => line.replace(/^\s*(?:>\s?)*\s*/, "");
  const open = /^(`{3,}|~{3,})/.exec(strip(lines[0]))?.[1];
  const close = /^(`{3,}|~{3,})\s*$/.exec(strip(lines[lines.length - 1]))?.[1];
  return lines.length > 1 && Boolean(open && close && close[0] === open[0] && close.length >= open.length);
}

const NOTICES = {
  pending: "inlinedemo.pending", empty: "inlinedemo.empty", too_large: "inlinedemo.too_large", failed: "inlinedemo.failed",
} as const;

function DemoNotice({ state }: { state: "pending" | "empty" | "too_large" | "failed" }) {
  const pending = state === "pending";
  return <div className={`inline-demo-notice ${pending ? "pending" : "failed"}`} data-testid="inline-demo-notice" data-state={state}
    role={pending ? "status" : "alert"}>
    {pending ? <LoaderCircle className="spin" size={14} /> : <CircleAlert size={14} />}
    <span>{tr(NOTICES[state])}</span>
  </div>;
}

/** Purpose: Show a reply's demo in place. Input: its HTML and whether its block is complete.
 * Output: a placeholder while it streams, a failure notice, or the running demo. Once mounted the
 * frame is kept while the rest of the reply streams: its props, and so its URL, do not change. */
export function InlineDemo({ html, complete }: { html: string; complete: boolean }) {
  const source = useMemo(() => complete ? demoSource(html) : null, [html, complete]);
  if (!source) return <DemoNotice state="pending" />;
  if ("error" in source) return <DemoNotice state={source.error} />;
  return <DemoFrame query={source.query} />;
}

function DemoFrame({ query }: { query: string }) {
  // A host of its own per mount, so its own process (electron/demo-frame.mjs).
  const [host] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, "0")).join(""));
  const src = `cleo-demo://${host}/${query}`;
  const frame = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  useEffect(() => {
    setState("loading");
    const receive = (event: MessageEvent) => {
      // Only this frame speaks for this demo; its messages are data, never trusted beyond that.
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = event.data as { type?: unknown; height?: unknown } | null;
      if (data?.type === "cleo-demo:ready") setState(current => current === "loading" ? "ready" : current);
      if (data?.type === "cleo-demo:height" && typeof data.height === "number" && Number.isFinite(data.height)) {
        setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(data.height))));
      }
    };
    window.addEventListener("message", receive);
    const timer = window.setTimeout(() => setState(current => current === "loading" ? "failed" : current), DEMO_LOAD_TIMEOUT_MS);
    return () => { window.removeEventListener("message", receive); window.clearTimeout(timer); };
  }, [src]);
  if (state === "failed") return <DemoNotice state="failed" />;
  return <div className="inline-demo" data-testid="inline-demo" data-state={state}>
    {state === "loading" && <div className="inline-demo-notice pending" role="status"><LoaderCircle className="spin" size={14} /><span>{tr("inlinedemo.loading")}</span></div>}
    <iframe ref={frame} src={src} sandbox="allow-scripts" referrerPolicy="no-referrer" title={tr("inlinedemo.title")}
      style={{ height }} />
  </div>;
}
