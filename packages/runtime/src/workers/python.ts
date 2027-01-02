import { loadPyodide, type PyodideInterface } from 'pyodide'
import {
  assertValidSha512IntegrityFormat,
  cloneBinarySource,
  verifyBinaryIntegrity,
  type BinaryAsset,
  type BinarySource,
} from '../integrity.js'
import { createRunOutput, type RunOutput } from '../limits.js'
import { parentDirectory, stageProjectFiles } from '../project-files.js'
import {
  MAX_PROMPT_CHARS,
  MAX_STDIN_CHARS,
  randomHex,
  RUNTIME_VERSIONS,
  RunnerValidationError,
  type RunEvent,
  type RunOutcome,
  type RunRequest,
  type RuntimeFile,
  type RuntimeLanguage,
} from '../protocol.js'
import {
  createStdinBridge,
  RunStoppedError,
  type StdinBridge,
} from '../stdin.js'
import { cleanPythonTraceback, locateError, PYTHON_PROJECT_ROOT } from '../traceback.js'

export const WORKER_LANGUAGE: RuntimeLanguage = 'python'
export const WORKER_RUNTIME_VERSION = RUNTIME_VERSIONS.pyodide

const UNEXPECTED_HARNESS_VALUE_MESSAGE = 'The check harness returned an unexpected value.'
const INPUT_UNSUPPORTED_MESSAGE = "This browser can't ask for input."

const pyodideCache = new Map<string, Promise<PyodideInterface>>()
const pyodideCacheKeys = new WeakMap<PyodideInterface, Set<string>>()
const brokenPyodideInstances = new WeakSet<PyodideInterface>()

// Serialize Pyodide boots so overlapping loads can never capture or leave behind each other's
// `globalThis.fetch` override.
let pythonBootTail: Promise<void> = Promise.resolve()

function acquirePythonBootLock(): Promise<() => void> {
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const prev = pythonBootTail
  pythonBootTail = prev.then(() => next)
  return prev.then(() => release)
}

function registerPyodideInstance(cacheKey: string, py: PyodideInterface): void {
  let keys = pyodideCacheKeys.get(py)
  if (!keys) {
    keys = new Set<string>()
    pyodideCacheKeys.set(py, keys)
  }
  keys.add(cacheKey)
}

function evictPyodideInstance(py: PyodideInterface): void {
  brokenPyodideInstances.add(py)
  const keys = pyodideCacheKeys.get(py)
  if (keys) {
    for (const key of keys) {
      pyodideCache.delete(key)
    }
    keys.clear()
  }
}

class FatalPythonInterpreterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FatalPythonInterpreterError'
  }
}

function formatUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message)
  }
  return String(error)
}

function hasPyodideFatalFlag(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'pyodide_fatal_error' in error &&
      (error as { pyodide_fatal_error?: unknown }).pyodide_fatal_error === true,
  )
}

const ESCAPED_REJECTION_SETTLE_MS = 250

function isInterpreterHealthy(py: PyodideInterface): boolean {
  try {
    return py.runPython('type(1) is int') === true
  } catch {
    return false
  }
}

function classifyEscapedRejection(py: PyodideInterface, reason: unknown): unknown {
  if (hasPyodideFatalFlag(reason)) {
    return new FatalPythonInterpreterError(
      formatUnknownError(reason) || 'Fatal Python interpreter error.',
    )
  }
  const msg = formatUnknownError(reason)
  if (
    isPythonException(reason) &&
    !msg.includes('Error in sys.excepthook') &&
    isInterpreterHealthy(py)
  ) {
    // Normal PythonError (for example `sys.exit()` inside `asyncio.run()` or a task) escaped
    // Pyodide's webloop while the interpreter stayed intact: report as program_error and keep it.
    return reason
  }
  return new FatalPythonInterpreterError(msg || 'Fatal Python interpreter error.')
}

/**
 * Races an async Pyodide call against fatal interpreter rejections/errors that
 * escape Emscripten/webloop as unhandled rejections.
 * - Rejections carrying `pyodide_fatal_error: true` (for example deeply nested `repr()`
 *   exhausting the WASM C stack) fail immediately as fatal interpreter crashes.
 * - Other escaped rejections give `runPythonAsync` a short window to settle normally
 *   (so `sys.exit()` inside `asyncio.run()` or a task is reported as `program_error`
 *   while keeping the interpreter intact, whereas `builtins.__dict__.clear()` is
 *   detected as fatal and evicts the interpreter).
 */
