import assert from "node:assert/strict";
import test from "node:test";
import { boundTimeline, mergeTimelinePage, placeLiveItem, timelineOverflow, MAX_TIMELINE_BYTES } from "../src/timeline-cache.ts";

const all = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), cursor: String(i), type: "message", role: i % 2 ? "assistant" : "user", content: `item ${i}`, time: "" }));
const page = (start, end) => ({ items: all.slice(start, end), before: String(start), after: String(end - 1), hasBefore: start > 0, hasAfter: end < all.length, total: all.length, revision: "1" });

test("ten thousand items traverse both directions with a bounded, duplicate-free cache", () => {
  let thread = { items: [] };
  thread = mergeTimelinePage(thread, page(9920, 10000), "latest");
  for (let end = 9920; end > 0; end -= 80) {
    thread = mergeTimelinePage(thread, page(Math.max(0, end - 80), end), "before");
    assert.ok(thread.items.length <= 500);
    assert.equal(new Set(thread.items.map(i => i.id)).size, thread.items.length);
    assert.equal(thread.items[0].id, String(Math.max(0, end - 80)));
    assert.equal("items" in thread.history, false, "Pagination metadata must not retain another page");
  }
  assert.equal(thread.items[0].id, "0");
  while (thread.history.hasAfter) {
    const start = Number(thread.history.after) + 1;
    thread = mergeTimelinePage(thread, page(start, Math.min(start + 80, 10000)), "after");
    assert.ok(thread.items.length <= 500);
  }
  assert.equal(thread.items.at(-1).id, "9999");
});

test("the items a full page pushes out are counted by weight as well as by number", () => {
  assert.equal(timelineOverflow(all.slice(0, 420), "start"), 0);
  assert.equal(timelineOverflow(all.slice(0, 450), "start"), 30);
  assert.equal(timelineOverflow(all.slice(0, 500), "end"), 80);
  // Sixty tool calls with a full preview fill the cache, and a page of them needs a quarter of it.
  const tool = i => ({ id: `tool-${i}`, type: "tool", name: "Read", status: "done", command: "", output: "y".repeat(32768) });
  const loaded = boundTimeline([all[0], ...Array.from({ length: 60 }, (_, i) => tool(i))]);
  assert.equal(loaded.length, 61);
  const gone = timelineOverflow(loaded, "start");
  assert.ok(gone > 1 && gone < loaded.length, `${gone} of ${loaded.length} items`);
  // The count is for the largest page: this one is 512 KiB as the backend measures it, and the
  // window keeps at least the items that were not counted.
  const page = Array.from({ length: 15 }, (_, i) => tool(100 + i));
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 512 * 1024);
  const kept = boundTimeline([...loaded, ...page]).filter(item => loaded.some(old => old.id === item.id));
  assert.ok(kept.length >= loaded.length - gone && kept.length < loaded.length, `${kept.length} kept, ${gone} counted`);
});

test("overlapping pages replace updated tools without duplicates", () => {
  const first = { ...page(0, 2), items: [{ id: "tool", cursor: "0", type: "tool", status: "running", name: "x", command: "" }] };
  const thread = mergeTimelinePage({ items: [] }, first, "latest");
  const updated = { ...first, items: [{ ...first.items[0], status: "done", output: "complete" }] };
  const next = mergeTimelinePage(thread, updated, "after");
  assert.equal(next.items.length, 1);
  assert.equal(next.items[0].status, "done");
});

for (const type of ["message", "thought"]) {
  test(`long ${type} content stays complete within the total cache budget`, () => {
    const content = "x".repeat(60000);
    const items = boundTimeline(Array.from({ length: 500 }, (_, i) => ({ ...all[i], type, content })));
    assert.ok(JSON.stringify(items).length * 2 <= MAX_TIMELINE_BYTES + 1024);
    assert.ok(items.length > 0 && items.length < 500);
    assert.ok(items.every(item => item.content === content && !item.more?.content));
  });
}

test("large tool output and commands still use bounded previews", () => {
  const [item] = boundTimeline([{ id: "tool", type: "tool", name: "Read", status: "done",
    command: "x".repeat(60000), output: "y".repeat(60000) }]);
  assert.equal(item.command.length, 32768);
  assert.equal(item.output.length, 32768);
  assert.deepEqual(item.more, { command: 60000, output: 60000 });
});

