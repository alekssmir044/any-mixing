import {randomBytes} from 'node:crypto'
import dgram from 'node:dgram'
import dns from 'node:dns/promises'
import {once} from 'node:events'
import {createServer} from 'node:http'
import net from 'node:net'
import os from 'node:os'

export function publicHost(hostname) {
  if (typeof hostname!=='string' || hostname.length>253) return false
  const labels=hostname.toLowerCase().split('.')
  const tld=labels.at(-1)
  return labels.length>1 && /^[a-z][a-z0-9-]+$/.test(tld)
    && !['local','internal','localhost','localdomain','home','lan','corp','arpa','onion','test','invalid','example'].includes(tld)
    && labels.every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

// Exclude special-use networks. IPv6 must additionally be global unicast.
const excluded=new net.BlockList()
for (const cidr of [
  '0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
  '192.0.0.0/24','192.0.2.0/24','192.31.196.0/24','192.52.193.0/24','192.88.99.0/24',
  '192.168.0.0/16','192.175.48.0/24','198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3',
  '2001::/23','2001:db8::/32','2002::/16','2620:4f:8000::/48','3fff::/20'
]) {
  const [ip,bits]=cidr.split('/')
  excluded.addSubnet(ip,Number(bits),net.isIPv6(ip)?'ipv6':'ipv4')
}
function routable({address}) {
  if (net.isIPv4(address)) return !excluded.check(address)
  return net.isIPv6(address) && /^[23][0-9a-f]{3}:/i.test(address)
    && !address.includes('%') && !excluded.check(address,'ipv6')
}

// INCY on macOS returns synthetic 240.x addresses. Keep these out of the
// public address list and require a tunnel route for each YouTube connection.
const youtubeHost=/(?:^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com|ytimg\.com|youtubei?\.googleapis\.com)$/i
async function target(hostname,addresses) {
  const synthetic=addresses.find(({address})=>net.isIPv4(address) && address.startsWith('240.'))
  if (synthetic && os.platform()==='darwin' && youtubeHost.test(hostname)) {
    // UDP connect selects the route's source address without sending a packet.
    const probe=dgram.createSocket('udp4')
    try {
      probe.connect(443,synthetic.address)
      await once(probe,'connect')
      const localAddress=probe.address().address
      const tunnel=Object.entries(os.networkInterfaces()).some(([name,ips])=>
        /^utun\d+$/.test(name) && ips.some(ip=>ip.address===localAddress))
      if (!tunnel) return
      return {host:synthetic.address,port:443,localAddress}
    } finally {probe.close()}
  }
  const selected=addresses.find(routable)
  if (selected) return {host:selected.address,port:443}
}

export async function openTunnel() {
  const credentials='user:'+randomBytes(24).toString('hex')
  const auth='Basic '+Buffer.from(credentials).toString('base64')
  const sockets=new Set()
  function track(socket) {
    sockets.add(socket)
    socket.once('close',()=>sockets.delete(socket))
    socket.on('error',()=>socket.destroy())
    socket.setTimeout(45000,()=>socket.destroy())
  }
  const server=createServer((req,res)=>res.writeHead(403,{Connection:'close'}).end())
  server.on('connection',track)
  server.on('connect',async (req,client,head)=>{
    const deny=(status)=>client.end('HTTP/1.1 '+status+'\r\nConnection: close\r\n\r\n')
    if (req.headers['proxy-authorization']!==auth) return deny('407 Proxy Authentication Required')
    const match=/^([a-z0-9.-]+):443$/i.exec(req.url)
    if (!match || !publicHost(match[1])) return deny('403 Forbidden')
    try {
      // Pin the checked numeric address, including on each subsequent redirect.
      const addresses=await dns.lookup(match[1],{all:true,order:'ipv4first'})
      const selected=await target(match[1],addresses)
      if (!server.listening || client.destroyed) return
      if (!selected) return deny('403 Forbidden')
      const peer=net.createConnection(selected)
      track(peer)
      client.once('close',()=>peer.destroy())
      peer.once('close',()=>client.destroy())
      peer.once('connect',()=>{
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) client.unshift(head)
        // Only pass a TLS handshake, leaving certificate checks to the client.
        client.on('readable',function handshake(){
          const prefix=client.read(3)
          if (!prefix) return
          client.off('readable',handshake)
          if (prefix[0]!==22 || prefix[1]!==3 || prefix[2]>3) return client.destroy()
          peer.write(prefix)
          client.pipe(peer).pipe(client)
        })
      })
    } catch {deny('502 Bad Gateway')}
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return {
    url:`http://${credentials}@127.0.0.1:${server.address().port}`,
    close() {
      server.close()
      for (const socket of sockets) socket.destroy()
    }
  }
}
