import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'
import { computeIntegrity } from '../scripts/inspect-pack.mjs'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NODE_MODULES = path.join(PACKAGE_ROOT, 'node_modules')
const FIXTURES_DIR = path.join(PACKAGE_ROOT, 'tests', 'fixtures')
const port = Number(process.argv[2] || '4179')
const tarballEnv = process.env.RUNTIME_TEST_TARBALL
const expectedIntegrity = process.env.RUNTIME_TEST_EXPECTED_INTEGRITY

let extractedTempDir = null
let DIST_DIR = path.join(PACKAGE_ROOT, 'dist')
let sourceDescription = DIST_DIR

if (tarballEnv) {
  const resolvedTarball = path.resolve(tarballEnv)
  const hashes = computeIntegrity(resolvedTarball)
  if (expectedIntegrity && hashes.integrity !== expectedIntegrity) {
    throw new Error(
      `RUNTIME_TEST_TARBALL integrity mismatch: got ${hashes.integrity}, expected ${expectedIntegrity}`,
    )
  }
  extractedTempDir = mkdtempSync(path.join(os.tmpdir(), 'hafa-runtime-browser-tar-'))
  execFileSync('tar', ['-xzf', resolvedTarball, '-C', extractedTempDir])
  DIST_DIR = path.join(extractedTempDir, 'package', 'dist')
  sourceDescription = `${resolvedTarball} (${hashes.integrity})`
}

function cleanupTempDir() {
  if (extractedTempDir) {
    rmSync(extractedTempDir, { recursive: true, force: true })
    extractedTempDir = null
  }
}

process.on('exit', cleanupTempDir)
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanupTempDir()
    process.exit(0)
  })
}

const MIME_TYPES = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
}

const HARNESS_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>hafa-runtime browser test</title></head>
<body><main id="status">ready</main></body>
</html>
`

const TEST_ORIGIN = `http://127.0.0.1:${port}`

