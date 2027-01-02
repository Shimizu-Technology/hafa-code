import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { computeBinaryIntegrity } from '../dist/index.js'
import {
  loadQuickJs,
  runJavaScript,
  runJavaScriptHarness,
} from '../dist/workers/javascript.js'
import { loadPythonRuntime, resetPythonRuntimeCache } from '../dist/workers/python.js'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const QUICKJS_WASM_PATH = path.join(
  PACKAGE_ROOT,
  'node_modules',
  '@jitl',
  'quickjs-wasmfile-release-sync',
  'dist',
  'emscripten-module.wasm',
)

const wasmBytes = readFileSync(QUICKJS_WASM_PATH)
const integrity = await computeBinaryIntegrity(wasmBytes, 'sha512')
const qjs = await loadQuickJs({ wasmBytes, integrity })

async function runInQuickJs(files, entryPath = 'main.js', executionMs = 3000) {
  const normalizedFiles =
    typeof files === 'string' ? [{ path: entryPath, content: files }] : files
  const events = []
  await runJavaScript(
    qjs,
    {
      id: 'js-sem-test',
      language: 'javascript',
      mode: 'interactive',
      entryPath,
      files: normalizedFiles,
      limits: { executionMs, startupMs: 30000, outputChars: 100000 },
      assets: {},
    },
    { post: (ev) => events.push(ev) },
  )
  return events
}

async function runInNode(code) {
  const logs = []
  const fakeConsole = {
    log: (...args) => logs.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ')),
  }
  const fn = new Function('console', code)
  fn(fakeConsole)
  await new Promise((resolve) => setTimeout(resolve, 30))
  return logs.length > 0 ? `${logs.join('\n')}\n` : ''
}

