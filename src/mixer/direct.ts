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

function audioName(url:URL,type:string){
  let name=url.pathname.split('/').pop()||''
  try {name=decodeURIComponent(name)} catch {name=''}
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

export async function downloadDirect(value:string,signal:AbortSignal){
  const url=new URL(value)
  if(url.protocol!=='https:'||url.port||url.username||url.password||!/[.][a-z][a-z0-9-]+$/i.test(url.hostname)
    ||/\.(?:local|localhost|home|internal|lan)$/i.test(url.hostname))throw new Error(directLink)
  url.hash=''
  const controller=new AbortController()
  const stop=()=>controller.abort()
  const timer=window.setTimeout(stop,180000)
  signal.addEventListener('abort',stop,{once:true})
  let bytes=0
  try {
    const response=await fetch(url,{mode:'cors',credentials:'omit',cache:'no-store',
      referrerPolicy:'no-referrer',signal:controller.signal})
    if(!response.ok||!response.body)throw new Error('Файл недоступен. Проверьте ссылку.')
    if(Number(response.headers.get('Content-Length'))>limit)throw new Error(tooLarge)
    const type=response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()||''
    const file=audioName(url,type)
    // Content-Length may be missing or describe compressed bytes.
    const stream=response.body.pipeThrough(new TransformStream({
      transform(chunk,writer){
        bytes+=chunk.byteLength
        if(bytes>limit)throw new Error(tooLarge)
        writer.enqueue(chunk)
      }
    }))
    const blob=await new Response(stream).blob()
    return {source:new File([blob],file.name,{type:file.type}),key:await trackKey(url)}
  } catch(error) {
    signal.throwIfAborted()
    if(controller.signal.aborted)throw new Error('Источник слишком долго не отвечает.')
    if(bytes>limit)throw new Error(tooLarge)
    if(error instanceof TypeError)
      throw new Error('Сайт недоступен или запрещает загрузку в браузере. Попробуйте «+ Файлы».')
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort',stop)
    stop()
  }
}
