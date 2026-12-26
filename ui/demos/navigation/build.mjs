// Build an offline copy of the development window. Select the comparison
// component only in this build, so production never imports the experiments.
import { build } from "vite";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const here = import.meta.dirname;
const root = resolve(here, "../..");
const out = join(root, "output/navigation");
await mkdir(out, { recursive: true });
const built = await build({
  root, configFile: false, publicDir: false, logLevel: "error",
  define: { localStorage: "window.previewStorage", "process.env.NODE_ENV": '"production"' },
  plugins: [{
    name: "compare-subtask-bars", enforce: "pre",
    transform(source, id) {
      if (!id.endsWith("/src/components/Conversation.tsx")) return;
      const link = 'import { SubtaskList, SwarmProgress } from "./SubtaskList";';
      if (!source.includes(link)) throw new Error("Check the progress component import");
      return source.replace(link, 'import { SubtaskList } from "./SubtaskList";\nimport { SwarmProgress } from "../../demos/navigation/designs";');
    },
  }],
  build: {
    target: "es2022", write: false,
    lib: { entry: join(here, "preview.tsx"), formats: ["iife"], name: "NavigationDemo" },
  },
});
const files = (Array.isArray(built) ? built[0] : built).output;
const { code } = files.find(item => item.type === "chunk");
const { source } = files.find(item => item.fileName.endsWith(".css"));
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cleo · 开发窗口交互对比</title><style>${source}</style></head>
<body><div id="root"></div><script>
const store = new Map();
window.previewStorage = {getItem:key=>store.get(key)??null,setItem:(key,v)=>store.set(key,String(v)),removeItem:key=>store.delete(key)};
${code.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;
await writeFile(join(out, "index.html"), html);
await writeFile(join(out, "changes.html"), html.replace('<html lang=', '<html data-review lang=')
  .replace("Cleo · 开发窗口交互对比", "Cleo · 变更审查"));
console.log("Open ui/output/navigation/index.html or ui/output/navigation/changes.html");
