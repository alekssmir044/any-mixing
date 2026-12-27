import {defineConfig} from 'vite'
import {download} from './scripts/download.mjs'
import {headers} from './scripts/local-files.mjs'

const privatePaths = ['**/yt-dlp/**','**/runtime/**','**/.original/**','**/.work/**','**/test-output/**','**/samples/**','**/qa/**','**/release/**']

export default defineConfig(({mode})=>({
  base:mode==='pages'?'/any-mixing/':'/',
  worker: {format:'es'},
  server: {
    host:'127.0.0.1', port:5200, strictPort:true, hmr:false, headers,
    watch:{ignored:privatePaths},
    fs:{deny:[...privatePaths,'**/*.{mp3,MP3,flac,FLAC,m4a,M4A,wav,WAV,aif,aiff,zip}','**/.env*','**/*.{crt,pem}','**/.git/**']}
  },
  build: {target:'es2022', cssTarget:'chrome120',outDir:mode==='pages'?'.work/pages/any-mixing':'dist'},
  plugins:[{
    name:'hosted-mixer',
    apply:(_,env)=>env.mode==='pages',
    transformIndexHtml(html) {
      return {
        html:html
          .replace(/<!-- local-start -->[\s\S]*?<!-- end-local-start -->/,'<p>Загружаем микшер…</p>')
          .replace(/<!-- local-download -->[\s\S]*?<!-- end-local-download -->/,
            '<p id="localOnly">Загрузка трека <span>через yt-dlp</span> работает только локально.</p>'),
        tags:[{tag:'meta',attrs:{
          'http-equiv':'Content-Security-Policy',
          content:"default-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'self'; media-src blob:; connect-src 'self'"
        },injectTo:'head-prepend'}]
      }
    }
  },{
    name:'local-track-download',
    apply:(_,env)=>env.mode!=='pages',
    configureServer(server){
      server.middlewares.use((req,res,next)=>{
        if (req.url==='/mix.html') req.url='/'
        if (req.url!=='/api/track') return next()
        for (const [k,v] of Object.entries(headers)) res.setHeader(k,v)
        void download(req,res,'http://127.0.0.1:'+server.config.server.port)
      })
    }
  }]
}))
