// Run after npm run build:pages. No deployed files or real browser profiles change.
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {mkdir,mkdtemp,readdir,readFile,rm} from 'node:fs/promises'
import {extname,join,relative,resolve,sep} from 'node:path'
import {clicks} from './clicks.mjs'

const root=resolve('.work/pages/any-mixing')
const scope='/any-mixing/'
const first=new Map()
for(const file of await readdir(root,{recursive:true,withFileTypes:true})){
  if(!file.isFile())continue
  const path=join(file.parentPath,file.name)
  first.set(relative(root,path).split(sep).join('/'),await readFile(path))
}
const html=first.get('index.html').toString()
const version=html.match(/data-version="([a-f0-9]{20})"/)?.[1]
const entry=html.match(/assets\/index-[\w-]+\.js/)?.[0]
assert(version && first.has(entry),'Build the versioned Pages app first')
const next=version==='b'.repeat(20)?'c'.repeat(20):'b'.repeat(20)
const nextEntry='assets/index-'+next.slice(0,8)+'.js'
const title='ANY@MIXING · Build B'
const second=new Map()
for(const [file,body] of first){
  if(!/\.(js|html)$/.test(file)){second.set(file,body);continue}
  let source=body.toString().replaceAll(version,next).replaceAll(entry,nextEntry)
  if(file.endsWith('.html'))source=source.replace(/<title>.*?<\/title>/,'<title>'+title+'</title>')
  if(file===entry)source+='\nwindow.buildB=true\n'
  if(file==='bpm-worker.js')source+='\n// Build B\n'
  second.set(file===entry?nextEntry:file,source)
}
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'}
let build=first,unavailable=false,failures=0
const server=createServer((req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname
  if(!path.startsWith(scope))return res.writeHead(404).end()
  const file=path.slice(scope.length)||'index.html'
  if(unavailable && file==='index.html'){
    failures++
    return res.writeHead(503,{'Cache-Control':'no-store'}).end('Unavailable')
  }
  if(!build.has(file))return res.writeHead(404).end()
  res.writeHead(200,{'Content-Type':mime[extname(file)]||'application/octet-stream',
    'Cache-Control':'public, max-age=600'}).end(build.get(file))
})

await mkdir('test-output',{recursive:true})
const profile=await mkdtemp(resolve('test-output/update-'))
let run,failed=true
try {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  process.env.BASE='http://127.0.0.1:'+server.address().port+scope
  process.env.PROFILE=profile
  const {launch,base}=await import('./chrome.mjs')
  run=await launch('updates')
  const {ctx,page}=run
  let oldLoads=0,newLoads=0
  page.on('domcontentloaded',()=>oldLoads++)
  await page.goto(base)
  await page.waitForSelector('#mixer')
  await page.waitForFunction(()=>navigator.serviceWorker.controller?.state==='activated')
  assert.equal(await page.evaluate(()=>navigator.serviceWorker.controller.scriptURL),base+'sw.js?v='+version)
  await page.locator('#filesInput').setInputFiles({
    name:'Pulse.wav',mimeType:'audio/wav',buffer:clicks(120)
  })
  await page.waitForFunction(()=>window.__ANY_MIX__.getState().decks.A.hasBuffer)

  // Keep the first tab open, including its loaded track, throughout the upgrade.
  build=second
  const fresh=await ctx.newPage()
  const errors=[]
  fresh.on('pageerror',e=>errors.push(e.message))
  fresh.on('domcontentloaded',()=>newLoads++)
  async function check(response,loads){
    assert.equal(response.status(),200)
    await fresh.waitForSelector('#mixer',{timeout:15000})
    assert.equal(await fresh.title(),title)
    assert.equal(await fresh.getAttribute('html','data-version'),next)
    assert(await fresh.evaluate(()=>window.buildB),'Build B JavaScript did not run')
    assert.equal(newLoads,loads,'Unexpected automatic reload')
    assert.equal(oldLoads,1,'Original tab was reloaded')
  }
  await check(await fresh.goto(base),1)
  await page.waitForFunction(url=>{
    const current=navigator.serviceWorker.controller
    return current?.state==='activated' && current.scriptURL===url
  },base+'sw.js?v='+next,{polling:100})
  await check(await fresh.goto(base+'index.html'),2)
  await check(await fresh.reload(),3)

  unavailable=true
  await check(await fresh.reload(),4)
  assert(failures>0,'The HTTP 503 fallback was not exercised')
  unavailable=false
  await ctx.setOffline(true)
  const offline=await fresh.reload()
  assert(offline.fromServiceWorker())
  await check(offline,5)
  const worker=await fresh.evaluate(async url=>(await fetch(url)).text(),'bpm-worker.js?v='+next)
  assert.match(worker,/\/\/ Build B/)
  assert.equal(await page.getAttribute('html','data-version'),version)
  assert(await page.evaluate(()=>window.__ANY_MIX__.getState().decks.A.hasBuffer))
  assert.deepEqual(errors,[])
  failed=false
} finally {
  try {
    if(run)await run.finish(failed)
  } finally {
    server.close()
    await rm(profile,{force:true,recursive:true})
  }
}
console.log('PASS fresh build on open, retained deck, no reload loops, HTTP 503 and offline fallback')
