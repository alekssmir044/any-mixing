// Test the actual static build under its subpath, with no external media.
import assert from 'node:assert/strict'
import {launch,base} from './chrome.mjs'
import {clicks} from './clicks.mjs'

const {ctx,page,finish,snapshot}=await launch('pages')
async function checkLibrary() {
  assert.equal(await page.locator('#trackLinkForm, input[type=url], #tabActions, #tabStart, #openYouTube').count(),0)
  assert(await page.locator('#localOnly').isVisible())
  assert.equal(await page.innerText('#localOnly'),'Загрузка трека через yt-dlp работает только локально.')
  assert.equal(await page.locator('#localOnly span').evaluate(el=>el.getClientRects().length),1)
  assert(await page.locator('#filesPickBtn').isVisible())
  assert(await page.locator('[data-action="pick-folder"]:visible').count())
}
let failed=true
try {
  const site=new URL(base)
  const response=await page.goto(base,{timeout:85000})
  assert.equal(response.status(),200)
  await page.waitForSelector('.library-empty button')
  assert.equal(await page.locator('#startup').count(),0)
  await checkLibrary()
  await page.waitForFunction(()=>navigator.serviceWorker.controller,null,{timeout:85000})
  const version=await page.getAttribute('html','data-version')
  assert.match(version,/^[a-f0-9]{20}$/)
  assert.equal(await page.evaluate(()=>navigator.serviceWorker.controller.scriptURL),new URL('sw.js?v='+version,base).href)
  const paths=await page.evaluate(async()=>{
    const app=(await caches.keys()).find(k=>k.startsWith('any-mixing-shell-'))
    return (await (await caches.open(app)).keys()).map(r=>new URL(r.url).pathname)
  })
  for(const name of ['index.html','bpm-worker.js','stretch-worklet.js','icon.svg'])assert(paths.includes(site.pathname+name))
  assert(paths.every(path=>path.startsWith(site.pathname)))
  assert(!paths.some(path=>/tab-capture|download\.worker|mp3-.*\.wasm/.test(path)))
  await snapshot('start')
  await page.setViewportSize({width:375,height:812})
  await checkLibrary()
  await snapshot('mobile',false)
  await page.setViewportSize({width:1440,height:900})

  // Use an empty, temporary OPFS directory instead of the native chooser.
  await page.evaluate(async()=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Empty',{create:true})
    window.showDirectoryPicker=async prefs=>{
      window.pickerMode=prefs.mode
      return dir
    }
  })
  await page.locator('[data-action="pick-folder"]:visible').first().click()
  await page.waitForFunction(()=>document.querySelector('#folderName').textContent==='Empty')
  assert.equal(await page.evaluate(()=>window.pickerMode),'read')
  assert.doesNotMatch(await page.innerText('.library'),/ссылк|записать вкладку/i)
  await page.locator('#filesInput').setInputFiles({
    name:'Pulse 120.wav',mimeType:'audio/wav',buffer:clicks(120)
  })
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
  await checkLibrary()
  await snapshot('offline')
  await page.setViewportSize({width:375,height:812})
  await checkLibrary()
  await page.locator('#trackSearch').fill('128')
  await page.waitForFunction(()=>document.querySelectorAll('.track-row:not([hidden])').length===1)
  await snapshot('mobile-search',false)
  failed=false
} finally {
  await ctx.setOffline(false)
  await finish(failed)
}
console.log('PASS scoped offline mixer, local-only notice, read-only folder, files, mobile search, BPM, key lock and offline dual playback')
