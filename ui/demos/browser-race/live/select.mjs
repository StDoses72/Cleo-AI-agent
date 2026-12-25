// Runs only inside the tab's isolated world. No selectors or scripts supplied by the site.
export function collect(box,finish,zoom) {
  const skip="input,textarea,select,option,[contenteditable]:not([contenteditable=false]),[role=textbox],form,[aria-hidden=true],iframe,canvas,video,audio,object,embed,script,style,noscript,[hidden]";
  const semantic="h1,h2,h3,h4,h5,h6,p,a,button,summary,li,dt,dd,pre,blockquote,figure,img,figcaption,th,td,label,[role=button],[role=link],[role=heading]";
  const results=[];
  const safe=el=>el && !el.closest(skip) && !el.querySelector(skip) && el!==document.body && el!==document.documentElement;
  const bounds=el=>{
    const r=el.getBoundingClientRect();
    const x=Math.max(0,r.left),y=Math.max(0,r.top);
    return {x:x*zoom,y:y*zoom,w:(Math.min(innerWidth,r.right)-x)*zoom,h:(Math.min(innerHeight,r.bottom)-y)*zoom};
  };
  function sample(el,r){
    if(!finish)return results.push(r);
    // Never read input values, cookies, document HTML or page URLs here.
    const text=(el.innerText||el.getAttribute("aria-label")||el.getAttribute("alt")||"")
      .replace(/\s+/g," ").trim().slice(0,160)
      .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,"[隐藏邮箱]")
      .replace(/\b[A-Za-z0-9_-]{28,}\b/g,"[隐藏长标识]");
    results.push({...r,tag:el.localName.slice(0,30),text});
  }
  if(!box.group){
    const at=document.elementFromPoint(box.x/zoom,box.y/zoom);
    if(!at||at.closest(skip))return [];
    const el=at.closest('button,a,[role=button],[role=link]')||at.closest(semantic)||at;
    if(safe(el))sample(el,bounds(el));
    return results;
  }
  // Limit the proof of concept to visible top-level HTML content. Avoid selecting
  // an enclosing list item as well as its text or link when both are in range.
  let seen=0;
  const picked=[];
  for(const el of document.querySelectorAll(semantic)){
    if(++seen>6000||picked.length>=100)break;
    const r=bounds(el);
    if(r.w<2||r.h<2)continue;
    const x=r.x+r.w/2,y=r.y+r.h/2;
    const left=Math.max(box.x,r.x),top=Math.max(box.y,r.y);
    const dx=Math.min(box.x+box.w,r.x+r.w)-left,dy=Math.min(box.y+box.h,r.y+r.h)-top;
    if(dx<=0||dy<=0)continue;
    const center=x>=box.x-1&&x<=box.x+box.w+1&&y>=box.y-1&&y<=box.y+box.h+1;
    if(!center&&dx*dy<r.w*r.h*.5)continue;
    if(!safe(el)||!el.contains(document.elementFromPoint((left+dx/2)/zoom,(top+dy/2)/zoom)))continue;
    picked.push({el,r});
  }
  for(const {el,r} of picked){
    if(picked.some(other=>other.el!==el&&el.contains(other.el)))continue;
    sample(el,r);
    if(results.length===20)break;
  }
  return results;
}