test("one message larger than the cache budget remains readable in either direction", () => {
  const large = { ...all[1], content: "x".repeat(MAX_TIMELINE_BYTES) };
  assert.deepEqual(boundTimeline([all[0], large]), [large]);
  assert.deepEqual(boundTimeline([large, all[2]], "start"), [large]);
});

test("large messages stay complete while the history cache remains bounded", () => {
  const items = boundTimeline(Array.from({ length: 500 }, (_, i) => ({ ...all[i], content: "x".repeat(60000) })));
  assert.ok(JSON.stringify(items).length * 2 <= MAX_TIMELINE_BYTES + 1024);
  assert.ok(items.length < 500);
  assert.equal(items[0].content, "x".repeat(60000));
  assert.equal(items[0].more, undefined);
});

test("tool previews stay bounded without clipping user or assistant messages", () => {
  const content = "事务讲解 🔒".repeat(8000) + "完整结尾";
  const items = boundTimeline([
    { ...all[0], content }, { ...all[1], content },
    { id: "tool", type: "tool", name: "Read", output: content },
  ]);
  assert.equal(items[0].content, content);
  assert.equal(items[1].content, content);
  assert.equal(items[2].output.length, 32768);
  assert.equal(items[2].more.output, content.length);
});

test("an in-flight page cannot overwrite newer stream updates or drop appended items", () => {
  const original = { ...all[0], order: 1, content: "partial" };
  const requested = { items: [original] };
  const updated = { ...original, content: "complete", turnHasAnswer: true };
  const appended = { ...all[1], order: 2 };
  const current = { items: [updated, appended] };
  const stalePage = { ...page(0, 1), items: [original] };
  for (const direction of ["latest", "before", "after"]) {
    const result = mergeTimelinePage(current, stalePage, direction, requested);
    assert.deepEqual(result.items, [updated, appended]);
  }
});

test("persisted chat replies replace matching live replies without moving them past the next user turn", () => {
  const previousUser = { id: "turn-1", turnId: "turn-1", type: "message", role: "user", content: "first", order: 1 };
  const liveReply = { id: "turn-1:answer", turnId: "turn-1", type: "message", role: "assistant", content: "answer" };
  const savedReply = { ...liveReply, id: "evt-answer", order: 2, cursor: "2" };
  const nextUser = { id: "turn-2", turnId: "turn-2", type: "message", role: "user", content: "next", order: 3 };
  const requested = { items: [previousUser] };
  const current = { items: [previousUser, liveReply, nextUser] };
  const loaded = { ...page(0, 3), items: [previousUser, savedReply, nextUser] };
  for (const direction of ["latest", "before", "after"]) {
    const result = mergeTimelinePage(current, loaded, direction, requested);
    assert.deepEqual(result.items.map(item => item.id), ["turn-1", "evt-answer", "turn-2"]);
  }
  const stale = { ...loaded, items: [previousUser, nextUser] };
  assert.deepEqual(mergeTimelinePage(current, stale, "latest", requested).items.map(item => item.id),
    ["turn-1", "turn-1:answer", "turn-2"]);
  const different = { ...loaded, items: [previousUser, { ...savedReply, content: "different" }, nextUser] };
  assert.deepEqual(mergeTimelinePage(current, different, "latest", requested).items.map(item => item.id),
    ["turn-1", "evt-answer", "turn-1:answer", "turn-2"]);
  const updatedUser = { ...nextUser, content: "next updated", order: undefined };
  const updated = mergeTimelinePage({ items: [previousUser, liveReply, updatedUser] }, loaded, "latest", requested);
  assert.deepEqual(updated.items.map(item => item.id), ["turn-1", "evt-answer", "turn-2"]);
  assert.equal(updated.items[2].content, "next updated");
  assert.equal(updated.items[2].order, 3);
});

