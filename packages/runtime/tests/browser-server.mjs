import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST_DIR = path.join(PACKAGE_ROOT, 'dist')
const port = Number(process.argv[2] || '4179')

const MIME_TYPES = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
}

const HARNESS_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>hafa-runtime browser test</title></head>
<body><main id="status">ready</main></body>
</html>
`

const server = createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0]

  // Allow opaque sandboxed srcdoc frames (Origin: null) to load built ESM assets, matching production CORS.
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')

  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('ok')
    return
  }

  if (urlPath === '/' || urlPath === '/index.html') {
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] })
    res.end(HARNESS_HTML)
    return
  }

  if (urlPath.startsWith('/dist/')) {
    const relPath = path.posix.normalize(urlPath.slice('/dist/'.length))
    if (relPath.startsWith('..') || path.isAbsolute(relPath)) {
      res.writeHead(400)
      res.end('bad path')
      return
    }
    const targetPath = path.join(DIST_DIR, relPath)
    if (!targetPath.startsWith(DIST_DIR + path.sep)) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    try {
      const content = await readFile(targetPath)
      const ext = path.extname(targetPath)
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' })
      res.end(content)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
    return
  }

  res.writeHead(404)
  res.end('not found')
})

server.listen(port, '127.0.0.1', () => {
  console.log(`hafa-runtime test server listening on http://127.0.0.1:${port}`)
})
