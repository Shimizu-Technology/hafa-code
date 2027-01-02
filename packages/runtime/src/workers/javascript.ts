import {
  newQuickJSWASMModule,
  newVariant,
  RELEASE_SYNC,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from 'quickjs-emscripten'
import {
  assertValidSha512IntegrityFormat,
  cloneBinarySource,
  verifyBinaryIntegrity,
  type BinaryAsset,
  type BinarySource,
} from '../integrity.js'
import { analyzeJavaScriptProject, bundleJavaScriptProject } from '../js-analysis.js'
import { createRunOutput } from '../limits.js'
import { stageProjectFiles, type JsAnalysis } from '../project-files.js'
import {
  randomHex,
  RUNTIME_VERSIONS,
  RunnerValidationError,
  type RunEvent,
  type RunOutcome,
  type RunRequest,
  type RuntimeLanguage,
} from '../protocol.js'
import { locateError } from '../traceback.js'

export const WORKER_LANGUAGE: RuntimeLanguage = 'javascript'
export const WORKER_RUNTIME_VERSION = RUNTIME_VERSIONS.quickjs

export const JS_RUN_STDIN_REFUSAL = "JavaScript programs don't read input."
export const JS_CHECK_STDIN_REFUSAL =
  "This check can't run: JavaScript programs don't read input."

const MEMORY_LIMIT_BYTES = 8 * 1024 * 1024
// Kept at 96 KB (~555 levels of recursion) so QuickJS triggers a clean JS "stack overflow"
// inside macOS/WebKit's smaller 512 KB worker thread stack as well as Chromium and Linux,
// instead of aborting the host/WASM C stack.
const MAX_STACK_SIZE_BYTES = 96 * 1024
// Bounded batch size for microtask draining so endless `.then(f)` chains always yield to
// deadline checks between batches (never calling unbounded `executePendingJobs()`).
const PENDING_JOB_BATCH_SIZE = 200
const INTERNAL_BUNDLE_FILENAME = '<hafa-bundle>'
const OOM_ERROR_MESSAGE = 'InternalError: out of memory (8 MB limit exceeded)'
const STACK_OVERFLOW_ERROR_MESSAGE = 'InternalError: stack overflow'
const OOM_DUMP_MARKER = Symbol('hafa-oom-dump')
const WARMUP_MIN_MS = 25
const WARMUP_MAX_ROUNDS = 20
const WARMUP_TIERUP_PAUSE_MS = 300

// Verified against pinned `@jitl/quickjs-wasmfile-release-sync@0.32.0` (wasm32):
// - JSValue: 4-byte ptr at +0, 4-byte tag at +4 (JS_TAG_OBJECT = -1)
// - JSObject->u.promise (JSPromiseData *): uint32 ptr at objPtr + 32
// - JSPromiseData.promise_state: uint32 at promiseDataPtr + 0 (2 = JS_PROMISE_REJECTED)
// - JSPromiseData.is_handled: uint8 at promiseDataPtr + 20 (0 = unhandled, 1 = handled)
// Self-checked at module load; if the self-check fails, final rejected promises are never
// reported (fail safe: zero false errors).
const QJS_TAG_OBJECT = -1
const QJS_OBJECT_PROMISE_DATA_OFFSET = 32
const QJS_PROMISE_STATE_OFFSET = 0
const QJS_PROMISE_STATE_REJECTED = 2
const QJS_PROMISE_IS_HANDLED_OFFSET = 20

const quickJsCache = new Map<string, Promise<QuickJSWASMModule>>()
const moduleCacheKeys = new WeakMap<QuickJSWASMModule, Set<string>>()
const moduleWasmMap = new WeakMap<QuickJSWASMModule, WebAssembly.Module>()
const replacementModules = new WeakMap<QuickJSWASMModule, QuickJSWASMModule>()
const abortedModules = new WeakSet<QuickJSWASMModule>()
const promiseHandledFlagSupported = new WeakSet<QuickJSWASMModule>()

function isHostStackOverflowError(error: unknown): boolean {
  if (error instanceof RangeError) return true
  if (error && typeof error === 'object') {
    const name = 'name' in error ? String((error as { name?: unknown }).name) : ''
    const msg = 'message' in error ? String((error as { message?: unknown }).message) : ''
    if (name === 'RangeError') return true
    if (/maximum call stack|stack overflow|call stack size exceeded/i.test(msg)) return true
  }
  return false
}

/**
 * Reads QuickJS's internal `JSPromiseData.is_handled` flag from WASM linear memory for
 * a rejected promise handle. Returns `true` if handled, `false` if unhandled, or `null`
 * if memory/offsets do not match a rejected QuickJS promise object.
 */
function readQuickJsPromiseHandledFlag(
  qjs: QuickJSWASMModule,
  handle: QuickJSHandle,
): boolean | null {
  try {
    const memory = typeof qjs.getWasmMemory === 'function' ? qjs.getWasmMemory() : null
    if (!memory || !memory.buffer) return null
    const valPtr = Number((handle as { value?: unknown }).value)
    if (!Number.isInteger(valPtr) || valPtr <= 0 || valPtr + 8 > memory.buffer.byteLength) {
      return null
    }
    const view = new DataView(memory.buffer)
    const objPtr = view.getUint32(valPtr, true)
    const tag = view.getInt32(valPtr + 4, true)
    if (tag !== QJS_TAG_OBJECT) return null
    if (objPtr <= 0 || objPtr + QJS_OBJECT_PROMISE_DATA_OFFSET + 4 > memory.buffer.byteLength) {
      return null
    }
    const promiseDataPtr = view.getUint32(objPtr + QJS_OBJECT_PROMISE_DATA_OFFSET, true)
    if (
      promiseDataPtr <= 0 ||
      promiseDataPtr + QJS_PROMISE_IS_HANDLED_OFFSET + 1 > memory.buffer.byteLength
    ) {
      return null
    }
    const state = view.getUint32(promiseDataPtr + QJS_PROMISE_STATE_OFFSET, true)
    if (state !== QJS_PROMISE_STATE_REJECTED) return null
    const isHandledByte = view.getUint8(promiseDataPtr + QJS_PROMISE_IS_HANDLED_OFFSET)
    if (isHandledByte === 0) return false
    if (isHandledByte === 1) return true
    return null
  } catch {
    return null
  }
}

/**
 * Self-checks QuickJS's `is_handled` WASM memory layout using one unhandled rejected
 * promise and one handled rejected promise. Marks the module only if both match exactly;
 * otherwise the runner fails safe and never reports final rejected promises.
 */
function verifyQuickJsPromiseHandledFlag(qjs: QuickJSWASMModule): boolean {
  let runtime: QuickJSRuntime | null = null
  let vm: QuickJSContext | null = null
  const handles: QuickJSHandle[] = []
  try {
    runtime = qjs.newRuntime({
      memoryLimitBytes: MEMORY_LIMIT_BYTES,
      maxStackSizeBytes: MAX_STACK_SIZE_BYTES,
    })
    vm = runtime.newContext()
    const uRes = vm.evalCode('Promise.reject(new Error("self-check-unhandled"))', '<hafa-self-check>')
    if (uRes.error) {
      uRes.error.dispose()
      return false
    }
    handles.push(uRes.value)

    const hRes = vm.evalCode(
      '(() => { const p = Promise.reject(new Error("self-check-handled")); p.catch(() => {}); return p; })()',
      '<hafa-self-check>',
    )
    if (hRes.error) {
      hRes.error.dispose()
      return false
    }
    handles.push(hRes.value)

    runtime.executePendingJobs(PENDING_JOB_BATCH_SIZE)

    const uFlag = readQuickJsPromiseHandledFlag(qjs, uRes.value)
    const hFlag = readQuickJsPromiseHandledFlag(qjs, hRes.value)
    const ok = uFlag === false && hFlag === true
    if (ok) {
      promiseHandledFlagSupported.add(qjs)
    }
    return ok
  } catch {
    return false
  } finally {
    for (let i = handles.length - 1; i >= 0; i -= 1) {
      try {
        if (handles[i].alive) handles[i].dispose()
      } catch {
        // Ignore
      }
    }
    try {
      vm?.dispose()
    } catch {
      // Ignore
    }
    try {
      runtime?.dispose()
    } catch {
      // Ignore
    }
  }
}

/**
 * Returns `true` only when the module passed its load-time self-check AND the rejected
 * promise handle is confirmed unhandled (`is_handled === 0`). Fails safe to `false` on
 * any mismatch or missing self-check so handled promises never produce false errors.
 */
function isConfirmedUnhandledRejectedPromise(
  qjs: QuickJSWASMModule,
  handle: QuickJSHandle,
): boolean {
  if (!promiseHandledFlagSupported.has(qjs)) return false
  return readQuickJsPromiseHandledFlag(qjs, handle) === false
}

/**
 * Warms QuickJS's WASM interpreter loop on module load so WebKit/JSC tiers `JS_CallInternal`
 * up from LLInt (large native C frames) to BBQ/OMG JIT before the first student run.
 * Keeps recursion depth well below cold-start worker limits (~80 frames) and pauses briefly
 * so JSC's background compiler finishes installing the tiered code.
 */
async function warmQuickJsModule(qjs: QuickJSWASMModule): Promise<void> {
  const runtime = qjs.newRuntime({
    memoryLimitBytes: MEMORY_LIMIT_BYTES,
    maxStackSizeBytes: MAX_STACK_SIZE_BYTES,
  })
  const vm = runtime.newContext()
  try {
    const start = performance.now()
    for (let round = 0; round < WARMUP_MAX_ROUNDS; round += 1) {
      const res = vm.evalCode(
        'function __hafa_warm(n) { return n <= 0 ? 0 : __hafa_warm(n - 1); }\n' +
          'async function __hafa_awarm(n) { return n <= 0 ? 0 : await __hafa_awarm(n - 1); }\n' +
          'for (let i = 0; i < 300; i++) __hafa_warm(80);\n' +
          'for (let i = 0; i < 40; i++) __hafa_awarm(40);',
        '<hafa-warmup>',
      )
      if (res.error) {
        res.error.dispose()
        break
      }
      res.value.dispose()
      while (runtime.hasPendingJob()) {
        const drained = runtime.executePendingJobs(PENDING_JOB_BATCH_SIZE)
        if (drained.error) {
          drained.error.dispose()
          break
        }
      }
      if (performance.now() - start >= WARMUP_MIN_MS) break
    }
  } catch {
    // Best-effort warmup; never fail module loading.
  } finally {
    try {
      vm.dispose()
    } catch {
      // Ignore
    }
    try {
      runtime.dispose()
    } catch {
      // Ignore
    }
  }
  await new Promise((resolve) => setTimeout(resolve, WARMUP_TIERUP_PAUSE_MS))
}

async function instantiatePreparedQuickJs(
  wasmModule: WebAssembly.Module,
): Promise<QuickJSWASMModule> {
  const qjs = await newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmModule }))
  moduleWasmMap.set(qjs, wasmModule)
  await warmQuickJsModule(qjs)
  verifyQuickJsPromiseHandledFlag(qjs)
  return qjs
}