test("durable question cancellation supersedes provisional UI cleanup", () => {
  const question = { id: "q", type: "question", request: { status: "pending" } };
  const requested = { items: [question] };
  const current = { items: [{ ...question, request: { status: "unavailable" } }] };
  const cancelled = { ...question, request: { status: "cancelled" } };
  const result = mergeTimelinePage(current, { ...page(0, 1), items: [cancelled] }, "latest", requested);
  assert.equal(result.items[0].request.status, "cancelled");
});

test("language refresh retains a paused unpersisted reply and adopts the translated page", () => {
  const user = { ...all[0], turnId: "turn", order: 0 };
  const partial = { id: "turn:answer", turnId: "turn", type: "message", role: "assistant", content: "still thinking" };
  const notice = { id: "notice", turnId: "turn", type: "notice", cursor: "1", order: 1, title: "中文" };
  const current = { items: [user, notice, partial] };
  const translated = { ...notice, title: "English", cursor: "new:1" };
  const loaded = { ...page(0, 2), items: [{ ...user, cursor: "new:0" }, translated] };
  const refreshed = mergeTimelinePage(current, loaded, "latest", current, true);
  assert.deepEqual(refreshed.items.map(item => item.id), [user.id, notice.id, partial.id]);
  assert.equal(refreshed.items[1].title, "English");
  assert.equal(refreshed.items.at(-1).content, partial.content);
  assert.equal(refreshed.history.after, "new:1");
  const final = { ...partial, id: "persisted-answer", content: "still thinking — done", cursor: "new:2", order: 2 };
  const completed = mergeTimelinePage(refreshed, { ...loaded, items: [...loaded.items, final] }, "latest", refreshed, true);
  assert.deepEqual(completed.items.map(item => item.id), [user.id, notice.id, final.id]);
  assert.equal(completed.items.at(-1).content, final.content);
  assert.equal(mergeTimelinePage(current, loaded, "latest", current).items.some(item => item.id === partial.id), false,
    "ordinary history replacement must still discard removed items");
});

test("a reply that finishes refreshes the newest page under the pages opened before it", () => {
  const loaded = { items: all.slice(9760, 10000), history: { ...page(9760, 10000), hasBefore: true } };
  const finished = { ...all[9999], content: "final", turnHasAnswer: true };
  const newest = { ...page(9920, 10000), items: [...all.slice(9920, 9999), finished] };
  const kept = mergeTimelinePage(loaded, newest, "latest", loaded, false, { keepEarlier: true });
  assert.deepEqual(kept.items.map(item => item.id), all.slice(9760, 10000).map(item => item.id));
  assert.equal(kept.items.at(-1).content, "final");
  assert.deepEqual([kept.history.before, kept.history.hasBefore, kept.history.hasAfter], ["9760", true, false]);
  // Without it, and when nothing loaded reaches the page, the newest page is the window.
  assert.equal(mergeTimelinePage(loaded, newest, "latest", loaded).items.length, 80);
  const apart = { items: all.slice(0, 80), history: page(0, 80) };
  assert.equal(mergeTimelinePage(apart, newest, "latest", apart, false, { keepEarlier: true }).items[0].id, "9920");
  // An unsaved item inside the refreshed page still goes; what was added meanwhile stays.
  const partial = { id: "turn:answer", type: "message", role: "assistant", content: "partial" };
  const live = { ...loaded, items: [...loaded.items, partial] };
  assert.equal(mergeTimelinePage(live, newest, "latest", live, false, { keepEarlier: true }).items.some(item => item.id === partial.id), false);
});

test("a page keeps the end of the window the reader is at when the cache overflows", () => {
  const full = { items: all.slice(500, 1000), history: { ...page(500, 1000), hasBefore: true, hasAfter: false } };
  // Read from its start, a page of older items pushes the newest ones out.
  const up = mergeTimelinePage(full, page(420, 500), "before");
  assert.deepEqual([up.items[0].id, up.items.at(-1).id, up.history.hasBefore, up.history.hasAfter], ["420", "919", true, true]);
  // Under a reader at the end, the window keeps its end: the older items it has no room for stay unloaded.
  const pinned = mergeTimelinePage(full, page(420, 500), "before", undefined, false, { retain: "end" });
  assert.deepEqual([pinned.items[0].id, pinned.items.at(-1).id, pinned.history.hasBefore, pinned.history.hasAfter], ["500", "999", true, false]);
  assert.equal(pinned.history.before, "500");
  const start = { items: all.slice(0, 500), history: { ...page(0, 500), hasAfter: true } };
  const heldStart = mergeTimelinePage(start, page(500, 580), "after", undefined, false, { retain: "start" });
  assert.deepEqual([heldStart.items[0].id, heldStart.items.at(-1).id, heldStart.history.hasBefore, heldStart.history.hasAfter], ["0", "499", false, true]);
  const down = mergeTimelinePage(start, page(500, 580), "after");
  assert.deepEqual([down.items[0].id, down.items.at(-1).id, down.history.hasBefore, down.history.hasAfter], ["80", "579", true, true]);
});

