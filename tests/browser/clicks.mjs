// Short PCM pulses for tempo and import tests.
export function clicks(bpm,seconds=16) {
  const rate=22050
  const size=seconds*rate*2
  const wav=Buffer.alloc(44+size)
  wav.write('RIFF',0)
  wav.writeUInt32LE(36+size,4)
  wav.write('WAVEfmt ',8)
  wav.writeUInt32LE(16,16)
  wav.writeUInt16LE(1,20) // PCM
  wav.writeUInt16LE(1,22) // mono
  wav.writeUInt32LE(rate,24)
  wav.writeUInt32LE(rate*2,28)
  wav.writeUInt16LE(2,32)
  wav.writeUInt16LE(16,34)
  wav.write('data',36)
  wav.writeUInt32LE(size,40)
  for(let t=0.1;t<seconds;t+=60/bpm) {
    const start=Math.round(t*rate)
    for(let i=0;i<rate*0.025 && start+i<seconds*rate;i++) {
      const sample=10000*Math.sin(2*Math.PI*880*i/rate)*Math.exp(-200*i/rate)
      wav.writeInt16LE(Math.round(sample),44+2*(start+i))
    }
  }
  return wav
}
