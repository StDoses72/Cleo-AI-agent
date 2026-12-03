import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../../ui/node_modules/playwright/index.mjs";
import { TARGETS } from "../site/targets.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const types = { html: "text/html", css: "text/css", mjs: "text/javascript", png: "image/png" };
export function serveDownloadPage() {
  const server = createServer(async (request, response) => {
    const name = new URL(request.url, "http://localhost").pathname.slice(1) || "index.html";
    if (!/^[\w.-]+$/.test(name)) { response.writeHead(404).end(); return; }
    try {
      const path = name === "cleo.png" ? join(root, "ui/public/cleo.png") : join(root, "download/site", name);
      const data = await readFile(path);
      response.writeHead(200, { "content-type": types[name.split(".").at(-1)] || "text/plain" }).end(data);
    } catch { response.writeHead(404).end(); }
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

const server = await serveDownloadPage();
const url = `http://127.0.0.1:${server.address().port}`;
if (process.argv.includes("--serve")) {
  console.log(url);
} else {
  const browser = await chromium.launch({ channel: process.env.CLEO_BROWSER_CHANNEL, executablePath: process.env.CLEO_TEST_BROWSER });
  const packages = Object.values(TARGETS).flatMap(({ file, checksum }) => [{ name: file, size: 500_000_000 }, { name: checksum, size: 90 }]);
  const installers = Object.values(TARGETS).filter((target) => target.installer)
    .flatMap((target) => [{ name: target.installer, size: 2_000_000 }, { name: `${target.installer}.sha256`, size: 90 }]);
  const release = { tag_name: "v0.3.0", published_at: "2026-12-03T20:08:04Z", assets: [...packages, ...installers] };
  const pinned = "https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.3.0";
  const latest = "https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download";

  /** A page as one visitor sees it: their platform, language and what GitHub answers. */
  async function open({ platform = "Win32", hints = null, locale = "zh-CN", viewport = { width: 1280, height: 900 }, github = release } = {}) {
    const context = await browser.newContext({ viewport, locale });
    await context.addInitScript(({ platform, hints }) => {
      Object.defineProperty(navigator, "platform", { value: platform });
      Object.defineProperty(navigator, "userAgentData", { value: hints ? {
        ...hints, getHighEntropyValues: async () => hints,
      } : undefined });
    }, { platform, hints });
    await context.route("https://api.github.com/**", (route) => github ? route.fulfill({ json: github }) : route.abort());
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const settled = async () => {
      if (github) await page.waitForFunction((tag) => document.querySelector("#version").textContent.includes(tag), github.tag_name);
    };
    await page.goto(url);
    await settled();
    return { context, page, errors, settled };
  }
  /** The opening buttons' links, once detection has had the chance to produce the expected ones. */
  async function heroLinks(page, expected) {
    await page.waitForFunction((value) => JSON.stringify([...document.querySelectorAll("#cta a")].map((link) => link.getAttribute("href"))) === value,
      JSON.stringify(expected), { timeout: 5000 }).catch(() => {});
    return page.locator("#cta a").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  }
  const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

  try {
    // The opening button is the installer for the visitor's own computer.
    for (const [name, platform, hints, expected] of [
      ["Windows", "Win32", { platform: "Windows", architecture: "x86", bitness: "64" }, ["windows-x64"]],
      ["Mac ARM", "MacIntel", { platform: "macOS", architecture: "arm", bitness: "64" }, ["macos-arm64"]],
      ["Mac Intel", "MacIntel", { platform: "macOS", architecture: "x86", bitness: "64" }, ["macos-x64"]],
      ["Safari without hints", "MacIntel", null, ["macos-arm64", "macos-x64"]],
      ["Linux", "Linux x86_64", { platform: "Linux", architecture: "x86", bitness: "64" }, ["linux-deb"]],
      ["unsupported Windows ARM", "Win32", { platform: "Windows", architecture: "arm", bitness: "64" }, []],
    ]) {
      const { context, page, errors } = await open({ platform, hints });
      const files = expected.map((target) => `${pinned}/${TARGETS[target].installer || TARGETS[target].file}`);
      const hero = files.length ? files : ["#download"];
      assert.deepEqual(await heroLinks(page, hero), hero, name);
      assert.equal(await page.locator("#cta a.primary").count(), 1, name);
      assert.deepEqual(await page.locator(".platforms a.current").evaluateAll((links) => links.map((link) => link.dataset.target)),
        expected.slice(0, 1), name);
      assert.match(await page.locator("#cta-meta").textContent(), /v0\.3\.0/, name);
      // Every platform stays one click away, pinned to the same release.
      for (const target of ["macos-arm64", "macos-x64", "windows-x64", "linux-deb"]) {
        assert.equal(await page.locator(`.platforms [data-target="${target}"]`).getAttribute("href"),
          `${pinned}/${TARGETS[target].installer || TARGETS[target].file}`, `${name}: ${target}`);
      }
      assert.match(await page.locator("#notes").getAttribute("href"), /\/releases\/tag\/v0\.3\.0$/, name);
      assert.equal(await fits(page), true, name);
      if (name === "Windows" && process.env.CLEO_DOWNLOAD_DESKTOP_SCREENSHOT) {
        await page.screenshot({ path: process.env.CLEO_DOWNLOAD_DESKTOP_SCREENSHOT, fullPage: true });
      }
      assert.deepEqual(errors, [], name);
      await context.close();
    }

    // A release published before the installers existed still offers its package.
    {
      const { context, page } = await open({ platform: "MacIntel", hints: { platform: "macOS", architecture: "arm", bitness: "64" },
        github: { ...release, assets: packages } });
      assert.deepEqual(await heroLinks(page, [`${pinned}/Cleo-macos-arm64.zip`]), [`${pinned}/Cleo-macos-arm64.zip`]);
      await context.close();
    }

    // Language follows the browser, the switch changes it, and the choice is kept.
    {
      const { context, page, errors, settled } = await open({ locale: "en-US", hints: { platform: "Windows", architecture: "x86", bitness: "64" } });
      assert.equal(await page.locator("html").getAttribute("lang"), "en");
      assert.equal(await page.locator("h1").textContent(), "Every agent. One workspace.");
      await heroLinks(page, [`${pinned}/Cleo-windows-x64-setup.exe`]);
      assert.equal(await page.locator("#cta a").textContent(), "Download for Windows");
      assert.match(await page.locator("#install-guide").getAttribute("href"), /PLATFORMS\.en\.md$/);
      await page.locator("#language").click();
      assert.equal(await page.locator("html").getAttribute("lang"), "zh-CN");
      assert.equal(await page.locator("h1").textContent(), "所有 agent，一个工作区。");
      assert.equal(await page.locator("#cta a").textContent(), "下载 Windows 版");
      assert.match(await page.title(), /一个工作区/);
      await page.reload();
      await settled();
      assert.equal(await page.locator("h1").textContent(), "所有 agent，一个工作区。");
      await page.locator("#language").click();
      assert.equal(await page.locator("h1").textContent(), "Every agent. One workspace.");
      assert.equal(await page.locator("[data-en]").evaluateAll((nodes) => nodes.filter((node) => node.textContent !== node.dataset.en).length), 0);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // The window shows one view at a time, chosen from the control above it, the keyboard or its own sidebar.
    {
      const { context, page, errors } = await open();
      const shown = () => page.locator(".scene:visible").evaluateAll((scenes) => scenes.map((scene) => scene.id));
      assert.deepEqual(await shown(), ["scene-code"]);
      await page.locator('#scenes [data-scene="memory"]').click();
      assert.deepEqual(await shown(), ["scene-memory"]);
      assert.equal(await page.locator('#scenes [aria-selected="true"]').getAttribute("data-scene"), "memory");
      await page.keyboard.press("ArrowRight");
      assert.deepEqual(await shown(), ["scene-workflows"]);
      await page.keyboard.press("ArrowRight");
      assert.deepEqual(await shown(), ["scene-code"]);
      await page.locator('.sidebar [data-scene="chat"]').click();
      assert.deepEqual(await shown(), ["scene-chat"]);
      assert.equal(await page.locator('#scenes [aria-selected="true"]').getAttribute("data-scene"), "chat");
      assert.equal(await page.locator(".sidebar .on").getAttribute("data-scene"), "chat");
      assert.deepEqual(errors, []);
      await context.close();
    }

    // On a phone the opening button leads to the list of platforms, and every view fits the screen.
    {
      const { context, page, errors } = await open({ platform: "iPhone", viewport: { width: 390, height: 844 } });
      assert.deepEqual(await heroLinks(page, ["#download"]), ["#download"]);
      assert.equal(await page.locator(".sidebar").isVisible(), false);
      for (const scene of ["code", "chat", "memory", "workflows"]) {
        await page.locator(`#scenes [data-scene="${scene}"]`).click();
        assert.equal(await fits(page), true, scene);
        assert.equal(await page.locator(`#scene-${scene}`).evaluate((node) => node.scrollWidth <= node.clientWidth), true, scene);
      }
      await page.locator("#language").click();
      assert.equal(await fits(page), true, "phone, other language");
      assert.deepEqual(errors, []);
      await context.close();
    }

    // Without an answer from GitHub every button follows the "latest" link to the same installers.
    {
      const { context, page, errors } = await open({ platform: "Win32", hints: { platform: "Windows", architecture: "x86", bitness: "64" },
        viewport: { width: 390, height: 844 }, github: null });
      assert.deepEqual(await heroLinks(page, [`${latest}/Cleo-windows-x64-setup.exe`]), [`${latest}/Cleo-windows-x64-setup.exe`]);
      assert.equal(await page.locator('.platforms [data-target="macos-arm64"]').getAttribute("href"), `${latest}/Cleo-macos-arm64.pkg`);
      assert.equal(await page.locator('.platforms [data-target="linux-deb"]').getAttribute("href"), `${latest}/Cleo-linux-x64.deb`);
      assert.equal(await page.locator("#version").textContent(), "");
      assert.match(await page.locator("#notes").getAttribute("href"), /\/releases\/latest$/);
      assert.equal(await fits(page), true);
      if (process.env.CLEO_DOWNLOAD_SCREENSHOT) await page.screenshot({ path: process.env.CLEO_DOWNLOAD_SCREENSHOT, fullPage: true });
      assert.deepEqual(errors, []);
      await context.close();
    }

    // The page as served, before any script runs, already downloads each installer.
    {
      const context = await browser.newContext({ javaScriptEnabled: false });
      const page = await context.newPage();
      await page.goto(url);
      assert.equal(await page.locator("#cta a").getAttribute("href"), "#download");
      for (const target of ["macos-arm64", "macos-x64", "windows-x64", "linux-deb"]) {
        assert.equal(await page.locator(`.platforms [data-target="${target}"]`).getAttribute("href"),
          `${latest}/${TARGETS[target].installer || TARGETS[target].file}`, target);
      }
      await context.close();
    }

    console.log("Website browser checks passed: 6 platform cases, older release, language, window views, phone layout, offline and no-script downloads.");
  } finally {
    await browser.close();
    await new Promise((done) => server.close(done));
  }
}
