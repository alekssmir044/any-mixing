import {randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {copyFile,mkdtemp,writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {basename,join} from 'node:path'

// Portable archives include the published, dependency-free ESM entry point.
function portable(name,file) {
  return import(name).catch(error=>{
    if(error.code!=='ERR_MODULE_NOT_FOUND')throw error
    return import(new URL(file,import.meta.url).href)
  })
}
const {Client}=await portable('@dvxch/yandex-music','./yandex-client.mjs')
const {ID3Writer}=await portable('browser-id3-writer','./browser-id3-writer.mjs')

export class MusicError extends Error {
  constructor(status,message){super(message);this.status=status}
}

export function musicLink(url) {
  if(!/^music\.yandex\.(ru|com|by|kz|uz|ua|az|am|ge|kg|md|tj|tm|il)$/.test(url.hostname))return
  const path=url.pathname.replace(/\/$/,'')
  const track=/^\/(?:album\/\d+\/)?track\/(\d{1,20})$/.exec(path)
  if(track)return {id:track[1]}
  const playlist=/^\/playlists?\/((?:[a-z]{2,6}\.)?[a-z0-9_-]{8,100})$/i.exec(path)
  if(playlist)return {uuid:playlist[1]}
  const legacy=/^\/users\/([\w@.-]{1,128})\/playlists\/(\d{1,20})$/.exec(path)
  if(legacy && !/^\.+$/.test(legacy[1]))return {owner:legacy[1],kind:legacy[2]}
  throw new MusicError(400,'Вставьте ссылку на трек или плейлист Яндекс Музыки.')
}

// Only opaque, random session IDs reach the tab. Device codes and OAuth
// credentials stay in server memory and expire even when the tab disappears.
const sessions=new Map()
const expired=()=>new MusicError(401,'Войдите в Яндекс Музыку и повторите загрузку.')
function remember(key,data,ms) {
  forget(key)
  const timer=setTimeout(()=>sessions.delete(key),ms)
  timer.unref()
  sessions.set(key,{...data,timer})
}
function forget(key) {
  clearTimeout(sessions.get(key)?.timer)
  sessions.delete(key)
}

function client(signal,token) {
  return new Client({token,retries:1,fetch:(url,options)=>{
    const origin=new URL(url).origin
    if(origin!=='https://api.music.yandex.net' && !(origin==='https://oauth.yandex.ru' && !token))
      throw new MusicError(502,'Неожиданный адрес API Яндекс Музыки.')
    return fetch(url,{...options,redirect:'error',signal:options.signal?AbortSignal.any([signal,options.signal]):signal})
  }})
}

export async function musicAuth({action,session},signal) {
  if(action==='logout'){forget(session);return {ready:false}}
  const api=client(signal)
  if(action==='login'){
    if(sessions.size>=16)throw new MusicError(429,'Слишком много попыток входа. Попробуйте позже.')
    const code=await api.requestDeviceCode(undefined,'ANY@MIXING')
    if(!code.deviceCode||!code.userCode)throw expired()
    const key=randomUUID()
    const interval=Math.max(5,code.interval||5)*1000
    remember(key,{device:code.deviceCode,interval,next:Date.now()+interval},Math.min(code.expiresIn||300,600)*1000)
    return {session:key,code:code.userCode,interval}
  }
  const current=sessions.get(session)
  if(action!=='check'||!current)throw expired()
  if(current.token)return {ready:true}
  if(Date.now()<current.next)return {ready:false}
  current.next=Date.now()+current.interval
  const auth=await api.pollDeviceToken(current.device)
  if(!auth)return {ready:false}
  if(!auth.accessToken || sessions.get(session)!==current)throw expired()
  remember(session,{token:auth.accessToken},Math.min(auth.expiresIn||43200,43200)*1000)
  return {ready:true}
}

export function playlistEntries(list) {
  const ids=new Set()
  for(const entry of list?.tracks||[]) {
    const id=String(entry.id??entry.track?.id)
    if(/^\d{1,20}$/.test(id))ids.add(id)
  }
  if(!ids.size)throw new MusicError(422,'Плейлист пуст или недоступен этому аккаунту.')
  return {ids:[...ids],skipped:Math.max(list.trackCount||0,list.tracks.length)-ids.size}
}

export function selectMP3(choices) {
  const mp3=choices.filter(x=>x.codec==='mp3' && x.preview===false && x.downloadInfoUrl)
    .sort((a,b)=>b.bitrateInKbps-a.bitrateInKbps)[0]
  if(!mp3)throw new MusicError(422,'Нет полного MP3. Проверьте подписку и доступность трека в вашем регионе.')
  return mp3
}

// CDN redirects are followed without the user's authorization header.
async function audioStream(link,signal) {
  let url=new URL(link)
  for(let i=0;i<5;i++){
    if(url.protocol!=='https:'||url.port||url.username||url.password||
      !/^(?:api\.music\.yandex\.net|[\w.-]+\.(?:strm|storage|music)\.yandex\.net)$/.test(url.hostname))break
    const response=await fetch(url,{redirect:'manual',signal})
    if(response.status===200 && /^(?:audio\/(?:mpeg|mp3)|application\/octet-stream)\b/i.test(response.headers.get('content-type')))
      return response.body
    await response.body?.cancel()
    if(response.status<300||response.status>=400||!response.headers.has('location'))break
    url=new URL(response.headers.get('location'),url)
  }
  throw new MusicError(502,'Яндекс Музыка не отдала аудиофайл.')
}

function cleanName(value,bytes) {
  let name=''
  for(const char of value.normalize('NFC').replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu,' ').replace(/\s+/g,' ')){
    if(Buffer.byteLength((name+char).normalize('NFD'))>bytes)break
    name+=char
  }
  return name.replace(/^[. ]+|[. ]+$/g,'')||'Музыка'
}

// Safari lacks showDirectoryPicker. Only the server chooses the directory,
// and only audio from this session's playlist can be written there.
export async function playlistFolder(list,ids,root=join(homedir(),'Downloads')) {
  const path=await mkdtemp(join(root,'ANY@MIXING - '+cleanName(list.title||'Плейлист',100)+' - '))
  const positions=new Map(ids.map((id,i)=>[id,String(i+1).padStart(String(ids.length).length,'0')]))
  return {name:basename(path),async save(id,file){
    if(!positions.has(id))throw new MusicError(400,'Трек отсутствует в плейлисте.')
    await copyFile(file.path,join(path,positions.get(id)+' - '+file.name),constants.COPYFILE_EXCL)
  }}
}

export async function musicDownload(link,session,dir,signal,limit,destination) {
  const current=sessions.get(session)
  const token=current?.token
  if(session&&!token)throw expired()
  if(destination&&!token)throw expired()
  const api=client(signal,token)
  if(!link.id){
    const list=link.uuid?await api.playlist(link.uuid):await api.usersPlaylists(link.kind,link.owner)
    const queue=playlistEntries(list)
    if(destination==='downloads'){
      current.folder=await playlistFolder(list,queue.ids)
      queue.folder=current.folder.name
    }
    return queue
  }
  if(destination && current.folder?.name!==destination)throw expired()
  const [track]=await api.tracks(link.id)
  if(!track?.title)throw new MusicError(404,'Трек недоступен.')
  if(track.durationMs>3600000)throw new MusicError(422,'Трек длиннее 60 минут.')
  const info=selectMP3(await api.tracksDownloadInfo(link.id,false,{antiAdParams:false}))
  const body=await audioStream(info.direct?info.downloadInfoUrl:await info.getDirectLink({signal}),signal)
  const chunks=[]
  let size=0
  for await(const chunk of body){
    size+=chunk.length
    if(size>limit)throw new MusicError(413,'Трек больше 120 МБ.')
    chunks.push(chunk)
  }
  if(size<32)throw new MusicError(502,'Яндекс Музыка вернула пустой файл.')
  const album=track.albums?.[0]
  const artist=track.artists?.map(a=>a.name).filter(Boolean).join(', ')
  const title=track.title+(track.version?` (${track.version})`:'')
  const writer=new ID3Writer(Buffer.concat(chunks,size))
  chunks.length=0
  writer.setFrame('TIT2',title)
  if(artist)writer.setFrame('TPE1',[artist])
  if(album?.title)writer.setFrame('TALB',album.title)
  if(album?.year)writer.setFrame('TYER',album.year)
  if(album?.genre)writer.setFrame('TCON',[album.genre])
  writer.addTag()
  const tagged=Buffer.from(writer.arrayBuffer)
  if(tagged.length>limit)throw new MusicError(413,'Трек больше 120 МБ.')
  const file={path:join(dir,'source.mp3'),size:tagged.length,type:'audio/mpeg',
    name:cleanName([artist,title].filter(Boolean).join(' — '),210)+'.mp3',key:'ym-'+link.id}
  await writeFile(file.path,tagged,{signal,flag:'wx'})
  if(destination)await current.folder.save(link.id,file)
  return file
}

export function musicFailure(error) {
  if(error instanceof MusicError)return error
  if(['ENOSPC','EACCES','EPERM','ENOENT','EEXIST','EROFS'].includes(error.code))
    return new MusicError(507,'Не удалось записать файл. Проверьте доступ к «Загрузкам» и свободное место.')
  if(error.status===401)return expired()
  if(error.status===429)return new MusicError(429,'Яндекс Музыка ограничила запросы. Повторите позже.')
  if(error.status===403||error.status===404)return new MusicError(422,'Нет доступа к записи. Проверьте аккаунт и подписку Яндекс Музыки.')
  return new MusicError(502,'Не удалось получить ответ от Яндекс Музыки. Проверьте соединение и повторите попытку.')
}
