// Trusted Cleo overlay. The foreign page never receives a picker click or an IPC bridge.
const {ipcRenderer}=require("electron");
window.addEventListener("DOMContentLoaded",()=>{
  let start=null,latest=null,token=0,waiting=false;
  const area=document.querySelector("#area"),matches=document.querySelector("#matches"),count=document.querySelector("#count");
  const pos=(e,r)=>Object.assign(e.style,{left:r.x+"px",top:r.y+"px",width:r.w+"px",height:r.h+"px"});
  function reset(){
    start=latest=null;
    token++;
    matches.replaceChildren();
    area.hidden=count.hidden=true;
  }
  ipcRenderer.on("race:reset",reset);
  async function preview(){
    if(waiting||!latest)return;
    const r=latest,seq=token;
    latest=null;
    waiting=true;
    const rects=await ipcRenderer.invoke("race:box",r,false).catch(()=>[]);
    waiting=false;
    if(seq===token){
      matches.replaceChildren(...rects.map(box=>{
        const el=document.createElement("div");
        el.className="hit";
        pos(el,box);
        return el;
      }));
      count.hidden=!r.group;
      count.textContent=rects.length+" 项 · 一组";
      count.style.left=Math.min(innerWidth-90,r.x+r.w+6)+"px";
      count.style.top=Math.min(innerHeight-32,r.y+r.h+8)+"px";
    }
    if(latest)requestAnimationFrame(preview);
  }
  function selection(e){
    const x=e.clientX,y=e.clientY;
    if(!start||Math.hypot(start.x-x,start.y-y)<5)return {x,y,w:0,h:0,group:false};
    return {x:Math.min(start.x,x),y:Math.min(start.y,y),w:Math.abs(x-start.x),h:Math.abs(y-start.y),group:true};
  }
  window.addEventListener("pointerdown",e=>{
    if(e.button!==0||!e.isPrimary)return;
    start={x:e.clientX,y:e.clientY};
    document.body.setPointerCapture(e.pointerId);
  });
  window.addEventListener("pointermove",e=>{
    if(!e.isPrimary)return;
    latest=selection(e);
    area.hidden=!latest.group;
    if(latest.group)pos(area,latest);
    requestAnimationFrame(preview);
  });
  window.addEventListener("pointerup",async e=>{
    if(!start||!e.isPrimary||e.button!==0)return;
    const result=selection(e);
    reset();
    await ipcRenderer.invoke("race:box",result,true);
  });
  window.addEventListener("pointercancel",reset);
  window.addEventListener("blur",reset);
  window.addEventListener("keydown",e=>{if(e.key==="Escape")ipcRenderer.send("race:cancel")});
});
