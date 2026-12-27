import type { ChangeFile, Thread } from "../../src/types";

// The same selection and history cases are exercised by the Electron smoke test.
export function seedChanges(thread: Thread, before: string, after: string) {
  const code = (path: string, index: number): ChangeFile => ({
    path, status: "modified", additions: 2, deletions: 1,
    diff: [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
      "@@ -12,3 +12,4 @@", " export function preview() {", "-  return null;",
      `+  const page = "${index}";`, '+  return render(page, { preserveSelection: true, wrapLongPaths: true });', " }"].join("\n"),
  });
  const media = (path: string, status: ChangeFile["status"], from: string, to: string): ChangeFile => ({
    path, status, additions: 0, deletions: 0,
    diff: `diff --git a/${path} b/${path}\nindex ${from}..${to} 100644\nBinary files a/${path} and b/${path} differ`,
  });
  const images = [
    media("ui/demos/attention/checkout.png", "added", "0000000", after),
    media("ui/demos/attention/toolbar.png", "modified", before, after),
    media("ui/demos/archive/toolbar.png", "deleted", before, "0000000"),
  ];
  thread.changes = [
    ...images, code("ui/src/components/Inspector.tsx", 3), code("ui/src/components/ChangesBrowser.tsx", 4),
    ...Array.from({ length: 73 }, (_, i) => code(`ui/src/components/panels/section-${i + 1}/index.ts`, i + 5)),
    code(`ui/src/views/${"nested-folder/".repeat(12)}last-folder/${"long-file-name-".repeat(10)}.ts`, 78),
    media("assets/font.woff2", "added", "0000000", after),
    media("assets/large.png", "added", "0000000", after),
    media("assets/broken.png", "added", "0000000", after),
    media("assets/missing.png", "added", "0000000", after),
    { path: "logs/export.csv", status: "added", additions: 0, deletions: 0,
      diff: "diff --git a/logs/export.csv b/logs/export.csv\nnew file mode 100644\nFile contents not included (size, count or read limit)." },
  ];
  thread.changeHistory = [{ id: "turn-images", title: "更新工具栏图标", createdAt: "10 分钟前", changes: [
    ...images, { ...images[0], path: "assets/missing.png", diff: "Binary files /dev/null and b/assets/missing.png differ" },
    code("ui/src/components/Inspector.tsx", 1),
  ] }];
}