test("a newest page larger than the cache says that earlier items remain", () => {
  const large = Array.from({ length: 80 }, (_, i) => ({ ...all[i], content: "x".repeat(60000) }));
  const thread = mergeTimelinePage({ items: [] }, { ...page(0, 80), items: large, hasBefore: false }, "latest");
  assert.ok(thread.items.length < 80);
  assert.equal(thread.history.hasBefore, true);
});

// Live items as a Codex task sends them (#278). A position counts the items the history holds when
// it is read, and such a task holds a tool call only while it has the call's content: in a replay
// of two turns through SessionStore and TimelineIndex, the first reply was item 10 when its text
// began and item 2 once the turn's tool calls were gone, the next message 3 and its tools 4 to 6.
const placed = order => order === undefined ? {} : { order, cursor: `c${order}` };
const asked = (id, order) => ({ id, turnId: id, type: "message", role: "user", content: id, time: "", ...placed(order) });
const reply = (turn, content, order) => ({ id: `${turn}:answer`, turnId: turn, type: "message", role: "assistant", content, time: "", ...placed(order) });
const command = (turn, n, status, order) => ({ id: `${turn}:tool:${n}`, turnId: turn, type: "tool", name: "shell", command: `step ${n}`, status, ...placed(order) });
const ids = items => items.map(item => item.id);
// The window as useCleoWorkspace keeps it: the message goes up at once, the backend's turn-started
// item takes its place, then every live item is put in with placeLiveItem.
const send = (items, id) => [...items, asked(`sent-${id}`)];
const started = (items, id, order) => placeLiveItem(items, asked(id, order), false, `sent-${id}`);
const live = (items, item) => placeLiveItem(items, item, true);
const snapshot = items => ({ items, total: items.length, before: items[0].cursor, after: items.at(-1).cursor, hasBefore: false, hasAfter: false, revision: "task:1" });
/** Every frame of a turn: after each step the window shows `shown`, the ids in the order they
 * arrived, with the step's item added at the end when it is new. */
const play = (window, shown, steps) => {
  for (const [id, step] of steps) {
    window = step(window);
    if (!shown.includes(id)) shown.push(id);
    assert.deepEqual(ids(window), shown, `frame after ${id}`);
  }
  return window;
};
/** The frames from a message that was just sent to the backend's item for it. */
const begin = (window, shown, id, order) => {
  assert.deepEqual(ids(window = send(window, id)), [...shown, `sent-${id}`]);
  return play(window, shown, [[id, items => started(items, id, order)]]);
};
const firstTurn = () => {
  const shown = [];
  const window = play(begin([], shown, "q1", 1), shown, [
    ...Array.from({ length: 8 }, (_, n) => [
      [`q1:tool:${n}`, items => live(items, command("q1", n, "running", n + 2))],
      [`q1:tool:${n}`, items => live(items, command("q1", n, "done", n + 2))],
    ]).flat(),
    ["q1:answer", items => live(items, reply("q1", "The", 10))],
    ["q1:answer", items => live(items, reply("q1", "The first reply.", 10))],
  ]);
  return { window, shown };
};
// The second turn after its message (item 3), as the backend places it once the first turn's
// tool calls are gone.
const secondTurn = [
  ["q2:tool:0", items => live(items, command("q2", 0, "running", 4))],
  ["q2:tool:0", items => live(items, command("q2", 0, "done", 4))],
  ["q2:tool:1", items => live(items, command("q2", 1, "running", 5))],
  ["q2:tool:2", items => live(items, command("q2", 2, "running", 6))],
  ["q2:answer", items => live(items, reply("q2", "The second reply.", 7))],
];

