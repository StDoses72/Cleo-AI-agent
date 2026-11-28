import assert from "node:assert/strict";
import test from "node:test";
import { HELD_MAX, heldSpace, itemShare, orderAt, pivotSpace, SEEK_LEAD } from "../src/timeline-geometry.ts";

// As the timeline lays it out: held space, the loaded rows, held space, a footer below.
const ROW = 120, VIEW = 800, PAGE = 80, TOP = 0, FOOTER = 0;
/** The page for a window of loaded orders [first, last] out of `total`. */
const layout = (first, last, total) => {
  const items = last - first + 1;
  const hidden = { before: first - 1, after: total - last };
  const { before, after } = heldSpace(hidden, items, itemShare(items * ROW, items));
  const gaps = { top: TOP, before, rows: items * ROW, after };
  return { gaps, hidden, last, scrollHeight: TOP + before + items * ROW + after + FOOTER };
};
const ratio = (page, scrollTop) => scrollTop / (page.scrollHeight - VIEW);

/** The thumb dragged from the newest page to `fraction` and dropped: the page around the item there
 * is loaded and the item pinned to the top of the view, as Conversation does. `lead` is how many
 * items before it the page had room for (cleo/desktop/timeline.py gives fewer than SEEK_LEAD when
 * they are long). Output: the order and the thumb after it. */
const drag = (total, fraction, lead = SEEK_LEAD) => {
  const opened = layout(total - PAGE + 1, total, total);
  const scrollTop = fraction * (opened.scrollHeight - VIEW);
  const order = orderAt({ scrollTop, clientHeight: VIEW }, opened.gaps, opened.hidden, opened.last, total);
  assert.notEqual(order, null, "The view is far out in held space");
  const first = Math.max(1, order - lead), last = Math.min(total, first + PAGE - 1);
  const loaded = layout(first, last, total);
  const pinned = loaded.gaps.top + loaded.gaps.before + (order - first) * ROW;
  return { order, at: ratio(loaded, pinned), loaded };
};

for (const total of [10_000, 100_000, 1_000_000]) {
  test(`a thumb dropped in ${total} items stays where it was dropped once the history there is loaded`, () => {
    for (const [fraction, lead] of [0.05, 0.3, 0.5, 0.7, 0.95].flatMap(f => [[f, SEEK_LEAD], [f, 0], [f, 3]])) {
      const { order, at, loaded } = drag(total, fraction, lead);
      assert(Math.abs(order / total - fraction) < 0.002, `${fraction} of ${total} items hit item ${order}`);
      assert(Math.abs(at - fraction) < 0.002, `${fraction} of ${total} items: the thumb went to ${at.toFixed(4)} once item ${order} loaded`);
      assert(loaded.gaps.before + loaded.gaps.after <= HELD_MAX, "The held space stays under the browser's limit");
    }
  });
}

test("past the height limit both sides are held at one height per item, wherever the window is", () => {
  const total = 200_000;
  const perItem = new Set();
  for (const first of [1, 30_001, 70_001, total - PAGE + 1]) {
    const page = layout(first, first + PAGE - 1, total);
    assert(page.gaps.before + page.gaps.after <= HELD_MAX);
    if (page.hidden.before) perItem.add((page.gaps.before / page.hidden.before).toFixed(2));
    if (page.hidden.after) perItem.add((page.gaps.after / page.hidden.after).toFixed(2));
  }
  assert.deepEqual([...perItem], [(HELD_MAX / total).toFixed(2)], `Held at ${[...perItem].join(", ")} px per item`);
  // Below the limit an item is held at the loaded rows' height.
  assert.equal(heldSpace({ before: 5000, after: 4920 }, 80, ROW).perItem, ROW);
});

/** As VirtualTimeline lays out the window of orders [first, last] out of `total` with row heights
 * `h(order)`: the held space as long as one height per item, divided by `pivotSpace` to hold the
 * row `pivot.order` at `pivot.ratio` of the scroll range. Output: where each row starts in the
 * page, the scroll range and the held space. */
const measured = (first, last, total, h, pivot) => {
  const items = last - first + 1, hidden = { before: first - 1, after: total - last };
  const top = {};
  let rows = 0;
  for (let order = first; order <= last; order++) { top[order] = rows; rows += h(order); }
  const even = heldSpace(hidden, items, itemShare(rows, items));
  const range = TOP + even.before + even.after + rows + FOOTER - VIEW;
  const { before, after } = (pivot && pivotSpace(even, hidden, pivot.ratio, range, TOP + top[pivot.order])) ?? even;
  const at = order => TOP + before + top[order];
  return { at, range, before, after, ratio: order => at(order) / range };
};
const opened = (total, h = () => ROW) => {
  const page = measured(total - PAGE + 1, total, total, h);
  return { ...page, gaps: { top: TOP, before: page.before, rows: page.range + VIEW - TOP - FOOTER - page.before - page.after, after: page.after } };
};

