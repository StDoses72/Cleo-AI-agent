// Build from ui with: node demos/tab-workspace/build.mjs
// Wire only this preview to the actual app. No Electron bridge, persisted settings or production edits.
import {build} from "vite";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
const here=fileURLToPath(new URL(".",import.meta.url)),root=join(here,"../..");
const plugin={
  name:"cleo-tab-preview", enforce:"pre",
  transform(source,id){
    if(!id.startsWith(join(root,'src')+'/'))return;
    const edit=(before,after)=>{
      if(!source.includes(before))throw Error('Preview hook missing: '+before);
      source=source.replace(before,after);
    };
    if(id.endsWith('/App.tsx')){
      edit('from "./components/SessionDeck"', 'from "../demos/tab-workspace/Deck"');
      edit('const workspace = useCleoWorkspace();','const workspace = useCleoWorkspace(); const [browserOpen,setBrowserOpen]=useState(false);');
      edit('useState<InspectorTab>("changes")','useState<InspectorTab>("graph")');
      edit('setInspectorTab(current => current === "computer"', 'setInspectorTab(current => current === "graph" ? current : current === "computer"');
      edit('const sidebarHidden = sidebarCollapsed || ((compactColumns || split)', 'const sidebarHidden = sidebarCollapsed || ((compactColumns || split || browserOpen)');
      edit('if ((compactColumns || split) && showInspector)', 'if ((compactColumns || split || browserOpen) && showInspector)');
      edit('useInspectorResize(String(sidebarHidden), showInspector, split)', 'useInspectorResize(String(sidebarHidden), showInspector, split || browserOpen)');
      edit('<SessionDeck tabs={workspace.tabs} onChange={workspace.changeTabs} onNew={newTask}', '<SessionDeck tabs={workspace.tabs} onChange={workspace.changeTabs} onNew={workspace.demoSession} onWeb={setBrowserOpen} showGraph={()=>showInspectorTab("graph")}');
      edit('const [savedInspectorOpen, setSavedInspectorOpen] = useState(() => {','const [savedInspectorOpen, setSavedInspectorOpen] = useState(() => { if (innerWidth < 960) return false;');
      edit('const [sidebarCollapsed, setSidebarCollapsed] = useState(false);','const [sidebarCollapsed, setSidebarCollapsed] = useState(innerWidth<900);');
      edit('const inspectorOpen = split ? splitInspector : drafting ?', 'const inspectorOpen = drafting ?');
      edit('if (split) { setSplitInspector(value); return; }', '');
      edit('const inspectorOpen = drafting ?', `useEffect(() => {
        const small=matchMedia('(max-width:959px)');
        const change=()=>{if(small.matches){setSidebarCollapsed(true);setSavedInspectorOpen(false);setSplitInspector(false)}};
        small.addEventListener('change',change);return ()=>small.removeEventListener('change',change)
      },[]);
      const inspectorOpen = drafting ?`);
      edit('className={appClasses} style=', 'className={appClasses+(browserOpen?" demo-web-open":"")} style=');
    }else if(id.endsWith('/components/Inspector.tsx')){
      source='import { PreviewGraph } from "../../demos/tab-workspace/graph";\n'+source;
      edit('const tabIcons = { changes:', 'const tabIcons = { graph: Workflow, changes:');
      edit('{ id: "changes", label:', '{ id:"graph", label:"Git Graph" }, { id: "changes", label:');
      edit('{activeTab === "workflow" && workflowRun ?', '{activeTab==="graph" ? <PreviewGraph project={project} /> : activeTab === "workflow" && workflowRun ?');
    }else if(id.endsWith('/useCleoWorkspace.ts')){
      source='import { initialLayout } from "../demos/tab-workspace/fixtures";\n'+source;
      edit('useState(initialTabs)', 'useState(initialLayout)');
      edit('createThread: startNewThread,','createThread: startNewThread, demoSession: (id:string)=>{setActiveProjectId(id);return createThread(id)},');
    }else if(id.endsWith('/services/mockCleoClient.ts')){
      edit('private readonly seeded = this.seedWorkflowConversations();','private readonly seeded = Promise.resolve();');
      edit('delay(520), this.seeded', 'delay(15), this.seeded');
      edit('  private syncWorkflowSessions() {','  private syncWorkflowSessions() { return;');
      edit('    if (prompt.trim() === "/archive") {', `    if (!prompt.startsWith("/")) {
        await delay(180);
        const open = /打开.*(网页|浏览器|folio|页面)|open.*(folio|browser)/i.test(prompt);
        if (open) window.dispatchEvent(new CustomEvent("demo:request", {detail:threadId}));
        const content = open ? "已在当前组合打开 Folio，可以随时接管。" :
          prompt.includes("[组合") ? "已收到这组网页元素。" : "已记录这条消息。试试输入「打开 Folio」，在当前组合中预览页面。";
        yield {type:"upsert-item",item:{id:turnId+"-reply",type:"message",role:"assistant",content,time:""}};
        yield {type:"done",summary:prompt.slice(0,54)};
        return;
      }
      if (prompt.trim() === "/archive") {`);
    }else if(id.endsWith('/components/Conversation.tsx')){
      edit('import "katex/dist/katex.min.css";','');
      source='import { ReferenceTray, useReferences } from "../../demos/tab-workspace/ReferenceTray";\n'+source;
      edit("const submit = () => {\n    const content = prompt.trim()", "const previewRefs = useReferences();\n  const submit = () => {\n    const content = prompt.trim() || previewRefs.summary");
      edit('    onSend(content);','    onSend(previewRefs.send(content));');
      edit('(!prompt.trim() && attachments.length === 0)', '(!previewRefs.summary && !prompt.trim() && attachments.length === 0)');
      edit('<textarea\n          ref=', '<ReferenceTray /><textarea\n          ref=');
    }else if(id.endsWith('/platform.ts')){
      source='export const desktopPlatform = "darwin";export const modifierKey = "⌘";';
    }else return;
    return {code:source,map:null};
  }
};
const result=await build({root,configFile:false,plugins:[plugin],publicDir:false,
  define:{localStorage:'window.labStorage',"process.env.NODE_ENV":'"production"'},
  build:{target:"es2022",write:false,reportCompressedSize:false,
    lib:{entry:join(here,"preview.tsx"),name:"CleoPreview",formats:["iife"]}}});
const files=(Array.isArray(result)?result[0]:result).output;
for(const f of files){
  if(f.type==="chunk")await writeFile(join(here,'preview.js'),f.code);
  else if(f.fileName.endsWith('.css'))await writeFile(join(here,'app.css'),f.source);
  else throw Error("Unexpected asset "+f.fileName);
}