function registerCachedModule(cacheKey: string, qjs: QuickJSWASMModule): void {
  let keys = moduleCacheKeys.get(qjs)
  if (!keys) {
    keys = new Set<string>()
    moduleCacheKeys.set(qjs, keys)
  }
  keys.add(cacheKey)
}

function evictQuickJsModule(qjs: QuickJSWASMModule): void {
  abortedModules.add(qjs)
  const keys = moduleCacheKeys.get(qjs)
  if (keys) {
    for (const key of keys) {
      quickJsCache.delete(key)
    }
    keys.clear()
  }
}

/**
 * Resolves an active, healthy QuickJS WASM instance for the caller's module handle.
 * When a previous run aborted the underlying instance (for example via a host stack
 * overflow), transparently instantiates a fresh instance from the retained compiled
 * `WebAssembly.Module` so subsequent runs on the same module handle succeed.
 */
async function resolveActiveQuickJsModule(
  qjs: QuickJSWASMModule,
): Promise<QuickJSWASMModule | null> {
  const current = replacementModules.get(qjs) ?? qjs
  if (!abortedModules.has(current)) {
    return current
  }
  const compiled = moduleWasmMap.get(qjs) ?? moduleWasmMap.get(current)
  if (!compiled) {
    return null
  }
  const fresh = await instantiatePreparedQuickJs(compiled)
  replacementModules.set(qjs, fresh)
  return fresh
}

