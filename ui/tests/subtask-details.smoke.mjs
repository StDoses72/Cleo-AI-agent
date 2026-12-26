import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";
import { snapshot } from "../src/services/mockData.ts";

const ui = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(ui, "output/subtasks");
const scratch = await mkdtemp(join(tmpdir(), "cleo-subtask-details-"));
const server = await createServer({ root: ui, cacheDir: scratch, server: { host: "127.0.0.1", port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  await mkdir(output, {recursive:true});
  browser = await chromium.launch({executablePath:process.env.CLEO_TEST_BROWSER, headless:true});
  const page = await browser.newPage({ viewport: { width: 1380, height: 880 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(5500);
  await page.addInitScript(fixture => {
    const parent = fixture.threads.find(t => t.id === "desktop-ui");
    const msg = (id, role, content) => ({id:role === "user" ? id : id+"-answer", turnId:id, role, type:"message",content,time:"12:35"});
    Object.assign(parent, {title:"桌面端更新", changes:[], terminal:[], taskUsage:undefined, status:"running", items:[
      msg("a","user","修复登录"), msg("a","assistant","登录接口和表单已修复，回归测试通过。"),
      msg("b","user","现有账号需要重新登录吗？"), msg("b","assistant","不需要，已有登录状态会保留。"),
      msg("c","user","更新安装器"),msg("c","assistant","安装脚本和界面正在并行处理。完成后我会继续联调。"),
      msg("d","user","先告诉我支持哪些平台。"),msg("d","assistant","支持 macOS、Windows 和 Linux。"),
    ]});
    const tasks=["登录接口","登录表单","回归测试","安装脚本","更新界面","安装验证"].map((part,i)=>({
      id:"task"+i,threadId:i<5?"child"+i:undefined,part,role:"worker",provider:["codex","claude","antigravity"][i%3],
      model:["gpt-6.3-astra","claude-opus-5-5","gemini-4-neon"][i%3],
      after:[],attempts:1,status:i<3?"completed":i===5?"queued":"running",
    }));
    const children=tasks.slice(0,5).map((t,i)=>({...parent,id:t.threadId,title:t.part,parentId:parent.id,routingTaskId:t.id,items:[],
      runtime:{...parent.runtime,provider:t.provider,model:["gpt-6.3-astra","claude-opus-5-5","gemini-4-neon"][i%3]}, status:t.status}));
    children[4].swarmId="batch3";
    children[4].swarmTurnId="c";
    children[4].pendingApprovals=[{id:"approval",threadId:"child4",commandActions:[],kind:"command",command:"npm test",availableDecisions:["decline"]}];
    fixture.threads=[parent,...children];
    fixture.activeThreadId=parent.id;
    const runs=[{id:"batch1",createdAt:1,status:"completed",anchorItemId:"compacted-tool",anchorTurnId:"a",tasks:tasks.slice(0,3)},
      {id:"batch3",createdAt:3,status:"running",anchorItemId:"c",tasks:tasks.slice(3)}];
    window.addBatch=()=>runs.push({id:"batch4",createdAt:4,status:"running",
      anchorItemId:"other-tool",anchorTurnId:"c",tasks:[{...tasks[5],part:"另一批验证"}]});
    window.cancelTask=()=>{runs[1].tasks=runs[1].tasks.filter(t=>t.threadId!=="child4")};
    window.cleoDesktop={
      request:async(method,params={})=>{
        if(method==="load_workspace")return structuredClone(fixture);
        if(method==="get_runtime_catalog")return {defaultProductivityProvider:"codex",productivityProviders:[]};
        if(method==="load_thread")return structuredClone(fixture.threads.find(t=>t.id===params.thread_id));
        if(method==="list_swarms")return params.thread_id===parent.id?structuredClone(runs):[];
        if(method==="get_pending_questions"||method==="get_local_skills")return [];
        if(method==="get_productivity_models")return {provider:params.provider,source:"sdk",models:[]};
        return null;
      }, onStreamEvent:()=>()=>{},confirmHealthy:async()=>{},setTheme:()=>{},
      getUpdateState:async()=>({phase:"unsupported",currentVersion:"1.0.1"}),onUpdateState:()=>()=>{},
    };
  },snapshot);
  await page.goto(server.resolvedUrls.local[0]);
  await page.locator("#inspector-tab-details").click();
  const panel = page.getByTestId("subtask-details");
  await panel.getByText("更新界面").waitFor();
  assert.deepEqual(await panel.locator(".task-entry strong").allTextContents(),
    ["安装脚本","更新界面","安装验证","登录接口","登录表单","回归测试"]);
  assert.equal(await panel.locator(".task-entry small svg").count(),6);
  assert.equal(await panel.getByText("等待审批").count(),1);
  assert.equal(await page.getByTestId("inspector").getByText("当前任务用量").count(),0);
  assert.equal(await page.locator(".header-actions .swarm-progress").count(),0);
  assert.equal(await page.locator(".composer-dock .swarm-bar-slot + .composer").count(),1);
  const bar = await page.locator(".swarm-progress").boundingBox();
  const composer = await page.getByTestId("composer").boundingBox();
  assert.ok(bar.height <= 36 && bar.y + bar.height <= composer.y && Math.abs(bar.width - composer.width) < 1);
  const summary = page.getByTestId("swarm-progress");
  const toggle = page.locator(".swarm-toggle");
  const list = page.locator(".swarm-progress .subtask-rows");
  assert.match(await summary.innerText(), /等待审批 · 更新界面/);
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await toggle.press("Enter");
  await list.waitFor();
  assert.equal(await toggle.getAttribute("aria-controls"), await list.getAttribute("id"));
  assert.deepEqual(await list.locator("strong").allTextContents(), ["更新界面", "安装脚本", "安装验证"]);
  assert.ok(await list.getByRole("button", { name: /安装验证/ }).isDisabled());
  assert.equal((await page.getByTestId("composer").boundingBox()).y, composer.y);
  await toggle.press("Escape");
  assert.equal(await list.count(), 0);
  assert.ok(await toggle.evaluate(el => document.activeElement === el));
  const positions = await page.locator("[data-row-id]").evaluateAll(nodes => nodes.map(n=>n.dataset.rowId));
  for (const [key,anchor,next] of [["batch1","a","b"],["batch3","c","d"]]) {
    const position=positions.indexOf("swarm-"+key);
    assert.ok(positions.indexOf(anchor)<position && position<positions.indexOf(next), JSON.stringify(positions));
  }
  assert.equal(await page.getByTestId("subtask-list").count(),2);
  await page.waitForTimeout(450);
  await page.screenshot({path:join(output,"cleo.png"),animations:"disabled"});
  await panel.locator("summary").last().click();
  assert.equal(await panel.locator(".task-entry:visible").count(),3);
  assert.ok(await panel.getByRole("button",{name:/安装验证/}).isDisabled());
  await page.evaluate(()=>{document.documentElement.dataset.theme="dark"});
  await page.screenshot({path:join(output,"cleo-dark.png"),animations:"disabled"});
  await page.evaluate(()=>window.addBatch());
  await panel.getByText("另一批验证").waitFor();
  assert.equal(await page.getByTestId("subtask-list").count(),2);
  assert.match(await page.getByTestId("swarm-progress").innerText(), /0\/4/);
  await toggle.click();
  await list.getByText("另一批验证").waitFor();
  await page.evaluate(()=>window.cancelTask());
  await panel.getByText("更新界面").waitFor({state:"detached"});
  assert.match(await page.getByTestId("swarm-progress").innerText(), /0\/3/);
  assert.equal(await page.getByTestId("swarm-task").filter({hasText:"更新界面"}).count(),0);
  assert.match(await summary.innerText(), /正在处理「安装脚本」/);
  assert.equal(await list.getByText("更新界面").count(), 0);
  await summary.click();
  assert.equal(await list.count(), 0);
  await panel.getByRole("button",{name:/安装脚本/}).click();
  await page.locator(".breadcrumb strong").filter({hasText:"安装脚本"}).waitFor();
  assert.deepEqual(errors,[]);
  console.log("PASS: turn placement, compact task groups, client icons, approval and navigation");
} finally {
  await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});
}