test("a long message just before the one jumped to keeps the thumb where it was dropped", () => {
  // The case that failed: 400 items, the thumb dropped at the middle hits item 197, and the item
  // before it is 21 rows high. Held at one height per item on both sides it put the thumb at 0.532.
  const total = 400, fraction = 0.5;
  const from = opened(total);
  const order = orderAt({ scrollTop: fraction * from.range, clientHeight: VIEW }, from.gaps,
    { before: total - PAGE, after: 0 }, total, total);
  assert.equal(order, 197);
  const first = order - SEEK_LEAD, last = first + PAGE - 1;
  const tall = o => o === 196 ? 2520 : ROW;
  const even = measured(first, last, total, tall);
  assert(Math.abs(even.ratio(order) - fraction) > 0.03, `Held evenly the thumb went to ${even.ratio(order).toFixed(4)}`);
  // Pinned with the thumb as it was, before the rows are measured and after.
  for (const h of [() => ROW, tall]) {
    const page = measured(first, last, total, h, { order, ratio: fraction });
    assert(Math.abs(page.ratio(order) - fraction) < 1e-4, `Item ${order} at the top puts the thumb at ${page.ratio(order).toFixed(5)}`);
    assert(page.before > 0 && page.after > 0);
  }
});

test("long messages before the one jumped to, anywhere in a short or long conversation", () => {
  let crowded = 0;
  for (const total of [400, 10_000, 200_000]) for (const fraction of [0.05, 0.3, 0.5, 0.7, 0.95]) for (const lead of [SEEK_LEAD, 3, 0]) {
    const from = opened(total);
    const order = orderAt({ scrollTop: fraction * from.range, clientHeight: VIEW }, from.gaps,
      { before: total - PAGE, after: 0 }, total, total);
    // Near the loaded rows (0.95 of 400 items) the view pages there instead of jumping.
    if (order === null) { assert(total < 1000); continue; }
    const first = Math.max(1, order - lead), last = Math.min(total, first + PAGE - 1);
    // Every item before it on the page is long, and so are some after it.
    const h = o => (o < order || o % 7 === 0) ? 1800 : ROW;
    const page = measured(first, last, total, h, { order, ratio: fraction });
    // Loaded rows above it longer than the whole part of the page above the thumb cannot be put
    // there: nothing is held before them and the item is as close as it gets.
    if (page.at(order) - page.before > fraction * page.range) { assert.equal(page.before, 0); crowded++; continue; }
    assert(Math.abs(page.ratio(order) - fraction) < 0.002, `${total} items, ${fraction}, lead ${lead}: the thumb went to ${page.ratio(order).toFixed(5)}`);
  }
  // Only with 400 items, near the start, ten long messages before it.
  assert(crowded <= 2, `${crowded} cases could not be placed`);
});

test("a page that comes after a jump leaves the row being read where it is on the scrollbar", () => {
  const total = 400, order = 197, first = order - SEEK_LEAD, last = first + PAGE - 1;
  const h = o => o === 196 ? 2520 : o < first ? 64 : ROW;
  const jumped = measured(first, last, total, h, { order, ratio: 0.5 });
  // The reader has wheeled up to item 190 and the page before the window arrives: the row they are
  // at becomes the pivot, at its place on the scrollbar before the page.
  const reading = 190, at = jumped.ratio(reading);
  const paged = measured(first - PAGE, last, total, h, { order: reading, ratio: at });
  assert(Math.abs(paged.ratio(reading) - at) * VIEW < 0.5, `The row went from ${at.toFixed(5)} to ${paged.ratio(reading).toFixed(5)}`);
  // As long together as one height per item, the height of the window that is loaded now.
  const held = heldSpace({ before: first - PAGE - 1, after: total - last }, 2 * PAGE, itemShare(PAGE * 64 + 9 * ROW + 2520 + 70 * ROW, 2 * PAGE));
  assert.equal(paged.before + paged.after, held.before + held.after);
});

test("with an end of the history loaded, there is no held space on that side to divide", () => {
  assert.equal(pivotSpace({ before: 0, after: 1200 }, { before: 0, after: 10 }, 0.5, 5000, 100), null);
  assert.equal(pivotSpace({ before: 1200, after: 0 }, { before: 10, after: 0 }, 0.5, 5000, 100), null);
  // The pivot cannot be put further than the held space reaches.
  assert.deepEqual(pivotSpace({ before: 100, after: 100 }, { before: 1, after: 1 }, 0.9, 10_000, 0), { before: 200, after: 0 });
  assert.deepEqual(pivotSpace({ before: 100, after: 100 }, { before: 1, after: 1 }, 0, 10_000, 500), { before: 0, after: 200 });
});
