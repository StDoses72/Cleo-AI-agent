import { dragSessions, worktreeParentPath } from "../session-tabs";
import { t as tr } from "../../electron/i18n.mjs";
import { modifierKey } from "../platform";
import { harnessLabel, isGeneralProject, projectLabel, projectsInSpace } from "../runtime-labels";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import {
  Archive,
  Bot,
  ChartNoAxesColumn,
  CornerDownRight,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleDot,
  MessageCircleQuestion,
  FileClock,
  Folder,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  Plus,
  Search,
  Settings2,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  Workflow,
} from "lucide-react";
import type { Project, Thread } from "../types";
import { useDismiss } from "./useDismiss";

export type SidebarView = "tasks" | "workflows";

interface ThreadSidebarProps {
  /** What the main pane shows; the matching nav entry or thread is highlighted. */
  view: SidebarView;
  projects: Project[];
  threads: Thread[];
  activeProjectId: string;
  activeThreadId: string | null;
  /** Start an empty task in a project: a folder's "+". */
  onStartThread: (projectId: string) => void;
  onRemoveProject: (project: Project) => void;
  /** Remove a Cleo worktree (folder and project); offered on worktree folders only. */
  onRemoveWorktree?: (project: Project) => void;
  onSelectThread: (threadId: string) => void;
  onDeleteThread: (thread: Thread) => void;
  /** Archive a conversation with its subtasks, offered in its row's context menu. */
  onArchiveThread?: (thread: Thread) => void;
  /** Archive a folder project with its conversations. */
  onArchiveProject?: (project: Project) => void;
  /** Start an empty task where the user is: New task, ⌘N and the development section's "+". */
  onCreateThread: () => void;
  onOpenSearch: () => void;
  /** Open the workflows page; the entry is shown only where the backend runs workflows. */
  onOpenWorkflows?: () => void;
  onOpenSettings: () => void;
  /** Open the pull requests or the issues of the projects' repositories; offered where GitHub is read. */
  onOpenGitHub?: (kind: "pulls" | "issues") => void;
  /** Open the usage dashboard; offered where the backend keeps a usage report. */
  onOpenUsage?: () => void;
  backendMode: "local" | "mock";
  unreadThreadIds?: string[];
  visibleSessions?: string[];
}

const COLLAPSED_KEY = "cleo-collapsed-folders";
const DEVELOPMENT = "section:productivity";
/** Rows shown before "显示更多" takes over, at the top level and inside a folder. */
const TOP_LIMIT = 8;
const FOLDER_LIMIT = 5;

