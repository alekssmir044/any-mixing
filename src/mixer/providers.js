// The same allowlist runs before sending a URL and before starting yt-dlp.
// A failed direct download must never be retried through the cloud service.
const sites = ['youtube.com','youtu.be','soundcloud.com','bandcamp.com','vimeo.com',
  'tiktok.com','vk.com','vkvideo.ru','rutube.ru','mixcloud.com','dailymotion.com','dai.ly']

export function supportedPage(url) {
  if (url.protocol!=='https:' || url.username || url.password || url.port) return false
  for (const key of url.searchParams.keys()) {
    if (/(?:^|[-_])(?:sig|signature|token|key|auth|credential|policy|expires|jwt)$/i.test(key)) return false
  }
  // These are HTML pages even though their titles can end in .ogg or .mp3.
  if (url.hostname==='commons.wikimedia.org') return url.pathname.startsWith('/wiki/File:')
  if (url.hostname==='archive.org' || url.hostname==='www.archive.org') return /^\/(?:details|embed)\//.test(url.pathname)
  let path
  try {path=decodeURIComponent(url.pathname)} catch {return false}
  if (/\.(mp3|m4a|flac|wav|wave|ogg|oga|opus|webm|aac|aif|aiff|caf)$/i.test(path)) return false
  return sites.some(host=>url.hostname===host || url.hostname.endsWith('.'+host))
}
