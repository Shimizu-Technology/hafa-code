import { parse } from 'acorn'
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

const quickJsCache = new Map<string, Promise<QuickJSWASMModule>>()
const moduleCacheKeys = new WeakMap<QuickJSWASMModule, Set<string>>()
const abortedModules = new WeakSet<QuickJSWASMModule>()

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
 * - Never returns a QuickJS module that previously aborted.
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
      return newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmModule }))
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
    if (integrity) {
      const response = await fetch(wasmUrl, { credentials: 'omit' })
      if (!response.ok) {
        throw new Error(`Could not load QuickJS runtime (HTTP ${response.status}).`)
      }
      const buffer = await response.arrayBuffer()
      const verified = await verifyBinaryIntegrity(buffer, integrity, 'quickjs.wasm')
      const wasmModule = await WebAssembly.compile(verified)
      return newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmModule }))
    }
    return newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmLocation: wasmUrl }))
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

function dumpQuickJsError(
  vm: QuickJSContext,
  runtime: QuickJSRuntime,
  errorHandle: QuickJSHandle,
): unknown {
  // Temporarily lift the memory cap while dumping so formatting an error at the 8 MB
  // boundary does not itself OOM and turn the error into `null`.
  let lifted = false
  try {
    runtime.setMemoryLimit(-1)
    lifted = true
  } catch {
    // Ignore if runtime is already shutting down.
  }
  try {
    const dumped = vm.dump(errorHandle)
    if (dumped === null && isNearMemoryLimit(vm, runtime)) {
      return { name: 'InternalError', message: 'out of memory (8 MB limit exceeded)' }
    }
    return dumped
  } catch {
    return { name: 'InternalError', message: 'out of memory (8 MB limit exceeded)' }
  } finally {
    if (lifted) {
      try {
        runtime.setMemoryLimit(MEMORY_LIMIT_BYTES)
      } catch {
        // Ignore on teardown.
      }
    }
  }
}

function formatQuickJsError(value: unknown): { message: string; stack: string } {
  if (value === null) {
    return { message: OOM_ERROR_MESSAGE, stack: OOM_ERROR_MESSAGE }
  }
  if (value && typeof value === 'object') {
    const obj = value as { name?: unknown; message?: unknown; stack?: unknown }
    const name = typeof obj.name === 'string' && obj.name ? obj.name : 'Error'
    const rawMsg = obj.message !== undefined ? String(obj.message) : ''
    if (name === 'InternalError' && rawMsg === 'out of memory') {
      const stack = typeof obj.stack === 'string' ? obj.stack.trim() : ''
      return {
        message: OOM_ERROR_MESSAGE,
        stack: stack ? `${OOM_ERROR_MESSAGE}\n${stack}` : OOM_ERROR_MESSAGE,
      }
    }
    const headline = rawMsg ? `${name}: ${rawMsg}` : name
    const stack = typeof obj.stack === 'string' ? obj.stack.trim() : ''
    return {
      message: headline,
      stack: stack ? `${headline}\n${stack}` : headline,
    }
  }
  const text = stringifyQuickJsValue(value)
  return { message: text, stack: text }
}

function isQuickJsInterrupt(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as { name?: unknown }).name === 'InternalError' &&
      String((value as { message?: unknown }).message).includes('interrupted'),
  )
}

function isUnsupportedFeatureSyntaxError(analysis: JsAnalysis): boolean {
  const msg = analysis.syntaxError?.message
  if (!msg) return false
  return (
    msg.startsWith('Hashbang (#!) lines are not supported') ||
    msg.startsWith('Top-level await is not supported') ||
    msg.startsWith('The requested module ')
  )
}

/**
 * Installs shared `console` (`log`, `info`, `warn`, `error`) and `print` host bindings
 * onto a QuickJS context, routing formatted lines to the supplied writer callback.
 */
function installConsoleGlobals(
  vm: QuickJSContext,
  handles: QuickJSHandle[],
  writeLine: (stream: 'stdout' | 'stderr', line: string) => void,
): void {
  const keep = (handle: QuickJSHandle) => {
    handles.push(handle)
    return handle
  }
  const formatArgs = (values: QuickJSHandle[]) =>
    values.map((value) => stringifyQuickJsValue(vm.dump(value))).join(' ')

  const consoleHandle = keep(vm.newObject())
  const logHandle = keep(
    vm.newFunction('log', (...args) => {
      writeLine('stdout', `${formatArgs(args)}\n`)
      return vm.undefined
    }),
  )
  const warnHandle = keep(
    vm.newFunction('warn', (...args) => {
      writeLine('stderr', `${formatArgs(args)}\n`)
      return vm.undefined
    }),
  )
  const printHandle = keep(
    vm.newFunction('print', (...args) => {
      writeLine('stdout', `${formatArgs(args)}\n`)
      return vm.undefined
    }),
  )

  vm.setProp(consoleHandle, 'log', logHandle)
  vm.setProp(consoleHandle, 'info', logHandle)
  vm.setProp(consoleHandle, 'warn', warnHandle)
  vm.setProp(consoleHandle, 'error', warnHandle)
  vm.setProp(vm.global, 'console', consoleHandle)
  vm.setProp(vm.global, 'print', printHandle)
}