function readCollapsed(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

interface FolderGroup {
  project: Project;
  threads: Thread[];
  /** Cleo worktrees of this project, shown as nested folders. */
  worktrees: FolderGroup[];
}

/** Only a live request opens a subtask. Old failures never divert a click on its parent. */
function requestTarget(thread: Thread, child?: Thread) {
  return thread.waitingFor || !child ? thread : child;
}

/** What a conversation's folded subtasks add to its row: the first that needs the user, and how many run. */
interface FoldedSubtasks { waiting?: Thread; running: number }

/** Tasks stay in their project when they need an answer or an approval. */
export function ThreadSidebar({
  view,
  projects,
  threads,
  activeProjectId,
  activeThreadId,
  onStartThread,
  onRemoveProject,
  onRemoveWorktree,
  onSelectThread,
  onDeleteThread,
  onArchiveThread,
  onArchiveProject,
  onCreateThread,
  onOpenSearch,
  onOpenWorkflows,
  onOpenSettings,
  onOpenGitHub,
  onOpenUsage,
  backendMode,
  unreadThreadIds = [],
  visibleSessions = [],
}: ThreadSidebarProps) {
  const [collapsed, setCollapsed] = useState<string[]>(readCollapsed);
  const [expanded, setExpanded] = useState<string[]>([]);
  // Closing a folder or section forgets its "显示更多", so it reopens on the short list.
  const toggleCollapsed = (id: string) => {
    if (!collapsed.includes(id)) setExpanded((current) => current.filter((value) => value !== id));
    setCollapsed((current) => {
      const next = current.includes(id) ? current.filter((value) => value !== id) : [...current, id];
      try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next)); } catch { /* per-viewer convenience only */ }
      return next;
    });
  };
  const threadView = view === "tasks";
  const drafting = threadView && activeThreadId === null;
  const activeThread = threads.find((thread) => thread.id === activeThreadId);
  // Landing in a collapsed folder or section (a thread, or a draft started there) opens it.
  useEffect(() => {
    if (!activeThread && !drafting) return;
    for (const id of [activeProjectId, DEVELOPMENT]) {
      if (id && collapsed.includes(id)) toggleCollapsed(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProjectId, activeThreadId, drafting]);

  // Swarm and historical delegated tasks carry a routing task id. They are listed under the
  // conversation that started them, at any depth, never as tasks of their own; so are the sessions
  // of a workflow's nodes, under the conversation the workflow runs in. A fork also records its
  // parent but is the user's own task, so it stays a normal row; so does a subtask whose parent
  // is not listed.
  const { childrenOf, topLevel } = useMemo(() => {
    const ids = new Set(threads.map((thread) => thread.id));
    const children = new Map<string, Thread[]>();
    for (const thread of threads) {
      if (!thread.parentId || !(thread.routingTaskId || thread.workflowSession) || !ids.has(thread.parentId) || thread.parentId === thread.id) continue;
      const siblings = children.get(thread.parentId) ?? [];
      siblings.push(thread);
      children.set(thread.parentId, siblings);
    }
    const nestedIds = new Set([...children.values()].flat().map((thread) => thread.id));
    // Within each folder and section, the conversation last written to comes first (#248).
    const topLevel = threads.filter((thread) => !nestedIds.has(thread.id))
      .sort((a, b) => (b.lastQueryAt ?? 0) - (a.lastQueryAt ?? 0));
    return { childrenOf: children, topLevel };
  }, [threads]);
  // A workflow's node sessions stay folded under its conversation until asked for: there can be
  // many, and the run's graph is the usual way in. Delegated subtasks never show here: the parent
  // conversation lists them, and its row stands for them (#283).
  const [openWorkflows, setOpenWorkflows] = useState<string[]>([]);
  const disclosureOf = (thread: Thread) => childrenOf.get(thread.id)?.some((child) => child.workflowSession) ? {
    open: openWorkflows.includes(thread.id),
    onToggle: () => setOpenWorkflows((current) => current.includes(thread.id) ? current.filter((id) => id !== thread.id) : [...current, thread.id]),
  } : undefined;
  // A hidden session is stood for by the nearest row above it that is listed: a delegated subtask
  // by its parent, a folded node session by its conversation.
  const shownActiveId = useMemo(() => {
    if (!activeThread) return activeThreadId;
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const chain = [activeThread];
    for (let at = activeThread; at.parentId && childrenOf.get(at.parentId)?.includes(at) && chain.length <= threads.length;) {
      at = byId.get(at.parentId)!;
      chain.unshift(at);
    }
    let shown = chain[0];
    for (const next of chain.slice(1)) {
      if (!next.workflowSession || !openWorkflows.includes(shown.id)) break;
      shown = next;
    }
    return shown.id;
  }, [activeThread, activeThreadId, threads, childrenOf, openWorkflows]);
  // Delegated subtasks, at any depth below a row, report through it.
  const folded = useMemo(() => {
    const result = new Map<string, FoldedSubtasks>();
    const collect = (parent: Thread, into: FoldedSubtasks, seen: Set<string>) => {
      for (const child of childrenOf.get(parent.id) ?? []) {
        if (child.workflowSession || seen.has(child.id)) continue;
        seen.add(child.id);
        if (child.waitingFor) into.waiting ??= child;
        if (child.status === "running") into.running += 1;
        collect(child, into, seen);
      }
    };
    for (const thread of threads) {
      const entry: FoldedSubtasks = { running: 0 };
      collect(thread, entry, new Set([thread.id]));
      if (entry.waiting || entry.running) result.set(thread.id, entry);
    }
    return result;
  }, [threads, childrenOf]);
  const openTarget = (thread: Thread) => requestTarget(thread, folded.get(thread.id)?.waiting).id;
  /** Work under way, or waiting on the user, cannot be put away until it ends. */
  const busy = (thread: Thread) => thread.status === "running" || Boolean(thread.waitingFor);
  const [folderMenu, setFolderMenu] = useState<(MenuAnchor & { id: string }) | null>(null);
  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null);
  const openRowMenu = (thread: Thread) => (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    const trigger = event.currentTarget.querySelector<HTMLElement>(".thread-row-select") ?? event.currentTarget;
    // A menu opened from the keyboard has no pointer position: it opens under the row.
    const rect = trigger.getBoundingClientRect();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    setRowMenu({ thread, trigger, x: keyboard ? rect.left + 12 : event.clientX, y: keyboard ? rect.bottom : event.clientY });
  };
  const development = useMemo(() => {
    const folderProjects = projectsInSpace(projects, "productivity").filter((project) => !isGeneralProject(project));
    const folderIds = new Set(folderProjects.map((project) => project.id));
    // Folder-less threads, and threads whose folder is no longer listed, are plain rows.
    const loose = topLevel.filter((thread) => !folderIds.has(thread.projectId));
    const group = (project: Project): FolderGroup => ({
      project, threads: topLevel.filter((thread) => thread.projectId === project.id), worktrees: [],
    });
    const normalized = (project: Project) => project.path.replaceAll("\\", "/").replace(/\/+$/, "");
    const parents = new Map(folderProjects.map((project) => [normalized(project), project.id]));
    const groups = new Map(folderProjects.map((project) => [project.id, group(project)]));
    // A Cleo worktree nests under the project it came from instead of becoming another top-level folder.
    for (const project of folderProjects) {
      const parentId = parents.get(worktreeParentPath(project) ?? "");
      if (parentId && parentId !== project.id) groups.get(parentId)!.worktrees.push(groups.get(project.id)!);
    }
    const nested = new Set([...groups.values()].flatMap((entry) => entry.worktrees.map((child) => child.project.id)));
    const folders = folderProjects.filter((project) => !nested.has(project.id)).map((project) => groups.get(project.id)!);
    return { loose, folders, count: topLevel.length };
  }, [projects, topLevel]);
  /** The node sessions of a workflow's conversation, indented under its row once unfolded. */
  const renderChildren = (parent: Thread, visited = new Set<string>()): ReactNode => {
    if (visited.has(parent.id) || !openWorkflows.includes(parent.id)) return null;
    const children = childrenOf.get(parent.id)?.filter((child) => child.workflowSession);
    if (!children?.length) return null;
    visited.add(parent.id);
    return (
      <div className="thread-children" role="group" aria-label={tr("sidebar.subtasks_of_value", { p0: parent.title })}>
        {children.map((child) => (
          <Fragment key={child.id}>
            <ThreadRow pane={visibleSessions.indexOf(child.id)} thread={child} child active={threadView && child.id === shownActiveId} disclosure={disclosureOf(child)}
              subtasks={folded.get(child.id)} unread={unreadThreadIds.includes(child.id)}
              onClick={() => onSelectThread(openTarget(child))} onDelete={() => onDeleteThread(child)} onMenu={openRowMenu(child)} />
            {renderChildren(child, visited)}
          </Fragment>
        ))}
      </div>
    );
  };

  const renderFolder = (group: FolderGroup, draftProject: Project | undefined, worktree: boolean): ReactNode => {
    const folderLabel = worktree ? (group.project.branch ?? projectLabel(group.project)) : projectLabel(group.project);
    const open = !collapsed.includes(group.project.id);
    const draftHere = draftProject?.id === group.project.id;
    const projectBusy = threads.some((thread) => thread.projectId === group.project.id && busy(thread));
    const menu = folderMenu?.id === group.project.id ? folderMenu : null;
    const removeTree = worktree && onRemoveWorktree;
    const adjust = tr("sidebar.adjust_project", { p0: folderLabel });
    const create = tr("threadsidebar.create_a_new_value_in_value", { p0: folderLabel, p1: noun });
    return (
      <section className={`folder-group ${worktree ? "worktree-group" : ""}`} key={group.project.id} data-project-id={group.project.id} aria-label={folderLabel}>
        <div className={`folder-group-header${menu ? " adjusting" : ""}`}>
          <button className="folder-group-toggle" type="button" aria-expanded={open} title={group.project.path}
            onClick={() => toggleCollapsed(group.project.id)}>
            {worktree ? <GitBranch size={13} /> : open ? <FolderOpen size={14} /> : <Folder size={14} />}
            <strong>{folderLabel}</strong>
            {worktree ? <small className="worktree-badge">{tr("sidebar.worktree")}</small>
              : group.project.branch ? (
                <small title={group.project.dirtyFiles ? tr("threadsidebar.value_value_changed_files", { p0: group.project.branch, p1: group.project.dirtyFiles }) : group.project.branch}>
                  {group.project.branch}{group.project.dirtyFiles ? ` · ${group.project.dirtyFiles}` : ""}
                </small>
              ) : null}
          </button>
          {removeTree || group.project.removable ? (
            <button className="folder-adjust" type="button" title={adjust} aria-label={adjust} data-testid="adjust-project"
              aria-haspopup="menu" aria-expanded={Boolean(menu)} onClick={({ currentTarget: trigger }) => {
                const rect = trigger.getBoundingClientRect();
                setFolderMenu(menu ? null : { id: group.project.id, trigger, x: rect.right, y: rect.bottom + 4 });
              }}>
              <SlidersHorizontal size={14} />
            </button>
          ) : null}
          <button className="folder-add" type="button" aria-label={create} title={create}
            onClick={() => onStartThread(group.project.id)} data-testid="new-thread-in-project">
            <Plus size={15} />
          </button>
          {menu && <RowMenu menu={menu} label={folderLabel} alignRight
            onArchive={onArchiveProject ? () => onArchiveProject(group.project) : undefined}
            archiveBlocked={projectBusy} onClose={() => setFolderMenu(null)}
            removeLabel={removeTree ? tr("sidebar.remove_worktree_value", { p0: folderLabel }) : tr("overlays.remove_project")}
            onRemove={() => (removeTree || onRemoveProject)(group.project)} />}
        </div>
        {open ? (
          <div className="thread-nested">
            {draftHere ? <DraftRow noun={noun} /> : null}
            {group.threads.length ? renderRows(group.project.id, group.threads, FOLDER_LIMIT)
              : draftHere || group.worktrees.length ? null : <div className="folder-empty">{tr("threadsidebar.no_value_yet", { p0: noun })}</div>}
            {group.worktrees.map((child) => renderFolder(child, draftProject, true))}
          </div>
        ) : null}
      </section>
    );
  };

  const renderRows = (id: string, rows: Thread[], limit: number) => (
    <ThreadRows
      id={id}
      threads={rows}
      limit={limit}
      expanded={expanded}
      onExpand={(value) => setExpanded((current) => [...current, value])}
      activeThreadId={threadView ? shownActiveId : null}
      visibleSessions={visibleSessions}
      unreadThreadIds={unreadThreadIds}
      onSelectThread={onSelectThread}
      onDeleteThread={onDeleteThread}
      onMenu={openRowMenu}
      renderChildren={renderChildren}
      disclosureOf={disclosureOf}
      folded={folded}
    />
  );
  // The noun sits inside sentences ("No task yet", "Standalone task"), so it is not capitalised.
  const noun = tr("computerpanel.task").toLocaleLowerCase();
  const { loose, folders, count } = development;
  const draftProject = drafting ? projects.find((project) => project.id === activeProjectId) : undefined;
  const draftIsLoose = drafting && (!draftProject || isGeneralProject(draftProject));

  return (
    <aside className="thread-sidebar" aria-label={tr("sidebar.navigation")}>
      <nav className="sidebar-nav" aria-label={tr("sidebar.navigation")}>
        <button className="sidebar-nav-item primary" type="button" onClick={onCreateThread} data-testid="new-thread">
          <SquarePen size={15} />
          <span>{tr("conversation.new_task")}</span>
          <kbd>{modifierKey} N</kbd>
        </button>
        <button className="sidebar-nav-item" type="button" onClick={onOpenSearch} data-testid="open-search">
          <Search size={15} />
          <span>{tr("sidebar.search")}</span>
          <kbd>{modifierKey} K</kbd>
        </button>
        {onOpenWorkflows ? (
          <button className={`sidebar-nav-item ${view === "workflows" ? "active" : ""}`} type="button" onClick={onOpenWorkflows}
            aria-current={view === "workflows" ? "page" : undefined} aria-label={tr("workflows.title")} data-testid="open-workflows">
            <Workflow size={15} />
            <span>{tr("workflows.title")}</span>
          </button>
        ) : null}
      </nav>

      <div className="thread-list" data-testid="thread-list">
        <SidebarSection id={DEVELOPMENT} label={tr("app.development")} count={count}
          collapsed={collapsed.includes(DEVELOPMENT)} onToggle={() => toggleCollapsed(DEVELOPMENT)}
          action={(
            <button type="button" onClick={onCreateThread} aria-label={tr("conversation.new_task")} title={tr("conversation.new_task")}
              className="section-add" data-testid="new-task-in-section"><Plus size={14} /></button>
          )}>
          {folders.map((group) => renderFolder(group, draftProject, false))}
          {folders.length && (loose.length || draftIsLoose) ? <div className="list-section-label">{tr("threadsidebar.standalone_value", { p0: noun })}</div> : null}
          {draftIsLoose ? <DraftRow noun={noun} /> : null}
          {renderRows("loose", loose, TOP_LIMIT)}
          {!count && !drafting && !folders.length ? (
            <div className="sidebar-empty">
              <FileClock size={16} />
              <span>{tr("threadsidebar.no_value_yet", { p0: noun })}</span>
            </div>
          ) : null}
        </SidebarSection>
      </div>

      {/* The footer's entries are icons that each open a dialog; their names show on hover. */}
      <footer className="sidebar-footer">
        <button className="icon-button" type="button" onClick={onOpenSettings} aria-label={tr("overlays.settings")} title={tr("overlays.settings")}>
          <Settings2 size={15} />
        </button>
        {onOpenGitHub ? (
          <>
            <button className="icon-button" type="button" onClick={() => onOpenGitHub("pulls")} aria-label="Pull requests" title="Pull requests"
              data-testid="open-pull-requests"><GitPullRequest size={15} /></button>
            <button className="icon-button" type="button" onClick={() => onOpenGitHub("issues")} aria-label="Issues" title="Issues"
              data-testid="open-issues"><CircleDot size={15} /></button>
          </>
        ) : null}
        {onOpenUsage ? (
          <button className="icon-button" type="button" onClick={onOpenUsage} aria-label={tr("contextmeter.usage")} title={tr("contextmeter.usage")}
            data-testid="open-usage"><ChartNoAxesColumn size={15} /></button>
        ) : null}
        {backendMode === "mock" && <span className="sidebar-mode-badge">{tr("threadsidebar.demo_mode")}</span>}
      </footer>
      {/* Delete stays on the row's own button; the menu holds only what the row does not show.
          A workflow's node session goes with its conversation, so it has no menu of its own. */}
      {rowMenu && onArchiveThread && !rowMenu.thread.workflowSession ? (
        <RowMenu
          menu={rowMenu} label={rowMenu.thread.title}
          onArchive={() => onArchiveThread(rowMenu.thread)}
          archiveBlocked={busy(rowMenu.thread) || Boolean(folded.get(rowMenu.thread.id)?.running
            || folded.get(rowMenu.thread.id)?.waiting?.waitingFor)}
          onClose={() => setRowMenu(null)}
        />
      ) : null}
    </aside>
  );
}