export interface QuickJsLoadOptions {
  /** Fallback fetch URL when `wasmBytes` / `wasm` is not supplied. */
  wasmUrl?: string
  /** Optional pre-fetched QuickJS WASM bytes handed in by the host (verified before compiling unless `preverified: true`). */
  wasmBytes?: BinarySource
  /** Pinned SRI/hex integrity digest (required whenever `wasmBytes` is supplied; sha-512 required with `preverified: true`; also checked on fetch if set). */
  integrity?: string
  /**
   * Set to `true` ONLY when the host frame document already verified `wasmBytes` against a
   * `sha512` integrity digest (for example via `crypto.subtle`) before passing them into a
   * worker. Ignored on fetch paths.
   */
  preverified?: boolean
  /** Optional `{ bytes, integrity, preverified? }` bundle alternative to `wasmBytes` + `integrity`. */
  wasm?: BinaryAsset
  /** Called once QuickJS WASM has finished booting. */
  onReady?: () => void
}

export interface JsRunContext {
  post(event: RunEvent): void
}

export interface JsDecodeContext {
  outcome: RunOutcome | 'timeout'
  exports: QuickJSHandle | null
  analysis: JsAnalysis
  stdout: string
  stderr: string
  studentError: string | null
  source: string
  drainMicrotasks(): { error?: unknown }
  resetDeadline(): void
}

export interface JsHarnessOptions<V> {
  prepare(vm: QuickJSContext): void
  decode(vm: QuickJSContext, ctx: JsDecodeContext): V
  /** Called once the QuickJS context is booted and prepared, right before learner code executes. */
  onReady?: () => void
}

export interface JsHarnessResult<V> {
  verdict: V
  stdout: string
  stderr: string
}

/**
 * Loads the QuickJS WASM module.
 * - Accepts pre-fetched QuickJS WASM bytes (`ArrayBuffer | Uint8Array`) with a pinned `integrity`
 *   digest, compiling them to a `WebAssembly.Module` (`wasmModule`) before instantiating.
 * - Verifies bytes before caching/compiling unless `preverified: true` is passed with a `sha512` digest.
 * - Falls back to fetching `wasmUrl` when no bytes are provided (always verifying `integrity` if given).
 * - Retains the compiled `WebAssembly.Module` so aborted instances can be cleanly recreated.
 */
export async function loadQuickJs(
  wasmUrlOrOptions: string | QuickJsLoadOptions,
): Promise<QuickJSWASMModule> {
  const options: QuickJsLoadOptions =
    typeof wasmUrlOrOptions === 'string' ? { wasmUrl: wasmUrlOrOptions } : wasmUrlOrOptions

  const wasmBytes = options.wasm?.bytes ?? options.wasmBytes
  const integrity = options.wasm?.integrity ?? options.integrity
  const preverified = (options.wasm?.preverified ?? options.preverified) === true

  if (wasmBytes !== undefined) {
    if (!integrity) {
      throw new RunnerValidationError('QuickJS wasmBytes require a pinned integrity digest.')
    }
    let bytesToCompile: Uint8Array<ArrayBuffer>
    if (preverified) {
      assertValidSha512IntegrityFormat(integrity)
      bytesToCompile = cloneBinarySource(wasmBytes)
    } else {
      bytesToCompile = await verifyBinaryIntegrity(wasmBytes, integrity, 'quickjs.wasm')
    }
    const cacheKey = `${preverified ? 'preverified:' : ''}bytes:${integrity}`
    const existing = quickJsCache.get(cacheKey)
    if (existing) {
      const qjs = await existing
      if (!abortedModules.has(qjs)) {
        options.onReady?.()
        return qjs
      }
      quickJsCache.delete(cacheKey)
    }
    const promise = (async () => {
      const wasmModule = await WebAssembly.compile(bytesToCompile)
      return instantiatePreparedQuickJs(wasmModule)
    })()
      .then((qjs) => {
        registerCachedModule(cacheKey, qjs)
        return qjs
      })
      .catch((error) => {
        quickJsCache.delete(cacheKey)
        throw error
      })
    quickJsCache.set(cacheKey, promise)
    const qjs = await promise
    options.onReady?.()
    return qjs
  }

  const wasmUrl = options.wasmUrl
  if (!wasmUrl) {
    throw new RunnerValidationError(
      'JavaScript runtime requires either wasmBytes or an explicit wasmUrl.',
    )
  }
  const cacheKey = `url:${wasmUrl}|${integrity ?? ''}`
  const existing = quickJsCache.get(cacheKey)
  if (existing) {
    const qjs = await existing
    if (!abortedModules.has(qjs)) {
      options.onReady?.()
      return qjs
    }
    quickJsCache.delete(cacheKey)
  }
  const promise = (async () => {
    const response = await fetch(wasmUrl, { credentials: 'omit' })
    if (!response.ok) {
      throw new Error(`Could not load QuickJS runtime (HTTP ${response.status}).`)
    }
    const buffer = await response.arrayBuffer()
    const bytes = integrity
      ? await verifyBinaryIntegrity(buffer, integrity, 'quickjs.wasm')
      : buffer
    const wasmModule = await WebAssembly.compile(bytes)
    return instantiatePreparedQuickJs(wasmModule)
  })()
    .then((qjs) => {
      registerCachedModule(cacheKey, qjs)
      return qjs
    })
    .catch((error) => {
      quickJsCache.delete(cacheKey)
      throw error
    })
  quickJsCache.set(cacheKey, promise)
  const qjs = await promise
  options.onReady?.()
  return qjs
}

