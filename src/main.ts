import './mixer/styles.css'
import { createMixer } from './mixer/app.js'

document.getElementById('startup')!.remove()
document.querySelector<HTMLElement>('.app')!.hidden=false
const mixer=createMixer()
window.addEventListener('pagehide',mixer.stop)

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  const updating=!!navigator.serviceWorker.controller
  void navigator.serviceWorker.register(import.meta.env.BASE_URL+'sw.js',{updateViaCache:'none'}).then(registration=>{
    const update=()=>mixer.toast('Доступна новая версия. Закройте вкладки микшера и откройте его снова.')
    if (registration.waiting) update()
    registration.addEventListener('updatefound',()=>{
      const next=registration.installing
      next?.addEventListener('statechange',()=>{
        if (next.state==='installed' && updating) update()
      })
    })
  }).catch(()=>mixer.toast(import.meta.env.MODE==='pages'
    ? 'Для следующего запуска понадобится интернет.'
    : 'Офлайн-кеш недоступен. Не выключайте локальный сервер.'))
}