async function raceWithFatalPythonRejection<T>(
  py: PyodideInterface,
  work: Promise<T>,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    let hasPendingEscaped = false
    let pendingEscapedReason: unknown = null

    const clearTimer = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
    }
    const finishResolve = (value: T) => {
      if (settled) return
      settled = true
      clearTimer()
      cleanup()
      resolve(value)
    }
    const finishReject = (error: unknown) => {
      if (settled) return
      settled = true
      clearTimer()
      cleanup()
      reject(error)
    }

    const handleEscaped = (reason: unknown) => {
      if (settled) return
      if (hasPyodideFatalFlag(reason)) {
        finishReject(
          new FatalPythonInterpreterError(
            formatUnknownError(reason) || 'Fatal Python interpreter error.',
          ),
        )
        return
      }
      if (!hasPendingEscaped) {
        hasPendingEscaped = true
        pendingEscapedReason = reason
        settleTimer = setTimeout(() => {
          finishReject(classifyEscapedRejection(py, pendingEscapedReason))
        }, ESCAPED_REJECTION_SETTLE_MS)
      }
    }

    const onBrowserRejection = (event: Event) => {
      const rejEvent = event as PromiseRejectionEvent
      rejEvent.preventDefault?.()
      handleEscaped(rejEvent.reason)
    }
    const onBrowserError = (event: Event) => {
      const errEvent = event as ErrorEvent
      errEvent.preventDefault?.()
      handleEscaped(errEvent.error ?? errEvent.message)
    }

    const maybeProcess = (
      globalThis as {
        process?: {
          on?: (ev: string, fn: (reason: unknown) => void) => void
          off?: (ev: string, fn: (reason: unknown) => void) => void
        }
      }
    ).process
    const onNodeRejection = (reason: unknown) => {
      handleEscaped(reason)
    }

    const hasEventTarget = typeof globalThis.addEventListener === 'function'
    if (hasEventTarget) {
      globalThis.addEventListener('unhandledrejection', onBrowserRejection)
      globalThis.addEventListener('error', onBrowserError)
    }
    if (typeof maybeProcess?.on === 'function') {
      maybeProcess.on('unhandledRejection', onNodeRejection)
    }

    const cleanup = () => {
      if (hasEventTarget && typeof globalThis.removeEventListener === 'function') {
        globalThis.removeEventListener('unhandledrejection', onBrowserRejection)
        globalThis.removeEventListener('error', onBrowserError)
      }
      if (typeof maybeProcess?.off === 'function') {
        maybeProcess.off('unhandledRejection', onNodeRejection)
      }
    }

    work.then(
      (value) => {
        if (hasPendingEscaped) {
          finishReject(classifyEscapedRejection(py, pendingEscapedReason))
          return
        }
        finishResolve(value)
      },
      (error) => {
        finishReject(error)
      },
    )
  })
}

function isPythonException(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if (error instanceof FatalPythonInterpreterError || hasPyodideFatalFlag(error)) return false
  return 'type' in error || (error as { name?: unknown }).name === 'PythonError'
}

function createOutputLimitErrnoError(): Error & { code: string } {
  return Object.assign(new Error('Output limit reached'), { code: 'EFBIG' })
}

function resolveRequestHref(input: RequestInfo | URL): string {
  const raw =
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  try {
    return new URL(raw, globalThis.location?.href).href
  } catch {
    return raw
  }
}

export interface PythonLoadOptions {
  indexURL: string
  /** Optional pre-fetched `pyodide.asm.wasm` bytes + pinned integrity (verified before instantiating unless `preverified: true`). */
  wasmBytes?: BinarySource
  wasmIntegrity?: string
  wasm?: BinaryAsset
  /** Optional pre-fetched `python_stdlib.zip` bytes + pinned integrity (verified before instantiating unless `preverified: true`). */
  stdlibBytes?: BinarySource
  stdlibIntegrity?: string
  stdlib?: BinaryAsset
  /**
   * Set to `true` ONLY when the host frame document already verified the supplied bytes against
   * `sha512` integrity digests (for example via `crypto.subtle`) before passing them into a
   * worker. Ignored on any fetch path where the loader downloads bytes itself.
   */
  preverified?: boolean
  /** Called once Pyodide has finished booting. */
  onReady?: () => void
}

export interface PythonRunContext {
  post(event: RunEvent): void
  onInputBridge?(bridge: StdinBridge): void
}

export interface PythonCheckValue {
  status: string
  message: string
}

export interface PythonHarnessOptions {
  source: string
  check: { code: string; readsError: boolean }
  stdinLines: string[]
  /** Called once the runtime is ready to execute learner code so the host can start the check timer. */
  onReady?: () => void
}

export interface PythonHarnessResult {
  value: PythonCheckValue | null
  stdout: string
  stderr: string
  outcome: RunOutcome | 'timeout'
}

interface DestroyableProxy {
  destroy(): void
}

function isDestroyable(value: unknown): value is DestroyableProxy {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    'destroy' in value &&
    typeof (value as { destroy?: unknown }).destroy === 'function'
  )
}

function destroySafe(value: unknown): void {
  if (isDestroyable(value)) {
    try {
      value.destroy()
    } catch {
      // Already destroyed proxy.
    }
  }
}

function deleteGlobalSafe(pyodide: PyodideInterface, key: string): void {
  try {
    if (pyodide.globals.has(key)) {
      pyodide.globals.delete(key)
    }
  } catch {
    // Already removed.
  }
}

function normalizeIndexURL(url: string): string {
  return url.endsWith('/') ? url : `${url}/`
}

async function fetchAndVerifyAsset(
  fetchFn: typeof fetch,
  url: string,
  integrity: string,
  label: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetchFn.call(globalThis, url, { credentials: 'omit' })
  if (!response.ok) {
    throw new Error(`Could not load ${label} (HTTP ${response.status}).`)
  }
  const buffer = await response.arrayBuffer()
  return verifyBinaryIntegrity(buffer, integrity, label)
}

