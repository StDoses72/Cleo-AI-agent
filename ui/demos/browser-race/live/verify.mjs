import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {setTimeout as wait} from "node:timers/promises";

async function until(ready,what){
  for(let i=0;i<130;i++){if(await ready())return;await wait(100)}
  throw Error("Timed out: "+what);
}
export async function verify({thread,tab,browser,shell,inspect}){
  const local=code=>shell.executeJavaScript(code);
  const start=async()=>{
    await until(()=>local("!document.querySelector('#pick').disabled"),"page ready");
    await local("document.querySelector('#pick').click()");
    const wc=browser.overlayView.webContents;
    await until(()=>!wc.isLoading()&&wc.getURL().endsWith("overlay.html"),"picker overlay");
    await wait(180);
    return (type,x,y)=>wc.sendInputEvent({type,x:Math.round(x),y:Math.round(y),button:"left",clickCount:1});
  };
  const groups=()=>local("document.querySelectorAll('#groups details').length");
  await tab.initialLoad;
  for(const [i,url] of ["https://www.iana.org/help/example-domains","https://developer.mozilla.org/en-US/docs/Web/HTML"].entries()){
    if(i)await thread.navigate(tab.id,url);
    await until(()=>!tab.wc.isLoading(),"navigation");
    console.log("PAGE",tab.wc.getURL(),tab.wc.getTitle(),tab.error);
    assert.equal(tab.error,null);
    assert.equal(tab.wc.getURL(),url);
    assert.equal(await inspect("typeof window.lab"),"undefined");
    assert.equal(await inspect("document.querySelectorAll('[data-node]').length"),0);
    const {width,height}=thread.size;
    const mouse=await start();
    const top=await inspect("document.querySelector('h1')?.getBoundingClientRect().top");
    const startY=Math.max(3,Math.min(height-50,Math.round(top||0)-8));
    const bottom=Math.min(height-5,startY+280);
    mouse("mouseDown",4,startY);
    mouse("mouseMove",width-6,bottom);
    await wait(220);
    // Electron paints the host, web page and input shield in separate surfaces.
    if(i===0&&process.env.RACE_SHOT){
      const {x,y,width,height}=browser.viewport;
      const {width:w,height:h}=browser.window.getContentBounds();
      const shots=await Promise.all([shell,tab.wc,browser.overlayView.webContents].map(wc=>wc.capturePage()));
      const frame=shots.map((img,index)=>`<img style="position:absolute;left:${index?x:0}px;top:${index?y:0}px;width:${index?width:w}px;height:${index?height:h}px" src="${img.toDataURL()}">`).join("");
      await writeFile(process.env.RACE_SHOT,`<!doctype html><body style="margin:0;width:${w}px;height:${h}px">${frame}</body>`);
    }
    mouse("mouseUp",width-6,bottom);
    await until(async()=>await groups()===i+1,"single grouped drop");
    const tags=await local("[...document.querySelector('#groups details:last-child').querySelectorAll('code')].map(n=>n.textContent)");
    console.log("BOX",tags);
    assert(tags.length>=2 && tags.includes("h1"));
    assert.equal(tab.wc.getURL(),url);
  }
  const pos=await inspect(`(() => {
    for(const n of document.links){
      const {x,y,width,height}=n.getBoundingClientRect();
      const cx=x+width/2,cy=y+height/2;
      if(!n.innerText.trim()||n.closest("form"))continue;
      if(cx>0&&cy>0&&n.contains(document.elementFromPoint(cx,cy)))return [cx,cy];
    }
  })()`);
  assert(pos);
  const url=tab.wc.getURL();
  const mouse=await start();
  mouse("mouseDown",...pos);mouse("mouseUp",...pos);
  await until(async()=>await groups()===3,"link picked");
  await wait(200);
  assert.equal(tab.wc.getURL(),url);
  assert.equal(await local("document.querySelector('#groups details:last-child code').textContent"),"a");
  await local("document.querySelector('#send').click()");
  assert.equal(await local("document.querySelectorAll('#feed details').length"),3);
  console.log("PASS · 2 live HTTPS sites, 2 groups, 1 link without navigation, local send");
}
