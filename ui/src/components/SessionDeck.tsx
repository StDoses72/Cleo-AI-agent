import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import {
  ChevronDown, ChevronRight, CircleAlert, CircleCheck, Columns2, FolderClosed, GitBranch,
  LoaderCircle, MessageCircle, MessageCircleQuestion, PanelLeftClose, Pin, PinOff, Plus, X,
} from "lucide-react";
import { t as tr } from "../../electron/i18n.mjs";
import { useDismiss } from "./useDismiss";
import { projectLabel } from "../runtime-labels";
import {
  closeTab, dragSessions, groupsOf, mergeTabs, moveTabs, TAB_MIME, worktreeParentPath, type Tabs,
} from "../session-tabs";
import type { Project, Thread } from "../types";

interface DeckProps {
  tabs: Tabs;
  threads: Thread[];
  projects: Project[];
  unread: string[];
  onChange: (next: Tabs) => void;
  onNew: () => void;
  renderPane: (index: number) => ReactNode;
}

function Status({ thread, unread }: { thread?: Thread; unread: boolean }) {
  if (thread?.waitingFor === "question") return <MessageCircleQuestion className="tab-waiting" size={13} />;
  if (thread?.waitingFor || thread?.status === "attention") return <CircleAlert className="tab-waiting" size={13} />;
  if (thread?.status === "running") return <LoaderCircle className="spin tab-running" size={13} />;
  if (unread) return <i className="tab-unread" />;
  if (thread?.status === "completed") return <CircleCheck className="tab-done" size={12} />;
  return <MessageCircle size={12} />;
}

