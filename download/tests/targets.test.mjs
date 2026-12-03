import assert from "node:assert/strict";
import test from "node:test";
import { detectTarget, downloadLinks, releaseInfo, TARGETS } from "../site/targets.mjs";

for (const [platform, architecture, target] of [
  ["Windows", "x86", "windows-x64"], ["macOS", "arm", "macos-arm64"],
  ["macOS", "x86", "macos-x64"], ["Linux", "x86", "linux-deb"],
]) {
  test(`browser architecture hints select ${target}`, () => {
    assert.equal(detectTarget({ hints: { platform, architecture, bitness: "64" } }).target, target);
  });
}
test("32-bit Windows browsers can identify a 64-bit OS through wow64", () => {
  assert.equal(detectTarget({ hints: { platform: "Windows", architecture: "x86", bitness: "32", wow64: true } }).target, "windows-x64");
});
test("Safari's Intel Mac user agent does not establish Intel hardware", () => {
  const value = detectTarget({ platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15" });
  assert.equal(value.os, "macos");
  assert.equal(value.target, null);
});
test("unsupported ARM and 32-bit systems never default to x64", () => {
  for (const platform of ["Windows", "Linux"]) {
    assert.equal(detectTarget({ hints: { platform, architecture: "arm", bitness: "64" }, userAgent: "Win64; x64" }).target, null);
    assert.equal(detectTarget({ hints: { platform, architecture: "x86", bitness: "32" } }).target, null);
  }
  assert.equal(detectTarget({ platform: "Linux aarch64", userAgent: "X11; Linux aarch64" }).target, null);
});
test("desktop UA fallback and denied hints preserve useful platform selection", () => {
  assert.equal(detectTarget({ platform: "Win32", userAgent: "Windows NT 10.0; Win64; x64" }).target, "windows-x64");
  assert.equal(detectTarget({ platform: "Linux x86_64", userAgent: "X11; Linux x86_64" }).target, "linux-deb");
  assert.equal(detectTarget({ hints: { platform: "macOS" } }).target, null);
});

test("native installers are preferred only when their matching checksum is published", () => {
  const target = TARGETS["macos-arm64"];
  const release = releaseInfo({ tag_name: "v0.6.1", assets: [
    { name: target.file }, { name: target.checksum }, { name: target.installer },
  ] });
  assert.equal(downloadLinks("macos-arm64", release).kind, "portable");
  release.assets.set(`${target.installer}.sha256`, 90);
  const links = downloadLinks("macos-arm64", release);
  assert.equal(links.kind, "installer");
  assert.match(links.archive, /\/v0.6.1\/Cleo-macos-arm64.pkg$/);
  assert.match(links.checksum, /Cleo-macos-arm64.pkg.sha256$/);
});
test("Android and iPad desktop mode are not mistaken for supported desktops", () => {
  assert.equal(detectTarget({ userAgent: "Linux; Android 15; x86_64", platform: "Linux" }).os, "mobile");
  assert.equal(detectTarget({ userAgent: "Macintosh; Intel Mac OS X", platform: "MacIntel", maxTouchPoints: 5 }).os, "mobile");
});
test("downloads stay pinned to one release and require both the package and checksum", () => {
  const release = releaseInfo({ tag_name: "v0.3.0", assets: Object.values(TARGETS).flatMap(({ file, checksum }) => [
    { name: file, size: 123 }, { name: checksum, size: 90 },
  ]) });
  for (const target of Object.keys(TARGETS)) {
    const links = downloadLinks(target, release);
    assert.equal(links.archive, `https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.3.0/${TARGETS[target].file}`);
    assert.equal(links.bytes, 123);
  }
  release.assets.delete(TARGETS["linux-x64"].checksum);
  assert.equal(downloadLinks("linux-x64", release), null);
  assert.equal(downloadLinks("unsupported", release), null);
  for (const value of [{ tag_name: "https://other.test", assets: [] }, { tag_name: "v0.3.0", prerelease: true, assets: [] }]) {
    assert.throws(() => releaseInfo(value));
  }
});
test("without release information each target follows GitHub's latest link to its installer", () => {
  const latest = "https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download";
  for (const [target, file, kind] of [
    ["windows-x64", "Cleo-windows-x64-setup.exe", "installer"], ["macos-arm64", "Cleo-macos-arm64.pkg", "installer"],
    ["macos-x64", "Cleo-macos-x64.pkg", "installer"], ["linux-deb", "Cleo-linux-x64.deb", "installer"],
  ]) {
    assert.deepEqual(downloadLinks(target), { archive: `${latest}/${file}`, checksum: `${latest}/${file}.sha256`, kind, bytes: undefined });
  }
  const portable = downloadLinks("linux-x64");
  assert.equal(portable.archive, `${latest}/Cleo-linux-x64.tar.gz`);
  assert.equal(portable.checksum, `${latest}/Cleo-linux-x64.sha256`);
  assert.equal(portable.kind, "portable");
});
test("a release keeps its publication time when GitHub provides one", () => {
  assert.equal(releaseInfo({ tag_name: "v0.3.0", published_at: "2026-12-03T20:08:04Z", assets: [] }).published, "2026-12-03T20:08:04Z");
  assert.equal(releaseInfo({ tag_name: "v0.3.0", assets: [] }).published, null);
});
