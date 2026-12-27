import {defineConfig} from 'vite'
import {download} from './scripts/download.mjs'
import {headers} from './scripts/local-files.mjs'

const privatePaths = ['**/yt-dlp/**','**/.original/**','**/.work/**','**/test-output/**','**/samples/**','**/qa/**','**/release/**']

export default defineConfig({
  worker: {format:'es'},
  server: {
    host:'127.0.0.1', port:5200, strictPort:true, hmr:false, headers,
    watch:{ignored:privatePaths},
    fs:{deny:[...privatePaths,'**/*.{mp3,MP3,flac,FLAC,m4a,M4A,wav,WAV,aif,aiff,zip}','**/.env*','**/*.{crt,pem}','**/.git/**']}
  },
  build: {target:'es2022', cssTarget:'chrome120'},
  plugins:[{
    name:'local-track-download',
    configureServer(server){
      server.middlewares.use((req,res,next)=>{
        if (req.url==='/mix.html') req.url='/'
        if (req.url!=='/api/track') return next()
        for (const [k,v] of Object.entries(headers)) res.setHeader(k,v)
        void download(req,res,'http://127.0.0.1:'+server.config.server.port)
      })
    }
  }]
})