interface PromiseRejectionTracker {
  findUnhandledRejection(runtime: QuickJSRuntime): { has: boolean; error?: unknown }
  clearUnhandled(): void
}

/**
 * Records promises created via `Promise.prototype.then`, `Promise.reject`, `Promise.all/race/any`,
 * `new Promise(...)`, and `async` functions WITHOUT replacing or subclassing global `Promise`.
 * Preserves native `(async () => 1)() instanceof Promise === true` and exact ECMAScript
 * microtask ordering. After draining, the host inspects recorded unhandled candidates directly
 * via `vm.getPromiseState`.
 */
function installPromiseRejectionTracker(
  vm: QuickJSContext,
  handles: QuickJSHandle[],
): PromiseRejectionTracker {
  const keep = (handle: QuickJSHandle) => {
    handles.push(handle)
    return handle
  }

  const setupCode = `(() => {
    const NativePromise = Promise;
    const origThen = NativePromise.prototype.then;
    const origReject = NativePromise.reject;
    const origAll = NativePromise.all;
    const origRace = NativePromise.race;
    const origAny = NativePromise.any;
    const origAllSettled = NativePromise.allSettled;
    const unhandled = new Set();
    const handled = new WeakSet();
    const MAX_TRACKED = 4096;

    function record(p) {
      if (p && typeof p === 'object' && !handled.has(p) && unhandled.size < MAX_TRACKED) {
        unhandled.add(p);
      }
      return p;
    }

    function markHandled(p) {
      if (p && typeof p === 'object') {
        handled.add(p);
        unhandled.delete(p);
      }
      return p;
    }

    NativePromise.prototype.then = function then(onFulfilled, onRejected) {
      markHandled(this);
      const child = origThen.call(this, onFulfilled, onRejected);
      return record(child);
    };
    NativePromise.reject = function reject(reason) {
      return record(origReject.call(this, reason));
    };
    NativePromise.all = function all(iterable) {
      return record(origAll.call(this, iterable));
    };
    NativePromise.race = function race(iterable) {
      return record(origRace.call(this, iterable));
    };
    NativePromise.any = function any(iterable) {
      return record(origAny.call(this, iterable));
    };
    NativePromise.allSettled = function allSettled(iterable) {
      return record(origAllSettled.call(this, iterable));
    };

    Object.defineProperty(globalThis, '__hafa_rec__', {
      value: record,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.defineProperty(globalThis, '__hafa_await__', {
      value: markHandled,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    return {
      getCandidates() {
        return Array.from(unhandled);
      },
      clear() {
        unhandled.clear();
      },
    };
  })()`

  const setup = vm.evalCode(setupCode, '<hafa-promise-tracker>')
  if (setup.error) {
    const dumped = vm.dump(setup.error)
    setup.error.dispose()
    throw new Error(formatQuickJsError(dumped).message)
  }
  const trackerHandle = keep(setup.value)
  const getCandidatesFn = keep(vm.getProp(trackerHandle, 'getCandidates'))
  const clearFn = keep(vm.getProp(trackerHandle, 'clear'))

  return {
    findUnhandledRejection(runtime: QuickJSRuntime) {
      const candRes = vm.callFunction(getCandidatesFn, trackerHandle)
      if (candRes.error) {
        candRes.error.dispose()
        return { has: false }
      }
      const arrHandle = candRes.value
      try {
        const lenHandle = vm.getProp(arrHandle, 'length')
        const len = Number(vm.dump(lenHandle))
        lenHandle.dispose()
        for (let i = 0; i < len; i += 1) {
          const itemHandle = vm.getProp(arrHandle, i)
          try {
            const pState = vm.getPromiseState(itemHandle)
            if (pState.type === 'rejected') {
              const dumped = dumpQuickJsError(vm, runtime, pState.error)
              pState.error.dispose()
              return { has: true, error: dumped }
            }
            if (
              pState.type === 'fulfilled' &&
              !pState.notAPromise &&
              pState.value !== itemHandle
            ) {
              pState.value.dispose()
            }
          } finally {
            itemHandle.dispose()
          }
        }
        return { has: false }
      } finally {
        arrHandle.dispose()
      }
    },
    clearUnhandled() {
      const clearRes = vm.callFunction(clearFn, trackerHandle)
      if (clearRes.error) clearRes.error.dispose()
      else clearRes.value.dispose()
    },
  }
}

