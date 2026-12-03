import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { setLanguage } from "./i18n.mjs";
import { linkMenuEntries, linkTarget, showLinkMenu } from "./link-menu.mjs";

const ids = entries => entries.map(entry => entry.id ?? "-");
const labels = entries => entries.filter(entry => entry.label).map(entry => entry.label);

function system() {
  const calls = [];
  return {
    calls,
    shell: {
      openExternal: async (url) => { calls.push(["browser", url]); },
      openPath: async (path) => { calls.push(["open", path]); return ""; },
      showItemInFolder: (path) => { calls.push(["reveal", path]); },
    },
    clipboard: { writeText: (text) => { calls.push(["copy", text]); } },
  };
}

test("each kind of link offers what the system can do with it, named per platform", () => {
  setLanguage("zh-CN");
  assert.deepEqual(ids(linkMenuEntries("web")), ["open-browser", "-", "copy"]);
  assert.deepEqual(ids(linkMenuEntries("address")), ["copy"]);
  assert.deepEqual(ids(linkMenuEntries("file")), ["open-local", "reveal", "-", "copy"]);
  assert.deepEqual(ids(linkMenuEntries("directory")), ["open-local", "-", "copy"]);
  assert.deepEqual(labels(linkMenuEntries("web")), ["在默认浏览器中打开", "复制链接"]);
  assert.deepEqual(labels(linkMenuEntries("file", "darwin")), ["用默认应用打开", "在 Finder 中显示", "复制路径"]);
  assert.deepEqual(labels(linkMenuEntries("file", "win32")), ["用默认应用打开", "在文件资源管理器中显示", "复制路径"]);
  assert.deepEqual(labels(linkMenuEntries("file", "linux")), ["用默认应用打开", "在文件管理器中显示", "复制路径"]);
  assert.deepEqual(labels(linkMenuEntries("directory", "darwin")), ["在 Finder 中打开", "复制路径"]);
  setLanguage("en");
  try {
    assert.deepEqual(labels(linkMenuEntries("directory", "win32")), ["Open in File Explorer", "Copy Path"]);
  } finally { setLanguage("zh-CN"); }
});

test("web, mail, file, directory and missing links are told apart", async () => {
  const root = await mkdtemp(join(tmpdir(), "cleo-link-menu-"));
  try {
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "notes.md"), "# Notes\n");
    const real = await realpath(root);
    assert.equal((await linkTarget("https://example.com/a", root)).kind, "web");
    assert.equal((await linkTarget("mailto:someone@example.com", root)).kind, "address");
    assert.deepEqual(await linkTarget("docs/notes.md:3", root), { kind: "file", path: join(real, "docs", "notes.md"), error: null });
    assert.deepEqual(await linkTarget("docs", root), { kind: "directory", path: join(real, "docs"), error: null });
    const missing = await linkTarget("docs/gone.md", root);
    assert.equal(missing.kind, "file");
    assert.equal(missing.path, null);
    assert.match(missing.error, /gone\.md/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the chosen entry is done: browser, default app, file manager, clipboard", async () => {
  const root = await mkdtemp(join(tmpdir(), "cleo-link-menu-"));
  try {
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "notes.md"), "# Notes\n");
    const real = await realpath(root);
    const file = join(real, "docs", "notes.md");
    const run = async (href, chosen) => {
      const { calls, shell, clipboard } = system();
      let offered = null;
      const result = await showLinkMenu({ href, workspacePath: root, platform: "darwin", shell, clipboard,
        popup: async (entries) => { offered = ids(entries); return chosen; } });
      return { result, calls, offered };
    };
    assert.deepEqual(await run("https://example.com/a", "open-browser"),
      { result: { ok: true }, calls: [["browser", "https://example.com/a"]], offered: ["open-browser", "-", "copy"] });
    assert.deepEqual((await run("https://example.com/a", "copy")).calls, [["copy", "https://example.com/a"]]);
    assert.deepEqual((await run("docs/notes.md", "open-local")).calls, [["open", file]]);
    assert.deepEqual((await run("docs/notes.md", "reveal")).calls, [["reveal", file]]);
    assert.deepEqual((await run("docs/notes.md", "copy")).calls, [["copy", file]]);
    assert.deepEqual(await run("docs", "open-local"),
      { result: { ok: true }, calls: [["open", join(real, "docs")]], offered: ["open-local", "-", "copy"] });
    // Closing the menu without a choice does nothing.
    assert.deepEqual((await run("docs/notes.md", null)).calls, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a missing file says why, and scripts are revealed but never run", async () => {
  const root = await mkdtemp(join(tmpdir(), "cleo-link-menu-"));
  try {
    await writeFile(join(root, "run.sh"), "#!/bin/sh\nexit 0\n");
    await chmod(join(root, "run.sh"), 0o755);
    const real = await realpath(root);
    const run = async (href, chosen) => {
      const { calls, shell, clipboard } = system();
      const result = await showLinkMenu({ href, workspacePath: root, shell, clipboard, popup: async () => chosen });
      return { result, calls };
    };
    for (const chosen of ["open-local", "reveal"]) {
      const { result, calls } = await run("gone.md", chosen);
      assert.equal(result.ok, false);
      assert.match(result.error, /gone\.md/);
      assert.deepEqual(calls, []);
    }
    assert.deepEqual((await run("gone.md", "copy")).calls, [["copy", "gone.md"]]);
    const script = await run("run.sh", "open-local");
    assert.equal(script.result.ok, false);
    assert.match(script.result.error, /不能直接运行/);
    assert.deepEqual(script.calls, []);
    assert.deepEqual((await run("run.sh", "reveal")).calls, [["reveal", join(real, "run.sh")]]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
