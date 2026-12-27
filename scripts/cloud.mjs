import {createServer} from 'node:http'
import {isIP} from 'node:net'
import {pathToFileURL} from 'node:url'
import {Failure,handleTrack} from './download.mjs'
import {supportedPage} from '../src/mixer/providers.js'

const origin='https://alekssmir044.github.io'
const day=86400000
const allowance=128*1024*1024

// Best-effort limits for one free instance. State expires with the process.
// CORS is a browser boundary, not authentication. Also cap all clients together.
export function makePolicy(now=Date.now) {
  let starts=[],transfers=[]
  return {
    check(req,url) {
      if(!supportedPage(url))throw new Failure(400,'Вставьте ссылку на отдельную открытую запись с поддерживаемого сайта.')
      const forwarded=req.headers['x-forwarded-for']?.split(',').at(-1)?.trim()
      const client=isIP(forwarded||'')?forwarded:req.socket.remoteAddress
      const t=now()
      starts=starts.filter(job=>t-job.time<600000)
      if(starts.length>=30 || starts.filter(job=>job.client===client).length>=12)
        throw new Failure(429,'Слишком много запросов. Повторите через несколько минут.')
      starts.push({client,time:t})
      this.reserve(0)
    },
    reserve(size) {
      const t=now()
      transfers=transfers.filter(job=>t-job.time<day)
      const used=transfers.reduce((sum,job)=>sum+job.size,0)
      if(used>=allowance || used+size>allowance)
        throw new Failure(429,'Лимит облачных загрузок исчерпан. Попробуйте позже или добавьте файл.')
      if(size)transfers.push({size,time:t})
    }
  }
}

export function cloudServer(extract) {
  const hosted=makePolicy()
  const server=createServer({requestTimeout:12000,headersTimeout:10000},(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'")
    if(req.url==='/healthz' && ['GET','HEAD'].includes(req.method)) {
      res.writeHead(200,{'Content-Type':'application/json'}).end('{"ok":true}')
      return
    }
    if(req.url!=='/api/track')return res.writeHead(404).end()
    res.setHeader('Vary','Origin')
    if(req.headers.origin!==origin)return res.writeHead(403).end()
    res.setHeader('Access-Control-Allow-Origin',origin)
    res.setHeader('Access-Control-Expose-Headers','X-Track-Key, X-Track-Name')
    if(req.method==='OPTIONS') {
      if(req.headers['access-control-request-method']!=='POST')return res.writeHead(405).end()
      res.writeHead(204,{
        'Access-Control-Allow-Methods':'POST',
        'Access-Control-Allow-Headers':'Content-Type',
        'Access-Control-Max-Age':'600'
      }).end()
      return
    }
    void handleTrack(req,res,{origin,hosted,extract})
  })
  server.maxConnections=64
  server.setTimeout(200000)
  return server
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const port=Number(process.env.PORT||10000)
  cloudServer().listen(port,'0.0.0.0',()=>console.log('ANY@MIXING track API ready on port',port))
}
