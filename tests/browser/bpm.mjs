// Local PCM test signals only. No audio fixtures, downloads or model files.
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {launch,base,out} from './chrome.mjs'

function clicks(bpm,seconds=16) {
  const rate=22050
  const size=seconds*rate*2
  const wav=Buffer.alloc(44+size)
  wav.write('RIFF',0)
  wav.writeUInt32LE(36+size,4)
  wav.write('WAVEfmt ',8)
  wav.writeUInt32LE(16,16)
  wav.writeUInt16LE(1,20) // PCM
  wav.writeUInt16LE(1,22) // mono
  wav.writeUInt32LE(rate,24)
  wav.writeUInt32LE(rate*2,28)
  wav.writeUInt16LE(2,32)
  wav.writeUInt16LE(16,34)
  wav.write('data',36)
  wav.writeUInt32LE(size,40)
  for(let t=0.1;t<seconds;t+=60/bpm) {
    const start=Math.round(t*rate)
    for(let i=0;i<rate*0.025 && start+i<seconds*rate;i++) {
      const sample=10000*Math.sin(2*Math.PI*880*i/rate)*Math.exp(-200*i/rate)
      wav.writeInt16LE(Math.round(sample),44+2*(start+i))
    }
  }
  return wav
}

const {page,finish,snapshot}=await launch('bpm')
const state=()=>page.evaluate(()=>window.__ANY_MIX__.getState())
const waitForResults=async count=>{
  await page.waitForFunction(count=>{
    const {tracks}=window.__ANY_MIX__.getState()
    return tracks.length===count && tracks.every(t=>t.bpmStatus==='done')
  },count,{timeout:30000})
}
function checkTempo(tracks,name,expected) {
  const track=tracks.find(t=>t.name===name)
  assert(track,'Missing '+name)
  if (expected===null) assert.equal(track.bpm,null,name)
  else assert(Number.isFinite(track.bpm) && Math.abs(track.bpm-expected)<=1,
    name+' expected '+expected+' BPM, found '+track.bpm)
}
let root,failed=true
try {
  root=await mkdtemp(join(out,'bpm-'))
  const old=join(root,'previous')
  const folder=join(root,'tracks')
  await mkdir(old)
  await mkdir(folder)
  for(const name of ['01-old','02-old','03-old','04-old']) {
    await writeFile(join(old,name+'.wav'),clicks(96))
  }
  const cases=[
    ['01-left',96],['02-right',144],['03-library',120],
    ['04-short',null],['05-broken',null],['06-after',128]
  ]
  for(const [name,bpm] of cases) {
    const data=bpm ? clicks(bpm) : name==='04-short' ? clicks(120,2) : Buffer.from('not a wave')
    await writeFile(join(folder,name+'.wav'),data)
  }

  await page.goto(base)
  await page.waitForSelector('.library-empty button')
  // Hold a real background read across a folder change, independent of CPU speed.
  await page.evaluate(()=>{
    const read=File.prototype.arrayBuffer
    let release
    const gate=new Promise(resolve=>{release=resolve})
    File.prototype.arrayBuffer=async function(){
      if(this.name==='03-old.wav') {
        window.oldReadStarted=true
        await gate
      }
      return read.call(this)
    }
    window.releaseOldRead=()=>{File.prototype.arrayBuffer=read;release()}
  })
  const picker=page.locator('#folderInput')
  await picker.setInputFiles(old)
  await page.waitForFunction(()=>window.oldReadStarted)
  await picker.setInputFiles(folder)
  await page.waitForFunction(()=>window.__ANY_MIX__.getState().tracks[0]?.name==='01-left')
  await page.evaluate(()=>window.releaseOldRead())
  await waitForResults(cases.length)
  const initial=await state()
  for (const [name,bpm] of cases) checkTempo(initial.tracks,name,bpm)
  assert.equal(initial.decks.A.track,'01-left')
  assert.equal(initial.decks.B.track,'02-right')
  await page.waitForFunction(()=>document.querySelectorAll('.track-bpm[data-status="done"]').length===4)
  const row=page.locator('.track-row').filter({hasText:'03-library'})
  assert.equal(await row.locator('.track-bpm').innerText(),'120')
  assert.equal(await page.locator('.track-bpm[data-status="none"]').count(),2)

  // A new local file must be analyzed while both playing decks remain intact.
  await page.click('#dropBtn')
  await page.keyboard.press('ArrowLeft')
  const before=await state()
  await page.locator('#filesInput').setInputFiles({name:'single.wav',mimeType:'audio/wav',buffer:clicks(120)})
  await waitForResults(cases.length+1)
  const after=await state()
  checkTempo(after.tracks,'single',120)
  for (const id of ['A','B']) {
    const first=before.decks[id],current=after.decks[id]
    assert(first.playing && current.playing)
    assert.equal(current.track,first.track)
    assert.equal(current.loadSeq,first.loadSeq)
    assert.equal(current.volume,first.volume)
    assert(current.position>=first.position)
  }
  await page.click('#panicBtn')
  await snapshot('desktop')
  await page.setViewportSize({width:390,height:844})
  await snapshot('mobile',false)
  failed=false
} finally {
  try {await finish(failed)}
  finally {if(root)await rm(root,{recursive:true,force:true})}
}
console.log('PASS automatic library BPM, folder replacement, invalid inputs and independent file import')
