import './download.css'
import { saveTrack, trackFolder } from './folder.ts'
import { audioBlob, audioName } from './direct.ts'

const audioSuffix = /\.(mp3|flac|m4a)$/i
function find<T extends HTMLElement=HTMLElement>(selector:string) {
  const node=document.querySelector<T>(selector)
  if (!node) throw new Error('Не найден элемент '+selector)
  return node
}

const localError='Запустите микшер из распакованной папки приложения и повторите загрузку.'

async function downloadLocal(url:string,signal:AbortSignal){
  const controller=new AbortController()
  const abort=()=>controller.abort()
  const timer=window.setTimeout(abort,240000)
  signal.addEventListener('abort',abort,{once:true})
  try {
    signal.throwIfAborted()
    const response=await fetch('/api/track',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url}),
      credentials:'omit',referrerPolicy:'no-referrer',signal:controller.signal,cache:'no-store',redirect:'error'
    })
    if(!response.ok){
      const body=await response.json().catch(()=>null)
      if(typeof body?.message==='string' && body.message.length<=300)throw new Error(body.message)
      if(response.status===429)throw new Error('Слишком много загрузок. Попробуйте позже.')
      if(response.status===413)throw new Error('Трек больше 120 МБ.')
      throw new Error(localError)
    }
    const key=response.headers.get('X-Track-Key')
    const name=decodeURIComponent(response.headers.get('X-Track-Name')||'')
    const type=response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
    if(!key||!/^[a-z0-9_-]{1,128}$/i.test(key)||!name||!type?.startsWith('audio/'))throw new Error(localError)
    const file=audioName(name,type)
    const blob=await audioBlob(response)
    return {source:new File([blob],file.name,{type:file.type}),key}
  } catch(error) {
    signal.throwIfAborted()
    if(controller.signal.aborted)throw new Error('Загрузка заняла слишком много времени. Повторите попытку.')
    if(error instanceof TypeError || error instanceof URIError)throw new Error(localError)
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

export function bindDownload(add:(file:File,key:string,savedHere:boolean)=>void){
  const form=find<HTMLFormElement>('#trackLinkForm')
  const input=find<HTMLInputElement>('#trackURL')
  const submit=find<HTMLButtonElement>('#linkSubmit')
  const cancel=find<HTMLButtonElement>('#linkCancel')
  const note=find('#linkNote')
  const progress=find('#linkProgress')
  let pending:AbortController|undefined
  let readOnly=false
  function message(text:string,warning=false){
    if(note.title!==text){
      note.textContent=text
      note.title=text
    }
    note.classList.toggle('warning',warning)
  }
  function destination(){
    input.removeAttribute('aria-invalid')
    if(trackFolder)message(`В папку «${trackFolder.name}»`)
    else if(readOnly)message('В загрузки · папка только для чтения')
    else message('В загрузки браузера')
  }
  function working(active:boolean){
    form.setAttribute('aria-busy',String(active))
    submit.hidden=note.hidden=active
    progress.hidden=cancel.hidden=!active
    progress.textContent=active?'Скачиваем…':''
  }
  function problem(text:string){
    message(text,true)
    input.setAttribute('aria-invalid','true')
    if(form.contains(document.activeElement)||document.activeElement===document.body)input.focus({preventScroll:true})
  }
  function stop(){
    pending?.abort()
    pending=undefined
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
  }

  cancel.addEventListener('click',stop)
  form.addEventListener('keydown',e=>{
    if(e.key==='Escape'){
      e.preventDefault()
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
    const folder=trackFolder
    const controller=new AbortController()
    pending=controller
    const {signal}=controller
    destination()
    working(true)
    input.blur()
    try{
      const {source,key}=await downloadLocal(url,signal)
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
