// A folder name from a file input isn't a write capability. Only retain the
// handle for the current selection, and snapshot it before a download starts.
export let trackFolder:FileSystemDirectoryHandle|undefined
export function setTrackFolder(folder?:FileSystemDirectoryHandle) {
  trackFolder=folder
}

export async function folderAudio(root:FileSystemDirectoryHandle,extensions:RegExp) {
  const sources:{handle:FileSystemFileHandle;path:string}[]=[]
  async function visit(dir:FileSystemDirectoryHandle,parent:string) {
    for await(const entry of dir.values()) {
      if(entry.name.startsWith('.'))continue
      const path=parent+'/'+entry.name
      if(entry.kind==='directory')await visit(entry as FileSystemDirectoryHandle,path)
      else if(extensions.test(entry.name))sources.push({handle:entry as FileSystemFileHandle,path})
    }
  }
  await visit(root,root.name)
  const files:{file:File;path:string}[]=[]
  for(let i=0;i<sources.length;i+=24) {
    const group=await Promise.all(sources.slice(i,i+24).map(async({handle,path})=>{
      try {return {file:await handle.getFile(),path}}
      catch(error) {
        if(error instanceof DOMException && error.name==='NotFoundError')return
        throw error
      }
    }))
    for(const entry of group)if(entry)files.push(entry)
  }
  return files
}

// A title is not a path. Keep space for a suffix, even on a file system
// with a byte limit and decomposed Unicode names.
function candidate(name:string,index:number) {
  const split=name.lastIndexOf('.')
  const ext=name.slice(split).toLowerCase()
  if(!['.mp3','.m4a','.flac'].includes(ext))throw new Error('Неверное расширение трека.')
  const base=name.slice(0,split).replace(/[\\/:*?"<>|\x00-\x1f]/g,' ').replace(/^\.+/,'').trim()
  const utf8=new TextEncoder()
  let stem=''
  for(const char of base) {
    if(utf8.encode((stem+char).normalize('NFD')).length>224)break
    stem+=char
  }
  return (stem.replace(/[. ]+$/,'')||'Трек')+(index>1?' ('+index+')':'')+ext
}

async function identical(existing:File,file:File,signal:AbortSignal) {
  if(existing.size!==file.size)return false
  const block=1024*1024
  for(let offset=0;offset<file.size;offset+=block) {
    signal.throwIfAborted()
    const [a,b]=await Promise.all([existing,file].map(f=>f.slice(offset,offset+block).arrayBuffer()))
    const x=new Uint8Array(a),y=new Uint8Array(b)
    for(let i=0;i<x.length;i++)if(x[i]!==y[i])return false
  }
  return true
}

async function writeTrack(folder:FileSystemDirectoryHandle,file:File,signal:AbortSignal) {
  for(let i=1;i<=1000;i++) {
    signal.throwIfAborted()
    const name=candidate(file.name,i)
    let existing:FileSystemFileHandle|undefined
    try {existing=await folder.getFileHandle(name)}
    catch(error) {
      if(!(error instanceof DOMException))throw error
      if(error.name==='TypeMismatchError')continue
      if(error.name!=='NotFoundError')throw error
    }
    if(existing) {
      if(await identical(await existing.getFile(),file,signal))return name
      continue
    }
    signal.throwIfAborted()
    const entry=await folder.getFileHandle(name,{create:true})
    let stream:FileSystemWritableFileStream|undefined
    try {
      const options={keepExistingData:false,mode:'exclusive'}
      stream=await entry.createWritable(options)
      if((await entry.getFile()).size!==0) {
        await stream.abort()
        continue
      }
      signal.throwIfAborted()
      await stream.write(file)
      signal.throwIfAborted()
      await stream.close()
      return name
    } catch(error) {
      await stream?.abort().catch(()=>{})
      // Only remove the empty placeholder created by this write.
      try {
        const current=await folder.getFileHandle(name)
        if(await entry.isSameEntry(current) && (await current.getFile()).size===0)
          await folder.removeEntry(name)
      } catch { /* The folder may have gone away. */ }
      throw error
    }
  }
  throw new Error('Слишком много одноимённых файлов.')
}

export async function saveTrack(file:File,folder:FileSystemDirectoryHandle|undefined,signal:AbortSignal,requireFolder=false) {
  if(folder) {
    try {
      const write=()=>writeTrack(folder,file,signal)
      const name=navigator.locks ? await navigator.locks.request('any-mixing-save',{signal},write) : await write()
      return {file:name===file.name ? file : new File([file],name,{type:file.type}),saved:true}
    } catch { signal.throwIfAborted() }
  }
  signal.throwIfAborted()
  if(requireFolder)throw new Error('Не удалось записать плейлист. Проверьте доступ к папке и свободное место.')
  const link=document.createElement('a')
  link.download=file.name
  link.href=URL.createObjectURL(file)
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(()=>URL.revokeObjectURL(link.href),60000)
  return {file,saved:false}
}