export function resetQuickJsCache(): void {
  quickJsCache.clear()
}

export function stringifyQuickJsValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'undefined') return 'undefined'
  try {
    const json = JSON.stringify(value)
    return json === undefined ? String(value) : json
  } catch {
    return String(value)
  }
}

function isNearMemoryLimit(vm: QuickJSContext, runtime: QuickJSRuntime): boolean {
  try {
    const memHandle = runtime.computeMemoryUsage()
    try {
      const usage = vm.dump(memHandle) as { malloc_size?: number } | null
      return typeof usage?.malloc_size === 'number' && usage.malloc_size >= MEMORY_LIMIT_BYTES * 0.75
    } finally {
      memHandle.dispose()
    }
  } catch {
    return true
  }
}

function isOomDumpMarker(value: unknown): boolean {
  return Boolean(
    value && typeof value === 'object' && (value as Record<symbol, unknown>)[OOM_DUMP_MARKER] === true,
  )
}

function dumpQuickJsError(
  vm: QuickJSContext,
  runtime: QuickJSRuntime,
  errorHandle: QuickJSHandle,
): unknown {
  // Never lift the 8 MB memory cap while running `vm.dump(errorHandle)`: `vm.dump` can
  // invoke learner-controlled `toJSON()` hooks, which must remain strictly bounded.
  try {
    const dumped = vm.dump(errorHandle)
    if (dumped === null && isNearMemoryLimit(vm, runtime)) {
      return { [OOM_DUMP_MARKER]: true }
    }
    return dumped
  } catch {
    return { [OOM_DUMP_MARKER]: true }
  }
}

function formatQuickJsError(errorValue: unknown): { message: string; stack: string } {
  if (isOomDumpMarker(errorValue)) {
    return { message: OOM_ERROR_MESSAGE, stack: OOM_ERROR_MESSAGE }
  }
  if (errorValue === null) {
    return { message: 'null', stack: 'null' }
  }
  if (errorValue && typeof errorValue === 'object') {
    const rec = errorValue as Record<string, unknown>
    const name = typeof rec.name === 'string' && rec.name ? rec.name : 'Error'
    const rawMsg = typeof rec.message === 'string' ? rec.message : ''
    const msg =
      name === 'InternalError' && rawMsg === 'out of memory'
        ? 'out of memory (8 MB limit exceeded)'
        : rawMsg
    const headline = msg ? `${name}: ${msg}` : name
    const rawStack = typeof rec.stack === 'string' ? rec.stack.trim() : ''
    if (rawStack) {
      const stack = rawStack.startsWith(headline) ? rawStack : `${headline}\n${rawStack}`
      return { message: headline, stack }
    }
    return { message: headline, stack: headline }
  }
  const text = String(errorValue)
  return { message: text, stack: text }
}

function isQuickJsInterrupt(errorValue: unknown): boolean {
  if (!errorValue || typeof errorValue !== 'object') return false
  const rec = errorValue as Record<string, unknown>
  return rec.name === 'InternalError' && rec.message === 'interrupted'
}

function isUnsupportedFeatureSyntaxError(analysis: JsAnalysis): boolean {
  const msg = analysis.syntaxError?.message ?? ''
  return msg.startsWith('Top-level await is not supported') || msg.startsWith('Hashbang')
}

function installConsoleGlobals(
  vm: QuickJSContext,
  handles: QuickJSHandle[],
  writeLine: (stream: 'stdout' | 'stderr', line: string) => void,
): void {
  const keep = (handle: QuickJSHandle) => {
    handles.push(handle)
    return handle
  }

  const makeLogger = (name: string, stream: 'stdout' | 'stderr') =>
    keep(
      vm.newFunction(name, (...args) => {
        const parts = args.map((arg) => stringifyQuickJsValue(vm.dump(arg)))
        writeLine(stream, `${parts.join(' ')}\n`)
      }),
    )

  const consoleObj = keep(vm.newObject())
  const logFn = makeLogger('log', 'stdout')
  const infoFn = makeLogger('info', 'stdout')
  const warnFn = makeLogger('warn', 'stderr')
  const errorFn = makeLogger('error', 'stderr')
  const printFn = makeLogger('print', 'stdout')

  vm.setProp(consoleObj, 'log', logFn)
  vm.setProp(consoleObj, 'info', infoFn)
  vm.setProp(consoleObj, 'warn', warnFn)
  vm.setProp(consoleObj, 'error', errorFn)
  vm.setProp(vm.global, 'console', consoleObj)
  vm.setProp(vm.global, 'print', printFn)
}

