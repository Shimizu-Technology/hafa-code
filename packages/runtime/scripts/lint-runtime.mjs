import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DIR = path.join(PACKAGE_ROOT, 'src')

function walkFiles(dir) {
  const results = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath))
    } else if (entry.isFile() && /\.(?:ts|mts|js|mjs)$/.test(entry.name)) {
      results.push(fullPath)
    }
  }
  return results
}

const errors = []

// 1. Strict TypeScript typecheck
const tscBin = path.join(PACKAGE_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')
try {
  execFileSync(tscBin, ['-p', 'tsconfig.json', '--noEmit'], { cwd: PACKAGE_ROOT, stdio: 'inherit' })
} catch {
  errors.push('TypeScript typecheck failed.')
}

// 2. Security rule: opaque blob:null workers are not secure contexts and lack crypto.randomUUID.
const srcFiles = walkFiles(SRC_DIR)
for (const filePath of srcFiles) {
  const content = readFileSync(filePath, 'utf8')
  const relPath = path.relative(PACKAGE_ROOT, filePath)
  if (/\brandomUUID\b/.test(content)) {
    errors.push(`${relPath}: crypto.randomUUID is forbidden in @shimizu/hafa-runtime; use crypto.getRandomValues instead.`)
  }
}

// 3. Root barrel isolation: src/index.ts must never import workers or runtime engines.
const rootBarrelPath = path.join(SRC_DIR, 'index.ts')
const rootBarrel = readFileSync(rootBarrelPath, 'utf8')
const forbiddenRootPatterns = [
  /['"]\.\/workers\//,
  /['"]pyodide['"]/,
  /['"]@ruby\/wasm-wasi['"]/,
  /['"]@ruby\/3\.3-wasm-wasi['"]/,
  /['"]@bjorn3\/browser_wasi_shim['"]/,
  /['"]quickjs-emscripten['"]/,
  /['"]@jitl\/quickjs-wasmfile-release-sync['"]/,
]
for (const pattern of forbiddenRootPatterns) {
  if (pattern.test(rootBarrel)) {
    errors.push(`src/index.ts must not import worker or runtime module matching ${pattern}.`)
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`ERROR: ${error}`)
  process.exit(1)
}

console.log(`Lint passed (${srcFiles.length} source files checked).`)
