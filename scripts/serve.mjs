import {download} from './download.mjs'
import { createServer } from 'node:http'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { statSync, readdirSync, readFileSync } from 'node:fs'
import { resolve, join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { headers, staticFile } from './local-files.mjs'

process.chdir(fileURLToPath(new URL('../',import.meta.url)))
const dist = resolve('dist')
const address = '127.0.0.1'
const open = process.argv.includes('--open')
const firstPort = Number(process.env.PORT || 4174)
let port = firstPort
let origin = `http://${address}:${port}`
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Некорректный порт')
function modified(path) {
  const st = statSync(path,{throwIfNoEntry:false})
  if (!st) return 0
  if (!st.isDirectory()) return st.mtimeMs
  return Math.max(st.mtimeMs,...readdirSync(path).map(f=>modified(join(path,f))))
}
const built=modified('dist/index.html') && modified('dist/sw.js')
const tools=modified('node_modules/typescript/bin/tsc') && modified('node_modules/vite/bin/vite.js')
if (!built && !tools) {
  console.error('Нет готовой сборки. Выполните npm ci в папке приложения и повторите запуск.')
  process.exit(1)
}
if (!built || tools && ['index.html','src','scripts','public','licenses','package.json','package-lock.json','tsconfig.json','vite.config.mjs'].some(path=>modified(path)>built)) {
  console.log('Готовим локальную сборку…')
  execFileSync(process.execPath,['node_modules/typescript/bin/tsc','--noEmit'],{stdio:'inherit'})
  execFileSync(process.execPath,['node_modules/vite/bin/vite.js','build'],{stdio:'inherit'})
  await import('./offline.mjs')
}
const type={
  '.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8',
  '.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8',
  '.woff2':'font/woff2','.wasm':'application/wasm','.svg':'image/svg+xml','.txt':'text/plain; charset=utf-8'
}
const policy = [
  "default-src 'self'", "base-uri 'none'", "object-src 'none'", "form-action 'none'",
  "frame-ancestors 'none'", "script-src 'self' 'wasm-unsafe-eval'", "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'", "connect-src 'self'", "media-src 'self' blob:"
].join('; ')
const appHeader = 'X-Any-Mixing'
const appVersion = 'local-v1'
const build = createHash('sha256').update(readFileSync('dist/sw.js'))
  .update(readFileSync('scripts/download.mjs')).update(readFileSync('scripts/public-tunnel.mjs'))
  .update(readFileSync('scripts/yandex.mjs')).digest('hex').slice(0,20)
const server=createServer((req,res)=>{
  function reject(code) { res.writeHead(code,{'Content-Type':'text/plain'}).end(String(code)) }
  try {
    if (req.headers.host !== `${address}:${port}`) return reject(403)
    if (req.url==='/api/track') {
      for (const [k,v] of Object.entries(headers)) res.setHeader(k,v)
      return void download(req,res,origin)
    }
    if (!['GET','HEAD'].includes(req.method)) return reject(405)
    if (req.headers['sec-fetch-site']==='cross-site' && req.headers['sec-fetch-mode']!=='navigate') return reject(403)
    const url=new URL(req.url,origin)
    if (url.origin !== origin) return reject(403)
    const path = ['/', '/mix.html'].includes(url.pathname) ? '/index.html' : decodeURIComponent(url.pathname)
    if (!/^\/[a-zA-Z0-9._/-]+$/.test(path) || path.includes('..') || path.includes('/.')) return reject(404)
    for (const [k,v] of Object.entries(headers)) res.setHeader(k,v)
    res.setHeader('Content-Security-Policy',policy)
    res.setHeader(appHeader,appVersion)
    res.setHeader('X-Any-Mixing-Build',build)
    res.setHeader('Permissions-Policy','camera=(), microphone=(self), geolocation=()')
    const mime=type[extname(path)]
    if (!mime) return reject(404)
    staticFile(req,res,join(dist,path),mime)
  } catch { if (!res.headersSent) reject(400); else res.destroy() }
})
function openApp() {
  if (!open) return
  const entry=origin+'/'
  if (process.platform==='darwin') {
    execFile('/usr/bin/open',['-a','Google Chrome',entry],error=>{
      if (error) execFile('/usr/bin/open',[entry],failed=>{
        if(failed)console.log(`Откройте в браузере ${entry}`)
      })
    })
  } else if (process.platform==='win32') {
    // Both browsers support writable directory handles and audio output selection.
    // Launch directly, without passing the folder name or URL through cmd.exe.
    const roots=[process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA].filter(Boolean)
    const browsers=['Google/Chrome/Application/chrome.exe','Microsoft/Edge/Application/msedge.exe']
      .flatMap(file=>roots.map(root=>join(root,file)))
    const shell=join(process.env.SystemRoot,'explorer.exe')
    browsers.push(shell)
    function launchNext() {
      const exe=browsers.shift()
      if (!exe) return console.log(`Откройте в браузере ${entry}`)
      if (!statSync(exe,{throwIfNoEntry:false})?.isFile()) return launchNext()
      // On a fresh Windows profile, Chrome otherwise opens its welcome page
      // before showing the mixer. Pass only the URL to the system handler.
      const args=exe===shell?[entry]:['--no-first-run',entry]
      const browser=spawn(exe,args,{detached:true,stdio:'ignore'})
      browser.once('error',launchNext)
      browser.unref()
    }
    launchNext()
  }
}
server.on('error',async e=>{
  if (e.code==='EADDRINUSE' || e.code==='EACCES') {
    // Reopen only an existing mixer, never an unrelated service on this port.
    try {
      const current=await fetch(origin+'/',{method:'HEAD',redirect:'error',signal:AbortSignal.timeout(2000)})
      if (current.ok && current.headers.get(appHeader)===appVersion && current.headers.get('X-Any-Mixing-Build')===build) {
        console.log(`ANY@MIXING уже запущен · ${origin}/`)
        openApp()
        return
      }
    } catch { /* The other listener may not serve HTTP. */ }
    // Windows may reserve a range of ports. Keep explicit PORT values strict.
    if (open && process.platform==='win32' && !process.env.PORT && port-firstPort<9) {
      port++
      origin=`http://${address}:${port}`
      server.listen(port,address)
      return
    }
    console.error(`Порт ${port} уже занят. Закройте приложение, которое его использует, и повторите запуск.`)
  } else console.error(e.message)
  process.exitCode=1
})
server.once('listening',()=>{
  console.log(`ANY@MIXING · ${origin}/ · остановить Ctrl+C`)
  openApp()
})
// Closing the response aborts any download and releases its temporary files.
function shutdown() {
  server.close()
  server.closeAllConnections()
}
process.once('SIGINT',shutdown)
process.once('SIGTERM',shutdown)
if (process.platform==='win32')process.once('SIGHUP',shutdown)
server.listen(port,address)
