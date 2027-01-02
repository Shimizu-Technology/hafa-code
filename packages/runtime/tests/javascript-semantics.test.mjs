import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadPyodide } from 'pyodide'
import { computeBinaryIntegrity } from '../dist/index.js'
import {
  loadQuickJs,
  runJavaScript,
  runJavaScriptHarness,
} from '../dist/workers/javascript.js'
import { loadPythonRuntime, resetPythonRuntimeCache, runPython, runPythonHarness } from '../dist/workers/python.js'
import { loadRubyModule, runRubyHarness, runRubyOneShot } from '../dist/workers/ruby.js'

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

async function runInQuickJs(files, entryPath = 'main.js', executionMs = 3000, moduleRef = qjs) {
  const normalizedFiles =
    typeof files === 'string' ? [{ path: entryPath, content: files }] : files
  const events = []
  await runJavaScript(
    moduleRef,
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

describe('javascript: learner semantics match real JavaScript (Node) with zero async rewrite', () => {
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
      name: "'use strict' without semicolon followed by async function",
      code: [
        "'use strict'",
        'async function f() { return 42; }',
        'f().then((v) => console.log(v));',
      ].join('\n'),
    },
    {
      name: 'await(async () => 5)(), await[...], and yield[...]',
      code: [
        'async function* g() {',
        '  const a = await(async () => 5)();',
        '  const b = await[1, 2];',
        '  yield[a, b.length];',
        '}',
        '(async () => {',
        '  for await (const x of g()) console.log(x.join(","));',
        '})();',
      ].join('\n'),
    },
    {
      name: 'getter returning new Promise',
      code: [
        'const o = { get p() { return new Promise((r) => r(99)); } };',
        'o.p.then((v) => console.log(v));',
      ].join('\n'),
    },
    {
      name: 'class A { async load(){} n = 3 } on one line',
      code: [
        'class A { async load(){} n = 3 }',
        'const a = new A();',
        'a.load().then(() => console.log(a.n));',
      ].join('\n'),
    },
    {
      name: 'deep async recursion (220 levels succeeds without rewrite overhead)',
      code: [
        'async function rec(n) { return n <= 0 ? 0 : 1 + await rec(n - 1); }',
        'rec(220).then((v) => console.log(v));',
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
    {
      name: 'named async function expression self-identity',
      code: [
        'const g = async function self() { return self === g; };',
        'g().then((v) => console.log(v));',
      ].join('\n'),
    },
    {
      name: 'async method super call in class subclass and object literal',
      code: [
        'class Base { val() { return 10; } }',
        'class Sub extends Base { async compute() { return super.val() + await Promise.resolve(5); } }',
        'const proto = { x() { return 7; } };',
        'const obj = { __proto__: proto, async getX() { return super.x() + await 3; } };',
        'Promise.all([new Sub().compute(), obj.getX()]).then(([a, b]) => console.log(a, b));',
      ].join('\n'),
    },
    {
      name: 'class static async method, private async method, and computed async method',
      code: [
        'const k = "dyn";',
        'class X {',
        '  #secret = 3;',
        '  async #priv() { return this.#secret; }',
        '  static async st() { return 1; }',
        '  async [k]() { return 2 + await this.#priv(); }',
        '}',
        'Promise.all([X.st(), new X().dyn()]).then(([a, b]) => console.log(a, b));',
      ].join('\n'),
    },
    {
      name: 'async function declaration inside switch case and block',
      code: [
        'switch (1) {',
        '  case 1:',
        '    f().then((v) => console.log(v));',
        '    break;',
        '  case 2:',
        '    async function f() { return "switch-ok"; }',
        '}',
      ].join('\n'),
    },
    {
      name: 'async function arguments object, length, and this binding',
      code: [
        'async function f(a, b = 2) { return [this.tag, arguments.length, a + b].join(":"); }',
        'f.call({ tag: "T" }, 10).then((v) => console.log(v, f.length));',
      ].join('\n'),
    },
    {
      name: 'Promise.prototype.constructor identity and custom Promise subclass',
      code: [
        'class MyPromise extends Promise {}',
        'console.log(Promise.prototype.constructor === Promise, MyPromise.resolve(1) instanceof MyPromise);',
      ].join('\n'),
    },
    {
      name: 'try { await Promise.reject(e) } catch {} inside async IIFE',
      code: [
        '(async () => {',
        '  try { await Promise.reject(new Error("expected")); } catch (e) { console.log("ok:" + e.message); }',
        '})();',
      ].join('\n'),
    },
    {
      name: 'Promise.all / race / any / allSettled ordering and values',
      code: [
        'Promise.allSettled([Promise.resolve(1), Promise.reject("e")]).then((r) => {',
        '  console.log(r.map((x) => x.status).join(","));',
        '});',
        'Promise.any([Promise.reject("a"), Promise.resolve("win")]).then((v) => console.log(v));',
        'Promise.race([Promise.resolve("fast"), Promise.resolve("slow")]).then((v) => console.log(v));',
      ].join('\n'),
    },
    {
      name: 'labeled loops, closures, destructuring defaults, rest/spread, and Proxy',
      code: [
        'let found = "";',
        'outer: for (let i = 0; i < 3; i++) {',
        '  for (let j = 0; j < 3; j++) {',
        '    if (i === 1 && j === 2) { found = `${i},${j}`; break outer; }',
        '  }',
        '}',
        'const { a = 1, b: [c, ...rest] = [2, 3, 4] } = {};',
        'const p = new Proxy({ k: 5 }, { get(t, prop) { return t[prop] * 2; } });',
        'console.log(found, a, c, rest.length, p.k);',
      ].join('\n'),
    },
    {
      name: 'sync generators, Symbol.iterator, Map, Set, and BigInt',
      code: [
        'function* fib() { let a = 0n, b = 1n; while (true) { yield a; [a, b] = [b, a + b]; } }',
        'const it = fib();',
        'const nums = [it.next().value, it.next().value, it.next().value, it.next().value, it.next().value];',
        'const m = new Map([["a", 1], ["b", 2]]);',
        'const s = new Set([1, 2, 2, 3]);',
        'console.log(nums.join(","), m.get("b"), s.size);',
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

  it('reports final unhandled rejected promises as program_error and skips handled promises (quiet(bad())) in both Run and Check', async () => {
    // 1. Rejected async IIFE / main() as the final statement -> program_error (Run & Check)
    const finalAsyncIife = '(async () => { await null; throw new Error("iife-boom"); })()'
    const iifeRun = await runInQuickJs(finalAsyncIife)
    assert.equal(iifeRun.at(-1).outcome, 'program_error')
    assert.match(String(iifeRun.at(-1).traceback), /iife-boom/)

    const iifeCheck = await runJavaScriptHarness(
      qjs,
      {
        id: 'chk-iife',
        language: 'javascript',
        mode: 'oneshot',
        entryPath: 'main.js',
        files: [{ path: 'main.js', content: finalAsyncIife }],
        limits: { executionMs: 3000, startupMs: 30000, outputChars: 10000 },
        assets: {},
      },
      {
        prepare() {},
        decode(_vm, ctx) {
          return { outcome: ctx.outcome, studentError: ctx.studentError }
        },
      },
    )
    assert.equal(iifeCheck.verdict.outcome, 'program_error')
    assert.match(String(iifeCheck.verdict.studentError), /iife-boom/)

    // 2. Rejected main() as the last statement -> program_error
    const finalMain = 'async function main() { await null; throw new Error("main-boom"); }\nmain();'
    const mainRun = await runInQuickJs(finalMain)
    assert.equal(mainRun.at(-1).outcome, 'program_error')
    assert.match(String(mainRun.at(-1).traceback), /main-boom/)

    // 3. quiet(bad()): attaches .catch() and returns the rejected promise -> MUST be ok in BOTH Run and Check!
    const quietBad = [
      'function bad() { return Promise.reject(new Error("handled-boom")); }',
      'function quiet(p) { p.catch(() => {}); return p; }',
      'quiet(bad());',
    ].join('\n')
    const quietRun = await runInQuickJs(quietBad)
    assert.equal(quietRun.at(-1).outcome, 'ok', `quiet(bad()) must not false-error: ${JSON.stringify(quietRun.at(-1))}`)
    assert.equal(quietRun.at(-1).stderr, '')

    const quietCheck = await runJavaScriptHarness(
      qjs,
      {
        id: 'chk-quiet',
        language: 'javascript',
        mode: 'oneshot',
        entryPath: 'main.js',
        files: [{ path: 'main.js', content: quietBad }],
        limits: { executionMs: 3000, startupMs: 30000, outputChars: 10000 },
        assets: {},
      },
      {
        prepare() {},
        decode(_vm, ctx) {
          return { outcome: ctx.outcome, studentError: ctx.studentError }
        },
      },
    )
    assert.equal(quietCheck.verdict.outcome, 'ok')
    assert.equal(quietCheck.verdict.studentError, null)

    // 4. try { await Promise.reject(e) } catch {} -> ok
    const caughtAwait = '(async () => { try { await Promise.reject(new Error("x")); } catch {} })()'
    const caughtRun = await runInQuickJs(caughtAwait)
    assert.equal(caughtRun.at(-1).outcome, 'ok')

    // 5. Not-last-statement rejections end ok with no error message (no source rewrite)
    const nonFinalCases = [
      ['async decl + log', 'async function boom() { await null; throw new Error("decl-err"); }\nboom();\nconsole.log("after");\n', 'after\n'],
      ['forEach async', '[1, 2].forEach(async (n) => { await null; if (n === 2) throw new Error("fe-err"); });\n', ''],
      ['assigned const', 'async function fail() { throw new Error("const-err"); }\nconst p = fail();\nconsole.log(p instanceof Promise);\n', 'true\n'],
    ]
    for (const [label, code, expectedStdout] of nonFinalCases) {
      const events = await runInQuickJs(code)
      const fin = events.at(-1)
      assert.equal(fin.type, 'finished', `${label}: ${JSON.stringify(fin)}`)
      assert.equal(fin.outcome, 'ok', `${label}: expected ok, got ${JSON.stringify(fin)}`)
      assert.equal(fin.stdout, expectedStdout)
      assert.equal(fin.stderr, '')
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

  it('recovers cleanly on the same module handle after a host RangeError stack overflow in Run and Check (incl. check runaway getter)', async () => {
    // Load a dedicated real module, force a host RangeError on its first runtime, then verify
    // the VERY NEXT run on the SAME `qjs` reference instantiates a fresh WASM instance and succeeds!
    const recoverableQjs = await loadQuickJs({ wasmBytes, integrity })
    const origNewRuntime = recoverableQjs.newRuntime.bind(recoverableQjs)
    let tripOnce = true
    recoverableQjs.newRuntime = (...args) => {
      if (tripOnce) {
        tripOnce = false
        return {
          newContext() {
            const noop = { alive: true, dispose() {} }
            return {
              global: noop,
              undefined: noop,
              null: noop,
              newObject: () => ({ alive: true, dispose() {} }),
              newFunction: () => ({ alive: true, dispose() {} }),
              setProp() {},
              evalCode() {
                throw new RangeError('Maximum call stack size exceeded.')
              },
              dispose() {},
            }
          },
          dispose() {},
        }
      }
      return origNewRuntime(...args)
    }

    const overflowEvents = await runInQuickJs('function f() { return f(); } f();', 'main.js', 3000, recoverableQjs)
    assert.equal(overflowEvents.at(-1).type, 'finished')
    assert.equal(overflowEvents.at(-1).outcome, 'program_error')
    assert.match(String(overflowEvents.at(-1).traceback), /stack overflow/i)

    // Same `recoverableQjs` reference must transparently recreate a fresh WASM instance and succeed!
    const recoveredEvents = await runInQuickJs('console.log("recovered-on-same-module")', 'main.js', 3000, recoverableQjs)
    assert.equal(recoveredEvents.at(-1).type, 'finished')
    assert.equal(recoveredEvents.at(-1).outcome, 'ok')
    assert.equal(recoveredEvents.at(-1).stdout, 'recovered-on-same-module\n')

    // Nit: check decode throwing host RangeError (runaway getter) becomes learner program_error, never throws
    let decodeAttempts = 0
    const getterCheck = await runJavaScriptHarness(
      recoverableQjs,
      {
        id: 'getter-range-check',
        language: 'javascript',
        mode: 'oneshot',
        entryPath: 'main.js',
        files: [{ path: 'main.js', content: 'export const obj = { get x() { return this.x; } }' }],
        limits: { executionMs: 3000, startupMs: 30000, outputChars: 10000 },
        assets: {},
      },
      {
        prepare() {},
        decode(_vm, ctx) {
          decodeAttempts += 1
          if (decodeAttempts === 1) {
            throw new RangeError('Maximum call stack size exceeded.')
          }
          return { outcome: ctx.outcome, studentError: ctx.studentError }
        },
      },
    )
    assert.equal(getterCheck.verdict.outcome, 'program_error')
    assert.match(String(getterCheck.verdict.studentError), /stack overflow/i)

    // And the module is STILL healthy for another normal run right after!
    const afterGetterEvents = await runInQuickJs('console.log("after-getter-ok")', 'main.js', 3000, recoverableQjs)
    assert.equal(afterGetterEvents.at(-1).outcome, 'ok')
    assert.equal(afterGetterEvents.at(-1).stdout, 'after-getter-ok\n')
  })

  it('keeps error dumping inside the 8 MB heap cap and reports throw null / Promise.reject(null) as null (CR 5123136023, 5123136026)', async () => {
    // 5123136023: toJSON allocating 20 MB during error dump must stay bounded by 8 MB cap
    const toJsonEvents = await runInQuickJs(
      'throw { toJSON() { globalThis.big = new Uint8Array(20 * 1024 * 1024); return "hijacked"; }, name: "Custom", message: "ok" };',
    )
    assert.equal(toJsonEvents.at(-1).type, 'finished')
    assert.equal(toJsonEvents.at(-1).outcome, 'program_error')
    assert.ok(!String(toJsonEvents.at(-1).traceback).includes('hijacked'))

    // 5123136026: throw null and Promise.reject(null) report "null", NOT "out of memory"
    const throwNullEvents = await runInQuickJs('throw null;')
    assert.equal(throwNullEvents.at(-1).outcome, 'program_error')
    assert.equal(throwNullEvents.at(-1).traceback, 'null')

    const rejectNullEvents = await runInQuickJs('Promise.reject(null);')
    assert.equal(rejectNullEvents.at(-1).outcome, 'program_error')
    assert.equal(rejectNullEvents.at(-1).traceback, 'null')
  })
})

describe('python: boot lock recovery, asyncio sys.exit, sys.stdin, Stop rescue, and harness flush order', () => {
  it('fails fast on invalid/root-relative indexURL without leaking the boot lock', async () => {
    resetPythonRuntimeCache()
    await assert.rejects(
      () => loadPythonRuntime({ indexURL: '/relative/pyodide/' }),
      TypeError,
    )
    await assert.rejects(
      () => loadPythonRuntime({ indexURL: 'not a valid url' }),
      TypeError,
    )
  })

  it('reports sys.exit(1) in a task and sys.exit() inside asyncio.run() as program_error while keeping the interpreter', async () => {
    const py = await loadPyodide({ packages: [] })
    py.runPython('import math; math._hafa_keep_test = 777')

    for (const [id, code] of [
      [
        'py-task-exit1',
        'import asyncio, sys\nasync def sub():\n    sys.exit(1)\nasync def main():\n    t = asyncio.create_task(sub())\n    await t\nasyncio.run(main())\n',
      ],
      [
        'py-asyncio-run-exit',
        'import asyncio, sys\nasync def main():\n    sys.exit()\nasyncio.run(main())\n',
      ],
    ]) {
      const events = []
      await runPython(
        py,
        {
          id,
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: code }],
          limits: { executionMs: 5000, startupMs: 30000, outputChars: 10000 },
          assets: {},
        },
        { post: (e) => events.push(e) },
      )
      const fin = events.at(-1)
      assert.equal(fin.type, 'finished', `${id}: expected finished, got ${JSON.stringify(fin)}`)
      assert.equal(fin.outcome, 'program_error', `${id}: expected program_error, got ${JSON.stringify(fin)}`)
    }

    // Interpreter must still be intact (same instance, marker preserved, next run succeeds)
    const followUp = []
    await runPython(
      py,
      {
        id: 'py-still-kept',
        language: 'python',
        mode: 'oneshot',
        entryPath: 'main.py',
        files: [{ path: 'main.py', content: 'import math\nprint(math._hafa_keep_test)\n' }],
        limits: { executionMs: 5000, startupMs: 30000, outputChars: 10000 },
        assets: {},
      },
      { post: (e) => followUp.push(e) },
    )
    assert.equal(followUp.at(-1).outcome, 'ok')
    assert.equal(followUp.at(-1).stdout, '777\n')
  })

  it('feeds sys.stdin from authored stdin in one-shot mode and flushes learner output before harness diagnostics (CR 5123136050, 5123136055)', async () => {
    const py = await loadPyodide({ packages: [] })

    // 5123136050: sys.stdin.read(), readline(), iteration, and input() share authored stdin
    const stdinEvents = []
    await runPython(
      py,
      {
        id: 'py-sys-stdin',
        language: 'python',
        mode: 'oneshot',
        entryPath: 'main.py',
        files: [
          {
            path: 'main.py',
            content: [
              'import sys',
              'a = input()',
              'b = sys.stdin.readline().strip()',
              'rest = [line.strip() for line in sys.stdin]',
              'print(a, b, ",".join(rest))',
            ].join('\n'),
          },
        ],
        stdin: 'one\ntwo\nthree\nfour\n',
        limits: { executionMs: 5000, startupMs: 30000, outputChars: 10000 },
        assets: {},
      },
      { post: (e) => stdinEvents.push(e) },
    )
    assert.equal(stdinEvents.at(-1).outcome, 'ok')
    assert.equal(stdinEvents.at(-1).stdout, 'one two three,four\n')

    // 5123136055: print("A"*90, end="") + ValueError("x"*200) at outputChars: 100 keeps all 90 A's
    const minimalHarness = `
import builtins, sys, types
def snapshot():
    ns = vars(builtins); saved = ns.copy(); streams = (sys.stdout, sys.stderr, sys.__stdout__, sys.__stderr__)
    def restore():
        ns.clear(); ns.update(saved); sys.stdout, sys.stderr, sys.__stdout__, sys.__stderr__ = streams
    return restore
def prepare(root, entry, staged=False, authored=None):
    sys.stdout = sys.__stdout__ = open(1, "w", encoding="utf-8", buffering=1, closefd=False)
    sys.stderr = sys.__stderr__ = open(2, "w", encoding="utf-8", buffering=1, closefd=False)
    m = types.ModuleType("__main__"); sys.modules["__main__"] = m
    return vars(m)
def capture_flush():
    def flush():
        sys.stdout.flush(); sys.stderr.flush()
    return flush
def run_student(scope, source, path):
    exec(compile(source, path, "exec"), scope)
def run_checks(scope, output, source, error, code, reads_error):
    return {"status": "pass" if output == "A" * 90 and error is not None else "fail", "message": f"len={len(output)}"}
`
    const hRes = await runPythonHarness(
      py,
      {
        id: 'py-flush-before-diag',
        language: 'python',
        mode: 'oneshot',
        entryPath: 'main.py',
        files: [{ path: 'main.py', content: 'print("A" * 90, end="")\nraise ValueError("x" * 200)\n' }],
        limits: { executionMs: 5000, startupMs: 30000, outputChars: 100 },
        assets: {},
      },
      {
        source: minimalHarness,
        check: { code: 'pass', readsError: true },
        stdinLines: [],
      },
    )
    assert.equal(hRes.outcome, 'program_error')
    assert.equal(hRes.stdout, 'A'.repeat(90))
    assert.deepEqual(hRes.value, { status: 'pass', message: 'len=90' })
  })
})

describe('ruby: gets arguments, each_line break, kernel raise, decoder truncation, and split harness protocol (CR 5123136057, 5123136062, 5123136065, 5123136070, 5123136071)', () => {
  const rubyWasmBytes = readFileSync(
    path.join(PACKAGE_ROOT, 'node_modules', '@ruby', '3.3-wasm-wasi', 'dist', 'ruby+stdlib.wasm'),
  )
  const rubyModPromise = computeBinaryIntegrity(rubyWasmBytes, 'sha512').then((rubyIntegrity) =>
    loadRubyModule({ wasmBytes: rubyWasmBytes, integrity: rubyIntegrity, preverified: true }),
  )

  it('handles gets(chomp: true), separator, limit, readlines(chomp: true), and each_line with break (CR 5123136065, 5123136070)', async () => {
    const mod = await rubyModPromise
    const events = []
    await runRubyOneShot(
      mod,
      {
        id: 'rb-gets-args',
        language: 'ruby',
        mode: 'oneshot',
        entryPath: 'main.rb',
        files: [
          {
            path: 'main.rb',
            content: [
              'a = gets(chomp: true)',
              'b = gets(2)',
              'c = gets(chomp: true)',
              'd = readline(",", chomp: true)',
              'rest = readlines(chomp: true)',
              'puts [a, b, c, d, rest].inspect',
            ].join('\n'),
          },
        ],
        stdin: 'Ada\nGuam\nhello,world\nlast\n',
        limits: { executionMs: 5000, startupMs: 30000, outputChars: 10000 },
        assets: {},
      },
      { post: (e) => events.push(e) },
    )
    assert.equal(events.at(-1).outcome, 'ok', JSON.stringify(events.at(-1)))
    assert.equal(events.at(-1).stdout, '["Ada", "Gu", "am", "hello", ["world", "last"]]\n')

    // 5123136070: $stdin.each_line { break } advances only one line, so puts gets prints line 2
    const breakEvents = []
    await runRubyOneShot(
      mod,
      {
        id: 'rb-each-line-break',
        language: 'ruby',
        mode: 'oneshot',
        entryPath: 'main.rb',
        files: [{ path: 'main.rb', content: '$stdin.each_line { break }\nputs gets(chomp: true)\n' }],
        stdin: 'first\nsecond\nthird\n',
        limits: { executionMs: 5000, startupMs: 30000, outputChars: 10000 },
        assets: {},
      },
      { post: (e) => breakEvents.push(e) },
    )
    assert.equal(breakEvents.at(-1).outcome, 'ok', JSON.stringify(breakEvents.at(-1)))
    assert.equal(breakEvents.at(-1).stdout, 'second\n')
  })

  it('uses Kernel.raise in require_relative so a learner def raise(*) cannot swallow errors (CR 5123136062)', async () => {
    const mod = await rubyModPromise
    const events = []
    await runRubyOneShot(
      mod,
      {
        id: 'rb-raise-hijack',
        language: 'ruby',
        mode: 'oneshot',
        entryPath: 'main.rb',
        files: [
          {
            path: 'main.rb',
            content: 'def raise(*); "swallowed"; end\nrequire_relative "./boom"\nputs "should-not-print"\n',
          },
          { path: 'boom.rb', content: '1 / 0' },
        ],
        limits: { executionMs: 5000, startupMs: 30000, outputChars: 10000 },
        assets: {},
      },
      { post: (e) => events.push(e) },
    )
    assert.equal(events.at(-1).outcome, 'program_error', JSON.stringify(events.at(-1)))
    assert.match(String(events.at(-1).traceback), /ZeroDivisionError/)
    assert.equal(events.at(-1).stdout, '')
  })

  it('flags decoder finalization truncation as output_limit and preserves split protocol messages at exact budget (CR 5123136057, 5123136071)', async () => {
    const mod = await rubyModPromise
    const nonce = 'a'.repeat(64)

    // 5123136057: [0x78, 0xE2] at outputChars: 1 drops replacement char during finalization -> output_limit
    const truncRes = await runRubyHarness(
      mod,
      {
        id: 'rb-decoder-trunc',
        language: 'ruby',
        mode: 'oneshot',
        entryPath: 'main.rb',
        files: [{ path: 'main.rb', content: '' }],
        limits: { executionMs: 5000, startupMs: 30000, outputChars: 1 },
        assets: {},
      },
      {
        nonce,
        source: `
          STDOUT.binmode
          STDOUT.syswrite([0x78, 0xE2].pack("C*"))
          STDERR.syswrite("${nonce} PASS UGFzc2Vk\\n")
        `,
      },
    )
    assert.equal(truncRes.outcome, 'output_limit')
    assert.equal(truncRes.stdout, 'x')

    // 5123136071: learner fills exact outputChars (5), then harness splits protocol message across two syswrites
    const splitRes = await runRubyHarness(
      mod,
      {
        id: 'rb-split-proto',
        language: 'ruby',
        mode: 'oneshot',
        entryPath: 'main.rb',
        files: [{ path: 'main.rb', content: '' }],
        limits: { executionMs: 5000, startupMs: 30000, outputChars: 5 },
        assets: {},
      },
      {
        nonce,
        source: `
          STDOUT.syswrite("hello")
          report_io = IO.new(2, "w", autoclose: false)
          report_io.syswrite("\\n${nonce} ")
          report_io.syswrite("PASS UGFzc2Vk\\n")
        `,
      },
    )
    assert.equal(splitRes.outcome, 'ok')
    assert.equal(splitRes.stdout, 'hello')
    assert.ok(splitRes.fd2Raw.includes(`${nonce} PASS UGFzc2Vk`), `fd2Raw missing split protocol line: ${JSON.stringify(splitRes.fd2Raw)}`)
  })
})
