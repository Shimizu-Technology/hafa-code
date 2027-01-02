import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'

const DIST_DIRECTORY = new URL('../dist/', import.meta.url)
const HEADERS_PATH = new URL('_headers', DIST_DIRECTORY)
const ASSETS_DIRECTORY = new URL('assets/', DIST_DIRECTORY)
const PREVIEW_FRAME_PATH = new URL('preview-frame.html', DIST_DIRECTORY)
const SERVICE_WORKER_PATH = new URL('sw.js', DIST_DIRECTORY)
const RUNNER_HEADERS = {
  ruby: '/assets/rubyRunner.worker-*.js',
  javascript: '/assets/javascriptRunner.worker-*.js',
  typescript: '/assets/typescriptRunner.worker-*.js',
  sql: '/assets/sqlRunner.worker-*.js',
  python: '/assets/pythonRunner.worker-*.js',
  java: '/assets/javaRunner.worker-*.js',
  go: '/assets/goRunner.worker-*.js',
}
const JAVA_BOOTSTRAP_HEADER = '/javaRunner.bootstrap.js'
const PYODIDE_RUNTIME_FILES = ['pyodide-lock.json', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip']

function parseHeaderRules(source) {
  const rules = new Map()
  let currentPath = null

  source.split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return

    if (!/^\s/.test(line)) {
      currentPath = trimmed
      rules.set(currentPath, new Map())
      return
    }

    assert(currentPath, `Header appears before a path rule: ${trimmed}`)
    const separator = trimmed.indexOf(':')
    assert(separator > 0, `Invalid header line: ${trimmed}`)
    const name = trimmed.slice(0, separator).trim().toLowerCase()
    const value = trimmed.slice(separator + 1).trim()
    rules.get(currentPath).set(name, value)
  })

  return rules
}

function directiveSources(policy, directiveName) {
  const directive = policy
    .split(';')
    .map((part) => part.trim())
    .find((part) => part === directiveName || part.startsWith(`${directiveName} `))

  assert(directive, `Missing ${directiveName} directive`)
  return directive.split(/\s+/).slice(1)
}

function wildcardPathMatches(pattern, candidate) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')
  return new RegExp(`^${escaped}$`).test(candidate)
}

const headers = parseHeaderRules(await readFile(HEADERS_PATH, 'utf8'))
const previewFrame = await readFile(PREVIEW_FRAME_PATH, 'utf8')
const serviceWorker = await readFile(SERVICE_WORKER_PATH, 'utf8')
const applicationPolicy = headers.get('/*')?.get('content-security-policy')
const rubyRunnerPolicy = headers.get(RUNNER_HEADERS.ruby)?.get('content-security-policy')
const javascriptRunnerPolicy = headers.get(RUNNER_HEADERS.javascript)?.get('content-security-policy')
const typescriptRunnerPolicy = headers.get(RUNNER_HEADERS.typescript)?.get('content-security-policy')
const sqlRunnerPolicy = headers.get(RUNNER_HEADERS.sql)?.get('content-security-policy')
const pythonRunnerPolicy = headers.get(RUNNER_HEADERS.python)?.get('content-security-policy')
const javaRunnerPolicy = headers.get(RUNNER_HEADERS.java)?.get('content-security-policy')
const javaBootstrapPolicy = headers.get(JAVA_BOOTSTRAP_HEADER)?.get('content-security-policy')
const goRunnerPolicy = headers.get(RUNNER_HEADERS.go)?.get('content-security-policy')

