import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { heldSpace as holdFor, itemShare, pivotSpace, ROW_ESTIMATE, type TimelineGaps } from "../timeline-geometry";

interface Row { id: string }

export type { TimelineGaps };

export function VirtualTimeline<T extends Row>({ rows, viewport, follow, bottomInset = 0, threadId, render, onScroll, footer,
  hidden = { before: 0, after: 0 }, items = rows.length, gaps, pin }: {
  rows: T[]; viewport: RefObject<HTMLDivElement | null>; follow: RefObject<boolean>;
  bottomInset?: number;
  footer?: ReactNode;
  /** `onScroll` reports the reader moving the view, by how many pixels (negative is up). */
  threadId: string; render: (row: T) => ReactNode; onScroll: (delta: number) => void;
  /** How many items of the history lie before and after the loaded ones. The page holds space for
   * them, so the scrollbar stands for the whole conversation, not for the loaded window. */
  hidden?: { before: number; after: number };
  /** How many items the rows stand for: a folded turn is one row for many items. */
  items?: number;
  /** Filled in on every render with where the rows and the held space are. */
  gaps?: RefObject<TimelineGaps>;
  /** A row to hold at `top` pixels from the top of the view on the next render, once. With `ratio`
   * its top stays at that share of the scroll range (the thumb where it was dropped) while the
   * rows around it are measured: the held space is divided to put it there. */
  pin?: RefObject<{ id: string; top: number; ratio?: number } | null>;
}) {
  const container = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const observer = useRef<ResizeObserver | null>(null);
  // The reading position: the rows in view, top to bottom, each with its distance from the top of
  // the view. The first one still loaded is held in place when the rows around it change.
  const anchor = useRef<{ id: string; top: number }[]>([]);
  const previousThread = useRef(threadId);
  // The position this component last saw or set. Anything else is the reader's scrolling.
  const observedScrollTop = useRef<number | null>(null);
  const onScrollRef = useRef(onScroll);
  onScrollRef.current = onScroll;
  const [, refresh] = useState(0);
  // The height an item that is not loaded stands for, fixed while the window stays the same: the
  // held space does not change under the reader as rows are measured.
  const perItem = useRef({ key: "", value: ROW_ESTIMATE });
  // Native scrolling can move the viewport before its scroll event reaches React.
  const unobservedScroll = (top: number) => observedScrollTop.current !== null
    && Math.abs(top - observedScrollTop.current) > 1;
  // The space held before and after the rows, as last rendered.
  const heldSpace = useRef({ before: 0, after: 0 });
  // The row that keeps its place on the scrollbar as the rows are measured and the window changes:
  // the point `top` pixels below its top stays at `ratio` of the scroll range (see `pivotSpace`).
  // That point is the top of the view as it was when the pivot was taken.
  const pivot = useRef<{ id: string; top: number; ratio: number } | null>(null);
  // The layout the page shows, as committed: which window, where its rows are, what is held.
  const laidOut = useRef<{ key: string; index: Map<string, number>; offsets: number[]; before: number; after: number } | null>(null);
  const afterGap = useRef<HTMLDivElement>(null);
  const beforeGap = useRef<HTMLDivElement>(null);
  const visibleRows = useCallback(() => {
    if (!viewport.current) return [];
    const { top, bottom } = viewport.current.getBoundingClientRect();
    const seen: { id: string; top: number }[] = [];
    const mounted: { id: string; top: number; bottom: number }[] = [];
    for (const [id, element] of nodes.current) {
      const rect = element.getBoundingClientRect();
      mounted.push({ id, top: rect.top - top, bottom: rect.bottom - top });
      if (rect.bottom > top + 1 && rect.top < bottom) seen.push({ id, top: rect.top - top });
    }
    if (!seen.length && mounted.length) {
      // A view in the space held for history that is not loaded keeps its distance to the nearest
      // loaded row: a page that arrives there fills the space between, and the estimate of the
      // space further out may change without moving the view.
      mounted.sort((a, b) => a.top - b.top);
      const [first, last] = [mounted[0], mounted.at(-1)!];
      if (heldSpace.current.before && first.top >= bottom - top) seen.push({ id: first.id, top: first.top });
      else if (heldSpace.current.after && last.bottom <= 0) seen.push({ id: last.id, top: last.top });
    }
    return seen.sort((a, b) => a.top - b.top);
  }, [viewport]);
  const remember = useCallback(() => {
    if (!follow.current) anchor.current = visibleRows();
  }, [follow, visibleRows]);

  // The parent viewport ref is available after the complete layout commit.
  useEffect(() => {
    let frame = 0;
    const userScroll = () => {
      anchor.current = [];
    };
    const updateScroll = () => {
      frame = 0;
      const top = viewport.current?.scrollTop;
      if (top === undefined) return;
      const previous = observedScrollTop.current;
      observedScrollTop.current = top;
      // The event also follows a position the layout pass set, and one the page moved to by
      // itself (it got shorter). Both were seen there; only a new position is the reader's.
      if (previous === null || Math.abs(top - previous) > 1) { onScrollRef.current(top - (previous ?? top)); remember(); }
      refresh(value => value + 1);
    };
    const scroll = () => { if (!frame) frame = requestAnimationFrame(updateScroll); };
    const element = viewport.current;
    element?.addEventListener("scroll", scroll);
    element?.addEventListener("wheel", userScroll, { passive: true });
    element?.addEventListener("pointerdown", userScroll);
    element?.addEventListener("keydown", userScroll);
    return () => {
      cancelAnimationFrame(frame);
      element?.removeEventListener("scroll", scroll);
      element?.removeEventListener("wheel", userScroll);
      element?.removeEventListener("pointerdown", userScroll);
      element?.removeEventListener("keydown", userScroll);
    };
  }, [viewport, remember]);

  useEffect(() => {
    observer.current = new ResizeObserver(entries => {
      let changed = false;
      for (const entry of entries) {
        if (entry.target === viewport.current) { changed = true; continue; }
        const id = (entry.target as HTMLElement).dataset.rowId!;
        const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
        if (Math.abs((heights.current.get(id) ?? ROW_ESTIMATE) - height) > 0.5) {
          heights.current.set(id, height); changed = true;
        }
      }
      if (changed) refresh(value => value + 1);
    });
    for (const node of nodes.current.values()) observer.current.observe(node);
    if (viewport.current) observer.current.observe(viewport.current);
    return () => observer.current?.disconnect();
  }, []);

  if (previousThread.current !== threadId) {
    heights.current.clear(); anchor.current = []; follow.current = true;
    observedScrollTop.current = null; pivot.current = null; laidOut.current = null;
    previousThread.current = threadId;
  }
  const activeIds = new Set(rows.map(row => row.id));
  for (const id of heights.current.keys()) if (!activeIds.has(id)) heights.current.delete(id);
  const offsets = [0];
  for (const row of rows) offsets.push(offsets.at(-1)! + (heights.current.get(row.id) ?? ROW_ESTIMATE));
  // Taken again when the window changes, and once its first rows have been measured.
  const windowKey = [threadId, rows[0]?.id, rows.at(-1)?.id, items, heights.current.size > 0].join("\n");
  if (perItem.current.key !== windowKey) perItem.current = { key: windowKey, value: itemShare(offsets.at(-1)!, items) };
  // As long as one height per item, also when a long conversation hits the browser's limit.
  const even = holdFor(hidden, items, perItem.current.value);
  heldSpace.current = { before: even.before, after: even.after };
  const view = viewport.current;
  const height = Math.max(1, (view?.clientHeight ?? 700) - bottomInset);
  // Where the held space before the rows starts in the page, below the timeline's own padding.
  const start = beforeGap.current ?? container.current;
  const containerTop = view && start ? start.getBoundingClientRect().top - view.getBoundingClientRect().top + view.scrollTop : 0;
  // Read before this render changes the page: a position nobody has seen yet is the reader's
  // scrolling. One that differs only after the change is the page moving, and is no input.
  const renderTop = view?.scrollTop ?? 0;
  const moved = unobservedScroll(renderTop);
  // With nothing remembered (input cleared it, or the reader moved), the rows are where the reader
  // sees them right now. Taken before the change, the layout pass undoes exactly what it moved.
  if (moved) anchor.current = visibleRows();
  else if (!follow.current && !anchor.current.length) anchor.current = visibleRows();
  // A row asked for is where the reading position is from now on.
  const pinned = pin?.current && activeIds.has(pin.current.id) ? pin.current : null;
  if (pinned) { anchor.current = [{ id: pinned.id, top: pinned.top }]; pin!.current = null; }
  // The page as committed: how far it scrolls, and what lies below the rows and their held space
  // (read off the page: rows rendered there may not be measured yet).
  const shown = laidOut.current;
  const range = view ? Math.max(1, view.scrollHeight - view.clientHeight) : 1;
  const below = view && afterGap.current ? Math.max(0, view.scrollHeight - (afterGap.current.getBoundingClientRect().bottom
    - view.getBoundingClientRect().top + view.scrollTop)) : 0;
  const loadedKey = [rows[0]?.id, rows.at(-1)?.id, items].join("\n");
  if (!hidden.before || !hidden.after) pivot.current = null;
  else if (pinned?.ratio !== undefined) pivot.current = { id: pinned.id, top: pinned.top, ratio: pinned.ratio };
  else if (view && shown && (shown.key !== loadedKey || (pivot.current && !activeIds.has(pivot.current.id)))) {
    // The window changed: the thumb stays where it is, with the row the reader is at, wherever the
    // rows that came and went put the held space and however long the page is now.
    const at = anchor.current.find(entry => activeIds.has(entry.id) && shown.index.has(entry.id));
    pivot.current = at ? { id: at.id, top: at.top,
      ratio: (containerTop + shown.before + shown.offsets[shown.index.get(at.id)!] - at.top) / range }
      : pivot.current && activeIds.has(pivot.current.id) ? pivot.current : null;
  }
  const pivotIndex = pivot.current ? rows.findIndex(row => row.id === pivot.current!.id) : -1;
  // The page is as long whichever way the held space is divided.
  const divided = pivotIndex >= 0 && view ? pivotSpace(even, hidden, pivot.current!.ratio,
    Math.max(1, containerTop + even.before + even.after + offsets.at(-1)! + below - view.clientHeight),
    containerTop + offsets[pivotIndex] - pivot.current!.top) : null;
  const { before: gapBefore, after: gapAfter } = divided ?? even;
  heldSpace.current = { before: gapBefore, after: gapAfter };
  if (gaps) gaps.current = { top: containerTop, before: gapBefore, rows: offsets.at(-1)!, after: gapAfter };
  // From here on in the coordinates of the rows: the held space before them is left out.
  let scrollTop = renderTop - containerTop - gapBefore;
  // Paging can drop the rows at the top of the view; the next one down that is still loaded holds.
  const held = anchor.current.find(entry => activeIds.has(entry.id));
  const anchorIndex = held ? rows.findIndex(row => row.id === held.id) : -1;
  if (follow.current && !moved) scrollTop = Math.max(0, offsets.at(-1)! - height);
  else if (anchorIndex >= 0) scrollTop = Math.max(0, offsets[anchorIndex] - held!.top);
  let first = 0;
  while (first < rows.length - 1 && offsets[first + 1] < scrollTop) first++;
  let end = first;
  while (end < rows.length && offsets[end] < scrollTop + height) end++;
  first = Math.max(0, first - 4);
  end = Math.min(rows.length, end + 4);

  useLayoutEffect(() => {
    laidOut.current = { key: loadedKey, index: new Map(rows.map((row, index) => [row.id, index])), offsets, before: gapBefore, after: gapAfter };
    // Rows just mounted are measured before the page is painted, not when the ResizeObserver gets
    // to them: laid out at the estimate a long one would show the page at the wrong height for a
    // frame, with the held space divided for rows it does not have (the thumb off where a jump
    // dropped it). The render this asks for runs before the paint.
    let unmeasured = false;
    for (const [id, node] of nodes.current) {
      const measured = node.getBoundingClientRect().height;
      if (Math.abs((heights.current.get(id) ?? ROW_ESTIMATE) - measured) > 0.5) { heights.current.set(id, measured); unmeasured = true; }
    }
    const element = viewport.current;
    // What is below the rows can change in the same commit (the loading indicator goes with the
    // page it was for): a divided held space is worked out for it again, before the paint.
    const belowNow = element && afterGap.current ? Math.max(0, element.scrollHeight - (afterGap.current.getBoundingClientRect().bottom
      - element.getBoundingClientRect().top + element.scrollTop)) : below;
    if (unmeasured || (divided && Math.abs(belowNow - below) > 0.5)) refresh(value => value + 1);
    if (!element) return;
    const delta = moved ? renderTop - observedScrollTop.current! : 0;
    const node = held && nodes.current.get(held.id);
    // A reader who has just moved is where they put themselves, also away from the pinned end.
    // Following, the view is at the end of the page, or at the end of the loaded rows when history
    // after them is not loaded (a running conversation the reader left further back).
    if (follow.current && !moved) {
      const end = afterGap.current && gapAfter ? afterGap.current.getBoundingClientRect().top - element.getBoundingClientRect().top
        + element.scrollTop - (element.clientHeight - bottomInset) : element.scrollHeight;
      element.scrollTop = end; anchor.current = [];
    }
    else if (held && node) {
      const place = () => node.getBoundingClientRect().top - element.getBoundingClientRect().top;
      element.scrollTop += place() - held.top;
      // Rows above it are gone, or it cannot go back where it was (nothing is left above it): the
      // reading position is what the page shows now.
      if (held !== anchor.current[0] || Math.abs(place() - held.top) > 1) anchor.current = [];
    }
    observedScrollTop.current = element.scrollTop;
    // Reported with the rows back in place. Before that the page has already changed while the
    // position has not: the distances to its edges are not the ones the reader sees. What the
    // listener does to the page in turn is seen here as well.
    if (delta) { onScrollRef.current(delta); observedScrollTop.current = element.scrollTop; }
    if (!follow.current && !anchor.current.length) remember();
  });

  return <div className="timeline virtual-timeline" ref={container} data-testid="timeline"
    data-mounted-count={end - first} data-row-count={rows.length}>
    <div aria-hidden="true" className="virtual-timeline-gap" data-gap="before" ref={beforeGap} style={{ height: gapBefore }} />
    <div aria-hidden="true" style={{ height: offsets[first] }} />
    {rows.slice(first, end).map(row => <MeasuredRow key={row.id} row={row} render={render}
      nodes={nodes.current} observer={observer.current} />)}
    <div aria-hidden="true" style={{ height: offsets.at(-1)! - offsets[end] }} />
    <div aria-hidden="true" className="virtual-timeline-gap" data-gap="after" ref={afterGap} style={{ height: gapAfter }} />
    {footer}
  </div>;
}

// Scroll frames move the rendered window. Only newly visible or changed rows need their markdown rendered.
function TimelineRow<T extends Row>({ row, render, nodes, observer }: {
  row: T; render: (row: T) => ReactNode; nodes: Map<string, HTMLDivElement>; observer: ResizeObserver | null;
}) {
  const id = row.id;
  const ref = useCallback((node: HTMLDivElement | null) => {
    const previous = nodes.get(id);
    if (previous) observer?.unobserve(previous);
    if (node) { nodes.set(id, node); observer?.observe(node); } else nodes.delete(id);
  }, [id, nodes, observer]);
  return <div ref={ref} data-row-id={id} className="virtual-timeline-row">{render(row)}</div>;
}

const MeasuredRow = memo(TimelineRow) as typeof TimelineRow;
