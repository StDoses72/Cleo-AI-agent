export const ROW_ESTIMATE = 120;
// Estimated pixels per unloaded item, including items inside a folded row.
const ITEM_MIN = 16;
const ITEM_MAX = 400;
// Leave headroom for the loaded rows below the browser layout height limit.
export const HELD_MAX = 15_000_000;
// Request a few earlier items so the reader can scroll up immediately after a seek.
export const SEEK_LEAD = 10;

export interface Hidden { before: number; after: number }

export function itemShare(rowsHeight: number, items: number) {
  return Math.min(ITEM_MAX, Math.max(ITEM_MIN, rowsHeight / Math.max(1, items)));
}

/** Size both spacers on the same scale, even when the full history hits the pixel cap. */
export function heldSpace(hidden: Hidden, items: number, share: number) {
  const before = Math.max(0, hidden.before), after = Math.max(0, hidden.after);
  const perItem = Math.min(share, HELD_MAX / Math.max(1, before + after + items));
  return { before: Math.round(before * perItem), after: Math.round(after * perItem), perItem };
}

/** Shift space across the loaded window to keep the anchor at its fraction of the scroll range.
 *  The total stays fixed. An end of the history has no spacer to redistribute. */
export function pivotSpace(held: Hidden, hidden: Hidden, ratio: number, range: number, top: number) {
  if (hidden.before <= 0 || hidden.after <= 0) return null;
  const total = held.before + held.after;
  const before = Math.round(Math.min(total, Math.max(0, ratio * range - top)));
  return { before, after: total - before };
}

/** Where the loaded rows sit in the scrolled page, in pixels from its top, between the space held
 * for the history that is not loaded. */
export interface TimelineGaps { top: number; before: number; rows: number; after: number }

/** Map a distant scroll position to a one-based item order. Near the rows, use cursor paging. */
export function orderAt(view: { scrollTop: number; clientHeight: number }, gaps: TimelineGaps,
  unloaded: Hidden, last: number, total: number) {
  const { top, before, rows, after } = gaps;
  const at = view.scrollTop - top;
  if (unloaded.before && before && at + 2 * view.clientHeight < before)
    return 1 + Math.floor(Math.min(1, Math.max(0, at) / before) * (unloaded.before - 1));
  const past = at - before - rows;
  if (unloaded.after && after && past > view.clientHeight)
    return Math.min(total, last + 1 + Math.floor(Math.min(1, past / after) * (unloaded.after - 1)));
  return null;
}
