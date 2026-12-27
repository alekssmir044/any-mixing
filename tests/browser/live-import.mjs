// Explicit, opt-in production check using 10-second tuning tones. No local
// server, stubs, prerecorded API responses or previously cached downloads.
import assert from 'node:assert/strict'
import {stat} from 'node:fs/promises'
import {launch,base} from './chrome.mjs'

const api='https://any-mixing-tracks.onrender.com/api/track'
const inputs={
  youtube:'https://www.youtube.com/watch?v=OUvlamJN3nM',
  short:'https://youtu.be/OUvlamJN3nM',
  control:'https://commons.wikimedia.org/wiki/File:440.ogg'
}
assert.equal(base,'https://alekssmir044.github.io/any-mixing/','Set BASE to the published mixer')
const source=process.env.SOURCE||'youtube'
assert(Object.hasOwn(inputs,source))
const {ctx,page,finish,snapshot}=await launch('live-'+source,{trackApi:api})
let failed=true
try {
  await ctx.route('**/*',route=>{
    const req=route.request()
    const url=new URL(req.url())
    if(url.origin===new URL(base).origin&&req.method()==='GET')return route.continue()
    if(url.href===api&&['POST','OPTIONS'].includes(req.method()))return route.continue()
    return route.abort()
  })
  await page.goto(base,{waitUntil:'domcontentloaded',timeout:85000})
  const field=page.locator('#trackURL')
  await field.fill(inputs[source])
  assert.match(await page.innerText('#linkNote'),/yt-dlp/)
  const timeout=250000
  const result=Promise.race([
    page.waitForEvent('download',{timeout}),
    page.waitForSelector('#trackURL[aria-invalid=true]',{timeout}).then(()=>null)
  ])
  const response=page.waitForResponse(r=>r.url()===api&&r.request().method()==='POST',{timeout}).catch(()=>null)
  await page.click('#linkSubmit')
  const file=await result
  const res=await Promise.race([response,new Promise(resolve=>setTimeout(()=>resolve(null),1500))])
  assert(file,source+' HTTP '+(res?.status()??'unreachable')+' '+await page.innerText('#linkNote'))
  assert.equal(res?.status(),200)
  assert.deepEqual(res.request().postDataJSON(),{url:inputs[source]})
  assert.match(res.headers()['content-type'],/^audio\//)
  const size=(await stat(await file.path())).size
  assert(size>5000)
  await page.waitForFunction(()=>window.__ANY_MIX__.getState().decks.A.hasBuffer)
  await page.click('#deckKeyA')
  await page.waitForFunction(()=>window.__ANY_MIX__.getState().decks.A.position>0.5)
  await page.click('#panicBtn')
  const {tracks,decks}=await page.evaluate(()=>window.__ANY_MIX__.getState())
  assert.equal(tracks.length,1)
  assert.equal(decks.A.track,tracks[0].name)
  assert(Math.abs(decks.A.duration-10)<0.5)
  console.log(source,res.status(),file.suggestedFilename(),size,'bytes',decks.A.duration,'s',decks.A.position,'s played')
  await snapshot('imported')
  await file.delete()
  failed=false
} finally {
  await finish(failed)
}