assert(applicationPolicy, 'Missing application Content-Security-Policy')
assert(rubyRunnerPolicy, 'Missing Ruby runner worker Content-Security-Policy')
assert(javascriptRunnerPolicy, 'Missing JavaScript runner worker Content-Security-Policy')
assert(typescriptRunnerPolicy, 'Missing TypeScript runner worker Content-Security-Policy')
assert(sqlRunnerPolicy, 'Missing SQL runner worker Content-Security-Policy')
assert(pythonRunnerPolicy, 'Missing Python runner worker Content-Security-Policy')
assert(javaRunnerPolicy, 'Missing Java runner worker Content-Security-Policy')
assert(javaBootstrapPolicy, 'Missing Java bootstrap worker Content-Security-Policy')
assert(goRunnerPolicy, 'Missing Go runner worker Content-Security-Policy')
assert.match(
  previewFrame,
  /<iframe\b[^>]*\bsandbox=["']allow-scripts["'][^>]*>/i,
  'Nested web preview must permit scripts and no other sandbox capabilities',
)
assert(!/allow-modals|allow-same-origin|allow-forms|allow-popups|allow-top-navigation/i.test(previewFrame), 'Nested web preview must not regain restricted browser capabilities')

const applicationScripts = directiveSources(applicationPolicy, 'script-src')
const applicationConnections = directiveSources(applicationPolicy, 'connect-src')
const applicationFrames = directiveSources(applicationPolicy, 'frame-src')
const applicationThirdPartyOrigins = new Set(
  [...applicationScripts, ...applicationConnections].filter((source) => source.startsWith('https://')),
)
assert(applicationScripts.includes("'wasm-unsafe-eval'"), 'Application CSP must permit WebAssembly compilation')
assert(!applicationScripts.includes("'unsafe-eval'"), 'Application CSP must not permit JavaScript string evaluation')
for (const origin of ['https://clerk.code.shimizu-technology.com', 'https://challenges.cloudflare.com']) {
  assert(applicationScripts.includes(origin), `Application CSP script-src must allow ${origin}`)
  assert(applicationConnections.includes(origin), `Application CSP connect-src must allow ${origin}`)
  assert(applicationFrames.includes(origin), `Application CSP frame-src must allow ${origin}`)
}
// Clerk's sign-in protection connects on ports of its own, which https://*.clerk.com does not cover.
assert(applicationConnections.includes('https://*.protect.clerk.com:*'), 'Application CSP connect-src must allow https://*.protect.clerk.com on any port')
assert(
  !applicationConnections.includes('https://*.shimizu-technology.com'),
  'Application CSP connect-src must use exact Shimizu origins instead of a broad *.shimizu-technology.com wildcard',
)
assert(
  !applicationPolicy.includes('shimizutechnology.com'),
  'Application CSP must not reference the misspelled shimizutechnology.com domain',
)

const rubyRunnerScripts = directiveSources(rubyRunnerPolicy, 'script-src')
assert(rubyRunnerScripts.includes("'wasm-unsafe-eval'"), 'Ruby runner CSP must permit WebAssembly compilation')
assert(rubyRunnerScripts.includes("'unsafe-eval'"), 'Ruby runner CSP must permit the ruby.wasm JS bridge')
assert.deepEqual(directiveSources(rubyRunnerPolicy, 'connect-src'), ["'self'"])
assert(!rubyRunnerPolicy.includes('clerk'), 'Ruby runner CSP must not inherit application third-party script origins')

const javascriptRunnerScripts = directiveSources(javascriptRunnerPolicy, 'script-src')
assert(javascriptRunnerScripts.includes("'wasm-unsafe-eval'"), 'JavaScript runner CSP must permit WebAssembly compilation')
assert(!javascriptRunnerScripts.includes("'unsafe-eval'"), 'JavaScript runner CSP must not permit JavaScript string evaluation')
assert.deepEqual(directiveSources(javascriptRunnerPolicy, 'connect-src'), ["'self'"])
assert(!javascriptRunnerPolicy.includes('clerk'), 'JavaScript runner CSP must not inherit application third-party script origins')

const typescriptRunnerScripts = directiveSources(typescriptRunnerPolicy, 'script-src')
assert(typescriptRunnerScripts.includes("'wasm-unsafe-eval'"), 'TypeScript runner CSP must permit WebAssembly compilation')
assert(!typescriptRunnerScripts.includes("'unsafe-eval'"), 'TypeScript runner CSP must not permit browser JavaScript string evaluation')
assert.deepEqual(directiveSources(typescriptRunnerPolicy, 'connect-src'), ["'self'"])
assert(!typescriptRunnerPolicy.includes('clerk'), 'TypeScript runner CSP must not inherit application third-party script origins')

const sqlRunnerScripts = directiveSources(sqlRunnerPolicy, 'script-src')
assert(sqlRunnerScripts.includes("'wasm-unsafe-eval'"), 'SQL runner CSP must permit WebAssembly compilation')
assert(!sqlRunnerScripts.includes("'unsafe-eval'"), 'SQL runner CSP must not permit JavaScript string evaluation')
assert.deepEqual(directiveSources(sqlRunnerPolicy, 'connect-src'), ["'self'"])
assert(!sqlRunnerPolicy.includes('clerk'), 'SQL runner CSP must not inherit application third-party script origins')

const pythonRunnerScripts = directiveSources(pythonRunnerPolicy, 'script-src')
assert(pythonRunnerScripts.includes("'wasm-unsafe-eval'"), 'Python runner CSP must permit WebAssembly compilation')
assert(!pythonRunnerScripts.includes("'unsafe-eval'"), 'Python runner CSP must not permit JavaScript string evaluation')
assert.deepEqual(directiveSources(pythonRunnerPolicy, 'connect-src'), ["'self'"])
assert(!pythonRunnerPolicy.includes('clerk'), 'Python runner CSP must not inherit application third-party script origins')

const goRunnerScripts = directiveSources(goRunnerPolicy, 'script-src')
assert.deepEqual(goRunnerScripts, ["'self'", "'wasm-unsafe-eval'"], 'Go runner CSP must permit only same-origin scripts and WebAssembly compilation')
assert.deepEqual(directiveSources(goRunnerPolicy, 'connect-src'), ["'self'"], 'Go runner CSP must fetch only its same-origin runtime')
assert.deepEqual(directiveSources(goRunnerPolicy, 'worker-src'), ["'none'"], 'Go runner CSP must block nested workers')
assert.deepEqual(directiveSources(goRunnerPolicy, 'default-src'), ["'none'"], 'Go runner CSP must deny everything else by default')

const javaRunnerScripts = directiveSources(javaRunnerPolicy, 'script-src')
assert(javaRunnerScripts.includes("'wasm-unsafe-eval'"), 'Java runner CSP must permit WebAssembly compilation')
assert(javaRunnerScripts.includes("'unsafe-eval'"), 'Java runner CSP must permit the CheerpJ JavaScript bridge')
assert(javaRunnerScripts.includes('https://cjrtnc.leaningtech.com'), 'Java runner CSP must allow the pinned CheerpJ runtime host')
const javaRunnerConnections = directiveSources(javaRunnerPolicy, 'connect-src')
assert.deepEqual(
  javaRunnerConnections,
  ['https://cjrtnc.leaningtech.com'],
  'Java runner CSP connect-src must allow only the CheerpJ host: learner code runs in that worker, so the page fetches the compiler for it',
)
for (const applicationOrigin of applicationThirdPartyOrigins) {
  assert(
    ![...javaRunnerScripts, ...javaRunnerConnections].includes(applicationOrigin),
    `Java runner CSP must not inherit application origin ${applicationOrigin}`,
  )
}

const javaBootstrapScripts = directiveSources(javaBootstrapPolicy, 'script-src')
assert(javaBootstrapScripts.includes("'wasm-unsafe-eval'"), 'Java bootstrap CSP must permit WebAssembly compilation')
assert(javaBootstrapScripts.includes("'unsafe-eval'"), 'Java bootstrap CSP must permit the CheerpJ JavaScript bridge')
assert(javaBootstrapScripts.includes('https://cjrtnc.leaningtech.com'), 'Java bootstrap CSP must allow the pinned CheerpJ runtime host')
assert.deepEqual(
  directiveSources(javaBootstrapPolicy, 'connect-src'),
  javaRunnerConnections,
  'Java bootstrap and bundled worker CSPs must allow the same runtime connections',
)

const assetNames = await readdir(ASSETS_DIRECTORY)
for (const [runnerName, headerPath] of Object.entries(RUNNER_HEADERS)) {
  const runnerAssets = assetNames.filter((name) => new RegExp(`^${runnerName}Runner\\.worker-[^.]+\\.js$`).test(name))
  assert.equal(runnerAssets.length, 1, `Expected one ${runnerName} runner worker asset, found ${runnerAssets.length}`)

  const runnerAssetPath = path.posix.join('/assets', runnerAssets[0])
  assert(wildcardPathMatches(headerPath, runnerAssetPath), `${runnerAssetPath} is not covered by ${headerPath}`)
  assert(!serviceWorker.includes(runnerAssetPath), `${runnerAssetPath} must remain lazy and outside the service-worker app shell`)
  console.log(`Verified production CSP coverage for ${runnerAssetPath}`)
}

const sqliteRuntimeAssets = assetNames.filter((name) => /^(?:sqlite3|sqlRunner\.)/.test(name))
assert(sqliteRuntimeAssets.some((name) => name.endsWith('.wasm')), 'Expected the SQLite WebAssembly asset')
for (const assetName of sqliteRuntimeAssets) {
  assert(!serviceWorker.includes(`/assets/${assetName}`), `SQLite runtime asset ${assetName} must remain lazy and outside the service-worker app shell`)
}
console.log(`Verified lazy SQLite runtime assets: ${sqliteRuntimeAssets.sort().join(', ')}`)

// The Go runner's WebAssembly module (type checker + interpreter) is self-hosted,
// content-addressed, and lazy: only a Go run fetches it.
const goRuntimeAssets = assetNames.filter((name) => /^hafago-[A-Za-z0-9_-]{8}\.wasm$/.test(name))
assert.equal(goRuntimeAssets.length, 1, `Expected one content-addressed Go runtime module, found ${goRuntimeAssets.join(', ')}`)
const goRuntimePath = `/assets/${goRuntimeAssets[0]}`
assert(!serviceWorker.includes(goRuntimePath), 'The Go runtime must remain lazy and outside the service-worker app shell')
const goRunnerSource = await readFile(new URL(assetNames.find((name) => /^goRunner\.worker-[^.]+\.js$/.test(name)), ASSETS_DIRECTORY), 'utf8')
assert(goRunnerSource.includes(goRuntimeAssets[0]), `The Go runner must load ${goRuntimePath}`)
assert(goRunnerSource.includes('globalThis.Go'), 'The Go runner must bundle wasm_exec.js from the pinned toolchain')
const goRuntimeBytes = (await readFile(new URL(goRuntimeAssets[0], ASSETS_DIRECTORY))).byteLength
const GO_RUNTIME_BUDGET_BYTES = 24 * 1024 * 1024
assert(goRuntimeBytes < GO_RUNTIME_BUDGET_BYTES, `${goRuntimePath} is ${goRuntimeBytes} bytes; keep it under ${GO_RUNTIME_BUDGET_BYTES} (add standard-library packages deliberately)`)
console.log(`Verified lazy, self-hosted Go runtime ${goRuntimePath}: ${(goRuntimeBytes / 1024 / 1024).toFixed(1)} MiB (budget ${GO_RUNTIME_BUDGET_BYTES / 1024 / 1024} MiB)`)

const pyodideDirectories = await readdir(new URL('pyodide/', ASSETS_DIRECTORY))
assert.equal(pyodideDirectories.length, 1, `Expected one content-addressed Pyodide directory, found ${pyodideDirectories.join(', ')}`)
const pyodideDirectoryUrl = new URL(`pyodide/${pyodideDirectories[0]}/`, ASSETS_DIRECTORY)
const pyodideAssets = (await readdir(pyodideDirectoryUrl)).sort()
assert.deepEqual(pyodideAssets, PYODIDE_RUNTIME_FILES, 'Expected only the pinned core Pyodide runtime assets')
// Same scheme as vite.config.ts: the directory name must be the hash of the files inside it.
const pyodideHash = createHash('sha256')
for (const assetName of PYODIDE_RUNTIME_FILES) {
  pyodideHash.update(assetName).update('\0').update(await readFile(new URL(assetName, pyodideDirectoryUrl)))
}
assert.equal(pyodideDirectories[0], pyodideHash.digest('hex').slice(0, 12), 'The Pyodide directory name must be the hash of its files')
const pyodidePath = `/assets/pyodide/${pyodideDirectories[0]}/`
assert(!serviceWorker.includes('/assets/pyodide/'), 'Pyodide runtime assets must remain lazy and outside the service-worker app shell')
const pythonRunnerSource = await readFile(new URL(assetNames.find((name) => /^pythonRunner\.worker-[^.]+\.js$/.test(name)), ASSETS_DIRECTORY), 'utf8')
assert(pythonRunnerSource.includes(pyodidePath.slice(1)), `The Python runner must load Pyodide from ${pyodidePath}`)
console.log(`Verified self-hosted Pyodide runtime in ${pyodidePath}: ${pyodideAssets.join(', ')}`)

const javaCompiler = JSON.parse(await readFile(new URL('../vendor/openjdk-8/release.json', import.meta.url), 'utf8'))
const javaCompilerNames = assetNames.filter((name) => name.endsWith('.jar'))
assert.equal(javaCompilerNames.length, 1, 'Expected exactly one self-hosted Java compiler')
const javaCompilerPath = `/assets/${javaCompilerNames[0]}`
assert.equal(
  createHash('sha256').update(await readFile(new URL(javaCompilerNames[0], ASSETS_DIRECTORY))).digest('hex'),
  javaCompiler.sha256,
  'The Java compiler must be the unmodified file from the recorded OpenJDK release',
)
assert(!serviceWorker.includes(javaCompilerNames[0]), 'The Java compiler must remain lazy and outside the service-worker app shell')
const scriptSources = await Promise.all(assetNames.filter((name) => name.endsWith('.js')).map((name) => readFile(new URL(name, ASSETS_DIRECTORY), 'utf8')))
assert(scriptSources.some((source) => source.includes(javaCompilerNames[0])), `The workspace must load the Java compiler from ${javaCompilerPath}`)
const javaLicensePage = await readFile(new URL('licenses/java/index.html', DIST_DIRECTORY), 'utf8')
for (const [, file] of javaLicensePage.matchAll(/href="([A-Z_]+\.txt)"/g)) await readFile(new URL(`licenses/java/${file}`, DIST_DIRECTORY))
for (const fact of [javaCompiler.release, javaCompiler.sha256, javaCompiler.sourceArchive, javaCompiler.sourceMirror, javaCompiler.sourceArchiveSha256, 'LICENSE.txt', 'NOTICE.txt', 'ASSEMBLY_EXCEPTION.txt', 'THIRD_PARTY_README.txt']) {
  assert(javaLicensePage.includes(fact), `The published Java license page must name ${fact}`)
}
console.log(`Verified self-hosted Java compiler ${javaCompilerPath} (${javaCompiler.release})`)

const productionScriptNames = assetNames.filter((name) => name.endsWith('.js'))
const productionScripts = await Promise.all(productionScriptNames.map((name) => readFile(new URL(name, ASSETS_DIRECTORY), 'utf8')))
const productionScriptSource = productionScripts.join('\n')
for (const testOnlyMarker of ['test_token_', 'e2e_user', 'VITE_E2E_AUTH', 'Classroom test session']) {
  assert(!productionScriptSource.includes(testOnlyMarker), `Production JavaScript must not include E2E auth marker: ${testOnlyMarker}`)
}
console.log('Verified classroom E2E authentication code is absent from production JavaScript')

// First paint: no third-party stylesheet or font host, self-hosted fonts present, and Monaco
// kept out of the entry chunk so the workspace renders before the editor downloads.
const indexHtml = await readFile(new URL('index.html', DIST_DIRECTORY), 'utf8')
assert(!/<link[^>]+rel="stylesheet"[^>]+href="https?:/i.test(indexHtml), 'index.html must not load a third-party stylesheet')
assert(!/fonts\.bunny\.net|fonts\.googleapis\.com/.test(applicationPolicy + indexHtml), 'Fonts must be self-hosted')
assert.deepEqual(directiveSources(applicationPolicy, 'font-src'), ["'self'"], 'Application CSP font-src must be self only')
const preloadedFonts = [...indexHtml.matchAll(/<link rel="preload" href="([^"]+\.woff2)" as="font" type="font\/woff2" crossorigin/g)].map((match) => match[1])
assert(preloadedFonts.length >= 2, 'Expected the UI and code fonts to be preloaded')
for (const fontPath of preloadedFonts) {
  await readFile(new URL(`.${fontPath}`, DIST_DIRECTORY))
  assert(serviceWorker.includes(fontPath), `${fontPath} should be in the offline app shell`)
}
console.log(`Verified self-hosted, preloaded fonts: ${preloadedFonts.join(', ')}`)

const entryScript = indexHtml.match(/<script type="module" crossorigin src="\/assets\/([^"]+\.js)"/)?.[1]
assert(entryScript, 'Expected one module entry script in index.html')
const entrySource = await readFile(new URL(entryScript, ASSETS_DIRECTORY), 'utf8')
const ENTRY_BUDGET_BYTES = 600_000
assert(entrySource.length < ENTRY_BUDGET_BYTES, `Entry chunk ${entryScript} is ${entrySource.length} bytes; keep it under ${ENTRY_BUDGET_BYTES} by loading heavy modules lazily`)
assert(!entrySource.includes('editor.contrib.') && !entrySource.includes('MonacoEnvironment'), 'Monaco must load from its own chunk, not the entry chunk')
console.log(`Verified entry chunk ${entryScript}: ${(entrySource.length / 1024).toFixed(0)} KB (budget ${ENTRY_BUDGET_BYTES / 1000} KB), Monaco lazy`)

// The front page can be opened offline from an app installed at any address.
const pagePictures = [...new Set(entrySource.match(/\/(?:images|icons)\/[\w.-]+\.(?:webp|png|svg)/g))]
assert(pagePictures.length >= 3, `Expected the map and the mark in the entry chunk, found ${pagePictures.join(', ')}`)
for (const picture of pagePictures) assert(serviceWorker.includes(`"${picture}"`), `${picture} must be in the offline app shell`)
console.log(`Verified the front page's pictures are in the offline app shell: ${pagePictures.join(', ')}`)

const editorChunks = assetNames.filter((name) => /^(monacoSetup|editor\.api)/.test(name) && name.endsWith('.js'))
assert(editorChunks.length >= 2, `Expected the lazy editor chunks, found ${editorChunks.join(', ')}`)
for (const chunk of editorChunks) assert(serviceWorker.includes(`/assets/${chunk}`), `${chunk} must be precached so the editor works offline`)
console.log(`Verified the lazy editor is in the offline app shell: ${editorChunks.join(', ')}`)

// Editor first: sign-in code and the learning tools stay out of the entry chunk. Clerk loads
// only for sign-in or a likely session, so it is neither preloaded nor precached.
const clerkChunks = assetNames.filter((name) => /^ClerkBridge-/.test(name) && name.endsWith('.js'))
assert.equal(clerkChunks.length, 1, `Expected one lazy Clerk chunk, found ${clerkChunks.join(', ')}`)
const clerkMarker = 'failed_to_load_clerk_js'
assert((await readFile(new URL(clerkChunks[0], ASSETS_DIRECTORY), 'utf8')).includes(clerkMarker), 'The lazy Clerk chunk should contain the Clerk loader')
assert(!entrySource.includes(clerkMarker), 'Clerk must load from its own chunk, not the entry chunk')
assert(!indexHtml.includes(clerkChunks[0]), 'index.html must not preload the Clerk chunk; it would compete with the editor')
assert(!serviceWorker.includes(`/assets/${clerkChunks[0]}`), 'The offline app shell must not precache Clerk for every visitor')
assert(!entrySource.includes('ecmaVersion'), 'The practice-check JavaScript parser (acorn) must not be in the entry chunk')
assert(!entrySource.includes('Build a greeting'), 'Practice Lab challenges must not be in the entry chunk')
const sidecarChunks = assetNames.filter((name) => /^(LearningSidecar|practiceLab)-/.test(name) && name.endsWith('.js'))
assert.equal(sidecarChunks.length, 2, `Expected lazy Learning sidecar and Practice Lab chunks, found ${sidecarChunks.join(', ')}`)
for (const chunk of sidecarChunks) {
  assert(!indexHtml.includes(chunk), `index.html must not preload ${chunk}`)
  assert(serviceWorker.includes(`/assets/${chunk}`), `${chunk} must be precached so the Guide and Practice Lab work offline`)
}
console.log(`Verified Clerk (${clerkChunks[0]}) and the learning tools (${sidecarChunks.join(', ')}) load lazily; only the learning tools are precached`)

// Rust Lab (experimental, docs/RUST_LAB.md): a separate cross-origin-isolated page. COEP and its
// strict CSP apply to /labs/rust/ and the lab's workers only; the workspace keeps its headers.
const RUST_LAB_PAGE_RULE = '/labs/rust/*'
const RUST_LAB_WORKERS = {
  rustLabToolchain: { workerSrc: ["'self'"] },
  rustLabCompiler: { workerSrc: ["'self'"] },
  rustLabBackground: { workerSrc: ["'self'"] },
  rustLabThread: { workerSrc: ["'none'"] },
  rustLabProgram: { workerSrc: ["'none'"] },
  rustLabEditor: { workerSrc: ["'none'"], scriptSrc: ["'self'"] },
}
const rustLabPageRule = headers.get(RUST_LAB_PAGE_RULE)
assert(rustLabPageRule, 'Missing the Rust Lab header rule')
assert.equal(rustLabPageRule.get('cross-origin-embedder-policy'), 'require-corp', 'The Rust Lab page must be cross-origin isolated (COEP)')
assert.equal(headers.get('/*').get('cross-origin-opener-policy'), 'same-origin', 'The Rust Lab page needs COOP same-origin from the site-wide rule')
for (const [pattern, values] of headers) {
  // Isolation must not depend on how the host combines a header named by two matching rules.
  if (pattern !== '/*') assert(!values.has('cross-origin-opener-policy'), `COOP must only be set once, by /*; ${pattern} repeats it`)
}
const rustLabPolicy = rustLabPageRule.get('content-security-policy')
assert(rustLabPolicy, 'Missing the Rust Lab Content-Security-Policy')
assert.deepEqual(directiveSources(rustLabPolicy, 'script-src'), ["'self'", "'wasm-unsafe-eval'"], 'Rust Lab scripts must come from this origin only')
assert.deepEqual(directiveSources(rustLabPolicy, 'connect-src'), ["'self'"], 'The Rust Lab must not connect to any other origin')
assert.deepEqual(directiveSources(rustLabPolicy, 'worker-src'), ["'self'"], 'Rust Lab workers must come from this origin (no blob: workers)')
assert.deepEqual(directiveSources(rustLabPolicy, 'frame-ancestors'), ["'none'"], 'The Rust Lab must not be framed')
for (const [pattern, values] of headers) {
  if (!values.has('cross-origin-embedder-policy')) continue
  assert(pattern === RUST_LAB_PAGE_RULE || /^\/assets\/rustLab[A-Za-z]+\.worker-\*\.js$/.test(pattern), `Only the Rust Lab may send COEP; found it on ${pattern}`)
}
assert(!headers.get('/*').has('cross-origin-embedder-policy'), 'The workspace must not be cross-origin isolated; COEP would block Clerk and CheerpJ')

for (const [workerName, { workerSrc, scriptSrc = ["'self'", "'wasm-unsafe-eval'"] }] of Object.entries(RUST_LAB_WORKERS)) {
  const headerPath = `/assets/${workerName}.worker-*.js`
  const rule = headers.get(headerPath)
  assert(rule, `Missing the ${workerName} worker header rule`)
  assert.equal(rule.get('cross-origin-embedder-policy'), 'require-corp', `${workerName} must send COEP to share memory with the lab page`)
  const policy = rule.get('content-security-policy')
  assert.deepEqual(directiveSources(policy, 'script-src'), scriptSrc, `${workerName} CSP script-src`)
  assert.deepEqual(directiveSources(policy, 'connect-src'), ["'self'"], `${workerName} CSP connect-src`)
  assert.deepEqual(directiveSources(policy, 'worker-src'), workerSrc, `${workerName} CSP worker-src`)
  const workerAssets = assetNames.filter((name) => new RegExp(`^${workerName}\\.worker-[^.]+\\.js$`).test(name))
  assert.equal(workerAssets.length, 1, `Expected one ${workerName} worker asset, found ${workerAssets.length}`)
  assert(wildcardPathMatches(headerPath, `/assets/${workerAssets[0]}`), `${workerAssets[0]} is not covered by ${headerPath}`)
  assert(!serviceWorker.includes(workerAssets[0]), `${workerAssets[0]} must stay out of the service-worker app shell`)
}

const rustLabHtml = await readFile(new URL('labs/rust/index.html', DIST_DIRECTORY), 'utf8')
const rustLabEntry = rustLabHtml.match(/<script type="module" crossorigin src="\/assets\/(rustLab-[^"]+\.js)"/)?.[1]
assert(rustLabEntry, 'Expected the Rust Lab entry script in labs/rust/index.html')
assert(!indexHtml.includes('rustLab'), 'The workspace page must not load or preload Rust Lab code')
assert(!serviceWorker.includes('/assets/rustLab') && !serviceWorker.includes('/labs/rust'), 'The Rust Lab must stay out of the offline app shell')
assert(serviceWorker.includes("url.pathname.startsWith('/labs/')"), 'The service worker must not intercept Rust Lab pages (it would cache them as the workspace)')

