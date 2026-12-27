// Isolated Chrome. Real tab capture, MP3 worker, writable OPFS folder and deck.
// Chrome selects only a synthetic tone tab in this temporary profile.
import assert from 'node:assert/strict'
import {mkdtemp, mkdir, readdir, stat, readFile, rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE?pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href:'playwright')
const base=process.env.BASE||'https://alekssmir044.github.io/any-mixing/'
const root=resolve('test-output')
await mkdir(join(root,'visual'),{recursive:true})
const profile=await mkdtemp(join(root,'capture-profile-'))
const title='ANY-TEST-440-'+Date.now()
const folder='Проверка MP3'
const ctx=await chromium.launchPersistentContext(profile,{
  channel:'chrome',headless:true,ignoreDefaultArgs:['--mute-audio'],args:[
    '--disable-background-networking','--auto-select-tab-capture-source-by-title='+title,
    '--autoplay-policy=no-user-gesture-required'
  ],viewport:{width:1440,height:900},locale:'ru-RU',serviceWorkers:'block',acceptDownloads:true
})
const page=ctx.pages()[0]
const errors=[],unexpected=[]
const snap=async label=>{
  await page.screenshot({path:join(root,'visual','capture-'+label+'.png')})
  assert(await page.evaluate(()=>document.documentElement.scrollWidth===innerWidth))
}
page.on('pageerror',err=>{errors.push(err.message);console.log(err.message)})
page.on('console',m=>{if(m.type()==='error')console.log(m.text().slice(0,200))})
let downloads=0
page.on('download',()=>downloads++)
page.setDefaultTimeout(15500)
try {
  await page.route('**/*',route=>{
    const r=route.request()
    if(r.method()==='GET'&&r.url().startsWith(base))return route.continue()
    unexpected.push(r.method()+' '+r.url().split('?')[0])
    return route.abort()
  })
  const src=await ctx.newPage()
  await src.setContent('<title>'+title+'</title><h1>440 Hz</h1>')
  await src.evaluate(async()=>{
    const audio=new AudioContext(),gain=audio.createGain(),tone=audio.createOscillator()
    tone.frequency.value=440;gain.gain.value=0.005;tone.connect(gain);gain.connect(audio.destination)
    await audio.resume();window.tone=tone
  })
  await page.bringToFront()
  await page.goto(base,{waitUntil:'domcontentloaded',timeout:85000})
  const start=page.locator('#tabStart')
  const finish=page.locator('#tabFinish')
  const input=page.locator('#trackURL')
  const state=()=>page.evaluate(()=>window.__ANY_MIX__.getState())
  await start.waitFor()
  await page.waitForTimeout(2800)
  await snap('idle')
  await input.fill('https://youtube.com.example.org/watch?v=zzzzzzzzzzz')
  assert(await page.locator('#openYouTube').isHidden())
  await input.fill('https://youtu.be/zzzzzzzzzzz?si=discard')
  assert.equal(await page.getAttribute('#openYouTube','href'),'https://www.youtube.com/watch?v=zzzzzzzzzzz')
  assert(await page.locator('#linkSubmit').isHidden())
  assert(await page.locator('#openYouTube').isVisible())
  assert(await page.locator('#localOnly').isVisible())
  // Exercise implicit submission without opening a real video.
  await page.locator('#openYouTube').evaluate(el=>el.addEventListener('click',e=>{
    e.preventDefault()
    el.dataset.opened='true'
  },{once:true}))
  await input.press('Enter')
  assert.equal(await page.getAttribute('#openYouTube','data-opened'),'true')
  await snap('link')
  await page.setViewportSize({width:390,height:844})
  await snap('mobile')
  await page.setViewportSize({width:1440,height:900})
  await page.evaluate(async folder=>{
    const root=await navigator.storage.getDirectory()
    const dir=await root.getDirectoryHandle(folder,{create:true})
    window.showDirectoryPicker=async prefs=>{
      if(prefs.mode!=='readwrite')throw Error('Missing write permission request')
      return dir
    }
  },folder)
  const choose=async()=>{
    await page.locator('[data-action="pick-folder"]:visible').first().click()
    await page.waitForFunction(folder=>document.querySelector('#folderName')?.textContent.includes(folder),folder)
  }
  await choose()
  const capture=async()=>{
    await page.bringToFront()
    await start.click()
    await Promise.race([finish.waitFor(),start.waitFor().then(async()=>{throw Error(await page.innerText('#linkNote'))})])
  }
  await capture()
  await src.evaluate(()=>window.tone.start())
  await page.waitForFunction(()=>document.querySelector('#tabTimer').innerText==='00:02')
  await snap('recording')
  await page.waitForTimeout(1400)
  await page.bringToFront()
  await finish.click()
  await start.waitFor()
  await src.evaluate(()=>window.tone.stop())
  console.log('status',await page.innerText('#linkNote'))
  const inspect=async()=>page.evaluate(async folder=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle(folder)
    const result=[]
    for await(const [name,handle] of dir){
      const f=await handle.getFile()
      const buffer=await f.arrayBuffer()
      const hash=await crypto.subtle.digest('SHA-256',buffer)
      const pcm=await new OfflineAudioContext(2,1,44100).decodeAudioData(buffer)
      const channel=pcm.getChannelData(0)
      let matched=0
      for(let j=0;j+44100<channel.length;j+=22050){
        let energy=0,positive=0
        for(let i=j;i<j+44100;i++){
          energy+=channel[i]*channel[i]
          if(channel[i]<0&&channel[i+1]>=0)positive++
        }
        if(Math.abs(positive-440)<4&&energy>0.0001)matched++
      }
      result.push({name,bytes:f.size,matched,duration:pcm.duration,hash:[...new Uint8Array(hash)].map(x=>x.toString(16).padStart(2,'0')).join('')})
    }
    return result
  },folder)
  const files=await inspect()
  console.log('folder',folder,files)
  assert.equal(files.length,1)
  const [file]=files
  assert(file.matched>0 && file.bytes>5000 && file.name.endsWith('.mp3'))
  assert.equal(downloads,0)
  const play=async id=>{
    await page.waitForFunction(id=>window.__ANY_MIX__.getState().decks[id].hasBuffer,id)
    const deck=(await state()).decks[id]
    assert.equal(deck.track,file.name.slice(0,-4))
    assert(Math.abs(deck.duration-file.duration)<0.15)
    await page.click('#deckKey'+id)
    await page.waitForFunction(id=>window.__ANY_MIX__.getState().decks[id].position>0.45,id)
    await page.click('#deckKey'+id)
    console.log('Deck',id,deck.track,deck.duration,(await state()).decks[id].position)
  }
  assert(await page.locator('#linkSubmit').isVisible())
  assert(await page.locator('#openYouTube').isHidden())
  await play('A')
  await page.waitForTimeout(1950)
  await snap('saved')
  await capture()
  await page.bringToFront()
  await page.click('#linkCancel')
  await start.waitFor()
  assert.deepEqual(await inspect(),files)
  assert.equal((await state()).tracks.length,1)
  assert.equal(downloads,0)
  assert.deepEqual(errors,[])
  assert.deepEqual(unexpected,[])
  await ctx.close()
  const dir=join(profile,'Default','File System')
  const paths=await readdir(dir,{recursive:true})
  const matches=[]
  for(const name of paths){
    const path=join(dir,name),info=await stat(path)
    if(info.isFile()&&info.size===file.bytes && createHash('sha256').update(await readFile(path)).digest('hex')===file.hash)matches.push(name)
  }
  assert.equal(matches.length,1)
  console.log('PASS Persisted on disk after Chrome exited, matching file digest. No fallback download or external requests.')
} catch(error) {
  console.error(error)
  await snap('failure').catch(()=>{})
  process.exitCode=1
} finally {
  await ctx.close()
  await rm(profile,{recursive:true,force:true})
}
