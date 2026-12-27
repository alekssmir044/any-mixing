import {readdir,stat} from 'node:fs/promises'
import assert from 'node:assert/strict'
import {headers} from '../scripts/local-files.mjs'
const base=process.env.BASE||'http://127.0.0.1:4174/'
const query=(path,init)=>fetch(new URL(path,base),init)
const index=await query('/')
assert.equal(index.status,200)
const html=await index.text()
for (const id of ['mixer','deckA','deckB','trackURL','deckKeyA','deckKeyB','panicBtn']) {
  assert.ok(html.includes('id="'+id+'"'),id)
}
assert.match(html,/ANY@MIXING/)
assert.equal(await (await query('/mix.html')).text(),html)
assert.equal(index.headers.get('x-any-mixing'),'local-v1')
assert.equal(index.headers.get('cache-control'),'no-store')
assert.match(index.headers.get('permissions-policy'),/microphone=\(self\)/)
for (const [k,v] of Object.entries(headers)) assert.equal(index.headers.get(k),v)
const publicFiles=(await readdir('dist',{recursive:true})).map(file=>file.replaceAll('\\','/'))
const served=[]
for(const path of publicFiles.sort()) {
  const item=await stat('dist/'+path)
  if (!item.isFile())continue
  assert.ok(!/(^|\/)(samples|qa|test-output|\.work|yt-dlp)\b|\.(?:mp3|m4a|wav|flac|aiff?|map)$/i.test(path))
  const response=await query('/'+path,{method:'HEAD'})
  assert.equal(response.status,200,path)
  assert.equal(+response.headers.get('content-length'),item.size)
  assert.equal(response.headers.get('cross-origin-embedder-policy'),'require-corp')
  if(path.endsWith('.wasm'))assert.equal(response.headers.get('content-type'),'application/wasm')
  if(/\.m?js$/.test(path))assert.match(response.headers.get('content-type'),/^text\/javascript/)
  const csp=response.headers.get('content-security-policy')
  assert.match(csp,/connect-src 'self';/)
  assert.ok(!csp.includes('https:'))
  served.push(path)
}
const sw=await (await query('/sw.js')).text()
assert.match(sw,/any-mixing-shell-/)
assert.ok(!sw.includes('__VERSION__') && !sw.includes('__SHELL_FILES__'))
for (const path of served.filter(f=>f!=='sw.js')) assert.ok(sw.includes('"/'+path+'"'))
for(const path of ['/yt-dlp/yt-dlp_macos','/yt-dlp/yt-dlp.exe','/runtime/node.exe','/ANY@MIXING.cmd','/yt-dlp/README.md','/scripts/serve.mjs','/src/main.ts','/qa/mono-short.mp3','/samples/song.mp3','/samples/voice.m4a',
    '/.work/phrase.flac','/test-output/mixer.zip','/package-lock.json']) {
  assert.equal((await query(path)).status,404,path)
}
assert.equal((await query('/',{method:'POST'})).status,405)
assert.equal((await query('/api/track')).status,405)
assert.equal((await query('/api/track',{method:'POST'})).status,403)
assert.equal((await query('/api/track',{method:'POST',headers:{Origin:new URL(base).origin,'Content-Type':'application/json'},body:'{}'})).status,400)
console.log('PASS',base,served.length,'production files. MIME, isolation, cache manifest and download route verified.')