/** Arrow keys, Home and End move between a menu's items, wrapping at the ends. */
function moveInMenu(event: KeyboardEvent<HTMLElement>, selector: string) {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = event.key === "ArrowDown" ? at + 1 : event.key === "ArrowUp" ? at - 1
    : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
  if (next === null || !items.length) return;
  event.preventDefault();
  items[(next + items.length) % items.length].focus();
}

interface MenuAnchor { trigger: HTMLElement; x: number; y: number }
interface RowMenuState extends MenuAnchor { thread: Thread }

/** Shared by the conversation context menu and the folder's adjustment button. */
function RowMenu({ menu, label, alignRight, onArchive, archiveBlocked, onRemove, removeLabel, onClose }: {
  menu: MenuAnchor;
  label: string;
  alignRight?: boolean;
  onArchive?: () => void;
  onRemove?: () => void;
  removeLabel?: string;
  archiveBlocked: boolean;
  onClose: () => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(menu.trigger);
  trigger.current = menu.trigger;
  const [at, setAt] = useState({ left: menu.x, top: menu.y });
  useDismiss(true, onClose, wrap, trigger);
  useLayoutEffect(() => {
    const box = wrap.current?.getBoundingClientRect();
    if (!box) return;
    setAt({ left: Math.max(4, Math.min(alignRight ? menu.x - box.width : menu.x, window.innerWidth - box.width - 4)),
      top: Math.max(4, Math.min(menu.y, window.innerHeight - box.height - 4)) });
    wrap.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const dismiss = (event: Event) => {
      if (event.type === "resize" || (event.target instanceof Element && event.target.contains(menu.trigger))) onClose();
    };
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [menu, alignRight]);
  const choose = (run: () => void) => () => { onClose(); menu.trigger.focus(); run(); };
  return (
    <div ref={wrap} className="sidebar-context-menu surface-popover" role="menu"
      aria-label={label} style={at} onKeyDown={(event) => moveInMenu(event, '[role="menuitem"]:not(:disabled)')}
      onContextMenu={(event) => event.preventDefault()}>
      {onArchive && (
        <button type="button" role="menuitem" disabled={archiveBlocked} title={archiveBlocked ? tr("sidebar.archive_blocked") : undefined}
          onClick={choose(onArchive)}>
          <Archive size={13} /><span>{tr("sidebar.archive")}</span>
        </button>
      )}
      {onRemove && <button type="button" role="menuitem" className="danger" onClick={choose(onRemove)}>
        <Trash2 size={13} /><span>{removeLabel}</span>
      </button>}
    </div>
  );
}

function SidebarSection({ id, label, count, collapsed, onToggle, action, children }: {
  id: string;
  label: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="sidebar-section" data-section={id} aria-label={label}>
      <div className="sidebar-section-header">
        <button type="button" className="sidebar-section-toggle" aria-expanded={!collapsed} onClick={onToggle}>
          {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          <span>{label}</span>
          {count ? <small>{count}</small> : null}
        </button>
        {action ? <div className="sidebar-section-actions">{action}</div> : null}
      </div>
      {collapsed ? null : <div className="sidebar-section-body">{children}</div>}
    </section>
  );
}

/** The unsent draft reads as the row it is about to become; it scrolls into view so a draft
 * parked below long folders is never out of sight. */
function DraftRow({ noun }: { noun: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollIntoView({ block: "nearest" }); }, []);
  return (
    <div className="thread-draft-row" aria-current="true" data-testid="draft-row" ref={ref}>
      <span className="thread-title-line"><strong>{tr("threadsidebar.unsent_value", { p0: noun })}</strong></span>
    </div>
  );
}

/** Folded sessions under a row, and the way to unfold them. */
interface Disclosure { open: boolean; onToggle: () => void }

function ThreadRows({
  id,
  threads,
  limit,
  expanded,
  onExpand,
  activeThreadId,
  unreadThreadIds,
  visibleSessions,
  onSelectThread,
  onDeleteThread,
  onMenu,
  renderChildren,
  disclosureOf,
  folded,
}: {
  id: string;
  threads: Thread[];
  limit: number;
  expanded: string[];
  onExpand: (id: string) => void;
  activeThreadId: string | null;
  unreadThreadIds: string[];
  visibleSessions: string[];
  onSelectThread: (threadId: string) => void;
  onDeleteThread: (thread: Thread) => void;
  onMenu?: (thread: Thread) => (event: MouseEvent<HTMLElement>) => void;
  renderChildren?: (parent: Thread) => ReactNode;
  disclosureOf?: (thread: Thread) => Disclosure | undefined;
  folded?: Map<string, FoldedSubtasks>;
}) {
  // A live prompt remains reachable beyond the short list, in its chronological position.
  const shown = expanded.includes(id) ? threads : threads.filter((thread, index) =>
    index < limit || visibleSessions.includes(thread.id) || thread.id === activeThreadId || thread.waitingFor || folded?.get(thread.id)?.waiting);
  return (
    <>
      {shown.map((thread) => (
        <Fragment key={thread.id}>
          <ThreadRow
            pane={visibleSessions.indexOf(thread.id)}
            thread={thread}
            active={thread.id === activeThreadId}
            disclosure={disclosureOf?.(thread)}
            subtasks={folded?.get(thread.id)}
            unread={unreadThreadIds.includes(thread.id)}
            onClick={() => onSelectThread(requestTarget(thread, folded?.get(thread.id)?.waiting).id)}
            onDelete={() => onDeleteThread(thread)}
            onMenu={onMenu?.(thread)}
          />
          {renderChildren?.(thread)}
        </Fragment>
      ))}
      {shown.length < threads.length ? (
        <button className="thread-more" type="button" onClick={() => onExpand(id)}>
          {tr("threadsidebar.show_more_value", { p0: threads.length - shown.length })}
        </button>
      ) : null}
    </>
  );
}

function ThreadRow({
  pane,
  thread,
  child = false,
  active,
  unread = false,
  onClick,
  onDelete,
  onMenu,
  disclosure,
  subtasks,
}: {
  pane: number;
  thread: Thread;
  /** A workflow node session, indented under its conversation with its harness and model. */
  child?: boolean;
  /** The row has sessions folded under it: a workflow's conversation and its node sessions. */
  disclosure?: Disclosure;
  /** Delegated subtasks the row stands for: one waiting on the user shows as the row's state. */
  subtasks?: FoldedSubtasks;
  active: boolean;
  unread?: boolean;
  onClick: () => void;
  onDelete: () => void;
  /** Open the row's context menu (right-click, or the keyboard's menu key). */
  onMenu?: (event: MouseEvent<HTMLElement>) => void;
}) {
  const harness = harnessLabel(thread.runtime);
  const state = requestTarget(thread, subtasks?.waiting);
  const status = state.waitingFor ? "attention" : state.status;
  const identity = thread.swarmRole ? [tr(`swarms.${thread.swarmRole}`), thread.swarmAgentId].filter(Boolean).join(" · ") : "";
  const hint = [identity, thread.summary, thread.runtime?.model
    ? `${thread.runtime.provider} · ${thread.runtime.model}` : harness, thread.updatedAt].filter(Boolean).join(" · ");
  const stateLabel = state.waitingFor === "approval" ? tr("threadsidebar.awaiting_approval")
    : state.waitingFor === "question" ? tr("conversation.waiting_for_an_answer")
    : state.status === "running" ? tr("conversation.running")
    : state.status === "attention" ? tr("threadsidebar.needs_attention")
    : unread ? tr("threadsidebar.new_reply") : "";
  const running = subtasks?.running ? tr("sidebar.subtasks_running_value", { p0: subtasks.running }) : "";
  const childModel = child ? [thread.runtime?.provider, thread.runtime?.model].filter(Boolean).join(" · ") : "";
  return (
    <div
      className={`thread-row ${active ? "active" : ""} ${unread ? "unread" : ""} ${child ? "child-row" : ""}`}
      data-side={pane < 0 ? undefined : pane === 0 ? tr("tabs.left") : tr("tabs.right")}
      data-status={status}
      data-unread={unread || undefined}
      data-swarm-role={thread.swarmRole}
      data-testid={child ? "subtask-row" : undefined}
      onContextMenu={onMenu}
    >
      {disclosure ? (
        <button type="button" className="thread-disclosure" aria-expanded={disclosure.open} data-testid="node-sessions-toggle"
          aria-label={tr("workflows.node_sessions")} title={tr("workflows.node_sessions")} onClick={disclosure.onToggle}>
          {disclosure.open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      ) : null}
      <button className="thread-row-select" type="button" draggable data-session-id={thread.id}
        onDragStart={event => dragSessions(event.dataTransfer, [thread.id])} onClick={onClick} title={hint} aria-current={active ? "true" : undefined}
        aria-label={stateLabel || running ? `${thread.title}（${[stateLabel, running].filter(Boolean).join(" · ")}）` : undefined}>
        {/* Status sits before the title so running and waiting rows read at a glance. */}
        <span className="thread-meta" title={stateLabel || undefined}>
          {child && status !== "running" && status !== "attention" ? <CornerDownRight size={12} className="thread-child-mark" />
            : status === "running" ? <span className="thread-status-dot" />
            : state.waitingFor === "question" ? <MessageCircleQuestion size={13} />
            : status === "attention" ? <CircleAlert size={13} />
            : unread ? <span className="thread-unread-dot" /> : null}
        </span>
        <span className="thread-title-line">
          <strong>{thread.title}</strong>
          {subtasks?.running ? <small className="thread-subtasks" title={running}><Bot size={12} />{subtasks.running}</small> : null}
        </span>
        {/* Work that needs the user says so in words; a run is the dot alone (its label is read aloud). */}
        {state.waitingFor
          ? <small className="thread-state attention">{stateLabel}</small>
          : harness ? <small className="thread-harness" title={childModel || undefined}>{harness}</small> : null}
      </button>
      <button
        className="thread-delete-button"
        type="button"
        aria-label={tr("threadsidebar.delete_value", { p0: thread.title })}
        title={thread.status === "running" ? tr("threadsidebar.stop_the_run_first") : tr("threadsidebar.delete_task")}
        disabled={thread.status === "running"}
        onClick={onDelete}
        data-testid="delete-thread"
      >
        <Trash2 size={13} />
      </button>
    </div>
  );
}
