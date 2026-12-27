const limit=120*1024*1024
const tooLarge='Трек больше 120 МБ.'
const directLink='Нужна прямая HTTPS-ссылка на аудиофайл.'
const formats=new Map(Object.entries({
  mp3:'audio/mpeg',m4a:'audio/mp4',flac:'audio/flac',wav:'audio/wav',
  ogg:'audio/ogg',opus:'audio/opus',webm:'audio/webm',aac:'audio/aac'
}))
const extensions=new Map([...formats].map(([ext,mime])=>[mime,ext]))
for(const [mime,ext] of Object.entries({
  'audio/mp3':'mp3','audio/m4a':'m4a','audio/x-m4a':'m4a','audio/x-flac':'flac',
  'audio/x-wav':'wav','audio/wave':'wav','application/ogg':'ogg'
}))extensions.set(mime,ext)

function basename(url:URL){
  try {return decodeURIComponent(url.pathname.split('/').pop()||'')} catch {return ''}
}

export function audioName(name:string,type:string){
  const suffix=name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase()
  const ext=!type||type==='application/octet-stream' ? suffix : extensions.get(type)
  if(!ext||!formats.has(ext))throw new Error(directLink+' Страницы сайтов не поддерживаются.')
  const title=Array.from(name.normalize('NFC').replace(/\.[a-z0-9]+$/i,'')
    .replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu,' ').replace(/\s+/g,' ')
    .replace(/^[. ]+|[. ]+$/g,'')).slice(0,100).join('') || 'Трек'
  return {name:title+'.'+ext,type:formats.get(ext)!}
}

// Keep URL query parameters out of track IDs, even for signed download links.
async function trackKey(url:URL) {
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(url.href))
  return Array.from(new Uint8Array(hash,0,16),byte=>byte.toString(16).padStart(2,'0')).join('')
}

// Content-Length may be missing or describe compressed bytes. Enforce the
// limit while reading both direct responses and the yt-dlp service.
export async function audioBlob(response:Response){
  if(Number(response.headers.get('Content-Length'))>limit)throw new Error(tooLarge)
  if(!response.body)throw new Error('В ответе нет аудиофайла.')
  let bytes=0
  const stream=response.body.pipeThrough(new TransformStream({
    transform(chunk,writer){
      bytes+=chunk.byteLength
      if(bytes>limit)throw new Error(tooLarge)
      writer.enqueue(chunk)
    }
  }))
  try {return await new Response(stream).blob()}
  catch(error){
    if(bytes>limit)throw new Error(tooLarge)
    throw error
  }
}

export function webURL(value:string){
  if(value.length>4096||/[\s\\\x00-\x1f]/.test(value))throw new Error(directLink)
  const url=new URL(value)
  if(url.protocol!=='https:'||url.port||url.username||url.password||!/[.][a-z][a-z0-9-]+$/i.test(url.hostname)
    ||/\.(?:local|localhost|home|internal|lan)$/i.test(url.hostname))throw new Error(directLink)
  url.hash=''
  return url
}

export async function downloadDirect(value:string,signal:AbortSignal){
  const url=webURL(value)
  const controller=new AbortController()
  const stop=()=>controller.abort()
  const timer=window.setTimeout(stop,180000)
  signal.addEventListener('abort',stop,{once:true})
  try {
    signal.throwIfAborted()
    const response=await fetch(url,{mode:'cors',credentials:'omit',cache:'no-store',
      referrerPolicy:'no-referrer',signal:controller.signal})
    if(!response.ok||!response.body)throw new Error('Файл недоступен. Проверьте ссылку.')
    const type=response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()||''
    const file=audioName(basename(url),type)
    const blob=await audioBlob(response)
    return {source:new File([blob],file.name,{type:file.type}),key:await trackKey(url)}
  } catch(error) {
    signal.throwIfAborted()
    if(controller.signal.aborted)throw new Error('Источник слишком долго не отвечает.')
    if(error instanceof TypeError)
      throw new Error('Сайт недоступен или запрещает загрузку в браузере. Попробуйте «+ Файлы».')
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort',stop)
    stop()
  }
}