interface AsyncRewriteEdit {
  start: number
  end: number
  text: string
  // Lower order runs first when edits share the same insertion point (after reverse sort).
  order: number
}

/**
 * Instruments `async` functions/methods/arrows, `await` expressions, and `new Promise(...)`
 * so native async promises (including `items.forEach(async ...)` and `const p = f()`) are
 * recorded for host `vm.getPromiseState` inspection without touching synchronous loops or
 * replacing `globalThis.Promise`. Adds zero newlines so all line numbers remain exact.
 */
function instrumentAsyncForRejectionTracking(source: string): string {
  // Fast path: pure synchronous code pays zero parse or runtime overhead.
  if (
    !source.includes('async') &&
    !source.includes('await') &&
    !source.includes('Promise')
  ) {
    return source
  }

  let ast: ReturnType<typeof parse>
  try {
    ast = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowHashBang: true,
    })
  } catch {
    return source
  }

  const edits: AsyncRewriteEdit[] = []
  let depth = 0

  const findAsyncKeywordRange = (searchStart: number, searchEnd: number): [number, number] | null => {
    const slice = source.slice(searchStart, searchEnd)
    const match = /\basync\b/.exec(slice)
    if (!match) return null
    return [searchStart + match.index, searchStart + match.index + 5]
  }

  const walk = (node: unknown, parent: Record<string, unknown> | null): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) walk(item, parent)
      return
    }
    const n = node as Record<string, unknown>
    depth += 1
    const myDepth = depth

    if (n.type === 'AwaitExpression') {
      const arg = n.argument as { start: number; end: number } | undefined
      if (arg) {
        edits.push({ start: arg.start, end: arg.start, text: '__hafa_await__(', order: myDepth })
        edits.push({ start: arg.end, end: arg.end, text: ')', order: -myDepth })
      }
    } else if (
      n.type === 'NewExpression' &&
      (n.callee as Record<string, unknown> | undefined)?.type === 'Identifier' &&
      (n.callee as { name?: string }).name === 'Promise'
    ) {
      edits.push({ start: n.start as number, end: n.start as number, text: '__hafa_rec__(', order: myDepth })
      edits.push({ start: n.end as number, end: n.end as number, text: ')', order: -myDepth })
    } else if (
      (n.type === 'FunctionDeclaration' ||
        n.type === 'FunctionExpression' ||
        n.type === 'ArrowFunctionExpression') &&
      n.async === true &&
      n.generator !== true
    ) {
      const isMethod =
        parent !== null &&
        ((parent.type === 'MethodDefinition' && parent.value === n) ||
          (parent.type === 'Property' && parent.method === true && parent.value === n))

      const asyncRange = isMethod
        ? findAsyncKeywordRange(
            parent.start as number,
            ((parent.key as { start?: number } | undefined)?.start ?? (n.start as number)),
          )
        : source.slice(n.start as number, (n.start as number) + 5) === 'async'
          ? [n.start as number, (n.start as number) + 5]
          : null

      const body = n.body as { type: string; start: number; end: number } | undefined
      if (asyncRange && body) {
        edits.push({ start: asyncRange[0], end: asyncRange[1], text: '', order: 0 })
        if (body.type === 'BlockStatement') {
          edits.push({
            start: body.start + 1,
            end: body.start + 1,
            text: 'return __hafa_rec__((async () => {',
            order: myDepth,
          })
          edits.push({
            start: body.end - 1,
            end: body.end - 1,
            text: '})());',
            order: -myDepth,
          })
        } else {
          edits.push({
            start: body.start,
            end: body.start,
            text: '__hafa_rec__((async () => (',
            order: myDepth,
          })
          edits.push({
            start: body.end,
            end: body.end,
            text: '))())',
            order: -myDepth,
          })
        }
      }
    }

    for (const key of Object.keys(n)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') {
        continue
      }
      const child = n[key]
      if (child && typeof child === 'object') walk(child, n)
    }
    depth -= 1
  }

  walk(ast, null)
  if (edits.length === 0) return source

  // Apply from end to start. At identical positions: higher `order` (deeper openings / outer closings)
  // are applied first so outer prefixes wrap inner prefixes and inner suffixes precede outer suffixes.
  edits.sort((a, b) => b.start - a.start || b.end - a.end || b.order - a.order)
  let out = source
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  return out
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
    const rawSource = String(vm.dump(sourceHandle))
    const modSource = instrumentAsyncForRejectionTracking(rawSource)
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

  if (abortedModules.has(qjs)) {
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
    runtime = qjs.newRuntime({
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

    const tracker = installPromiseRejectionTracker(vm, handles)
    installConsoleGlobals(vm, handles, (stream, line) => {
      if (output.limited) return
      output.write(stream, line)
    })

    if (bundled.moduleProgram) {
      installModuleCompiler(vm, handles)
    }

    let dumpedError: unknown = null
    let hasError = false

    const codeToEval = bundled.moduleProgram
      ? bundled.code
      : instrumentAsyncForRejectionTracking(bundled.code)
    const evalFilename = bundled.moduleProgram ? INTERNAL_BUNDLE_FILENAME : bundled.entryPath

    const evalResult = vm.evalCode(codeToEval, evalFilename)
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
        // Check if completion value itself is a rejected Promise (e.g. top-level async IIFE).
        const pState = vm.getPromiseState(completionHandle)
        if (pState.type === 'rejected') {
          hasError = true
          dumpedError = dumpQuickJsError(vm, runtime, pState.error)
          pState.error.dispose()
        } else if (
          pState.type === 'fulfilled' &&
          !pState.notAPromise &&
          pState.value !== completionHandle
        ) {
          pState.value.dispose()
        }
      }

      if (!output.limited && !deadlineExceeded && !hasError) {
        const unhandled = tracker.findUnhandledRejection(runtime)
        if (unhandled.has) {
          hasError = true
          dumpedError = unhandled.error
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
    evictQuickJsModule(qjs)
    if (output.limited) {
      outcome = 'output_limit'
    } else if (deadlineExceeded) {
      timedOut = true
    } else {
      internalError = error instanceof Error ? error.message : String(error)
    }
  } finally {
    disposeQuickJsSafely(qjs, handles, vm, runtime)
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
  if (abortedModules.has(qjs)) {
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
    runtime = qjs.newRuntime({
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

    const tracker = installPromiseRejectionTracker(vm, handles)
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
      const codeToEval = bundled.moduleProgram
        ? bundled.code
        : instrumentAsyncForRejectionTracking(bundled.code)
      const evalFilename = bundled.moduleProgram ? INTERNAL_BUNDLE_FILENAME : bundled.entryPath

      const result = vm.evalCode(codeToEval, evalFilename)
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
        const drained = drainBoundedPendingJobs(runtime, vm, {
          isOutputLimited: () => outputLimited,
          isDeadlineExceeded: () => deadlineExceeded,
          getDeadline: () => deadline,
          markDeadlineExceeded: () => {
            deadlineExceeded = true
          },
        })
        if (drained.hasError) {
          if (outputLimited) {
            outcome = 'output_limit'
          } else if (deadlineExceeded || isQuickJsInterrupt(drained.dumpedError)) {
            outcome = 'timeout'
          } else {
            outcome = 'program_error'
            studentError = formatQuickJsError(drained.dumpedError).message
          }
        }

        if (outputLimited) {
          outcome = 'output_limit'
        } else if (deadlineExceeded) {
          outcome = 'timeout'
        } else if (outcome === 'ok') {
          const pState = vm.getPromiseState(completionHandle)
          if (pState.type === 'rejected') {
            const dumped = dumpQuickJsError(vm, runtime, pState.error)
            pState.error.dispose()
            outcome = 'program_error'
            studentError = formatQuickJsError(dumped).message
          } else if (
            pState.type === 'fulfilled' &&
            !pState.notAPromise &&
            pState.value !== completionHandle
          ) {
            pState.value.dispose()
          }
        }

        if (outcome === 'ok') {
          const unhandled = tracker.findUnhandledRejection(runtime)
          if (unhandled.has) {
            outcome = 'program_error'
            studentError = formatQuickJsError(unhandled.error).message
          }
        }
      }
    }

    const stdout = stdoutChunks.join('')
    const stderr = stderrChunks.join('')

    // Stop capturing output and clear student rejection state during decode.
    capturingOutput = false
    tracker.clearUnhandled()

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

    // Call decode BEFORE disposing the context.
    const verdict = h.decode(vm, {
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

    return { verdict, stdout, stderr }
  } catch (error) {
    evictQuickJsModule(qjs)
    throw error
  } finally {
    disposeQuickJsSafely(qjs, handles, vm, runtime)
  }
}
