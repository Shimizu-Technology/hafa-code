import {
  loadPythonRuntime,
  resetPythonRuntimeCache,
  runPython,
  runPythonHarness,
  WORKER_LANGUAGE,
  WORKER_RUNTIME_VERSION,
} from '@hafa-runtime/workers/python'

const MINIMAL_PYTHON_HARNESS = `
import ast, builtins, linecache, os, shutil, sys, types

class _HafaNeedsInput(BaseException):
    pass

_real_isinstance = isinstance
_real_exec = exec
_real_compile = compile
_real_str = str
_real_vars = vars
_real_open = open
_real_list = list
_real_len = len
_real_dict = dict
_real_int = int
_real_bool = bool
_real_AssertionError = AssertionError
_real_Exception = Exception

def snapshot():
    namespace = _real_vars(builtins)
    saved = namespace.copy()
    streams = sys.stdout, sys.stderr, sys.__stdout__, sys.__stderr__
    modules = sys.modules.copy()
    path = sys.path.copy()
    def restore():
        namespace.clear()
        namespace.update(saved)
        sys.stdout, sys.stderr, sys.__stdout__, sys.__stderr__ = streams
        sys.path[:] = path
        sys.modules.clear()
        sys.modules.update(modules)
    return restore

def prepare(project_root, entry_path, staged=False, authored_lines=None):
    sys.stdout = sys.__stdout__ = _real_open(1, "w", encoding="utf-8", buffering=1, closefd=False)
    sys.stderr = sys.__stderr__ = _real_open(2, "w", encoding="utf-8", buffering=1, closefd=False)
    queue = _real_list(authored_lines or [])
    def authored_input(prompt=""):
        if prompt:
            sys.stdout.write(_real_str(prompt))
            sys.stdout.flush()
        if not queue:
            raise _HafaNeedsInput("Needs input")
        return _real_str(queue.pop(0))
    builtins.input = authored_input
    main = types.ModuleType("__main__")
    sys.modules["__main__"] = main
    scope = _real_vars(main)
    scope.clear()
    scope.update(__name__="__main__", __file__=entry_path, __builtins__=_real_vars(builtins).copy())
    return scope

def capture_flush():
    streams = (sys.stdout, sys.stderr)
    def flush():
        for s in streams:
            try:
                s.flush()
            except (OSError, ValueError):
                pass
    return flush

def run_student(scope, source, path):
    _real_exec(_real_compile(source, path, "exec"), scope)

def run_checks(scope, output, source, error, check_code, reads_error):
    if error is not None and not reads_error:
        return {"status": "not_run", "message": "Not run: fix the error first"}
    check_ns = _real_dict(scope)
    check_ns["__builtins__"] = {
        "len": _real_len,
        "AssertionError": _real_AssertionError,
        "Exception": _real_Exception,
        "int": _real_int,
        "str": _real_str,
        "list": _real_list,
        "dict": _real_dict,
        "bool": _real_bool,
        "isinstance": _real_isinstance,
    }
    def assert_equal(expected, actual, message=None):
        if expected != actual:
            raise _real_AssertionError(message or f"Expected {expected!r}, got {actual!r}")
    def assert_output(expected):
        if output.rstrip("\\n") != expected.rstrip("\\n"):
            raise _real_AssertionError(f"Expected {expected!r}, got {output!r}")
    check_ns.update(
        output=output,
        source=source,
        error=error,
        assert_equal=assert_equal,
        assert_output=assert_output,
    )
    try:
        _real_exec(_real_compile(check_code, "<check>", "exec"), check_ns)
    except _real_AssertionError as exc:
        return {"status": "fail", "message": _real_str(exc) or "Assertion failed."}
    return {"status": "pass", "message": "Passed"}
`

const bridges = new Map()

function getPy(indexURL) {
  return loadPythonRuntime({ indexURL })
}

