import './mixer/styles.css'
import { assetURL } from './asset.ts'
import { createMixer } from './mixer/app.js'

const web=import.meta.env.MODE==='pages'
if (web && location.pathname===import.meta.env.BASE_URL+'start.html') {
  history.replaceState(history.state,'',import.meta.env.BASE_URL+location.search+location.hash)
}

document.getElementById('startup')!.remove()
document.querySelector<HTMLElement>('.app')!.hidden=false
const mixer=createMixer()
window.addEventListener('pagehide',mixer.stop)

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  const updating=!!navigator.serviceWorker.controller
  void navigator.serviceWorker.register(assetURL('sw.js'),{updateViaCache:'none'}).then(registration=>{
    // On Pages a different build ID registers the new worker immediately.
    if (web) return
    const update=()=>mixer.toast('Доступна новая версия. Закройте вкладки микшера и откройте его снова.')
    if (registration.waiting) update()
    registration.addEventListener('updatefound',()=>{
      const next=registration.installing
      next?.addEventListener('statechange',()=>{
        if (next.state==='installed' && updating) update()
      })
    })
  }).catch(()=>mixer.toast(web
    ? 'Для следующего запуска понадобится интернет.'
    : 'Офлайн-кеш недоступен. Не выключайте локальный сервер.'))
}
