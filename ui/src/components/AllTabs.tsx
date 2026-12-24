import { t as tr } from "../../electron/i18n.mjs";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CornerDownLeft,
  FolderClosed,
  GitBranch,
  Globe,
  LoaderCircle,
  MessageCircle,
  Pin,
  Search,
  SearchX,
  X,
} from "lucide-react";
import "./all-tabs.css";

export type TabItem = {
  id: string;
  title: string;
  kind: "session" | "browser";
  groupId: string | null;
  project: string;
  badge: string;
  branch?: string;
  url?: string;
  active: boolean;
  side?: "left" | "right";
  pinned?: boolean;
  running?: boolean;
};

const filters = {
  get all() {
    return tr("tabs.all");
  },
  get session() {
    return tr("tabs.session");
  },
  get browser() {
    return tr("tabs.pages");
  },
};
type Filter = keyof typeof filters;
type Group = Pick<TabItem, "project" | "badge" | "branch"> & { key: string | null; tabs: TabItem[] };

function groupTabs(items: TabItem[]) {
  const groups: Group[] = [];
  // Only join adjacent tabs. A standalone page can split two runs of the same project.
  for (const tab of items) {
    const key =
      tab.groupId !== null
        ? "group:" + tab.groupId
        : tab.kind === "browser"
          ? null
          : JSON.stringify([tab.project, tab.badge, tab.branch]);
    const previous = groups.at(-1);
    if (key !== null && previous?.key === key) {
      previous.project ||= tab.project;
      previous.badge ||= tab.badge;
      previous.branch ||= tab.branch;
      previous.tabs.push(tab);
    } else {
      groups.push({ key, project: tab.project, badge: tab.badge, branch: tab.branch, tabs: [tab] });
    }
  }
  return groups;
}

function filterTabs(groups: Group[], query: string, kind: Filter) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const counts = { all: 0, session: 0, browser: 0 };
  const rows: TabItem[] = [];
  const sections = [];
  for (const group of groups) {
    const start = rows.length;
    const meta = [group.project, group.badge, group.branch].join(" ");
    const tabs = group.tabs.filter((tab) => {
      if (terms.length) {
        const text = [meta, tab.project, tab.badge, tab.branch, tab.title, tab.url].join(" ").toLowerCase();
        if (!terms.every((term) => text.includes(term))) return false;
      }
      counts.all++;
      counts[tab.kind]++;
      if (kind !== "all" && kind !== tab.kind) return false;
      rows.push(tab);
      return true;
    });
    if (tabs.length) sections.push({ ...group, tabs, start });
  }
  return { sections, rows, counts };
}