test("a reply stays above the next turn when the window was not read again after it", () => {
  // The turn ended in a conversation that was not on screen, with a message queued behind it.
  const { window, shown } = firstTurn();
  const done = play(begin(window, shown, "q2", 3), shown, secondTurn);
  assert.ok(ids(done).indexOf("q1:answer") < ids(done).indexOf("q2"));
  // What is numbered below the items shown before it has no position until a page gives it one.
  assert.deepEqual(done.filter(item => item.turnId === "q2").map(item => item.order), Array(5).fill(undefined));
  assert.deepEqual(done.filter(item => item.turnId === "q2").map(item => item.cursor), Array(5).fill(undefined));
  assert.equal(done.find(item => item.id === "q1:answer").order, 10);
});

for (const saved of ["before the next message", "after the next turn began"]) {
  test(`a reply stays above the next turn when its page arrives late, read ${saved}`, () => {
    const { window, shown } = firstTurn();
    const requested = { items: window };
    let current = play(begin(window, shown, "q2", 3), shown, secondTurn.slice(0, 2));
    const page = snapshot(saved === "before the next message" ? [asked("q1", 1), reply("q1", "The first reply.", 2)]
      : [asked("q1", 1), reply("q1", "The first reply.", 2), asked("q2", 3), command("q2", 0, "running", 4)]);
    current = mergeTimelinePage({ items: current }, page, "latest", requested, false, { keepEarlier: true }).items;
    // The first turn's tool calls are not in the history any more; nothing else moves.
    shown.splice(1, 8);
    assert.deepEqual(ids(current), shown);
    assert.equal(current.find(item => item.id === "q2:tool:0").status, "done", "what arrived meanwhile stays");
    current = play(current, shown, secondTurn.slice(2));
    assert.deepEqual(current.map(item => item.order), saved === "before the next message"
      ? [1, 2, undefined, undefined, 5, 6, 7] : [1, 2, 3, 4, 5, 6, 7]);
  });
}

test("a turn's new items stay below it when the history is numbered anew while it runs", () => {
  // Read after the first turn with its tool calls still held: ten items, the next message is 11.
  const { window: first, shown } = firstTurn();
  const window = play(begin(first, shown, "q2", 11), shown, [
    ["q2:tool:0", items => live(items, command("q2", 0, "running", 12))],
    // The first turn's eight tool calls are gone: the next tool is item 5 and the reply item 6.
    ["q2:tool:1", items => live(items, command("q2", 1, "running", 5))],
    ["q2:tool:0", items => live(items, command("q2", 0, "done", 12))],
    ["q2:answer", items => live(items, reply("q2", "The second", 6))],
    ["q2:tool:1", items => live(items, command("q2", 1, "done", 5))],
  ]);
  assert.deepEqual(window.slice(-4).map(item => item.order), [11, 12, undefined, undefined]);
  // The page read at the end of the turn numbers them all, in the order they were shown.
  const page = snapshot([asked("q1", 1), reply("q1", "The first reply.", 2), asked("q2", 3),
    command("q2", 0, "done", 4), command("q2", 1, "done", 5), reply("q2", "The second reply.", 6)]);
  const merged = mergeTimelinePage({ items: window }, page, "latest", { items: window }, false, { keepEarlier: true }).items;
  assert.deepEqual(merged, page.items);
});

test("a reader who has gone back sees nothing move while two turns run", () => {
  // The window does not reach the newest item: it ends in the first turn, whose reply was shown.
  const { window } = firstTurn();
  const held = ids(window);
  let current = window;
  for (const item of [reply("q1", "The first reply. More.", 10), reply("q1", "The first reply. Done.", 2),
    asked("q2", 3), command("q2", 0, "running", 4), command("q2", 0, "done", 4), reply("q2", "The second reply.", 5)]) {
    current = placeLiveItem(current, item, false);
    assert.deepEqual(ids(current), held, `frame after ${item.id}`);
  }
  assert.deepEqual([current.at(-1).content, current.at(-1).order], ["The first reply. Done.", 10]);
  // Back at the end, the newest page is the window: both turns in the order they are saved.
  const page = snapshot([asked("q1", 1), reply("q1", "The first reply. Done.", 2), asked("q2", 3),
    command("q2", 0, "done", 4), reply("q2", "The second reply.", 5)]);
  assert.deepEqual(mergeTimelinePage({ items: current }, page, "latest", { items: current }).items, page.items);
});