const CSP_FRAME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>hafa-runtime strict csp frame</title></head>
<body><script src="/test-bundles/csp-frame-client.js"></script></body>
</html>
`

// Mirrors p2.03's opaque frame CSP: names the test origin explicitly (since 'self' does not
// match inside an opaque sandbox="allow-scripts" frame in WebKit) and omits blob: from
// connect-src so any blob: fetch (such as an invalid Pyodide stdLibURL) is blocked.
const STRICT_FRAME_CSP = `default-src 'none'; script-src ${TEST_ORIGIN} 'wasm-unsafe-eval' blob:; worker-src blob:; connect-src ${TEST_ORIGIN}`

async function buildTestBundles() {
  const alias = {
    '@hafa-runtime/index': path.join(DIST_DIR, 'index.js'),
    '@hafa-runtime/file-staging': path.join(DIST_DIR, 'file-staging.js'),
    '@hafa-runtime/workers/python': path.join(DIST_DIR, 'workers', 'python.js'),
    '@hafa-runtime/workers/ruby': path.join(DIST_DIR, 'workers', 'ruby.js'),
    '@hafa-runtime/workers/javascript': path.join(DIST_DIR, 'workers', 'javascript.js'),
  }

  const esmEntries = {
    'python-worker.js': path.join(FIXTURES_DIR, 'python-test-worker.mjs'),
    'ruby-worker.js': path.join(FIXTURES_DIR, 'ruby-test-worker.mjs'),
    'js-worker.js': path.join(FIXTURES_DIR, 'js-test-worker.mjs'),
    'file-staging.js': path.join(DIST_DIR, 'file-staging.js'),
  }

  // Classic IIFE bundles for opaque sandbox="allow-scripts" blob workers (matching p2.03,
  // since Chromium refuses type:"module" blob workers inside opaque frames).
  const iifeEntries = {
    'python-worker-classic.js': path.join(FIXTURES_DIR, 'python-test-worker.mjs'),
    'ruby-worker-classic.js': path.join(FIXTURES_DIR, 'ruby-test-worker.mjs'),
    'js-worker-classic.js': path.join(FIXTURES_DIR, 'js-test-worker.mjs'),
    'csp-frame-client.js': path.join(FIXTURES_DIR, 'csp-frame-client.mjs'),
  }

  const bundles = new Map()
  for (const [name, entryPoint] of Object.entries(esmEntries)) {
    const result = await esbuild({
      entryPoints: [entryPoint],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      write: false,
      alias,
      nodePaths: [NODE_MODULES],
      external: ['node:*', 'ws'],
    })
    bundles.set(name, result.outputFiles[0].text)
  }
  for (const [name, entryPoint] of Object.entries(iifeEntries)) {
    const result = await esbuild({
      entryPoints: [entryPoint],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      write: false,
      alias,
      nodePaths: [NODE_MODULES],
      external: ['node:*', 'ws'],
    })
    bundles.set(name, result.outputFiles[0].text)
  }
  return bundles
}

async function serveStaticFrom(baseDir, rawRelPath, res) {
  const relPath = path.posix.normalize(rawRelPath)
  if (relPath.startsWith('..') || path.isAbsolute(relPath)) {
    res.writeHead(400)
    res.end('bad path')
    return
  }
  const targetPath = path.join(baseDir, relPath)
  if (!targetPath.startsWith(baseDir + path.sep)) {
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
}

const bundles = await buildTestBundles()

const PYODIDE_DIR = path.join(NODE_MODULES, 'pyodide')
const RUBY_WASM_DIR = path.join(NODE_MODULES, '@ruby', '3.3-wasm-wasi', 'dist')
const QUICKJS_WASM_DIR = path.join(NODE_MODULES, '@jitl', 'quickjs-wasmfile-release-sync', 'dist')

const server = createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0]

  // Allow opaque sandboxed srcdoc frames (Origin: null) and blob:null workers to load assets, matching production CORS.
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

  if (urlPath === '/csp-frame.html') {
    res.writeHead(200, {
      'Content-Type': MIME_TYPES['.html'],
      'Content-Security-Policy': STRICT_FRAME_CSP,
    })
    res.end(CSP_FRAME_HTML)
    return
  }

  if (urlPath.startsWith('/test-bundles/')) {
    const name = urlPath.slice('/test-bundles/'.length)
    const bundle = bundles.get(name)
    if (bundle) {
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.js'] })
      res.end(bundle)
      return
    }
    res.writeHead(404)
    res.end('not found')
    return
  }

  if (urlPath.startsWith('/dist/')) {
    await serveStaticFrom(DIST_DIR, urlPath.slice('/dist/'.length), res)
    return
  }

  if (urlPath.startsWith('/assets/pyodide-no-binaries/')) {
    const rel = urlPath.slice('/assets/pyodide-no-binaries/'.length)
    if (rel === 'pyodide.asm.wasm' || rel === 'python_stdlib.zip') {
      res.writeHead(404)
      res.end('blocked to prove host-provided bytes are used')
      return
    }
    await serveStaticFrom(PYODIDE_DIR, rel, res)
    return
  }

  if (urlPath.startsWith('/assets/pyodide/')) {
    await serveStaticFrom(PYODIDE_DIR, urlPath.slice('/assets/pyodide/'.length), res)
    return
  }

  if (urlPath.startsWith('/assets/ruby/')) {
    await serveStaticFrom(RUBY_WASM_DIR, urlPath.slice('/assets/ruby/'.length), res)
    return
  }

  if (urlPath.startsWith('/assets/quickjs/')) {
    await serveStaticFrom(QUICKJS_WASM_DIR, urlPath.slice('/assets/quickjs/'.length), res)
    return
  }

  res.writeHead(404)
  res.end('not found')
})

server.listen(port, '127.0.0.1', () => {
  console.log(`hafa-runtime test server listening on http://127.0.0.1:${port} (serving ${sourceDescription})`)
})
