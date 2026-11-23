import { createReadStream, watch } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm',
}

export function within(directory: string, path: string) {
  const tail = relative(directory, path)
  return tail !== '..' && !tail.startsWith('..' + sep) && !isAbsolute(tail)
}

function visible(directory: string, path: string) {
  return within(directory, path) && relative(directory, path).split(sep).every(part => !part.startsWith('.'))
}

async function serve(folder: string, acceptsPublic: (port: number, host: string) => boolean) {
  const live = { revision: 0, port: 0 }
  const server = createServer(async (request, response) => {
    const end = (status: number) => { response.writeHead(status); response.end() }
    const peer = request.socket.remoteAddress
    const authority = request.headers.host ?? ''
    const host = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i.exec(authority)
    if (!peer || !(peer.startsWith('127.') || peer === '::1' || peer.startsWith('::ffff:127.')) ||
        (!(host && (host[1] === undefined || (+host[1] >= 1 && +host[1] <= 65535))) && !acceptsPublic(live.port, authority))) return end(403)
    if (request.method !== 'GET' && request.method !== 'HEAD') return end(405)
    let path: string
    try {
      path = decodeURIComponent(request.url?.split('?')[0] ?? '')
      if (!path.startsWith('/') || path.startsWith('//') || /[\\\x00]/.test(path) ||
          path.split('/').some(part => part.startsWith('.'))) return end(403)
    } catch { return end(400) }
    try {
      let file = await realpath(resolve(folder, '.' + path))
      if (!visible(folder, file)) return end(403)
      if ((await stat(file)).isDirectory()) file = await realpath(resolve(file, 'index.html'))
      if (!visible(folder, file)) return end(403)
      const info = await stat(file)
      if (!info.isFile()) return end(404)
      response.writeHead(200, {
        'Content-Type': mime[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': info.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      })
      if (request.method === 'HEAD') { response.end(); return }
      const stream = createReadStream(file)
      stream.on('error', () => response.destroy())
      response.on('close', () => stream.destroy())
      stream.pipe(response)
    } catch { end(404) }
  })
  const watcher = watch(folder, { recursive: true }, (_event, filename) => {
    if (!filename || filename.split(sep).every(part => !part.startsWith('.'))) live.revision++
  })
  const close = () => { watcher.close(); server.close(); server.closeAllConnections() }
  watcher.once('error', close)
  try {
    await new Promise<void>((ready, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); ready() })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('The static preview did not start.')
    live.port = address.port
    return { live, server, close }
  } catch (error) { close(); throw error }
}

export function staticPreviews(acceptsPublic: (port: number, host: string) => boolean = () => false) {
  const active = new Map<string, { project: string; name: string; port: number }>()
  const folders = new Map<string, ReturnType<typeof serve>>()
  let closed = false
  return {
    async show(project: string, input: string) {
      if (typeof input !== 'string' || !/\.html?$/i.test(input) || input.includes('\0')) throw new Error('Choose an HTML file.')
      const candidate = resolve(project, input)
      if (!visible(project, candidate)) throw new Error('The HTML file must be inside the project.')
      const file = await realpath(candidate)
      if (!visible(project, file) || !/\.html?$/i.test(file) || !(await stat(file)).isFile()) {
        throw new Error('The HTML file must be inside the project.')
      }
      if (closed) throw new Error('Preview is stopping.')
      const folder = dirname(file)
      let pending = folders.get(folder)
      if (!pending) {
        pending = serve(folder, acceptsPublic)
        folders.set(folder, pending)
        void pending.then(value => {
          value.server.once('close', () => {
            if (folders.get(folder) === pending) folders.delete(folder)
            for (const [key, row] of active) if (row.port === value.live.port) active.delete(key)
          })
        }, () => { if (folders.get(folder) === pending) folders.delete(folder) })
      }
      const { live } = await pending
      if (closed) throw new Error('Preview is stopping.')
      active.set(JSON.stringify([project, file]), { project, name: relative(project, file), port: live.port })
      return { target: `http://127.0.0.1:${live.port}/${encodeURIComponent(relative(folder, file))}`, file: relative(project, file), revision: live.revision }
    },
    ports() { return [...active.values()] },
    async dispose() {
      closed = true
      const settled = await Promise.allSettled(folders.values())
      for (const value of settled) if (value.status === 'fulfilled') value.value.close()
    },
  }
}
