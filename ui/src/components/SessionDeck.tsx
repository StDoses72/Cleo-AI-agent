import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
  type DragEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  FolderClosed,
  Globe,
  ArrowLeftRight,
  GitBranch,
  CircleAlert,
  CircleCheck,
  MessageCircleQuestion,
  Layers,
  LoaderCircle,
  MessageCircle,
  PanelLeftClose,
  PanelRightClose,
  Pin,
  PinOff,
  Plus,
  X,
  GitPullRequest,
} from "lucide-react";
import type { Thread, Project } from "../types";
import { closeTab, selectedTab, TAB_MIME, worktreeParentPath, type Tabs } from "../session-tabs";
import { projectLabel } from "../runtime-labels";
import { pages, useBrowserViews, WorkspaceBrowser, type WebTab, type Computer } from "./WorkspaceBrowser";
import { t as tr } from "../../electron/i18n.mjs";
import { activate, dropInto, isPage, openInDeck, putAt, sessionLayout, single, type View, type Zone } from "../workspace-layout";
import { AllTabs, type TabItem } from "./AllTabs";
type Props = {
  tabs: Tabs;
  threads: Thread[];
  projects: Project[];
  unread: string[];
  onChange: (next: Tabs) => void;
  onNew: (id?: string) => void;
  onWeb: (open: boolean) => void;
  renderPane: (i: number) => ReactNode;
  computer: Computer;
  assignments: Record<string, string | null>;
  setAssignments: Dispatch<SetStateAction<Record<string, string | null>>>;
  pullRequests: Record<string, number | null>;
};
type Menu = { x: number; y: number; group?: string; target?: string };
type Drag = { id: string; group?: boolean; over?: string; map?: boolean };
type Group = { id: string; project: string; badge: string; branch: string; items: TabItem[] };
const transfer = "application/x-cleo-deck-tab";
const FREE = "ungrouped";

function Status({ thread, unread }: { thread?: Thread; unread: boolean }) {
  if (thread?.waitingFor === "question") return <MessageCircleQuestion className="tab-waiting" size={13} />;
  if (thread?.waitingFor || thread?.status === "attention") return <CircleAlert className="tab-waiting" size={13} />;
  if (thread?.status === "running") return <LoaderCircle className="spin tab-running" size={13} />;
  if (unread) return <i className="tab-unread" />;
  if (thread?.status === "completed") return <CircleCheck className="tab-done" size={12} />;
  return <MessageCircle size={12} />;
}

const getTitle = (name: string, mode: string, branch: string) => [name, mode, branch].filter(Boolean).join(" · ");
function tabIcon(tab: TabItem) {
  return tab.running ? (
    <LoaderCircle size={13} className="spin tab-running" />
  ) : tab.kind === "browser" ? (
    <Globe size={13} />
  ) : (
    <MessageCircle size={12} />
  );
}
function mark(badge: string) {
  return badge.startsWith("PR") ? (
    <GitPullRequest size={12} />
  ) : badge === "Worktree" ? (
    <GitBranch size={12} />
  ) : (
    <FolderClosed size={12} />
  );
}
function scrollToTab(el: HTMLElement | null) {
  if (!el) return;
  const strip = el.closest<HTMLElement>(".session-scroll");
  if (!strip) return;
  const r = el.getBoundingClientRect(),
    s = strip.getBoundingClientRect();
  const header = el.closest(".session-group")?.querySelector<HTMLElement>(".group-head");
  const offset = header?.offsetWidth || 0;
  const left = s.left + (offset + r.width + 6 < strip.clientWidth ? offset : 0);
  if (r.left < left) strip.scrollLeft += r.left - left - 4;
  else if (r.right > s.right - 3) strip.scrollLeft += r.right - s.right + 6;
}

