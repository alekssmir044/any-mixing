// Fresh browser profile and local test signals only. No models required.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {launch,base} from './chrome.mjs'

const {page,finish,snapshot}=await launch('mixer')
const desk=()=>page.evaluate(()=>window.__ANY_MIX__.getState())
const levels=async()=>{
  const {decks:{A,B},master}=await desk()
  return [A.volume,B.volume,master]
}
const press=key=>page.keyboard.press(key)
let failed=true
try {
  await page.goto(base)
  await page.waitForSelector('.library-empty button')
  await page.locator('#folderInput').setInputFiles(resolve('qa'))
  await page.waitForFunction(()=>{
    const {A,B}=window.__ANY_MIX__.getState().decks
    return A.hasBuffer && B.hasBuffer
  })
  assert.equal((await desk()).tracks.length,3)
  const [a,b,master]=await levels()
  assert.equal(await page.locator('#swapBtn').count(),0)
  await page.focus('#mixer')
  await press('ArrowLeft')
  assert.deepEqual(await levels(),[a-5,b,master])
  await press('ArrowDown')
  assert.deepEqual(await levels(),[a-5,b-5,master])
  await press('ArrowRight')
  assert.deepEqual(await levels(),[a,b-5,master])
  await press('ArrowUp')
  assert.deepEqual(await levels(),[a,b,master])

  // Browsers need not deliver native auto-repeat for both held keys.
  await page.keyboard.down('ArrowLeft')
  await page.keyboard.down('ArrowDown')
  await page.waitForFunction(([a,b])=>{
    const {A,B}=window.__ANY_MIX__.getState().decks
    return A.volume<=a-10 && B.volume<=b-10
  },[a,b])
  await page.keyboard.up('ArrowLeft')
  const [heldA,heldB]=await levels()
  await page.waitForFunction(b=>window.__ANY_MIX__.getState().decks.B.volume<b,heldB)
  await page.keyboard.up('ArrowDown')
  const [releasedA,releasedB]=await levels()
  assert.equal(heldA,releasedA)
  for(let n=releasedA;n<a;n+=5) await press('ArrowRight')
  for(let n=releasedB;n<b;n+=5) await press('ArrowUp')
  assert.deepEqual(await levels(),[a,b,master])
  const arrows=['ArrowLeft','ArrowUp','ArrowRight','ArrowDown']
  for(const key of arrows) await page.keyboard.down(key)
  await page.waitForTimeout(480)
  for(const key of arrows) await page.keyboard.up(key)
  assert.deepEqual(await levels(),[a,b,master])
  const fields = await page.locator('#trackURL').count() ? ['#trackURL','#trackSearch'] : ['#trackSearch']
  for (const selector of fields) {
    await page.focus(selector)
    await press('ArrowLeft')
    await press('ArrowUp')
    assert.deepEqual(await levels(),[a,b,master])
  }
  await page.focus('#deckA [data-control=volume]')
  await press('ArrowDown')
  assert.deepEqual(await levels(),[a-5,b,master])
  await page.click('#deckA [data-control=volume]',{position:{x:50,y:10}})
  const adjusted=await levels()
  await page.click('#deckB .overview-stage')
  const cue=(await desk()).decks.B.position
  await press('ArrowLeft')
  assert((await desk()).decks.B.position<cue)
  assert.deepEqual(await levels(),adjusted)
  await page.keyboard.press('Space')
  const idle=await desk()
  assert(!idle.decks.A.playing && !idle.decks.B.playing)
  await page.keyboard.press('1')
  assert((await desk()).decks.A.playing)
  await page.keyboard.press('Space')
  const unchanged=await desk()
  assert(unchanged.decks.A.playing && !unchanged.decks.B.playing)
  await press('1')
  assert(!(await desk()).decks.A.playing)
  await page.focus('#mixer')
  for (const key of ['1','2','ArrowLeft','ArrowUp']) await page.keyboard.down(key)
  const together=await desk()
  assert(together.decks.A.playing && together.decks.B.playing)
  assert.deepEqual(await levels(),[adjusted[0]-5,b+5,master])
  for (const key of ['ArrowUp','ArrowLeft','1','2']) await page.keyboard.up(key)
  await press('ArrowRight')
  await press('ArrowDown')
  await page.click('#deckKeyA')
  const before=await desk()
  assert(!before.decks.A.playing && before.decks.B.playing)
  await press('Enter')
  const parallel=await desk()
  assert(parallel.decks.A.playing && parallel.decks.B.playing)
  await press('Escape')
  const stopped=await desk()
  assert(!stopped.decks.A.playing && !stopped.decks.B.playing)
  assert.deepEqual(await levels(),adjusted)
  await snapshot('desktop')
  await page.setViewportSize({width:390,height:844})
  await snapshot('mobile')

  // Two fingers on the transport may never generate native click events.
  const touch=await page.context().newCDPSession(page)
  await touch.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:2})
  const touchPoints=await page.locator('.deck-key').evaluateAll(buttons=>buttons.map((button,id)=>{
    const {x,y,width,height}=button.getBoundingClientRect()
    return {id,x:x+width/2,y:y+height/2}
  }))
  await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints})
  await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
  const mobile=await desk()
  assert(mobile.decks.A.playing && mobile.decks.B.playing)
  await touch.send('Emulation.setTouchEmulationEnabled',{enabled:false})
  await touch.detach()
  await page.click('#panicBtn')
  const silent=await desk()
  assert(!silent.decks.A.playing && !silent.decks.B.playing)
  failed=false
} finally {
  await finish(failed)
}
console.log('PASS mixer, simultaneous keys and touch, volume, focus, transport, parallel playback and deck settings')