// The lab shares the workspace's design system and small presentational components, never its
// sign-in, Java runtime, or API client: those would need other origins the lab's CSP and COEP refuse.
const rustLabGraph = new Set([rustLabEntry])
for (const pending = [rustLabEntry]; pending.length;) {
  const source = await readFile(new URL(pending.pop(), ASSETS_DIRECTORY), 'utf8')
  for (const [name] of source.matchAll(/[\w.-]+\.js(?=["'`])/g)) {
    const file = name.split('/').pop()
    if (assetNames.includes(file) && !rustLabGraph.has(file)) {
      rustLabGraph.add(file)
      pending.push(file)
    }
  }
}
const workspaceEntry = indexHtml.match(/<script type="module" crossorigin src="\/assets\/([^"]+\.js)"/)?.[1]
assert(workspaceEntry, 'Could not find the workspace entry script in index.html to keep it out of the Rust Lab')
for (const file of rustLabGraph) {
  assert(file !== workspaceEntry && !/^(ClerkBridge|javaRunner|LearningSidecar|practiceLab)[-.]/.test(file), `The Rust Lab must not load ${file}`)
  const source = await readFile(new URL(file, ASSETS_DIRECTORY), 'utf8')
  for (const marker of ['clerk.com', 'clerk.accounts.dev', 'leaningtech.com', '/api/v1']) {
    assert(!source.includes(marker), `The Rust Lab's ${file} must not include ${marker}`)
  }
}
console.log(`Verified the Rust Lab's ${rustLabGraph.size} scripts load no Clerk, CheerpJ, API client, or workspace entry code`)

const rustToolchainManifest = JSON.parse(await readFile(new URL('../src/labs/rust/toolchainManifest.json', import.meta.url), 'utf8'))
const expectedToolchainChunks = new Map(rustToolchainManifest.assets.flatMap((asset) => asset.chunks.map((chunk) => [`${chunk.sha256.slice(0, 32)}.bin`, chunk])))
const toolchainDirectory = new URL('rust-toolchain/', ASSETS_DIRECTORY)
const toolchainNames = (await readdir(toolchainDirectory)).sort()
assert.deepEqual(toolchainNames, [...expectedToolchainChunks.keys()].sort(), 'The Rust toolchain chunks must match src/labs/rust/toolchainManifest.json')
let toolchainBytes = 0
for (const name of toolchainNames) {
  const bytes = await readFile(new URL(name, toolchainDirectory))
  const chunk = expectedToolchainChunks.get(name)
  assert.equal(bytes.length, chunk.bytes, `${name} has the wrong size`)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), chunk.sha256, `${name} does not match its pinned SHA-256`)
  assert(bytes.length <= 5_000_000, `${name} is larger than Netlify's edge-cached file size`)
  assert(!serviceWorker.includes(name), `${name} must not be precached`)
  toolchainBytes += bytes.length
}
const rustToolchainFiles = new Set(toolchainNames.map((name) => `/assets/rust-toolchain/${name}`))
console.log(`Verified the Rust Lab: COEP only on ${RUST_LAB_PAGE_RULE} and its ${Object.keys(RUST_LAB_WORKERS).length} workers; ${toolchainNames.length} pinned toolchain chunks (${(toolchainBytes / 1_000_000).toFixed(1)} MB)`)

