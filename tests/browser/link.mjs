// Intercept the request locally. Even if the route were missed, the server
// rejects .invalid domains. The picker returns a real, disposable OPFS folder.
import assert from 'node:assert/strict'
import {readFile,mkdtemp,copyFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {launch,base,out} from './chrome.mjs'
import {clicks} from './clicks.mjs'
import {createMp3Encoder} from 'wasm-media-encoders'

const {page,finish,snapshot}=await launch('link',{allowTrackImport:true})
let failed=true
const folder=await mkdtemp(join(out,'tracks-'))
let destination
try {
  const state=()=>page.evaluate(()=>window.__ANY_MIX__.getState())
  const click=key=>page.click('#'+key)
  const input=page.locator('#trackURL')
  const visible=async()=>{
    assert(await page.locator('#trackLinkForm').isVisible())
    assert(await input.isVisible() && await input.isEditable())
  }
  // The stereo QA samples are steady tones, so use a real pulse train to
  // check BPM on a downloaded MP3 separately from the two playing decks.
  const pcm=clicks(120,12).subarray(44)
  const samples=Float32Array.from(new Int16Array(pcm.buffer,pcm.byteOffset,pcm.length/2),x=>x/32768)
  const encoder=await createMp3Encoder()
  encoder.configure({sampleRate:22050,channels:1,bitrate:96})
  const bytes=Buffer.concat([encoder.encode([samples]).slice(),encoder.finalize().slice()])
  const name='Проверка ссылки.mp3'
  const url='https://audio.example.invalid/fixture.mp3'
  let calls=0,hold
  const downloads=[]
  page.on('download',item=>downloads.push(item))
  await page.route('**/api/track',async route=>{
    const request=route.request()
    assert.equal(request.method(),'POST')
    assert.equal(request.postDataJSON().url,url)
    calls++
    await hold
    await route.fulfill({body:bytes,headers:{'Content-Type':'audio/mpeg','X-Track-Key':'fixture',
      'X-Track-Name':encodeURIComponent(name)}})
  })
  async function submit(cancel=false) {
    await visible()
    await input.fill(url)
    // Keep the response pending until all busy-state assertions have run.
    let release
    hold=new Promise(resolve=>{release=resolve})
    try {
      await Promise.all([page.waitForRequest('**/api/track'),cancel?click('linkSubmit'):input.press('Enter')])
      await page.waitForSelector('#trackLinkForm[aria-busy=true] #linkProgress')
      await visible()
      if(cancel)await click('linkCancel')
      else await input.fill('https://audio.example.invalid/next.mp3')
    } finally {release()}
    await page.waitForSelector('#trackLinkForm[aria-busy=false]')
    if(!cancel)assert.equal(await input.inputValue(),'https://audio.example.invalid/next.mp3')
    await visible()
  }

  await page.goto(base)
  await input.waitFor()
  assert(await page.locator('#localOnly').isHidden())
  assert.equal(await page.innerText('#linkSubmit'),'Скачать')
  await visible()
  await input.fill('file:///tmp')
  await input.press('Enter')
  await page.waitForSelector('#trackURL[aria-invalid=true]')
  await input.press('Escape')
  await visible()
  assert.equal(calls,0)

  // Legacy read-only selection must still download through the browser.
  for(const [source,target] of [['stereo-44100.flac','left.flac'],['stereo-48000.mp3','right.mp3']])
    await copyFile('qa/'+source,join(folder,target))
  await page.locator('#folderInput').setInputFiles(folder)
  await page.waitForFunction(()=>['A','B'].every(id=>window.__ANY_MIX__.getState().decks[id].hasBuffer))
  await click('dropBtn')
  const before=await state()
  for (const key of ['A','B'])assert(before.decks[key].playing)
  for(let i=0;i<2;i++) {
    const [result]=await Promise.all([page.waitForEvent('download'),submit()])
    assert.equal(result.suggestedFilename(),name)
    assert.deepEqual(await readFile(await result.path()),bytes)
    await page.waitForFunction(()=>window.__ANY_MIX__.getState().tracks[0]?.bpmStatus==='done')
    const after=await state()
    assert(Math.abs(after.tracks[0].bpm-120)<1)
    assert.equal(after.tracks.length,3)
    assert.equal(after.tracks[0].name,'Проверка ссылки')
    for (const key of ['A','B']){
      assert.equal(after.decks[key].track,before.decks[key].track)
      assert(after.decks[key].playing && after.decks[key].position>before.decks[key].position)
    }
  }
  await click('panicBtn')
  await page.setViewportSize({width:390,height:844})
  await visible()
  await snapshot('mobile')
  await submit(true)
  assert.equal((await state()).tracks.length,3)
  await page.setViewportSize({width:1440,height:900})

  destination=await page.evaluate(async()=>{
    const root=await navigator.storage.getDirectory()
    const dir=await root.getDirectoryHandle('link-'+crypto.randomUUID(),{create:true})
    window.pickerModes=[]
    window.showDirectoryPicker=async options=>{
      window.pickerModes.push(options?.mode)
      if(window.pickerModes.length>1)throw new DOMException('Cancelled','AbortError')
      return dir
    }
    return dir.name
  })
  const choose=()=>page.locator('[data-action="pick-folder"]:visible').first().click()
  await choose()
  await page.waitForFunction(dir=>document.querySelector('#folderName').textContent.includes(dir),destination)
  assert.equal((await state()).tracks.length,0)
  await visible()
  await choose()
  await page.waitForFunction(()=>window.pickerModes.length===2)
  assert.deepEqual(await page.evaluate(()=>window.pickerModes),['readwrite','readwrite'])
  assert((await page.innerText('#folderName')).includes(destination))

  // A file can appear between choosing an empty folder and completing a request.
  // A cancelled picker must leave the previous destination active.
  const original='do not overwrite'
  await page.evaluate(async({destination,name,original})=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle(destination)
    const file=await dir.getFileHandle(name,{create:true})
    const writer=await file.createWritable()
    await writer.write(original)
    await writer.close()
  },{destination,name,original})
  for(let i=0;i<2;i++){
    await submit()
    const files=await page.evaluate(async destination=>{
      const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle(destination)
      const entries=[]
      for await(const [filename,handle] of dir.entries()){
        const file=await handle.getFile()
        entries.push([filename,Array.from(new Uint8Array(await file.arrayBuffer()))])
      }
      return entries
    },destination)
    assert.equal(files.length,2)
    assert.deepEqual(Buffer.from(files.find(([key])=>key===name)[1]),Buffer.from(original))
    assert.deepEqual(Buffer.from(files.find(([key])=>key!==name)[1]),bytes)
    assert.equal((await state()).tracks.length,1)
  }
  await page.waitForFunction(()=>window.__ANY_MIX__.getState().decks.A.hasBuffer)
  assert.equal((await state()).decks.A.playing,false)
  assert.equal(downloads.length,2,'Only the two read-only fallback requests should trigger browser downloads')
  failed=false
} finally {
  if(destination)await page.evaluate(async name=>{
    await (await navigator.storage.getDirectory()).removeEntry(name,{recursive:true})
  },destination).catch(()=>{})
  await rm(folder,{recursive:true,force:true})
  await finish(failed)
}
console.log('PASS always-visible link, browser fallback, occupied decks, cancel, cleanup, direct folder writes and collisions')
