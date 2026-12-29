import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve, relative, sep } from 'node:path'

const pages = process.argv.includes('--pages')
const dist = resolve(pages ? '.work/pages/any-mixing' : 'dist')
async function list(dir) {
  const results=[]
  for (const entry of await readdir(dir,{withFileTypes:true})) {
    const path = resolve(dir,entry.name)
    if (entry.isDirectory()) results.push(...await list(path))
    else if (entry.isFile() && entry.name !== 'sw.js' && !['.nojekyll','start.html'].includes(entry.name)) results.push('/'+relative(dist,path).split(sep).join('/'))
  }
  return results
}
// Keep notices available in the prebuilt, portable mixer.
if (!pages) {
  const notices = resolve(dist,'licenses')
  await mkdir(notices,{recursive:true})
  for (const name of ['wasm-media-encoders','@swc/helpers','@zip.js/zip.js','@dvxch/yandex-music',
    'music-metadata','strtok3','media-typer','@borewit/text-codec','win-guid','token-types','@tokenizer/token','ieee754']) {
    const filename = name.replace(/^@/,'').replace('/','-')+'.txt'
    const license=resolve('node_modules',name,'LICENSE')
    await copyFile(license,resolve(notices,filename)).catch(error=>{
      if(error.code!=='ENOENT')throw error
      return copyFile(license+'.txt',resolve(notices,filename))
    })
  }
  await copyFile(resolve('licenses/LAME-COPYING.txt'),resolve(notices,'LAME-COPYING.txt'))
  await copyFile(resolve('node_modules/browser-id3-writer/LICENSE.md'),resolve(notices,'browser-id3-writer.txt'))
}

const files = (await list(dist)).sort()
const template = await readFile(new URL(pages?'./pages-sw.js':'./sw.js',import.meta.url),'utf8')
const hash = createHash('sha256').update(template)
let bytes = 0
for (const path of files) {
  if (!/\.(?:m?js|html|css|wasm|woff2|svg|txt)$/.test(path) || /(^|\/)(?:qa|samples|test-output|yt-dlp|\.work)\//.test(path)) {
    throw Error('Файл за пределами состава приложения: '+path)
  }
  let b = await readFile(dist+path)
  if (pages && path==='/index.html') b=Buffer.from(b.toString().replace(/ data-version="[0-9a-f]{20}"/,''))
  if (pages && /\.(?:js|html)$/.test(path) &&
      ['/api/track','trackLinkForm','getDisplayMedia','tab-capture.worker','download.worker'].some(item=>b.includes(item))) {
    throw Error('В веб-сборке обнаружен загрузчик или запись вкладки в '+path)
  }
  hash.update(path).update('\0').update(b)
  bytes += b.length
}
const version = hash.digest('hex').slice(0,20)
await writeFile(resolve(dist,'sw.js'),template.replace('__VERSION__',version).replace('__SHELL_FILES__',JSON.stringify(files)))
if (pages) {
  const index = resolve(dist,'index.html')
  const html = (await readFile(index,'utf8')).replace(/<html(?: data-version="[0-9a-f]{20}")? /,'<html data-version="'+version+'" ')
  await writeFile(index,html)
  // Older cache-first workers intercept the root and index.html, even with
  // a query string. This entry point can reach the new app on the first visit.
  await writeFile(resolve(dist,'start.html'),html)
  await writeFile(resolve(dist,'.nojekyll'),'')
}
console.log(`Кеш приложения ${version} · ${files.length} файлов · ${(bytes/1e6).toFixed(2)} МБ`)
