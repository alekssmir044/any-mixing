import captureURL from './tab-capture.worker.ts?worker&url'
import mp3URL from 'wasm-media-encoders/wasm/mp3?url'

const unsupported='Запись вкладки доступна в Chrome или Edge на компьютере.'
const failed='Не удалось записать звук вкладки. Повторите попытку.'
let stopCurrent:(()=>void)|undefined

export function stopRecording() {
  stopCurrent?.()
}

function release(stream:MediaStream) {
  for(const track of stream.getTracks())track.stop()
}

export async function recordTab(signal:AbortSignal,onStart:()=>void,onTick:(seconds:number)=>void):Promise<Blob> {
  signal.throwIfAborted()
  if(stopCurrent)throw new Error('Запись уже идёт.')
  if(!navigator.mediaDevices?.getDisplayMedia || !window.AudioWorkletNode)throw new Error(unsupported)

  let stream:MediaStream|undefined
  let context:AudioContext|undefined
  let worker:Worker|undefined
  let tap:AudioWorkletNode|undefined
  let closed=false,stopping=false
  let timer=0
  let rejectCapture:(error:unknown)=>void
  const cancel=()=>rejectCapture(signal.reason ?? new DOMException('Запись отменена.','AbortError'))
  const fail=()=>rejectCapture(new Error(failed))
  function finish() {
    if(stopping || closed)return
    stopping=true
    if(!tap)return rejectCapture(new Error('Запись ещё не началась.'))
    // Flush the partial PCM block before closing the audio graph.
    tap.port.postMessage('stop')
    if(stream)release(stream)
    clearTimeout(timer)
    timer=window.setTimeout(fail,10000)
  }

  try {
    return await new Promise<Blob>((resolve,reject)=>{
      rejectCapture=reject
      stopCurrent=finish
      signal.addEventListener('abort',cancel,{once:true})
      window.addEventListener('pagehide',cancel,{once:true})

      // Display capture requires video. Disable it immediately and keep it
      // out of the audio graph. The picker hints alone do not enforce a tab.
      const options={
        video:{displaySurface:'browser'},
        audio:{
          suppressLocalAudioPlayback:false,channelCount:{ideal:2},
          autoGainControl:false,echoCancellation:false,noiseSuppression:false
        },
        selfBrowserSurface:'exclude',monitorTypeSurfaces:'exclude',
        systemAudio:'exclude',windowAudio:'exclude',surfaceSwitching:'exclude'
      }
      navigator.mediaDevices.getDisplayMedia(options).then(async selection=>{
        // An open browser picker cannot be cancelled by JavaScript.
        if(closed || signal.aborted)return release(selection)
        stream=selection
        const video=selection.getVideoTracks()[0]
        const audio=selection.getAudioTracks()[0]
        if(!video || video.getSettings().displaySurface!=='browser')
          return reject(new Error('Выберите вкладку браузера со звуком.'))
        video.enabled=false
        if(!audio)return reject(new Error('Включите передачу звука вкладки и повторите запись.'))
        for(const track of [audio,video]){
          if(track.readyState==='ended')return finish()
          track.addEventListener('ended',finish,{once:true})
        }
        selection.addEventListener('inactive',finish,{once:true})

        // Do not time out the user in the picker. Once accepted, avoid
        // leaving a live capture if loading the audio modules stalls.
        timer=window.setTimeout(fail,60000)
        const ctx=context=new AudioContext({sampleRate:48000})
        await Promise.all([ctx.audioWorklet.addModule(captureURL),ctx.resume()])
        if(closed || stopping)return
        const encoder=worker=new Worker(captureURL,{type:'module',name:'Вкладка · MP3'})
        encoder.onerror=encoder.onmessageerror=fail
        encoder.onmessage=({data})=>{
          if(closed)return
          if(data.kind==='ready'){
            if(stopping)return
            try {
              const node=tap=new AudioWorkletNode(ctx,'tab-audio',{
                channelCount:2,channelCountMode:'explicit',outputChannelCount:[1]
              })
              node.onprocessorerror=fail
              node.port.onmessage=()=>{
                if(stopping || closed)return
                clearTimeout(timer)
                onStart()
              }
              const channel=new MessageChannel()
              encoder.postMessage(channel.port1,[channel.port1])
              node.port.postMessage(channel.port2,[channel.port2])
              // The worklet leaves its output silent. Only the original tab is audible.
              ctx.createMediaStreamSource(new MediaStream([audio])).connect(node).connect(ctx.destination)
            } catch {fail()}
          } else if(data.kind==='tick')onTick(data.seconds)
          else if(data.kind==='done')resolve(data.blob)
          else reject(new Error(data.message || failed))
        }
        encoder.postMessage(new URL(mp3URL,location.href).href)
      },error=>{
        const denied=error?.name==='NotAllowedError' || error?.name==='AbortError'
        reject(new Error(denied?'Запись отменена или доступ к вкладке не разрешён.':'Не удалось получить доступ к вкладке.'))
      }).catch(fail)
    })
  } finally {
    closed=true
    stopCurrent=undefined
    clearTimeout(timer)
    signal.removeEventListener('abort',cancel)
    window.removeEventListener('pagehide',cancel)
    if(stream){
      stream.removeEventListener('inactive',finish)
      for(const track of stream.getTracks())track.removeEventListener('ended',finish)
      release(stream)
    }
    tap?.port.close()
    tap?.disconnect()
    worker?.terminate()
    void context?.close().catch(()=>{})
  }
}