// Long-term caching (rules generated by immutableAssetHeaders() in vite.config.ts): content-
// addressed files are immutable for a year; everything a deploy changes in place (the HTML,
// the service worker, the manifest, public files) revalidates.
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'
const VITE_HASHED_ASSET = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/
const VERSIONED_FONT = /^\/fonts\/[a-z0-9-]+-\d+\.\d+\.\d+\.woff2$/
const isContentAddressed = (filePath) => VITE_HASHED_ASSET.test(filePath)
  || filePath.startsWith(pyodidePath)
  || rustToolchainFiles.has(filePath)
  || VERSIONED_FONT.test(filePath)

function cacheControlFor(filePath) {
  const matches = [...headers]
    .filter(([pattern, values]) => values.has('cache-control') && wildcardPathMatches(pattern, filePath))
  // Netlify may combine one header from several matching rules, so allow one source per path.
  assert(matches.length <= 1, `${filePath} matches more than one Cache-Control rule: ${matches.map(([pattern]) => pattern).join(', ')}`)
  return matches[0]?.[1].get('cache-control') ?? null
}

async function listFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(entries.map((entry) => entry.isDirectory()
    ? listFiles(new URL(`${entry.name}/`, directory), `${prefix}/${entry.name}`)
    : [`${prefix}/${entry.name}`]))
  return nested.flat()
}