export function SessionDeck({
  tabs,
  threads,
  projects,
  unread,
  onChange,
  onNew,
  onWeb,
  renderPane,
  computer,
  pullRequests,
  assignments,
  setAssignments,
}: Props) {
  const root = useRef<HTMLDivElement>(null),
    rail = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null),
    allButton = useRef<HTMLButtonElement>(null);
  const activeId = selectedTab(tabs);
  const [view, setView] = useState<View>(() => tabs.focusedPage ? single(tabs.focusedPage)
    : { ids: tabs.panes.map((p) => p.selected), focus: tabs.focus });
  const [sidebarDrag, setSidebarDrag] = useState(false);
  const [opening, setOpening] = useState<{ owner: string; tabId: string; group?: string | null; add?: boolean }>();
  const [folded, setFolded] = useState(() => new Set(tabs.panes[0].folded));
  const [menu, setMenu] = useState<Menu>(),
    [all, setAll] = useState(false);
  const [drag, setDrag] = useState<Drag>(),
    [ratio, setRatio] = useState(50);
  const [isResizing, setResize] = useState(false);
  const [edges, setEdges] = useState([false, false]);
  const [notice, setNotice] = useState(""),
    timer = useRef(0);
  const [width, setWidth] = useState(0);
  const [webPins, setPins] = useState<string[]>([]);
  const [order, setOrder] = useState<string[]>([]);
  const [sessionOrder, setSessionOrder] = useState<string[]>([]);
  const lastTarget = useRef<string | undefined>(undefined);
  const byId = new Map(threads.map((t) => [t.id, t]));
  const projectId = byId.get(activeId)?.projectId || tabs.draftProject || projects[0]?.id;
  const browserPages = pages(computer.state, byId, assignments);
  const web = browserPages.filter(page => tabs.pages.includes(page.id));
  const targetId = activeId || "draft:" + tabs.draftProject;
  const badgeFor = (p?: Project) => {
    const number = p && pullRequests[p.id];
    return number ? "PR #" + number : p && worktreeParentPath(p) ? "Worktree" : "Main";
  };
  const nameOf = (p: Project) => worktreeParentPath(p)?.split("/").pop() || projectLabel(p) || "Cleo";
  const nativeIds = tabs.panes.flatMap((p) => p.ids);
  const openSessions = new Set(nativeIds);
  const allSessions = [...new Set([...sessionOrder, ...nativeIds])].filter((id) => openSessions.has(id));
  const split = view.ids.length === 2;
  const compact = width > 0 && width < 615;
  const focused = view.ids[view.focus];
  const hasWeb = view.ids.some(isPage);
  useBrowserViews(area, activeId, !!computer.state?.browser.contexts, !!drag || sidebarDrag || isResizing || all || !!menu);
  const groupFor = (id: string) =>
    isPage(id) ? web.find((t) => t.id === id)?.group : byId.get(id)?.projectId || tabs.draftProject;
  const side = (id: string) =>
    split && view.ids.includes(id) ? (view.ids[0] === id ? ("left" as const) : ("right" as const)) : undefined;
  const groups: Group[] = [];
  const buildWebTab = (w: WebTab, g?: Group): TabItem => ({
    id: w.id,
    kind: "browser",
    groupId: g?.id || null,
    project: g?.project || "",
    badge: g?.badge || "",
    branch: g?.branch,
    title: w.title,
    url: w.url,
    pinned: webPins.includes(w.id),
    active: view.ids.includes(w.id),
    running: w.engaged && !w.paused,
    side: side(w.id),
  });
  for (const p of projects) {
    const g: Group = { id: p.id, project: nameOf(p), badge: badgeFor(p), branch: p.branch || "", items: [] };
    for (const id of allSessions) {
      const t = byId.get(id);
      if ((t?.projectId ?? tabs.draftProject) !== p.id) continue;
      g.items.push({
        id,
        title: t?.title || tr("conversation.new_task"),
        groupId: p.id,
        project: g.project,
        badge: g.badge,
        branch: g.branch,
        kind: "session",
        active: view.ids.includes(id),
        side: side(id),
        pinned: tabs.pinned.includes(id),
        running: t?.status === "running",
      });
    }
    for (const w of web) if (w.group === g.id) g.items.push(buildWebTab(w, g));
    g.items.sort((a, b) => Number(b.pinned) - Number(a.pinned));
    if (g.items.length) groups.push(g);
  }
  const loose = web.filter((w) => !groups.some((g) => g.id === w.group)).map((w) => buildWebTab(w));
  const units = new Map<string, Group | TabItem>();
  for (const g of groups) units.set(g.id, g);
  for (const tab of loose) units.set(tab.id, tab);
  const keys = [...new Set([...order, ...units.keys()])].filter((id) => units.has(id));
  const row = keys.map((id) => units.get(id)!);
  const items = row.flatMap((unit) => ("items" in unit ? unit.items : [unit]));
  const itemById = (id: string) => items.find((t) => t.id === id);

  function tip(message: string) {
    clearTimeout(timer.current);
    setNotice(message);
    timer.current = window.setTimeout(() => setNotice(""), 1900);
  }
  function expand(id: string) {
    setFolded((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }
  function toggleGroup(id: string) {
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function updateEdges() {
    const el = rail.current;
    if (!el) return;
    const left = el.scrollLeft > 1,
      right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((prev) => (prev[0] === left && prev[1] === right ? prev : [left, right]));
  }
  function reveal(id: string) {
    lastTarget.current = id;
    requestAnimationFrame(() => {
      if (lastTarget.current !== id) return;
      scrollToTab(root.current?.querySelector<HTMLElement>('[data-tab-id="' + CSS.escape(id) + '"]') || null);
      updateEdges();
    });
  }
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      setWidth(area.current?.clientWidth || 0);
      updateEdges();
      if (lastTarget.current !== undefined) reveal(lastTarget.current);
    });
    observer.observe(area.current!);
    observer.observe(rail.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    updateEdges();
  });
  useLayoutEffect(() => {
    onWeb(hasWeb);
  }, [hasWeb, onWeb]);
  useEffect(() => {
    if (computer.error) tip(computer.error);
  }, [computer.error]);
  useEffect(() => () => clearTimeout(timer.current), []);
  function applyView(next: View, source = tabs) {
    present(next, sessionLayout(source, next), source !== tabs);
  }
  function present(next: View, native: Tabs, layoutChanged: boolean) {
    setView(next);
    if (
      layoutChanged ||
      tabs.focusedPage !== native.focusedPage ||
      tabs.focus !== native.focus ||
      tabs.panes.length !== native.panes.length ||
      tabs.panes.some((p, i) => p.selected !== native.panes[i].selected)
    )
      onChange(native);
    const target = next.ids[next.focus];
    const group = groupFor(target);
    if (group) expand(group);
    reveal(target);
  }
  function openTab(id: string, add = false, from = view) {
    const next = openInDeck(tabs, from, id, add);
    present(next.view, next.tabs, true);
  }
  // Sidebar selection, new sessions, and closes from outside the strip.
  const previousSession = useRef(activeId);
  useLayoutEffect(() => {
    const changed = activeId !== previousSession.current;
    previousSession.current = activeId;
    const missing = view.ids.filter((id) => isPage(id) ? !tabs.pages.includes(id) : !openSessions.has(id));
    // Keep an in-place replacement in its original position after a manual reorder.
    if (sessionOrder.length && missing.length) {
      setSessionOrder(allSessions.includes(activeId) && !sessionOrder.includes(activeId)
        ? sessionOrder.map(id => id === missing[0] ? activeId : id).filter(id => openSessions.has(id))
        : sessionOrder.filter(id => openSessions.has(id)));
    }
    if (missing.length) {
      const kept = view.ids.filter((id) => !missing.includes(id));
      if (kept.length && kept.includes(activeId)) applyView(single(activeId));
      else if (kept.length) applyView(dropInto(view, activeId, view.ids[0] === missing[0] ? "left" : "right"));
      else applyView(single(activeId));
    } else if (changed && !tabs.focusedPage && !view.ids.includes(activeId)) {
      applyView(activate(view, activeId));
    } else if (changed && !tabs.focusedPage && focused !== activeId) {
      setView({ ...view, focus: view.ids.indexOf(activeId) });
    }
  }, [activeId, allSessions.join("|"), tabs.pages]);

  function focusSlot(index: number) {
    if (view.focus === index || drag) return;
    applyView({ ...view, focus: index });
  }
  function hideSlot(id: string) {
    const other = view.ids.find((item) => item !== id);
    if (other !== undefined) applyView(single(other));
    else openTab(activeId);
  }
  function select(id: string) {
    setAll(false);
    setMenu(undefined);
    const page = browserPages.find((t) => t.id === id);
    if (page && !page.active && !page.context.hibernated)
      void computer.act("browser", { action: "activate", threadId: page.owner, tabId: page.nativeId });
    openTab(id);
  }
  // Grouping only changes the strip. Storage and permissions stay with the
  // original browser context, even when dragging the page to another project.
  async function makeWeb(group: string | null) {
    const session = !group || group === projectId ? activeId : allSessions.find((id) => byId.get(id)?.projectId === group);
    const owner = session || "!manual-" + crypto.randomUUID();
    const state = await computer.act("browser", { action: "newTab", threadId: owner });
    if (state?.createdTabId) setOpening({ owner, tabId: state.createdTabId, group, add: group === null });
  }
  useEffect(() => {
    const open = (event: Event) => setOpening((event as CustomEvent).detail);
    window.addEventListener("cleo:open-preview", open);
    return () => window.removeEventListener("cleo:open-preview", open);
  }, []);
  useEffect(() => {
    const show = () => select(activeId);
    window.addEventListener("cleo:reveal-session", show);
    return () => window.removeEventListener("cleo:reveal-session", show);
  });
  const presented = useRef(new Map<string, string>());
  const picked = useRef<number | undefined>(undefined);
  const elements = computer.state?.elements;
  useLayoutEffect(() => {
    if (!computer.state?.browser.contexts) return;
    const openIds = new Set(browserPages.map((t) => t.id));
    if (Object.keys(assignments).some((id) => !openIds.has(id)))
      setAssignments((old) => Object.fromEntries(Object.entries(old).filter(([id]) => openIds.has(id))));
    const selection = elements?.selectionId;
    const changed = selection !== undefined && picked.current !== undefined && selection > picked.current;
    picked.current = selection;
    if (changed && elements?.lastTargetId === targetId) {
      if (!openSessions.has(activeId)) openTab(activeId);
      else if (!view.ids.includes(activeId))
        applyView(split ? dropInto(view, activeId, view.focus === 0 ? "right" : "left") : dropInto(view, activeId, "left"));
      else if (compact) select(activeId);
      return;
    }
    if (opening) {
      const page = browserPages.find((t) => t.owner === opening.owner && t.nativeId === opening.tabId);
      if (page) {
        if (opening.group !== undefined) setAssignments((old) => ({ ...old, [page.id]: opening.group! }));
        setOpening(undefined);
        openTab(page.id, opening.add);
        return;
      }
    }
    const remaining = tabs.pages.filter(id => openIds.has(id));
    if (remaining.length !== tabs.pages.length) {
      const visible = view.ids.filter(id => !isPage(id) || openIds.has(id));
      applyView(visible.length === view.ids.length ? view : single(visible[0] ?? remaining[0] ?? activeId),
        { ...tabs, pages: remaining });
      return;
    }
    const agentPage = browserPages.find((t) => t.owner === activeId && t.engaged && !t.paused);
    if (!computer.state.threads[activeId]?.running) presented.current.delete(activeId);
    if (agentPage) {
      const key = byId.get(activeId)?.activeRunId || agentPage.id;
      if (presented.current.get(activeId) !== key) {
        presented.current.set(activeId, key);
        if (!view.ids.includes(agentPage.id) && !split) openTab(agentPage.id);
      } else if (hasWeb && !view.ids.includes(agentPage.id)) {
        const old = web.find((t) => t.owner === activeId && view.ids.includes(t.id));
        if (old) {
          openTab(agentPage.id, false, { ...view, focus: view.ids.indexOf(old.id) });
        }
      }
    }
  }, [computer.state, opening, activeId]);
  function close(id: string) {
    const browser = isPage(id);
    const lastSession = !browser && nativeIds.length === 1 && tabs.pages.length > 0;
    const nextTabs = browser ? { ...tabs, pages: tabs.pages.filter(page => page !== id) }
      : lastSession ? { ...tabs, pinned: [], panes: [{ ...tabs.panes[0], ids: [] }] }
      : closeTab(tabs, id);
    if (browser) {
      const page = browserPages.find((t) => t.id === id);
      if (page) void computer.act("browser", { action: "close", threadId: page.owner, tabId: page.nativeId });
      setPins((old) => old.filter((t) => t !== id));
    }
    if (view.ids.includes(id)) {
      const keep = view.ids.find((item) => item !== id);
      const replacement = !browser && split ? allSessions.find((x) => x && x !== id && x !== keep) : undefined;
      applyView(
        replacement !== undefined
          ? dropInto(view, replacement, id === view.ids[0] ? "left" : "right")
          : single(keep ?? (lastSession || !nativeIds.length ? nextTabs.pages[0] : undefined) ?? selectedTab(nextTabs)),
        nextTabs,
      );
    } else {
      // With two web views the native workspace still has a background session.
      // Closing it must not be interpreted as a request to display its neighbour.
      previousSession.current = selectedTab(nextTabs);
      onChange(nextTabs);
    }
    setMenu(undefined);
  }
  function pin(t: TabItem) {
    const flip = (ids: string[]) => (ids.includes(t.id) ? ids.filter((x) => x !== t.id) : [...ids, t.id]);
    if (t.kind === "browser") {
      setPins(flip(webPins));
      if (!t.groupId && !t.pinned) setOrder(putAt(keys, t.id, keys[0]));
    } else onChange({ ...tabs, pinned: flip(tabs.pinned) });
    setMenu(undefined);
    reveal(t.id);
  }
  function addMenu(e: MouseEvent<HTMLButtonElement>, group?: string) {
    const r = e.currentTarget.getBoundingClientRect();
    setAll(false);
    setMenu((prev) =>
      prev && prev.target === undefined && prev.group === group
        ? undefined
        : { x: Math.min(innerWidth - 225, r.right - 22), y: r.bottom + 6, group },
    );
  }
  function newSession(id?: string) {
    setMenu(undefined);
    if (id) expand(id);
    openTab("", !menu?.group);
    onNew(id);
  }
  function moveWeb(id: string, dest: string, anchor?: string, after = false) {
    const group = dest === FREE ? null : dest;
    setAssignments((old) => ({ ...old, [id]: group }));
    if (group) {
      expand(group);
      setOrder(keys.filter((k) => k !== id));
    } else setOrder(putAt(keys, id, anchor, after));
    reveal(id);
    const target = groups.find((g) => g.id === group);
    if (target) tip(tr("tabs.moved") + target.project + " · " + target.badge);
    else if (groupFor(id)) tip(tr("tabs.removed"));
  }

  useEffect(() => {
    const start = (e: globalThis.DragEvent) => {
      if (e.dataTransfer?.types.includes(TAB_MIME)) setSidebarDrag(true);
    };
    const clear = () => {
      setSidebarDrag(false);
      setDrag(undefined);
      setAll(false);
    };
    const outside = (e: globalThis.PointerEvent) => {
      if (!(e.target as Element).closest(".deck-menu,.group-add,.global-add")) setMenu(undefined);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        clear();
        setMenu(undefined);
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setMenu(undefined);
        setAll((v) => !v);
      }
    };
    window.addEventListener("dragstart", start);
    window.addEventListener("drop", clear);
    window.addEventListener("dragend", clear);
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("dragstart", start);
      window.removeEventListener("drop", clear);
      window.removeEventListener("dragend", clear);
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", key, true);
    };
  }, []);
  function beginDrag(e: DragEvent, id: string, group = false) {
    setMenu(undefined);
    e.dataTransfer.setData(transfer, id);
    e.dataTransfer.effectAllowed = "move";
    setDrag({ id, group });
  }
  function over(e: DragEvent, key: string, map = false) {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    if (drag && (key !== drag.over || !!drag.map !== map)) setDrag({ ...drag, over: key, map });
  }
  function railTarget(e: DragEvent) {
    if (!drag) return null;
    const el = (e.target as Element).closest<HTMLElement>("[data-unit]");
    const unit = el?.dataset.unit;
    if (!drag.group && !isPage(drag.id)) {
      const target = (e.target as Element).closest<HTMLElement>("[data-kind=session]")?.dataset.tabId;
      if (target === undefined || groupFor(target) !== groupFor(drag.id)) return null;
      return { key: "talk:" + target, session: target };
    }
    if (!el || !unit) return { key: "after:" + keys.at(-1), anchor: keys.at(-1), after: true };
    const r = el.getBoundingClientRect(),
      dx = e.clientX - r.left;
    // Inside a folder joins it. A narrow insertion line at the edges means a sibling tab.
    if (!drag.group && el.dataset.group && dx > 11 && dx < r.width - 11) {
      return { key: "group:" + unit, folder: unit };
    }
    const after = dx >= r.width / 2;
    return { key: (after ? "after:" : "before:") + unit, anchor: unit, after };
  }
  function sidebarSession(e: DragEvent) {
    try {
      const ids = JSON.parse(e.dataTransfer.getData(TAB_MIME));
      if (Array.isArray(ids) && ids.length === 1 && byId.has(ids[0])) return ids[0] as string;
    } catch { /* Not a local sidebar session. */ }
  }
  function dropOnRail(e: DragEvent) {
    if (!drag) {
      if (!e.dataTransfer.types.includes(TAB_MIME)) return;
      e.preventDefault();
      const id = sidebarSession(e);
      if (id) openTab(id, true);
      return;
    }
    const dest = railTarget(e);
    e.preventDefault();
    if (!dest) return;
    if (dest.session !== undefined) setSessionOrder(putAt(allSessions, drag.id, dest.session));
    else if (drag.group) setOrder(putAt(keys, drag.id, dest.anchor, dest.after));
    else moveWeb(drag.id, dest.folder ?? FREE, dest.anchor, dest.after);
    setDrag(undefined);
  }
  function insertion(unit: string) {
    return drag?.over === "before:" + unit ? " before-unit" : drag?.over === "after:" + unit ? " after-unit" : "";
  }
  function paneTarget(e: DragEvent): Zone {
    const bounds = area.current!.getBoundingClientRect();
    const x = (e.clientX - bounds.left) / bounds.width;
    if (!split) return x < 0.25 ? "left" : x > 0.75 ? "right" : "center";
    const bar = area.current!.querySelector(".session-divider")?.getBoundingClientRect();
    const cut = bar ? bar.left + bar.width / 2 : bounds.left + bounds.width / 2;
    return e.clientX < cut ? "left" : "right";
  }
  const canPlace = (e: DragEvent) => !drag?.group && !!(drag || e.dataTransfer.types.includes(TAB_MIME));
  function placeTab(id: string, zone: Zone) {
    setAll(false);
    setDrag(undefined);
    setMenu(undefined);
    const next = dropInto(view, id, zone);
    applyView(next);
    if (next.ids.length > 1 && id !== view.ids[next.focus] && view.ids.includes(id)) tip(tr("tabs.swapped"));
  }
  function dropOnPane(e: DragEvent) {
    if (!canPlace(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const id = drag?.id ?? sidebarSession(e);
    setSidebarDrag(false);
    if (id === undefined) return;
    const zone = paneTarget(e);
    if (!drag && zone === "center") openTab(id, true);
    else if (drag && isPage(id) && !tabs.pages.includes(id)) openTab(id);
    else if (!drag || itemById(id)) placeTab(id, zone);
  }

  function renderTab(t: TabItem) {
    const standalone = t.kind === "browser" && !t.groupId;
    return (
      <div
        key={t.id}
        role="tab"
        data-unit={standalone ? t.id : undefined}
        data-focus={t.id === focused}
        className={
          "session-tab " +
          (standalone ? "loose " : "") +
          (t.kind === "browser" ? "web-tab" : "talk-tab") +
          (standalone ? insertion(t.id) : "") +
          (drag?.over === "talk:" + t.id ? " before-unit" : "")
        }
        draggable={!!t.id}
        data-tab-id={t.id}
        data-kind={t.kind}
        aria-label={t.title}
        tabIndex={0}
        aria-selected={t.active}
        title={[t.title, t.url, t.groupId ? getTitle(t.project, t.badge, t.branch || "") : tr("tabs.ungrouped")]
          .filter(Boolean)
          .join(" · ")}
        onClick={() => select(t.id)}
        onDragStart={(e) => beginDrag(e, t.id)}
        onDragEnd={() => setDrag(undefined)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            select(t.id);
          }
          if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
            const available = items.filter((i) => !i.groupId || !folded.has(i.groupId));
            const idx = available.findIndex((item) => item.id === t.id);
            const next = available[(idx + available.length + (e.key === "ArrowLeft" ? -1 : 1)) % available.length];
            e.preventDefault();
            select(next.id);
            requestAnimationFrame(() =>
              root.current?.querySelector<HTMLElement>('[data-tab-id="' + CSS.escape(next.id) + '"]')?.focus(),
            );
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!t.id) return;
          setMenu({ target: t.id, x: Math.min(innerWidth - 214, e.clientX), y: e.clientY });
        }}
        onAuxClick={(e) => {
          if (e.button === 1) close(t.id);
        }}
      >
        {t.kind === "session" ? <Status thread={byId.get(t.id)} unread={unread.includes(t.id)} /> : tabIcon(t)}
        <span>{t.title}</span>
        {t.side && <small className="side-flag">{t.side === "left" ? tr("tabs.left") : tr("tabs.right")}</small>}
        {t.id && (
          <button
            type="button"
            className={"pin-tab " + (t.pinned ? "fixed" : "")}
            title={t.pinned ? tr("tabs.unpin") : tr("tabs.pin")}
            onClick={(e) => {
              e.stopPropagation();
              pin(t);
            }}
          >
            <Pin size={11} />
          </button>
        )}
        <button
          type="button"
          aria-label={tr("tabs.close_name", { p0: t.title })}
          title={t.kind === "session" ? tr("tabs.close") : tr("tabs.close_page")}
          onClick={(e) => {
            e.stopPropagation();
            close(t.id);
          }}
        >
          <X size={12} />
        </button>
      </div>
    );
  }
  function renderGroup(g: Group) {
    const collapsed = folded.has(g.id),
      selected = g.items.some((t) => t.active);
    const extra = g.badge === "Worktree" ? "worktree" : g.badge.startsWith("PR") ? "deck-pr" : "";
    const name = getTitle(g.project, g.badge, g.branch);
    return (
      <div
        key={g.id}
        data-group={g.id}
        data-unit={g.id}
        className={[
          "session-group",
          extra,
          selected ? "current" : "",
          collapsed ? "folded" : "",
          drag?.over === "group:" + g.id ? "drop-target" : "",
          menu?.group === g.id ? "has-menu" : "",
          insertion(g.id),
        ].join(" ")}
      >
        <div className="group-head">
          <button
            type="button"
            className="session-folder"
            draggable
            onDragStart={(e) => beginDrag(e, g.id, true)}
            title={name}
            aria-expanded={!collapsed}
            onClick={() => toggleGroup(g.id)}
          >
            {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
            {mark(g.badge)}
            <span>{g.project}</span>
            <small>{g.badge}</small>
            {collapsed && <em>{g.items.length}</em>}
          </button>
          <button
            type="button"
            className="group-add"
            aria-haspopup="menu"
            title={tr("tabs.add_to") + name}
            aria-label={tr("tabs.add_to") + name}
            onClick={(e) => addMenu(e, g.id)}
          >
            <Plus size={13} />
          </button>
        </div>
        {!collapsed && g.items.map(renderTab)}
      </div>
    );
  }
  function resizeAt(e: PointerEvent) {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const r = area.current!.getBoundingClientRect();
    const min = Math.min(0.5, 305 / r.width);
    setRatio(Math.min(1 - min, Math.max(min, (e.clientX - r.left) / r.width)) * 100);
  }
  function conversation(i: number) {
    const id = tabs.panes[i].selected;
    const slot = view.ids.indexOf(id);
    if (slot === -1) return null;
    return (
      <div
        key={"talk" + i}
        className="session-pane"
        data-pane-focus={tabs.focus === i}
        {...slotProps(id, slot)}
        data-testid={slot ? "pane-right" : "pane-left"}
      >
        {renderPane(i)}
      </div>
    );
  }
  function slotProps(id: string, slot: number) {
    return {
      "data-showing": id,
      "data-pane-slot": slot === 0 ? "left" : "right",
      "data-focused": view.focus === slot,
      hidden: slot < 0 || (compact && view.focus !== slot),
      style: { gridColumn: compact ? 1 : slot + 1, gridRow: 1 },
      onPointerDownCapture: () => focusSlot(slot),
      onFocusCapture: () => focusSlot(slot),
    };
  }
  function browser(t: WebTab) {
    const slot = view.ids.indexOf(t.id);
    const g = groups.find((g) => g.id === t.group);
    return (
      <div
        className="deck-web"
        key={t.id}
        {...slotProps(t.id, slot)}
        data-owner={t.owner}
        data-native-id={t.context.hibernated ? undefined : t.nativeId}
      >
        <WorkspaceBrowser
          web={t}
          targetId={targetId}
          computer={computer}
          label={g ? g.project + " · " + g.badge : tr("tabs.ungrouped")}
          hide={() => hideSlot(t.id)}
        />
      </div>
    );
  }
  function peek(zone: Zone) {
    if (!drag || drag.group) return null;
    const current = zone === "right" ? 1 : 0;
    const existing = view.ids[current];
    const same = view.ids.includes(drag.id);
    const swap = split && same && drag.id !== existing;
    const label = split
      ? swap
        ? tr("tabs.swap")
        : same
          ? tr("tabs.current")
          : current === 0
            ? tr("tabs.replace_left")
            : tr("tabs.replace_right")
      : zone === "center"
        ? tr("tabs.replace")
        : current === 0
          ? tr("tabs.split_left")
          : tr("tabs.split_right");
    const selected = drag.over === "pane:" + zone;
    return (
      <div className={"placement" + (selected ? " chosen" : "")} data-zone={zone}>
        <div>
          <span>
            {swap ? <ArrowLeftRight size={15} /> : <Columns2 size={15} />}
            {label}
          </span>
          {selected && !same && <small>{itemById(drag.id)?.title}</small>}
        </div>
      </div>
    );
  }
  const menuProject = projects.find((p) => p.id === (menu?.group || projectId));
  const target = items.find((t) => t.id === menu?.target);
  const divider = "clamp(min(305px,50%), " + ratio + "%, max(50%, 100% - 294px))";
  const scroll = (el: HTMLDivElement, amount: number) => el.scrollBy({ left: amount, behavior: "smooth" });
  const otherTab = items.find((t) => t.id !== focused);
  const draggingWeb = !!drag && !drag.group && isPage(drag.id);
  // The pointer can stop on the chooser's icon before a dragover is delivered.
  const openChooser = (e: DragEvent) => {
    if (draggingWeb) over(e, "chooser", true);
  };
  return (
    <div className="session-deck workspace-deck" ref={root} data-testid="session-deck" data-dragging={!!drag} data-sidebar-drag={sidebarDrag}>
      <div className="session-strip" onDragOver={e => {
        if (e.dataTransfer.types.includes(TAB_MIME)) over(e, "strip");
      }} onDrop={dropOnRail}>
        {edges.some(Boolean) && (
          <button
            disabled={!edges[0]}
            className="icon-button rail-arrow"
            title={tr("tabs.scroll_left")}
            onClick={() => scroll(rail.current!, -rail.current!.clientWidth * 0.68)}
          >
            <ChevronLeft size={14} />
          </button>
        )}
        <div
          role="tablist"
          aria-label={tr("tabs.workspace")}
          className="session-scroll"
          ref={rail}
          onScroll={updateEdges}
          onWheel={(e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
          }}
          onDragOver={(e) => {
            const dest = railTarget(e);
            if (!dest) return;
            over(e, dest.key);
            const r = e.currentTarget.getBoundingClientRect();
            if (e.clientX < r.left + 28) e.currentTarget.scrollLeft -= 18;
            if (e.clientX > r.right - 28) e.currentTarget.scrollLeft += 18;
          }}
        >
          {row.map((unit) => ("items" in unit ? renderGroup(unit) : renderTab(unit)))}
          <span className="sidebar-drop-label" aria-hidden="true">
            <Plus size={13} />{tr(sidebarDrag ? "tabs.drop_to_add" : "tabs.add")}
          </span>
        </div>
        {edges.some(Boolean) && (
          <button
            disabled={!edges[1]}
            className="icon-button rail-arrow"
            title={tr("tabs.scroll_right")}
            onClick={() => scroll(rail.current!, rail.current!.clientWidth * 0.68)}
          >
            <ChevronRight size={14} />
          </button>
        )}
        <div className="strip-controls" onDragEnter={openChooser} onDragOver={openChooser}>
          {draggingWeb && (
            <span className="drop-chooser">
              <Layers size={13} />
              {tr("tabs.join")}
            </span>
          )}
          <button
            type="button"
            aria-label={tr("tabs.add")}
            className="icon-button global-add"
            aria-expanded={Boolean(menu && !menu.group && menu.target === undefined)}
            title={tr("tabs.add")}
            onClick={(e) => addMenu(e)}
            aria-haspopup="menu"
          >
            <Plus size={16} />
          </button>
          <button
            ref={allButton}
            className={"icon-button overview-button " + (all ? "active" : "")}
            aria-expanded={all}
            aria-label={tr("tabs.overview")}
            title={tr("tabs.overview") + " · " + items.length + "  ⇧⌘A"}
            onClick={() => {
              setMenu(undefined);
              setAll(!all);
            }}
          >
            <ChevronDown size={14} />
            {items.length > 6 && <small>{items.length}</small>}
          </button>
          <button
            className="icon-button"
            title={split ? tr("tabs.merge") : tr("tabs.split")}
            data-testid="toggle-split"
            onClick={() => {
              if (split) applyView(single(focused));
              else if (otherTab) placeTab(otherTab.id, "right");
            }}
            disabled={!split && !otherTab}
          >
            {split ? <PanelLeftClose size={15} /> : <Columns2 size={15} />}
          </button>
        </div>
      </div>
      <div
        ref={area}
        className={"deck-area" + (split ? " divided split" : "") + (isResizing ? " resizing" : "")}
        style={{ gridTemplateColumns: split && !compact ? divider + " minmax(0,1fr)" : "minmax(0,1fr)" }}
        onDragEnterCapture={(e) => {
          if (canPlace(e)) over(e, "pane:" + paneTarget(e));
        }}
        onDragOverCapture={(e) => {
          if (canPlace(e)) over(e, "pane:" + paneTarget(e));
        }}
        onDropCapture={dropOnPane}
      >
        {tabs.panes.map((_, i) => conversation(i))}
        {web.filter((t) => view.ids.includes(t.id)).map(browser)}
        {split && !compact && (
          <div
            className="session-divider"
            role="separator"
            aria-label={tr("tabs.resize")}
            tabIndex={0}
            style={{ left: divider }}
            onPointerDown={(e) => {
              e.preventDefault();
              setResize(true);
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={resizeAt}
            onLostPointerCapture={() => setResize(false)}
            onDoubleClick={() => setRatio(50)}
            onKeyDown={(e) => {
              if (["ArrowLeft", "ArrowRight"].includes(e.key))
                setRatio((x) => Math.max(20, Math.min(80, x + (e.key === "ArrowLeft" ? -3 : 3))));
            }}
          />
        )}
        {drag && !drag.group && !drag.map && (
          <div
            className="place-layer"
            style={{ gridTemplateColumns: split ? (compact ? "1fr 1fr" : divider + " minmax(0,1fr)") : "1fr 2fr 1fr" }}
          >
            {peek("left")}
            {!split && peek("center")}
            {peek("right")}
          </div>
        )}
      </div>

      {menu &&
        createPortal(
          <div
            className="session-menu surface-popover deck-menu"
            role="menu"
            style={{ left: Math.max(6, menu.x), top: menu.y }}
          >
            {target ? (
              <>
                <button role="menuitem" onClick={() => pin(target)}>
                  {target.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                  {target.pinned ? tr("tabs.unpin") : tr("tabs.pin")}
                </button>
                {target.kind === "browser" && target.groupId && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      moveWeb(target.id, FREE);
                      setMenu(undefined);
                    }}
                  >
                    <Globe size={14} />
                    {tr("tabs.ungroup")}
                  </button>
                )}
                <button role="menuitem" disabled={view.ids[0] === target.id} onClick={() => placeTab(target.id, "left")}>
                  <PanelLeftClose size={14} />
                  {split ? tr("tabs.put_left") : tr("tabs.split_left")}
                </button>
                <button
                  role="menuitem"
                  disabled={split ? view.ids[1] === target.id : view.ids[0] === target.id}
                  onClick={() => placeTab(target.id, "right")}
                >
                  <PanelRightClose size={14} />
                  {split ? tr("tabs.put_right") : tr("tabs.split_right")}
                </button>
                <button role="menuitem" onClick={() => close(target.id)}>
                  <X size={14} />
                  {tr("tabs.close_tab")}
                </button>
              </>
            ) : (
              <>
                {menu.group && (
                  <div className="menu-head">
                    {menuProject && nameOf(menuProject)} <small>{badgeFor(menuProject)}</small>
                  </div>
                )}
                <button role="menuitem" onClick={() => newSession(menuProject?.id)}>
                  <MessageCircle size={14} />
                  {tr("tabs.session")}
                  {!menu.group && <small>{menuProject && nameOf(menuProject)}</small>}
                </button>
                <button
                  role="menuitem"
                  disabled={!computer.state?.browser.contexts}
                  onClick={() => {
                    setMenu(undefined);
                    void makeWeb(menu.group ?? null);
                  }}
                >
                  <Globe size={14} />
                  {tr("tabs.page")}
                  {!menu.group && <small>{tr("tabs.ungrouped")}</small>}
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
      {all && allButton.current && (
        <AllTabs
          anchor={allButton.current}
          items={[...items, ...browserPages.filter(page => !tabs.pages.includes(page.id)).map(page => buildWebTab(page))]}
          onSelect={select}
          onClose={close}
          onDragTab={(id) => setDrag({ id })}
          onDismiss={() => setAll(false)}
        />
      )}
      {drag &&
        draggingWeb &&
        drag.map &&
        createPortal(
          <div className="web-dropmap surface-popover" data-testid="dropmap" onDragOver={(e) => over(e, "chooser", true)}>
            <div>{tr("tabs.move_to")}</div>
            <div className="target-grid">
              {[{ id: FREE, project: tr("tabs.ungrouped"), badge: "" }, ...groups].map((g) => (
                <div
                  key={g.id}
                  className={drag.over === "group:" + g.id ? "drop-target" : ""}
                  data-dest={g.id}
                  onDragEnter={(e) => over(e, "group:" + g.id, true)}
                  onDragOver={(e) => over(e, "group:" + g.id, true)}
                  onDrop={(e) => {
                    e.preventDefault();
                    moveWeb(drag.id, g.id);
                    setDrag(undefined);
                  }}
                >
                  {g.id === FREE ? <Globe size={14} /> : mark(g.badge)}
                  <span>{g.project}</span>
                  {g.badge && <small>{g.badge}</small>}
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
      {notice &&
        createPortal(
          <div className="deck-notice" role="status">
            <Check size={14} />
            {notice}
          </div>,
          document.body,
        )}
    </div>
  );
}
