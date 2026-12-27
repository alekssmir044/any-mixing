import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {lstat,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {fileURLToPath} from 'node:url'
import {openTunnel,publicHost} from './public-tunnel.mjs'

const macBinary=fileURLToPath(new URL('../yt-dlp/yt-dlp_macos',import.meta.url))
const linuxBinary=fileURLToPath(new URL('../yt-dlp/yt-dlp_linux',import.meta.url))
const extractors='youtube,youtubeytbe,soundcloud,soundcloud:set,soundcloud:related,bandcamp,vimeo,tiktok,vm.tiktok,vk,vk:wallpost,rutube,rutube:embed,mixcloud,dailymotion,wikimedia.org,archive.org'
const limit=120*1024*1024
const types=new Map(Object.entries({
  mp3:'audio/mpeg',m4a:'audio/mp4',flac:'audio/flac',webm:'audio/webm',
  ogg:'audio/ogg',opus:'audio/ogg',aac:'audio/aac',wav:'audio/wav'
}))
const malformed='Вставьте HTTPS-ссылку на один общедоступный трек.'
export class Failure extends Error {
  constructor(status,message){super(message);this.status=status}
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
  const failure=(code,message)=>Object.assign(new Failure(422,message),{code})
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

// Record only known protocol stages. Verbose yt-dlp output contains private
// URLs and tunnel credentials, so it must never leave the child process pipes.
const stages={
  video:/Downloading webpage/,player:/Downloading .*player API JSON/,
  login:/playability status: LOGIN_REQUIRED/,unplayable:/playability status: UNPLAYABLE/,
  denied:/playability status: ERROR/,verification:/not a bot|captcha challenge/i,
  auth:/asked to sign in/i,wrong_video:/invalid player response|player responses are invalid|skipping player responses/i,
  ejs:/Solving JS challenges/,js_failed:/challenge solving failed|javascript runtime.*not found|solver failed/i,
  missing_token:/PO Token which was not provided/i,manifest:/Downloading m3u8/,
  selected:/Downloading [0-9]+ format/,media:/Invoking .* downloader|\[download\] Destination/,
  forbidden:/HTTP Error 403/i,rate_limit:/HTTP Error 429/i,
  timeout:/timed out|timeout expired/i,network:/connection (?:reset|closed|refused)|tunnel connection failed/i,
  no_data:/empty|did not get any data|no data blocks/i,unavailable:/not available|unavailable/i,
  parse_error:/failed to extract|unable to extract/i,drm:/DRM protected/i,
  runtime:/traceback|exception|memoryerror/i
}

// All arguments are fixed except the validated URL after "--", a private
// loopback proxy and the Node binary that already runs this application.
export async function fetchAudio(url,dir,proxy,signal,hosted=false) {
  const executable=hosted && process.platform==='linux' ? linuxBinary : macBinary
  signal.throwIfAborted()
  const youtube=hosted && /(^|\.)(youtube\.com|youtu\.be)$/.test(new URL(url).hostname)
  const args=[
    ...(youtube ? ['--verbose'] : []),
    '--ignore-config','--no-plugin-dirs','--no-cache-dir','--no-remote-components',
    '--no-js-runtimes','--js-runtimes','node:'+process.execPath,'--proxy',proxy,
    ...(hosted ? ['--use-extractors',extractors,'--no-part','--no-continue'] : []),
    '--no-playlist','--playlist-items','1','--no-progress','--no-simulate',
    '--socket-timeout','20','--retries','2','--fragment-retries','2',
    '--max-filesize',String(limit),'--match-filter','!is_live & !is_upcoming & duration <=? 3600',
    '--fixup','never','--hls-prefer-native','--no-colors',
    '-f','ba[ext=m4a]/ba[ext=mp3]/ba[ext=flac]/ba/b[ext=mp3]/b[ext=m4a]/b[ext=flac]/b[ext=wav]/b[ext=ogg]',
    '--print','after_move:%(.{title,ext,id,extractor_key})j','-o','source.%(ext)s','--',url
  ]
  const output=await new Promise((resolve,reject)=>{
    const child=spawn(executable,args,{
      cwd:dir,detached:true,stdio:['ignore','pipe','pipe'],
      env:{PATH:'/usr/bin:/bin',HOME:dir,TMPDIR:dir,LANG:'en_US.UTF-8'}
    })
    let stdout='',stderr=''
    const stop=()=>{
      // The standalone launcher, its Python child and any JS runtime
      // belong to this private process group.
      if(child.pid)try {process.kill(-child.pid,'SIGKILL')} catch { /* already stopped */ }
    }
    signal.addEventListener('abort',stop,{once:true})
    child.stdout.setEncoding('utf8').on('data',chunk=>{
      stdout+=chunk
      if(stdout.length>65536)stop()
    })
    child.stderr.setEncoding('utf8').on('data',chunk=>{stderr=(stderr+chunk).slice(youtube?-65536:-4096)})
    child.on('error',()=>reject(new Failure(503,hosted?'Сервис yt-dlp временно недоступен.':'Проверьте файл yt-dlp/yt-dlp_macos и права на запуск.')))
    child.on('close',(code,signalName)=>{
      signal.removeEventListener('abort',stop)
      if(signal.aborted)return reject(signal.reason)
      if(code!==0||!stdout.trim()) {
        const error=extractionFailure(stderr)
        if(hosted) {
          const events=youtube ? Object.keys(stages).filter(key=>stages[key].test(stderr)) : []
          console.warn('yt-dlp failed:',error.code,code??signalName,...events)
        }
        return reject(error)
      }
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
  return handleTrack(req,res,{origin})
}

// Only the separate cloud entry point can supply a hosted policy.
export async function handleTrack(req,res,{origin,hosted,extract=fetchAudio}) {
  const fail=(status,message)=>{
    if(res.destroyed||res.headersSent)return
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
    res.end(JSON.stringify({message}))
  }
  if(req.method!=='POST')return fail(405,'Нужен POST.')
  if(req.headers.origin!==origin || req.headers['content-type']!=='application/json')return fail(403,'Откройте микшер и попробуйте снова.')
  if(!hosted && (req.headers.host!==new URL(origin).host ||
    (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site']!=='same-origin')))
    return fail(403,'Откройте приложение по локальному адресу.')
  if(busy)return fail(409,hosted?'Сервис занят. Повторите через несколько секунд.':'Дождитесь окончания текущей загрузки.')
  if(Number(req.headers['content-length'])>8192)return fail(413,malformed)
  const ctrl=new AbortController()
  res.on('close',()=>ctrl.abort())
  const timeout=setTimeout(()=>ctrl.abort(new Failure(504,'Источник слишком долго не отвечает. Повторите загрузку.')),180000)
  let dir,proxy,locked=false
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
    const url=trackURL(body?.url)
    ctrl.signal.throwIfAborted()
    if(busy)throw new Failure(409,'Сервис занят. Повторите через несколько секунд.')
    if(hosted)hosted.check(req,new URL(url))
    else if(process.platform!=='darwin')throw new Failure(503,'Загрузка по ссылке в этой сборке доступна на Mac.')
    locked=busy=true
    dir=await mkdtemp(join(tmpdir(),'any-mixing-'))
    proxy=await openTunnel(hosted ? {maxBytes:limit+24*1024*1024,onLimit:()=>ctrl.abort(new Failure(413,'Трек больше 120 МБ.'))} : undefined)
    const file=await extract(url,dir,proxy.url,ctrl.signal,!!hosted)
    ctrl.signal.throwIfAborted()
    hosted?.reserve(file.size)
    res.writeHead(200,{'Content-Type':file.type,'Content-Length':file.size,
      'Cache-Control':'no-store','X-Track-Name':encodeURIComponent(file.name),'X-Track-Key':file.key,
      'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.name)})
    await pipeline(createReadStream(file.path),res,{signal:ctrl.signal})
  } catch(e) {
    if(e instanceof Failure)fail(e.status,e.message)
    else fail(500,'Загрузка прервалась. Проверьте свободное место и повторите попытку.')
  } finally {
    clearTimeout(timeout)
    proxy?.close()
    if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{})
    if(locked)busy=false
  }
}
