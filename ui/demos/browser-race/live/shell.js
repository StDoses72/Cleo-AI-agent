const $=id=>document.getElementById(id);
let seq=0;
function renderGroup({host,group,items}){
  const el=document.createElement("details"),title=document.createElement("summary");
  title.textContent=(group?"组合 "+(++seq):"单选")+" · "+items.length+" 项";
  title.title=host;
  const remove=document.createElement("button");
  remove.textContent="×";
  remove.setAttribute("aria-label","移除");
  remove.onclick=e=>{e.preventDefault();el.remove();update()};
  title.append(remove);
  el.append(title);
  const source=document.createElement("small");
  source.textContent=host;
  el.append(source);
  for(const item of items){
    const row=document.createElement("div"),tag=document.createElement("code"),content=document.createElement("span");
    row.className="row";
    tag.textContent=item.tag;
    content.textContent=item.text||Math.round(item.w)+" × "+Math.round(item.h);
    row.append(tag,content);el.append(row);
  }
  el.open=true;
  $("groups").append(el);update();
}
function update(){$("send").disabled=!$("groups").childElementCount}
$("send").onclick=()=>{
  for(const group of [...$("groups").children]){
    group.querySelector("button").remove();
    group.open=false;
    $("feed").append(group);
  }
  $("feed").scrollTop=$("feed").scrollHeight;update();
};
document.querySelector("form").onsubmit=e=>{e.preventDefault();lab.action("open",$("url").value);$("url").blur()};
for(const b of document.querySelectorAll("[data-url]"))b.onclick=()=>lab.action("open",b.dataset.url);
for(const action of ["back","reload","pick"])$(action).onclick=()=>lab.action(action);
window.addEventListener("keydown",e=>{if(e.key==="Escape")lab.action("cancel")});
lab.listen(state=>{
  if(state.items)renderGroup(state);
  if(state.url&&document.activeElement!==$("url"))$("url").value=state.url;
  if(state.note!==undefined)$("note").textContent=state.note;
  if(state.picking!==undefined){
    $("pick").textContent=state.picking?"取消":"选取";
    $("pick").setAttribute("aria-pressed",String(state.picking));
    $("pick").disabled=!state.ready;
    $("back").disabled=!state.canGoBack;
  }
});
new ResizeObserver(()=>{
  const {x,y,width,height}=$("viewport").getBoundingClientRect();
  lab.action("bounds",{x,y,width,height});
}).observe($("viewport"));
