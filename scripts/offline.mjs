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
    else if (entry.isFile() && entry.name !== 'sw.js') results.push('/'+relative(dist,path).split(sep).join('/'))
  }
  return results
}
// Keep notices available in the prebuilt, portable mixer.
if (!pages) {
  const notices = resolve(dist,'licenses')
  await mkdir(notices,{recursive:true})
  for (const name of ['wasm-media-encoders','@swc/helpers','@zip.js/zip.js']) {
    const filename = name.replace(/^@/,'').replace('/','-')+'.txt'
    await copyFile(resolve('node_modules',name,'LICENSE'),resolve(notices,filename))
  }
  await copyFile(resolve('licenses/LAME-COPYING.txt'),resolve(notices,'LAME-COPYING.txt'))
}

const files = (await list(dist)).sort()
const template = await readFile(new URL('./sw.js',import.meta.url),'utf8')
const hash = createHash('sha256').update(template)
let bytes = 0
for (const path of files) {
  if (!/\.(?:m?js|html|css|wasm|woff2|svg|txt)$/.test(path) || /(^|\/)(?:qa|samples|test-output|yt-dlp|\.work)\//.test(path)) {
    throw Error('Файл за пределами состава приложения: '+path)
  }
  const b = await readFile(dist+path)
  if (pages && /\.(?:js|html)$/.test(path) &&
      ['/api/track','trackLinkForm','getDisplayMedia','tab-capture.worker','download.worker'].some(item=>b.includes(item))) {
    throw Error('В веб-сборке обнаружен загрузчик или запись вкладки в '+path)
  }
  hash.update(path).update('\0').update(b)
  bytes += b.length
}
const version = hash.digest('hex').slice(0,20)
await writeFile(resolve(dist,'sw.js'),template.replace('__VERSION__',version).replace('__SHELL_FILES__',JSON.stringify(files)))
if (pages) await writeFile(resolve(dist,'.nojekyll'),'')
console.log(`Кеш приложения ${version} · ${files.length} файлов · ${(bytes/1e6).toFixed(2)} МБ`)
