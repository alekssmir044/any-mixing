import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {download,trackURL,extractionFailure} from '../scripts/download.mjs'

test('link import validates one HTTPS track without local addresses or credentials',()=>{
  const link='https://music.youtube.com/watch?v=abcdefghijk&list=PLdemo&index=1'
  assert.equal(trackURL(link),'https://music.youtube.com/watch?v=abcdefghijk')
  const direct='https://audio.example.org/path?q=demo&token=a%2Bb'
  assert.equal(trackURL(direct),direct)
  for(const value of [undefined,null,[],'','-o','file:///tmp/test','http://audio.example.org',
    'https://name:password@host.org','https://127.1/','https://[::1]/','https://home.local/',
    'https://host.org:8080/a','https://host.org/\n','https://www.youtube.com/playlist?list=X','https://host.org/'+'a'.repeat(4097)]) {
    assert.throws(()=>trackURL(value),e=>e.status===400)
  }
})

test('only same-origin JSON POST can request an import and errors never echo links',async t=>{
  const server=createServer((req,res)=>download(req,res,origin))
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const origin='http://127.0.0.1:'+server.address().port
  const headers={origin,'content-type':'application/json'}
  const body=JSON.stringify({url:'https://localhost/private-test'})
  const url=origin+'/api/track'
  assert.equal((await fetch(url)).status,405)
  for (const header of [{},{...headers,origin:'https://other.example.org'},{origin}]) {
    assert.equal((await fetch(url,{method:'POST',headers:header,body})).status,403)
  }
  for(const [payload,status] of [[body,400],['{',400],['null',400],['x'.repeat(9000),413]]){
    const res=await fetch(url,{method:'POST',headers,body:payload})
    assert.equal(res.status,status)
    assert.equal(res.headers.get('cache-control'),'no-store')
    assert.doesNotMatch(await res.text(),/private-test/)
  }
})

test('yt-dlp failures report the final error without exposing the source or credentials',()=>{
  const warning='WARNING: sign in with cookies, HTTP Error 403\nERROR: first failed attempt\n'
  for(const [cause,code] of [
    ['Sign in to confirm you’re not a bot','verification'],
    ['A CAPTCHA challenge before playback','verification'],
    ['HTTP Error 403: Forbidden','forbidden'],
    ['HTTP Error 429','rate_limit'],
    ['Sign in to confirm your age','restricted'],
    ['Requested format is not available','format'],
    ['Tunnel connection failed: 403 Forbidden','network'],
    ['unknown problem','other']
  ]) {
    const err=extractionFailure(warning+'ERROR: [youtube] demo: '+cause+' https://example.net/?secret=hidden')
    assert.equal(err.status,422)
    assert.equal(err.code,code)
    assert.doesNotMatch(err.message,/example|hidden|secret|demo/)
  }
})

test('cloud distinguishes rejection of its YouTube requests from a bad track',()=>{
  const page='WARNING: [youtube] demo: Unable to download webpage: HTTP Error 429: Too Many Requests\n'
  const player='WARNING: [youtube] demo: Unable to download API page: HTTP Error 403: Forbidden\n'
  const final='ERROR: [youtube] demo: Failed to extract any player response'
  const err=extractionFailure(page+player+final,true)
  assert.equal(err.status,503)
  assert.equal(err.code,'youtube_page_429_player_403')
  assert.match(err.message,/YouTube/)
  assert.doesNotMatch(err.message,/demo/)
  assert.equal(extractionFailure(page+final,true).code,'youtube_page_429')
  assert.equal(extractionFailure(player+final,true).code,'youtube_player_403')
  assert.equal(extractionFailure(page+player+final,false).status,422)
  assert.equal(extractionFailure(page+player+'ERROR: [youtube] Private video',true).code,'restricted')
})
