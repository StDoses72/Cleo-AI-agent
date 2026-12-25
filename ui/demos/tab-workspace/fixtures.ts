import { snapshot } from "../../src/services/mockData";
import type { Project, Thread } from "../../src/types";
import type { Tabs } from "../../src/session-tabs";

export type Workspace = Project & { badge:string };
export const scenarios = [
  ["split","分屏替换"],
  ["everyday","日常"],
  ["sessions","Session 过多"],
  ["groups","组合过多"],
  ["mixed","混合过多"]
] as const;
export const mode = scenarios.find(([key])=>location.hash==="#"+key)?.[0]??"split";
const cases=[
  ["Cleo-AI-agent","Main","main","看看刚刚新开的issue"],
  ["Cleo-AI-agent","PR #317","feat/element-picker","网页元素引用"],
  ["Folio","Worktree","fix/bookmarks","检查收藏按钮"],
  ["Orbit Notes","Main","main","整理笔记目录"],
  ["Cleo-AI-agent","Worktree","feat/session-tabs","优化标签分组"],
  ["Atlas","PR #86","fix/keyboard","键盘导航"],
  ["Folio","Main","main","调整作品集封面"],
  ["Cleo Desktop","PR #42","feat/browser","共享浏览器"],
  ["Signal","Main","main","核对通知状态"],
  ["Cleo-AI-agent","PR #315","feat/git-graph","提交图轨道样式"],
  ["Paper Trail","Worktree","perf/search","搜索性能"],
  ["Aperture","Main","main","照片导出"],
  ["Studio","PR #128","feat/theme","深色模式"],
  ["Beacon","Worktree","fix/sync","多设备同步"],
  ["Bookcase","Main","main","离线阅读"],
  ["Lumen","PR #24","fix/drag","拖动手势"],
];
const titles=["看看刚刚新开的issue","调整 Git Graph 的分支图例","浏览器标签拖放","验证消息发送队列","对话切换的响应速度","恢复上次关闭的页面","修复分屏宽度","支持框选成组","处理会话归档","用 Claude 对比前端布局","任务列表搜索","统一预览入口","测试工作树切换","提交历史分页","检查页面交接状态","快捷键冲突","定位加载闪烁","确认变更文件","收藏夹按钮的无障碍状态","长标题截断","优化左右分栏","处理空仓库","修复图标间距","确认安装包"];
const groupCount={split:1,everyday:3,sessions:1,groups:16,mixed:10}[mode];
export const projects: Workspace[]=cases.slice(0,groupCount).map(([name,badge,branch],i)=>({
  id:'p'+i,name,badge,branch,space:"productivity",accent:["#87b7e7","#b7a4e9","#86cfae"][i%3],
  path:'/Projects/'+name+(i && (badge!=="Main")?'/.cleo/worktrees/'+branch.replace('/','-'):''),
  removable:true,dirtyFiles:i===0?3:0,
}));
export const badgeFor=(p?:Project|null)=>(p as Workspace)?.badge || "Main";
const first=snapshot.threads[0];
let sequence=0;
const threads:Thread[]=projects.flatMap((p,i)=>{
  const size=mode==="split"?2:mode==="sessions"?24:mode==="mixed"?3:1;
  return Array.from({length:size},(_,j)=>{
    const n=sequence++,id="preview-"+n;
    const title=mode==='split'?(j?'Session B · 收藏夹':'Session A · 首页'):mode==='sessions'?titles[j]:!j?cases[i][3]:titles[(2*i+j)%titles.length];
    const request=mode==='split'?(j?'帮我检查收藏夹里的条目。':'帮我检查一下 Folio 首页的收藏按钮。'):n===0?'帮我打开 Folio，看看收藏按钮点完以后，收藏夹里的数量有没有同步。':`帮我看一下「${title}」，先确认一下现在的表现。`;
    const answer=mode==='split'?(j?'可以把网页 B 拖到右边，对照收藏夹里的作品和数量。':'我已打开 **Folio 首页**。把顶部的 **网页 B** 拖到右侧，就能保留这段对话，直接查看收藏夹。'):n===0?'我会在 **Cleo-AI-agent** 这组里打开 Folio，点一次收藏，核对收藏夹里的数量，再还原现场。\n\n你可以在网页底部接管，也可以把网页标签拖到其他项目。':`我会在 **${p.name}** 的 \`${p.branch}\` 上检查「${title}」。`;
    return {id,projectId:p.id,title,space:'productivity',status:"idle",summary:title,
      updatedAt:n===0?"刚刚":n<10?n*4+" 分钟前":Math.ceil(n/4)+" 小时前",
      lastQueryAt:Date.now()-n*220000,
      runtime:{...first.runtime!,model:"gpt-6.3-astra",effort:"high"},
      usage:{used:4892,limit:128000,input:3688,output:1204},
      changes:mode!=="split"&&i===0?first.changes.slice(0,3):[],
      items:[
        {id:id+'-user',type:"message",role:"user",time:"16:38",content:request},
        {id:id+'-assistant',type:"message",role:"assistant",time:"16:39",content:answer}
      ]
    } as Thread;
  })
});
export function seed(){
  snapshot.projects=projects;
  snapshot.threads=threads;
  snapshot.activeThreadId=threads[0].id;
}
export function initialLayout():Tabs{
  return {focus:0,pinned:[],draftProject:projects[0].id,panes:[{
    selected:threads[0].id,ids:threads.map(t=>t.id),
    folded:projects.filter((p,i)=>i>0).map(p=>p.id),
  }]};
}
export type WebTab={id:string;group:string|null;url:string;title:string;phase:"idle"|"running"|"paused"|"done";step:string;visited?:boolean;owner?:string};
export const starter=(n:number,group:string|null,url=""):WebTab=>({
  id:"web-"+n,group,url,title:url.endsWith('/saved')?'Folio 收藏':url?'Folio':'新标签页',phase:"idle",step:""
});
export function initialWeb():WebTab[]{
  if(mode==='split')return [{...starter(1,null,'folio.local'),visited:true},starter(2,null,'folio.local/saved')];
  if(mode==='everyday')return [starter(1,null,"folio.local")];
  if(mode!=='mixed')return [];
  const works=[["mist","雾中山脊"],["dune","日落沙丘"],["tide","无人海湾"],["arch","午后拱廊"],["night","夜行北岭"],["field","春田"]]
  const article=(id:number,g:string|null,i:number)=>{
    const [key,title]=works[i%works.length]
    return {...starter(id,g,"folio.local/work/"+key),title}
  }
  return [...projects.flatMap((p,i)=>[starter(2*i+1,p.id,"folio.local"),article(2*i+2,p.id,i)]),
    starter(21,null,"folio.local"),article(22,null,3),starter(23,null)];
}