describe('javascript: async/await semantics match real JavaScript (Node)', () => {
  const parityCases = [
    {
      name: 'empty-body async declaration, arrow, class method, and object method',
      code: [
        'async function f(){}',
        'const g = async () => {}',
        'class Svc { async save() {} }',
        'const obj = { async save() {} }',
        'Promise.all([f(), g(), new Svc().save(), obj.save()]).then((r) => {',
        '  console.log(r.map((v) => String(v)).join(","));',
        '});',
      ].join('\n'),
    },
    {
      name: 'parameter shadowed by body var keeps argument value',
      code: [
        'async function f(x){ var x; return x; }',
        'f(5).then((v) => console.log(v));',
      ].join('\n'),
    },
    {
      name: 'for (var n = n; ...) inside async function sees parameter n',
      code: [
        'async function f(n){ for (var n = n; n > 0; n--) console.log(n); }',
        'f(2);',
      ].join('\n'),
    },
    {
      name: 'await with comma/sequence expression evaluates to rightmost operand',
      code: [
        'async function run() {',
        '  const a = 1, b = 2;',
        '  console.log(await (a, b));',
        '  console.log(await (Promise.resolve("first"), Promise.resolve("second")));',
        '}',
        'run();',
      ].join('\n'),
    },
    {
      name: 'destructuring parameter failure rejects async promise rather than throwing synchronously',
      code: [
        'async function f({a}){ return a; }',
        'let syncThrew = false;',
        'try {',
        '  f().catch((e) => console.log("caught:" + e.name));',
        '} catch (e) {',
        '  syncThrew = true;',
        '}',
        'console.log("syncThrew:" + syncThrew);',
      ].join('\n'),
    },
    {
      name: 'for await over rejecting promises caught in try/catch produces no false program_error',
      code: [
        'async function run() {',
        '  try {',
        '    for await (const x of [Promise.resolve(1), Promise.reject(new Error("boom"))]) {',
        '      console.log("val:" + x);',
        '    }',
        '  } catch (e) {',
        '    console.log("caught:" + e.message);',
        '  }',
        '  async function* gen() {',
        '    yield 10;',
        '    throw new Error("gen-boom");',
        '  }',
        '  try {',
        '    for await (const y of gen()) console.log("g:" + y);',
        '  } catch (e) {',
        '    console.log("gcaught:" + e.message);',
        '  }',
        '}',
        'run();',
      ].join('\n'),
    },
    {
      name: 'yield* over rejecting async iterable inside try/catch produces no false program_error',
      code: [
        'async function* inner() {',
        '  yield Promise.resolve("ok");',
        '  yield Promise.reject(new Error("yield-star-boom"));',
        '}',
        'async function* outer() {',
        '  try {',
        '    yield* inner();',
        '  } catch (e) {',
        '    console.log("ycaught:" + e.message);',
        '  }',
        '}',
        'async function run() {',
        '  for await (const v of outer()) console.log("v:" + v);',
        '}',
        'run();',
      ].join('\n'),
    },
    {
      name: 'constructor.name, new f() TypeError, f.toString(), and Promise.prototype.then.toString()',
      code: [
        'async function f(x) { return await (1, x); }',
        'const g = async (y) => await y;',
        'class C { async save() { return await 1; } }',
        'let newThrew = false;',
        'try { new f(); } catch (e) { newThrew = e instanceof TypeError; }',
        'let newArrowThrew = false;',
        'try { new g(); } catch (e) { newArrowThrew = e instanceof TypeError; }',
        'let newMethodThrew = false;',
        'try { new (new C().save)(); } catch (e) { newMethodThrew = e instanceof TypeError; }',
        'console.log(f.constructor.name, g.constructor.name, new C().save.constructor.name);',
        'console.log(f.name, g.name, new C().save.name);',
        'console.log(newThrew, newArrowThrew, newMethodThrew);',
        'console.log(f.toString());',
        'console.log(g.toString());',
        'console.log(new C().save.toString());',
        'console.log(Promise.prototype.then.toString().includes("[native code]"));',
        'console.log(!Promise.prototype.then.toString().includes("__hafa"));',
        'console.log(!f.toString().includes("__hafa"));',
      ].join('\n'),
    },
    {
      name: 'await/then microtask ordering matches Node verbatim',
      code: [
        'async function a(){ await Promise.resolve(); console.log("a"); }',
        'a();',
        'Promise.resolve().then(() => console.log("b"));',
      ].join('\n'),
    },
  ]

  for (const tc of parityCases) {
    it(`matches Node: ${tc.name}`, async () => {
      const expected = await runInNode(tc.code)
      const events = await runInQuickJs(tc.code)
      const fin = events.at(-1)
      assert.equal(fin.type, 'finished', `unexpected terminal event: ${JSON.stringify(fin)}`)
      assert.equal(fin.outcome, 'ok', `expected ok, got ${JSON.stringify(fin)}`)
      assert.equal(fin.stdout, expected)
    })
  }

  it('still reports unhandled rejections from async functions, forEach(async), assigned promises, and class methods', async () => {
    const rejectionCases = [
      ['async decl', 'async function boom() { await null; throw new Error("decl-err"); }\nboom();', 'decl-err'],
      ['forEach async', '[1, 2].forEach(async (n) => { await null; if (n === 2) throw new Error("fe-err"); });', 'fe-err'],
      ['assigned const', 'async function fail() { throw new Error("const-err"); }\nconst p = fail();', 'const-err'],
      ['class async method', 'class S { async save() { throw new Error("cls-err"); } }\nnew S().save();', 'cls-err'],
      ['object async method', 'const o = { async save() { throw new Error("obj-err"); } };\no.save();', 'obj-err'],
      ['new Promise', 'new Promise((_, rej) => rej(new Error("ctor-err")));', 'ctor-err'],
    ]
    for (const [label, code, needle] of rejectionCases) {
      const events = await runInQuickJs(code)
      const fin = events.at(-1)
      assert.equal(fin.type, 'finished', `${label}: ${JSON.stringify(fin)}`)
      assert.equal(fin.outcome, 'program_error', `${label}: ${JSON.stringify(fin)}`)
      assert.ok(String(fin.traceback).includes(needle), `${label}: ${fin.traceback}`)
    }
  })

  it('names anonymous default exports "default" instead of "__hafa_default__"', async () => {
    const files = [
      {
        path: 'main.js',
        content: [
          "import fn from './fn.js'",
          "import afn from './afn.js'",
          "import Cls from './cls.js'",
          "import arrow from './arrow.js'",
          'console.log(fn.name, afn.name, Cls.name, arrow.name)',
        ].join('\n'),
      },
      { path: 'fn.js', content: 'export default function() { return 1 }' },
      { path: 'afn.js', content: 'export default async function() { return 2 }' },
      { path: 'cls.js', content: 'export default class {}' },
      { path: 'arrow.js', content: 'export default () => 3' },
    ]
    const events = await runInQuickJs(files)
    const fin = events.at(-1)
    assert.equal(fin.outcome, 'ok', JSON.stringify(fin))
    assert.equal(fin.stdout, 'default default default default\n')
  })

  it('reports host RangeError stack overflows as learner program_error in both Run and Check', async () => {
    const fakeQjs = {
      newRuntime() {
        return {
          newContext() {
            const fakeGlobal = { alive: true, dispose() {} }
            const noopFn = { alive: true, dispose() {} }
            return {
              global: fakeGlobal,
              undefined: noopFn,
              null: noopFn,
              evalCode(code, filename) {
                if (filename === '<hafa-promise-tracker>') {
                  return { value: { alive: true, dispose() {} } }
                }
                if (filename === 'main.js') {
                  throw new RangeError('Maximum call stack size exceeded.')
                }
                return { value: { alive: true, dispose() {} } }
              },
              getProp() {
                return { alive: true, dispose() {} }
              },
              setProp() {},
              newObject() {
                return { alive: true, dispose() {} }
              },
              newFunction() {
                return { alive: true, dispose() {} }
              },
              callFunction() {
                return { value: { alive: true, dispose() {} } }
              },
              dispose() {},
            }
          },
          dispose() {},
        }
      },
    }

    const req = {
      id: 'host-range-run',
      language: 'javascript',
      mode: 'oneshot',
      entryPath: 'main.js',
      files: [{ path: 'main.js', content: 'function f() { return f(); } f();' }],
      limits: { executionMs: 3000, startupMs: 30000, outputChars: 10000 },
      assets: {},
    }

    const runEvents = []
    await runJavaScript(fakeQjs, req, { post: (e) => runEvents.push(e) })
    const runFin = runEvents.at(-1)
    assert.equal(runFin.type, 'finished')
    assert.equal(runFin.outcome, 'program_error')
    assert.match(String(runFin.traceback), /stack overflow/i)

    const fakeQjsCheck = { newRuntime: fakeQjs.newRuntime }
    const checkRes = await runJavaScriptHarness(fakeQjsCheck, { ...req, id: 'host-range-check' }, {
      prepare() {},
      decode(_vm, ctx) {
        return { outcome: ctx.outcome, studentError: ctx.studentError }
      },
    })
    assert.equal(checkRes.verdict.outcome, 'program_error')
    assert.match(String(checkRes.verdict.studentError), /stack overflow/i)
  })
})

describe('python: boot lock does not deadlock on invalid or root-relative indexURL', () => {
  it('fails fast on invalid/root-relative indexURL without leaking the boot lock', async () => {
    resetPythonRuntimeCache()
    await assert.rejects(
      () => loadPythonRuntime({ indexURL: '/relative/pyodide/' }),
      TypeError,
    )
    // A second call must fail immediately (same TypeError), proving the lock was never held.
    await assert.rejects(
      () => loadPythonRuntime({ indexURL: 'not a valid url' }),
      TypeError,
    )
  })
})