test("a live item without a position stays where it arrived", () => {
  // The secondary case of #278: a message, a reply that is not saved yet, then a saved tool call.
  let window = [asked("q", 1)];
  const unsaved = { id: "live-assistant-a", turnId: "q", type: "thought", content: "Looking", status: "running" };
  window = live(window, unsaved);
  window = live(window, command("q", 0, "running", 3));
  assert.deepEqual(ids(window), ["q", "live-assistant-a", "q:tool:0"]);
  // A notice of the turn before has no position either, and the next turn goes below it.
  const failed = [asked("q", 1), { id: "error-1", type: "notice", tone: "warning", title: "Run needs attention", detail: "" }];
  const next = live(started(send(failed, "q2"), "q2", 2), command("q2", 0, "running", 3));
  assert.deepEqual(ids(next), ["q", "error-1", "q2", "q2:tool:0"]);
  // Shown without a position, an item takes the one a live update brings if it fits where it is.
  const fits = live(window, { ...unsaved, content: "Looking around", ...placed(2) });
  assert.deepEqual(fits.map(item => [item.id, item.order]), [["q", 1], ["live-assistant-a", 2], ["q:tool:0", 3]]);
  const apart = live(window, { ...unsaved, content: "Looking around", ...placed(7) });
  assert.deepEqual(apart.map(item => [item.id, item.order]), [["q", 1], ["live-assistant-a", undefined], ["q:tool:0", 3]]);
  assert.equal(apart[1].content, "Looking around");
});

test("a live update leaves a shown item in its place with the position it has", () => {
  const window = [asked("q1", 1), reply("q1", "partial", 2), asked("q2", 3)];
  const updated = live(window, reply("q1", "complete"));
  assert.deepEqual(updated.map(item => [item.id, item.order, item.cursor]), [["q1", 1, "c1"], ["q1:answer", 2, "c2"], ["q2", 3, "c3"]]);
  assert.equal(updated[1].content, "complete");
  // Numbered anew, the update still does not move it.
  const renumbered = live(window, reply("q1", "complete", 9));
  assert.deepEqual(renumbered.map(item => [item.id, item.order]), [["q1", 1], ["q1:answer", 2], ["q2", 3]]);
  assert.equal(renumbered[1].content, "complete");
  // A window that does not reach the newest item takes updates, not new items.
  assert.equal(placeLiveItem(window, command("q2", 0, "running", 4), false), window);
  assert.equal(placeLiveItem(window, reply("q1", "complete"), false)[1].content, "complete");
  // An item of before the first loaded one is not loaded: it stays out.
  const later = [asked("q5", 40), command("q5", 1, "running", 41)];
  assert.equal(live(later, command("q5", 0, "done", 39)), later);
  assert.deepEqual(ids(live(later, command("q5", 2, "running", 42))), ["q5", "q5:tool:1", "q5:tool:2"]);
});

test("a page's positions replace the ones live items came with", () => {
  // The tool finished while the page was on its way; the page was read after the history was
  // numbered anew, so the position the live update carries is of an earlier numbering.
  const requested = { items: [asked("q1", 1), reply("q1", "The first reply.", 10), asked("q2", 11), command("q2", 0, "running", 12)] };
  const current = { items: [...requested.items.slice(0, 3), command("q2", 0, "done", 12), command("q2", 1, "running")] };
  const page = snapshot([asked("q1", 1), reply("q1", "The first reply.", 2), asked("q2", 3),
    command("q2", 0, "running", 4), command("q2", 1, "running", 5)]);
  const merged = mergeTimelinePage(current, page, "latest", requested).items;
  assert.deepEqual(merged.map(item => [item.id, item.order, item.cursor]),
    [["q1", 1, "c1"], ["q1:answer", 2, "c2"], ["q2", 3, "c3"], ["q2:tool:0", 4, "c4"], ["q2:tool:1", 5, "c5"]]);
  assert.equal(merged[3].status, "done");
});

