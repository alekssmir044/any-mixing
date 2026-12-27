import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {download,trackURL} from '../scripts/download.mjs'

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