/**
 * Loads Pyodide from an explicit `indexURL` with `jsglobals: Object.create(null)`
 * so learner Python code cannot reach worker globals.
 *
 * - When the host supplies `pyodide.asm.wasm` and/or `python_stdlib.zip` bytes alongside
 *   their pinned integrity digests, verifies every digest BEFORE consulting the cache or
 *   instantiating Pyodide (refusing on mismatch) unless `preverified: true` is passed with
 *   a `sha512` digest, and serves the bytes through the fetch override with no `blob:` URL.
 * - When a digest is supplied without bytes, fetches the file, verifies its digest first,
 *   and feeds the verified bytes through the same fetch override. Nothing unverified is
 *   ever cached.
 * - Serializes boots so overlapping loads can never corrupt or leak `globalThis.fetch`.
 * - Fails the load if verified bytes were not consumed by Pyodide during boot.
 */
export async function loadPythonRuntime(options: PythonLoadOptions): Promise<PyodideInterface> {
  const { indexURL } = options
  if (!indexURL) {
    throw new RunnerValidationError('Python runtime requires an explicit indexURL.')
  }

  const wasmBytes = options.wasm?.bytes ?? options.wasmBytes
  const wasmIntegrity = options.wasm?.integrity ?? options.wasmIntegrity
  const wasmPreverified = (options.wasm?.preverified ?? options.preverified) === true
  const stdlibBytes = options.stdlib?.bytes ?? options.stdlibBytes
  const stdlibIntegrity = options.stdlib?.integrity ?? options.stdlibIntegrity
  const stdlibPreverified = (options.stdlib?.preverified ?? options.preverified) === true

  // Always verify caller-provided bytes BEFORE consulting any cache or instantiating,
  // unless the caller explicitly declares `preverified: true` with a sha512 digest.
  let verifiedWasm: Uint8Array<ArrayBuffer> | null = null
  if (wasmBytes !== undefined) {
    if (!wasmIntegrity) {
      throw new RunnerValidationError('Python wasmBytes require a pinned integrity digest.')
    }
    if (wasmPreverified) {
      assertValidSha512IntegrityFormat(wasmIntegrity)
      verifiedWasm = cloneBinarySource(wasmBytes)
    } else {
      verifiedWasm = await verifyBinaryIntegrity(wasmBytes, wasmIntegrity, 'pyodide.asm.wasm')
    }
  }

  let verifiedStdlib: Uint8Array<ArrayBuffer> | null = null
  if (stdlibBytes !== undefined) {
    if (!stdlibIntegrity) {
      throw new RunnerValidationError('Python stdlibBytes require a pinned integrity digest.')
    }
    if (stdlibPreverified) {
      assertValidSha512IntegrityFormat(stdlibIntegrity)
      verifiedStdlib = cloneBinarySource(stdlibBytes)
    } else {
      verifiedStdlib = await verifyBinaryIntegrity(stdlibBytes, stdlibIntegrity, 'python_stdlib.zip')
    }
  }

  const normalizedUrl = normalizeIndexURL(indexURL)
  // Resolve asset URLs BEFORE acquiring the boot lock or mutating the cache so an invalid
  // or root-relative `indexURL` fails fast and can never deadlock subsequent loads.
  const wasmTargetUrl = new URL('pyodide.asm.wasm', normalizedUrl).href
  const stdlibTargetUrl = new URL('python_stdlib.zip', normalizedUrl).href

  const wasmCacheTag =
    wasmBytes !== undefined
      ? `${wasmPreverified ? 'preverified:' : ''}bytes:${wasmIntegrity ?? ''}`
      : `url:${wasmIntegrity ?? ''}`
  const stdlibCacheTag =
    stdlibBytes !== undefined
      ? `${stdlibPreverified ? 'preverified:' : ''}bytes:${stdlibIntegrity ?? ''}`
      : `url:${stdlibIntegrity ?? ''}`
  const cacheKey = `${normalizedUrl}|${wasmCacheTag}|${stdlibCacheTag}`
  const existing = pyodideCache.get(cacheKey)
  if (existing) {
    const py = await existing
    if (!brokenPyodideInstances.has(py)) {
      options.onReady?.()
      return py
    }
    pyodideCache.delete(cacheKey)
  }

  const bootPromise = (async () => {
    const releaseLock = await acquirePythonBootLock()
    const originalFetch = globalThis.fetch

    try {
      // If a digest was given without pre-fetched bytes, fetch and verify BEFORE instantiating
      // or serving anything to Pyodide so nothing unverified can ever be cached.
      let activeWasm = verifiedWasm
      if (!activeWasm && wasmIntegrity) {
        activeWasm = await fetchAndVerifyAsset(
          originalFetch,
          wasmTargetUrl,
          wasmIntegrity,
          'pyodide.asm.wasm',
        )
      }

      let activeStdlib = verifiedStdlib
      if (!activeStdlib && stdlibIntegrity) {
        activeStdlib = await fetchAndVerifyAsset(
          originalFetch,
          stdlibTargetUrl,
          stdlibIntegrity,
          'python_stdlib.zip',
        )
      }

      let wasmConsumed = false
      let stdlibConsumed = false

      if (activeWasm || activeStdlib) {
        globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
          const href = resolveRequestHref(input)
          if (activeWasm && href === wasmTargetUrl) {
            wasmConsumed = true
            return Promise.resolve(
              new Response(activeWasm, {
                status: 200,
                headers: { 'Content-Type': 'application/wasm' },
              }),
            )
          }
          if (activeStdlib && href === stdlibTargetUrl) {
            stdlibConsumed = true
            return Promise.resolve(
              new Response(activeStdlib, {
                status: 200,
                headers: { 'Content-Type': 'application/zip' },
              }),
            )
          }
          return originalFetch.call(globalThis, input, init)
        }) as typeof fetch
      }

      const py = await loadPyodide({
        indexURL: normalizedUrl,
        packages: [],
        stdin: () => null,
        jsglobals: Object.create(null),
      })

      if (activeWasm && !wasmConsumed) {
        throw new Error('Pyodide boot did not consume the verified pyodide.asm.wasm bytes.')
      }
      if (activeStdlib && !stdlibConsumed) {
        throw new Error('Pyodide boot did not consume the verified python_stdlib.zip bytes.')
      }

      registerPyodideInstance(cacheKey, py)
      return py
    } finally {
      globalThis.fetch = originalFetch
      releaseLock()
    }
  })().catch((error) => {
    pyodideCache.delete(cacheKey)
    throw error
  })

  pyodideCache.set(cacheKey, bootPromise)
  const py = await bootPromise
  options.onReady?.()
  return py
}

