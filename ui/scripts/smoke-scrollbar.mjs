// The conversation scrollbar stands for the whole history, not for the loaded window of pages:
// scrolling through page loads never throws the thumb back, and dragging it far away loads the
// history there and leaves the thumb where it was dropped. Run for a conversation that fits the
// browser's height limit (10000 items) and for one past it (200000 items, held at a smaller
// height per item), and for a short one (400 items) where the messages just before the one the
// thumb is dropped on are long and render many lines high.
import assert from "node:assert/strict";
import { _electron as electron } from "playwright";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot } from "../src/services/mockData.ts";
import { HELD_MAX } from "../src/timeline-geometry.ts";

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-scrollbar-smoke-"));
const appDir = join(scratch, "app");
const results = {};
try {
  await mkdir(appDir);
  await cp(join(ui, "electron"), join(appDir, "electron"), { recursive: true });
  await cp(join(ui, "package.json"), join(appDir, "package.json"));
  const build = spawnSync(process.execPath, [join(ui, "node_modules/vite/bin/vite.js"), "build", "--outDir", join(appDir, "dist")], { cwd: ui, stdio: "pipe", windowsHide: true });
  assert.equal(build.status, 0, build.stderr?.toString());
  // SMOKE_SCROLLBAR_ONLY=10000,tall400 runs only those.
  const only = process.env.SMOKE_SCROLLBAR_ONLY?.split(",");
  for (const [name, count, mode] of [["10000", 10_000], ["200000", 200_000], ["tall400", 400, "tall"]])
    if (!only || only.includes(name)) results[name] = await scenario(count, mode);
  console.log(JSON.stringify({ status: "passed", ...results }));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function scenario(count, mode = "history") {
  const application = await electron.launch({ args: [appDir, `--user-data-dir=${join(scratch, `profile-${count}`)}`],
    env: { ...process.env, CLEO_DESKTOP_MOCK: "1", CLEO_HOME: join(scratch, `home-${count}`) } });
  try {
    const page = await application.firstWindow();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await application.context().addInitScript(({ snapshot, count }) => {
      // As cleo/desktop/timeline.py: items carry their order from 1, a page holds at most 80 items
      // and as many bytes as fit its budget (the first item always fits), and an around page takes
      // the item asked for, then up to `lead` items before it, then those after it. Items are made
      // as they are asked for; the index of a long one weighs a third of the page's budget.
      // A tall one renders as many paragraphs, some two thousand pixels high.
      window.heavy = new Set(); window.tall = new Set();
      const content = i => window.tall.has(i) ? [`History item ${i}`, ...Array.from({ length: 60 }, (_, line) =>
        `Line ${line + 1} of the long message ${i}, written out so that it takes the width of the view.`)].join("\n\n") : `History item ${i}`;
      const item = i => ({ id: `m-${i}`, turnId: `m-${i - i % 2}`, turnHasAnswer: true,
        type: "message", role: i % 2 ? "assistant" : "user", content: content(i), time: "12:00", cursor: String(i), order: i + 1 });
      const take = (indexes, into, budget) => {
        for (const i of indexes) {
          const size = window.heavy.has(i) ? 1 / 3 : 1 / 1000;
          if (budget.used && budget.used + size > 1) return;
          into.push(i); budget.used += size;
        }
      };
      const run = (from, step, n) => Array.from({ length: Math.max(0, n) }, (_, k) => from + k * step).filter(i => i >= 0 && i < count);
      const pageOf = (direction = "latest", cursor, position, lead = 0) => {
        const budget = { used: 0 }, picked = [];
        if (direction === "around") {
          const at = Math.max(0, Math.min(count - 1, position - 1)), earlier = [];
          take([at], picked, budget); take(run(at - 1, -1, Math.min(lead, at)), earlier, budget);
          take(run(at + 1, 1, 80 - 1 - earlier.length), picked, budget);
          picked.unshift(...earlier.reverse());
        } else {
          const pivot = direction === "latest" ? count : Number(cursor);
          if (direction === "after") take(run(pivot + 1, 1, 80), picked, budget);
          else { take(run(pivot - 1, -1, Math.min(80, pivot)), picked, budget); picked.reverse(); }
        }
        const start = picked[0] ?? 0, end = (picked.at(-1) ?? -1) + 1;
        return { items: picked.map(item), total: count, before: String(start), after: String(end - 1),
          hasBefore: start > 0, hasAfter: end < count, revision: "1" };
      };
      const runtime = { provider: "codex", model: "test", effort: "low", serviceTier: "default", supportsFastMode: true, access: "workspace-write", approval: "user", contextWindow: 128000, editable: true };
      const thread = () => { const { items, ...history } = pageOf(); return { id: "history", space: "productivity", projectId: "p", title: "长历史", status: "idle", summary: "", updatedAt: "", items, history, changes: [], usage: {}, runtime }; };
      window.historyRequests = [];
      window.cleoDesktop = {
        async request(method, params = {}) {
          if (method === "load_workspace") return { ...snapshot, projects: [{ id: "p", name: "Test", path: "fixture", space: "productivity", accent: "cyan" }], threads: [thread()], activeThreadId: "history", activeSpace: "productivity", runtime };
          if (method === "load_memory") return structuredClone({ memories: snapshot.memories, memoryOverview: snapshot.memoryOverview });
          if (method === "get_runtime_catalog") return { nonProductivityProfiles: [], defaultNonProductivityProfile: "", defaultProductivityProvider: "codex", productivityProviders: [{ id: "codex", type: "codex_sdk", defaultModel: "test", modelSource: "config" }] };
          if (method === "get_productivity_models") return { provider: "codex", source: "sdk", models: [{ id: "test", label: "test", isDefault: true, defaultEffort: "low", supportedEfforts: ["low"] }] };
          if (method === "load_thread") return thread();
          if (method === "get_pending_questions") return [];
          if (method === "load_timeline") {
            window.historyRequests.push(params);
            await new Promise(resolve => setTimeout(resolve, 20));
            if (window.holdJump && params.position !== undefined) { window.holdJump = false; await new Promise((resolve, reject) => { window.releaseJump = fail => fail ? reject(new Error("Previous seek failed")) : resolve(); }); }
            if (window.failTimeline) throw new Error("The history store is unavailable");
            // The ten items before the one the thumb lands on are long: they cannot all come with it.
            if (window.longLead && params.direction === "around") {
              window.longLead = false;
              for (let i = params.position - 11; i < params.position - 1; i++) window.heavy.add(i);
            }
            // The message just before the one the thumb lands on is long, and so is the one two before it.
            if (window.tallLead && params.direction === "around") {
              window.tallLead = false;
              window.tall.add(params.position - 2); window.tall.add(params.position - 4);
            }
            return pageOf(params.direction, params.cursor, params.position, params.lead);
          }
          throw new Error(`Unhandled test method: ${method}`);
        },
        onStreamEvent: () => () => {},
        getUpdateState: async () => ({ phase: "unsupported", currentVersion: "test" }),
        onUpdateState: () => () => {}, confirmHealthy: async () => {}, setTheme: () => {},
      };
    }, { snapshot, count });
    await page.reload();
    await page.getByText(`History item ${count - 1}`, { exact: true }).waitFor();
    const inspector = page.getByTestId("inspector");
    if (await inspector.count()) await inspector.getByRole("button", { name: "关闭检查器", exact: true }).click();
    const viewport = page.locator(".conversation-viewport");
    // Nothing on its way and the view still for ten frames: rows just mounted are measured and the
    // view has stopped moving with them.
    const settle = () => page.evaluate(async () => {
      const view = document.querySelector(".conversation-viewport");
      let still = 0, last = view.scrollTop;
      for (let frame = 0; frame < 600 && (frame < 6 || still < 10 || document.querySelector(".history-loading")); frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        still = Math.abs(view.scrollTop - last) < 0.5 ? still + 1 : 0; last = view.scrollTop;
      }
    });
    const cache = async name => { const id = await page.getByTestId("conversation").getAttribute(`data-cache-${name}`); return Number(id.slice(id.lastIndexOf("-") + 1)); };
    const requests = () => page.evaluate(() => window.historyRequests);
    const clearRequests = () => page.evaluate(() => { window.historyRequests.length = 0; });
    /** The scrollbar: how much of the page is in view and where the view is, both 0..1, and the
     * message at the top of the view. */
    const bar = () => viewport.evaluate(view => {
      const box = view.getBoundingClientRect();
      const top = [...document.querySelectorAll('[data-row-id^="m-"]')].find(row => row.getBoundingClientRect().bottom > box.top + 1);
      return { size: view.clientHeight / view.scrollHeight, at: view.scrollTop / Math.max(1, view.scrollHeight - view.clientHeight),
        top: top ? Number(top.dataset.rowId.slice(2)) : null, scrollHeight: view.scrollHeight };
    });
    /** Every frame while `act` runs: the thumb, where it is drawn (`px`, its top in pixels along the
     * track: the track is the view's height, the thumb as long as the view's share of the page), the
     * message at the top of the view, the window. */
    const traced = async act => {
      await settle();
      await page.evaluate(() => {
        window.frames = [];
        const view = document.querySelector(".conversation-viewport");
        const sample = () => {
          const box = view.getBoundingClientRect();
          const top = [...document.querySelectorAll('[data-row-id^="m-"]')].find(row => row.getBoundingClientRect().bottom > box.top + 1);
          const at = view.scrollTop / (view.scrollHeight - view.clientHeight);
          const thumb = Math.max(view.clientHeight * view.clientHeight / view.scrollHeight, 1);
          window.frames.push({ at, px: at * (view.clientHeight - thumb), top: top ? Number(top.dataset.rowId.slice(2)) : null,
            first: document.querySelector("[data-cache-first]").dataset.cacheFirst, last: document.querySelector("[data-cache-last]").dataset.cacheLast,
            // Where each message that starts in view starts: one mounted above the view may change
            // its own height, which moves its top and none of what is read.
            rows: Object.fromEntries([...document.querySelectorAll('[data-row-id^="m-"]')].map(row => [row.dataset.rowId, row.getBoundingClientRect().top - box.top])
              .filter(([, top]) => top >= 0 && top < view.clientHeight)) });
          window.traceFrame = requestAnimationFrame(sample);
        };
        sample();
      });
      await act();
      await settle();
      return page.evaluate(() => { cancelAnimationFrame(window.traceFrame); return window.frames; });
    };
    /** Wheel `way` (-1 up, 1 down) until `done`, checking every frame that the thumb and the
     * messages in view only ever go that way, give or take what does not show: the thumb may not go
     * back half a pixel in a frame, nor ever be a whole pixel behind the furthest it has been on the
     * run. Past the height limit (200000 items) an item that is not loaded is held lower than a
     * loaded row, so a page that arrives above the view grows what is above it and puts the thumb
     * back a fraction of a pixel, less than the wheel moves it forward through that page: what it
     * is behind does not add up from page to page.
     * Output: how many windows the view went through, the most the thumb went back in a frame, its
     * furthest from the furthest point reached, and all it went back together, in pixels. */
    const wheel = async (way, done, label) => {
      const frames = await traced(async () => {
        for (let step = 0; step < 1500 && !await done(); step++) { await viewport.hover(); await page.mouse.wheel(0, 200 * way); await page.waitForTimeout(16); }
      });
      assert(await done(), `${label}: wheeling never got there`);
      let worst = 0, back = 0, furthest = way * frames[0].px, drawdown = 0, contentBack = 0;
      for (let index = 1; index < frames.length; index++) {
        const [then, now] = [frames[index - 1], frames[index]];
        const against = Math.max(0, -way * (now.px - then.px));
        worst = Math.max(worst, against); back += against;
        furthest = Math.max(furthest, way * now.px);
        drawdown = Math.max(drawdown, furthest - way * now.px);
        assert(against < 0.5, `${label}: the thumb went back ${against.toFixed(3)}px in a frame, from ${then.at.toFixed(5)} to ${now.at.toFixed(5)} (window ${then.first}…${then.last} → ${now.first}…${now.last})`);
        assert(furthest - way * now.px < 1, `${label}: the thumb is ${(furthest - way * now.px).toFixed(3)}px behind the furthest it got, at ${now.at.toFixed(5)} (window ${then.first}…${then.last} → ${now.first}…${now.last})`);
        // The messages move with the wheel: a message in view in both frames may not move against
        // it by more than a pixel. That pixel is a row cut by the top of the view that is measured
        // a pixel shorter once mounted: the view holds that row's top, and what is under it moves
        // up by what it lost (with rows of fractional height and a scroll position on whole
        // pixels). Which message counts as the top one can flip on a fraction of a pixel at its
        // edge, so that is only checked across frames that share no message.
        const shared = Object.keys(now.rows).filter(id => id in then.rows);
        if (shared.length) {
          const against = Math.max(...shared.map(id => way * (now.rows[id] - then.rows[id])));
          assert(against <= 1, `${label}: the messages moved ${against.toFixed(3)}px against the wheel (m-${then.top} → m-${now.top}, window ${then.first}…${then.last} → ${now.first}…${now.last})`);
          contentBack = Math.max(contentBack, against);
        } else if (then.top !== null && now.top !== null) assert(way * (now.top - then.top) >= 0, `${label}: m-${now.top} came into view after m-${then.top}`);
      }
      return { pages: new Set(frames.map(frame => `${frame.first}…${frame.last}`)).size - 1, frames: frames.length,
        worstBackPx: Number(worst.toFixed(4)), drawdownPx: Number(drawdown.toFixed(4)), totalBackPx: Number(back.toFixed(4)),
        forwardPx: Number((way * (frames.at(-1).px - frames[0].px)).toFixed(4)), contentBackPx: Number(contentBack.toFixed(4)) };
    };
    /** Drop the thumb at `fraction` and wait until the view rests with nothing on its way. */
    const drop = async fraction => {
      await viewport.evaluate((view, fraction) => { view.scrollTop = (view.scrollHeight - view.clientHeight) * fraction; }, fraction);
      await page.waitForFunction(() => window.historyRequests.length > 0, null, { timeout: 5000 })
        .catch(() => assert.fail(`Dropping the thumb at ${fraction} did not load the history there`));
      await page.waitForTimeout(600);
      await settle();
    };
    /** The view shows the message `fraction` of the way through and the thumb is still there. */
    const near = (shown, fraction, label) => {
      assert(shown.top !== null && Math.abs(shown.top - fraction * count) < count * 0.01, `${label}: the thumb at ${fraction} shows m-${shown.top}`);
      assert(Math.abs(shown.at - fraction) < 0.01, `${label}: the thumb went to ${shown.at.toFixed(4)}, away from ${fraction} where it was dropped`);
    };
    await settle();
    if (mode === "tall") return await tall();

    // 1. Opened at the newest page of 80 items: the thumb is small and at the end. The space held for
    // the history stays under the browser's limit.
    const opened = await bar();
    assert.equal(await cache("first"), count - 80);
    assert(opened.size < 0.05, `The thumb stands for the loaded 80 items, not the ${count}: ${opened.size.toFixed(4)} of the bar`);
    assert(opened.at > 0.99, `The view opened at the newest message, but the thumb is at ${opened.at.toFixed(3)}`);
    assert(opened.scrollHeight < HELD_MAX + 100_000, `The page is ${opened.scrollHeight}px high`);

    // 2. Wheeling up through several page loads: the thumb only ever moves up, and the messages at
    // the top of the view only ever get older. It used to jump back down at every page.
    const wheelUp = await wheel(-1, async () => await cache("first") <= count - 80 - 3 * 80, "Wheeling up from the end");
    const { pages } = wheelUp;
    assert(pages >= 3, `Wheeling up loaded ${pages} pages`);
    assert(!(await requests()).some(request => request.position !== undefined), "Wheeling through pages jumped instead of paging");
    const wheeled = await bar();
    assert(wheeled.at < opened.at && wheeled.at > 0.9, `After wheeling through a few pages the thumb is at ${wheeled.at.toFixed(3)}`);

    // 3. The thumb dragged to the middle: one request loads the history there, no walking there
    // page by page and no edge page after it, and the thumb stays where it was dropped.
    await clearRequests();
    await drop(0.5);
    const dragged = await requests();
    assert(dragged.length === 1 && dragged[0].direction === "around", `A single drag sent ${JSON.stringify(dragged)}`);
    const middle = await bar();
    near(middle, 0.5, "Middle");
    // The message at the top is the one the thumb was dropped on, the one asked for.
    assert.equal(middle.top, dragged[0].position - 1, `The drag asked for m-${dragged[0].position - 1} and shows m-${middle.top}`);
    assert(await page.getByText(`History item ${middle.top}`, { exact: true }).isVisible());

    // 3b. The thumb moved on while the jump is on its way: that page is dropped when it arrives, the
    // place it was moved to is asked for once, and the view ends there.
    await clearRequests();
    await page.evaluate(() => { window.holdJump = true; window.releaseJump = null; });
    await viewport.evaluate(view => { view.scrollTop = (view.scrollHeight - view.clientHeight) * 0.3; });
    await page.waitForFunction(() => Boolean(window.releaseJump), null, { timeout: 5000 });
    await viewport.evaluate(view => { view.scrollTop = (view.scrollHeight - view.clientHeight) * 0.7; });
    await page.waitForTimeout(50);
    // A failure from the old position must not block loading the new one.
    await page.evaluate(fail => window.releaseJump(fail), count === 10_000);
    await page.waitForFunction(() => window.historyRequests.length >= 2, null, { timeout: 5000 })
      .catch(() => assert.fail("The place the thumb was moved on to was never loaded"));
    await page.waitForTimeout(600);
    await settle();
    const movedOn = await bar();
    const overtaken = await requests();
    assert(overtaken.length === 2 && overtaken.every(request => request.position !== undefined), `Moving on sent ${JSON.stringify(overtaken)}`);
    near(movedOn, 0.7, "Moved on");

    // 3c. The ten messages before the one the thumb is dropped on are long, more than a page holds
    // with it: one request still brings that message, it is at the top of the view, and the thumb
    // stays where it was dropped, before and after the page arrives.
    await clearRequests();
    await page.evaluate(() => { window.longLead = true; });
    const droppedAt = await viewport.evaluate(view => { view.scrollTop = (view.scrollHeight - view.clientHeight) * 0.45; return view.scrollTop / (view.scrollHeight - view.clientHeight); });
    await page.waitForFunction(() => window.historyRequests.length > 0, null, { timeout: 5000 });
    await page.waitForTimeout(600);
    await settle();
    const longLead = await bar();
    const longRequests = await requests();
    assert(longRequests.length === 1 && longRequests[0].direction === "around", `Dropping before long messages sent ${JSON.stringify(longRequests)}`);
    const asked = longRequests[0].position - 1;
    const leadLoaded = asked - await cache("first");
    assert(leadLoaded < 10, `The long messages all came with the page (${leadLoaded} before m-${asked})`);
    assert.equal(longLead.top, asked, `Dropped on m-${asked} before long messages, the view shows m-${longLead.top}`);
    assert(Math.abs(asked - droppedAt * count) < count * 0.01, `The thumb at ${droppedAt.toFixed(4)} asked for m-${asked}`);
    assert(Math.abs(longLead.at - droppedAt) < 0.01, `The thumb went from ${droppedAt.toFixed(4)} to ${longLead.at.toFixed(4)} once m-${asked} loaded`);
    Object.assign(longLead, { droppedAt, asked, leadLoaded });

    // 4. From a jump, small wheel moves page on both sides as before, across both edges of the
    // loaded window, the thumb and the messages following the wheel.
    await clearRequests();
    await drop(0.5);
    Object.assign(middle, await bar());
    near(middle, 0.5, "Back to the middle");
    await clearRequests();
    const [jumpedFirst, jumpedLast] = [await cache("first"), await cache("last")];
    const upWheel = await wheel(-1, async () => await cache("first") < jumpedFirst - 6 * 80, "Wheeling up from the jump");
    const upPages = upWheel.pages;
    const up = await bar();
    assert(up.top < middle.top && up.at < middle.at && upPages >= 1, `Wheeling up from m-${middle.top} reached m-${up.top}, thumb ${up.at.toFixed(4)}`);
    const turnedAt = await cache("last");
    const downWheel = await wheel(1, async () => await cache("last") > Math.max(jumpedLast, turnedAt) + 6 * 80, "Wheeling down from the jump");
    const downPages = downWheel.pages;
    const down = await bar();
    assert(down.top > up.top && down.at > up.at && downPages >= 1, `Wheeling down from m-${up.top} reached m-${down.top}, thumb ${down.at.toFixed(4)}`);
    assert(!(await requests()).some(request => request.position !== undefined), "Wheeling from the jump jumped instead of paging");

    // 4b. A jump that fails is not asked for again while the view rests there; the retry button
    // loads it, and the thumb stays where it was dropped.
    await clearRequests();
    await page.evaluate(() => { window.failTimeline = true; });
    await drop(0.3);
    await page.getByRole("alert").filter({ hasText: "The history store is unavailable" }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(1500);
    const failedRequests = await requests();
    assert.equal(failedRequests.length, 1, `A failed jump was asked for again while the view rested: ${JSON.stringify(failedRequests)}`);
    await page.evaluate(() => { window.failTimeline = false; });
    await page.getByRole("alert").getByRole("button").click();
    await page.getByRole("alert").filter({ hasText: "The history store is unavailable" }).waitFor({ state: "detached", timeout: 5000 });
    await page.waitForTimeout(600);
    await settle();
    const retried = await bar();
    assert.equal((await requests()).length, 2, `The retry sent ${JSON.stringify((await requests()).slice(1))}`);
    near(retried, 0.3, "Retried");

    // 5. The thumb at the very top shows the first message, at the very bottom the newest one.
    await viewport.evaluate(view => { view.scrollTop = 0; });
    await page.getByText("History item 0", { exact: true }).waitFor({ timeout: 5000 });
    await settle();
    assert.equal(await cache("first"), 0);
    assert.equal((await bar()).top, 0);
    await clearRequests();
    await viewport.evaluate(view => { view.scrollTop = view.scrollHeight; });
    await page.getByText(`History item ${count - 1}`, { exact: true }).waitFor({ timeout: 5000 }).catch(async () => assert.fail(
      `The thumb at the very bottom did not show the newest message: ${JSON.stringify({ first: await cache("first"), last: await cache("last"),
        bar: await bar(), requests: await requests() })}`));
    await settle();
    assert.equal(await cache("last"), count - 1);
    assert(errors.length === 0, errors.join("\n"));
    return { opened, wheeled: { ...wheeled, ...wheelUp }, middle, movedOn, longLead, up: { ...up, ...upWheel }, down: { ...down, ...downWheel }, retried };

    /** The thumb dropped at the middle of 400 items, where the messages just before the one it
     * lands on render many lines high: one request brings that message, it is at the top of the
     * view once those messages are measured, and the thumb is where it was dropped in every frame
     * from the drop until the view is still. Then the wheel pages from there on both sides, the
     * thumb and the messages following it. */
    async function tall() {
      const opened = await bar();
      assert(opened.at > 0.99, `The view opened at the newest message, but the thumb is at ${opened.at.toFixed(3)}`);
      await clearRequests();
      await page.evaluate(() => { window.tallLead = true; });
      const frames = await traced(() => drop(0.5));
      const sent = await requests();
      assert(sent.length === 1 && sent[0].direction === "around", `A single drag sent ${JSON.stringify(sent)}`);
      const asked = sent[0].position - 1;
      // As long a second more: nothing else is asked for and nothing moves.
      await page.waitForTimeout(1000);
      await settle();
      const landed = await bar();
      assert.equal((await requests()).length, 1, `Resting after the jump sent ${JSON.stringify((await requests()).slice(1))}`);
      assert.equal(landed.top, asked, `The drag asked for m-${asked} and shows m-${landed.top}`);
      const rowTop = await viewport.evaluate((view, id) => document.querySelector(`[data-row-id="m-${id}"]`).getBoundingClientRect().top
        - view.getBoundingClientRect().top, asked);
      assert(Math.abs(rowTop) <= 1, `m-${asked} is ${rowTop.toFixed(2)}px from the top of the view`);
      const heights = await page.evaluate(ids => ids.map(id => document.querySelector(`[data-row-id="m-${id}"]`)?.getBoundingClientRect().height ?? null), [asked - 1, asked - 3, asked - 2]);
      assert(heights[0] > 1500 && heights[1] > 1500 && heights[2] < 300, `The messages before m-${asked} are ${heights.map(h => h?.toFixed(0)).join(", ")}px high`);
      assert(Math.abs(landed.at - 0.5) <= 0.01, `The thumb went to ${landed.at.toFixed(4)} once m-${asked} loaded`);
      const after = frames.filter(frame => frame.at < 0.9);
      const strayed = Math.max(...after.map(frame => Math.abs(frame.at - 0.5)));
      assert(after.length > 5 && strayed <= 0.01, `From the drop on the thumb strayed ${strayed.toFixed(4)} from 0.5 (${after.length} frames), off in ${JSON.stringify(after.filter(f => Math.abs(f.at - 0.5) > 0.01).map(f => [f.at.toFixed(4), f.first, f.last]))}`);
      const jump = { ...landed, asked, rowTop, heights, frames: after.length, strayed: Number(strayed.toFixed(5)) };
      // Wheeling up over the long messages and through the page before the window, then down
      // through the page after it.
      await clearRequests();
      const [jumpedFirst, jumpedLast] = [await cache("first"), await cache("last")];
      const upWheel = await wheel(-1, async () => await cache("first") < jumpedFirst, "Wheeling up over long messages");
      const up = await bar();
      assert(up.top < asked - 4 && up.at < landed.at && upWheel.pages >= 1, `Wheeling up from m-${asked} reached m-${up.top}, thumb ${up.at.toFixed(4)}`);
      const downWheel = await wheel(1, async () => await cache("last") > jumpedLast, "Wheeling down over long messages");
      const down = await bar();
      assert(down.top > up.top && down.at > up.at && downWheel.pages >= 1, `Wheeling down from m-${up.top} reached m-${down.top}, thumb ${down.at.toFixed(4)}`);
      assert(!(await requests()).some(request => request.position !== undefined), "Wheeling from the jump jumped instead of paging");
      assert(errors.length === 0, errors.join("\n"));
      return { opened, jump, up: { ...up, ...upWheel }, down: { ...down, ...downWheel } };
    }
  } finally {
    await application.close();
  }
}
