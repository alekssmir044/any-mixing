// Release-level smoke tests, using only the bundled Node and an installed browser.
// The debugging endpoint is restricted to this fresh, disposable browser profile.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {clicks} from './clicks.mjs'

const base=new URL(process.env.BASE)
assert.equal(base.hostname,'127.0.0.1')
const [exe,label]=process.argv.slice(2)
assert(exe && ['edge','chrome'].includes(label))
const folder=await mkdtemp(join(tmpdir(),'mix-browser-'))
const profile=join(folder,'profile'),albums=join(folder,'Мои треки & тест (А)!')
const out=resolve('test-output','windows')
await mkdir(out,{recursive:true})
await mkdir(albums)
for(const [name,bpm] of [['01 Лево',96],['02 Право',144],['03 Фон',120]]) {
  await writeFile(join(albums,name+'.wav'),clicks(bpm,24))
}
const extra=join(folder,'Дополнение!.wav')
await writeFile(extra,clicks(128))

const browser=spawn(exe,['--headless=new','--remote-debugging-port=0','--user-data-dir='+profile,
  '--disable-background-networking','--no-default-browser-check','--no-first-run','--mute-audio',
  'about:blank'],
  {stdio:'ignore',windowsHide:true})
const exit=once(browser,'exit').catch(()=>{})
const started=Date.now()
async function retry(fn,reason,timeout=30000) {
  const end=Date.now()+timeout
  do {
    const result=await fn()
    if(result)return result
    await delay(100)
  } while(Date.now()<end)
  throw Error('Timed out waiting for '+reason)
}
let socket,send,read,snapshot
const problems=[]
try {
  const port=await retry(async()=>{
    if(browser.exitCode!==null)throw Error('Browser exited '+browser.exitCode)
    const port=(await readFile(join(profile,'DevToolsActivePort'),'utf8').catch(()=>'' )).split(/\r?\n/)[0]
    return /^\d+$/.test(port)&&port
  },'browser startup')
  const targets=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()
  const target=targets.find(t=>t.type==='page' && t.url==='about:blank') || targets.find(t=>t.type==='page')
  assert(target,'no page')
  socket=new WebSocket(target.webSocketDebuggerUrl)
  await once(socket,'open')
  const pending=new Map()
  let counter=0
  send=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++counter
    const timer=setTimeout(()=>reject(Error(method+' timeout')),30000)
    pending.set(id,r=>{clearTimeout(timer);r.error?reject(Error(method+' '+r.error.message)):resolve(r.result)})
    socket.send(JSON.stringify({id,method,params}))
  })
  socket.onmessage=({data})=>{
    const r=JSON.parse(data)
    if(r.method==='Runtime.exceptionThrown')problems.push(r.params.exceptionDetails.text)
    pending.get(r.id)?.(r)
    pending.delete(r.id)
  }
  read=async expression=>{
    const r=await send('Runtime.evaluate',{expression,returnByValue:true,userGesture:true,awaitPromise:true})
    if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text)
    return r.result.value
  }
  const state=()=>read('window.__ANY_MIX__.getState()')
  const until=(expression,ms)=>retry(()=>read(expression),expression,ms)
  const click=selector=>read('document.querySelector('+JSON.stringify(selector)+').click()')
  const key=(key,type)=>send('Input.dispatchKeyEvent',{type,key,code:/^\d$/.test(key)?'Digit'+key:key===' '?'Space':key,
    windowsVirtualKeyCode:({'1':49,'2':50,' ':32,ArrowLeft:37,ArrowRight:39,ArrowDown:40,ArrowUp:38,Enter:13,Escape:27})[key]})
  async function press(value) {await key(value,'rawKeyDown');await key(value,'keyUp')}
  async function selection(selector,files) {
    const {root}=await send('DOM.getDocument',{depth:0})
    const {nodeId}=await send('DOM.querySelector',{nodeId:root.nodeId,selector})
    await send('DOM.setFileInputFiles',{nodeId,files})
  }
  const size=(width,height)=>send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1})
  snapshot=async name=>{
    await read('document.fonts.ready.then(()=>true)')
    const {data}=await send('Page.captureScreenshot',{format:'png'})
    await writeFile(join(out,label+'-'+name+'.png'),Buffer.from(data,'base64'))
    assert.equal(await read('document.documentElement.scrollWidth-document.documentElement.clientWidth'),0,'Horizontal overflow')
  }
  await send('Runtime.enable')
  await send('Page.enable')
  console.log('Testing',label,(await send('Browser.getVersion')).product)
  await size(1366,768)
  await send('Page.navigate',{url:base.href})
  await until('!!window.__ANY_MIX__ && !!document.querySelector("#trackURL") && !!navigator.serviceWorker.controller')
  assert(await read('crossOriginIsolated && !!window.showDirectoryPicker && !document.querySelector("#swapBtn, #tabStart")'))
  await selection('#folderInput',[albums])
  await until('window.__ANY_MIX__.getState().tracks.filter(t=>t.bpmStatus==="done").length===3')
  await until('Object.values(window.__ANY_MIX__.getState().decks).every(d=>d.hasBuffer)')
  const first=await state()
  assert(await read('document.querySelector("#linkNote").scrollWidth<=document.querySelector("#linkNote").clientWidth'),'Save location is clipped')
  const bpms=s=>Object.fromEntries(s.tracks.map(t=>[t.name,Math.round(t.bpm)]))
  assert.deepEqual(bpms(first),{'01 Лево':96,'02 Право':144,'03 Фон':120})
  const {A,B}=first.decks
  assert.equal(A.track,'01 Лево')
  assert.equal(B.track,'02 Право')
  await read('document.querySelector("#mixer").focus()')
  await press(' ')
  assert(Object.values((await state()).decks).every(d=>!d.playing))
  const keys=['1','2','ArrowLeft','ArrowDown']
  for(const k of keys)await key(k,'rawKeyDown')
  for(const k of keys.reverse())await key(k,'keyUp')
  await until('window.__ANY_MIX__.getState().audioState==="running" && Object.values(window.__ANY_MIX__.getState().decks).every(d=>d.playing && d.position>0.3)')
  await until('window.__ANY_MIX__.getState().meterLevel>0.01',8000)
  await press(' ')
  const live=await state()
  assert.equal(live.decks.A.volume,A.volume-5)
  assert.equal(live.decks.B.volume,B.volume-5)
  assert.equal(live.audioState,'running')
  console.log('Web Audio',live.audioState,'after',live.decks.A.position,'s, master',live.meterLevel)
  assert(live.decks.A.playing && live.decks.B.playing)
  await press('ArrowRight')
  await press('ArrowUp')
  await selection('#filesInput',[extra])
  await until('window.__ANY_MIX__.getState().tracks.filter(t=>t.bpmStatus==="done").length===4')
  const current=await state()
  assert.equal(bpms(current)['Дополнение!'],128)
  for(const id of ['A','B']) {
    const deck=current.decks[id]
    assert(deck.playing && deck.position>=live.decks[id].position)
    assert.equal(deck.volume,first.decks[id].volume)
    assert.equal(deck.loadSeq,first.decks[id].loadSeq)
  }
  await snapshot('desktop')
  await press('Escape')
  assert(Object.values((await state()).decks).every(d=>!d.playing))
  await click('#deckB [data-action="cue-start"]')
  await click('#deckB [data-action="nudge-fwd"]')
  assert.equal((await state()).decks.B.position,5)
  await click('#deckKeyA')
  await click('#deckB [data-action="preview"]')
  await until('window.__ANY_MIX__.getState().previewCtxState==="running"')
  const preview=await state()
  assert(preview.decks.A.playing && preview.decks.B.previewOn && !preview.decks.B.playing)
  await press('Escape')
  assert(Object.values((await state()).decks).every(d=>!d.previewOn && !d.playing))
  console.log('PASS independent preview context, 5-second seek and emergency stop')
  await click('#deckA [data-mode="2"]')
  await read('(()=>{const t=document.querySelector("#deckA [data-control=tempo]");t.value=t.max;t.dispatchEvent(new Event("input",{bubbles:true}))})()')
  await click('#dropBtn')
  await until('window.__ANY_MIX__.getState().decks.A.activeEngine==="stretch"')
  assert.equal((await state()).workletFailed,false)
  await click('#panicBtn')
  await until('!document.querySelector("#toastStack > *")')
  // Standard Windows laptop widths at different display scales, plus the narrow layout.
  for(const [width,height] of [[1536,864],[1280,640],[1093,615],[1081,554],[1024,635],[390,844],[320,640]]) {
    await size(width,height)
    const layout=await read(`new Promise(resolve=>requestAnimationFrame(()=>{
      const doc=document.documentElement
      const note=document.querySelector('#linkNote')
      resolve({overflow:doc.scrollWidth>doc.clientWidth,clipped:note.scrollHeight>note.clientHeight+1,
        missing:['#linkSubmit','#trackURL','#filesPickBtn','#libraryPickBtn','#deckKeyA','#deckKeyB','#dropBtn','#panicBtn']
          .filter(s=>!document.querySelector(s)?.getClientRects().length)})
    }))`)
    assert.deepEqual(layout,{overflow:false,clipped:false,missing:[]},'Window width '+width+': '+JSON.stringify(layout))
    if(width>=1081) {
      assert(await read(`[...document.querySelectorAll('#panicBtn,.deck-foot,.transport-master')].every(e=>e.getBoundingClientRect().bottom<=innerHeight+1)`),'Controls below the fold at '+width)
    }
    if(width===390 || width===1093)await snapshot(width===390?'mobile':'laptop')
  }
  await size(1366,768)
  console.log('PASS folder and single file BPM 96/144/120/128, parallel playback, 5% volume, Space, stretch and narrow layout')

  // A real, writable sandbox directory instead of the native permission dialog.
  await read('(async()=>{const root=await navigator.storage.getDirectory();window.destination=await root.getDirectoryHandle("Загрузки & тест!",{create:true});window.showDirectoryPicker=async p=>{window.mode=p.mode;return window.destination}})()')
  await click('#libraryPickBtn')
  await until('window.mode==="readwrite" && !window.__ANY_MIX__.getState().tracks.length')
  const download='https://upload.wikimedia.org/wikipedia/commons/2/2f/440.ogg'
  await read('document.querySelector("#trackURL").value='+JSON.stringify(download))
  await click('#linkSubmit')
  await until('document.querySelector("#trackLinkForm").getAttribute("aria-busy")==="false"',190000)
  assert.equal(await read('document.querySelector("#trackURL").value'),'',await read('document.querySelector("#linkNote").textContent'))
  await until('window.__ANY_MIX__.getState().decks.A.hasBuffer')
  const imported=await state()
  assert.equal(imported.tracks.length,1)
  assert.equal(imported.decks.A.track,'440')
  assert(!imported.decks.A.playing && !imported.decks.B.hasBuffer)
  assert(Math.abs(imported.decks.A.duration-10)<0.3)
  const saved=await read('(async()=>{const f=await (await window.destination.getFileHandle("440.mp3")).getFile();return [f.name,f.size]})()')
  assert(saved[1]>300000 && saved[1]<500000,JSON.stringify(saved))
  await click('#deckKeyA')
  await until('window.__ANY_MIX__.getState().decks.A.position>0.15 && window.__ANY_MIX__.getState().meterLevel>0.2')
  console.log('Measured master level',(await state()).meterLevel)
  await snapshot('import')
  await click('#panicBtn')
  console.log('PASS real yt-dlp -> MP3 -> writable browser folder -> deck A -> playback',saved)
  await send('Network.enable')
  await send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:-1,uploadThroughput:-1})
  await read('window.oldPage=true')
  await send('Page.reload')
  await retry(()=>read('!window.oldPage && !!window.__ANY_MIX__').catch(()=>false),'offline start')
  await selection('#filesInput',[extra])
  await until('window.__ANY_MIX__.getState().decks.A.hasBuffer')
  await click('#deckKeyA')
  await until('window.__ANY_MIX__.getState().decks.A.position>0.15 && window.__ANY_MIX__.getState().meterLevel>0.01')
  assert.deepEqual(problems,[])
  console.log('PASS reopening offline, local playback, no unhandled errors in',Date.now()-started,'ms')
} catch(error) {
  if(socket?.readyState===WebSocket.OPEN) {
    console.error((await read?.('document.body.innerText').catch(()=>''))?.slice(0,600),problems)
    await snapshot?.('failure').catch(()=>{})
  }
  throw error
} finally {
  if(socket?.readyState===WebSocket.OPEN) {
    await send('Browser.close').catch(()=>{})
    socket.close()
  }
  await Promise.race([exit,delay(2500)])
  if(browser.exitCode===null)browser.kill()
  await rm(folder,{recursive:true,force:true,maxRetries:5,retryDelay:200})
}
