import {createEncoder} from 'wasm-media-encoders'

// One static module for both threads, joined by a MessageChannel. The audio
// thread only copies PCM. Encoding and MP3 storage run in a dedicated worker.
declare class AudioWorkletProcessor {readonly port:MessagePort}
declare function registerProcessor(name:string,processor:typeof AudioWorkletProcessor):void

const block=4096
const rate=48000
const maxFrames=rate*3600
const maxBytes=120*1024*1024

if(typeof registerProcessor==='function'){
  class TabAudio extends AudioWorkletProcessor {
    private pipe?:MessagePort
    private started=false
    private ended=false
    private queued=0
    private size=0
    private pcm=[new Float32Array(block),new Float32Array(block)]
    constructor(){
      super()
      this.port.onmessage=({data})=>{
        if(data==='stop'){
          this.ended=true
          this.flush()
          this.pipe?.postMessage(null)
        } else {
          this.pipe=data
          data.onmessage=()=>this.queued--
        }
      }
    }
    private flush(){
      if(!this.size || !this.pipe)return
      // Keep at most ~2 seconds of raw audio in flight if encoding stalls.
      if(this.queued>=24)throw new Error('Audio encoder stalled')
      this.queued++
      const pcm=this.pcm
      this.pipe.postMessage({pcm,size:this.size},[pcm[0].buffer,pcm[1].buffer])
      this.pcm=[new Float32Array(block),new Float32Array(block)]
      this.size=0
    }
    process(inputs:Float32Array[][]){
      if(this.ended)return false
      const input=inputs[0]
      if(!this.pipe || !input.length)return true
      if(!this.started){
        this.started=true
        this.port.postMessage('started')
      }
      for(let offset=0;offset<input[0].length;){
        const n=Math.min(input[0].length-offset,block-this.size)
        for(let i=0;i<2;i++)this.pcm[i].set((input[i]||input[0]).subarray(offset,offset+n),this.size)
        this.size+=n
        offset+=n
        if(this.size===block)this.flush()
      }
      return true
    }
  }
  registerProcessor('tab-audio',TabAudio)
} else {
  const fail=(message='Не удалось подготовить MP3.')=>self.postMessage({kind:'error',message})
  self.onmessage=async({data:url})=>{
    try {
      const encoder=await createEncoder('audio/mpeg',url)
      // One hour at 256 kbit/s is about 110 MiB, including room for padding.
      encoder.configure({sampleRate:rate,outputSampleRate:rate,channels:2,bitrate:256})
      const parts:BlobPart[]=[]
      let frames=0,audible=0,seconds=0
      self.onmessage=({data:pipe}:{data:MessagePort})=>{
        pipe.onmessage=({data})=>{
          try {
            if(data){
              const size=Math.min(data.size,maxFrames-frames)
              const pcm:Float32Array[]=data.pcm.map((c:Float32Array)=>c.subarray(0,size))
              for(let i=0;i<size && audible<480;i++){
                if(Math.abs(pcm[0][i])>0.0001 || Math.abs(pcm[1][i])>0.0001)audible++
              }
              parts.push(encoder.encode(pcm).slice())
              pipe.postMessage('ok')
              frames+=size
              if(frames>=(seconds+1)*rate)self.postMessage({kind:'tick',seconds:++seconds})
              if(frames<maxFrames)return
            }
            pipe.close()
            if(audible<480)return fail('Звука нет. Включите воспроизведение во вкладке и повторите запись.')
            parts.push(encoder.finalize().slice())
            const blob=new Blob(parts,{type:'audio/mpeg'})
            if(!blob.size || blob.size>maxBytes)return fail()
            self.postMessage({kind:'done',blob})
          } catch {fail()}
        }
      }
      self.postMessage({kind:'ready'})
    } catch {fail()}
  }
}
