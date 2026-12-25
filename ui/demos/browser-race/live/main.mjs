// Standalone browser experiment. Run from ui with node_modules/.bin/electron demos/browser-race/live/main.mjs
import electron from "electron";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {CleoBrowser} from "../../../electron/computer/browser.mjs";
import {collect} from "./select.mjs";

const {app,BrowserWindow,ipcMain}=electron;
const here=fileURLToPath(new URL(".",import.meta.url));
const scratch=mkdtempSync(join(tmpdir(),"cleo-external-test-"));
app.setPath("userData",scratch);
app.once("quit",()=>{try{rmSync(scratch,{recursive:true,force:true})}catch{}});
const check=process.argv.includes("--check");
async function run(){
  const win=new BrowserWindow({show:false,width:1170,height:755,minWidth:810,minHeight:530,
    ...(check?{x:-4000,y:10}:{}),backgroundColor:"#141416",
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,preload:join(here,"shell.cjs")}});
  const shell=win.webContents;
  shell.setWindowOpenHandler(()=>({action:"deny"}));
  shell.on("will-navigate",e=>e.preventDefault());
  const browser=new CleoBrowser({electron,partition:"race-fresh",downloadsDir:scratch,
    overlay:{html:join(here,"overlay.html"),preload:join(here,"layer.cjs")}});
  browser.attachWindow(win);
  browser.setForeground("trial");
  const thread=browser.forThread("trial");
  const session=browser.session(browser.foreground());
  session.prependListener("will-download",event=>event.preventDefault());
  let picking=false,version=0,tab=null;
  function post(data){if(!shell.isDestroyed())shell.send("race:update",data)}
  function update(note){
    if(!tab||tab.wc.isDestroyed())return;
    const {canGoBack,url,error,loading}=thread.tabState(tab);
    const ready=!error&&!loading&&url.startsWith("https://");
    post({canGoBack,url,ready,picking,note:note??(error?error.description:loading?"加载中…":picking?"点选或拖框 · Esc 取消":ready?"":"只支持 HTTPS 页面")});
  }
  function toggle(on,note){
    version++;
    picking=on;
    browser.setAgentOverlay(on);
    const overlay=browser.overlayView?.webContents;
    if(overlay&&!overlay.isDestroyed()){
      overlay.send("race:reset");
      if(on)overlay.focus();
    }
    update(note);
  }
  ipcMain.on("race:action",async(e,action,value)=>{
    if(e.sender!==shell)return;
    if(action==="bounds"){
      browser.setViewport(value);
      if(picking)toggle(false);
      return;
    }
    if(!tab)return;
    try{
      if(action==="pick"){
        if(picking)return toggle(false);
        if(!tab.wc.isLoading()&&tab.wc.getURL().startsWith("https://")&&!tab.error)toggle(true);
        return;
      }
      toggle(false);
      if(action==="open"){
        const raw=String(value).trim();
        const dest=new URL(/^[a-z]+:/i.test(raw)?raw:"https://"+raw);
        if(dest.protocol!=="https:"||dest.username||dest.password)throw new Error();
        await thread.navigate(tab.id,dest.href);
      }else if(action==="back"||action==="reload")await thread.history(tab.id,action);
    }catch{update("请输入有效的 HTTPS 网址")}
  });
  ipcMain.on("race:cancel",e=>{if(browser.isOverlay(e.sender))toggle(false)});
  const inspect=code=>tab.wc.executeJavaScriptInIsolatedWorld(1107,[{code}]);
  ipcMain.handle("race:box",async(e,rect,finish)=>{
    if(!picking||!browser.isOverlay(e.sender)||!tab||tab.wc.isDestroyed())return [];
    if(![rect.x,rect.y,rect.w,rect.h].every(Number.isFinite))return [];
    const captured=version,url=tab.wc.getURL();
    try{
      const items=await inspect(`(${collect.toString()})(${JSON.stringify(rect)},${Boolean(finish)},${tab.wc.getZoomFactor()})`);
      if(captured!==version||tab.wc.getURL()!==url)return [];
      if(!finish)return items;
      if(!items.length){update("没有选到可引用的内容，请重新框选");return []}
      toggle(false);
      post({group:rect.group,host:new URL(url).host,items,note:"已添加 "+items.length+" 项"});
    }catch{if(captured===version)toggle(false,"网页发生变化，请重新选取")}
    return [];
  });
  await win.loadFile(join(here,"index.html"));
  if(check)win.showInactive();else win.show();
  tab=thread.createTab({url:"https://www.iana.org/help/example-domains"});
  tab.wc.setWindowOpenHandler(()=>({action:"deny"}));
  tab.wc.on("did-start-navigation",(_e,_url,_inPlace,main)=>{if(main)toggle(false)});
  tab.wc.on("did-navigate-in-page",()=>toggle(false));
  for(const name of ["did-start-loading","did-stop-loading","did-fail-load"])tab.wc.on(name,()=>update());
  win.once("close",()=>{void browser.shutdown().finally(()=>app.quit())});
  update();
  if(check){
    try{
      const {verify}=await import("./verify.mjs");
      await verify({thread,tab,browser,shell,inspect});
    }finally{await browser.shutdown()}
    app.quit();
  }
}
app.whenReady().then(run).catch(error=>{console.error(error);app.exit(1)});

