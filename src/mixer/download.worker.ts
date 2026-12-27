import { createEncoder } from 'wasm-media-encoders'
import mp3URL from 'wasm-media-encoders/wasm/mp3?url'

self.onmessage=async({data:channels}:MessageEvent<[Float32Array]|[Float32Array,Float32Array]>)=>{
  try {
    const encoder=await createEncoder('audio/mpeg',mp3URL)
    encoder.configure({sampleRate:44100,outputSampleRate:44100,channels:channels.length,bitrate:320})
    const parts:BlobPart[]=[]
    for(let i=0;i<channels[0].length;i+=32768) {
      const chunk=channels.map(c=>c.subarray(i,i+32768))
      parts.push(encoder.encode(chunk).slice())
    }
    parts.push(encoder.finalize().slice())
    self.postMessage({kind:'done',blob:new Blob(parts,{type:'audio/mpeg'})})
  } catch {
    self.postMessage({kind:'error',message:'Не удалось преобразовать аудиодорожку в MP3.'})
  }
}
