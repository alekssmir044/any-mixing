import {parseBlob} from 'music-metadata'

self.onmessage=async({data:file}:MessageEvent<File>)=>{
  try {
    const {common:c}=await parseBlob(file,{skipCovers:true,duration:false})
    const fields=[c.title,c.artist,c.artists,c.albumArtist,c.album,c.genres,c.year,c.date,
      c.composers,c.writers,c.lyricists,c.remixers,c.labels,c.bpm,c.key,c.grouping,c.isrcs,
      c.comments?.map(comment=>comment.text)]
    const text=fields.flat().filter(Boolean).join(' ').slice(0,16384)
    const summary=[c.artist,c.title,c.album,c.year].filter(Boolean).join(' · ')
    self.postMessage({text,summary})
  } catch {
    // Missing or malformed tags must not prevent filename searches or playback.
    self.postMessage({})
  }
}
