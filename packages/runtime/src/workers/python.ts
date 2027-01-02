import { loadPyodide, type PyodideInterface } from 'pyodide'
import {
  verifyBinaryIntegrity,
  type BinaryAsset,
  type BinarySource,
} from '../integrity.js'
import { createRunOutput, type RunOutput } from '../limits.js'
import { parentDirectory, stageProjectFiles } from '../project-files.js'
import {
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
  splitAuthoredInputLines,
  type StdinBridge,
} from '../stdin.js'
import { cleanPythonTraceback, locateError, PYTHON_PROJECT_ROOT } from '../traceback.js'

export const WORKER_LANGUAGE: RuntimeLanguage = 'python'
export const WORKER_RUNTIME_VERSION = RUNTIME_VERSIONS.pyodide

const UNEXPECTED_HARNESS_VALUE_MESSAGE = 'The check harness returned an unexpected value.'
const INPUT_UNSUPPORTED_MESSAGE = "This browser can't ask for input."

const pyodideCache = new Map<string, Promise<PyodideInterface>>()

export interface PythonLoadOptions {
  indexURL: string
  /** Optional pre-fetched `pyodide.asm.wasm` bytes + pinned integrity (verified before instantiating). */
  wasmBytes?: BinarySource
  wasmIntegrity?: string
  wasm?: BinaryAsset
  /** Optional pre-fetched `python_stdlib.zip` bytes + pinned integrity (verified before instantiating). */
  stdlibBytes?: BinarySource
  stdlibIntegrity?: string
  stdlib?: BinaryAsset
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

/**
 * Loads Pyodide from an explicit `indexURL` with `jsglobals: Object.create(null)`
 * so learner Python code cannot reach worker globals.
 *
 * When the host supplies `pyodide.asm.wasm` and/or `python_stdlib.zip` bytes alongside
 * their pinned integrity digests, verifies every digest BEFORE instantiating Pyodide
 * (refusing on mismatch) and feeds the verified bytes directly without re-fetching them.
 * Falls back to the standard fetch path when no bytes are provided.
 */
export async function loadPythonRuntime(options: PythonLoadOptions): Promise<PyodideInterface> {
  const { indexURL } = options
  if (!indexURL) {
    throw new RunnerValidationError('Python runtime requires an explicit indexURL.')
  }

  const wasmBytes = options.wasm?.bytes ?? options.wasmBytes
  const wasmIntegrity = options.wasm?.integrity ?? options.wasmIntegrity
  const stdlibBytes = options.stdlib?.bytes ?? options.stdlibBytes
  const stdlibIntegrity = options.stdlib?.integrity ?? options.stdlibIntegrity

  // Always verify caller-provided bytes BEFORE consulting any cache or instantiating.
  let verifiedWasm: Uint8Array<ArrayBuffer> | null = null
  if (wasmBytes !== undefined) {
    if (!wasmIntegrity) {
      throw new RunnerValidationError('Python wasmBytes require a pinned integrity digest.')
    }
    verifiedWasm = await verifyBinaryIntegrity(wasmBytes, wasmIntegrity, 'pyodide.asm.wasm')
  }

  let verifiedStdlib: Uint8Array<ArrayBuffer> | null = null
  if (stdlibBytes !== undefined) {
    if (!stdlibIntegrity) {
      throw new RunnerValidationError('Python stdlibBytes require a pinned integrity digest.')
    }
    verifiedStdlib = await verifyBinaryIntegrity(stdlibBytes, stdlibIntegrity, 'python_stdlib.zip')
  }

  const normalizedUrl = normalizeIndexURL(indexURL)
  const cacheKey = `${normalizedUrl}|${wasmIntegrity ?? ''}|${stdlibIntegrity ?? ''}`
  const existing = pyodideCache.get(cacheKey)
  if (existing) {
    const py = await existing
    options.onReady?.()
    return py
  }

  const bootPromise = (async () => {
    const wasmTargetUrl = new URL('pyodide.asm.wasm', normalizedUrl).href
    const stdlibTargetUrl = new URL('python_stdlib.zip', normalizedUrl).href
    let stdlibBlobUrl: string | undefined
    const originalFetch = globalThis.fetch

    try {
      if (verifiedStdlib) {
        stdlibBlobUrl = URL.createObjectURL(
          new Blob([verifiedStdlib], { type: 'application/zip' }),
        )
      }

      if (verifiedWasm || verifiedStdlib) {
        globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
          const href =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url
          if (verifiedWasm && href === wasmTargetUrl) {
            return Promise.resolve(
              new Response(verifiedWasm, {
                status: 200,
                headers: { 'Content-Type': 'application/wasm' },
              }),
            )
          }
          if (verifiedStdlib && href === stdlibTargetUrl) {
            return Promise.resolve(
              new Response(verifiedStdlib, {
                status: 200,
                headers: { 'Content-Type': 'application/zip' },
              }),
            )
          }
          return originalFetch.call(globalThis, input, init)
        }) as typeof fetch
      }

      return await loadPyodide({
        indexURL: normalizedUrl,
        ...(stdlibBlobUrl ? { stdLibURL: stdlibBlobUrl } : {}),
        packages: [],
        stdin: () => null,
        jsglobals: Object.create(null),
      })
    } finally {
      if (globalThis.fetch !== originalFetch) {
        globalThis.fetch = originalFetch
      }
      if (stdlibBlobUrl) {
        URL.revokeObjectURL(stdlibBlobUrl)
      }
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
      output.write(stream, decoder.decode(buffer, { stream: true }))
      return buffer.length
    },
  }
}