const numbered = (items, epoch, start = 1) => items.map((item, index) => ({
  ...item, order: start + index, epoch, cursor: epoch + (start + index),
}));
const newest = (items, epoch) => ({
  ...snapshot(items.slice(-80)), epoch, total: items.length, hasBefore: items.length > 80,
});

for (const timing of ["normal", "late", "reading earlier"]) {
  test(`native eviction replaces a multi-page window without a gap (${timing})`, () => {
    const prefix = Array.from({ length: 110 }, (_, i) => asked("old" + i));
    const q1 = asked("q1"), a1 = reply("q1", "first");
    const final = numbered([...prefix, q1, a1, asked("q2"), command("q2", 1, "done"), reply("q2", "second")], "new");
    const previous = numbered([command("old", 0, "done"), ...prefix, q1, command("q1", 1, "done"), a1], "old");
    const requested = { items: previous, history: newest(previous, "old") };
    const reading = timing === "reading earlier";
    let thread = reading ? { items: previous.slice(0, 90), history: { ...requested.history, hasAfter: true } } : requested;
    const frame = expected => {
      assert.deepEqual(ids(thread.items), ids(expected));
      assert.deepEqual(ids(thread.items).filter(id => ids(final).includes(id)),
        ids(final).filter(id => ids(thread.items).includes(id)));
    };
    const refresh = () => {
      thread = mergeTimelinePage(thread, newest(final.slice(0, 112), "new"), "latest", requested, false, { keepEarlier: true });
    };
    let shown = thread.items;
    frame(shown);
    if (timing === "normal") {
      refresh();
      frame(shown = final.slice(32, 112));
    }
    for (const item of final.slice(112)) {
      thread = { ...thread, items: placeLiveItem(thread.items, item, !reading) };
      if (!reading) shown = [...shown, item];
      frame(shown);
      assert.ok(thread.items.every(i => i.order === undefined || i.epoch === thread.history.epoch));
    }
    if (timing === "late") {
      refresh();
      frame(final.slice(32));
    }
    thread = mergeTimelinePage(thread, newest(final, "new"), "latest", thread, false, { keepEarlier: true });
    frame(final.slice(reading ? 35 : 32));
    assert.equal(thread.history.total, final.length);
    const start = thread.items[0].order - 1;
    thread = mergeTimelinePage(thread, { ...snapshot(final.slice(0, start)), total: final.length, epoch: "new", hasAfter: true }, "before");
    frame(final);
  });
}

for (const epoch of ["current", "expired"]) {
  test(`a late steer precedes later live output (cursor ${epoch})`, () => {
    const final = numbered([asked("q"), { ...asked("steer"), turnId: "q", steer: { revision: 1 } },
      command("q", 1, "done"), reply("q", "done")], "current");
    let items = [];
    for (const i of [0, 2, 3, 1]) {
      items = live(items, i === 1 && epoch === "expired" ? { ...final[i], epoch, previousId: "q", order: 20 } : final[i]);
      assert.deepEqual(ids(items), ids(final).filter(id => ids(items).includes(id)));
      assert.ok(items.every(item => item.order === undefined || item.epoch === "current"));
    }
    assert.deepEqual(ids(items), ids(final));
  });
}

test("a stale cursor reload replaces either edge and a superseded request cannot revert it", () => {
  const old = numbered([asked("a"), asked("b")], "old");
  const fresh = numbered([asked("b"), asked("c")], "new");
  const requested = { items: old, history: newest(old, "old") };
  for (const direction of ["before", "after"]) {
    const next = mergeTimelinePage(requested, newest(fresh, "new"), direction, requested);
    assert.deepEqual(next.items, fresh);
    assert.deepEqual(mergeTimelinePage(next, newest(old, "old"), "latest", requested).items, fresh);
  }
});

