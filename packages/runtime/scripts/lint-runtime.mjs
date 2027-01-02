import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'acorn'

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

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visitor)
    return
  }
  visitor(node)
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
    const child = node[key]
    if (child && typeof child === 'object') walkAst(child, visitor)
  }
}

const errors = []

// 1. Strict TypeScript typecheck
const tscBin = path.join(PACKAGE_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')
try {
  execFileSync(tscBin, ['-p', 'tsconfig.json', '--noEmit'], { cwd: PACKAGE_ROOT, stdio: 'inherit' })
} catch {
  errors.push('TypeScript typecheck failed.')
}

// 2. Security and packaging rules across src/
const srcFiles = walkFiles(SRC_DIR)
for (const filePath of srcFiles) {
  const content = readFileSync(filePath, 'utf8')
  const relPath = path.relative(PACKAGE_ROOT, filePath)
  if (/\brandomUUID\b/.test(content)) {
    errors.push(`${relPath}: crypto.randomUUID is forbidden in @shimizu/hafa-runtime; use crypto.getRandomValues instead.`)
  }
  if (/['"]@ruby\/3\.3-wasm-wasi/.test(content)) {
    errors.push(`${relPath}: @ruby/3.3-wasm-wasi must not be imported; load Ruby WASM from wasmUrl.`)
  }
}

// 3. Root barrel isolation: src/index.ts must never import workers, runtime engines, or acorn.
const rootBarrelPath = path.join(SRC_DIR, 'index.ts')
const rootBarrel = readFileSync(rootBarrelPath, 'utf8')
const forbiddenRootPatterns = [
  /['"]\.\/workers\//,
  /['"]\.\/js-analysis(?:\.js)?['"]/,
  /['"]\.\/file-staging(?:\.js)?['"]/,
  /['"]acorn['"]/,
  /['"]pyodide['"]/,
  /['"]@ruby\/wasm-wasi['"]/,
  /['"]@ruby\/3\.3-wasm-wasi['"]/,
  /['"]@bjorn3\/browser_wasi_shim['"]/,
  /['"]quickjs-emscripten['"]/,
  /['"]@jitl\/quickjs-wasmfile-release-sync['"]/,
]
for (const pattern of forbiddenRootPatterns) {
  if (pattern.test(rootBarrel)) {
    errors.push(`src/index.ts must not import worker, acorn, or runtime module matching ${pattern}.`)
  }
}

// 4. Packaging check: @ruby/3.3-wasm-wasi dropped from peerDependencies; acorn is sole dependency.
const pkg = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))
if (pkg.private !== true) {
  errors.push('package.json must set "private": true.')
}
if (pkg.peerDependencies?.['@ruby/3.3-wasm-wasi']) {
  errors.push('package.json peerDependencies must not include @ruby/3.3-wasm-wasi.')
}
if (!pkg.peerDependencies?.['@bjorn3/browser_wasi_shim']) {
  errors.push('package.json peerDependencies must include @bjorn3/browser_wasi_shim.')
}
const depKeys = Object.keys(pkg.dependencies ?? {})
if (depKeys.length !== 1 || depKeys[0] !== 'acorn') {
  errors.push(`package.json dependencies must contain only acorn, found: ${depKeys.join(', ') || '(none)'}.`)
}

// 5. JS analysis must not use RegExp literals or RegExp constructor on program text.
const jsAnalysisDistPath = path.join(PACKAGE_ROOT, 'dist', 'js-analysis.js')
// Check raw TypeScript source AND compiled JS (build must run before lint).
const jsAnalysisSrc = readFileSync(path.join(SRC_DIR, 'js-analysis.ts'), 'utf8')
if (/\bnew\s+RegExp\b|\bRegExp\s*\(/.test(jsAnalysisSrc)) {
  errors.push('src/js-analysis.ts must not use RegExp.')
}
let distCode
try {
  distCode = readFileSync(jsAnalysisDistPath, 'utf8')
} catch {
  errors.push('dist/js-analysis.js is missing; run `npm run build` before `npm run lint`.')
}
if (distCode !== undefined) {
  const ast = parse(distCode, { ecmaVersion: 'latest', sourceType: 'module' })
  walkAst(ast, (node) => {
    if (node.type === 'Literal' && node.regex) {
      errors.push('dist/js-analysis.js must not contain RegExp literals.')
    }
    if (
      (node.type === 'NewExpression' || node.type === 'CallExpression') &&
      node.callee?.type === 'Identifier' &&
      node.callee.name === 'RegExp'
    ) {
      errors.push('dist/js-analysis.js must not invoke RegExp.')
    }
  })
}

if (errors.length > 0) {
  for (const error of errors) console.error(`ERROR: ${error}`)
  process.exit(1)
}

console.log(`Lint passed (${srcFiles.length} source files checked).`)