export function resetPythonRuntimeCache(): void {
  pyodideCache.clear()
}

/**
 * Wipes the project root directory, clears `linecache` and all project modules
 * (including namespace packages via `__path__`) from `sys.modules`, invalidates
 * import caches, resets `sys.path`/`cwd`/`sys.argv`, and writes every staged file.
 */
export function stagePythonProject(
  pyodide: PyodideInterface,
  files: readonly RuntimeFile[],
  entryPath: string,
  projectRoot = PYTHON_PROJECT_ROOT,
): { entryPath: string; entryFile: string; entryDir: string; stagedPaths: string[]; entrySource: string } {
  const { entryPath: safeEntry, files: staged } = stageProjectFiles(files, entryPath)
  const entryFile = `${projectRoot}/${safeEntry}`
  const entryDirRel = parentDirectory(safeEntry)
  const entryDir = entryDirRel ? `${projectRoot}/${entryDirRel}` : projectRoot

  pyodide.runPython(`
import importlib, linecache, os, shutil, sys
_hafa_project_root = ${JSON.stringify(projectRoot)}
_hafa_entry_file = ${JSON.stringify(entryFile)}
_hafa_entry_dir = ${JSON.stringify(entryDir)}
_hafa_root_prefix = _hafa_project_root + os.sep
os.chdir("/home/pyodide")
shutil.rmtree(_hafa_project_root, ignore_errors=True)
os.makedirs(_hafa_project_root, exist_ok=True)
linecache.clearcache()
for _hafa_mod_name, _hafa_mod in list(sys.modules.items()):
    _hafa_mod_file = getattr(_hafa_mod, "__file__", None)
    if _hafa_mod_file:
        _hafa_abs = os.path.abspath(_hafa_mod_file)
        if _hafa_abs == _hafa_project_root or _hafa_abs.startswith(_hafa_root_prefix):
            del sys.modules[_hafa_mod_name]
            continue
    _hafa_mod_path = getattr(_hafa_mod, "__path__", None)
    if _hafa_mod_path:
        try:
            if any(
                os.path.abspath(str(p)) == _hafa_project_root
                or os.path.abspath(str(p)).startswith(_hafa_root_prefix)
                for p in _hafa_mod_path
            ):
                del sys.modules[_hafa_mod_name]
        except Exception:
            pass
sys.path[:] = [
    p for p in sys.path
    if p not in (_hafa_entry_dir, _hafa_project_root) and not str(p).startswith(_hafa_root_prefix)
]
sys.path.insert(0, _hafa_entry_dir)
if _hafa_project_root != _hafa_entry_dir:
    sys.path.insert(0, _hafa_project_root)
os.chdir(_hafa_project_root)
sys.argv = [_hafa_entry_file]
del _hafa_project_root, _hafa_entry_file, _hafa_entry_dir, _hafa_root_prefix
`)

  const stagedPaths: string[] = []
  let entrySource = ''
  for (const file of staged) {
    const dir = parentDirectory(file.path)
    if (dir) pyodide.FS.mkdirTree(`${projectRoot}/${dir}`)
    pyodide.FS.writeFile(`${projectRoot}/${file.path}`, file.content)
    stagedPaths.push(file.path)
    if (file.path === safeEntry) {
      entrySource = file.content
    }
  }

  // Clear negative path_importer_cache entries and invalidate import caches AFTER files exist on disk.
  pyodide.runPython(`
import importlib, sys
_hafa_root = ${JSON.stringify(projectRoot)}
for _k in list(sys.path_importer_cache.keys()):
    if _k == _hafa_root or str(_k).startswith(_hafa_root + "/"):
        del sys.path_importer_cache[_k]
importlib.invalidate_caches()
del _hafa_root
`)

  return { entryPath: safeEntry, entryFile, entryDir, stagedPaths, entrySource }
}

function streamWriter(output: RunOutput, stream: 'stdout' | 'stderr') {
  const decoder = new TextDecoder()
  return {
    isatty: true,
    write: (buffer: Uint8Array) => {
      if (output.limited) {
        throw createOutputLimitErrnoError()
      }
      const accepted = output.write(stream, decoder.decode(buffer, { stream: true }))
      if (!accepted) {
        throw createOutputLimitErrnoError()
      }
      return buffer.length
    },
  }
}

function flushPythonStreams(pyodide: PyodideInterface): void {
  try {
    pyodide.runPython('import sys\nsys.stdout.flush()\nsys.stderr.flush()')
  } catch {
    // Closed or limited stream has nothing more to flush.
  }
}

