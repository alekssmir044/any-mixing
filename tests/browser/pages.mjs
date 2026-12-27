// Test the actual static build under its subpath, with no external media.
import assert from 'node:assert/strict'
import {launch,base} from './chrome.mjs'
import {clicks} from './clicks.mjs'

const fixtureOrigin='https://audio.example.invalid'
const {ctx,page,finish,snapshot}=await launch('pages',{fixtureOrigin})
let failed=true
try {
  const site=new URL(base)
  const response=await page.goto(base,{timeout:85000})
  assert.equal(response.status(),200)
  await page.waitForSelector('.library-empty button')
  assert.equal(await page.locator('#startup').count(),0)
  assert.equal(await page.locator('#trackURL').getAttribute('type'),'url')
  assert(await page.locator('#localOnly').isVisible())
  assert.equal(await page.innerText('#localOnly'),'Загрузка трека через yt-dlp работает только локально.')
  assert.equal(await page.innerText('#linkSubmit'),'Добавить')
  await page.waitForFunction(()=>navigator.serviceWorker.controller,null,{timeout:85000})
  assert.equal(await page.evaluate(()=>navigator.serviceWorker.controller.scriptURL),new URL('sw.js',base).href)
  const paths=await page.evaluate(async()=>{
    const app=(await caches.keys()).find(k=>k.startsWith('any-mixing-shell-'))
    return (await (await caches.open(app)).keys()).map(r=>new URL(r.url).pathname)
  })
  for(const name of ['index.html','bpm-worker.js','stretch-worklet.js','icon.svg'])assert(paths.includes(site.pathname+name))
  assert(paths.every(path=>path.startsWith(site.pathname)))
  assert(paths.some(path=>path.endsWith('.wasm')))
  await snapshot('start')

  // Mock only a synthetic WAV on a CORS-enabled domain. The production
  // download, MP3 worker, blob download and decoder run in the browser.
  await page.route(fixtureOrigin+'/**',async route=>{
    const request=route.request()
    assert.equal(request.method(),'GET')
    assert(!request.headers()['referer'] && !request.headers()['cookie'])
    const html=request.url().endsWith('/page')
    await route.fulfill({
      headers:{'Access-Control-Allow-Origin':'*','Content-Type':html?'text/html':'audio/wav'},
      body:html?'<html></html>':clicks(120)
    })
  })
  const input=page.locator('#trackURL')
  await input.fill(fixtureOrigin+'/page')
  await input.press('Enter')
  await page.waitForSelector('#trackURL[aria-invalid=true]')
  assert.match(await page.innerText('#linkNote'),/аудиофайл/)
  assert(await input.evaluate(el=>document.activeElement===el))
  await input.fill(fixtureOrigin+'/Pulse.wav')
  const [download]=await Promise.all([page.waitForEvent('download'),input.press('Enter')])
  assert.equal(download.suggestedFilename(),'Pulse.mp3')
  await page.waitForFunction(()=>Math.abs(window.__ANY_MIX__.getState().tracks[0]?.bpm-120)<1)
  await page.locator('#deckA [data-mode="2"]').click()
  await page.locator('#deckA [data-control=tempo]').press('End')
  await page.click('#deckKeyA')
  await page.waitForFunction(()=>window.__ANY_MIX__.getState().decks.A.activeEngine==='stretch')
  await page.click('#panicBtn')

  await ctx.setOffline(true)
  const reload=await page.reload()
  assert(reload.fromServiceWorker())
  await page.locator('#filesInput').setInputFiles([96,128].map(bpm=>({
    name:'Pulse '+bpm+'.wav',mimeType:'audio/wav',buffer:clicks(bpm)
  })))
  await page.waitForFunction(()=>window.__ANY_MIX__.getState().tracks.filter(t=>t.bpm).length===2)
  await page.click('#dropBtn')
  await page.waitForFunction(()=>Object.values(window.__ANY_MIX__.getState().decks).every(deck=>deck.playing && deck.position>0))
  await page.click('#panicBtn')
  await snapshot('offline')
  failed=false
} finally {
  await ctx.setOffline(false)
  await finish(failed)
}
console.log('PASS scoped offline mixer, direct web import, MP3 conversion, BPM, key lock and offline dual playback')
