import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const builtin = join(homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs')
const pw = process.env.PLAYWRIGHT_MODULE || (existsSync(builtin) && builtin)
const {chromium} = await import(pw?pathToFileURL(resolve(pw)).href:'playwright')
export const base=process.env.BASE || 'http://127.0.0.1:4174/'
export const out=resolve('test-output')
export async function launch(label,{allowTrackImport=false,fixtureOrigin=null,mockTrackApi=null}={}) {
  await mkdir(join(out,'visual'),{recursive:true})
  const profile=process.env.PROFILE || await mkdtemp(join(out,'chrome-'))
  if (![out,resolve('.work')].some(root=>resolve(profile).startsWith(root+'/'))) throw Error('Disposable test profiles only')
  const ctx=await chromium.launchPersistentContext(profile,{
    // Keep service workers from bypassing the cloud test's request interception.
    serviceWorkers:mockTrackApi?'block':'allow',
    channel:'chrome',headless:true,args:['--disable-background-networking','--enable-precise-memory-info'],
    viewport:{width:Number(process.env.WIDTH)||1440,height:900},locale:'ru-RU',acceptDownloads:true
  })
  const page=ctx.pages()[0], origin=new URL(base).origin
  const issues=[], requests=[],workers=[]
  const log=(...a)=>console.log(((Date.now()-t0)/1e3).toFixed(2),...a)
  const t0=Date.now()
  page.setDefaultTimeout(15000)
  page.on('pageerror',err=>{log('page error',err.message);issues.push(err.message)})
  page.on('console',m=>{
    if (m.type()==='error'||m.type()==='warning') log(m.type(),m.text().slice(0,200))
    if (/content security policy/i.test(m.text())) issues.push(m.text().slice(0,150))
  })
  page.on('worker',worker=>{workers.push(new URL(worker.url()).pathname)})
  ctx.on('requestfailed',req=>log('failed request',new URL(req.url()).origin,req.failure()?.errorText))
  ctx.on('request',req=>{
    const url=new URL(req.url())
    if (url.protocol==='data:'||url.protocol==='blob:') return
    if (fixtureOrigin && url.origin===fixtureOrigin && req.method()==='GET') return
    if (url.href===mockTrackApi && ['POST','OPTIONS'].includes(req.method())) return
    if (allowTrackImport && url.origin===origin && url.pathname==='/api/track' && req.method()==='POST') return
    if (url.origin!==origin || !['HEAD','GET'].includes(req.method())) {
      log('unexpected request',req.method(),url.origin)
      issues.push('Unexpected request to '+url.origin)
    }
    requests.push(url.pathname)
  })
  async function snapshot(id,fullPage=true) {
    await page.evaluate(()=>document.fonts.ready)
    await page.waitForTimeout(140)
    await page.screenshot({path:join(out,'visual',label+'-'+id+'.png'),fullPage})
    const [viewport,actual]=await page.evaluate(()=>[innerWidth,document.documentElement.scrollWidth])
    assert.equal(viewport,actual,'Horizontal overflow')
  }
  async function finish(failed) {
    if (failed) {
      log('last state',(await page.locator('body').innerText().catch(()=>'' )).slice(0,1200))
      await snapshot('failure',false).catch(()=>{})
    }
    log('network requests',requests.length,'unique URLs',new Set(requests).size,'problems',issues.length)
    await writeFile(join(out,label+'-network.json'),JSON.stringify({requests,workers,issues},null,2))
    await ctx.close()
    if (!failed) assert.deepEqual(issues,[])
  }
  return {page,ctx,snapshot,finish}
}
