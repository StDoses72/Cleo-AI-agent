import checkout from "../attention/checkout.png";
import before from "../attention/production-collapsed.png";
import after from "../attention/production-expanded.png";
import { snapshot } from "../../src/services/mockData";
import { seedChanges } from "./changes-fixture";

// Local-only demo bridge. No requests reach a real checkout or GitHub.
export function seedReview() {
  const thread = snapshot.threads.find(item => item.id === "session-hub")!;
  thread.title = "审查工作区变更";
  thread.status = "completed";
  thread.items = [
    { id: "ask", type: "message", role: "user", time: "14:04", content: "帮我检查一下这次界面改动里的截图和代码。" },
    { id: "reply", type: "message", role: "assistant", time: "14:06", content:
      "右侧已列出 **84 个文件**。选中 `checkout.png` 可以查看新增图片，选中 `toolbar.png` 可以对比修改前后的版本。\n\n要找同名文件，可以输入 `section-52` 筛选路径。展开预览后，用标题栏的上下箭头继续审查。"},
  ];
  seedChanges(thread, "1a2b3c4", "5d6e7f8");
  snapshot.activeThreadId = thread.id;
  const size = (url: string) => Math.floor(url.split(",")[1].length * .75);
  Object.assign(window.cleoDesktop!, {
    async git(op: string, params: { oid: string; root: string }) {
      if (op === "root") return { root: params.root };
      if (op === "gitImage") {
        const url = params.oid === "1a2b3c4" ? before : after;
        return { status: "ok", url, size: size(url) };
      }
      throw new Error("本演示仅提供文件预览");
    },
    async files(op: string, { path }: { path: string }) {
      if (op === "list") {
        const prefix = path ? path + "/" : "";
        const entries = new Map();
        for (const file of thread.changes) {
          if (file.status === "deleted" || !file.path.startsWith(prefix)) continue;
          const [name, child] = file.path.slice(prefix.length).split("/");
          entries.set(name, { name, path: prefix + name, kind: child ? "directory" : "file" });
        }
        return { entries: [...entries.values()] };
      }
      if (path.endsWith("missing.png")) throw new Error("找不到文件");
      const base = { path, modified: 1 };
      if (path.endsWith(".png")) {
        const url = path.endsWith("checkout.png") ? checkout : after;
        return { ...base, kind: "image", url: path.endsWith("broken.png") ? "data:image/png;base64,AA==" : url,
          size: path.endsWith("large.png") ? 12 * 1024 * 1024 : size(url) };
      }
      if (path.endsWith(".woff2")) return { ...base, kind: "binary", size: 4096 };
      const text = thread.changes.find(item => item.path === path)?.diff.split("\n")
        .filter(line => /^[ +]/.test(line) && !line.startsWith("+++")).map(line => line.slice(1)).join("\n") ?? "";
      return { ...base, kind: "text", text, size: text.length };
    },
  });
}