function drainBoundedPendingJobs(
  runtime: QuickJSRuntime,
  vm: QuickJSContext,
  opts: {
    isOutputLimited: () => boolean
    isDeadlineExceeded: () => boolean
    getDeadline: () => number
    markDeadlineExceeded: () => void
  },
): { hasError: boolean; dumpedError: unknown } {
  while (!opts.isOutputLimited() && !opts.isDeadlineExceeded() && runtime.hasPendingJob()) {
    if (Date.now() > opts.getDeadline()) {
      opts.markDeadlineExceeded()
      break
    }
    const jobs = runtime.executePendingJobs(PENDING_JOB_BATCH_SIZE)
    if (jobs.error) {
      const dumped = dumpQuickJsError(vm, runtime, jobs.error)
      jobs.error.dispose()
      if (Date.now() > opts.getDeadline()) {
        opts.markDeadlineExceeded()
      }
      return { hasError: true, dumpedError: dumped }
    }
    if (Date.now() > opts.getDeadline()) {
      opts.markDeadlineExceeded()
      break
    }
  }
  return { hasError: false, dumpedError: null }
}

function installModuleCompiler(vm: QuickJSContext, handles: QuickJSHandle[]): void {
  const compiler = vm.newFunction('__hafa_compile_module__', (pathHandle, sourceHandle) => {
    const modPath = String(vm.dump(pathHandle))
    const modSource = String(vm.dump(sourceHandle))
    // Keep `'use strict';` and the wrapper header on line 1 so line numbers inside `modSource`
    // match the learner's original file, and use internal parameter names (`__hafa_module__`)
    // so learner code can freely declare `const module = ...`.
    const wrapped = `(function(__hafa_require__, __hafa_dynamic_import__, __hafa_exports__, __hafa_module__, __hafa_get__, __hafa_meta__) {'use strict';${modSource}\nreturn __hafa_module__.exports;\n})`
    const compiled = vm.evalCode(wrapped, modPath)
    if (compiled.error) {
      return { error: compiled.error }
    }
    return { value: compiled.value }
  })
  handles.push(compiler)
  vm.setProp(vm.global, '__hafa_compile_module__', compiler)
}

function disposeQuickJsSafely(
  qjs: QuickJSWASMModule,
  handles: QuickJSHandle[],
  vm: QuickJSContext | null,
  runtime: QuickJSRuntime | null,
): boolean {
  let aborted = false
  for (let i = handles.length - 1; i >= 0; i -= 1) {
    try {
      if (handles[i].alive) handles[i].dispose()
    } catch {
      aborted = true
    }
  }
  if (vm) {
    try {
      vm.dispose()
    } catch {
      aborted = true
    }
  }
  if (runtime) {
    try {
      runtime.dispose()
    } catch {
      aborted = true
    }
  }
  if (aborted) {
    evictQuickJsModule(qjs)
  }
  return aborted
}

/**
 * Runs a JavaScript project (prints only, no stdin).
 * Refuses any request carrying `stdin` with a single terminal `error{kind:'validation'}` event.
 * Guarantees exactly one terminal event (`finished`, `timeout`, or `error`) on every path,
 * with no events emitted after the terminal event.
 */
