import type { Project, Thread } from "./types";

// The new-task composer has no thread id until the first send. It occupies a pane
// while visible. Its text stays in the workspace's per-project draft store.
export const DRAFT = "";
export interface Pane {
  ids: string[];
  selected: string;
  folded: string[];
}
export interface Tabs {
  panes: Pane[];
  focus: number;
  pinned: string[];
  draftProject: string;
  // Browser views have a separate lifetime and must never be loaded as threads.
  pages: string[];
  focusedPage?: string;
}

const pane = (id: string): Pane => ({ ids: [id], selected: id, folded: [] });
export const initialTabs = (): Tabs => ({ panes: [pane(DRAFT)], focus: 0, pinned: [], draftProject: "", pages: [] });
export const selectedTab = (tabs: Tabs) => tabs.panes[tabs.focus].selected;

export function worktreeParentPath(project: Project) {
  const path = project.path.replaceAll("\\", "/");
  const at = path.indexOf("/.cleo/worktrees/");
  return at > 0 ? path.slice(0, at) : null;
}

export function groupsOf(p: Pane, tabs: Tabs, threads: Map<string, Thread>) {
  const groups = new Map<string, string[]>();
  for (const id of p.ids) {
    const project = threads.get(id)?.projectId ?? tabs.draftProject;
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project)!.push(id);
  }
  for (const ids of groups.values()) ids.sort((a, b) => Number(tabs.pinned.includes(b)) - Number(tabs.pinned.includes(a)));
  return groups;
}

function omit(p: Pane, removed: Set<string>): Pane {
  const ids = p.ids.filter(id => !removed.has(id));
  const index = p.ids.indexOf(p.selected);
  return { ...p, ids, selected: removed.has(p.selected)
    ? p.ids.slice(index + 1).find(id => !removed.has(id)) ?? ids.at(-1) ?? DRAFT : p.selected };
}

function tidy(tabs: Tabs, panes: Pane[], focus: number): Tabs {
  const kept = panes.filter(p => p.ids.length);
  const open = new Set(kept.flatMap(p => p.ids));
  return { ...tabs, panes: kept.length ? kept : [pane(DRAFT)],
    focus: Math.max(0, kept.indexOf(panes[focus])), pinned: tabs.pinned.filter(id => open.has(id)) };
}

export function closeTab(tabs: Tabs, id: string): Tabs {
  return tidy(tabs, tabs.panes.map(p => omit(p, new Set([id]))), tabs.focus);
}

export function moveTabs(tabs: Tabs, ids: string[], target: number, before?: string): Tabs {
  if (!ids.length || target > tabs.panes.length || target > 1 || (before !== undefined && ids.includes(before))) return tabs;
  const moved = new Set(ids);
  const panes = tabs.panes.map(p => omit(p, moved));
  const origin = tabs.panes.find(p => moved.has(p.selected));
  const selected = origin?.selected ?? ids[0];
  if (!panes[target]) panes.push({ ids: [], folded: [], selected });
  const dest = panes[target];
  const index = before === undefined ? -1 : dest.ids.indexOf(before);
  dest.ids.splice(index < 0 ? dest.ids.length : index, 0, ...ids);
  dest.selected = selected;
  return tidy(tabs, panes, target);
}

export function mergeTabs(tabs: Tabs): Tabs {
  return { ...tabs, focus: 0, panes: [{ ids: tabs.panes.flatMap(p => p.ids), selected: selectedTab(tabs), folded: [] }] };
}

// Reconcile every navigation source (sidebar, palette, workflow, notifications,
// archiving, etc.) with the same tab model. Never give two panes the same thread.
export function syncTabs(tabs: Tabs, threads: Map<string, Thread>, active: string, project: string): Tabs {
  const removed = new Set(tabs.panes.flatMap(p => p.ids).filter(id => id && !threads.has(id)));
  const replacingRemoved = removed.has(selectedTab(tabs));
  if (removed.size) tabs = tidy(tabs, tabs.panes.map(p => omit(p, removed)), tabs.focus);
  if (active === DRAFT && tabs.draftProject !== project) tabs = { ...tabs, draftProject: project };
  const existing = tabs.panes.findIndex(p => p.ids.includes(active));
  const focus = existing < 0 ? tabs.focus : existing;
  if (selectedTab(tabs) !== active || focus !== tabs.focus) {
    const panes = tabs.panes.slice();
    const current = panes[focus];
    // Explicit additions are already in the layout. All other entry points
    // reuse the focused slot, including a draft becoming a saved thread.
    const replace = existing < 0 && !tabs.focusedPage && (!replacingRemoved || current.selected === DRAFT);
    const ids = existing >= 0 ? current.ids : replace && current.ids.includes(current.selected)
      ? current.ids.map(id => id === current.selected ? active : id)
      : [...current.ids, active];
    panes[focus] = { ...current, selected: active, ids,
      folded: current.folded.filter(id => id !== project) };
    tabs = { ...tabs, panes, focus, focusedPage: undefined,
      pages: existing < 0 && tabs.focusedPage ? tabs.pages.filter(id => id !== tabs.focusedPage) : tabs.pages,
      pinned: replace ? tabs.pinned.filter(id => id !== current.selected) : tabs.pinned };
  }
  // Keep the underlying order identical to what is on screen, including after
  // moving a thread to another folder. Closing a tab selects its visual neighbour.
  const panes = tabs.panes.map(p => {
    const groups = groupsOf(p, tabs, threads);
    const ids = [...groups.values()].flat();
    const folded = p.folded.filter(id => groups.has(id));
    return ids.length === p.ids.length && ids.every((id, i) => p.ids[i] === id) && folded.length === p.folded.length
      ? p : { ...p, ids, folded };
  });
  return panes.every((p, i) => p === tabs.panes[i]) ? tabs : { ...tabs, panes };
}

export const TAB_MIME = "application/x-cleo-session";
export function dragSessions(transfer: DataTransfer, ids: string[]) {
  transfer.setData(TAB_MIME, JSON.stringify(ids));
  transfer.effectAllowed = "move";
}