export function AllTabs({
  items,
  anchor,
  onSelect,
  onClose,
  onDismiss,
  onDragTab,
}: {
  items: TabItem[];
  anchor: HTMLElement;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onDismiss: () => void;
  onDragTab?: (id: string) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const gridId = useId();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Filter>("all");
  const groups = useMemo(() => groupTabs(items), [items]);
  const { sections, rows, counts } = useMemo(() => filterTabs(groups, query, kind), [groups, query, kind]);
  const [cursor, setCursor] = useState(() =>
    Math.max(
      0,
      rows.findIndex((tab) => tab.active),
    ),
  );
  const index = Math.min(cursor, rows.length - 1);
  const current = rows[index];

  useLayoutEffect(() => {
    const el = panel.current!;
    function place() {
      const rect = anchor.getBoundingClientRect();
      const edge = 8;
      const left = Math.max(edge, Math.min(rect.right - el.offsetWidth, window.innerWidth - el.offsetWidth - edge));
      const top = Math.max(edge, rect.bottom + 6);
      const below = window.innerHeight - top - edge;
      const above = rect.top - 6 - edge;
      const up = below < 280 && above > below;
      el.style.left = left + "px";
      el.style.top = up ? "auto" : top + "px";
      el.style.bottom = up ? window.innerHeight - rect.top + 6 + "px" : "auto";
      el.style.maxHeight = Math.min(552, Math.max(0, up ? above : below)) + "px";
    }
    place();
    search.current?.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [anchor]);

  useEffect(() => {
    function outside(event: PointerEvent) {
      const path = event.composedPath();
      if (!path.includes(anchor) && !path.includes(panel.current!)) onDismiss();
    }
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [anchor, onDismiss]);

  useLayoutEffect(() => {
    if (index <= 0) grid.current?.scrollTo(0, 0);
    else grid.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [index, current?.id, query, kind]);

  function reset(nextQuery: string, nextKind: Filter) {
    setQuery(nextQuery);
    setKind(nextKind);
    setCursor(0);
    search.current?.focus();
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      anchor.focus({ preventScroll: true });
      onDismiss();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!rows.length) return;
      search.current?.focus();
      setCursor((index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
    } else if (event.key === "Enter" && event.target === search.current) {
      if (current) onSelect(current.id);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function renderRow(tab: TabItem, position: number) {
    const selected = position === index;
    const title = tab.title || tab.url || tr("tabs.untitled");
    const Icon = tab.kind === "browser" ? Globe : MessageCircle;
    return (
      <div
        key={tab.id}
        className="all-tabs-row"
        role="row"
        id={gridId + position}
        aria-selected={selected}
        draggable
        onDragStart={(event) => {
          event.dataTransfer.setData("application/x-cleo-deck-tab", tab.id);
          event.dataTransfer.effectAllowed = "move";
          onDragTab?.(tab.id);
        }}
      >
        <div role="gridcell">
          <button
            type="button"
            className="all-tabs-pick"
            tabIndex={-1}
            title={[title, tab.url].filter(Boolean).join("\n")}
            aria-current={tab.active || undefined}
            onClick={() => onSelect(tab.id)}
          >
            <Icon size={14} aria-label={filters[tab.kind]} />
            <span>{title}</span>
            {tab.url && tab.url !== title && <small>{tab.url.replace(/^https?:\/\/(www\.)?/i, "").split(/[?#]/)[0]}</small>}
            {tab.pinned && <Pin size={12} fill="currentColor" aria-label={tr("tabs.pinned")} />}
            {tab.running && <LoaderCircle size={13} className="spin" aria-label={tr("tabs.running")} />}
            {tab.side ? (
              <small className="all-tabs-side" aria-label={tab.side === "left" ? tr("tabs.left_pane") : tr("tabs.right_pane")}>
                {tab.side === "left" ? tr("tabs.left") : tr("tabs.right")}
              </small>
            ) : (
              tab.active && <Check size={14} aria-label={tr("tabs.current")} />
            )}
          </button>
        </div>
        <div role="gridcell">
          <button
            type="button"
            className="all-tabs-close"
            tabIndex={selected ? 0 : -1}
            aria-label={tr("tabs.close_name", { p0: title })}
            title={tr("tabs.close_tab")}
            onClick={() => {
              search.current?.focus();
              setCursor(position);
              onClose(tab.id);
            }}
          >
            <X size={13} />
          </button>
        </div>
      </div>
    );
  }

  return createPortal(
    <div className="all-tabs" ref={panel} role="dialog" aria-label={tr("tabs.overview")} onKeyDown={keyDown}>
      <div className="all-tabs-search">
        <Search size={16} />
        <input
          ref={search}
          role="combobox"
          aria-label={tr("tabs.search")}
          aria-controls={gridId}
          aria-expanded="true"
          aria-haspopup="grid"
          aria-autocomplete="list"
          aria-activedescendant={current ? gridId + index : undefined}
          placeholder={tr("tabs.search_hint")}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => reset(event.target.value, kind)}
        />
        {query && (
          <button type="button" aria-label={tr("tabs.reset")} onClick={() => reset("", kind)}>
            <X size={14} />
          </button>
        )}
        <kbd>Esc</kbd>
      </div>
      <div className="all-tabs-filters" role="group" aria-label={tr("tabs.filters")}>
        {(Object.keys(filters) as Filter[]).map((key) => (
          <button type="button" key={key} aria-pressed={kind === key} onClick={() => reset(query, key)}>
            {filters[key]} <span>{counts[key]}</span>
          </button>
        ))}
        <span className="all-tabs-hints" aria-hidden="true">
          <ArrowUp size={12} />
          <ArrowDown size={12} /> {tr("tabs.move")} <CornerDownLeft size={12} /> {tr("tabs.switch")}
        </span>
      </div>
      <div className="all-tabs-results" id={gridId} ref={grid} role="grid" aria-label={tr("tabs.list")}>
        {sections.map(({ key, project, badge, branch, tabs, start }) => {
          if (key === null) return renderRow(tabs[0], start);
          const label = [project || tr("tabs.ungrouped_sessions"), badge, branch].filter(Boolean).join(" · ");
          return (
            <div key={tabs[0].id} role="rowgroup" aria-label={label}>
              <div className="all-tabs-heading" title={label} aria-hidden="true">
                <FolderClosed size={13} />
                <strong>{project || tr("tabs.ungrouped_sessions")}</strong>
                {badge && <small data-main={badge.toLowerCase() === "main"}>{badge}</small>}
                {branch && branch.toLowerCase() !== badge.toLowerCase() && (
                  <span className="all-tabs-branch">
                    <GitBranch size={11} />
                    <span>{branch}</span>
                  </span>
                )}
              </div>
              {tabs.map((tab, offset) => renderRow(tab, start + offset))}
            </div>
          );
        })}
      </div>
      {!current && (
        <div role="status" className="all-tabs-empty">
          <SearchX size={22} />
          {!items.length ? tr("tabs.none") : query ? tr("tabs.no_match") : tr("tabs.no_match")}
          {!!items.length && (
            <button type="button" onClick={() => reset("", "all")}>
              {tr("tabs.show_all")}
            </button>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}
