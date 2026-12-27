// Exercise the packaged server with a public-domain 440 Hz calibration tone.
// https://commons.wikimedia.org/wiki/File:440.ogg
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'

const base=new URL(process.env.BASE)
assert.equal(base.hostname,'127.0.0.1')
const url='https://upload.wikimedia.org/wikipedia/commons/2/2f/440.ogg'
const request=signal=>fetch(new URL('api/track',base),{
  method:'POST',headers:{Origin:base.origin,'Content-Type':'application/json'},
  body:JSON.stringify({url}),signal
})
const temps=async()=>(await readdir(tmpdir())).filter(f=>f.startsWith('any-mixing-'))
const initial=new Set(await temps())
const pending=async()=>(await temps()).filter(f=>!initial.has(f))
async function waitForTemp(active) {
  for(let n=0;n<150;n++) {
    if(Boolean((await pending()).length)===active)return
    await delay(100)
  }
  throw Error('Temporary file cleanup/creation failed')
}
const cancel=new AbortController()
const attempt=request(cancel.signal).catch(e=>e)
await waitForTemp(true)
assert.equal((await request(AbortSignal.timeout(10000))).status,409)
cancel.abort()
assert.equal((await attempt).name,'AbortError')
await waitForTemp(false)
console.log('PASS cancellation, busy response and temporary directory cleanup')
const response=await request(AbortSignal.timeout(180000))
if(!response.ok)throw Error('yt-dlp '+response.status+' '+await response.text())
assert.equal(response.headers.get('content-type'),'audio/ogg')
assert.equal(response.headers.get('x-track-name'),'440.ogg')
const bytes=Buffer.from(await response.arrayBuffer())
assert.equal(createHash('sha256').update(bytes).digest('hex'),'cbc07c32997d96276cc236937ed43e4152989d74c421d4e7f8c00c9fc4bf0d6b')
await waitForTemp(false)
console.log('PASS bundled yt-dlp fetched the exact 440 Hz signal over HTTPS,',bytes.length,'bytes')