/**
 * Runs a Python project in either interactive mode (JSPI `run_sync` for `input()`)
 * or oneshot mode (authored `stdin` read synchronously, raising `needs_input` when exhausted).
 * Emits `error{kind:'input_unsupported'}` in interactive mode without JSPI ONLY when
 * the program calls `input()`.
 *
 * Host contract: when `finished{outcome:'output_limit'}` is emitted, the host frame should
 * terminate the worker (learner code may catch `OSError` and continue looping).
 *
 * Interpreter reuse note: between runs on a reused Pyodide instance, `builtins`,
 * `sys.modules` keys, `sys.path`, `linecache`, and `/home/pyodide/project` are restored
 * and cleared, but in-place mutations to attributes of already-imported stdlib module
 * objects (for example `math.pi = 3`) persist inside that interpreter instance. Callers
 * requiring full process-level isolation should instantiate a fresh worker/interpreter per run.
 */
export async function runPython(
  py: PyodideInterface,
  req: RunRequest,
  ctx: PythonRunContext,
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

  if (req.language !== 'python') {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `runPython received language "${req.language}".`,
    })
    return
  }
  if (req.stdin !== undefined && req.stdin.length > MAX_STDIN_CHARS) {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `stdin exceeds ${MAX_STDIN_CHARS} characters.`,
    })
    return
  }
  if (brokenPyodideInstances.has(py)) {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'internal',
      message: 'Python interpreter failed in a previous run and must be reloaded.',
    })
    return
  }

  try {
    // Validate before touching Pyodide state.
    stageProjectFiles(req.files, req.entryPath)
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
  const output = createRunOutput(req.id, postEvent, {
    maxChars: req.limits.outputChars,
    onLimit: () => {
      postTerminal({
        type: 'finished',
        id: req.id,
        outcome: 'output_limit',
        exitCode: 1,
        stdout: output.stdout(),
        stderr: output.stderr(),
        durationMs: Math.round(performance.now() - startedAt),
      })
    },
  })

  let staged: ReturnType<typeof stagePythonProject> | null = null
  let fullTraceback: string | undefined
  let cleanedTraceback: string | undefined
  let location: { path: string; line: number } | undefined
  let outcome: RunOutcome = 'ok'
  let exitCode = 0
  let internalError: string | null = null
  let fatalInterpreterError = false
  let studentExecutionStarted = false

  let restoreSnapshot: unknown = null
  let inputBridge: StdinBridge | null = null
  let boundInput: unknown = null
  let makeInputHelper: unknown = null
  let pyAuthoredLines: unknown = null

  try {
    restoreSnapshot = py.runPython(`
def _hafa_make_run_snapshot():
    import builtins, linecache, sys
    ns = vars(builtins)
    saved_builtins = ns.copy()
    saved_streams = (sys.stdin, sys.__stdin__, sys.stdout, sys.stderr, sys.__stdout__, sys.__stderr__)
    saved_modules = sys.modules.copy()
    saved_path = sys.path.copy()
    def _restore():
        ns.clear()
        ns.update(saved_builtins)
        sys.stdin, sys.__stdin__, sys.stdout, sys.stderr, sys.__stdout__, sys.__stderr__ = saved_streams
        sys.path[:] = saved_path
        sys.modules.clear()
        sys.modules.update(saved_modules)
        linecache.clearcache()
    return _restore
_hafa_make_run_snapshot()
`)

    staged = stagePythonProject(py, req.files, req.entryPath)

    // Install fresh text wrappers over fd 1 and fd 2 so a prior close() never breaks streams.
    py.runPython(`
import sys
sys.stdout = sys.__stdout__ = open(1, "w", encoding="utf-8", buffering=1, closefd=False)
sys.stderr = sys.__stderr__ = open(2, "w", encoding="utf-8", buffering=1, closefd=False)
`)
    py.setStdout(streamWriter(output, 'stdout'))
    py.setStderr(streamWriter(output, 'stderr'))
    py.setStdin({ stdin: () => null })

    if (req.mode === 'oneshot') {
      const normalizedAuthoredStdin = (req.stdin ?? '').replace(/\r\n/g, '\n')
      makeInputHelper = py.runPython(`
class _HafaNeedsInput(BaseException):
    pass

def _hafa_make_oneshot_input(raw_stdin):
    import io, sys
    stream = io.StringIO(raw_stdin)
    sys.stdin = sys.__stdin__ = stream
    def _input(prompt=""):
        if prompt:
            sys.stdout.write(str(prompt))
            sys.stdout.flush()
        line = sys.stdin.readline()
        if line == "":
            raise _HafaNeedsInput("Needs input")
        if line.endswith("\\n"):
            return line[:-1]
        return line
    return _input
_hafa_make_oneshot_input
`)
      boundInput = (makeInputHelper as (raw: string) => unknown)(normalizedAuthoredStdin)
    } else {
      inputBridge = createStdinBridge((prompt) => {
        if (terminalPosted || output.limited) {
          inputBridge?.abort(createOutputLimitErrnoError())
          return
        }
        output.flush()
        postEvent({
          type: 'input_request',
          id: req.id,
          prompt: prompt.slice(0, MAX_PROMPT_CHARS),
        })
      })
      ctx.onInputBridge?.(inputBridge)

      makeInputHelper = py.runPython(`
class _HafaInputUnsupported(BaseException):
    pass

class _HafaOutputLimit(BaseException):
    pass

def _hafa_make_interactive_input(readline_fn, write_prompt_fn):
    import sys
    from pyodide.ffi import can_run_sync, run_sync
    def _input(prompt=""):
        if not can_run_sync():
            raise _HafaInputUnsupported(${JSON.stringify(INPUT_UNSUPPORTED_MESSAGE)})
        sys.stdout.flush()
        prompt_text = str(prompt) if prompt else ""
        if prompt_text:
            if not write_prompt_fn(prompt_text):
                raise _HafaOutputLimit("Output limit reached")
        return run_sync(readline_fn(prompt_text))
    return _input
_hafa_make_interactive_input
`)
      const activeBridge = inputBridge
      boundInput = (
        makeInputHelper as (
          read: (prompt: string) => Promise<string>,
          writePrompt: (prompt: string) => boolean,
        ) => unknown
      )(
        (prompt: string) => {
          if (terminalPosted || output.limited) {
            return Promise.reject(createOutputLimitErrnoError())
          }
          return activeBridge.read(prompt)
        },
        (prompt: string) => {
          if (output.limited) return false
          return output.write('stdout', prompt)
        },
      )
    }

    py.globals.set('__hafa_bound_input__', boundInput)
    py.runPython(`
import builtins
builtins.input = __hafa_bound_input__
del __hafa_bound_input__
`)

    postEvent({ type: 'ready', id: req.id, runtime: 'python', bootId })
    postEvent({ type: 'started', id: req.id, bootId })

    studentExecutionStarted = true
    const runResult = await raceWithFatalPythonRejection(
      py,
      py.runPythonAsync(`
import runpy
try:
    runpy.run_path(${JSON.stringify(staged.entryFile)}, run_name="__main__")
except SystemExit as _hafa_se:
    if _hafa_se.code is None or _hafa_se.code == 0:
        pass
    else:
        raise
`),
    )
    destroySafe(runResult)
    flushPythonStreams(py)

    if (output.limited) {
      outcome = 'output_limit'
      exitCode = 1
    } else if (inputBridge?.isAborted()) {
      // Stop was requested while running; preserve 'stopped' even if learner code caught the error.
      outcome = 'stopped'
      exitCode = 1
    }
  } catch (error) {
    const isFatal =
      error instanceof FatalPythonInterpreterError ||
      hasPyodideFatalFlag(error) ||
      !studentExecutionStarted ||
      !isPythonException(error)
    if (!isFatal) {
      flushPythonStreams(py)
    }
    const message = error instanceof Error ? error.message : String(error)
    const errorType =
      error && typeof error === 'object' && 'type' in error
        ? String((error as { type?: unknown }).type)
        : ''

    if (output.limited || errorType === '_HafaOutputLimit') {
      outcome = 'output_limit'
      exitCode = 1
    } else if (inputBridge?.isAborted() || error instanceof RunStoppedError) {
      outcome = 'stopped'
      exitCode = 1
    } else if (errorType === '_HafaInputUnsupported') {
      output.flush()
      postTerminal({
        type: 'error',
        id: req.id,
        kind: 'input_unsupported',
        message: INPUT_UNSUPPORTED_MESSAGE,
      })
    } else if (errorType === '_HafaNeedsInput') {
      outcome = 'needs_input'
      exitCode = 1
    } else if (isFatal) {
      // Fatal interpreter / WASM / staging error: drop the cached interpreter so future runs
      // reload a fresh instance instead of blaming learner code.
      fatalInterpreterError = true
      evictPyodideInstance(py)
      internalError = message || 'Python interpreter error.'
    } else {
      outcome = 'program_error'
      exitCode = 1
      const cleaned = cleanPythonTraceback(message)
      cleanedTraceback = cleaned.text
      if (cleaned.hiddenFrames > 0) {
        fullTraceback = message
      }
      location = staged ? locateError('python', cleaned.text, staged.stagedPaths) : undefined
      const stderrText = cleaned.text.endsWith('\n') ? cleaned.text : `${cleaned.text}\n`
      const remainingBudget = Math.max(0, req.limits.outputChars - output.totalChars)
      if (remainingBudget > 0) {
        output.write('stderr', stderrText.slice(0, remainingBudget))
      }
    }
  } finally {
    if (!fatalInterpreterError && !brokenPyodideInstances.has(py)) {
      destroySafe(pyAuthoredLines)
      destroySafe(boundInput)
      destroySafe(makeInputHelper)
      deleteGlobalSafe(py, '__hafa_bound_input__')
      deleteGlobalSafe(py, '_hafa_make_run_snapshot')
      deleteGlobalSafe(py, '_hafa_make_oneshot_input')
      deleteGlobalSafe(py, '_hafa_make_interactive_input')
      deleteGlobalSafe(py, '_HafaNeedsInput')
      deleteGlobalSafe(py, '_HafaInputUnsupported')
      deleteGlobalSafe(py, '_HafaOutputLimit')
      try {
        if (typeof restoreSnapshot === 'function') {
          ;(restoreSnapshot as () => void)()
        }
      } catch (restoreError) {
        evictPyodideInstance(py)
        if (internalError === null && !terminalPosted) {
          internalError =
            restoreError instanceof Error ? restoreError.message : String(restoreError)
        }
      } finally {
        destroySafe(restoreSnapshot)
      }
    }
    inputBridge?.abort()
    output.flush()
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
    exitCode,
    stdout: output.stdout(),
    stderr: output.stderr(),
    ...(cleanedTraceback ? { traceback: cleanedTraceback } : {}),
    ...(fullTraceback ? { fullTraceback } : {}),
    ...(location ? { location } : {}),
    durationMs: Math.round(performance.now() - startedAt),
  })
}