export async function runJavaScript(
  qjs: QuickJSWASMModule,
  req: RunRequest,
  ctx: JsRunContext,
): Promise<void> {
  let terminalPosted = false
  const postEvent = (event: RunEvent) => {
    if (terminalPosted) return
    ctx.post(event)
  }
  const postTerminal = (event: RunEvent) => {
    if (terminalPosted) return
    terminalPosted = true
    ctx.post(event)
  }

  if (req.language !== 'javascript') {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `runJavaScript received language "${req.language}".`,
    })
    return
  }

  if (req.stdin !== undefined) {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: JS_RUN_STDIN_REFUSAL,
    })
    return
  }

  let activeQjs: QuickJSWASMModule | null
  try {
    activeQjs = await resolveActiveQuickJsModule(qjs)
  } catch (error) {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'internal',
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }

  if (!activeQjs) {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'internal',
      message: 'JavaScript runtime aborted in a previous run and must be reloaded.',
    })
    return
  }

  let staged: ReturnType<typeof stageProjectFiles>
  try {
    staged = stageProjectFiles(req.files, req.entryPath)
  } catch (error) {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }

  const startedAt = performance.now()
  const bootId = randomHex(16)
  const output = createRunOutput(req.id, postEvent, { maxChars: req.limits.outputChars })

  let analysis: JsAnalysis
  let bundled: ReturnType<typeof bundleJavaScriptProject>
  try {
    analysis = analyzeJavaScriptProject(staged.files, staged.entryPath)
    bundled = bundleJavaScriptProject(staged.files, staged.entryPath, analysis)
  } catch (error) {
    output.flush()
    postTerminal({
      type: 'error',
      id: req.id,
      kind: error instanceof RunnerValidationError ? 'validation' : 'internal',
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }

  postEvent({ type: 'ready', id: req.id, runtime: 'javascript', bootId })
  postEvent({ type: 'started', id: req.id, bootId })

  if (
    analysis.syntaxError &&
    (analysis.moduleProgram || isUnsupportedFeatureSyntaxError(analysis))
  ) {
    const err = analysis.syntaxError
    const traceback = `SyntaxError: ${err.message} (${err.path}:${err.line}:${err.column})`
    const remainingBudget = Math.max(0, req.limits.outputChars - output.totalChars)
    if (remainingBudget > 0) {
      output.write('stderr', `${traceback}\n`.slice(0, remainingBudget))
    }
    output.flush()
    postTerminal({
      type: 'finished',
      id: req.id,
      outcome: 'program_error',
      exitCode: 1,
      stdout: output.stdout(),
      stderr: output.stderr(),
      traceback,
      location: { path: err.path, line: err.line },
      durationMs: Math.round(performance.now() - startedAt),
    })
    return
  }

  const deadline = Date.now() + Math.max(1, req.limits.executionMs)
  let deadlineExceeded = false
  let runtime: QuickJSRuntime | null = null
  let vm: QuickJSContext | null = null
  const handles: QuickJSHandle[] = []

  let outcome: RunOutcome = 'ok'
  let timedOut = false
  let internalError: string | null = null
  let traceback: string | undefined
  let location: { path: string; line: number } | undefined
  const stagedPaths = staged.files.map((file) => file.path)

  try {
    runtime = activeQjs.newRuntime({
      interruptHandler: () => {
        if (output.limited) return true
        if (Date.now() > deadline) {
          deadlineExceeded = true
          return true
        }
        return false
      },
      memoryLimitBytes: MEMORY_LIMIT_BYTES,
      maxStackSizeBytes: MAX_STACK_SIZE_BYTES,
    })
    vm = runtime.newContext()

    installConsoleGlobals(vm, handles, (stream, line) => {
      if (output.limited) return
      output.write(stream, line)
    })

    if (bundled.moduleProgram) {
      installModuleCompiler(vm, handles)
    }

    let dumpedError: unknown = null
    let hasError = false

    const evalFilename = bundled.moduleProgram ? INTERNAL_BUNDLE_FILENAME : bundled.entryPath
    const evalResult = vm.evalCode(bundled.code, evalFilename)
    if (evalResult.error) {
      hasError = true
      dumpedError = dumpQuickJsError(vm, runtime, evalResult.error)
      evalResult.error.dispose()
    } else {
      const completionHandle = evalResult.value
      handles.push(completionHandle)

      const drained = drainBoundedPendingJobs(runtime, vm, {
        isOutputLimited: () => output.limited,
        isDeadlineExceeded: () => deadlineExceeded,
        getDeadline: () => deadline,
        markDeadlineExceeded: () => {
          deadlineExceeded = true
        },
      })
      if (drained.hasError) {
        hasError = true
        dumpedError = drained.dumpedError
      }

      if (!output.limited && !deadlineExceeded && !hasError) {
        // Report an unhandled rejected Promise returned as the program's final expression value
        // (e.g. rejected `main()`, top-level async IIFE, or promise chain as the last statement),
        // skipping any promise that was already handled (verified via QuickJS's handled flag).
        const pState = vm.getPromiseState(completionHandle)
        if (pState.type === 'rejected') {
          if (isConfirmedUnhandledRejectedPromise(activeQjs, completionHandle)) {
            hasError = true
            dumpedError = dumpQuickJsError(vm, runtime, pState.error)
          }
          pState.error.dispose()
        } else if (
          pState.type === 'fulfilled' &&
          !pState.notAPromise &&
          pState.value !== completionHandle
        ) {
          pState.value.dispose()
        }
      }
    }

    if (output.limited) {
      outcome = 'output_limit'
    } else if (deadlineExceeded) {
      timedOut = true
    } else if (hasError) {
      if (isQuickJsInterrupt(dumpedError)) {
        timedOut = true
      } else {
        outcome = 'program_error'
        const formatted = formatQuickJsError(dumpedError)
        traceback = formatted.stack
        location =
          locateError('javascript', formatted.stack, stagedPaths) ??
          (!analysis.moduleProgram && analysis.syntaxError
            ? { path: analysis.syntaxError.path, line: analysis.syntaxError.line }
            : undefined)
        const remainingBudget = Math.max(0, req.limits.outputChars - output.totalChars)
        if (remainingBudget > 0) {
          output.write('stderr', `${formatted.message}\n`.slice(0, remainingBudget))
        }
      }
    }
  } catch (error) {
    evictQuickJsModule(activeQjs)
    if (output.limited) {
      outcome = 'output_limit'
    } else if (deadlineExceeded) {
      timedOut = true
    } else if (isHostStackOverflowError(error)) {
      outcome = 'program_error'
      traceback = STACK_OVERFLOW_ERROR_MESSAGE
      const remainingBudget = Math.max(0, req.limits.outputChars - output.totalChars)
      if (remainingBudget > 0) {
        output.write('stderr', `${STACK_OVERFLOW_ERROR_MESSAGE}\n`.slice(0, remainingBudget))
      }
    } else {
      internalError = error instanceof Error ? error.message : String(error)
    }
  } finally {
    disposeQuickJsSafely(activeQjs, handles, vm, runtime)
    output.flush()
  }

  if (timedOut) {
    postTerminal({
      type: 'timeout',
      id: req.id,
      phase: 'execution',
      limitMs: req.limits.executionMs,
    })
    return
  }

  if (internalError !== null) {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'internal',
      message: internalError,
    })
    return
  }

  postTerminal({
    type: 'finished',
    id: req.id,
    outcome,
    exitCode: outcome === 'ok' ? 0 : 1,
    stdout: output.stdout(),
    stderr: output.stderr(),
    ...(traceback ? { traceback } : {}),
    ...(location ? { location } : {}),
    durationMs: Math.round(performance.now() - startedAt),
  })
}

