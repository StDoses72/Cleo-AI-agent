// 分屏拖动冒烟：node demos/tab-workspace/drag.smoke.mjs [--headed]
// 可选环境变量 SMOKE_URL 覆盖入口，默认打开同目录 index.html#split（file://）。
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'

const TABS=['preview-0','preview-1','web-1','web-2']
const TIMEOUT=5000
const entry=process.env.SMOKE_URL||new URL('./index.html#split',import.meta.url).href

const browser=await chromium.launch({headless:!process.argv.includes('--headed')})
const context=await browser.newContext({viewport:{width:1440,height:900},offline:true})
const page=await context.newPage()
page.setDefaultTimeout(TIMEOUT)
const errors=[]
page.on('pageerror',e=>errors.push(e.message))

const tab=id=>page.locator(`.session-scroll [data-tab-id="${id}"]`)
const pane=slot=>page.locator(`[data-pane-slot="${slot}"]:visible`)

async function box(locator,name){
  const r=await locator.boundingBox()
  assert(r&&r.width>0&&r.height>0,`${name} 没有可见尺寸`)
  return r
}

// 每侧可见容器的 data-showing；正常时两侧各恰好一个。
const showing=()=>page.evaluate(()=>{
  const read=slot=>[...document.querySelectorAll(`[data-pane-slot="${slot}"]`)]
    .filter(el=>el.checkVisibility({visibilityProperty:true})&&el.getBoundingClientRect().width>0)
    .map(el=>el.dataset.showing)
  return {left:read('left'),right:read('right')}
})

async function expectState(left,right){
  const want=JSON.stringify({left:[left],right:[right]})
  const deadline=Date.now()+TIMEOUT
  let got
  do{
    got=JSON.stringify(await showing())
    if(got===want)break
    await page.waitForTimeout(50)
  }while(Date.now()<deadline)
  assert.equal(got,want,'左右内容不符')
  // 稍等再读一次，防止切换后又被别的 effect 改回去。
  await page.waitForTimeout(150)
  assert.equal(JSON.stringify(await showing()),want,'切换后内容又变了')

  const l=await box(pane('left'),'左栏'),r=await box(pane('right'),'右栏')
  assert(l.width>200&&r.width>200,'某一栏过窄')
  assert(l.x+l.width<=r.x+2,'左右两栏重叠或顺序颠倒')

  const rows=[]
  for(const id of TABS){
    assert.equal(await tab(id).count(),1,`标签 ${id} 应恰好有一个`)
    assert(await tab(id).isVisible(),`标签 ${id} 不可见`)
    const b=await box(tab(id),`标签 ${id}`)
    rows.push(b.y+b.height/2)
  }
  assert(Math.max(...rows)-Math.min(...rows)<4,'四个标签不在同一行')

  const graph=page.locator('#inspector-tab-graph')
  assert.equal(await graph.count(),1,'Git Graph 标签应恰好有一个')
  assert(await graph.isVisible(),'Git Graph 标签不可见')
  assert.equal(await page.locator('.session-deck #inspector-tab-graph').count(),0,'Git Graph 不应进入工作区')
  const g=await box(graph,'Git Graph 标签')
  assert(g.x>=r.x+r.width-2,'Git Graph 不在右侧边栏')
  assert.deepEqual(errors,[],'页面有未捕获异常')
}

async function dragTo(id,slot){
  await tab(id).scrollIntoViewIfNeeded()
  const from=await box(tab(id),`标签 ${id}`)
  // 抓标签左侧，避开右端的固定和关闭按钮。
  const x=from.x+Math.min(24,from.width*.3),y=from.y+from.height/2
  await page.mouse.move(x,y)
  await page.mouse.down()
  try{
    await page.mouse.move(x+4,y+4)
    await page.mouse.move(x+12,y+12,{steps:4})
    // 拖动开始后再量目标，允许此时出现投放层或布局微调。
    const to=await box(pane(slot),`${slot} 内容区`)
    const cx=to.x+to.width/2,cy=to.y+to.height/2
    await page.mouse.move(cx,cy,{steps:15})
    await page.waitForTimeout(80)
    await page.mouse.move(cx+1,cy+1)
  }finally{
    await page.mouse.up()
  }
}

// [说明, 拖动的标签, 目标栏, 期望左, 期望右]；每步从上一步的结果开始。
const steps=[
  ['右侧 web-2 替换 web-1','web-2','right','preview-0','web-2'],
  ['左侧 preview-1 替换 preview-0','preview-1','left','preview-1','web-2'],
  ['两个网页','web-1','left','web-1','web-2'],
  ['两个网页左右互换','web-2','left','web-2','web-1'],
  ['网页换回 session','preview-0','left','preview-0','web-1'],
  ['session 与网页左右互换','web-1','left','web-1','preview-0'],
  ['两个 session','preview-1','left','preview-1','preview-0'],
  ['两个 session 左右互换','preview-1','right','preview-0','preview-1'],
]

let current='初始状态'
try{
  await page.goto(entry)
  await tab('preview-0').waitFor()
  await expectState('preview-0','web-1')
  console.log('✓ '+current)
  const composer=page.getByTestId('composer-input').first()
  await composer.fill('Session A 的草稿')
  const webA=page.frameLocator('[data-web-id="web-1"]')
  const save=webA.locator('[data-k="mist-fav"]')
  await save.click()
  assert.equal(await save.getAttribute('aria-pressed'),'true')
  const scroll=await webA.locator('.pane').evaluate(el=>{el.scrollTop=84;return el.scrollTop})
  for(const [name,id,slot,left,right] of steps){
    current=name
    await dragTo(id,slot)
    await expectState(left,right)
    if(left==='preview-0')assert.equal(await composer.inputValue(),'Session A 的草稿')
    if(left==='web-1'||right==='web-1'){
      assert.equal(await save.getAttribute('aria-pressed'),'true')
      assert.equal(await webA.locator('.pane').evaluate(el=>el.scrollTop),scroll)
    }
    console.log('✓ '+name)
  }
  console.log(`通过：${steps.length} 次拖动`)
  current='关闭后台会话时保留双网页'
  await dragTo('web-2','right')
  await dragTo('web-1','left')
  await expectState('web-1','web-2')
  await tab('preview-0').locator('[aria-label^="关闭"]').click()
  await page.waitForTimeout(360)
  assert.deepEqual(await showing(),{left:['web-1'],right:['web-2']})
  console.log('✓ '+current)
}catch(error){
  process.exitCode=1
  console.error('✗ '+current+'\n'+(error.stack||error))
  if(errors.length)console.error('页面异常：\n'+errors.join('\n'))
  const shot=join(tmpdir(),'tab-workspace-drag-failure.png')
  if(await page.screenshot({path:shot}).then(()=>true,()=>false))console.error('截图：'+shot)
}finally{
  await browser.close()
}