/**
 * Two-phase Python harness primitive.
 * Calls the harness's pinned entrypoints in exact order:
 * 1. `snapshot()` before staging
 * 2. stage project under `/home/pyodide/project`, then `prepare(project_root, entry_path, True, authored_lines)`
 * 3. `capture_flush()`
 * 4. `run_student(scope, source, path)` (`_HafaNeedsInput` -> `needs_input`; `SystemExit(0|None)` -> `ok`)
 * 5. `run_checks(scope, output, source, error, check_code, reads_error)` after `flush()`
 * 6. convert `run_checks` dict into plain JS `PythonCheckValue` of copied strings and destroy every PyProxy
 * 7. `restore()`, always, and only after step 6
 *
 * Interpreter reuse note: like `runPython`, in-place mutations to attributes of pre-loaded
 * stdlib module objects (e.g. `math.pi = 3`) carry over within a reused Pyodide instance
 * unless the caller creates a fresh worker/interpreter per run.
 */
export async function runPythonHarness(
  py: PyodideInterface,
  req: RunRequest,
  h: PythonHarnessOptions,
): Promise<PythonHarnessResult> {
  if (req.language !== 'python') {
    throw new RunnerValidationError(`runPythonHarness received language "${req.language}".`)
  }
  if (req.mode !== 'oneshot') {
    throw new RunnerValidationError('runPythonHarness requires oneshot mode.')
  }
  if (typeof h.source !== 'string' || !h.source.trim()) {
    throw new RunnerValidationError('Python harness source must be a non-empty string.')
  }
  if (brokenPyodideInstances.has(py)) {
    throw new Error('Python interpreter failed in a previous run and must be reloaded.')
  }

  // Validate project files before touching interpreter state.
  stageProjectFiles(req.files, req.entryPath)

  // Compile & load the harness module into an isolated namespace and capture tamper-proof
  // references to Python's real `isinstance`, `dict`, `str`, and `SystemExit` BEFORE learner code runs.
  const setupFactory = py.runPython(`
def _hafa_load_harness(harness_source):
    _isinstance = isinstance
    _dict = dict
    _str = str
    _SystemExit = SystemExit
    _dict_contains = dict.__contains__
    _dict_getitem = dict.__getitem__

    ns = {}
    exec(compile(harness_source, "<harness>", "exec"), ns)

    required = ("snapshot", "prepare", "capture_flush", "run_student", "run_checks")
    for name in required:
        if name not in ns:
            raise KeyError(f"Python harness is missing required entrypoint: {name}")

    _run_student = ns["run_student"]
    def _call_run_student(scope, source, path):
        try:
            _run_student(scope, source, path)
        except _SystemExit as exc:
            if exc.code is None or exc.code == 0:
                return
            raise

    def _extract_value(val):
        if not _isinstance(val, _dict):
            return None
        if not (_dict_contains(val, "status") and _dict_contains(val, "message")):
            return None
        status = _dict_getitem(val, "status")
        message = _dict_getitem(val, "message")
        if not (_isinstance(status, _str) and _isinstance(message, _str)):
            return None
        return (status, message)

    return (
        ns["snapshot"],
        ns["prepare"],
        ns["capture_flush"],
        _call_run_student,
        ns["run_checks"],
        _extract_value,
    )
_hafa_load_harness
`)

  let entrypointsTuple: unknown = null
  let snapshotFn: unknown = null
  let prepareFn: unknown = null
  let captureFlushFn: unknown = null
  let runStudentFn: unknown = null
  let runChecksFn: unknown = null
  let extractValueFn: unknown = null
  let restoreFn: unknown = null
  let scopeProxy: unknown = null
  let flushFn: unknown = null
  let rawCheckResult: unknown = null
  let extractedTuple: unknown = null

  let stdout = ''
  let stderr = ''
  let outcome: RunOutcome | 'timeout' = 'ok'
  let value: PythonCheckValue | null = null
  let checking = false
  let limited = false
  let remaining = Math.max(0, Math.floor(req.limits.outputChars))

  const makeCaptureStream = (channel: 'stdout' | 'stderr') => {
    const decoder = new TextDecoder()
    return {
      isatty: true,
      write(buffer: Uint8Array) {
        if (checking) return buffer.length
        if (limited) {
          throw createOutputLimitErrnoError()
        }
        const decoded = decoder.decode(buffer, { stream: true })
        if (!decoded) return buffer.length
        if (decoded.length > remaining) {
          const slice = decoded.slice(0, Math.max(0, remaining))
          if (channel === 'stdout') stdout += slice
          else stderr += slice
          remaining = 0
          limited = true
          throw createOutputLimitErrnoError()
        }
        remaining -= decoded.length
        if (channel === 'stdout') stdout += decoded
        else stderr += decoded
        return buffer.length
      },
    }
  }

  try {
    entrypointsTuple = (setupFactory as (src: string) => unknown)(h.source)
    destroySafe(setupFactory)
    deleteGlobalSafe(py, '_hafa_load_harness')

    const tuple = entrypointsTuple as { [index: number]: unknown }
    snapshotFn = tuple[0]
    prepareFn = tuple[1]
    captureFlushFn = tuple[2]
    runStudentFn = tuple[3]
    runChecksFn = tuple[4]
    extractValueFn = tuple[5]

    // 1. snapshot() BEFORE staging
    restoreFn = (snapshotFn as () => unknown)()

    // 2. Stage project files under /home/pyodide/project, then call prepare(...)
    const staged = stagePythonProject(py, req.files, req.entryPath)
    const pyLines = py.toPy(h.stdinLines)
    try {
      scopeProxy = (
        prepareFn as (
          projectRoot: string,
          entryPath: string,
          stagedFlag: boolean,
          authoredLines: unknown,
        ) => unknown
      )(PYTHON_PROJECT_ROOT, staged.entryFile, true, pyLines)
    } finally {
      destroySafe(pyLines)
    }

    // 3. capture_flush()
    flushFn = (captureFlushFn as () => unknown)()

    py.setStdout(makeCaptureStream('stdout'))
    py.setStderr(makeCaptureStream('stderr'))
    py.setStdin({ stdin: () => null })

    // Runtime is booted and prepared; signal ready before learner code starts.
    h.onReady?.()

    // 4. run_student(scope, source, path)
    let studentError: string | null = null
    let pendingDiag: string | null = null
    try {
      ;(runStudentFn as (scope: unknown, source: string, path: string) => void)(
        scopeProxy,
        staged.entrySource,
        staged.entryFile,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const errorType =
        error && typeof error === 'object' && 'type' in error
          ? String((error as { type?: unknown }).type)
          : ''
      if (limited) {
        outcome = 'output_limit'
      } else if (errorType === '_HafaNeedsInput') {
        outcome = 'needs_input'
      } else if (!isPythonException(error)) {
        evictPyodideInstance(py)
        throw error
      } else {
        outcome = 'program_error'
        const cleaned = cleanPythonTraceback(message)
        studentError = message.trimEnd().split('\n').at(-1) || 'Python error'
        pendingDiag = cleaned.hiddenFrames > 0 ? cleaned.text : studentError
      }
    }

    // Flush learner streams BEFORE allocating diagnostic stderr budget so buffered stdout
    // (for example `print("A" * 90, end="")` before an error) is never crowded out.
    try {
      ;(flushFn as () => void)()
    } catch {
      // Closed or limited stream.
    }

    if (limited) {
      outcome = 'output_limit'
    } else if (pendingDiag && remaining > 0) {
      const clipped = pendingDiag.slice(0, remaining)
      stderr += clipped
      remaining -= clipped.length
    }

    // 5. run_checks(scope, output, source, error, check_code, reads_error) after flush()
    if (outcome !== 'needs_input' && outcome !== 'output_limit') {
      checking = true
      let checkReturned = false
      try {
        rawCheckResult = (
          runChecksFn as (
            scope: unknown,
            out: string,
            src: string,
            err: string | undefined,
            checkCode: string,
            readsError: boolean,
          ) => unknown
        )(
          scopeProxy,
          stdout,
          staged.entrySource,
          studentError ?? undefined,
          h.check.code,
          h.check.readsError,
        )
        checkReturned = true
      } catch {
        // run_checks did not return normally -> value remains null
        checkReturned = false
      } finally {
        try {
          ;(flushFn as () => void)()
        } catch {
          // Closed stream.
        }
      }

      // 6. Convert dict to plain JS PythonCheckValue of two copied strings BEFORE teardown.
      if (checkReturned) {
        extractedTuple = (extractValueFn as (val: unknown) => unknown)(rawCheckResult)
        if (extractedTuple !== null && extractedTuple !== undefined) {
          const tupleProxy = extractedTuple as { [index: number]: unknown }
          const rawStatus = tupleProxy[0]
          const rawMessage = tupleProxy[1]
          if (typeof rawStatus === 'string' && typeof rawMessage === 'string') {
            // Explicitly copy strings into a plain JS object with no PyProxy references.
            value = {
              status: `${rawStatus}`,
              message: `${rawMessage}`,
            }
          } else {
            value = { status: 'error', message: UNEXPECTED_HARNESS_VALUE_MESSAGE }
          }
        } else {
          value = { status: 'error', message: UNEXPECTED_HARNESS_VALUE_MESSAGE }
        }
      }
    }
  } finally {
    // Step 6 completion: destroy EVERY PyProxy held BEFORE calling restore().
    destroySafe(extractedTuple)
    destroySafe(rawCheckResult)
    destroySafe(flushFn)
    destroySafe(scopeProxy)
    destroySafe(extractValueFn)
    destroySafe(runChecksFn)
    destroySafe(runStudentFn)
    destroySafe(captureFlushFn)
    destroySafe(prepareFn)
    destroySafe(snapshotFn)
    destroySafe(entrypointsTuple)
    destroySafe(setupFactory)
    deleteGlobalSafe(py, '_hafa_load_harness')

    // 7. restore(), always, and ONLY after step 6.
    try {
      if (typeof restoreFn === 'function') {
        ;(restoreFn as () => void)()
      }
    } catch {
      evictPyodideInstance(py)
    } finally {
      destroySafe(restoreFn)
    }
  }

  return {
    value,
    stdout,
    stderr,
    outcome,
  }
}
