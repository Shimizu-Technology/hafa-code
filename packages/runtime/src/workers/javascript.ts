import {
  newQuickJSWASMModule,
  newVariant,
  RELEASE_SYNC,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten'
import {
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
const MAX_STACK_SIZE_BYTES = 512 * 1024

const quickJsCache = new Map<string, Promise<QuickJSWASMModule>>()

export interface QuickJsLoadOptions {
  /** Fallback fetch URL when `wasmBytes` / `wasm` is not supplied. */
  wasmUrl?: string
  /** Optional pre-fetched QuickJS WASM bytes handed in by the host (verified before instantiating). */
  wasmBytes?: BinarySource
  /** Pinned SRI/hex integrity digest (required whenever `wasmBytes` is supplied; also checked on fetch if set). */
  integrity?: string
  /** Optional `{ bytes, integrity }` bundle alternative to `wasmBytes` + `integrity`. */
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
 *   digest, verifying the integrity BEFORE instantiating (refusing on mismatch).
 * - Falls back to fetching `wasmUrl` when no bytes are provided (and verifies `integrity` if given).
 */
export async function loadQuickJs(
  wasmUrlOrOptions: string | QuickJsLoadOptions,
): Promise<QuickJSWASMModule> {
  const options: QuickJsLoadOptions =
    typeof wasmUrlOrOptions === 'string' ? { wasmUrl: wasmUrlOrOptions } : wasmUrlOrOptions

  const wasmBytes = options.wasm?.bytes ?? options.wasmBytes
  const integrity = options.wasm?.integrity ?? options.integrity

  if (wasmBytes !== undefined) {
    if (!integrity) {
      throw new RunnerValidationError('QuickJS wasmBytes require a pinned integrity digest.')
    }
    // Always verify bytes BEFORE consulting cache or instantiating.
    const verified = await verifyBinaryIntegrity(wasmBytes, integrity, 'quickjs.wasm')
    const cacheKey = `bytes:${integrity}`
    const existing = quickJsCache.get(cacheKey)
    if (existing) {
      const qjs = await existing
      options.onReady?.()
      return qjs
    }
    const promise = newQuickJSWASMModule(
      newVariant(RELEASE_SYNC, { wasmBinary: verified.buffer }),
    ).catch((error) => {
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
    options.onReady?.()
    return qjs
  }
  const promise = (async () => {
    if (integrity) {
      const response = await fetch(wasmUrl, { credentials: 'omit' })
      if (!response.ok) {
        throw new Error(`Could not load QuickJS runtime (HTTP ${response.status}).`)
      }
      const buffer = await response.arrayBuffer()
      const verified = await verifyBinaryIntegrity(buffer, integrity, 'quickjs.wasm')
      return newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmBinary: verified.buffer }))
    }
    return newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmLocation: wasmUrl }))
  })().catch((error) => {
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

function formatQuickJsError(value: unknown): { message: string; stack: string } {
  if (value && typeof value === 'object') {
    const obj = value as { name?: unknown; message?: unknown; stack?: unknown }
    const name = typeof obj.name === 'string' && obj.name ? obj.name : 'Error'
    const rawMsg = obj.message !== undefined ? String(obj.message) : ''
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

function installModuleCompiler(vm: QuickJSContext, handles: QuickJSHandle[]): void {
  const compiler = vm.newFunction('__hafa_compile_module__', (pathHandle, sourceHandle) => {
    const modPath = String(vm.dump(pathHandle))
    const modSource = String(vm.dump(sourceHandle))
    // Keep wrapper header on line 1 so line numbers inside `modSource` match the original file.
    const wrapped = `(function(__hafa_require__, __hafa_dynamic_import__, __hafa_exports__, module) {${modSource}\nreturn module.exports;\n})`
    const compiled = vm.evalCode(wrapped, modPath)
    if (compiled.error) {
      return { error: compiled.error }
    }
    return { value: compiled.value }
  })
  handles.push(compiler)
  vm.setProp(vm.global, '__hafa_compile_module__', compiler)
}

/**
 * Runs a JavaScript project (prints only, no stdin).
 * Refuses any request carrying `stdin` with a single terminal `error{kind:'validation'}` event.
 */
export async function runJavaScript(
  qjs: QuickJSWASMModule,
  req: RunRequest,
  ctx: JsRunContext,
): Promise<void> {
  if (req.language !== 'javascript') {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `runJavaScript received language "${req.language}".`,
    })
    return
  }

  if (req.stdin !== undefined) {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: JS_RUN_STDIN_REFUSAL,
    })
    return
  }

  let staged: ReturnType<typeof stageProjectFiles>
  try {
    staged = stageProjectFiles(req.files, req.entryPath)
  } catch (error) {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }

  const startedAt = performance.now()
  const bootId = randomHex(16)
  const output = createRunOutput(req.id, ctx.post, { maxChars: req.limits.outputChars })
  const analysis = analyzeJavaScriptProject(staged.files, staged.entryPath)
  const bundled = bundleJavaScriptProject(staged.files, staged.entryPath, analysis)

  ctx.post({ type: 'ready', id: req.id, bootId })
  ctx.post({ type: 'started', id: req.id, bootId })

  if (analysis.moduleProgram && analysis.syntaxError) {
    const err = analysis.syntaxError
    const traceback = `SyntaxError: ${err.message} (${err.path}:${err.line}:${err.column})`
    output.write('stderr', `${traceback}\n`)
    output.flush()
    ctx.post({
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
  const runtime = qjs.newRuntime({
    interruptHandler: () => output.limited || Date.now() > deadline,
    memoryLimitBytes: MEMORY_LIMIT_BYTES,
    maxStackSizeBytes: MAX_STACK_SIZE_BYTES,
  })
  const vm = runtime.newContext()
  const handles: QuickJSHandle[] = []
  const keep = (handle: QuickJSHandle) => {
    handles.push(handle)
    return handle
  }

  const writeConsole = (stream: 'stdout' | 'stderr', values: QuickJSHandle[]) => {
    if (output.limited) return
    const line = values.map((value) => stringifyQuickJsValue(vm.dump(value))).join(' ')
    output.write(stream, `${line}\n`)
  }

  let outcome: RunOutcome = 'ok'
  let timedOut = false
  let traceback: string | undefined
  let location: { path: string; line: number } | undefined
  const stagedPaths = staged.files.map((file) => file.path)

  try {
    const consoleHandle = keep(vm.newObject())
    const logHandle = keep(
      vm.newFunction('log', (...args) => {
        writeConsole('stdout', args)
        return vm.undefined
      }),
    )
    const warnHandle = keep(
      vm.newFunction('warn', (...args) => {
        writeConsole('stderr', args)
        return vm.undefined
      }),
    )
    const printHandle = keep(
      vm.newFunction('print', (...args) => {
        writeConsole('stdout', args)
        return vm.undefined
      }),
    )

    vm.setProp(consoleHandle, 'log', logHandle)
    vm.setProp(consoleHandle, 'info', logHandle)
    vm.setProp(consoleHandle, 'warn', warnHandle)
    vm.setProp(consoleHandle, 'error', warnHandle)
    vm.setProp(vm.global, 'console', consoleHandle)
    vm.setProp(vm.global, 'print', printHandle)

    if (bundled.moduleProgram) {
      installModuleCompiler(vm, handles)
    }

    let dumpedError: unknown = null
    let hasError = false

    const evalResult = vm.evalCode(bundled.code, bundled.entryPath)
    if (evalResult.error) {
      hasError = true
      dumpedError = vm.dump(evalResult.error)
      evalResult.error.dispose()
    } else {
      evalResult.value.dispose()
      while (!output.limited && runtime.hasPendingJob()) {
        const jobs = runtime.executePendingJobs()
        if (jobs.error) {
          hasError = true
          dumpedError = vm.dump(jobs.error)
          jobs.error.dispose()
          break
        }
      }
    }

    if (output.limited) {
      outcome = 'output_limit'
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
        output.write('stderr', `${formatted.message}\n`)
      }
    }
  } finally {
    for (let i = handles.length - 1; i >= 0; i -= 1) {
      if (handles[i].alive) handles[i].dispose()
    }
    vm.dispose()
    runtime.dispose()
    output.flush()
  }

  if (timedOut) {
    ctx.post({
      type: 'timeout',
      id: req.id,
      phase: 'execution',
      limitMs: req.limits.executionMs,
    })
    return
  }

  ctx.post({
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

  const staged = stageProjectFiles(req.files, req.entryPath)
  const entryFile = staged.files.find((file) => file.path === staged.entryPath)!
  const analysis = analyzeJavaScriptProject(staged.files, staged.entryPath)
  const bundled = bundleJavaScriptProject(staged.files, staged.entryPath, analysis)

  const executionMs = Math.max(1, req.limits.executionMs)
  let deadline = Date.now() + executionMs
  const resetDeadline = () => {
    deadline = Date.now() + executionMs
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

  const runtime = qjs.newRuntime({
    interruptHandler: () => (capturingOutput && outputLimited) || Date.now() > deadline,
    memoryLimitBytes: MEMORY_LIMIT_BYTES,
    maxStackSizeBytes: MAX_STACK_SIZE_BYTES,
  })
  const vm = runtime.newContext()
  const handles: QuickJSHandle[] = []
  const keep = (handle: QuickJSHandle) => {
    handles.push(handle)
    return handle
  }

  let exportsHandle: QuickJSHandle | null = null

  try {
    const consoleHandle = keep(vm.newObject())
    const logHandle = keep(
      vm.newFunction('log', (...args) => {
        const line = args.map((value) => stringifyQuickJsValue(vm.dump(value))).join(' ')
        appendOutput('stdout', `${line}\n`)
        return vm.undefined
      }),
    )
    const warnHandle = keep(
      vm.newFunction('warn', (...args) => {
        const line = args.map((value) => stringifyQuickJsValue(vm.dump(value))).join(' ')
        appendOutput('stderr', `${line}\n`)
        return vm.undefined
      }),
    )
    const printHandle = keep(
      vm.newFunction('print', (...args) => {
        const line = args.map((value) => stringifyQuickJsValue(vm.dump(value))).join(' ')
        appendOutput('stdout', `${line}\n`)
        return vm.undefined
      }),
    )

    vm.setProp(consoleHandle, 'log', logHandle)
    vm.setProp(consoleHandle, 'info', logHandle)
    vm.setProp(consoleHandle, 'warn', warnHandle)
    vm.setProp(consoleHandle, 'error', warnHandle)
    vm.setProp(vm.global, 'console', consoleHandle)
    vm.setProp(vm.global, 'print', printHandle)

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

    if (analysis.moduleProgram && analysis.syntaxError) {
      outcome = 'program_error'
      studentError = `SyntaxError: ${analysis.syntaxError.message}`
      appendOutput('stderr', `${studentError}\n`)
    } else {
      const result = vm.evalCode(bundled.code, bundled.entryPath)
      if (result.error) {
        const dumped = vm.dump(result.error)
        result.error.dispose()
        if (outputLimited) {
          outcome = 'output_limit'
        } else if (isQuickJsInterrupt(dumped)) {
          outcome = 'timeout'
        } else {
          outcome = 'program_error'
          studentError = formatQuickJsError(dumped).message
        }
      } else {
        if (bundled.moduleProgram) {
          exportsHandle = keep(result.value)
        } else {
          result.value.dispose()
        }

        // Drain student-initiated microtasks (e.g., dynamic import()) within the student budget.
        while (!outputLimited && runtime.hasPendingJob()) {
          const jobs = runtime.executePendingJobs()
          if (jobs.error) {
            const dumped = vm.dump(jobs.error)
            jobs.error.dispose()
            if (outputLimited) {
              outcome = 'output_limit'
            } else if (isQuickJsInterrupt(dumped)) {
              outcome = 'timeout'
            } else {
              outcome = 'program_error'
              studentError = formatQuickJsError(dumped).message
            }
            break
          }
        }
        if (outcome === 'ok' && outputLimited) {
          outcome = 'output_limit'
        }
      }
    }

    const stdout = stdoutChunks.join('')
    const stderr = stderrChunks.join('')

    // Stop capturing output during decode so check logs don't pollute learner output.
    capturingOutput = false

    const drainMicrotasks = (): { error?: unknown } => {
      while (runtime.hasPendingJob()) {
        const jobs = runtime.executePendingJobs()
        if (jobs.error) {
          const err = vm.dump(jobs.error)
          jobs.error.dispose()
          return { error: err }
        }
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
  } finally {
    for (let i = handles.length - 1; i >= 0; i -= 1) {
      if (handles[i].alive) handles[i].dispose()
    }
    vm.dispose()
    runtime.dispose()
  }
}