const distFiles = (await listFiles(DIST_DIRECTORY)).filter((filePath) => filePath !== '/_headers')
let immutableCount = 0
for (const filePath of distFiles) {
  const cacheControl = cacheControlFor(filePath)
  const immutable = Boolean(cacheControl?.includes('immutable'))
  if (immutable) {
    assert.equal(cacheControl, IMMUTABLE_CACHE_CONTROL, `${filePath} has an unexpected immutable Cache-Control`)
    assert(isContentAddressed(filePath), `${filePath} is cached as immutable but its URL does not change with its content`)
    immutableCount += 1
  }
  if (filePath.startsWith('/assets/')) {
    assert(isContentAddressed(filePath), `${filePath} is under /assets/ but has no content hash in its URL, so it cannot be cached as immutable`)
    assert(immutable, `${filePath} is content-addressed and should be cached as immutable`)
  }
}
for (const filePath of ['/', '/index.html', '/sw.js', '/manifest.json', '/preview-frame.html', '/javaRunner.bootstrap.js', '/favicon.svg', '/icons/icon-192.png']) {
  const cacheControl = cacheControlFor(filePath)
  assert(!cacheControl?.includes('immutable') && !/max-age=[1-9]/.test(cacheControl ?? ''), `${filePath} must revalidate, not be cached long-term (got ${cacheControl})`)
}
assert.equal(cacheControlFor('/sw.js'), 'no-cache', 'The service worker script must always revalidate')
// Netlify applies header rules to 404s too, so immutable rules name existing files exactly;
// a request for a file that is not in this deploy must get a 404 that revalidates.
for (const [pattern, values] of headers) {
  if (!values.get('cache-control')?.includes('immutable')) continue
  assert(!pattern.includes('*') && distFiles.includes(pattern), `Immutable rule ${pattern} must name one file in this build`)
}
for (const missingPath of ['/assets/gone-AAAAAAAA.js', `${pyodidePath}gone.zip`, '/assets/pyodide/000000000000/python_stdlib.zip', '/fonts/outfit-latin-wght-0.0.0.woff2']) {
  assert.equal(cacheControlFor(missingPath), null, `A missing file (${missingPath}) must not be cached as immutable`)
}
console.log(`Verified long-term caching: ${immutableCount} content-addressed files immutable; HTML, service worker, manifest, and public files revalidate`)
