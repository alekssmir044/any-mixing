import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {parseBuffer} from 'music-metadata'
import {musicAuth,musicDownload,musicLink,playlistEntries,playlistFolder,selectMP3} from '../scripts/yandex.mjs'

test('Yandex track and playlist links accept only specific hosts and paths',()=>{
  const parse=path=>musicLink(new URL(path,'https://music.yandex.ru/'))
  assert.deepEqual(parse('/album/123/track/009?utm_medium=copy_link'),{id:'009'})
  assert.deepEqual(parse('https://music.yandex.kz/track/456/'),{id:'456'})
  assert.deepEqual(parse('/users/user.name/playlists/123'),{owner:'user.name',kind:'123'})
  assert.deepEqual(parse('/playlists/lk.4647ec67-4461-4897-8508-ae1dd67cba61?utm_source=web'),
    {uuid:'lk.4647ec67-4461-4897-8508-ae1dd67cba61'})
  assert.equal(parse('https://music.yandex.ru.example.org/track/123'),undefined)
  for(const path of ['/track/abc','/artist/1','/users/x%2Fy/playlists/1','/playlists/a.b/c'])assert.throws(()=>parse(path))
})

test('queue preserves order, ignores duplicates and never selects a preview',()=>{
  assert.deepEqual(playlistEntries({trackCount:5,tracks:[{id:7},{track:{id:'3'}},{id:'7'},{}]}),
    {ids:['7','3'],skipped:3})
  const variant={codec:'mp3',downloadInfoUrl:'https://api.music.yandex.net/example',bitrateInKbps:320}
  assert.throws(()=>selectMP3([{...variant,preview:true},variant]))
  const full={...variant,preview:false}
  assert.equal(selectMP3([{...full,bitrateInKbps:128},full]),full)
})

test('device login stays local, redirects omit OAuth and logout invalidates access',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'any-mixing-ym-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  let time=Date.now()
  t.mock.method(Date,'now',()=>time)
  const signal=AbortSignal.timeout(10000)
  const audio=Buffer.alloc(500,1)
  const cdn='https://test.strm.yandex.net/file'
  let redirect=cdn
  t.mock.method(globalThis,'fetch',async(input,opts)=>{
    const url=new URL(input)
    if(url.hostname==='oauth.yandex.ru'){
      if(url.pathname==='/device/code')return Response.json({device_code:'private-device',user_code:'TEST',expires_in:300,interval:5})
      return Response.json({access_token:'private-token',expires_in:3600})
    }
    if(url.pathname==='/file'){
      assert.equal(new Headers(opts.headers).has('authorization'),false)
      if(url.hostname==='api.music.yandex.net')return Response.redirect(redirect,308)
      assert.equal(url.href,cdn)
      return new Response(audio,{headers:{'Content-Type':'audio/mpeg'}})
    }
    assert.equal(new Headers(opts.headers).get('authorization'),'OAuth private-token')
    if(url.pathname==='/tracks')return Response.json({result:[{id:'45',title:'Night',artists:[{name:'Test'}],albums:[{title:'Day'}]}]})
    if(url.pathname==='/tracks/45/download-info')return Response.json({result:[
      {codec:'mp3',preview:false,bitrateInKbps:320,direct:true,downloadInfoUrl:'https://api.music.yandex.net/file'}
    ]})
    throw Error('Unexpected request')
  })
  const auth=await musicAuth({action:'login'},signal)
  assert.doesNotMatch(JSON.stringify(auth),/private/)
  const {session}=auth
  time+=6000
  assert.deepEqual(await musicAuth({action:'check',session},signal),{ready:true})
  const get=()=>musicDownload({id:'45'},session,dir,signal,10000)
  const file=await get()
  assert.equal(file.name,'Test — Night.mp3')
  const saved=await readFile(file.path)
  assert.equal((await parseBuffer(saved,'audio/mpeg')).common.album,'Day')
  assert.deepEqual(saved.subarray(-audio.length),audio)
  const folder=await playlistFolder({title:'../test/x'},['1','45'],dir)
  assert.ok(!folder.name.includes('/'))
  await folder.save('45',file)
  assert.deepEqual(await readFile(join(dir,folder.name,'2 - Test — Night.mp3')),saved)
  await assert.rejects(folder.save('45',file),{code:'EEXIST'})
  await assert.rejects(folder.save('88',file),{status:400})
  redirect='https://127.0.0.1/file'
  await assert.rejects(get(),{status:502})
  await musicAuth({action:'logout',session},signal)
  await assert.rejects(get(),{status:401})
})