self.onmessage = async (event) => {
  const msg = event.data
  if (msg.type === 'meta') {
    self.postMessage({ language: WORKER_LANGUAGE, version: WORKER_RUNTIME_VERSION })
    return
  }
  if (msg.type === 'stdin') {
    bridges.get(msg.id)?.write(msg.value)
    return
  }
  if (msg.type === 'stop') {
    bridges.get(msg.id)?.abort()
    return
  }
  if (msg.type === 'run') {
    try {
      const py = await getPy(msg.request.assets.indexURL)
      await runPython(py, msg.request, {
        post: (ev) => self.postMessage({ type: 'event', id: msg.request.id, event: ev }),
        onInputBridge: (bridge) => {
          bridges.set(msg.request.id, bridge)
        },
      })
    } catch (error) {
      self.postMessage({
        type: 'worker_error',
        id: msg.request.id,
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      bridges.delete(msg.request.id)
    }
    return
  }
  if (msg.type === 'boot_bad_then_good') {
    resetPythonRuntimeCache()
    let badError = null
    try {
      await loadPythonRuntime({ indexURL: msg.badIndexURL })
    } catch (error) {
      badError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    }
    try {
      const py = await loadPythonRuntime({ indexURL: msg.goodIndexURL })
      const events = []
      await runPython(
        py,
        {
          id: msg.id,
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'print("boot-recovered")' }],
          limits: { executionMs: 5000, startupMs: 120000, outputChars: 10000 },
          assets: {},
        },
        { post: (ev) => events.push(ev) },
      )
      self.postMessage({ type: 'boot_bad_then_good_result', id: msg.id, ok: true, badError, events })
    } catch (error) {
      self.postMessage({
        type: 'boot_bad_then_good_result',
        id: msg.id,
        ok: false,
        badError,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }
  if (msg.type === 'load_bytes') {
    try {
      if (msg.resetCache !== false) resetPythonRuntimeCache()
      let onReadyCount = 0
      const py = await loadPythonRuntime({
        indexURL: msg.indexURL,
        wasmBytes: msg.wasmBytes,
        wasmIntegrity: msg.wasmIntegrity,
        stdlibBytes: msg.stdlibBytes,
        stdlibIntegrity: msg.stdlibIntegrity,
        preverified: msg.preverified,
        onReady: () => {
          onReadyCount += 1
        },
      })
      const events = []
      await runPython(
        py,
        {
          id: msg.id,
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'print(1 + 41)' }],
          limits: { executionMs: 5000, startupMs: 120000, outputChars: 10000 },
          assets: {},
        },
        { post: (ev) => events.push(ev) },
      )
      self.postMessage({
        type: 'load_bytes_result',
        id: msg.id,
        ok: true,
        events,
        onReadyCount,
      })
    } catch (error) {
      self.postMessage({
        type: 'load_bytes_result',
        id: msg.id,
        ok: false,
        errorName: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }
  if (msg.type === 'load_url_with_integrity') {
    try {
      if (msg.resetCache !== false) resetPythonRuntimeCache()
      const py = await loadPythonRuntime({
        indexURL: msg.indexURL,
        wasmIntegrity: msg.wasmIntegrity,
        stdlibIntegrity: msg.stdlibIntegrity,
        preverified: msg.preverified,
      })
      const value = py.runPython('1 + 41')
      self.postMessage({ type: 'load_url_result', id: msg.id, ok: true, value })
    } catch (error) {
      self.postMessage({
        type: 'load_url_result',
        id: msg.id,
        ok: false,
        errorName: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }
  if (msg.type === 'harness') {
    try {
      const py = await getPy(msg.request.assets.indexURL)
      let readyFired = false
      const result = await runPythonHarness(py, msg.request, {
        source: msg.harnessSource ?? MINIMAL_PYTHON_HARNESS,
        check: msg.check,
        stdinLines: msg.stdinLines ?? [],
        onReady: () => {
          readyFired = true
        },
      })
      // Verify the returned value is a plain JS object (not a PyProxy) and remains readable after restore()
      // and even after running another Python snippet that clears globals.
      const isPlainValue =
        result.value === null
          ? true
          : Object.getPrototypeOf(result.value) === Object.prototype &&
            typeof result.value.status === 'string' &&
            typeof result.value.message === 'string' &&
            !('destroy' in result.value)
      py.runPython('import gc; gc.collect()')
      const afterHarness = msg.afterHarnessExpr
        ? py.runPython(msg.afterHarnessExpr)
        : null
      const readableAfterGc =
        result.value === null
          ? null
          : { status: result.value.status, message: result.value.message }
      self.postMessage({
        type: 'harness_result',
        id: msg.request.id,
        result,
        isPlainValue,
        readableAfterGc,
        afterHarness,
        readyFired,
      })
    } catch (error) {
      self.postMessage({
        type: 'worker_error',
        id: msg.request.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
