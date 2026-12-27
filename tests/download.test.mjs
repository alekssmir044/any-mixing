import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer,request} from 'node:http'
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
  // Send these headers explicitly. fetch can override both in some runtimes.
  for(const extra of [{host:'other.example.org'},{'sec-fetch-site':'cross-site'}]) {
    const status=await new Promise((resolve,reject)=>{
      request(url,{method:'POST',headers:{...headers,...extra}},res=>{
        res.resume()
        resolve(res.statusCode)
      }).on('error',reject).end(body)
    })
    assert.equal(status,403)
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
    ['File is larger than max-filesize','size'],
    ['Does not pass filter','duration'],
    ['HTTP Error 404','unavailable'],
    ['Failed to extract any player response','other'],
    ['Tunnel connection failed: 403 Forbidden','network'],
    ['unknown problem','other']
  ]) {
    const err=extractionFailure(warning+'ERROR: [youtube] demo: '+cause+' https://example.net/?secret=hidden')
    assert.equal(err.status,422)
    assert.equal(err.code,code)
    assert.doesNotMatch(err.message,/example|hidden|secret|demo/)
  }
})

test('format errors use runtime and token warnings only when relevant',()=>{
  for(const [cause,code] of [['No supported JavaScript runtime','js_runtime'],['Missing PO Token','token_required']]){
    const warning='WARNING: '+cause+'\n'
    assert.equal(extractionFailure(warning+'ERROR: No video formats').code,code)
    assert.equal(extractionFailure(warning+'ERROR: Private video').code,'restricted')
  }
})
