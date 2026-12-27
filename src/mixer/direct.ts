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

export function audioName(name:string,type:string){
  const suffix=name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase()
  const ext=!type||type==='application/octet-stream' ? suffix : extensions.get(type)
  if(!ext||!formats.has(ext))throw new Error(directLink+' Страницы сайтов не поддерживаются.')
  const title=Array.from(name.normalize('NFC').replace(/\.[a-z0-9]+$/i,'')
    .replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu,' ').replace(/\s+/g,' ')
    .replace(/^[. ]+|[. ]+$/g,'')).slice(0,100).join('') || 'Трек'
  // Windows reserves device names even with an extension or a second dot.
  const reserved=/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(title)
  return {name:(reserved?'_'+title:title)+'.'+ext,type:formats.get(ext)!}
}

// Enforce the limit even when Content-Length is missing or describes compressed bytes.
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
