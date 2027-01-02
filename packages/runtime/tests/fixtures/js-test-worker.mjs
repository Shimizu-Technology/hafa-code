import { RunnerValidationError } from '@hafa-runtime/index'
import {
  loadQuickJs,
  resetQuickJsCache,
  runJavaScript,
  runJavaScriptHarness,
  WORKER_LANGUAGE,
  WORKER_RUNTIME_VERSION,
} from '@hafa-runtime/workers/javascript'

const MINIMAL_JS_HELPERS = `(() => {
  const freeze = Object.freeze, define = Object.defineProperty, apply = Reflect.apply;
  const stringIncludes = String.prototype.includes, isArray = Array.isArray;
  const toText = String, ErrorType = Error;
  const builtinNames = ['Object', 'Array', 'String', 'Number', 'Boolean', 'JSON', 'Math', 'Promise', 'console', 'print'];
  for (let i = 0; i < builtinNames.length; i += 1) {
    const name = builtinNames[i];
    if (!(name in globalThis)) continue;
    const val = globalThis[name];
    try { freeze(val); } catch {}
    if (val && typeof val === 'function' && val.prototype) {
      try { freeze(val.prototype); } catch {}
    }
    try { define(globalThis, name, { value: val, writable: false, enumerable: false, configurable: false }); } catch {}
  }
  return {
    assert(cond, msg) { if (!cond) throw new ErrorType(msg || 'Assertion failed'); },
    assertEqual(expected, actual, msg) {
      if (expected !== actual) throw new ErrorType(msg || ('Expected ' + toText(expected) + ', got ' + toText(actual)));
    },
    assertIncludes(col, item, msg) {
      const ok = typeof col === 'string'
        ? apply(stringIncludes, col, [toText(item)])
        : (isArray(col) && col.indexOf(item) !== -1);
      if (!ok) throw new ErrorType(msg || 'Expected collection to include item');
    },
  };
})()`

const RESERVED_PARAM_NAMES = new Set([
  'arguments',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'eval',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
])

