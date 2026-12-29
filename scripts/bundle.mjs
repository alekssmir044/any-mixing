// A local, relocatable source + production package. Recordings, profiles
// and transient caches are intentionally excluded.
import {ZipWriter,BlobReader} from '@zip.js/zip.js'
import {createHash} from 'node:crypto'
import {createWriteStream,openAsBlob} from 'node:fs'
import {lstat,mkdir,readdir,rename,rm,stat} from 'node:fs/promises'
import {Writable} from 'node:stream'
import {extname} from 'node:path'

const downloader='yt-dlp/yt-dlp_macos'
const downloaderHash='1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'
const files=['.gitignore','.npmrc','index.html','package.json','package-lock.json','tsconfig.json','vite.config.mjs',
  downloader,'yt-dlp/COPYING','yt-dlp/LICENSE','yt-dlp/THIRD_PARTY_LICENSES.txt','yt-dlp/README.md',
  'README.md','QA.md','ANY@MIXING.command']
const allowed=new Set('.html .js .mjs .ts .css .json .txt .svg .woff2 .md .wasm .py .ps1 .png'.split(' '))
async function list(dir) {
  for(const entry of await readdir(dir,{withFileTypes:true})) {
    if(entry.name.startsWith('.') || entry.name==='__pycache__')continue
    const path=dir+'/'+entry.name
    if(entry.isDirectory()) await list(path)
    else if(entry.isFile() && allowed.has(extname(path)))files.push(path)
    else throw Error('Проверьте состав поставки. Неизвестный файл '+path)
  }
}
for(const dir of ['src','public','dist','licenses','scripts','tests']) await list(dir)
await mkdir('release',{recursive:true})
const temp='release/any-mixing-'+process.pid+'.tmp'
const dest='release/ANY-MIXING.zip'
const stream=createWriteStream(temp,{flags:'wx'})
const writer=new ZipWriter(Writable.toWeb(stream),{useWebWorkers:false,level:6,bufferedWrite:false})
try {
  await writer.add('any@mixing/scripts/yandex-client.mjs',
    new BlobReader(await openAsBlob('node_modules/@dvxch/yandex-music/dist/index.mjs')),{unixMode:0o100644})
  await writer.add('any@mixing/scripts/browser-id3-writer.mjs',
    new BlobReader(await openAsBlob('node_modules/browser-id3-writer/dist/browser-id3-writer.mjs')),{unixMode:0o100644})
  for (const path of files.sort()) {
    if(path==='scripts/yandex-client.mjs'||path==='scripts/browser-id3-writer.mjs')continue
    const meta=await lstat(path)
    const binary=path===downloader
    if(!meta.isFile() || meta.size>(binary?40e6:16e6) || path.includes('..')) throw Error('Неожиданный файл '+path)
    const blob=await openAsBlob(path)
    if(binary) {
      const hash=createHash('sha256')
      for await (const chunk of blob.stream()) hash.update(chunk)
      if(hash.digest('hex')!==downloaderHash) throw Error('Не совпадает контрольная сумма '+path)
    }
    await writer.add('any@mixing/'+path,new BlobReader(blob),{
      level:binary?0:6,
      unixMode:binary || path.endsWith('.command')?0o100755:0o100644,lastModDate:meta.mtime
    })
  }
  await writer.close()
  await rename(temp,dest)
  console.log(`${dest} · ${files.length} файлов · ${((await stat(dest)).size/1e6).toFixed(2)} МБ`)
} catch (error) {
  stream.destroy()
  await rm(temp,{force:true})
  throw error
}
