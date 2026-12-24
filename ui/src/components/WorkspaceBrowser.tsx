import { useLayoutEffect, useRef, type RefObject } from "react";
import { Globe, Hand, PanelRightClose, Play, Square } from "lucide-react";
import { t as tr } from "../../electron/i18n.mjs";
import { BuiltInBrowser, useModalOpen, type useComputerState } from "./ComputerPanel";
import type { ComputerState } from "../computer-types";
import type { Thread } from "../types";

export type Computer = ReturnType<typeof useComputerState>;
export function pages(state: ComputerState | null, threads: Map<string, Thread>, groups: Record<string, string | null>) {
  return Object.entries(state?.browser.contexts ?? {}).flatMap(([owner, context]) =>
    (context.hibernated?.tabs ?? context.tabs).flatMap((tab) => {
      if (!tab.id) return [];
      const id = "@browser:" + encodeURIComponent(owner) + ":" + (tab.viewId || tab.id);
      const entry = state?.threads[owner];
      return [
        {
          id,
          owner,
          nativeId: tab.id,
          context,
          group: Object.hasOwn(groups, id) ? groups[id] : (threads.get(owner)?.projectId ?? null),
          title: tab.title || (tab.url !== "about:blank" && tab.url) || tr("computerpanel.new_tab"),
          url: tab.url,
          active: context.activeTabId === tab.id,
          engaged: !!entry?.browserActive && entry.mode === "browser" && context.activeTabId === tab.id,
          paused: entry?.browserControl === "user",
        },
      ];
    }),
  );
}
export type WebTab = ReturnType<typeof pages>[number];

// Native child views are above the DOM. Submit both rectangles atomically and
// detach them while a modal, drag preview or the overflow menu covers the page.
export function useBrowserViews(area: RefObject<HTMLDivElement | null>, activeId: string, enabled: boolean, blocked: boolean) {
  const modal = useModalOpen();
  const previous = useRef("");

  const hidden = modal || blocked;
  useLayoutEffect(() => {
    const bridge = window.cleoDesktop;
    if (!bridge?.computer || !enabled || !area.current) return;
    const root = area.current;
    const report = () => {
      const views =
        hidden || document.hidden
          ? []
          : Array.from(root.querySelectorAll<HTMLElement>("[data-native-id]")).flatMap((node) => {
              const bounds = node.querySelector(".browser-viewport")?.getBoundingClientRect();
              if (!bounds || bounds.width < 1 || bounds.height < 1) return [];
              const { x, y, width, height } = bounds;
              return [{ threadId: node.dataset.owner, tabId: node.dataset.nativeId, rect: { x, y, width, height } }];
            });
      const params = { threadId: activeId || null, views };
      const key = JSON.stringify(params);
      if (previous.current === key) return;
      previous.current = key;
      void bridge.computer?.("viewport", params).catch(() => {
        if (previous.current === key) previous.current = "";
      });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(root);
    root.querySelectorAll(".browser-viewport").forEach((node) => observer.observe(node));
    document.addEventListener("visibilitychange", report);
    // Position-only changes during sidebar animations do not fire a resize.
    const interval = window.setInterval(report, 200);
    return () => {
      observer.disconnect();
      clearInterval(interval);
      document.removeEventListener("visibilitychange", report);
    };
  });
  useLayoutEffect(() => {
    if (!enabled) return;
    return () => {
      previous.current = "";
      void window.cleoDesktop?.computer?.("viewport", { threadId: null, views: [] }).catch(() => {});
    };
  }, [enabled]);
}

export function WorkspaceBrowser({
  web,
  computer,
  targetId,
  label,
  hide,
}: {
  web: WebTab;
  computer: Computer;
  targetId: string;
  label: string;
  hide: () => void;
}) {
  const { state, act, busy } = computer;
  if (!state) return null;
  const { owner, context, nativeId, engaged, paused } = web;
  return (
    <>
      <div className="web-head">
        <Globe size={13} />
        <span title={web.title}>{web.title}</span>
        <small>{label}</small>
        {engaged && (
          <>
            <button
              disabled={busy}
              onClick={() => void act(paused ? "handback" : "takeover", { threadId: owner, target: "browser" })}
            >
              {paused ? <Play size={13} /> : <Hand size={13} />}
              {tr(paused ? "computerpanel.return_control_to_ai" : "computerpanel.take_over")}
            </button>
            <button
              className="icon-button"
              disabled={busy}
              title={tr("computerpanel.stop")}
              onClick={() => void act("stop", { threadId: owner })}
            >
              <Square size={12} />
            </button>
          </>
        )}
        <button className="icon-button" title={tr("tabs.hide_page")} onClick={hide}>
          <PanelRightClose size={15} />
        </button>
      </div>
      <BuiltInBrowser
        threadId={owner}
        browser={{
          ...state.browser,
          ...context,
          downloads: context.downloads.filter((d) => d.tabId === nativeId),
          notices: context.notices.filter((n) => !n.tabId || n.tabId === nativeId),
        }}
        deckTab={nativeId}
        targetId={targetId}
        state={state}
        act={act}
        agentActive={engaged && !paused}
        visible
        expanded={false}
      />
    </>
  );
}
