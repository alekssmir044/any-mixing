import { createReadStream, statSync } from 'node:fs'

export const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff'
}

export function staticFile(req, res, filename, contentType) {
  const stat = statSync(filename, {throwIfNoEntry:false})
  if (!stat?.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('404')
    return
  }
  res.writeHead(200, {
    'Content-Type':contentType, 'Content-Length':stat.size,
    'Cache-Control':'no-store'
  })
  if (req.method === 'HEAD') return res.end()
  const file = createReadStream(filename)
  file.on('error', () => res.destroy())
  res.on('close', () => file.destroy())
  file.pipe(res)
}
