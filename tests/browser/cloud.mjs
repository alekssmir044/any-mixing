// Set BASE to the hosted build and VITE_TRACK_API to its service URL.
// All provider and extractor requests are intercepted. Only PCM test signals play.
import assert from 'node:assert/strict'
import {launch,base} from './chrome.mjs'
import {clicks} from './clicks.mjs'

const api=new URL(process.env.VITE_TRACK_API||'/api/track',base).href
const origin=new URL(base).origin
const provider='https://www.youtube.com'
const link=provider+'/watch?v=zzzzzzzzzzz'
const signed=provider+'/audio?X-Amz-Signature=test'
const {ctx,page,finish,snapshot}=await launch('cloud',{mockTrackApi:api,fixtureOrigin:provider})
const input=page.locator('#trackURL')
const state=()=>page.evaluate(()=>window.__ANY_MIX__.getState())
const headers={
  'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST, OPTIONS',
  'Access-Control-Allow-Headers':'Content-Type','Access-Control-Expose-Headers':'X-Track-Key, X-Track-Name'
}
const posts=[],direct=[]
let reply,failed=true
try {
  await ctx.route('**/*',async route=>{
    const req=route.request()
    if(req.url()===api){
      if(req.method()==='OPTIONS')return route.fulfill({status:204,headers})
      posts.push(req)
      return reply(route)
    }
    if(req.url()===signed && req.method()==='GET'){
      direct.push(req)
      return route.fulfill({headers,status:403})
    }
    if(new URL(req.url()).origin===origin && req.method()==='GET')return route.continue()
    return route.abort()
  })
  await page.goto(base)
  await input.fill(link+'#local')
  assert.match(await page.innerText('#linkNote'),/yt-dlp/)
  await snapshot('disclosure')
  const invalid=async pattern=>{
    await input.press('Enter')
    await page.waitForSelector('#trackURL[aria-invalid=true]')
    assert.match(await page.innerText('#linkNote'),pattern)
  }

  const held=Promise.withResolvers()
  reply=async route=>{await held.promise;await route.abort().catch(()=>{})}
  await Promise.all([page.waitForRequest(req=>req.url()===api && req.method()==='POST'),input.press('Enter')])
  await page.click('#linkCancel')
  held.resolve()
  assert.equal(await page.getAttribute('#trackLinkForm','aria-busy'),'false')
  assert.equal((await state()).tracks.length,0)

  reply=route=>route.fulfill({status:429,headers})
  await invalid(/Слишком много/)
  reply=route=>route.fulfill({headers:{...headers,'Content-Type':'text/html'},body:'<html></html>'})
  await input.fill(link)
  await invalid(/недоступен/)
  assert.equal((await state()).tracks.length,0)
  await input.fill(signed)
  assert.doesNotMatch(await page.innerText('#linkNote'),/yt-dlp/)
  await invalid(/недоступен/)
  assert.equal(direct.length,1)
  assert.equal(posts.length,3)

  await page.locator('#filesInput').setInputFiles([96,128].map(bpm=>({
    name:'Pulse '+bpm+'.wav',mimeType:'audio/wav',buffer:clicks(bpm)
  })))
  await page.waitForFunction(()=>Object.values(window.__ANY_MIX__.getState().decks).every(d=>d.hasBuffer))
  await page.click('#dropBtn')
  await page.keyboard.press('ArrowLeft')
  const before=await state()
  reply=route=>route.fulfill({headers:{...headers,'Content-Type':'audio/wav',
    'X-Track-Key':'fixture123','X-Track-Name':encodeURIComponent('Облако.wav')},body:clicks(120)})
  await input.fill(link+'#local')
  const [file]=await Promise.all([page.waitForEvent('download'),input.press('Enter')])
  assert.equal(file.suggestedFilename(),'Облако.mp3')
  await page.waitForFunction(()=>Math.abs(window.__ANY_MIX__.getState().tracks[0]?.bpm-120)<1)
  const after=await state()
  assert.equal(after.tracks.length,3)
  for(const id of ['A','B']){
    const a=before.decks[id],b=after.decks[id]
    assert(a.playing && b.playing && b.position>a.position)
    assert.deepEqual([a.loadSeq,a.volume],[b.loadSeq,b.volume])
  }
  await page.click('#panicBtn')
  assert.equal(posts.length,4)
  for(const req of posts){
    assert.equal(req.method(),'POST')
    assert.deepEqual(req.postDataJSON(),{url:link})
    assert(!req.headers().referer && !req.headers().cookie)
  }
  await page.setViewportSize({width:390,height:844})
  await input.fill(link)
  await snapshot('mobile',false)
  failed=false
} finally {await finish(failed)}
console.log('PASS mocked yt-dlp, cancellation, invalid responses, signed link privacy, BPM and concurrent playback')
