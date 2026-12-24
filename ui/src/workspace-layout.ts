import type { Tabs } from "./session-tabs";

// Slots describe what is on screen. Replacing a slot never closes or reorders a tab.
export type View = { ids: string[]; focus: number };
export type Zone = "left" | "right" | "center";
export const isPage = (id: string) => id.startsWith("@browser:");
export const single = (id: string): View => ({ ids: [id], focus: 0 });

export function dropInto(view: View, id: string, zone: Zone): View {
  if (zone === "center") return single(id);
  const target = zone === "left" ? 0 : 1;
  if (view.ids.length === 1) {
    const old = view.ids[0];
    if (old === id) return view;
    return { ids: target === 0 ? [id, old] : [old, id], focus: target };
  }
  const ids = [...view.ids];
  if (ids[1 - target] === id) ids[1 - target] = ids[target];
  ids[target] = id;
  return { ids, focus: target };
}

// Ordinary activation favors the pane already showing this kind of content.
// With two alike, the focused pane wins. There is no age-based eviction.
export function activate(view: View, id: string): View {
  const existing = view.ids.indexOf(id);
  if (existing !== -1) return { ...view, focus: existing };
  if (view.ids.length === 1) {
    if (!isPage(view.ids[0]) && isPage(id)) return dropInto(view, id, "right");
    return single(id);
  }
  const different = isPage(view.ids[0]) !== isPage(view.ids[1]);
  const target = different ? view.ids.findIndex((x) => isPage(x) === isPage(id)) : view.focus;
  return dropInto(view, id, target === 0 ? "left" : "right");
}

// The real workspace manages session loading, drafts and history. Never submit
// browser ids to its backend, even while two browser pages occupy the workspace.
export function sessionLayout(tabs: Tabs, view: View): Tabs {
  const sessions = view.ids.filter((id) => !isPage(id));
  const selected = sessions[0] ?? tabs.panes[tabs.focus].selected;
  const right = sessions[1];
  const ids = tabs.panes.flatMap((p) => p.ids);
  const panes = [{ ids: ids.filter((id) => id !== right), selected, folded: [] as string[] }];
  if (right !== undefined) panes.push({ ids: [right], selected: right, folded: [] });
  const focus = right !== undefined ? view.focus : 0;
  return { ...tabs, panes, focus };
}

export function putAt(order: string[], key: string, anchor?: string, after = false) {
  if (key === anchor) return order;
  const rest = order.filter((k) => k !== key);
  const i = anchor ? rest.indexOf(anchor) : -1;
  rest.splice(i === -1 ? rest.length : i + Number(after), 0, key);
  return rest;
}