/** Includes folded groups and long names that do not fit in a narrow strip. */
function TabList({ ids, selected, threads, unread, onSelect }: {
  ids: string[]; selected: string; threads: Map<string, Thread>; unread: string[]; onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useDismiss(open, () => setOpen(false), wrap, trigger);
  const label = tr("tabs.sessions");
  useLayoutEffect(() => {
    if (open) wrap.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [open]);
  return <div className="tab-list" ref={wrap}>
    <button type="button" ref={trigger} className="icon-button" title={label} aria-label={label}
      aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}><ChevronDown size={15} /></button>
    {open && <div className="session-menu surface-popover" role="menu" aria-label={label}>
      {ids.map(id => <button type="button" key={id} role="menuitemradio" aria-checked={id === selected}
        onClick={() => { setOpen(false); onSelect(id); trigger.current?.focus(); }}>
        <Status thread={threads.get(id)} unread={unread.includes(id)} />
        <span>{threads.get(id)?.title ?? tr("conversation.new_task")}</span>
      </button>)}
    </div>}
  </div>;
}

type Target = { pane: number; before?: string; strip: boolean };
type Popup = { id: string; x: number; y: number };

export function SessionDeck({ tabs, threads, projects, unread, onChange, onNew, renderPane }: DeckProps) {
  const root = useRef<HTMLDivElement>(null);
  const [ratio, setRatio] = useState(50);
  const [drop, setDrop] = useState<Target>();
  const [popup, setPopup] = useState<Popup>();
  const split = tabs.panes.length === 2;
  const byId = new Map(threads.map(t => [t.id, t]));
  const folders = new Map(projects.map(p => [p.id, p]));
  const focus = (index: number) => {
    if (index !== tabs.focus) onChange({ ...tabs, focus: index });
  };
  const open = (index: number, id: string) => {
    const project = byId.get(id)?.projectId ?? tabs.draftProject;
    onChange({ ...tabs, focus: index, panes: tabs.panes.map((p, i) => i === index
      ? { ...p, selected: id, folded: p.folded.filter(key => key !== project) } : p) });
  };
  const togglePin = (id: string) => onChange({ ...tabs, pinned: tabs.pinned.includes(id)
    ? tabs.pinned.filter(t => t !== id) : [...tabs.pinned, id] });
  const move = (ids: string[], pane: number, before?: string) => {
    const next = moveTabs(tabs, ids, pane, before);
    if (next === tabs) return;
    const project = byId.get(next.panes[next.focus].selected)?.projectId;
    onChange({ ...next, panes: next.panes.map((p, i) => i === next.focus
      ? { ...p, folded: p.folded.filter(key => key !== project) } : p) });
  };
  const showSplit = (id: string) => move([id], 1);
  useEffect(() => {
    const clear = () => setDrop(undefined);
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => { window.removeEventListener("dragend", clear); window.removeEventListener("drop", clear); };
  }, []);
  useEffect(() => {
    if (!popup) return;
    const close = () => setPopup(undefined);
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("blur", close);
    };
  }, [popup]);
  useLayoutEffect(() => {
    root.current?.querySelectorAll<HTMLElement>(".session-group.current").forEach(group => {
      // Keep the folder label visible alongside its selected tab when both fit.
      const tab = group.querySelector<HTMLElement>('[aria-selected="true"]');
      const strip = group.parentElement!;
      const fits = !tab || tab.getBoundingClientRect().right - group.getBoundingClientRect().left <= strip.clientWidth;
      (fits ? group.firstElementChild : tab)?.scrollIntoView({ block: "nearest", inline: "nearest" });
      tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    // A keyboard switch can leave the old pane's composer focused. Never
    // keep typing in the other conversation after the indicator moves.
    const active = document.activeElement;
    if (active instanceof HTMLElement && root.current?.contains(active) && active.closest('[data-pane-focus="false"]')) {
      active.blur();
    }
  }, [tabs]);
  const targetOf = (event: DragEvent, index: number): Target => {
    const target = event.target as HTMLElement;
    const strip = Boolean(target.closest(".session-strip"));
    const tab = target.closest<HTMLElement>("[data-tab-id]");
    const rect = event.currentTarget.getBoundingClientRect();
    const edge = !split && !strip && event.clientX > rect.right - rect.width * 0.32;
    let before = tab?.dataset.tabId;
    if (tab && before !== undefined) {
      const bounds = tab.getBoundingClientRect();
      if (event.clientX > bounds.left + bounds.width / 2) {
        const ids = tabs.panes[index].ids;
        before = ids[ids.indexOf(before) + 1];
      }
    }
    return { pane: edge ? 1 : index, before, strip };
  };
  const resize = (value: number) => {
    const min = Math.min(50, 34000 / (root.current?.clientWidth || 1));
    setRatio(Math.min(100 - min, Math.max(min, value)));
  };
  const other = popup && tabs.panes.findIndex(p => p.ids.includes(popup.id)) === 1 ? 0 : 1;
  const divider = `clamp(min(340px, 50%), ${ratio}%, max(50%, 100% - 340px))`;
  return <div className={`session-deck${split ? " split" : ""}`} ref={root} data-testid="session-deck"
    style={split ? { gridTemplateColumns: `${divider} minmax(0, 1fr)` } : undefined}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(undefined); }}>
    {tabs.panes.map((p, i) => {
      const groups = groupsOf(p, tabs, byId);
      const canSplit = p.ids.length > 1 && Boolean(p.selected);
      return <div key={i} className={`session-pane${i === tabs.panes.length - 1 ? " last-pane" : ""}`} data-pane-focus={tabs.focus === i} data-testid={i ? "pane-right" : "pane-left"}
        onPointerDownCapture={() => focus(i)} onFocusCapture={() => focus(i)}
        onDragOver={event => {
          if (!event.dataTransfer.types.includes(TAB_MIME)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          const next = targetOf(event, i);
          if (next.pane !== drop?.pane || next.before !== drop.before || next.strip !== drop.strip) setDrop(next);
        }}
        onDrop={event => {
          if (!event.dataTransfer.types.includes(TAB_MIME)) return;
          event.preventDefault();
          setDrop(undefined);
          const { pane, before } = targetOf(event, i);
          let ids: unknown;
          try { ids = JSON.parse(event.dataTransfer.getData(TAB_MIME)); } catch { return; }
          if (Array.isArray(ids) && ids.length && ids.every(id => byId.has(id))) {
            const source = document.activeElement;
            if (source instanceof HTMLElement && source.matches(".thread-row-select")) source.blur();
            move([...new Set(ids)], pane, before);
          }
        }}>
        <div className="session-strip">
          <div role="tablist" aria-label={tr("tabs.sessions")} className="session-scroll"
            onWheel={e => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY; }}>
            {[...groups].map(([projectId, ids]) => {
              const project = folders.get(projectId);
              const worktree = project && worktreeParentPath(project);
              const name = project ? projectLabel(project) : "Cleo";
              const branch = project?.branch;
              const label = branch && !hasDuplicateBranch(groups, folders, branch) ? branch : name;
              const folded = p.folded.includes(projectId);
              const current = ids.includes(p.selected);
              const live = ids.find(id => byId.get(id)?.waitingFor) ?? ids.find(id => byId.get(id)?.status === "running") ?? ids[0];
              return <div key={projectId} className={`session-group${worktree ? " worktree" : ""}${current ? " current" : ""}${folded ? " folded" : ""}`}>
                <button type="button" className="session-folder" aria-expanded={!folded} title={[name, branch, project?.managed ? "" : project?.path].filter(Boolean).join(" · ")}
                  draggable={ids.some(Boolean)} onDragStart={e => dragSessions(e.dataTransfer, ids.filter(Boolean))}
                  onClick={() => onChange({ ...tabs, panes: tabs.panes.map((a, n) => i !== n ? a :
                    { ...a, folded: folded ? a.folded.filter(key => key !== projectId) : [...a.folded, projectId] }) })}>
                  {folded ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                  {worktree ? <GitBranch size={12} /> : <FolderClosed size={12} />}
                  <span>{label}</span>
                  {folded ? <><Status thread={byId.get(live)} unread={ids.some(id => unread.includes(id))} /><small>{ids.length}</small></>
                    : branch && <small>{worktree ? tr("tabs.isolated") : tr("tabs.main")}</small>}
                </button>
                {!folded && ids.map(id => {
                  const thread = byId.get(id);
                  const title = thread?.title ?? tr("conversation.new_task");
                  const pinned = tabs.pinned.includes(id);
                  const selected = p.selected === id;
                  const close = () => onChange(closeTab(tabs, id));
                  const marker = drop?.pane === i && drop.before === id;
                  return <div key={id} role="tab" className={`session-tab${marker ? " insert" : ""}`}
                    aria-label={title} title={title} tabIndex={0} aria-selected={selected} data-tab-id={id} draggable={Boolean(id)}
                    onDragStart={event => { setPopup(undefined); dragSessions(event.dataTransfer, [id]); }}
                    onClick={() => open(i, id)}
                    onAuxClick={event => { if (event.button === 1 && id) close(); }}
                    onKeyDown={event => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(i, id); }
                      if (event.key === "Delete" && id) close();
                      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                        event.preventDefault();
                        const entries = [...event.currentTarget.closest(".session-scroll")!.querySelectorAll<HTMLElement>("[data-tab-id]")];
                        const step = event.key === "ArrowLeft" ? -1 : 1;
                        const next = entries[(entries.indexOf(event.currentTarget) + step + entries.length) % entries.length];
                        next.focus();
                        open(i, next.dataset.tabId!);
                      }
                    }}
                    onContextMenu={event => {
                      if (!id) return;
                      event.preventDefault();
                      setPopup({ id, x: Math.min(event.clientX, window.innerWidth - 210), y: Math.min(event.clientY, window.innerHeight - 130) });
                    }}>
                    <Status thread={thread} unread={unread.includes(id)} />
                    <span>{title}</span>
                    {id && <button type="button" className={pinned ? "fixed" : ""} title={pinned ? tr("tabs.unpin") : tr("tabs.pin")}
                      onClick={e => { e.stopPropagation(); togglePin(id); }}><Pin size={11} /></button>}
                    {(id || p.ids.length > 1 || split) && <button type="button" title={tr("tabs.close")} aria-label={tr("tabs.close_name", { p0: title })}
                      onClick={e => { e.stopPropagation(); close(); }}><X size={12} /></button>}
                  </div>;
                })}
              </div>;
            })}
          </div>
          <button type="button" className="icon-button" title={tr("conversation.new_task")} aria-label={tr("tabs.new")} onClick={onNew}><Plus size={16} /></button>
          {p.ids.length > 1 && <TabList ids={p.ids} selected={p.selected} threads={byId} unread={unread}
            onSelect={id => open(i, id)} />}
          {(!split || i === 1) && <button type="button" className="icon-button" data-testid="toggle-split" disabled={!split && !canSplit}
            title={split ? tr("tabs.merge") : canSplit ? tr("tabs.split") : tr("tabs.drag")} aria-label={split ? tr("tabs.merge") : tr("tabs.split")}
            onClick={() => split ? onChange(mergeTabs(tabs)) : showSplit(p.selected)}>
            {split ? <PanelLeftClose size={15} /> : <Columns2 size={15} />}
          </button>}
        </div>
        {renderPane(i)}
        {drop && !drop.strip && (drop.pane === i || !split) &&
          <div className={`session-drop${!split && drop.pane === 1 ? " edge" : ""}`}>
            <span>{!split && drop.pane === 1 ? tr("tabs.split") : tr("tabs.open")}</span>
          </div>}
      </div>;
    })}
    {split && <div className="session-divider" role="separator" aria-orientation="vertical" aria-label={tr("tabs.resize")}
      aria-valuenow={Math.round(ratio)} tabIndex={0} style={{ left: divider }}
      onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={e => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const box = root.current!.getBoundingClientRect();
        resize((e.clientX - box.left) / box.width * 100);
      }}
      onDoubleClick={() => setRatio(50)} onKeyDown={e => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); resize(ratio + (e.key === "ArrowRight" ? 3 : -3)); }
      }} />}
    {popup && byId.has(popup.id) && <div role="menu" className="session-menu surface-popover" style={{ top: popup.y, left: popup.x }}
      onPointerDown={e => e.stopPropagation()} onClick={() => setPopup(undefined)}>
      <button role="menuitem" onClick={() => togglePin(popup.id)}>{tabs.pinned.includes(popup.id)
        ? <><PinOff size={14} />{tr("tabs.unpin")}</> : <><Pin size={14} />{tr("tabs.pin")}</>}</button>
      <button role="menuitem" disabled={!split && tabs.panes[0].ids.length < 2} onClick={() => move([popup.id], other)}>
        <Columns2 size={14} />{split ? tr("tabs.other") : tr("tabs.split")}</button>
      <button role="menuitem" onClick={() => onChange(closeTab(tabs, popup.id))}><X size={14} />{tr("tabs.close")}</button>
    </div>}
  </div>;
}

function hasDuplicateBranch(groups: Map<string, string[]>, folders: Map<string, Project>, branch: string) {
  return [...groups.keys()].filter(id => folders.get(id)?.branch === branch).length > 1;
}
