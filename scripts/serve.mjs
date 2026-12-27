import {download} from './download.mjs'
import { createServer } from 'node:http'
import { execFile, execFileSync } from 'node:child_process'
import { statSync, readdirSync } from 'node:fs'
import { resolve, join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { headers, staticFile } from './local-files.mjs'

process.chdir(fileURLToPath(new URL('../',import.meta.url)))
const dist = resolve('dist')
const address = '127.0.0.1'
const port = Number(process.env.PORT || 4174)
const origin = `http://${address}:${port}`
const entry = origin + '/'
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
    res.setHeader('Permissions-Policy','camera=(), microphone=(self), geolocation=()')
    const mime=type[extname(path)]
    if (!mime) return reject(404)
    staticFile(req,res,join(dist,path),mime)
  } catch { if (!res.headersSent) reject(400); else res.destroy() }
})
function openApp() {
  if (process.argv.includes('--open') && process.platform==='darwin') {
    execFile('/usr/bin/open',['-a','Google Chrome',entry],error=>{
      if (error) console.log(`Откройте в браузере ${entry}`)
    })
  }
}
server.on('error',async e=>{
  if (e.code==='EADDRINUSE') {
    // Reopen only an existing mixer, never an unrelated service on this port.
    try {
      const current=await fetch(origin+'/',{method:'HEAD',redirect:'error',signal:AbortSignal.timeout(2000)})
      if (current.ok && current.headers.get(appHeader)===appVersion) {
        console.log(`ANY@MIXING уже запущен · ${entry}`)
        openApp()
        return
      }
    } catch { /* The other listener may not serve HTTP. */ }
    console.error(`Порт ${port} уже занят. Закройте приложение, которое его использует, и повторите запуск.`)
  } else console.error(e.message)
  process.exitCode=1
})
server.listen(port,address,()=>{
  console.log(`ANY@MIXING · ${entry} · остановить Ctrl+C`)
  openApp()
})
