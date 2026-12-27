import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {writeFile,access} from 'node:fs/promises'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {cloudServer,makePolicy} from '../scripts/cloud.mjs'
import {supportedPage} from '../src/mixer/providers.js'
import {clicks} from './browser/clicks.mjs'

const origin='https://alekssmir044.github.io'
const url='https://www.youtube.com/watch?v=zzzzzzzzzzz'
const headers={origin,'content-type':'application/json'}
const ok=link=>supportedPage(new URL(link))

test('only recognized player pages go to the server',()=>{
  for(const link of [url,'https://youtu.be/zzzzzzzzzzz','https://test.bandcamp.com/track/pulse',
    'https://soundcloud.com/test/pulse','https://commons.wikimedia.org/wiki/File:440.ogg',
    'https://archive.org/details/test'])assert(ok(link),link)
  for(const link of ['https://youtube.com.example.org/video','https://notyoutube.com/video',
    'https://www.youtube.com:8443/video','https://name@www.youtube.com/watch','https://youtube.com/audio%2Emp3',
    url+'&X-Amz-Signature=secret',url+'&access_token=secret','http://youtube.com/watch',
    'https://archive.org/download/example','https://127.0.0.1/','https://audio.example.org/a.mp3'])assert(!ok(link),link)
})

test('temporary limits cover requests per client, all users and total response bytes',()=>{
  let now=0
  const policy=makePolicy(()=>now)
  const check=(addr)=>policy.check({headers:{'x-forwarded-for':'192.0.2.1, '+addr}},new URL(url))
  for(let i=0;i<12;i++)check('192.0.2.2')
  assert.throws(()=>check('192.0.2.2'),{status:429})
  for(let i=0;i<18;i++)check('192.0.2.'+(3+i))
  assert.throws(()=>check('192.0.2.30'),{status:429})
  now+=600001
  check('192.0.2.30')
  policy.reserve(120*1024*1024)
  assert.throws(()=>policy.reserve(9*1024*1024),{status:429})
  policy.reserve(8*1024*1024)
  assert.throws(()=>check('192.0.2.30'),{status:429})
  now+=86400000
  check('192.0.2.30')
})

test('cloud accepts the mixer origin and returns one temporary audio file',async t=>{
  const data=clicks(120,2)
  const started=Promise.withResolvers(),release=Promise.withResolvers()
  let calls=0
  const server=cloudServer(async (link,dir,proxy,signal,hosted)=>{
    calls++
    assert(hosted && !signal.aborted)
    assert.equal(link,url)
    const path=join(dir,'pulse.wav')
    await writeFile(path,data)
    started.resolve(path)
    await release.promise
    return {path,name:'Пульс.wav',key:'track',type:'audio/wav',size:data.length}
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{release.resolve();server.close()})
  const host='http://127.0.0.1:'+server.address().port
  const api=host+'/api/track'
  const post=(link,override={})=>fetch(api,{method:'POST',body:JSON.stringify({url:link}),headers:{...headers,...override}})
  assert.equal((await fetch(host+'/healthz')).status,200)
  const preflight=await fetch(api,{method:'OPTIONS',headers:{origin,'access-control-request-method':'POST'}})
  assert.equal(preflight.status,204)
  assert.equal(preflight.headers.get('access-control-allow-origin'),origin)
  const denied=await post(url,{origin:'https://other.example.org'})
  assert.equal(denied.status,403)
  assert(!denied.headers.has('access-control-allow-origin'))
  assert.equal((await post('https://other.example.org/watch')).status,400)
  assert.equal((await post(url,{'content-type':'text/plain'})).status,403)
  assert.equal((await post('X'.repeat(9000))).status,413)
  assert.equal(calls,0)
  const result=post(url+'&list=other')
  const path=await started.promise
  assert.equal((await post(url)).status,409)
  release.resolve()
  const res=await result
  assert.equal(res.status,200)
  assert.equal(res.headers.get('access-control-allow-origin'),origin)
  assert.match(res.headers.get('access-control-expose-headers'),/x-track-name/i)
  assert.equal(res.headers.get('x-track-key'),'track')
  assert.equal(decodeURIComponent(res.headers.get('x-track-name')),'Пульс.wav')
  assert.equal(res.headers.get('cache-control'),'no-store')
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),data)
  assert.equal(calls,1)
  for(let i=0;i<30 && await access(path).then(()=>true,()=>false);i++)await delay(20)
  await assert.rejects(access(path),{code:'ENOENT'})
})