/**
 * Two-phase JavaScript harness primitive.
 * Calls `h.prepare(vm)` BEFORE learner code runs, evaluates the bundled project,
 * and calls `h.decode(vm, ctx)` BEFORE disposing the QuickJS context.
 */
export async function runJavaScriptHarness<V>(
  qjs: QuickJSWASMModule,
  req: RunRequest,
  h: JsHarnessOptions<V>,
): Promise<JsHarnessResult<V>> {
  if (req.language !== 'javascript') {
    throw new RunnerValidationError(`runJavaScriptHarness received language "${req.language}".`)
  }
  if (req.mode !== 'oneshot') {
    throw new RunnerValidationError('runJavaScriptHarness requires oneshot mode.')
  }
  if (req.stdin !== undefined) {
    throw new RunnerValidationError(JS_CHECK_STDIN_REFUSAL)
  }

  const activeQjs = await resolveActiveQuickJsModule(qjs)
  if (!activeQjs) {
    throw new Error('JavaScript runtime aborted in a previous run and must be reloaded.')
  }

  const staged = stageProjectFiles(req.files, req.entryPath)
  const entryFile = staged.files.find((file) => file.path === staged.entryPath)!
  const analysis = analyzeJavaScriptProject(staged.files, staged.entryPath)
  const bundled = bundleJavaScriptProject(staged.files, staged.entryPath, analysis)

  const executionMs = Math.max(1, req.limits.executionMs)
  let deadline = Date.now() + executionMs
  let deadlineExceeded = false
  const resetDeadline = () => {
    deadline = Date.now() + executionMs
    deadlineExceeded = false
  }

  let outputLimited = false
  let capturingOutput = true
  let remaining = Math.max(0, Math.floor(req.limits.outputChars))
  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []

  const appendOutput = (stream: 'stdout' | 'stderr', text: string) => {
    if (!capturingOutput || outputLimited || !text) return
    if (text.length > remaining) {
      const allowed = text.slice(0, Math.max(0, remaining))
      if (allowed) {
        if (stream === 'stdout') stdoutChunks.push(allowed)
        else stderrChunks.push(allowed)
      }
      remaining = 0
      outputLimited = true
      return
    }
    remaining -= text.length
    if (stream === 'stdout') stdoutChunks.push(text)
    else stderrChunks.push(text)
  }

  let runtime: QuickJSRuntime | null = null
  let vm: QuickJSContext | null = null
  const handles: QuickJSHandle[] = []
  const keep = (handle: QuickJSHandle) => {
    handles.push(handle)
    return handle
  }

  let exportsHandle: QuickJSHandle | null = null

  try {
    runtime = activeQjs.newRuntime({
      interruptHandler: () => {
        if (capturingOutput && outputLimited) return true
        if (Date.now() > deadline) {
          deadlineExceeded = true
          return true
        }
        return false
      },
      memoryLimitBytes: MEMORY_LIMIT_BYTES,
      maxStackSizeBytes: MAX_STACK_SIZE_BYTES,
    })
    vm = runtime.newContext()

    installConsoleGlobals(vm, handles, (stream, line) => {
      appendOutput(stream, line)
    })

    if (bundled.moduleProgram) {
      installModuleCompiler(vm, handles)
    }

    // Pre-run entry BEFORE any learner code executes.
    h.prepare(vm)

    // QuickJS context is booted and prepared; signal ready before learner code starts.
    h.onReady?.()

    resetDeadline()
    let outcome: RunOutcome | 'timeout' = 'ok'
    let studentError: string | null = null

    if (
      analysis.syntaxError &&
      (analysis.moduleProgram || isUnsupportedFeatureSyntaxError(analysis))
    ) {
      outcome = 'program_error'
      studentError = `SyntaxError: ${analysis.syntaxError.message}`
      const clipped = `${studentError}\n`.slice(0, remaining)
      if (clipped) {
        stderrChunks.push(clipped)
        remaining -= clipped.length
      }
    } else {
      const evalFilename = bundled.moduleProgram ? INTERNAL_BUNDLE_FILENAME : bundled.entryPath

      let hostStackOverflow = false
      let result: ReturnType<QuickJSContext['evalCode']> | null = null
      try {
        result = vm.evalCode(bundled.code, evalFilename)
      } catch (evalError) {
        if (isHostStackOverflowError(evalError)) {
          evictQuickJsModule(activeQjs)
          hostStackOverflow = true
          outcome = 'program_error'
          studentError = STACK_OVERFLOW_ERROR_MESSAGE
          const clipped = `${STACK_OVERFLOW_ERROR_MESSAGE}\n`.slice(0, remaining)
          if (clipped) {
            stderrChunks.push(clipped)
            remaining -= clipped.length
          }
        } else {
          throw evalError
        }
      }

      if (!hostStackOverflow && result !== null) {
        if (result.error) {
          const dumped = dumpQuickJsError(vm, runtime, result.error)
          result.error.dispose()
          if (outputLimited) {
            outcome = 'output_limit'
          } else if (deadlineExceeded || isQuickJsInterrupt(dumped)) {
            outcome = 'timeout'
          } else {
            outcome = 'program_error'
            studentError = formatQuickJsError(dumped).message
          }
        } else {
          const completionHandle = keep(result.value)
          if (bundled.moduleProgram) {
            exportsHandle = completionHandle
          }

          // Drain student-initiated microtasks in bounded batches within the student budget.
          let drained: { hasError: boolean; dumpedError: unknown } = {
            hasError: false,
            dumpedError: null,
          }
          try {
            drained = drainBoundedPendingJobs(runtime, vm, {
              isOutputLimited: () => outputLimited,
              isDeadlineExceeded: () => deadlineExceeded,
              getDeadline: () => deadline,
              markDeadlineExceeded: () => {
                deadlineExceeded = true
              },
            })
          } catch (drainError) {
            if (isHostStackOverflowError(drainError)) {
              evictQuickJsModule(activeQjs)
              hostStackOverflow = true
              outcome = 'program_error'
              studentError = STACK_OVERFLOW_ERROR_MESSAGE
              const clipped = `${STACK_OVERFLOW_ERROR_MESSAGE}\n`.slice(0, remaining)
              if (clipped) {
                stderrChunks.push(clipped)
                remaining -= clipped.length
              }
            } else {
              throw drainError
            }
          }

          if (!hostStackOverflow && drained.hasError) {
            if (outputLimited) {
              outcome = 'output_limit'
            } else if (deadlineExceeded || isQuickJsInterrupt(drained.dumpedError)) {
              outcome = 'timeout'
            } else {
              outcome = 'program_error'
              studentError = formatQuickJsError(drained.dumpedError).message
            }
          }

          if (!hostStackOverflow) {
            if (outputLimited) {
              outcome = 'output_limit'
            } else if (deadlineExceeded) {
              outcome = 'timeout'
            } else if (outcome === 'ok') {
              const pState = vm.getPromiseState(completionHandle)
              if (pState.type === 'rejected') {
                if (isConfirmedUnhandledRejectedPromise(activeQjs, completionHandle)) {
                  outcome = 'program_error'
                  const dumped = dumpQuickJsError(vm, runtime, pState.error)
                  studentError = formatQuickJsError(dumped).message
                }
                pState.error.dispose()
              } else if (
                pState.type === 'fulfilled' &&
                !pState.notAPromise &&
                pState.value !== completionHandle
              ) {
                pState.value.dispose()
              }
            }
          }
        }
      }
    }

    const stdout = stdoutChunks.join('')
    const stderr = stderrChunks.join('')

    // Stop capturing output during decode.
    capturingOutput = false

    const activeRuntime = runtime
    const activeVm = vm
    const drainMicrotasks = (): { error?: unknown } => {
      if (deadlineExceeded) {
        return { error: { name: 'InternalError', message: 'interrupted' } }
      }
      const drained = drainBoundedPendingJobs(activeRuntime, activeVm, {
        isOutputLimited: () => false,
        isDeadlineExceeded: () => deadlineExceeded,
        getDeadline: () => deadline,
        markDeadlineExceeded: () => {
          deadlineExceeded = true
        },
      })
      if (deadlineExceeded) {
        return { error: { name: 'InternalError', message: 'interrupted' } }
      }
      if (drained.hasError) {
        return { error: drained.dumpedError }
      }
      return {}
    }

    // Call decode BEFORE disposing the context. If the check itself triggers a host
    // stack overflow (e.g. via a learner's runaway getter), convert it cleanly into a
    // learner `program_error` on a fresh context instead of throwing out of the harness.
    let verdict: V
    try {
      verdict = h.decode(vm, {
        outcome,
        exports: exportsHandle,
        analysis,
        stdout,
        stderr,
        studentError,
        source: entryFile.content,
        drainMicrotasks,
        resetDeadline,
      })
    } catch (decodeError) {
      if (!isHostStackOverflowError(decodeError)) {
        throw decodeError
      }
      evictQuickJsModule(activeQjs)
      const clipped = `${STACK_OVERFLOW_ERROR_MESSAGE}\n`.slice(0, remaining)
      if (clipped) {
        stderrChunks.push(clipped)
        remaining -= clipped.length
      }
      const finalStderr = stderrChunks.join('')
      const recoveredQjs = await resolveActiveQuickJsModule(qjs)
      if (!recoveredQjs) {
        verdict = h.decode(vm, {
          outcome: 'program_error',
          exports: null,
          analysis,
          stdout,
          stderr: finalStderr,
          studentError: STACK_OVERFLOW_ERROR_MESSAGE,
          source: entryFile.content,
          drainMicrotasks: () => ({}),
          resetDeadline,
        })
        return { verdict, stdout, stderr: finalStderr }
      }
      let recoveryRuntime: QuickJSRuntime | null = null
      let recoveryVm: QuickJSContext | null = null
      const recoveryHandles: QuickJSHandle[] = []
      try {
        recoveryRuntime = recoveredQjs.newRuntime({
          memoryLimitBytes: MEMORY_LIMIT_BYTES,
          maxStackSizeBytes: MAX_STACK_SIZE_BYTES,
        })
        recoveryVm = recoveryRuntime.newContext()
        installConsoleGlobals(recoveryVm, recoveryHandles, () => {})
        h.prepare(recoveryVm)
        verdict = h.decode(recoveryVm, {
          outcome: 'program_error',
          exports: null,
          analysis,
          stdout,
          stderr: finalStderr,
          studentError: STACK_OVERFLOW_ERROR_MESSAGE,
          source: entryFile.content,
          drainMicrotasks: () => ({}),
          resetDeadline,
        })
      } finally {
        disposeQuickJsSafely(recoveredQjs, recoveryHandles, recoveryVm, recoveryRuntime)
      }
      return { verdict, stdout, stderr: finalStderr }
    }

    return { verdict, stdout, stderr }
  } catch (error) {
    evictQuickJsModule(activeQjs)
    throw error
  } finally {
    disposeQuickJsSafely(activeQjs, handles, vm, runtime)
  }
}
