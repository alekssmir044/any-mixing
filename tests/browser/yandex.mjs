import assert from 'node:assert/strict'
import {createMp3Encoder} from 'wasm-media-encoders'
import {parseBuffer,updateBuffer} from 'music-metadata'
import {base,launch} from './chrome.mjs'

const {page,finish}=await launch('yandex',{allowTrackImport:true})
let failed=true
try {
  const encoder=await createMp3Encoder()
  encoder.configure({channels:1,bitrate:96,sampleRate:22050})
  const bytes=Buffer.concat([encoder.encode([new Float32Array(22050*3)]).slice(),encoder.finalize().slice()])
  const calls=[]
  await page.route('**/api/track',async route=>{
    const {action,url,session,destination}=route.request().postDataJSON()
    if(action==='login')return route.fulfill({json:{session:'test',code:'TEST',interval:100}})
    assert.equal(session,'test')
    if(action)return route.fulfill({json:{ready:true}})
    if(url.includes('/playlists/'))return route.fulfill({json:{ids:['12','13','14'],skipped:0,
      folder:destination==='downloads'?'Test Folder':undefined}})
    const id=url.split('/').pop()
    calls.push(id)
    if(id==='13')return route.fulfill({status:422,json:{message:'Нет полного MP3.'}})
    const tags={artist:'Янтарь',title:'Тест '+id,album:'Альбом '+id,genres:'Techno',date:'2025'}
    await route.fulfill({body:Buffer.from(await updateBuffer(bytes,tags)),headers:{'Content-Type':'audio/mpeg',
      'X-Track-Key':'ym-'+id,'X-Track-Name':encodeURIComponent(`Test ${id}.mp3`)}})
  })
  await page.goto(base)
  await page.evaluate(async()=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('playlist',{create:true})
    window.showDirectoryPicker=async()=>dir
  })
  const input=page.locator('#trackURL')
  await input.fill('https://music.yandex.ru/playlists/lk.4647ec67-4461-4897-8508-ae1dd67cba61')
  await input.press('Enter')
  await page.waitForSelector('#musicCode:visible')
  await page.waitForSelector('#musicLogout:visible')
  assert.deepEqual(calls,['12','13','14'])
  assert.match(await page.innerText('#linkNote'),/2 · пропущено 1/)
  const names=page.locator('.track-row:visible .track-name')
  await page.waitForSelector('.track-row:visible')
  assert.deepEqual(await names.allTextContents(),['Test 12','Test 14'])
  const file=await page.evaluate(async()=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('playlist')
    return Array.from(new Uint8Array(await (await (await dir.getFileHandle('Test 12.mp3')).getFile()).arrayBuffer()))
  })
  assert.equal((await parseBuffer(Uint8Array.from(file))).common.album,'Альбом 12')
  const search=page.locator('#trackSearch')
  await search.fill('2025 альбом 14 techno')
  await page.waitForFunction(()=>document.querySelectorAll('.track-row:not([hidden])').length===1)
  assert.deepEqual(await names.allTextContents(),['Test 14'])
  await search.fill('test 12.mp3')
  await page.waitForSelector('[data-track-id="download-ym-12"]:visible')
  assert.deepEqual(await names.allTextContents(),['Test 12'])
  const tagged=await updateBuffer(bytes,{artist:'Ёж',album:'Гроза',title:'Песня'})
  await page.locator('#filesInput').setInputFiles({name:'local_777.mp3',mimeType:'audio/mpeg',buffer:Buffer.from(tagged)})
  await search.fill('еж гроза 777')
  await page.waitForSelector('.track-row:visible .track-sub:text("Гроза")')
  assert.deepEqual(await names.allTextContents(),['local_777'])
  await input.fill('https://music.yandex.ru/album/2/track/15')
  const [single]=await Promise.all([page.waitForEvent('download'),input.press('Enter')])
  assert.equal(single.suggestedFilename(),'Test 15.mp3')
  await page.evaluate(()=>{window.showDirectoryPicker=undefined})
  await input.fill('https://music.yandex.ru/users/test/playlists/3')
  await input.press('Enter')
  await page.waitForFunction(()=>document.querySelector('#linkNote').textContent.includes('Загрузки/Test Folder'))
  assert.deepEqual(calls,['12','13','14','15','12','13','14'])
  await page.click('#musicLogout')
  failed=false
} finally {await finish(failed)}
console.log('PASS Yandex queue, folder writes, unavailable tracks, ID3 search and single download')