function flushPythonStreams(pyodide: PyodideInterface): void {
  try {
    pyodide.runPython('import sys\nsys.stdout.flush()\nsys.stderr.flush()')
  } catch {
    // Closed stream has nothing more to flush.
  }
}

/**
 * Runs a Python project in either interactive mode (JSPI `run_sync` for `input()`)
 * or oneshot mode (authored `stdin` read synchronously, raising `needs_input` when exhausted).
 * Emits `error{kind:'input_unsupported'}` in interactive mode without JSPI ONLY when
 * the program calls `input()`.
 */
export async function runPython(
  py: PyodideInterface,
  req: RunRequest,
  ctx: PythonRunContext,
): Promise<void> {
  if (req.language !== 'python') {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `runPython received language "${req.language}".`,
    })
    return
  }
  if (req.stdin !== undefined && req.stdin.length > MAX_STDIN_CHARS) {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `stdin exceeds ${MAX_STDIN_CHARS} characters.`,
    })
    return
  }

  let staged: ReturnType<typeof stagePythonProject>
  try {
    // Validate before touching Pyodide state.
    stageProjectFiles(req.files, req.entryPath)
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
  let fullTraceback: string | undefined
  let cleanedTraceback: string | undefined
  let location: { path: string; line: number } | undefined
  let outcome: RunOutcome = 'ok'
  let emittedTerminalError = false

  // Snapshot interpreter state before staging so consecutive runs never leak state.
  const restoreSnapshot = py.runPython(`
def _hafa_make_run_snapshot():
    import builtins, linecache, sys
    ns = vars(builtins)
    saved_builtins = ns.copy()
    saved_streams = (sys.stdout, sys.stderr, sys.__stdout__, sys.__stderr__)
    saved_modules = sys.modules.copy()
    saved_path = sys.path.copy()
    def _restore():
        ns.clear()
        ns.update(saved_builtins)
        sys.stdout, sys.stderr, sys.__stdout__, sys.__stderr__ = saved_streams
        sys.path[:] = saved_path
        sys.modules.clear()
        sys.modules.update(saved_modules)
        linecache.clearcache()
    return _restore
_hafa_make_run_snapshot()
`)

  let inputBridge: StdinBridge | null = null
  let boundInput: unknown = null
  let makeInputHelper: unknown = null
  let pyAuthoredLines: unknown = null

  try {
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
      const authoredLines = splitAuthoredInputLines(req.stdin)
      pyAuthoredLines = py.toPy(authoredLines)
      makeInputHelper = py.runPython(`
def _hafa_make_oneshot_input(lines):
    import sys
    class _HafaNeedsInput(BaseException):
        pass
    queue = list(lines)
    def _input(prompt=""):
        if prompt:
            sys.stdout.write(str(prompt))
            sys.stdout.flush()
        if not queue:
            raise _HafaNeedsInput("Needs input")
        return str(queue.pop(0))
    return _input
_hafa_make_oneshot_input
`)
      boundInput = (makeInputHelper as (lines: unknown) => unknown)(pyAuthoredLines)
    } else {
      inputBridge = createStdinBridge((prompt) => {
        output.flush()
        ctx.post({ type: 'input_request', id: req.id, prompt })
      })
      ctx.onInputBridge?.(inputBridge)

      makeInputHelper = py.runPython(`
def _hafa_make_interactive_input(readline_fn, write_prompt_fn):
    import sys
    from pyodide.ffi import can_run_sync, run_sync
    class _HafaInputUnsupported(BaseException):
        pass
    def _input(prompt=""):
        if not can_run_sync():
            raise _HafaInputUnsupported(${JSON.stringify(INPUT_UNSUPPORTED_MESSAGE)})
        sys.stdout.flush()
        prompt_text = str(prompt) if prompt else ""
        if prompt_text:
            write_prompt_fn(prompt_text)
        return run_sync(readline_fn(prompt_text))
    return _input
_hafa_make_interactive_input
`)
      const activeBridge = inputBridge
      boundInput = (
        makeInputHelper as (
          read: (prompt: string) => Promise<string>,
          writePrompt: (prompt: string) => void,
        ) => unknown
      )(
        (prompt: string) => activeBridge.read(prompt),
        (prompt: string) => {
          if (prompt) output.write('stdout', prompt)
        },
      )
    }

    py.globals.set('__hafa_bound_input__', boundInput)
    py.runPython(`
import builtins
builtins.input = __hafa_bound_input__
del __hafa_bound_input__
`)

    ctx.post({ type: 'ready', id: req.id, bootId })
    ctx.post({ type: 'started', id: req.id, bootId })

    const runResult = await py.runPythonAsync(`
import runpy
runpy.run_path(${JSON.stringify(staged.entryFile)}, run_name="__main__")
`)
    destroySafe(runResult)
    flushPythonStreams(py)

    if (output.limited) {
      outcome = 'output_limit'
    }
  } catch (error) {
    flushPythonStreams(py)
    const message = error instanceof Error ? error.message : String(error)
    const errorType =
      error && typeof error === 'object' && 'type' in error
        ? String((error as { type?: unknown }).type)
        : ''

    if (inputBridge?.isAborted() || error instanceof RunStoppedError || message.includes('RunStoppedError')) {
      outcome = 'stopped'
    } else if (errorType === '_HafaInputUnsupported' || message.includes('_HafaInputUnsupported')) {
      output.flush()
      ctx.post({
        type: 'error',
        id: req.id,
        kind: 'input_unsupported',
        message: INPUT_UNSUPPORTED_MESSAGE,
      })
      emittedTerminalError = true
    } else if (errorType === '_HafaNeedsInput' || message.includes('_HafaNeedsInput')) {
      outcome = 'needs_input'
    } else if (output.limited) {
      outcome = 'output_limit'
    } else {
      outcome = 'program_error'
      const cleaned = cleanPythonTraceback(message)
      cleanedTraceback = cleaned.text
      if (cleaned.hiddenFrames > 0) {
        fullTraceback = message
      }
      location = locateError('python', cleaned.text, staged!.stagedPaths)
      const stderrText = cleaned.text.endsWith('\n') ? cleaned.text : `${cleaned.text}\n`
      output.write('stderr', stderrText)
    }
  } finally {
    destroySafe(pyAuthoredLines)
    destroySafe(boundInput)
    destroySafe(makeInputHelper)
    deleteGlobalSafe(py, '__hafa_bound_input__')
    deleteGlobalSafe(py, '_hafa_make_run_snapshot')
    deleteGlobalSafe(py, '_hafa_make_oneshot_input')
    deleteGlobalSafe(py, '_hafa_make_interactive_input')
    try {
      if (typeof restoreSnapshot === 'function') {
        ;(restoreSnapshot as () => void)()
      }
    } finally {
      destroySafe(restoreSnapshot)
    }
    inputBridge?.abort()
    output.flush()
  }

  if (emittedTerminalError) return

  ctx.post({
    type: 'finished',
    id: req.id,
    outcome,
    exitCode: outcome === 'ok' ? 0 : 1,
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
 * 4. `run_student(scope, source, path)` (`_HafaNeedsInput` -> `needs_input`)
 * 5. `run_checks(scope, output, source, error, check_code, reads_error)` after `flush()`
 * 6. convert `run_checks` dict into plain JS `PythonCheckValue` of copied strings and destroy every PyProxy
 * 7. `restore()`, always, and only after step 6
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

  // Validate project files before touching interpreter state.
  stageProjectFiles(req.files, req.entryPath)

  // Compile & load the harness module into an isolated namespace and capture tamper-proof
  // references to Python's real `isinstance`, `dict`, `str`, and `BaseException` BEFORE learner code runs.
  const setupFactory = py.runPython(`
def _hafa_load_harness(harness_source):
    _isinstance = isinstance
    _dict = dict
    _str = str
    _dict_contains = dict.__contains__
    _dict_getitem = dict.__getitem__

    ns = {}
    exec(compile(harness_source, "<harness>", "exec"), ns)

    required = ("snapshot", "prepare", "capture_flush", "run_student", "run_checks")
    for name in required:
        if name not in ns:
            raise KeyError(f"Python harness is missing required entrypoint: {name}")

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
        ns["run_student"],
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
        if (limited || checking) return buffer.length
        const decoded = decoder.decode(buffer, { stream: true })
        if (!decoded) return buffer.length
        if (decoded.length > remaining) {
          const slice = decoded.slice(0, Math.max(0, remaining))
          if (channel === 'stdout') stdout += slice
          else stderr += slice
          remaining = 0
          limited = true
          return buffer.length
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

    const tupleObj = entrypointsTuple as { toJs?: never; get?: (i: number) => unknown } & Record<number, unknown>
    // Extract each callable proxy from the returned Python tuple.
    snapshotFn = (entrypointsTuple as Iterable<unknown> & { [index: number]: unknown })[0]
    prepareFn = (entrypointsTuple as { [index: number]: unknown })[1]
    captureFlushFn = (entrypointsTuple as { [index: number]: unknown })[2]
    runStudentFn = (entrypointsTuple as { [index: number]: unknown })[3]
    runChecksFn = (entrypointsTuple as { [index: number]: unknown })[4]
    extractValueFn = (entrypointsTuple as { [index: number]: unknown })[5]
    void tupleObj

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
      if (errorType === '_HafaNeedsInput' || message.includes('_HafaNeedsInput')) {
        outcome = 'needs_input'
      } else {
        outcome = 'program_error'
        const cleaned = cleanPythonTraceback(message)
        studentError = message.trimEnd().split('\n').at(-1) || 'Python error'
        stderr += cleaned.hiddenFrames > 0 ? cleaned.text : studentError
      }
    }

    // Flush student streams before checks run.
    try {
      ;(flushFn as () => void)()
    } catch {
      // Closed stream.
    }

    if (limited) {
      outcome = 'output_limit'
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
