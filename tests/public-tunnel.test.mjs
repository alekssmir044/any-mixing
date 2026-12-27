import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import {once} from 'node:events'
import net from 'node:net'
import test from 'node:test'
import {openTunnel,publicHost} from '../scripts/public-tunnel.mjs'

test('only fully qualified internet names are accepted',()=>{
  assert(publicHost('Audio.Example.org'))
  for (const host of ['localhost','test.localhost','x.LOCAL','music.internal','router.home.arpa',
    '127.0.0.1','0177.1','0x7f.0x1','[::1]','::ffff:127.0.0.1','x..com','-a.net','a-.net',
    'a.com:443','user@host.org','a.com/path','a.com.','a'.repeat(64)+'.net',null]) {
    assert.equal(publicHost(host),false,String(host))
  }
})

test('authenticated CONNECT checks DNS before opening a single pinned TLS connection',async t=>{
  // All DNS responses are simulated. The only possible target is a loopback echo server.
  const echo=net.createServer(socket=>socket.on('error',()=>socket.destroy()).pipe(socket)).listen(0,'127.0.0.1')
  await once(echo,'listening')
  t.after(()=>echo.close())
  let address
  const lookup=t.mock.method(dns,'lookup',async()=>[{address}])
  const dial=t.mock.method(net,'createConnection',()=>new net.Socket().connect(echo.address().port,'127.0.0.1'))
  const tunnel=await openTunnel()
  t.after(()=>tunnel.close())
  const {username,password,port}=new URL(tunnel.url)
  const auth='Basic '+Buffer.from(username+':'+password).toString('base64')
  const connect='CONNECT audio.example.org:443'
  async function send(status,line=connect,credentials=auth) {
    const socket=new net.Socket().connect(Number(port),'127.0.0.1')
    t.after(()=>socket.destroy())
    socket.setTimeout(2500,()=>socket.destroy(Error('Loopback request timed out')))
    socket.write(line+' HTTP/1.1\r\nHost: audio.example.org\r\nProxy-Authorization: '+credentials+'\r\n\r\n')
    const [reply]=await once(socket,'data')
    assert.equal(Number(reply.toString().split(' ')[1]),status)
    return socket
  }
  await send(407,connect,'Basic bogus')
  await send(403,'GET http://audio.example.org/')
  await send(403,'CONNECT audio.example.org:8443')
  await send(403,'CONNECT 127.0.0.1:443')
  assert.equal(lookup.mock.callCount(),0)
  for (address of ['10.0.0.1','127.0.0.1','192.168.3.8','100.64.1.1','172.31.0.1','169.254.169.254',
    '192.0.2.1','198.19.1.1','224.1.2.3','::1','fe80::1','fc00::1','::ffff:127.0.0.1','2001:db8::1','2002::1']) {
    await send(403)
  }
  assert.equal(dial.mock.callCount(),0)
  const before=lookup.mock.callCount()
  address='8.8.8.8'
  const client=await send(200)
  assert.equal(lookup.mock.callCount(),before+1)
  assert.deepEqual(dial.mock.calls[0].arguments[0],{host:address,port:443})
  const handshake=Buffer.from([22,3,1,0,1,1])
  let received=Buffer.alloc(0)
  client.on('data',chunk=>{received=Buffer.concat([received,chunk])})
  client.write(handshake)
  while (received.length<handshake.length) await once(client,'data')
  assert.deepEqual(received,handshake)
  address='2606:4700:4700::1111'
  const plain=await send(200)
  const rejected=once(plain,'close')
  plain.write('GET / HTTP/1.1\r\n\r\n')
  await rejected
  const closed=once(client,'close')
  tunnel.close()
  await closed
})