function isValidBareParamName(name) {
  return /^[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*$/u.test(name) && !RESERVED_PARAM_NAMES.has(name)
}

function formatVmError(value) {
  if (value && typeof value === 'object' && 'message' in value) {
    const name = value.name && value.name !== 'Error' ? `${value.name}: ` : ''
    return `${name}${String(value.message)}`
  }
  return String(value)
}

self.onmessage = async (event) => {
  const msg = event.data
  if (msg.type === 'meta') {
    self.postMessage({ language: WORKER_LANGUAGE, version: WORKER_RUNTIME_VERSION })
    return
  }
  if (msg.type === 'run') {
    try {
      const qjs = await loadQuickJs(msg.request.assets.wasmUrl)
      await runJavaScript(qjs, msg.request, {
        post: (ev) => self.postMessage({ type: 'event', id: msg.request.id, event: ev }),
      })
    } catch (error) {
      self.postMessage({
        type: 'worker_error',
        id: msg.request.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }
  if (msg.type === 'load_bytes') {
    try {
      if (msg.resetCache !== false) resetQuickJsCache()
      let onReadyCount = 0
      const qjs = await loadQuickJs({
        wasmBytes: msg.wasmBytes,
        integrity: msg.integrity,
        preverified: msg.preverified,
        onReady: () => {
          onReadyCount += 1
        },
      })
      const events = []
      await runJavaScript(
        qjs,
        {
          id: msg.id,
          language: 'javascript',
          mode: 'oneshot',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'console.log(21 * 2)' }],
          limits: { executionMs: 3000, startupMs: 30000, outputChars: 10000 },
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
        hasSubtle: Boolean(globalThis.crypto?.subtle),
      })
    } catch (error) {
      self.postMessage({
        type: 'load_bytes_result',
        id: msg.id,
        ok: false,
        errorName: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
        hasSubtle: Boolean(globalThis.crypto?.subtle),
      })
    }
    return
  }
  if (msg.type === 'load_url_with_integrity') {
    try {
      if (msg.resetCache !== false) resetQuickJsCache()
      const qjs = await loadQuickJs({
        wasmUrl: msg.wasmUrl,
        integrity: msg.integrity,
        preverified: msg.preverified,
      })
      const events = []
      await runJavaScript(
        qjs,
        {
          id: msg.id,
          language: 'javascript',
          mode: 'oneshot',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'console.log(21 * 2)' }],
          limits: { executionMs: 3000, startupMs: 30000, outputChars: 10000 },
          assets: {},
        },
        { post: (ev) => events.push(ev) },
      )
      self.postMessage({ type: 'load_url_result', id: msg.id, ok: true, events })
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
  if (msg.type === 'overflow_then_ok_same_module') {
    try {
      const qjs = await loadQuickJs(msg.wasmUrl)
      const overflowEvents = []
      await runJavaScript(
        qjs,
        {
          id: `${msg.id}-overflow`,
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'function f() { return f(); }\nf();' }],
          limits: { executionMs: 5000, startupMs: 30000, outputChars: 10000 },
          assets: {},
        },
        { post: (ev) => overflowEvents.push(ev) },
      )
      const nextEvents = []
      await runJavaScript(
        qjs,
        {
          id: `${msg.id}-next`,
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'console.log("same-module-ok")' }],
          limits: { executionMs: 5000, startupMs: 30000, outputChars: 10000 },
          assets: {},
        },
        { post: (ev) => nextEvents.push(ev) },
      )
      self.postMessage({
        type: 'overflow_then_ok_result',
        id: msg.id,
        overflowEvents,
        nextEvents,
      })
    } catch (error) {
      self.postMessage({
        type: 'worker_error',
        id: msg.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }
  if (msg.type === 'check') {
    try {
      const qjs = await loadQuickJs(msg.request.assets.wasmUrl)
      const helperHandles = []
      let readyFired = false
      const { verdict, stdout } = await runJavaScriptHarness(qjs, msg.request, {
        onReady: () => {
          readyFired = true
        },
        prepare(vm) {
          helperHandles.length = 0
          const res = vm.evalCode(MINIMAL_JS_HELPERS, 'helpers.js')
          if (res.error) {
            const err = vm.dump(res.error)
            res.error.dispose()
            throw new Error(formatVmError(err))
          }
          for (const name of ['assert', 'assertEqual', 'assertIncludes']) {
            helperHandles.push(vm.getProp(res.value, name))
          }
          res.value.dispose()
        },
        decode(vm, ctx) {
          try {
            if (ctx.outcome === 'timeout') {
              return { status: 'timeout', message: 'Timed out', outcome: ctx.outcome }
            }
            if (ctx.outcome === 'output_limit') {
              return { status: 'fail', message: 'Output limit reached', outcome: ctx.outcome }
            }
            if (ctx.outcome === 'program_error' && !msg.check.readsError) {
              return { status: 'not_run', message: 'Not run: fix the error first', outcome: ctx.outcome }
            }

            ctx.resetDeadline()
            const localHandles = []
            const keep = (h) => {
              localHandles.push(h)
              return h
            }
            try {
              const outHandle = keep(vm.newString(ctx.stdout))
              const errHandle =
                ctx.studentError !== null ? keep(vm.newString(ctx.studentError)) : vm.null
              const srcHandle = keep(vm.newString(ctx.source))
              const args = [...helperHandles, outHandle, errHandle, srcHandle]
              const params = ['assert', 'assertEqual', 'assertIncludes', 'output', 'error', 'source']

              if (ctx.analysis.moduleProgram && ctx.exports) {
                params.push('exports')
                args.push(ctx.exports)
                for (const name of ctx.analysis.entry.exportNames) {
                  if (isValidBareParamName(name) && !params.includes(name)) {
                    params.push(name)
                    args.push(keep(vm.getProp(ctx.exports, name)))
                  }
                }
              }

              const fnRes = vm.evalCode(`(function(${params.join(', ')}) {\n${msg.check.code}\n})`, 'check.js')
              if (fnRes.error) {
                const err = vm.dump(fnRes.error)
                fnRes.error.dispose()
                return { status: 'error', message: formatVmError(err) }
              }
              const fnHandle = keep(fnRes.value)
              const call = vm.callFunction(fnHandle, vm.undefined, args)
              if (call.error) {
                const err = vm.dump(call.error)
                call.error.dispose()
                return { status: 'fail', message: formatVmError(err), analysis: ctx.analysis }
              }
              const retHandle = keep(call.value)
              const drained = ctx.drainMicrotasks()
              if (drained.error !== undefined) {
                return { status: 'fail', message: formatVmError(drained.error), analysis: ctx.analysis }
              }
              const pState = vm.getPromiseState(retHandle)
              if (pState.type === 'rejected') {
                const err = vm.dump(pState.error)
                pState.error.dispose()
                return { status: 'fail', message: formatVmError(err), analysis: ctx.analysis }
              }
              if (pState.type === 'pending') {
                return { status: 'fail', message: 'Pending promise' }
              }
              if (!pState.notAPromise && pState.value !== retHandle) {
                pState.value.dispose()
              }
              return { status: 'pass', message: 'Passed', analysis: ctx.analysis }
            } finally {
              for (let i = localHandles.length - 1; i >= 0; i -= 1) {
                if (localHandles[i].alive) localHandles[i].dispose()
              }
            }
          } finally {
            for (let i = helperHandles.length - 1; i >= 0; i -= 1) {
              if (helperHandles[i].alive) helperHandles[i].dispose()
            }
          }
        },
      })

      self.postMessage({
        type: 'check_result',
        id: msg.request.id,
        checkId: msg.checkId,
        verdict: { status: verdict.status, message: verdict.message },
        outcome: verdict.outcome ?? 'ok',
        analysis: verdict.analysis ?? null,
        stdout,
        readyFired,
      })
    } catch (error) {
      if (error instanceof RunnerValidationError) {
        // Check refusal: NO event message is sent, only the single terminal check_result with error verdict.
        self.postMessage({
          type: 'check_result',
          id: msg.request.id,
          checkId: msg.checkId,
          verdict: { status: 'error', message: error.message },
          analysis: null,
          stdout: '',
        })
        return
      }
      self.postMessage({
        type: 'worker_error',
        id: msg.request.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
