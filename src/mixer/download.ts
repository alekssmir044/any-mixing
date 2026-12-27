import { saveTrack, trackFolder } from './folder.ts'
import { audioBlob, audioName, downloadDirect, webURL } from './direct.ts'
import { supportedPage } from './providers.js'
import { recordTab, stopRecording } from './tab-capture.ts'

const web=import.meta.env.MODE==='pages'
const audioSuffix = /\.(mp3|flac|m4a)$/i
function find<T extends HTMLElement=HTMLElement>(selector:string) {
  const node=document.querySelector<T>(selector)
  if (!node) throw new Error('Не найден элемент '+selector)
  return node
}

const localError='Запустите ANY@MIXING.command и повторите загрузку.'

const cloudError='Сервер yt-dlp недоступен. Повторите попытку через минуту.'
const endpoint=web ? import.meta.env.VITE_TRACK_API?.trim() : ''
const cloud=endpoint==='/api/track' || /^https:\/\/[a-z0-9.-]+\/api\/track$/i.test(endpoint)

function cloudLink(value:string){
  if(!cloud)return
  try {
    const url=webURL(value)
    if(supportedPage(url))return url.href
  } catch { /* The field can be incomplete while typing. */ }
}

async function downloadServer(url:string,signal:AbortSignal){
  const fallback=web?cloudError:localError
  const controller=new AbortController()
  const abort=()=>controller.abort()
  // Include cold start time in addition to the service's own download timeout.
  const timer=window.setTimeout(abort,240000)
  signal.addEventListener('abort',abort,{once:true})
  try {
    signal.throwIfAborted()
    const response=await fetch(web?endpoint:'/api/track',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url}),
      credentials:'omit',referrerPolicy:'no-referrer',signal:controller.signal,cache:'no-store',redirect:'error'
    })
    if(!response.ok){
      const body=await response.json().catch(()=>null)
      if(typeof body?.message==='string' && body.message.length<=300)throw new Error(body.message)
      if(response.status===429)throw new Error('Слишком много загрузок. Попробуйте позже.')
      if(response.status===413)throw new Error('Трек больше 120 МБ.')
      throw new Error(fallback)
    }
    const key=response.headers.get('X-Track-Key')
    const name=decodeURIComponent(response.headers.get('X-Track-Name')||'')
    const type=response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
    if(!key||!/^[a-z0-9_-]{1,128}$/i.test(key)||!name||!type?.startsWith('audio/'))throw new Error(fallback)
    const file=audioName(name,type)
    const blob=await audioBlob(response)
    return {source:new File([blob],file.name,{type:file.type}),key}
  } catch(error) {
    signal.throwIfAborted()
    if(controller.signal.aborted)throw new Error('Загрузка заняла слишком много времени. Повторите попытку.')
    if(error instanceof TypeError || error instanceof URIError)throw new Error(fallback)
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort',abort)
    abort()
  }
}

// Probe the container without decoding a second full copy into memory.
async function checkAudio(file:File,signal:AbortSignal) {
  const audio=new Audio()
  const src=URL.createObjectURL(file)
  let timer=0
  try {
    await new Promise<void>((resolve,reject)=>{
      const failed=()=>reject(new Error('Браузер не распознал звук. Попробуйте другую ссылку.'))
      timer=window.setTimeout(failed,15000)
      signal.addEventListener('abort',failed,{once:true})
      audio.onerror=failed
      audio.onloadedmetadata=()=>{
        // Some WebM streams have no duration until decoded.
        if(Number.isFinite(audio.duration) && audio.duration>3600)reject(new Error('Выберите трек до 60 минут.'))
        else if(audio.duration>0)resolve()
        else failed()
      }
      audio.preload='metadata'
      audio.src=src
    })
  } finally {
    clearTimeout(timer)
    audio.onerror=audio.onloadedmetadata=null
    audio.removeAttribute('src')
    URL.revokeObjectURL(src)
  }
}

async function prepare(file:File,signal:AbortSignal) {
  // Native MP3, M4A and FLAC stay bit-for-bit unchanged. Convert other
  // audio-only streams with the existing encoder, away from the mixer UI.
  if(audioSuffix.test(file.name))return file
  const context=new OfflineAudioContext(2,1,44100)
  const audio=await context.decodeAudioData(await file.arrayBuffer())
  signal.throwIfAborted()
  if(audio.duration>3600)throw new Error('Выберите трек до 60 минут.')
  const channels=Array.from({length:Math.min(audio.numberOfChannels,2)},(_,i)=>audio.getChannelData(i))
  const worker=new Worker(new URL('./download.worker.ts',import.meta.url),{type:'module',name:'Трек · MP3'})
  let cancel:()=>void
  try {
    const blob=await new Promise<Blob>((resolve,reject)=>{
      cancel=()=>reject(signal.reason)
      signal.addEventListener('abort',cancel,{once:true})
      worker.onerror=worker.onmessageerror=()=>reject(new Error('Не удалось запустить кодировщик MP3.'))
      worker.onmessage=({data})=>{
        if(data.kind==='done')resolve(data.blob)
        else reject(new Error(data.message))
      }
      worker.postMessage(channels,channels.map(c=>c.buffer))
    })
    return new File([blob],file.name.replace(/\.[^.]+$/,'.mp3'),{type:'audio/mpeg'})
  } finally {
    signal.removeEventListener('abort',cancel!)
    worker.terminate()
  }
}


