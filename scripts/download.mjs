import {execFile,spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {lstat,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {fileURLToPath} from 'node:url'
import {openTunnel,publicHost} from './public-tunnel.mjs'
import {musicAuth,musicDownload,musicFailure,musicLink} from './yandex.mjs'

const windows=process.platform==='win32'
const executable=windows?'yt-dlp.exe':'yt-dlp_macos'
const binary=fileURLToPath(new URL('../yt-dlp/'+executable,import.meta.url))
function environment(dir) {
  if(!windows)return {PATH:'/usr/bin:/bin',HOME:dir,TMPDIR:dir,LANG:'en_US.UTF-8'}
  const root=process.env.SystemRoot
  return {
    SystemRoot:root,WINDIR:root,PATH:join(root,'System32'),
    TEMP:dir,TMP:dir,HOME:dir,USERPROFILE:dir,APPDATA:dir,LOCALAPPDATA:dir,PYTHONUTF8:'1'
  }
}

function stopDownloader(child) {
  if(!child.pid||child.exitCode!==null||child.signalCode!==null)return
  // The standalone launcher can start a Python child and a JS runtime.
  if(windows) {
    const kill=join(process.env.SystemRoot,'System32','taskkill.exe')
    execFile(kill,['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:5000},error=>{
      if(error && child.exitCode===null && child.signalCode===null)child.kill()
    })
  } else {
    try {process.kill(-child.pid,'SIGKILL')} catch { /* already stopped */ }
  }
}
const limit=120*1024*1024
const types=new Map(Object.entries({
  mp3:'audio/mpeg',m4a:'audio/mp4',flac:'audio/flac',webm:'audio/webm',
  ogg:'audio/ogg',opus:'audio/ogg',aac:'audio/aac',wav:'audio/wav'
}))
const malformed='Вставьте HTTPS-ссылку на один общедоступный трек.'
class Failure extends Error {
  constructor(status,message,code){super(message);this.status=status;this.code=code}
}

export function trackURL(input) {
  if(typeof input!=='string'||input.length>4096||!/^https:\/\//i.test(input)||/[\s\\\x00-\x1f]/.test(input))
    throw new Failure(400,malformed)
  let url
  try {url=new URL(input)} catch {throw new Failure(400,malformed)}
  if(url.username||url.password||url.port||!publicHost(url.hostname))throw new Failure(400,malformed)
  if(/(^|\.)youtube\.com$/.test(url.hostname)||url.hostname==='youtu.be') {
    if(url.pathname==='/playlist') throw new Failure(400,'Вставьте ссылку на отдельную запись из плейлиста.')
    for(const key of ['list','index','start_radio'])url.searchParams.delete(key)
  }
  return url.href
}

// Keep errors and logs free of source URLs, temporary credentials and stderr.
// A recoverable warning (e.g. cookies for one player) may precede the real error.
export function extractionFailure(stderr) {
  const last=stderr.split(/\r?\n/).findLast(line=>/^ERROR:/i.test(line))
  const detail=last || stderr
  const failure=(code,message)=>new Failure(422,message,code)
  if(/confirm (?:that )?you.re not a bot|captcha challenge|confirm you are not a bot/i.test(detail))
    return failure('verification','Источник требует подтверждения, что запрос отправил человек. Можно добавить аудиофайл с устройства.')
  if(/HTTP Error 429|too many requests|content isn.t available, try again later/i.test(detail))
    return failure('rate_limit','Источник временно ограничил число запросов. Попробуйте позже.')
  if(/larger than|max.file.?size|too large/i.test(detail))return failure('size','Трек больше 120 МБ.')
  if(/duration|does not pass filter/i.test(detail))return failure('duration','Выберите одну запись до 60 минут без прямой трансляции.')
  if(/video is unavailable|HTTP Error 404/i.test(detail))return failure('unavailable','Запись недоступна. Проверьте ссылку или выберите другую запись.')
  if(/tunnel connection failed|timed out|network is unreachable|unable to connect|connection refused/i.test(detail))
    return failure('network','Источник не ответил. Проверьте соединение и ссылку.')
  if(/HTTP Error 403|forbidden/i.test(detail))return failure('forbidden','Источник отклонил запрос на скачивание (403). Можно добавить аудиофайл с устройства.')
  if(/private|sign.in|login|HTTP Error 401|not available in your country/i.test(detail))
    return failure('restricted','Источник ограничил доступ. Нужна открытая запись без входа в аккаунт.')
  if(/unsupported url|requested format is not available|no video formats|only images/i.test(detail)) {
    const code=/challenge solving failed|no supported javascript runtime/i.test(stderr)?'js_runtime':
      /PO token/i.test(stderr)?'token_required':'format'
    return failure(code,'Нет отдельной аудиодорожки. Попробуйте другую ссылку на трек.')
  }
  return failure('other','Не удалось скачать трек. Проверьте ссылку и доступность записи.')
}

// All arguments are fixed except the validated URL after "--", a private
// loopback proxy and the Node binary that already runs this application.
async function fetchAudio(url,dir,proxy,signal) {
  signal.throwIfAborted()
  const args=[
    '--ignore-config','--no-plugin-dirs','--no-cache-dir','--no-remote-components',
    '--no-js-runtimes','--js-runtimes','node:'+process.execPath,'--proxy',proxy,
    '--no-playlist','--playlist-items','1','--no-progress','--no-simulate',
    '--socket-timeout','20','--retries','2','--fragment-retries','2',
    '--max-filesize',String(limit),'--match-filter','!is_live & !is_upcoming & duration <=? 3600',
    '--fixup','never','--hls-prefer-native','--no-colors','--encoding','utf-8',
    '-f','ba[ext=m4a]/ba[ext=mp3]/ba[ext=flac]/ba/b[ext=mp3]/b[ext=m4a]/b[ext=flac]/b[ext=wav]/b[ext=ogg]',
    '--print','after_move:%(.{title,ext,id,extractor_key})j','-o','source.%(ext)s','--',url
  ]
  const output=await new Promise((resolve,reject)=>{
    const child=spawn(binary,args,{
      cwd:dir,detached:!windows,windowsHide:true,stdio:['ignore','pipe','pipe'],
      env:environment(dir)
    })
    let stdout='',stderr='',stopping=false
    const stop=()=>{
      if(stopping)return
      stopping=true
      stopDownloader(child)
    }
    signal.addEventListener('abort',stop,{once:true})
    child.stdout.setEncoding('utf8').on('data',chunk=>{
      stdout+=chunk
      if(stdout.length>65536)stop()
    })
    child.stderr.setEncoding('utf8').on('data',chunk=>{stderr=(stderr+chunk).slice(-8192)})
    child.on('error',()=>reject(new Failure(503,'Проверьте файл yt-dlp/'+executable+' и права на запуск.')))
    child.on('close',code=>{
      signal.removeEventListener('abort',stop)
      if(signal.aborted)return reject(signal.reason)
      if(code!==0||!stdout.trim())return reject(extractionFailure(stderr))
      try {resolve(JSON.parse(stdout.trim()))} catch {reject(new Failure(422,'Выберите одну запись без плейлиста.'))}
    })
  })
  const {ext,title,extractor_key,id}=output
  if(!types.has(ext))throw new Failure(422,'Этот аудиоформат пока не поддерживается.')
  const path=join(dir,'source.'+ext)
  const file=await lstat(path).catch(()=>null)
  if(!file?.isFile()||file.size<32||file.size>limit)throw new Failure(422,'Нужна запись до 120 МБ и до 60 минут.')
  const safeTitle=Array.from(String(title||'Трек').normalize('NFC')
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/g,' ')
    .replace(/\s+/g,' ').replace(/^\.+|[. ]+$/g,'').trim()).slice(0,100).join('') || 'Трек'
  const identity=extractor_key && extractor_key!=='Generic' && id ? extractor_key+':'+id : url
  return {path,size:file.size,type:types.get(ext),name:safeTitle+'.'+ext,
    key:createHash('sha256').update(identity).digest('hex').slice(0,32)}
}

let busy=false
export async function download(req,res,origin) {
  const fail=(status,message)=>{
    if(res.destroyed||res.headersSent)return
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
    res.end(JSON.stringify({message}))
  }
  if(req.method!=='POST')return fail(405,'Нужен POST.')
  if(req.headers.origin!==origin || req.headers['content-type']!=='application/json')return fail(403,'Откройте микшер и попробуйте снова.')
  if(req.headers.host!==new URL(origin).host ||
    (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site']!=='same-origin'))
    return fail(403,'Откройте приложение по локальному адресу.')
  if(Number(req.headers['content-length'])>8192)return fail(413,malformed)
  const ctrl=new AbortController()
  res.on('close',()=>ctrl.abort())
  const timeout=setTimeout(()=>ctrl.abort(new Failure(504,'Источник слишком долго не отвечает. Повторите загрузку.')),180000)
  let dir,proxy,locked=false,yandex=false
  function json(data) {
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
    res.end(JSON.stringify(data))
  }
  try {
    const chunks=[]
    let bytes=0
    for await(const chunk of req.iterator({destroyOnReturn:false})) {
      bytes+=chunk.length
      if(bytes>8192)throw new Failure(413,malformed)
      chunks.push(chunk)
    }
    const data=Buffer.concat(chunks).toString('utf8')
    let body
    try {body=JSON.parse(data)} catch {throw new Failure(400,malformed)}
    if(['login','check','logout'].includes(body?.action)){
      yandex=true
      return json(await musicAuth(body,ctrl.signal))
    }
    const url=trackURL(body?.url)
    ctrl.signal.throwIfAborted()
    if(busy)throw new Failure(409,'Сервис занят. Повторите через несколько секунд.')
    if(!windows && process.platform!=='darwin')throw new Failure(503,'Загрузка по ссылке доступна в сборках для Windows и macOS.')
    yandex=true
    const link=musicLink(new URL(url))
    yandex=!!link
    locked=busy=true
    if(link&&!link.id)return json(await musicDownload(link,body.session,null,ctrl.signal,limit,body.destination))
    dir=await mkdtemp(join(tmpdir(),'any-mixing-'))
    if(!link)proxy=await openTunnel()
    const file=link?await musicDownload(link,body.session,dir,ctrl.signal,limit,body.destination):await fetchAudio(url,dir,proxy.url,ctrl.signal)
    ctrl.signal.throwIfAborted()
    res.writeHead(200,{'Content-Type':file.type,'Content-Length':file.size,
      'Cache-Control':'no-store','X-Track-Name':encodeURIComponent(file.name),'X-Track-Key':file.key,
      'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.name)})
    await pipeline(createReadStream(file.path),res,{signal:ctrl.signal})
  } catch(e) {
    if(ctrl.signal.reason instanceof Failure)fail(ctrl.signal.reason.status,ctrl.signal.reason.message)
    else if(e instanceof Failure)fail(e.status,e.message)
    else if(yandex){
      const error=musicFailure(e)
      fail(error.status,error.message)
    }
    else fail(500,'Загрузка прервалась. Проверьте свободное место и повторите попытку.')
  } finally {
    clearTimeout(timeout)
    proxy?.close()
    if(locked)busy=false
    if(dir)await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:120}).catch(()=>{})
  }
}