test("development warns on both duplicate ids and backwards order without logging bodies", t => {
  const warn = t.mock.method(console, "warn", () => {});
  boundTimeline([asked("private", 2), asked("other", 1), asked("private", 3)]);
  assert.match(JSON.stringify(warn.mock.calls.map(call => call.arguments)), /duplicate/i);
  assert.match(JSON.stringify(warn.mock.calls.map(call => call.arguments)), /order/i);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(call => call.arguments)), /private/);
});

test("an epoch reload consumes the mismatch even when the live tool has already expired", () => {
  const page = newest(numbered([asked("q")], "current"), "current");
  const tool = { ...command("q", 1, "done", 2), epoch: "expired" };
  const thread = { items: live(page.items, tool), history: page };
  assert.deepEqual(ids(thread.items), ["q", tool.id]);
  assert.equal(thread.items[1].order, undefined, "a larger order from a foreign epoch is still incomparable");
  assert.equal(thread.items[1].cursor, undefined);
  const next = mergeTimelinePage(thread, page, "latest", thread, true, { keepEarlier: true });
  assert.deepEqual(next.items, page.items);
  const old = { ...asked("steer", 2), epoch: "expired", previousId: "q", steer: { revision: 1 } };
  const latest = newest(numbered([asked("q2")], "current", 2), "current");
  const mixed = { items: [...live(page.items, old), ...latest.items], history: latest };
  const reloaded = mergeTimelinePage(mixed, latest, "latest", mixed, true, { keepEarlier: true });
  assert.ok(reloaded.items.every(item => item.epoch === "current"));
});

test("a turn-started event catches up with a page that already contains the new id", () => {
  const page = numbered([asked("q1"), reply("q1", "done"), asked("q2")], "new");
  const items = send(page.slice(0, 2), "q2");
  const arrived = mergeTimelinePage({ items }, newest(page, "new"), "latest", { items }, true);
  assert.deepEqual(ids(placeLiveItem(arrived.items, page[2], false, "sent-q2")), ids(page));
});

test("native placeholders keep both page edges and already loaded details in the same epoch", () => {
  const rows = numbered([asked("q1"), ...Array.from({ length: 120 }, (_, i) => command("q1", i, "done")),
    reply("q1", "first"), asked("q2"), command("q2", 0, "running"), reply("q2", "second")], "e");
  const expired = rows.map(({ id, turnId, order, cursor, epoch }, i) => i > 0 && i < 95
    ? { id, turnId, order, cursor, epoch, type: "notice", unavailable: true, tone: "info", title: "Unavailable", detail: "" }
    : rows[i]);
  const slice = (from, to) => ({ ...snapshot(expired.slice(from, to)), total: rows.length, epoch: "e",
    hasBefore: from > 0, hasAfter: to < rows.length });
  const first = newest(rows.slice(0, 122), "e");
  const requested = { items: first.items, history: first };
  let thread = requested;
  for (const item of rows.slice(122)) {
    thread = { ...thread, items: live(thread.items, item) };
    assert.deepEqual(ids(thread.items), ids(rows.slice(42, item.order)));
  }
  thread = mergeTimelinePage(thread, newest(expired, "e"), "latest", requested, false, { keepEarlier: true });
  assert.deepEqual(thread.items, rows.slice(42));
  assert.equal(thread.history.before, "e43");
  const before = mergeTimelinePage(thread, slice(0, 42), "before", thread);
  assert.deepEqual(before.items, [...expired.slice(0, 42), ...rows.slice(42)]);
  assert.deepEqual([before.history.before, before.history.after, before.history.total,
    before.history.hasBefore, before.history.hasAfter], ["e1", "e125", 125, false, false]);
  const start = mergeTimelinePage({ items: [] }, slice(0, 80), "latest");
  const after = mergeTimelinePage(start, slice(80, 125), "after", start);
  assert.deepEqual(after.items, expired);
  assert.deepEqual(ids(after.items), ids(before.items));
  assert.deepEqual(after.items.map(item => item.order), rows.map(item => item.order));
  const cold = mergeTimelinePage(before, newest(numbered(expired, "cold"), "cold"), "latest", before);
  assert.equal(cold.items[0].unavailable, true, "never carry cached bodies across epochs");
});