// Open only a recognized video on YouTube. Share and tracking parameters
// never need to be sent to a different tab or used for the recording name.
function watchPage(value:string){
  let target:URL
  try {target=webURL(value)} catch {return}
  const {hostname,pathname}=target
  let video
  if(hostname==='youtu.be')video=pathname.slice(1)
  else if(['youtube.com','www.youtube.com','music.youtube.com','m.youtube.com'].includes(hostname)){
    video=pathname==='/watch'?target.searchParams.get('v'):pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})\/?$/)?.[1]
  }
  if(video && /^[\w-]{11}$/.test(video))return 'https://www.youtube.com/watch?v='+video
}

const pad=(n:number)=>String(n).padStart(2,'0')
function recordingName(date:Date){
  const day=date.toLocaleDateString('ru-RU',{year:'numeric',month:'2-digit',day:'2-digit'})
  const time=[date.getHours(),date.getMinutes(),date.getSeconds()].map(pad).join('.')
  return 'Запись '+day+' '+time+'.mp3'
}

export function bindDownload(add:(file:File,key:string,savedHere:boolean)=>void){
  const form=find<HTMLFormElement>('#trackLinkForm')
  const input=find<HTMLInputElement>('#trackURL')
  const submit=find<HTMLButtonElement>('#linkSubmit')
  const cancel=find<HTMLButtonElement>('#linkCancel')
  const note=find('#linkNote')
  const progress=find('#linkProgress')
  if(web){
    input.placeholder=cloud?'Ссылка на трек':'Ссылка на аудио'
    input.title=cloud?'Ссылка на открытую страницу для yt-dlp или прямая ссылка на аудиофайл':'Прямая HTTPS-ссылка на аудиофайл'
    input.setAttribute('aria-label',input.title)
  }
  let pending:AbortController|undefined

  const actions=find('#tabActions')
  const start=find<HTMLButtonElement>('#tabStart')
  const finish=find<HTMLButtonElement>('#tabFinish')
  const timer=find('#tabTimer')
  const open=find<HTMLAnchorElement>('#openYouTube')
  const hint=find('#tabHint')
  const canRecord=web && typeof navigator.mediaDevices?.getDisplayMedia==='function'
    && typeof AudioWorkletNode==='function'
  let capture:'idle'|'picking'|'recording'|'finishing'='idle'
  function renderCapture(){
    const recording=capture==='recording'
    const ready=canRecord && !pending
    const youtube=web && !pending && watchPage(input.value.trim())
    const href=ready && youtube
    hint.hidden=!youtube
    hint.textContent=canRecord?'При выборе вкладки включите передачу звука.':'Для записи вкладки откройте микшер в Chrome на компьютере.'
    actions.hidden=!ready && !recording
    start.hidden=!ready
    finish.hidden=timer.hidden=!recording
    open.hidden=!href
    if(href)open.href=href
    else open.removeAttribute('href')
    progress.classList.toggle('capture',capture!=='idle')
    cancel.title=recording?'Отменить запись без сохранения':'Отменить'
  }

  let readOnly=false
  function message(text:string,warning=false,disclose=true){
    const disclosure=disclose && cloudLink(input.value.trim())?'«Скачать» передаст ссылку серверу yt-dlp.':''
    const title=disclosure?disclosure+' '+text:text
    if(note.title!==title){
      if(disclosure)note.replaceChildren(disclosure,document.createElement('br'),text)
      else note.textContent=text
      note.title=title
    }
    note.classList.toggle('warning',warning)
  }
  function destination(){
    renderCapture()
    input.removeAttribute('aria-invalid')
    if(trackFolder)message(`В папку «${trackFolder.name}»`)
    else if(readOnly)message('В загрузки браузера · папка только для чтения')
    else message('В загрузки браузера')
  }
  function working(active:boolean){
    form.setAttribute('aria-busy',String(active))
    renderCapture()
    submit.hidden=note.hidden=active
    progress.hidden=cancel.hidden=!active
    progress.textContent=active && capture==='idle'?'Скачиваем…':''
  }
  function problem(text:string){
    message(text,true)
    input.setAttribute('aria-invalid','true')
    if(form.contains(document.activeElement)||document.activeElement===document.body)input.focus({preventScroll:true})
  }
  function stop(){
    pending?.abort()
    pending=undefined
    capture='idle'
    working(false)
    destination()
  }
  async function persist(file:File,key:string,folder:FileSystemDirectoryHandle|undefined,signal:AbortSignal,url:string){
    signal.throwIfAborted()
    progress.textContent='Сохраняем…'
    const result=await saveTrack(file,folder,signal)
    signal.throwIfAborted()
    add(result.file,key,result.saved && folder===trackFolder)
    if(input.value.trim()===url)input.value=''
    destination()
    if(folder && !result.saved)message('Запись в папку недоступна. Проверьте загрузки браузера.',true)
    else if(folder && folder!==trackFolder)message('Сохранено в «'+folder.name+'»')
    else if(capture!=='idle' && !input.value.trim())message(folder?'MP3 сохранён в «'+folder.name+'»':'MP3 отправлен в загрузки браузера')
  }

  finish.addEventListener('click',()=>{
    if(capture!=='recording')return
    capture='finishing'
    renderCapture()
    progress.textContent='Завершаем запись…'
    stopRecording()
  })
  start.addEventListener('click',async ()=>{
    if(pending||!canRecord)return
    const folder=trackFolder
    const link=input.value.trim()
    const controller=new AbortController()
    const {signal}=controller
    pending=controller
    capture='picking'
    input.removeAttribute('aria-invalid')
    working(true)
    progress.textContent='Выберите вкладку и включите передачу звука.'
    let started=new Date()
    try {
      const mp3=await recordTab(signal,()=>{
        if(signal.aborted)return
        started=new Date()
        capture='recording'
        timer.textContent='00:00'
        progress.textContent='Идёт запись · '+(folder?'в «'+folder.name+'»':'в загрузки браузера')
        renderCapture()
      },seconds=>{
        if(!signal.aborted)timer.textContent=pad(Math.floor(seconds/60))+':'+pad(Math.floor(seconds%60))
      })
      signal.throwIfAborted()
      capture='finishing'
      renderCapture()
      const file=new File([mp3],recordingName(started),{type:'audio/mpeg'})
      await persist(file,'tab-'+crypto.randomUUID(),folder,signal,watchPage(link)?link:'')
    } catch (error) {
      if(signal.aborted)return
      const text=error instanceof Error && !(error instanceof DOMException) ? error.message :
        'Не удалось записать звук. Выберите вкладку со звуком в Chrome на компьютере.'
      message(text,true,false)
    } finally {
      if(pending===controller){
        pending=undefined
        capture='idle'
        working(false)
        if(document.activeElement===document.body)start.focus({preventScroll:true})
      }
    }
  })

  cancel.addEventListener('click',stop)
  form.addEventListener('keydown',e=>{
    if(e.key==='Escape'){
      e.preventDefault()
      if(capture!=='idle')return
      if(!pending)input.value=''
      stop()
      input.blur()
    }
  })
  input.addEventListener('input',destination)
  destination()
  window.addEventListener('pagehide',stop)
  form.addEventListener('submit',async e=>{
    e.preventDefault()
    if(pending)return
    const url=input.value.trim()
    if(!/^https:\/\//i.test(url)||!input.validity.valid)return problem('Вставьте полную ссылку, начинающуюся с https://')
    const remote=cloudLink(url)
    const folder=trackFolder
    const controller=new AbortController()
    pending=controller
    const {signal}=controller
    destination()
    working(true)
    input.blur()
    try{
      if(remote)progress.textContent='Скачиваем через yt-dlp…'
      const wait=remote ? window.setTimeout(()=>{
        if(pending===controller)progress.textContent='Ждём ответ сервера yt-dlp…'
      },6000) : undefined
      const {source,key}=await (web&&!remote?downloadDirect:downloadServer)(remote||url,signal)
        .finally(()=>clearTimeout(wait))
      signal.throwIfAborted()
      await checkAudio(source,signal)
      if(!audioSuffix.test(source.name))progress.textContent='Готовим MP3…'
      const file=await prepare(source,signal)
      await persist(file,key,folder,signal,url)
    } catch (error) {
      if(!signal.aborted) {
        const text=error instanceof Error && !(error instanceof DOMException) ? error.message : 'Не удалось прочитать звук. Попробуйте другую запись.'
        if(input.value.trim()===url)problem(text)
        else message(text,true)
      }
    } finally {
      if(pending===controller){pending=undefined;working(false)}
    }
  })
  return (legacy:boolean)=>{
    readOnly=legacy
    destination()
  }
}
