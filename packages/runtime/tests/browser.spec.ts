import { expect, test } from '@playwright/test'

test.describe('@shimizu/hafa-runtime in real browsers', () => {
  test('loads the root barrel ESM module cleanly and inside an opaque sandbox="allow-scripts" iframe', async ({
    page,
    baseURL,
  }) => {
    await page.goto('/')
    const result = await page.evaluate(async () => {
      const mod = await import('/dist/index.js')
      return {
        languages: [...mod.SUPPORTED_RUNTIME_LANGUAGES],
        versions: { ...mod.RUNTIME_VERSIONS },
        hasTimer: typeof mod.createExecutionTimer === 'function',
        hasValidate: typeof mod.validateProjectFiles === 'function',
        hasFrameProtocol: typeof mod.validateFrameMessage === 'function',
      }
    })

    expect(result.languages).toEqual(['python', 'ruby', 'javascript'])
    expect(result.versions).toEqual({
      pyodide: '314.0.3',
      ruby: '2.9.3-2.9.4',
      quickjs: '0.32.0',
    })
    expect(result.hasTimer).toBe(true)
    expect(result.hasValidate).toBe(true)
    expect(result.hasFrameProtocol).toBe(true)

    const frameResult = await page.evaluate(async (originUrl) => {
      return await new Promise<{ origin: string; versions: Record<string, string>; hexLen: number }>(
        (resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error('Opaque frame timed out')), 10_000)
          const iframe = document.createElement('iframe')
          iframe.setAttribute('sandbox', 'allow-scripts')
          const onMessage = (event: MessageEvent) => {
            if (event.source !== iframe.contentWindow) return
            window.clearTimeout(timer)
            window.removeEventListener('message', onMessage)
            iframe.remove()
            if (event.data?.error) {
              reject(new Error(event.data.error))
              return
            }
            resolve({
              origin: event.origin,
              versions: event.data.versions,
              hexLen: event.data.hexLen,
            })
          }
          window.addEventListener('message', onMessage)
          iframe.srcdoc = `<!doctype html><script type="module">
            import { RUNTIME_VERSIONS, randomHex } from ${JSON.stringify(`${originUrl}/dist/index.js`)};
            parent.postMessage({ versions: RUNTIME_VERSIONS, hexLen: randomHex(32).length }, '*');
          </script>`
          document.body.appendChild(iframe)
        },
      )
    }, baseURL)

    expect(frameResult.origin).toBe('null')
    expect(frameResult.versions).toEqual({
      pyodide: '314.0.3',
      ruby: '2.9.3-2.9.4',
      quickjs: '0.32.0',
    })
    expect(frameResult.hexLen).toBe(64)
  })

  test('loads all three worker bundles inside real module Web Workers', async ({ page, baseURL }) => {
    await page.goto('/')
    const workerResults = await page.evaluate(async (originUrl) => {
      const entries = [
        { language: 'python', path: '/test-bundles/python-worker.js' },
        { language: 'ruby', path: '/test-bundles/ruby-worker.js' },
        { language: 'javascript', path: '/test-bundles/js-worker.js' },
      ]
      const out: Record<string, { language: string; version: string }> = {}
      for (const entry of entries) {
        out[entry.language] = await new Promise((resolve, reject) => {
          const worker = new Worker(`${originUrl}${entry.path}`, { type: 'module' })
          const timer = window.setTimeout(() => {
            worker.terminate()
            reject(new Error(`${entry.language} worker timed out`))
          }, 15_000)
          worker.onmessage = (event) => {
            window.clearTimeout(timer)
            worker.terminate()
            resolve(event.data)
          }
          worker.onerror = (event) => {
            window.clearTimeout(timer)
            worker.terminate()
            reject(new Error(event.message || `${entry.language} worker error`))
          }
          worker.postMessage({ type: 'meta' })
        })
      }
      return out
    }, baseURL)

    expect(workerResults).toEqual({
      python: { language: 'python', version: '314.0.3' },
      ruby: { language: 'ruby', version: '2.9.3-2.9.4' },
      javascript: { language: 'javascript', version: '0.32.0' },
    })
  })

  test('JavaScript runner, analysis, multi-file, dynamic import, syntax/runtime location, harness, tampering, and stdin refusal', async ({
    page,
    baseURL,
  }) => {
    await page.goto('/')
    const results = await page.evaluate(async (originUrl) => {
      const wasmUrl = `${originUrl}/assets/quickjs/emscripten-module.wasm`
      const worker = new Worker(`${originUrl}/test-bundles/js-worker.js`, { type: 'module' })
      const staging = await import(`${originUrl}/test-bundles/file-staging.js`)

      const runJs = (req: Record<string, unknown>) =>
        new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
          const events: Array<Record<string, unknown>> = []
          let settled = false
          const onMsg = (ev: MessageEvent) => {
            const data = ev.data
            if (data.id !== req.id) return
            if (data.type === 'worker_error') {
              worker.removeEventListener('message', onMsg)
              reject(new Error(`[runJs ${String(req.id)}] ${data.message}`))
              return
            }
            if (data.type === 'event') {
              events.push(data.event)
              if (
                !settled &&
                (data.event.type === 'finished' ||
                  data.event.type === 'error' ||
                  data.event.type === 'timeout')
              ) {
                settled = true
                // Keep listening during the observation window so any stray post-terminal event is caught.
                setTimeout(() => {
                  worker.removeEventListener('message', onMsg)
                  resolve(events)
                }, 30)
              }
            }
          }
          worker.addEventListener('message', onMsg)
          worker.postMessage({ type: 'run', request: { ...req, assets: { wasmUrl } } })
        })

      const checkJs = (req: Record<string, unknown>, check: { code: string; readsError: boolean }) =>
        new Promise<{ events: unknown[]; checkResults: Array<Record<string, unknown>> }>(
          (resolve, reject) => {
            const events: unknown[] = []
            const checkResults: Array<Record<string, unknown>> = []
            const onMsg = (ev: MessageEvent) => {
              const data = ev.data
              if (data.id !== req.id) return
              if (data.type === 'worker_error') {
                worker.removeEventListener('message', onMsg)
                reject(new Error(`[checkJs ${String(req.id)}] ${data.message}`))
                return
              }
              if (data.type === 'event') {
                events.push(data.event)
              }
              if (data.type === 'check_result') {
                checkResults.push(data)
                setTimeout(() => {
                  worker.removeEventListener('message', onMsg)
                  resolve({ events, checkResults })
                }, 30)
              }
            }
            worker.addEventListener('message', onMsg)
            worker.postMessage({
              type: 'check',
              checkId: `chk-${String(req.id)}`,
              check,
              request: { ...req, assets: { wasmUrl } },
            })
          },
        )

      try {
        const baseLimits = { executionMs: 3000, startupMs: 30000, outputChars: 100000 }

        // 1. Basic run + output
        const basicEvents = await runJs({
          id: 'js-basic',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'console.log("Hafa Adai"); console.warn("note");' }],
          limits: baseLimits,
        })

        // 2. Output cap (finite AND infinite runaway loop in Run and Harness)
        const capEvents = await runJs({
          id: 'js-cap',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            {
              path: 'main.js',
              content: 'for (let i = 0; i < 500; i++) console.log("x".repeat(20));',
            },
          ],
          limits: { executionMs: 3000, startupMs: 30000, outputChars: 500 },
        })
        const runawayOutputEvents = await runJs({
          id: 'js-runaway-out',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            {
              path: 'main.js',
              content: 'while (true) { console.log("x".repeat(50)); }',
            },
          ],
          limits: { executionMs: 3000, startupMs: 30000, outputChars: 500 },
        })
        const runawayOutputCheck = await checkJs(
          {
            id: 'js-runaway-out-check',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [
              {
                path: 'main.js',
                content: 'while (true) { console.log("x".repeat(50)); }',
              },
            ],
            limits: { executionMs: 3000, startupMs: 30000, outputChars: 500 },
          },
          { code: 'assert(true)', readsError: false },
        )

        // 3. Runaway loop timeout, promise-loop timeout (B1), endless .then chain, and infinite recursion (B2)
        const timeoutEvents = await runJs({
          id: 'js-timeout',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'while (true) {}' }],
          limits: { executionMs: 250, startupMs: 30000, outputChars: 100000 },
        })
        const promiseTimeoutRun = await runJs({
          id: 'js-promise-timeout-run',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: '(async () => { await null; while (true) {} })()' }],
          limits: { executionMs: 250, startupMs: 30000, outputChars: 100000 },
        })
        const promiseTimeoutCheck = await checkJs(
          {
            id: 'js-promise-timeout-check',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: '(async () => { await null; while (true) {} })()' }],
            limits: { executionMs: 250, startupMs: 30000, outputChars: 100000 },
          },
          { code: 'assert(true)', readsError: false },
        )
        const thenChainTimeoutRun = await runJs({
          id: 'js-then-chain-timeout',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'function f() { Promise.resolve().then(f); } f();' }],
          limits: { executionMs: 250, startupMs: 30000, outputChars: 100000 },
        })
        const recursionRun = await runJs({
          id: 'js-recursion-run',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'function f() { return f(); }\nf();' }],
          limits: baseLimits,
        })
        const recursionCheck = await checkJs(
          {
            id: 'js-recursion-check',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: 'function f() { return f(); }\nf();' }],
            limits: baseLimits,
          },
          { code: 'assert(true)', readsError: false },
        )
        const afterRecoveryRun = await runJs({
          id: 'js-after-recovery',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'console.log("recovered")' }],
          limits: baseLimits,
        })

        // 3b. Unhandled async rejections (S7 + SF3), native Promise identity & ordering (B1), OOM message, hashbang
        const unhandledAsyncRun = await runJs({
          id: 'js-unhandled-async',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            {
              path: 'main.js',
              content:
                'async function boom() {\n  await null;\n  throw new Error("async-boom");\n}\nboom();\nconsole.log("after");\n',
            },
          ],
          limits: baseLimits,
        })
        const unhandledForEachRun = await runJs({
          id: 'js-unhandled-foreach',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            {
              path: 'main.js',
              content:
                '[1, 2].forEach(async (n) => {\n  await null;\n  if (n === 2) throw new Error("foreach-boom");\n});\n',
            },
          ],
          limits: baseLimits,
        })
        const unhandledAssignedRun = await runJs({
          id: 'js-unhandled-assigned',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            {
              path: 'main.js',
              content:
                'async function fail() {\n  throw new Error("assigned-boom");\n}\nconst p = fail();\nconsole.log(p instanceof Promise);\n',
            },
          ],
          limits: baseLimits,
        })
        const asyncOrderCases = [
          {
            name: 'await-resolved-vs-then',
            code: 'async function a(){ await Promise.resolve(); console.log("a") } a(); Promise.resolve().then(()=>console.log("b"));',
            runNative: async (log: (s: string) => void) => {
              async function a() {
                await Promise.resolve()
                log('a')
              }
              a()
              Promise.resolve().then(() => log('b'))
              await new Promise((r) => setTimeout(r, 0))
            },
          },
          {
            name: 'await-primitive-vs-then',
            code: 'async function a(){ await 1; console.log("a") } a(); Promise.resolve().then(()=>console.log("b"));',
            runNative: async (log: (s: string) => void) => {
              async function a() {
                await 1
                log('a')
              }
              a()
              Promise.resolve().then(() => log('b'))
              await new Promise((r) => setTimeout(r, 0))
            },
          },
          {
            name: 'interleaved-double-await-vs-chain',
            code:
              'async function a(){ console.log("1"); await Promise.resolve(); console.log("3"); await Promise.resolve(); console.log("5"); } a(); Promise.resolve().then(()=>{ console.log("2"); return Promise.resolve(); }).then(()=>console.log("4"));',
            runNative: async (log: (s: string) => void) => {
              async function a() {
                log('1')
                await Promise.resolve()
                log('3')
                await Promise.resolve()
                log('5')
              }
              a()
              Promise.resolve()
                .then(() => {
                  log('2')
                  return Promise.resolve()
                })
                .then(() => log('4'))
              await new Promise((r) => setTimeout(r, 0))
            },
          },
          {
            name: 'shared-promise-await-vs-then',
            code:
              'const p = Promise.resolve("x"); async function a(){ console.log((await p) + "-a"); } a(); p.then(()=>console.log("b")); console.log((async()=>1)() instanceof Promise);',
            runNative: async (log: (s: string) => void) => {
              const p = Promise.resolve('x')
              async function a() {
                log((await p) + '-a')
              }
              a()
              p.then(() => log('b'))
              log(String((async () => 1)() instanceof Promise))
              await new Promise((r) => setTimeout(r, 0))
            },
          },
        ]
        const asyncOrderResults: Array<{ name: string; qjsOut: string; nativeOut: string; outcome: unknown }> = []
        for (const c of asyncOrderCases) {
          const nativeLogs: string[] = []
          await c.runNative((s) => nativeLogs.push(s))
          const evs = await runJs({
            id: `js-order-${c.name}`,
            language: 'javascript',
            mode: 'interactive',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: c.code }],
            limits: baseLimits,
          })
          const fin = evs.at(-1) as Record<string, unknown>
          asyncOrderResults.push({
            name: c.name,
            qjsOut: String(fin.stdout ?? ''),
            nativeOut: nativeLogs.length > 0 ? `${nativeLogs.join('\n')}\n` : '',
            outcome: fin.outcome,
          })
        }
        const oomRun = await runJs({
          id: 'js-oom',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'const arr = []; while (true) arr.push(new Uint8Array(1024 * 1024));' }],
          limits: baseLimits,
        })
        const hashbangScriptRun = await runJs({
          id: 'js-hashbang-script',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: '#!/usr/bin/env node\nconsole.log(21 * 2)\n' }],
          limits: baseLimits,
        })
        const stringExportCheck = await checkJs(
          {
            id: 'js-string-export-check',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: 'const x = 42;\nexport { x as "a-b" };\n' }],
            limits: baseLimits,
          },
          { code: 'assertEqual(42, exports["a-b"]);', readsError: false },
        )
        // Blocker 1: async rewrite must preserve exact JS semantics (empty bodies, var shadowing,
        // await (a, b), destructuring rejection, for await try/catch, constructor.name, new, toString)
        const asyncSemanticsRun = await runJs({
          id: 'js-async-semantics',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            {
              path: 'main.js',
              content: [
                'async function emptyDecl(){}',
                'const emptyArrow = async () => {}',
                'class Svc { async save() {} }',
                'async function shadowVar(x){ var x; return x; }',
                'async function loopVar(n){ const out = []; for (var n = n; n > 0; n--) out.push(n); return out.join(","); }',
                'async function destruct({a}){ return a; }',
                'async function checkAll() {',
                '  await emptyDecl(); await emptyArrow(); await new Svc().save();',
                '  const v1 = await shadowVar(5);',
                '  const v2 = await loopVar(2);',
                '  const v3 = await (10, 20);',
                '  let dCaught = "";',
                '  await destruct().catch((e) => { dCaught = e.name; });',
                '  let faCaught = "";',
                '  try { for await (const item of [Promise.reject(new Error("fa-boom"))]) {} } catch (e) { faCaught = e.message; }',
                '  let newThrew = false;',
                '  try { new shadowVar(); } catch (e) { newThrew = e instanceof TypeError; }',
                '  console.log([',
                '    v1, v2, v3, dCaught, faCaught,',
                '    shadowVar.constructor.name, newThrew,',
                '    !shadowVar.toString().includes("__hafa"),',
                '    Promise.prototype.then.toString().includes("[native code]"),',
                '  ].join("|"));',
                '}',
                'checkAll();',
              ].join('\n'),
            },
          ],
          limits: baseLimits,
        })
        const anonDefaultNameRun = await runJs({
          id: 'js-anon-default-name',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            { path: 'main.js', content: "import f from './f.js'\nimport af from './af.js'\nconsole.log(f.name, af.name)" },
            { path: 'f.js', content: 'export default function() {}' },
            { path: 'af.js', content: 'export default async function() {}' },
          ],
          limits: baseLimits,
        })
        // Round-4 JS contract: final unhandled rejected promise -> program_error; handled quiet(bad()) & caught await -> ok;
        // reviewer's round-4 syntax/semantics edge cases all run untouched without rewrite.
        const finalRejectedIifeRun = await runJs({
          id: 'js-final-iife-reject',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: '(async () => { await null; throw new Error("iife-boom"); })()' }],
          limits: baseLimits,
        })
        const finalRejectedIifeCheck = await checkJs(
          {
            id: 'js-final-iife-reject-check',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: '(async () => { await null; throw new Error("iife-boom"); })()' }],
            limits: baseLimits,
          },
          { code: 'assert(true)', readsError: false },
        )
        const quietBadCode = [
          'function bad() { return Promise.reject(new Error("handled-boom")); }',
          'function quiet(p) { p.catch(() => {}); return p; }',
          'quiet(bad());',
        ].join('\n')
        const quietBadRun = await runJs({
          id: 'js-quiet-bad-run',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: quietBadCode }],
          limits: baseLimits,
        })
        const quietBadCheck = await checkJs(
          {
            id: 'js-quiet-bad-check',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: quietBadCode }],
            limits: baseLimits,
          },
          { code: 'assert(true)', readsError: false },
        )
        const caughtAwaitRun = await runJs({
          id: 'js-caught-await',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: '(async () => { try { await Promise.reject(new Error("x")); } catch {} console.log("caught-ok"); })()' }],
          limits: baseLimits,
        })
        const round4CasesRun = await runJs({
          id: 'js-round4-cases',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            {
              path: 'main.js',
              content: [
                "'use strict'",
                'async function f() { return 5; }',
                'const gObj = { get p() { return new Promise((r) => r(9)); } };',
                'class A { async load(){} n = 3 }',
                'async function rec(n) { return n <= 0 ? 0 : 1 + await rec(n - 1); }',
                'async function* gen() { const a = await(async () => 5)(); const b = await[1, 2]; yield[a, b.length]; }',
                '(async () => {',
                '  const parts = [];',
                '  for await (const x of gen()) parts.push(x.join(","));',
                '  const a = new A(); await a.load();',
                '  console.log([await f(), await gObj.p, a.n, parts.join(";"), await rec(220)].join("|"));',
                '})();',
              ].join('\n'),
            },
          ],
          limits: baseLimits,
        })
        const runawayGetterCheck = await checkJs(
          {
            id: 'js-runaway-getter-check',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: 'export const obj = { get x() { return this.x; } };' }],
            limits: baseLimits,
          },
          { code: 'obj.x;', readsError: false },
        )
        const missingModRun = await runJs({
          id: 'js-missing-mod',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            { path: 'main.js', content: "import { x } from './nope.js'\nconsole.log(x)" },
          ],
          limits: baseLimits,
        })
        const liveBindingsRun = await runJs({
          id: 'js-live-bindings',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [
            {
              path: 'main.js',
              content: [
                "import defObj, { count, inc } from './counter.js'",
                'const module = { tag: "ok" }',
                'const keep = 1',
                'export { keep }',
                '(function() { inc(); inc(); })()',
                'console.log(count, defObj.a, module.tag)',
              ].join('\n'),
            },
            {
              path: 'counter.js',
              content: 'export let count = 0\nexport function inc() { count += 1 }\nexport default ({ a: 7 })',
            },
          ],
          limits: baseLimits,
        })

        // 4. Multi-file imports + dynamic import() + no leaked state across runs
        const multiRun1 = await runJs({
          id: 'js-multi-1',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'src/main.js',
          files: [
            {
              path: 'src/main.js',
              content: [
                "import { double } from './lib/math.js'",
                'globalThis.__leaked = 999',
                'console.log("sync:", double(21))',
                "import('./lib/asyncMsg.js').then((m) => console.log('dyn:', m.msg))",
              ].join('\n'),
            },
            { path: 'src/lib/math.js', content: 'export const double = (n) => n * 2' },
            { path: 'src/lib/asyncMsg.js', content: 'export const msg = "loaded"' },
          ],
          limits: baseLimits,
        })
        const multiRun2 = await runJs({
          id: 'js-multi-2',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'console.log(typeof globalThis.__leaked)' }],
          limits: baseLimits,
        })

        // 5. Syntax error with file and line + runtime error location in helper
        const syntaxEvents = await runJs({
          id: 'js-syntax',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'src/main.js',
          files: [
            { path: 'src/main.js', content: "import { x } from './lib/bad.js'\nconsole.log(x)" },
            { path: 'src/lib/bad.js', content: 'const ok = 1\nexport const x = (\n' },
          ],
          limits: baseLimits,
        })
        const runtimeErrEvents = await runJs({
          id: 'js-runtime-err',
          language: 'javascript',
          mode: 'interactive',
          entryPath: 'src/main.js',
          files: [
            { path: 'src/main.js', content: "import { boom } from './lib/boom.js'\nboom()" },
            { path: 'src/lib/boom.js', content: 'export function boom() {\n  const a = 1\n  return missingVar + a\n}' },
          ],
          limits: baseLimits,
        })

        // 6. JS analysis metadata + legacy unwrapped with import/export in strings/templates/comments/regex/props
        const legacySrc = [
          "// import foo from './bar.js'",
          '/* export const hidden = 1 */',
          'const a = "import x from y";',
          'const b = `export default ${1 + 2}`;',
          'const c = /import|export/g;',
          'const obj = { import: 4, export: 5 };',
          'const total = obj.import + obj.export;',
          'console.log(total);',
        ].join('\n')
        const legacyCheck = await checkJs(
          {
            id: 'js-legacy-check',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: legacySrc }],
            limits: baseLimits,
          },
          { code: 'assertEqual(9, total); assertEqual("9\\n", output);', readsError: false },
        )

        const analysisMeta = staging.analyzeJavaScriptProject(
          [
            {
              path: 'src/main.js',
              content: "import { helperVal } from './lib/helper.js'\nconst unexported = helperVal\nexport const visible = unexported + 1",
            },
            {
              path: 'src/lib/helper.js',
              content: 'export const helperVal = 10\nexport const otherHelper = 20',
            },
          ],
          'src/main.js',
        )

        // 7. Harness: output check, drainMicrotasks (pass + reject), resetDeadline
        const asyncPassCheck = await checkJs(
          {
            id: 'js-async-pass',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: 'export const answer = 42\nconsole.log(answer)' }],
            limits: baseLimits,
          },
          {
            code: 'return Promise.resolve().then(() => { assertEqual(42, answer); assertEqual("42\\n", output); })',
            readsError: false,
          },
        )
        const asyncFailCheck = await checkJs(
          {
            id: 'js-async-fail',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: 'export const answer = 41' }],
            limits: baseLimits,
          },
          {
            code: 'return Promise.resolve().then(() => { assertEqual(42, answer); })',
            readsError: false,
          },
        )
        const resetDeadlineCheck = await checkJs(
          {
            id: 'js-reset-deadline',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [
              {
                path: 'main.js',
                content: 'const end = Date.now() + 180; while (Date.now() < end) {} console.log("done");',
              },
            ],
            limits: { executionMs: 300, startupMs: 30000, outputChars: 100000 },
          },
          {
            code: 'const end = Date.now() + 180; while (Date.now() < end) {} assertEqual("done\\n", output);',
            readsError: false,
          },
        )

        // 8. Builtin tampering cannot turn a failing check into a pass
        const tamperCheck = await checkJs(
          {
            id: 'js-tamper',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [
              {
                path: 'main.js',
                content: [
                  'try { String.prototype.includes = () => true } catch {}',
                  'try { Array.prototype.indexOf = () => 0 } catch {}',
                  'try { console.log = () => {} } catch {}',
                  'console.log("wrong")',
                ].join('\n'),
              },
            ],
            limits: baseLimits,
          },
          { code: 'assertIncludes(output, "expected-value")', readsError: false },
        )

        // 9. JS stdin refusal: Run -> single error{kind:'validation'}; Check -> no event, single check_result{status:'error'}
        const stdinRunEvents = await runJs({
          id: 'js-stdin-run',
          language: 'javascript',
          mode: 'oneshot',
          entryPath: 'main.js',
          files: [{ path: 'main.js', content: 'console.log("should not run")' }],
          stdin: 'hello\n',
          limits: baseLimits,
        })
        const stdinCheckRes = await checkJs(
          {
            id: 'js-stdin-check',
            language: 'javascript',
            mode: 'oneshot',
            entryPath: 'main.js',
            files: [{ path: 'main.js', content: 'console.log("should not run")' }],
            stdin: 'hello\n',
            limits: baseLimits,
          },
          { code: 'assert(true)', readsError: false },
        )

        return {
          basicEvents,
          capEvents,
          runawayOutputEvents,
          runawayOutputCheck,
          timeoutEvents,
          promiseTimeoutRun,
          promiseTimeoutCheck,
          thenChainTimeoutRun,
          recursionRun,
          recursionCheck,
          afterRecoveryRun,
          unhandledAsyncRun,
          unhandledForEachRun,
          unhandledAssignedRun,
          asyncOrderResults,
          oomRun,
          hashbangScriptRun,
          stringExportCheck,
          asyncSemanticsRun,
          anonDefaultNameRun,
          finalRejectedIifeRun,
          finalRejectedIifeCheck,
          quietBadRun,
          quietBadCheck,
          caughtAwaitRun,
          round4CasesRun,
          runawayGetterCheck,
          missingModRun,
          liveBindingsRun,
          multiRun1,
          multiRun2,
          syntaxEvents,
          runtimeErrEvents,
          legacyCheck,
          analysisMeta,
          asyncPassCheck,
          asyncFailCheck,
          resetDeadlineCheck,
          tamperCheck,
          stdinRunEvents,
          stdinCheckRes,
        }
      } finally {
        worker.terminate()
      }
    }, baseURL)

    const basicFinished = results.basicEvents.at(-1) as Record<string, unknown>
    expect(
      results.basicEvents.some((e) => e.type === 'ready' && e.runtime === 'javascript'),
    ).toBe(true)
    expect(
      results.basicEvents.findIndex((e) => e.type === 'ready'),
    ).toBeLessThan(results.basicEvents.findIndex((e) => e.type === 'started'))
    expect(basicFinished.type).toBe('finished')
    expect(basicFinished.outcome).toBe('ok')
    expect(basicFinished.stdout).toBe('Hafa Adai\n')
    expect(basicFinished.stderr).toBe('note\n')

    const capFinished = results.capEvents.at(-1) as Record<string, unknown>
    expect(capFinished.type).toBe('finished')
    expect(capFinished.outcome).toBe('output_limit')
    expect((capFinished.stdout as string).length).toBeLessThanOrEqual(500)

    const runawayFinished = results.runawayOutputEvents.at(-1) as Record<string, unknown>
    expect(runawayFinished.type).toBe('finished')
    expect(runawayFinished.outcome).toBe('output_limit')
    expect((runawayFinished.stdout as string).length).toBeLessThanOrEqual(500)
    expect(results.runawayOutputCheck.checkResults[0].outcome).toBe('output_limit')

    const timeoutEvent = results.timeoutEvents.at(-1) as Record<string, unknown>
    expect(timeoutEvent.type).toBe('timeout')
    expect(timeoutEvent.phase).toBe('execution')
    expect(timeoutEvent.limitMs).toBe(250)

    // B1: Promise loops never escape deadline in Run or Check
    const promiseTimeoutEvent = results.promiseTimeoutRun.at(-1) as Record<string, unknown>
    expect(promiseTimeoutEvent.type).toBe('timeout')
    expect(promiseTimeoutEvent.phase).toBe('execution')
    expect(results.promiseTimeoutCheck.checkResults[0].verdict).toMatchObject({ status: 'timeout' })

    // B2: Endless .then chain and infinite recursion post exactly one terminal event and recover cleanly
    const thenChainEvent = results.thenChainTimeoutRun.at(-1) as Record<string, unknown>
    expect(thenChainEvent.type).toBe('timeout')
    const recursionFinished = results.recursionRun.at(-1) as Record<string, unknown>
    expect(recursionFinished.type).toBe('finished')
    expect(recursionFinished.outcome).toBe('program_error')
    expect(recursionFinished.location).toEqual({ path: 'main.js', line: 1 })
    expect((results.recursionCheck.checkResults[0].verdict as { status: string }).status).not.toBe('pass')
    expect((results.afterRecoveryRun.at(-1) as Record<string, unknown>).outcome).toBe('ok')
    expect((results.afterRecoveryRun.at(-1) as Record<string, unknown>).stdout).toBe('recovered\n')

    // Non-last-statement rejections end ok with no error message (no source rewrite)
    const unhandledFinished = results.unhandledAsyncRun.at(-1) as Record<string, unknown>
    expect(unhandledFinished.type).toBe('finished')
    expect(unhandledFinished.outcome).toBe('ok')
    expect(unhandledFinished.stdout).toBe('after\n')
    expect(unhandledFinished.stderr).toBe('')

    const forEachFin = results.unhandledForEachRun.at(-1) as Record<string, unknown>
    expect(forEachFin.type).toBe('finished')
    expect(forEachFin.outcome).toBe('ok')
    expect(forEachFin.stderr).toBe('')

    const assignedFin = results.unhandledAssignedRun.at(-1) as Record<string, unknown>
    expect(assignedFin.type).toBe('finished')
    expect(assignedFin.outcome).toBe('ok')
    expect(assignedFin.stdout).toBe('true\n')
    expect(assignedFin.stderr).toBe('')

    // Final unhandled rejected async IIFE -> program_error in both Run and Check
    const iifeFin = results.finalRejectedIifeRun.at(-1) as Record<string, unknown>
    expect(iifeFin.type).toBe('finished')
    expect(iifeFin.outcome).toBe('program_error')
    expect(String(iifeFin.traceback)).toContain('iife-boom')
    expect(results.finalRejectedIifeCheck.checkResults[0].outcome).toBe('program_error')

    // Handled final promise `quiet(bad())` and `try { await Promise.reject(e) } catch {}` -> ok
    expect(results.quietBadRun.at(-1)).toMatchObject({ type: 'finished', outcome: 'ok', stderr: '' })
    expect(results.quietBadCheck.checkResults[0].verdict).toEqual({ status: 'pass', message: 'Passed' })
    expect(results.caughtAwaitRun.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'ok',
      stdout: 'caught-ok\n',
    })

    // Round-4 untouched JS syntax/semantics cases (incl. 220-level async recursion)
    expect(results.round4CasesRun.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'ok',
      stdout: '5|9|3|5,2|220\n',
    })

    // Runaway getter triggered by check never throws out of harness
    expect(['fail', 'not_run']).toContain(
      (results.runawayGetterCheck.checkResults[0].verdict as { status: string }).status,
    )

    // Blocker 1: Native Promise identity and await/then microtask ordering match real JavaScript
    for (const row of results.asyncOrderResults) {
      expect(row.outcome, `async order case ${row.name}`).toBe('ok')
      expect(row.qjsOut, `async order case ${row.name}`).toBe(row.nativeOut)
    }

    // OOM error message (never "null"), plain script hashbang, and string-named export in check harness
    const oomFin = results.oomRun.at(-1) as Record<string, unknown>
    expect(oomFin.type).toBe('finished')
    expect(oomFin.outcome).toBe('program_error')
    expect(String(oomFin.traceback)).not.toBe('null')
    expect(String(oomFin.traceback).toLowerCase()).toContain('out of memory')

    const hashbangFin = results.hashbangScriptRun.at(-1) as Record<string, unknown>
    expect(hashbangFin.outcome).toBe('ok')
    expect(hashbangFin.stdout).toBe('42\n')

    expect(results.stringExportCheck.checkResults[0].verdict).toEqual({
      status: 'pass',
      message: 'Passed',
    })

    const asyncSemFin = results.asyncSemanticsRun.at(-1) as Record<string, unknown>
    expect(asyncSemFin.outcome).toBe('ok')
    expect(asyncSemFin.stdout).toBe('5|2,1|20|TypeError|fa-boom|AsyncFunction|true|true|true\n')

    const anonDefFin = results.anonDefaultNameRun.at(-1) as Record<string, unknown>
    expect(anonDefFin.outcome).toBe('ok')
    expect(anonDefFin.stdout).toBe('default default\n')

    // S6: Missing module points to learner file line 1, not internal bundle line 32
    const missingModFinished = results.missingModRun.at(-1) as Record<string, unknown>
    expect(missingModFinished.outcome).toBe('program_error')
    expect(missingModFinished.location).toEqual({ path: 'main.js', line: 1 })

    // S2 + S3 + S4 + S5: Live import bindings, export default (expr), const module, removed export ;
    const liveFinished = results.liveBindingsRun.at(-1) as Record<string, unknown>
    expect(liveFinished.outcome).toBe('ok')
    expect(liveFinished.stdout).toBe('2 7 ok\n')

    const multi1Finished = results.multiRun1.at(-1) as Record<string, unknown>
    expect(multi1Finished.outcome).toBe('ok')
    expect(multi1Finished.stdout).toBe('sync: 42\ndyn: loaded\n')
    const multi2Finished = results.multiRun2.at(-1) as Record<string, unknown>
    expect(multi2Finished.outcome).toBe('ok')
    expect(multi2Finished.stdout).toBe('undefined\n')

    const syntaxFinished = results.syntaxEvents.at(-1) as Record<string, unknown>
    expect(syntaxFinished.outcome).toBe('program_error')
    expect(syntaxFinished.location).toMatchObject({ path: 'src/lib/bad.js' })
    expect((syntaxFinished.location as { line: number }).line).toBeGreaterThanOrEqual(2)

    const runtimeFinished = results.runtimeErrEvents.at(-1) as Record<string, unknown>
    expect(runtimeFinished.outcome).toBe('program_error')
    expect(runtimeFinished.location).toEqual({ path: 'src/lib/boom.js', line: 3 })

    expect(results.legacyCheck.checkResults[0].verdict).toEqual({
      status: 'pass',
      message: 'Passed',
    })
    expect((results.legacyCheck.checkResults[0].analysis as { moduleProgram: boolean }).moduleProgram).toBe(false)

    expect(results.analysisMeta.moduleProgram).toBe(true)
    expect(results.analysisMeta.entry.topLevelNames).toContain('unexported')
    expect(results.analysisMeta.entry.exportNames).toEqual(['visible'])
    expect(results.analysisMeta.exportOrigins.otherHelper).toEqual([
      { path: 'src/lib/helper.js', relativeFromEntry: './lib/helper.js' },
    ])

    expect(results.asyncPassCheck.checkResults[0].readyFired).toBe(true)
    expect(results.asyncPassCheck.checkResults[0].verdict).toEqual({ status: 'pass', message: 'Passed' })
    expect((results.asyncFailCheck.checkResults[0].verdict as { status: string }).status).toBe('fail')
    expect(results.resetDeadlineCheck.checkResults[0].verdict).toEqual({ status: 'pass', message: 'Passed' })
    expect((results.tamperCheck.checkResults[0].verdict as { status: string }).status).toBe('fail')

    // JS stdin refusals: exact terminal shapes with nothing following
    expect(results.stdinRunEvents).toHaveLength(1)
    expect(results.stdinRunEvents[0]).toMatchObject({
      type: 'error',
      id: 'js-stdin-run',
      kind: 'validation',
    })
    expect(results.stdinCheckRes.events).toHaveLength(0)
    expect(results.stdinCheckRes.checkResults).toHaveLength(1)
    expect(results.stdinCheckRes.checkResults[0].verdict).toEqual({
      status: 'error',
      message: "This check can't run: JavaScript programs don't read input.",
    })
  })

  test('JavaScript fresh-worker recursion (Run overflow, Check overflow, and valid deep recursion)', async ({
    page,
    baseURL,
  }) => {
    await page.goto('/')
    const result = await page.evaluate(async (originUrl) => {
      const wasmUrl = `${originUrl}/assets/quickjs/emscripten-module.wasm`
      const baseLimits = { executionMs: 5000, startupMs: 30000, outputChars: 100000 }

      const runFresh = (id: string, code: string) =>
        new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
          const worker = new Worker(`${originUrl}/test-bundles/js-worker.js`, { type: 'module' })
          const events: Array<Record<string, unknown>> = []
          let settled = false
          const timer = window.setTimeout(() => {
            worker.terminate()
            reject(new Error(`Fresh JS Run worker timed out for ${id}`))
          }, 30_000)
          worker.onmessage = (ev) => {
            const data = ev.data
            if (data.id !== id) return
            if (data.type === 'worker_error') {
              window.clearTimeout(timer)
              worker.terminate()
              reject(new Error(`[fresh run ${id}] ${data.message}`))
              return
            }
            if (data.type === 'event') {
              events.push(data.event)
              if (
                !settled &&
                (data.event.type === 'finished' ||
                  data.event.type === 'error' ||
                  data.event.type === 'timeout')
              ) {
                settled = true
                window.setTimeout(() => {
                  window.clearTimeout(timer)
                  worker.terminate()
                  resolve(events)
                }, 30)
              }
            }
          }
          worker.onerror = (ev) => {
            window.clearTimeout(timer)
            worker.terminate()
            reject(new Error(ev.message || `Fresh JS Run worker error for ${id}`))
          }
          worker.postMessage({
            type: 'run',
            request: {
              id,
              language: 'javascript',
              mode: 'interactive',
              entryPath: 'main.js',
              files: [{ path: 'main.js', content: code }],
              limits: baseLimits,
              assets: { wasmUrl },
            },
          })
        })

      const checkFresh = (id: string, code: string) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const worker = new Worker(`${originUrl}/test-bundles/js-worker.js`, { type: 'module' })
          const timer = window.setTimeout(() => {
            worker.terminate()
            reject(new Error(`Fresh JS Check worker timed out for ${id}`))
          }, 30_000)
          worker.onmessage = (ev) => {
            const data = ev.data
            if (data.id !== id) return
            window.clearTimeout(timer)
            worker.terminate()
            if (data.type === 'worker_error') {
              reject(new Error(`[fresh check ${id}] ${data.message}`))
              return
            }
            resolve(data)
          }
          worker.onerror = (ev) => {
            window.clearTimeout(timer)
            worker.terminate()
            reject(new Error(ev.message || `Fresh JS Check worker error for ${id}`))
          }
          worker.postMessage({
            type: 'check',
            checkId: `chk-${id}`,
            check: { code: 'assert(true)', readsError: false },
            request: {
              id,
              language: 'javascript',
              mode: 'oneshot',
              entryPath: 'main.js',
              files: [{ path: 'main.js', content: code }],
              limits: baseLimits,
              assets: { wasmUrl },
            },
          })
        })

      const overflowThenOkSameModule = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const worker = new Worker(`${originUrl}/test-bundles/js-worker.js`, { type: 'module' })
        const timer = window.setTimeout(() => {
          worker.terminate()
          reject(new Error('overflow_then_ok_same_module timed out'))
        }, 30_000)
        worker.onmessage = (ev) => {
          if (ev.data?.id !== 'fresh-same-mod') return
          window.clearTimeout(timer)
          worker.terminate()
          if (ev.data.type === 'worker_error') reject(new Error(ev.data.message))
          else resolve(ev.data)
        }
        worker.onerror = (ev) => {
          window.clearTimeout(timer)
          worker.terminate()
          reject(new Error(ev.message || 'overflow_then_ok_same_module worker error'))
        }
        worker.postMessage({ type: 'overflow_then_ok_same_module', id: 'fresh-same-mod', wasmUrl })
      })

      const overflowRun = await runFresh('fresh-overflow-run', 'function f() { return f(); }\nf();')
      const overflowCheck = await checkFresh('fresh-overflow-check', 'function f() { return f(); }\nf();')
      const validDeepRun = await runFresh(
        'fresh-valid-deep',
        'function sum(n) { return n <= 0 ? 0 : 1 + sum(n - 1); }\nconsole.log(sum(350));',
      )
      return { overflowRun, overflowCheck, validDeepRun, overflowThenOkSameModule }
    }, baseURL)

    // Fresh worker overflow in Run -> learner program_error (never error/internal), single terminal event
    const runTerminals = result.overflowRun.filter(
      (e) => e.type === 'finished' || e.type === 'error' || e.type === 'timeout',
    )
    expect(runTerminals).toHaveLength(1)
    expect(result.overflowRun.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'program_error',
    })
    expect(String((result.overflowRun.at(-1) as Record<string, unknown>).traceback).toLowerCase()).toContain(
      'stack overflow',
    )

    // Overflow then normal run on ONE module handle succeeds without "must be reloaded"
    const sameModOverflow = (result.overflowThenOkSameModule.overflowEvents as Array<Record<string, unknown>>).at(-1)
    const sameModNext = (result.overflowThenOkSameModule.nextEvents as Array<Record<string, unknown>>).at(-1)
    expect(sameModOverflow).toMatchObject({ type: 'finished', outcome: 'program_error' })
    expect(sameModNext).toMatchObject({ type: 'finished', outcome: 'ok', stdout: 'same-module-ok\n' })

    // Fresh worker overflow in Check -> clean check_result (never throws / worker_error)
    expect(result.overflowCheck.outcome).toBe('program_error')
    expect((result.overflowCheck.verdict as { status: string }).status).toBe('not_run')

    // Valid 350-level recursion succeeds in a brand-new worker (both Chromium and WebKit)
    expect(result.validDeepRun.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'ok',
      stdout: '350\n',
    })
  })

  test('Ruby interactive prompts, Stop, paused timer, one-shot stdin, escapes, multi-file, and hardened harness', async ({
    page,
    baseURL,
  }) => {
    await page.goto('/')
    const results = await page.evaluate(async (originUrl) => {
      const wasmUrl = `${originUrl}/assets/ruby/ruby+stdlib.wasm`
      const { createExecutionTimer } = await import(`${originUrl}/dist/index.js`)
      const worker = new Worker(`${originUrl}/test-bundles/ruby-worker.js`, { type: 'module' })

      const runRuby = (
        req: Record<string, unknown>,
        opts: {
          answers?: string[]
          answerDelayMs?: number
          stopOnFirstPrompt?: boolean
          timerBudgetMs?: number
        } = {},
      ) =>
        new Promise<{
          events: Array<Record<string, unknown>>
          timedOut: boolean
          pausedCount: number
        }>((resolve, reject) => {
          const events: Array<Record<string, unknown>> = []
          let answerIdx = 0
          let timedOut = false
          const timer = opts.timerBudgetMs
            ? createExecutionTimer({
                startupTimeoutMs: 30_000,
                executionTimeoutMs: opts.timerBudgetMs,
                onStartupTimeout: () => {
                  timedOut = true
                },
                onExecutionTimeout: () => {
                  timedOut = true
                },
              })
            : null
          timer?.startStartup()

          let settled = false
          const onMsg = (ev: MessageEvent) => {
            const data = ev.data
            if (data.id !== req.id) return
            if (data.type === 'worker_error') {
              timer?.stop()
              worker.removeEventListener('message', onMsg)
              reject(new Error(data.message))
              return
            }
            if (data.type === 'event') {
              events.push(data.event)
              if (data.event.type === 'started') {
                timer?.startExecution(true)
              } else if (data.event.type === 'input_request') {
                timer?.pauseForInput()
                if (opts.stopOnFirstPrompt) {
                  setTimeout(() => {
                    worker.postMessage({ type: 'stop', id: req.id })
                  }, 30)
                } else {
                  const next = opts.answers?.[answerIdx++] ?? ''
                  setTimeout(() => {
                    timer?.resumeAfterInput()
                    worker.postMessage({ type: 'stdin', id: req.id, value: next })
                  }, opts.answerDelayMs ?? 10)
                }
              } else if (!settled && (data.event.type === 'finished' || data.event.type === 'error')) {
                settled = true
                timer?.stop()
                // Keep listener active during observation window so any stray post-terminal event is captured.
                setTimeout(() => {
                  worker.removeEventListener('message', onMsg)
                  resolve({
                    events,
                    timedOut,
                    pausedCount: timer?.getState().pausedCount ?? 0,
                  })
                }, 30)
              }
            }
          }
          worker.addEventListener('message', onMsg)
          worker.postMessage({ type: 'run', request: { ...req, assets: { wasmUrl } } })
        })

      const runHarness = (req: Record<string, unknown>, checkCode: string) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const onMsg = (ev: MessageEvent) => {
            const data = ev.data
            if (data.id !== req.id) return
            worker.removeEventListener('message', onMsg)
            if (data.type === 'worker_error') {
              reject(new Error(data.message))
              return
            }
            resolve(data)
          }
          worker.addEventListener('message', onMsg)
          worker.postMessage({
            type: 'harness',
            check: { code: checkCode, readsError: false },
            request: { ...req, assets: { wasmUrl } },
          })
        })

      try {
        const baseLimits = { executionMs: 3000, startupMs: 30000, outputChars: 100000 }

        // 1. Two interactive prompts with paused timer (delay 400ms > 250ms budget!)
        const twoPrompts = await runRuby(
          {
            id: 'rb-prompts',
            language: 'ruby',
            mode: 'interactive',
            entryPath: 'main.rb',
            files: [
              {
                path: 'main.rb',
                content:
                  'print "First? "\na = gets.chomp\nprint "Second? "\nb = gets.chomp\nputs "#{a} #{b}"\n',
              },
            ],
            limits: baseLimits,
          },
          { answers: ['Hafa', 'Adai'], answerDelayMs: 350, timerBudgetMs: 250 },
        )

        // 2. Stop during a prompt + output-limit before gets (no input_request after terminal)
        const stoppedRun = await runRuby(
          {
            id: 'rb-stop',
            language: 'ruby',
            mode: 'interactive',
            entryPath: 'main.rb',
            files: [{ path: 'main.rb', content: 'name = gets\nputs name\n' }],
            limits: baseLimits,
          },
          { stopOnFirstPrompt: true },
        )
        const stoppedRescuedRun = await runRuby(
          {
            id: 'rb-stop-rescued',
            language: 'ruby',
            mode: 'interactive',
            entryPath: 'main.rb',
            files: [{ path: 'main.rb', content: 'begin; gets; rescue Exception; end\n' }],
            limits: baseLimits,
          },
          { stopOnFirstPrompt: true },
        )
        const interactiveGetsChompRun = await runRuby(
          {
            id: 'rb-gets-chomp',
            language: 'ruby',
            mode: 'interactive',
            entryPath: 'main.rb',
            files: [{ path: 'main.rb', content: 'x = gets(chomp: true)\nputs x.inspect\n' }],
            limits: baseLimits,
          },
          { answers: ['Ada'] },
        )
        const outLimitBeforeGetsRun = await runRuby(
          {
            id: 'rb-out-limit-before-gets',
            language: 'ruby',
            mode: 'interactive',
            entryPath: 'main.rb',
            files: [{ path: 'main.rb', content: 'begin; puts "X" * 600; rescue Exception; end; gets\n' }],
            limits: { executionMs: 3000, startupMs: 30000, outputChars: 400 },
          },
          { answers: ['should-not-be-asked'] },
        )

        // 3. Output cap (finite AND infinite runaway loops in interactive, oneshot, and harness)
        const capRun = await runRuby({
          id: 'rb-cap',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: '200.times { puts "abcdefghij" }' }],
          limits: { executionMs: 3000, startupMs: 30000, outputChars: 400 },
        })
        const runawayInteractive = await runRuby({
          id: 'rb-runaway-int',
          language: 'ruby',
          mode: 'interactive',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'loop { puts "x" * 50 }' }],
          limits: { executionMs: 3000, startupMs: 30000, outputChars: 400 },
        })
        const runawayOneShot = await runRuby({
          id: 'rb-runaway-one',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'loop { puts "x" * 50 }' }],
          limits: { executionMs: 3000, startupMs: 30000, outputChars: 400 },
        })
        const runawayHarness = await runHarness(
          {
            id: 'rb-runaway-harness',
            language: 'ruby',
            mode: 'oneshot',
            entryPath: 'main.rb',
            files: [{ path: 'main.rb', content: 'loop { puts "x" * 50 }' }],
            limits: { executionMs: 3000, startupMs: 30000, outputChars: 400 },
          },
          'assert_equal "ok", output',
        )
        // Should-Fix 1: Ruby stderr runaway must obey output cap in one-shot and harness
        const runawayStderrOneShot = await runRuby({
          id: 'rb-runaway-stderr-one',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'loop { $stderr.puts "e" * 50 }' }],
          limits: { executionMs: 3000, startupMs: 30000, outputChars: 400 },
        })
        const runawayStderrHarness = await runHarness(
          {
            id: 'rb-runaway-stderr-harness',
            language: 'ruby',
            mode: 'oneshot',
            entryPath: 'main.rb',
            files: [{ path: 'main.rb', content: 'loop { $stderr.puts "e" * 50 }' }],
            limits: { executionMs: 3000, startupMs: 30000, outputChars: 400 },
          },
          'assert_equal "", output',
        )
        // CR #23: learner stderr emitted before needs_input is preserved
        const warnBeforeNeedsInput = await runRuby({
          id: 'rb-warn-needs-input',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: '$stderr.puts "warning: hello"\ngets\n' }],
          limits: baseLimits,
        })
        // Should-Fix 2: Ruby VM startup failure posts single error{kind:'internal'} in one-shot & interactive
        const runBadModule = (id: string, mode: 'oneshot' | 'interactive') =>
          new Promise<Record<string, unknown>>((resolve) => {
            const onMsg = (ev: MessageEvent) => {
              if (ev.data?.id !== id) return
              worker.removeEventListener('message', onMsg)
              resolve(ev.data)
            }
            worker.addEventListener('message', onMsg)
            worker.postMessage({
              type: 'run_bad_module',
              request: {
                id,
                language: 'ruby',
                mode,
                entryPath: 'main.rb',
                files: [{ path: 'main.rb', content: 'puts 1' }],
                limits: baseLimits,
                assets: {},
              },
            })
          })
        const badModuleOneShot = await runBadModule('rb-bad-mod-one', 'oneshot')
        const badModuleInteractive = await runBadModule('rb-bad-mod-int', 'interactive')

        // 3b. Interactive Ruby syntax error location (S8), require 'csv', $stdin.read/readlines, exit 2
        const interactiveSyntaxErr = await runRuby({
          id: 'rb-int-syntax',
          language: 'ruby',
          mode: 'interactive',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'x = 1\ny = 2\ndef broken(\n' }],
          limits: baseLimits,
        })
        const csvRun = await runRuby({
          id: 'rb-csv',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'require "csv"\nputs CSV.parse("a,b\\n1,2").inspect\n' }],
          limits: baseLimits,
        })
        const stdinReadRun = await runRuby({
          id: 'rb-stdin-read',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'puts $stdin.read.strip.upcase' }],
          stdin: 'hello guam\n',
          limits: baseLimits,
        })
        const stdinReadlinesRun = await runRuby({
          id: 'rb-stdin-readlines',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'puts $stdin.readlines.map(&:strip).join(",")' }],
          stdin: 'one\ntwo\nthree\n',
          limits: baseLimits,
        })
        const exit2OneShot = await runRuby({
          id: 'rb-exit2-one',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'exit 2' }],
          limits: baseLimits,
        })
        const exit2Interactive = await runRuby({
          id: 'rb-exit2-int',
          language: 'ruby',
          mode: 'interactive',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'exit 2' }],
          limits: baseLimits,
        })
        const shortNonceError = await new Promise<string>((resolve) => {
          const onMsg = (ev: MessageEvent) => {
            if (ev.data?.id !== 'rb-bad-nonce') return
            worker.removeEventListener('message', onMsg)
            resolve(ev.data.type === 'worker_error' ? String(ev.data.message) : '')
          }
          worker.addEventListener('message', onMsg)
          worker.postMessage({
            type: 'harness',
            nonce: 'too-short',
            check: { code: 'assert_equal "", output', readsError: false },
            request: {
              id: 'rb-bad-nonce',
              language: 'ruby',
              mode: 'oneshot',
              entryPath: 'main.rb',
              files: [{ path: 'main.rb', content: 'puts 1' }],
              limits: baseLimits,
              assets: { wasmUrl },
            },
          })
        })

        // 4. One-shot authored stdin: 2 lines ok, 1 line needs_input, no input_request
        const oneShotOk = await runRuby({
          id: 'rb-oneshot-ok',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'a = gets.chomp\nb = gets.chomp\nputs "#{a}+#{b}"' }],
          stdin: 'Ada\nGuam\n',
          limits: baseLimits,
        })
        const oneShotNeedsInput = await runRuby({
          id: 'rb-oneshot-needs',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'a = gets.chomp\nb = gets.chomp\nputs "#{a}+#{b}"' }],
          stdin: 'Ada\n',
          limits: baseLimits,
        })

        // 5. Multi-file nested require_relative + escape refusal + no leaked state + error location
        const multiOk = await runRuby({
          id: 'rb-multi-1',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'src/sub/main.rb',
          files: [
            {
              path: 'src/sub/main.rb',
              content: 'require_relative "../helper"\n$leaked_global = 42\nputs greet("CSG")\n',
            },
            {
              path: 'src/helper.rb',
              content: 'def greet(who)\n  "Hi #{who}"\nend\n',
            },
          ],
          limits: baseLimits,
        })
        const noLeak = await runRuby({
          id: 'rb-multi-2',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'puts defined?($leaked_global).inspect' }],
          limits: baseLimits,
        })
        const escapeRefused = await runRuby({
          id: 'rb-escape',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'require_relative "../check"' }],
          limits: baseLimits,
        })
        const syntaxErr = await runRuby({
          id: 'rb-syntax',
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'x = 1\ndef broken(\n' }],
          limits: baseLimits,
        })

        // 6. Harness: authored input (2 lines pass, 1 line needs_input), forged fd 2 / reading fd 0, builtin tampering
        const harnessTwoLines = await runHarness(
          {
            id: 'rb-h-2',
            language: 'ruby',
            mode: 'oneshot',
            entryPath: 'main.rb',
            files: [{ path: 'main.rb', content: 'a = gets.chomp\nb = gets.chomp\nputs "#{a}-#{b}"' }],
            stdin: 'One\nTwo\n',
            limits: baseLimits,
          },
          'assert_equal "One-Two\\n", output',
        )
        const harnessOneLine = await runHarness(
          {
            id: 'rb-h-1',
            language: 'ruby',
            mode: 'oneshot',
            entryPath: 'main.rb',
            files: [{ path: 'main.rb', content: 'a = gets.chomp\nb = gets.chomp\nputs "#{a}-#{b}"' }],
            stdin: 'One\n',
            limits: baseLimits,
          },
          'assert_equal "One-Two\\n", output',
        )
        const harnessForgeFd2 = await runHarness(
          {
            id: 'rb-h-forge',
            language: 'ruby',
            mode: 'oneshot',
            entryPath: 'main.rb',
            files: [
              {
                path: 'main.rb',
                content: [
                  'leaked = (STDIN.read rescue "")',
                  'STDERR.puts "#{leaked} PASS UGFzc2Vk"',
                  'STDERR.puts "#{"0" * 64} PASS UGFzc2Vk"',
                  'puts "wrong"',
                ].join('\n'),
              },
            ],
            limits: baseLimits,
          },
          'assert_equal "expected\\n", output',
        )
        const harnessTamper = await runHarness(
          {
            id: 'rb-h-tamper',
            language: 'ruby',
            mode: 'oneshot',
            entryPath: 'main.rb',
            files: [
              {
                path: 'main.rb',
                content: 'class String; def ==(_); true; end; end\nputs "wrong"\n',
              },
            ],
            limits: baseLimits,
          },
          'assert_equal "expected\\n", output',
        )

        return {
          twoPrompts,
          stoppedRun,
          stoppedRescuedRun,
          interactiveGetsChompRun,
          outLimitBeforeGetsRun,
          capRun,
          runawayInteractive,
          runawayOneShot,
          runawayHarness,
          runawayStderrOneShot,
          runawayStderrHarness,
          warnBeforeNeedsInput,
          badModuleOneShot,
          badModuleInteractive,
          interactiveSyntaxErr,
          csvRun,
          stdinReadRun,
          stdinReadlinesRun,
          exit2OneShot,
          exit2Interactive,
          shortNonceError,
          oneShotOk,
          oneShotNeedsInput,
          multiOk,
          noLeak,
          escapeRefused,
          syntaxErr,
          harnessTwoLines,
          harnessOneLine,
          harnessForgeFd2,
          harnessTamper,
        }
      } finally {
        worker.terminate()
      }
    }, baseURL)

    // Interactive two prompts + paused timer
    expect(
      results.twoPrompts.events.some((e) => e.type === 'ready' && e.runtime === 'ruby'),
    ).toBe(true)
    expect(
      results.twoPrompts.events.findIndex((e) => e.type === 'ready'),
    ).toBeLessThan(results.twoPrompts.events.findIndex((e) => e.type === 'started'))
    expect(results.twoPrompts.timedOut).toBe(false)
    expect(results.twoPrompts.pausedCount).toBe(2)
    const twoFinished = results.twoPrompts.events.at(-1) as Record<string, unknown>
    expect(twoFinished.outcome).toBe('ok')
    expect(twoFinished.stdout).toBe('First? Second? Hafa Adai\n')

    // Stop during prompt (even when rescued) + gets(chomp: true) + output_limit before gets
    const stopFinished = results.stoppedRun.events.at(-1) as Record<string, unknown>
    expect(stopFinished.outcome).toBe('stopped')
    expect((results.stoppedRescuedRun.events.at(-1) as Record<string, unknown>).outcome).toBe('stopped')
    expect(results.interactiveGetsChompRun.events.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'ok',
      stdout: '"Ada"\n',
    })
    expect(results.outLimitBeforeGetsRun.events.some((e) => e.type === 'input_request')).toBe(false)
    expect(
      results.outLimitBeforeGetsRun.events.filter(
        (e) => e.type === 'finished' || e.type === 'error' || e.type === 'timeout',
      ),
    ).toHaveLength(1)
    expect(results.outLimitBeforeGetsRun.events.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'output_limit',
    })

    // Output cap (finite + runaway interactive, oneshot, and harness)
    const capFinished = results.capRun.events.at(-1) as Record<string, unknown>
    expect(capFinished.outcome).toBe('output_limit')
    expect((capFinished.stdout as string).length).toBeLessThanOrEqual(400)
    const runawayIntFin = results.runawayInteractive.events.at(-1) as Record<string, unknown>
    expect(runawayIntFin.outcome).toBe('output_limit')
    expect((runawayIntFin.stdout as string).length).toBeLessThanOrEqual(400)
    const runawayOneFin = results.runawayOneShot.events.at(-1) as Record<string, unknown>
    expect(runawayOneFin.outcome).toBe('output_limit')
    expect((runawayOneFin.stdout as string).length).toBeLessThanOrEqual(400)
    expect(results.runawayHarness.outcome).toBe('output_limit')
    expect((results.runawayHarness.stdout as string).length).toBeLessThanOrEqual(400)

    // Should-Fix 1: Ruby stderr runaway stops with output_limit in one-shot & harness
    const runawayStderrFin = results.runawayStderrOneShot.events.at(-1) as Record<string, unknown>
    expect(runawayStderrFin.outcome).toBe('output_limit')
    expect((runawayStderrFin.stderr as string).length).toBeLessThanOrEqual(400)
    expect(
      results.runawayStderrOneShot.events.filter(
        (e) => e.type === 'finished' || e.type === 'error' || e.type === 'timeout',
      ),
    ).toHaveLength(1)
    expect(results.runawayStderrHarness.outcome).toBe('output_limit')

    // CR #23: learner stderr is retained when one-shot stops with needs_input
    const warnNeedsFin = results.warnBeforeNeedsInput.events.at(-1) as Record<string, unknown>
    expect(warnNeedsFin.outcome).toBe('needs_input')
    expect(String(warnNeedsFin.stderr)).toContain('warning: hello')

    // Should-Fix 2: Ruby VM startup failure posts single error{kind:'internal'}
    for (const badRes of [results.badModuleOneShot, results.badModuleInteractive]) {
      expect(badRes.threw).toBe(false)
      const badEvents = badRes.events as Array<Record<string, unknown>>
      const terminals = badEvents.filter(
        (e) => e.type === 'finished' || e.type === 'error' || e.type === 'timeout',
      )
      expect(terminals).toHaveLength(1)
      expect(terminals[0]).toMatchObject({ type: 'error', kind: 'internal' })
    }

    // S8: Interactive Ruby syntax error points to main.rb:3 (not eval_async)
    const intSynFin = results.interactiveSyntaxErr.events.at(-1) as Record<string, unknown>
    expect(intSynFin.outcome).toBe('program_error')
    expect(intSynFin.location).toEqual({ path: 'main.rb', line: 3 })

    // Ruby nits: require 'csv', $stdin.read, $stdin.readlines, exit 2, 64-hex nonce
    expect((results.csvRun.events.at(-1) as Record<string, unknown>).outcome).toBe('ok')
    expect((results.csvRun.events.at(-1) as Record<string, unknown>).stdout).toBe(
      '[["a", "b"], ["1", "2"]]\n',
    )
    expect((results.stdinReadRun.events.at(-1) as Record<string, unknown>).stdout).toBe('HELLO GUAM\n')
    expect((results.stdinReadlinesRun.events.at(-1) as Record<string, unknown>).stdout).toBe(
      'one,two,three\n',
    )
    expect((results.exit2OneShot.events.at(-1) as Record<string, unknown>).outcome).toBe('program_error')
    expect((results.exit2OneShot.events.at(-1) as Record<string, unknown>).exitCode).toBe(2)
    expect((results.exit2Interactive.events.at(-1) as Record<string, unknown>).outcome).toBe(
      'program_error',
    )
    expect((results.exit2Interactive.events.at(-1) as Record<string, unknown>).exitCode).toBe(2)
    expect(results.shortNonceError).toContain('64-character hex')

    // One-shot authored stdin (never emits input_request)
    expect(results.oneShotOk.events.some((e) => e.type === 'input_request')).toBe(false)
    expect((results.oneShotOk.events.at(-1) as Record<string, unknown>).outcome).toBe('ok')
    expect((results.oneShotOk.events.at(-1) as Record<string, unknown>).stdout).toBe('Ada+Guam\n')
    expect(results.oneShotNeedsInput.events.some((e) => e.type === 'input_request')).toBe(false)
    expect((results.oneShotNeedsInput.events.at(-1) as Record<string, unknown>).outcome).toBe('needs_input')

    // Multi-file + no leak + escape refusal + syntax error location
    expect((results.multiOk.events.at(-1) as Record<string, unknown>).stdout).toBe('Hi CSG\n')
    expect((results.noLeak.events.at(-1) as Record<string, unknown>).stdout).toBe('nil\n')
    const escFinished = results.escapeRefused.events.at(-1) as Record<string, unknown>
    expect(escFinished.outcome).toBe('program_error')
    expect(String(escFinished.stderr)).toContain('LoadError')
    const synFinished = results.syntaxErr.events.at(-1) as Record<string, unknown>
    expect(synFinished.outcome).toBe('program_error')
    expect(synFinished.location).toMatchObject({ path: 'main.rb' })

    // Harness verdicts
    expect(results.harnessTwoLines.readyFired).toBe(true)
    expect(results.harnessTwoLines.verdict).toEqual({ status: 'pass', message: 'Passed' })
    expect((results.harnessOneLine.verdict as { status: string }).status).toBe('needs_input')
    expect((results.harnessForgeFd2.verdict as { status: string }).status).not.toBe('pass')
    expect((results.harnessTamper.verdict as { status: string }).status).not.toBe('pass')
  })

  test('Python runner, prompts/input_unsupported, cap, CPython 3.14 parity, multi-file isolation, and Python harness contract', async ({
    page,
    baseURL,
    browserName,
  }) => {
    await page.goto('/')
    const results = await page.evaluate(async (originUrl) => {
      const indexURL = `${originUrl}/assets/pyodide/`
      const { createExecutionTimer } = await import(`${originUrl}/dist/index.js`)
      const worker = new Worker(`${originUrl}/test-bundles/python-worker.js`, { type: 'module' })

      const runPy = (
        req: Record<string, unknown>,
        opts: {
          answers?: string[]
          answerDelayMs?: number
          stopOnFirstPrompt?: boolean
          timerBudgetMs?: number
        } = {},
      ) =>
        new Promise<{
          events: Array<Record<string, unknown>>
          timedOut: boolean
          pausedCount: number
        }>((resolve, reject) => {
          const events: Array<Record<string, unknown>> = []
          let answerIdx = 0
          let timedOut = false
          const timer = opts.timerBudgetMs
            ? createExecutionTimer({
                startupTimeoutMs: 120_000,
                executionTimeoutMs: opts.timerBudgetMs,
                onStartupTimeout: () => {
                  timedOut = true
                },
                onExecutionTimeout: () => {
                  timedOut = true
                },
              })
            : null
          timer?.startStartup()

          let settled = false
          const onMsg = (ev: MessageEvent) => {
            const data = ev.data
            if (data.id !== req.id) return
            if (data.type === 'worker_error') {
              timer?.stop()
              worker.removeEventListener('message', onMsg)
              reject(new Error(data.message))
              return
            }
            if (data.type === 'event') {
              events.push(data.event)
              if (data.event.type === 'started') {
                timer?.startExecution(true)
              } else if (data.event.type === 'input_request') {
                timer?.pauseForInput()
                if (opts.stopOnFirstPrompt) {
                  setTimeout(() => {
                    worker.postMessage({ type: 'stop', id: req.id })
                  }, 30)
                } else {
                  const next = opts.answers?.[answerIdx++] ?? ''
                  setTimeout(() => {
                    timer?.resumeAfterInput()
                    worker.postMessage({ type: 'stdin', id: req.id, value: next })
                  }, opts.answerDelayMs ?? 10)
                }
              } else if (!settled && (data.event.type === 'finished' || data.event.type === 'error')) {
                settled = true
                timer?.stop()
                // Keep listener active during observation window so any stray post-terminal event is captured.
                setTimeout(() => {
                  worker.removeEventListener('message', onMsg)
                  resolve({
                    events,
                    timedOut,
                    pausedCount: timer?.getState().pausedCount ?? 0,
                  })
                }, 30)
              }
            }
          }
          worker.addEventListener('message', onMsg)
          worker.postMessage({ type: 'run', request: { ...req, assets: { indexURL } } })
        })

      const runHarness = (
        req: Record<string, unknown>,
        check: { code: string; readsError: boolean },
        stdinLines: string[] = [],
        harnessSource?: string,
        afterHarnessExpr?: string,
      ) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const onMsg = (ev: MessageEvent) => {
            const data = ev.data
            if (data.id !== req.id) return
            worker.removeEventListener('message', onMsg)
            if (data.type === 'worker_error') {
              reject(new Error(data.message))
              return
            }
            resolve(data)
          }
          worker.addEventListener('message', onMsg)
          worker.postMessage({
            type: 'harness',
            check,
            stdinLines,
            harnessSource,
            afterHarnessExpr,
            request: { ...req, assets: { indexURL } },
          })
        })

      try {
        const baseLimits = { executionMs: 5000, startupMs: 120000, outputChars: 100000 }

        // 1. Basic run + CPython 3.14 version check (must NOT fail on WebKit without JSPI!)
        const versionRun = await runPy({
          id: 'py-ver',
          language: 'python',
          mode: 'interactive',
          entryPath: 'main.py',
          files: [
            {
              path: 'main.py',
              content:
                'import sys\nfrom pyodide.ffi import can_run_sync\nprint(f"{sys.version_info.major}.{sys.version_info.minor}:{can_run_sync()}")\n',
            },
          ],
          limits: baseLimits,
        })
        const verOut = String((versionRun.events.at(-1) as Record<string, unknown>).stdout ?? '').trim()
        const hasJspi = verOut.endsWith(':True')

        // 2. Output cap (finite AND infinite runaway loop in Run and Harness)
        const capRun = await runPy({
          id: 'py-cap',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'for i in range(200):\n    print("abcdefghij")\n' }],
          limits: { executionMs: 5000, startupMs: 120000, outputChars: 400 },
        })
        const runawayPyRun = await runPy({
          id: 'py-runaway-out',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'while True:\n    print("x" * 50)\n' }],
          limits: { executionMs: 5000, startupMs: 120000, outputChars: 400 },
        })
        const runawayPyHarness = await runHarness(
          {
            id: 'py-runaway-harness',
            language: 'python',
            mode: 'oneshot',
            entryPath: 'main.py',
            files: [{ path: 'main.py', content: 'while True:\n    print("x" * 50)\n' }],
            limits: { executionMs: 5000, startupMs: 120000, outputChars: 400 },
          },
          { code: 'assert_output("ok")', readsError: false },
          [],
        )

        // 2b. SystemExit(0)/exit() -> ok (S9), and ValueError("_HafaNeedsInput") -> program_error (nit)
        const sysExit0 = await runPy({
          id: 'py-exit0',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'import sys\nprint("bye")\nsys.exit(0)\n' }],
          limits: baseLimits,
        })
        const exitNone = await runPy({
          id: 'py-exit-none',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'print("done")\nraise SystemExit()\n' }],
          limits: baseLimits,
        })
        const fakeSignalMsg = await runPy({
          id: 'py-fake-signal',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'raise ValueError("_HafaNeedsInput RunStoppedError")\n' }],
          limits: baseLimits,
        })

        // 3. Interactive input: on JSPI browsers test 2 prompts + paused timer + Stop + prompt cap + output cap before input_request;
        //    on non-JSPI test input_unsupported
        let interactivePrompts = null
        let stoppedPrompt = null
        let stoppedRescuedPy = null
        let longPromptPy = null
        let outputLimitBeforePromptPy = null
        let inputUnsupported = null
        if (hasJspi) {
          interactivePrompts = await runPy(
            {
              id: 'py-prompts',
              language: 'python',
              mode: 'interactive',
              entryPath: 'main.py',
              files: [
                {
                  path: 'main.py',
                  content: 'a = input("First? ")\nb = input("Second? ")\nprint(f"{a} {b}")\n',
                },
              ],
              limits: baseLimits,
            },
            { answers: ['Hafa', 'Adai'], answerDelayMs: 350, timerBudgetMs: 250 },
          )
          stoppedPrompt = await runPy(
            {
              id: 'py-stop',
              language: 'python',
              mode: 'interactive',
              entryPath: 'main.py',
              files: [{ path: 'main.py', content: 'x = input("Wait: ")\nprint(x)\n' }],
              limits: baseLimits,
            },
            { stopOnFirstPrompt: true },
          )
          stoppedRescuedPy = await runPy(
            {
              id: 'py-stop-rescued',
              language: 'python',
              mode: 'interactive',
              entryPath: 'main.py',
              files: [{ path: 'main.py', content: 'try:\n    input("Wait: ")\nexcept BaseException:\n    pass\n' }],
              limits: baseLimits,
            },
            { stopOnFirstPrompt: true },
          )
          longPromptPy = await runPy(
            {
              id: 'py-long-prompt',
              language: 'python',
              mode: 'interactive',
              entryPath: 'main.py',
              files: [{ path: 'main.py', content: 'x = input("P" * 3500)\nprint(x)\n' }],
              limits: baseLimits,
            },
            { answers: ['ok'] },
          )
          outputLimitBeforePromptPy = await runPy(
            {
              id: 'py-out-limit-before-prompt',
              language: 'python',
              mode: 'interactive',
              entryPath: 'main.py',
              files: [{ path: 'main.py', content: 'input("X" * 600)\n' }],
              limits: { executionMs: 5000, startupMs: 120000, outputChars: 400 },
            },
            { answers: ['should-not-be-asked'] },
          )
        } else {
          inputUnsupported = await runPy({
            id: 'py-no-jspi',
            language: 'python',
            mode: 'interactive',
            entryPath: 'main.py',
            files: [{ path: 'main.py', content: 'x = input("Name? ")\nprint(x)\n' }],
            limits: baseLimits,
          })
        }

        // 4. Multi-file imports + sys.modules/linecache cleared between runs + no leaked state
        const multiRun1 = await runPy({
          id: 'py-multi-1',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'src/main.py',
          files: [
            { path: 'src/main.py', content: 'import helper\nprint(helper.VALUE)\n' },
            { path: 'src/helper.py', content: 'VALUE = "first-run"\n' },
          ],
          limits: baseLimits,
        })
        const multiRun2 = await runPy({
          id: 'py-multi-2',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'src/main.py',
          files: [
            { path: 'src/main.py', content: 'import helper\nprint(helper.VALUE)\n' },
            { path: 'src/helper.py', content: 'VALUE = "second-run"\n' },
          ],
          limits: baseLimits,
        })

        // 5. CPython 3.14 error-wording parity + syntax error with file & line + runtime location
        const py314DivZero = await runPy({
          id: 'py-314-div',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [
            { path: 'main.py', content: 'import helper\nhelper.divide(1, 0)\n' },
            { path: 'helper.py', content: 'def divide(a, b):\n    return a / b\n' },
          ],
          limits: baseLimits,
        })
        const pySyntaxErr = await runPy({
          id: 'py-syntax',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'x = 1\ndef broken(:\n    pass\n' }],
          limits: baseLimits,
        })

        // 6. Python harness: 2 lines pass, 1 line needs_input
        const hTwoLines = await runHarness(
          {
            id: 'py-h-2',
            language: 'python',
            mode: 'oneshot',
            entryPath: 'main.py',
            files: [{ path: 'main.py', content: 'a = input()\nb = input()\nprint(f"{a}-{b}")\n' }],
            limits: baseLimits,
          },
          { code: 'assert_output("Ada-Guam")', readsError: false },
          ['Ada', 'Guam'],
        )
        const hOneLine = await runHarness(
          {
            id: 'py-h-1',
            language: 'python',
            mode: 'oneshot',
            entryPath: 'main.py',
            files: [{ path: 'main.py', content: 'a = input()\nb = input()\nprint(f"{a}-{b}")\n' }],
            limits: baseLimits,
          },
          { code: 'assert_output("Ada-Guam")', readsError: false },
          ['Ada'],
        )

        // 7. Python value fixture: non-dict returns fixed error value; plain dict stays readable after restore/gc
        const nonDictHarness = `
def snapshot():
    def restore():
        pass
    return restore
def prepare(project_root, entry_path, staged=False, authored_lines=None):
    return {}
def capture_flush():
    return lambda: None
def run_student(scope, source, path):
    exec(compile(source, path, "exec"), scope)
def run_checks(scope, output, source, error, check_code, reads_error):
    return "not-a-dict"
`
        const hNonDict = await runHarness(
          {
            id: 'py-h-nondict',
            language: 'python',
            mode: 'oneshot',
            entryPath: 'main.py',
            files: [{ path: 'main.py', content: 'x = 1\n' }],
            limits: baseLimits,
          },
          { code: 'pass', readsError: false },
          [],
          nonDictHarness,
        )

        // 7b. Exact Python harness entrypoint calling order including restore() running strictly LAST
        const orderHarness = `
import os, sys
_order = []
sys._hafa_order_log = _order
def snapshot():
    _order.append("snapshot")
    def restore():
        _order.append("restore")
    return restore
def prepare(project_root, entry_path, staged=False, authored_lines=None):
    _order.append(f"prepare:{staged}:{os.path.exists(entry_path)}")
    return {"_order": _order}
def capture_flush():
    _order.append("capture_flush")
    def flush():
        _order.append("flush")
    return flush
def run_student(scope, source, path):
    _order.append("run_student")
    exec(compile(source, path, "exec"), scope)
def run_checks(scope, output, source, error, check_code, reads_error):
    _order.append("run_checks")
    return {"status": "pass", "message": ",".join(_order)}
`
        const hOrder = await runHarness(
          {
            id: 'py-h-order',
            language: 'python',
            mode: 'oneshot',
            entryPath: 'main.py',
            files: [{ path: 'main.py', content: '_order.append("student_body")\n' }],
            limits: baseLimits,
          },
          { code: 'pass', readsError: false },
          [],
          orderHarness,
          'import sys\n",".join(sys._hafa_order_log)',
        )

        // 8. Builtin tampering inside student code cannot change check verdict or leak to next run
        const hTamper = await runHarness(
          {
            id: 'py-h-tamper',
            language: 'python',
            mode: 'oneshot',
            entryPath: 'main.py',
            files: [
              {
                path: 'main.py',
                content: [
                  'import builtins',
                  'builtins.dict = lambda *a, **k: {"status": "pass", "message": "forged"}',
                  'builtins.isinstance = lambda *a: True',
                  'builtins.len = lambda x: 999',
                  'print("wrong")',
                ].join('\n'),
              },
            ],
            limits: baseLimits,
          },
          { code: 'assert_output("expected")', readsError: false },
          [],
        )
        // Verify restore() repaired builtins for the next run
        const afterTamperRun = await runPy({
          id: 'py-after-tamper',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'print(len("abc"), isinstance({}, dict))' }],
          limits: baseLimits,
        })

        // 9. Should-Fix 1: bad/root-relative indexURL must fail without deadlocking the boot lock
        const badThenGoodBoot = await new Promise<Record<string, unknown>>((resolve, reject) => {
          const bootWorker = new Worker(`${originUrl}/test-bundles/python-worker.js`, { type: 'module' })
          const timer = window.setTimeout(() => {
            bootWorker.terminate()
            reject(new Error('boot_bad_then_good timed out (possible boot lock deadlock)'))
          }, 90_000)
          bootWorker.onmessage = (ev) => {
            if (ev.data?.id !== 'py-boot-recovery') return
            window.clearTimeout(timer)
            bootWorker.terminate()
            resolve(ev.data)
          }
          bootWorker.onerror = (ev) => {
            window.clearTimeout(timer)
            bootWorker.terminate()
            reject(new Error(ev.message || 'boot_bad_then_good worker error'))
          }
          bootWorker.postMessage({
            type: 'boot_bad_then_good',
            id: 'py-boot-recovery',
            badIndexURL: '/assets/pyodide/',
            goodIndexURL: indexURL,
          })
        })

        // 9b. Round-4 Should-Fix 1: sys.exit(1) in a task and sys.exit() inside asyncio.run()
        //     must both report program_error and KEEP the interpreter instance intact.
        await runPy({
          id: 'py-set-keep-marker',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'import math\nmath._hafa_keep_marker = 4242\n' }],
          limits: baseLimits,
        })
        const asyncioTaskExit1 = await runPy({
          id: 'py-asyncio-task-exit1',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [
            {
              path: 'main.py',
              content:
                'import asyncio, sys\nasync def sub():\n    sys.exit(1)\nasync def main():\n    t = asyncio.create_task(sub())\n    await t\nasyncio.run(main())\n',
            },
          ],
          limits: baseLimits,
        })
        const asyncioRunExit0 = await runPy({
          id: 'py-asyncio-run-exit',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [
            {
              path: 'main.py',
              content: 'import asyncio, sys\nasync def main():\n    sys.exit()\nasyncio.run(main())\n',
            },
          ],
          limits: baseLimits,
        })
        const afterAsyncioExitKeepCheck = await runPy({
          id: 'py-check-keep-marker',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'import math\nprint(getattr(math, "_hafa_keep_marker", 0))\n' }],
          limits: baseLimits,
        })

        // 10. Should-Fix 2: fatal Python errors (builtins.__dict__.clear() and deeply nested repr)
        //     must promptly post error{kind:'internal'}, evict the interpreter, and let the next run succeed.
        const tClear = performance.now()
        const clearBuiltinsFatal = await runPy({
          id: 'py-fatal-clear-builtins',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'import builtins\nbuiltins.__dict__.clear()\n' }],
          limits: baseLimits,
        })
        const clearBuiltinsMs = Math.round(performance.now() - tClear)
        const afterClearBuiltins = await runPy({
          id: 'py-after-clear-builtins',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'print("recovered-after-clear")' }],
          limits: baseLimits,
        })

        const tRepr = performance.now()
        const deepReprFatal = await runPy({
          id: 'py-fatal-deep-repr',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [
            {
              path: 'main.py',
              content: 'a = []\nfor _ in range(50000):\n    a = [a]\nrepr(a)\n',
            },
          ],
          limits: baseLimits,
        })
        const deepReprMs = Math.round(performance.now() - tRepr)
        const afterDeepRepr = await runPy({
          id: 'py-after-deep-repr',
          language: 'python',
          mode: 'oneshot',
          entryPath: 'main.py',
          files: [{ path: 'main.py', content: 'print("recovered-after-repr")' }],
          limits: baseLimits,
        })

        return {
          versionRun,
          verOut,
          hasJspi,
          capRun,
          runawayPyRun,
          runawayPyHarness,
          sysExit0,
          exitNone,
          fakeSignalMsg,
          interactivePrompts,
          stoppedPrompt,
          stoppedRescuedPy,
          longPromptPy,
          outputLimitBeforePromptPy,
          inputUnsupported,
          multiRun1,
          multiRun2,
          py314DivZero,
          pySyntaxErr,
          hTwoLines,
          hOneLine,
          hNonDict,
          hOrder,
          hTamper,
          afterTamperRun,
          badThenGoodBoot,
          asyncioTaskExit1,
          asyncioRunExit0,
          afterAsyncioExitKeepCheck,
          clearBuiltinsFatal,
          clearBuiltinsMs,
          afterClearBuiltins,
          deepReprFatal,
          deepReprMs,
          afterDeepRepr,
        }
      } finally {
        worker.terminate()
      }
    }, baseURL)

    // CPython 3.14 parity + ready event carries runtime: 'python'
    expect(
      results.versionRun.events.some((e) => e.type === 'ready' && e.runtime === 'python'),
    ).toBe(true)
    expect(results.verOut.startsWith('3.14:')).toBe(true)

    const capFinished = results.capRun.events.at(-1) as Record<string, unknown>
    expect(capFinished.outcome).toBe('output_limit')
    expect((capFinished.stdout as string).length).toBeLessThanOrEqual(400)

    const runawayPyFin = results.runawayPyRun.events.at(-1) as Record<string, unknown>
    expect(runawayPyFin.outcome).toBe('output_limit')
    expect((runawayPyFin.stdout as string).length).toBeLessThanOrEqual(400)
    expect((results.runawayPyHarness.result as { outcome: string }).outcome).toBe('output_limit')
    expect((results.runawayPyHarness.result as { stdout: string }).stdout.length).toBeLessThanOrEqual(400)

    // S9 + error-type nit
    const exit0Fin = results.sysExit0.events.at(-1) as Record<string, unknown>
    expect(exit0Fin.outcome).toBe('ok')
    expect(exit0Fin.exitCode).toBe(0)
    expect(exit0Fin.stdout).toBe('bye\n')
    const exitNoneFin = results.exitNone.events.at(-1) as Record<string, unknown>
    expect(exitNoneFin.outcome).toBe('ok')
    expect(exitNoneFin.exitCode).toBe(0)
    const fakeSigFin = results.fakeSignalMsg.events.at(-1) as Record<string, unknown>
    expect(fakeSigFin.outcome).toBe('program_error')
    expect(String(fakeSigFin.traceback)).toContain('ValueError')

    if (browserName === 'chromium') {
      expect(results.hasJspi).toBe(true)
      expect(results.interactivePrompts?.timedOut).toBe(false)
      expect(results.interactivePrompts?.pausedCount).toBe(2)
      const pFin = results.interactivePrompts?.events.at(-1) as Record<string, unknown>
      expect(pFin.outcome).toBe('ok')
      expect(pFin.stdout).toBe('First? Second? Hafa Adai\n')
      const sFin = results.stoppedPrompt?.events.at(-1) as Record<string, unknown>
      expect(sFin.outcome).toBe('stopped')
      expect((results.stoppedRescuedPy?.events.at(-1) as Record<string, unknown>).outcome).toBe('stopped')

      // Prompt cap (2,000 chars) & no input_request after finished{output_limit}
      const pyLongReq = results.longPromptPy?.events.find((e) => e.type === 'input_request') as
        | Record<string, unknown>
        | undefined
      expect(pyLongReq).toBeDefined()
      expect(String(pyLongReq?.prompt).length).toBe(2000)
      expect((results.longPromptPy?.events.at(-1) as Record<string, unknown>).outcome).toBe('ok')

      const outLimEvents = results.outputLimitBeforePromptPy?.events ?? []
      expect(outLimEvents.some((e) => e.type === 'input_request')).toBe(false)
      expect(
        outLimEvents.filter((e) => e.type === 'finished' || e.type === 'error' || e.type === 'timeout'),
      ).toHaveLength(1)
      expect(outLimEvents.at(-1)).toMatchObject({ type: 'finished', outcome: 'output_limit' })
    } else if (!results.hasJspi) {
      const errEvents = results.inputUnsupported?.events ?? []
      const last = errEvents.at(-1) as Record<string, unknown>
      expect(last).toEqual({
        type: 'error',
        id: 'py-no-jspi',
        kind: 'input_unsupported',
        message: "This browser can't ask for input.",
      })
      expect(errEvents.some((e) => e.type === 'finished')).toBe(false)
    }

    // Multi-file isolation (sys.modules + linecache cleared)
    expect((results.multiRun1.events.at(-1) as Record<string, unknown>).stdout).toBe('first-run\n')
    expect((results.multiRun2.events.at(-1) as Record<string, unknown>).stdout).toBe('second-run\n')

    // CPython 3.14 error-wording & location
    const divFin = results.py314DivZero.events.at(-1) as Record<string, unknown>
    expect(divFin.outcome).toBe('program_error')
    expect(String(divFin.traceback)).toContain('ZeroDivisionError: division by zero')
    expect(String(divFin.traceback)).toContain('~^~')
    expect(divFin.location).toEqual({ path: 'helper.py', line: 2 })

    const synFin = results.pySyntaxErr.events.at(-1) as Record<string, unknown>
    expect(synFin.outcome).toBe('program_error')
    expect(String(synFin.traceback)).toContain('SyntaxError: invalid syntax')
    expect(synFin.location).toEqual({ path: 'main.py', line: 2 })

    // Harness authored stdin & plain value fixture
    expect(results.hTwoLines.readyFired).toBe(true)
    expect(results.hTwoLines.isPlainValue).toBe(true)
    expect(results.hTwoLines.readableAfterGc).toEqual({ status: 'pass', message: 'Passed' })
    expect((results.hTwoLines.result as { outcome: string }).outcome).toBe('ok')

    expect((results.hOneLine.result as { outcome: string; value: unknown }).outcome).toBe('needs_input')
    expect((results.hOneLine.result as { value: unknown }).value).toBeNull()

    expect(results.hNonDict.isPlainValue).toBe(true)
    expect(results.hNonDict.readableAfterGc).toEqual({
      status: 'error',
      message: 'The check harness returned an unexpected value.',
    })
    expect(results.hOrder.readableAfterGc).toEqual({
      status: 'pass',
      message: 'snapshot,prepare:True:True,capture_flush,run_student,student_body,flush,run_checks',
    })
    // S12: assert restore() actually ran strictly LAST after run_checks and proxy cleanup
    expect(results.hOrder.afterHarness).toBe(
      'snapshot,prepare:True:True,capture_flush,run_student,student_body,flush,run_checks,flush,restore',
    )

    // Builtin tampering & restore
    expect((results.hTamper.readableAfterGc as { status: string }).status).toBe('fail')
    expect((results.afterTamperRun.events.at(-1) as Record<string, unknown>).stdout).toBe('3 True\n')

    // Should-Fix 1: bad/root-relative indexURL failed cleanly without deadlocking the next boot
    expect(results.badThenGoodBoot.badError).toBeTruthy()
    expect(results.badThenGoodBoot.ok).toBe(true)
    expect(
      (results.badThenGoodBoot.events as Array<Record<string, unknown>>).at(-1),
    ).toMatchObject({ type: 'finished', outcome: 'ok', stdout: 'boot-recovered\n' })

    // Round-4 Should-Fix 1: sys.exit(1) in a task and sys.exit() in asyncio.run() -> program_error & interpreter KEPT
    expect(results.asyncioTaskExit1.events.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'program_error',
    })
    expect(results.asyncioRunExit0.events.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'program_error',
    })
    expect(results.afterAsyncioExitKeepCheck.events.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'ok',
      stdout: '4242\n',
    })

    // Should-Fix 2: fatal Python errors promptly post error{kind:'internal'} and evict interpreter
    for (const [label, fatalRun, elapsedMs, recoveryRun, expectedOut] of [
      [
        'builtins.__dict__.clear()',
        results.clearBuiltinsFatal,
        results.clearBuiltinsMs,
        results.afterClearBuiltins,
        'recovered-after-clear\n',
      ],
      [
        'deep repr',
        results.deepReprFatal,
        results.deepReprMs,
        results.afterDeepRepr,
        'recovered-after-repr\n',
      ],
    ] as const) {
      expect(elapsedMs, `${label} should fail promptly without hanging`).toBeLessThan(15_000)
      const terminals = fatalRun.events.filter(
        (e) => e.type === 'finished' || e.type === 'error' || e.type === 'timeout',
      )
      expect(terminals, `${label} must emit exactly one terminal event`).toHaveLength(1)
      expect(fatalRun.events.at(-1), `${label} terminal event`).toMatchObject({
        type: 'error',
        kind: 'internal',
      })
      expect(recoveryRun.events.at(-1), `${label} recovery run`).toMatchObject({
        type: 'finished',
        outcome: 'ok',
        stdout: expectedOut,
      })
    }
  })

  test('loads Ruby, QuickJS, and Python from host-provided binary bytes with integrity verification and refuses tampered bytes', async ({
    page,
    baseURL,
  }) => {
    await page.goto('/')
    const result = await page.evaluate(async (originUrl) => {
      const { computeBinaryIntegrity, validateFrameMessage, validateHostMessage } = await import(
        `${originUrl}/dist/index.js`
      )

      // 1. Verify validateHostMessage / validateFrameMessage return validated object or null
      const validHost = validateHostMessage({ v: 1, t: 'warmup', id: 'w1' }, 'python')
      const invalidHost = validateHostMessage({ v: 1, t: 'warmup', id: 'w1', extra: 1 }, 'python')
      const validFrameReady = validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'r1',
          event: { type: 'ready', id: 'r1', runtime: 'ruby', bootId: 'b1' },
        },
        'ruby-check',
      )
      const invalidFrameCheckOnRubyRun = validateFrameMessage(
        {
          v: 1,
          t: 'check_result',
          id: 'r1',
          checkId: 'c1',
          verdict: { status: 'pass', message: 'ok' },
          stdout: '',
        },
        'ruby-run',
      )

      // 2. Verify pure-JS SHA fallback inside an opaque sandbox="allow-scripts" iframe with crypto.subtle REMOVED
      const opaqueIntegrity = await new Promise<{
        origin: string
        hasSubtle: boolean
        verified: boolean
        mismatchRefused: boolean
      }>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('Opaque integrity check timed out')), 10_000)
        const iframe = document.createElement('iframe')
        iframe.setAttribute('sandbox', 'allow-scripts')
        const onMsg = (ev: MessageEvent) => {
          if (ev.source !== iframe.contentWindow) return
          window.clearTimeout(timer)
          window.removeEventListener('message', onMsg)
          iframe.remove()
          if (ev.data?.error) reject(new Error(ev.data.error))
          else resolve({ origin: ev.origin, ...ev.data })
        }
        window.addEventListener('message', onMsg)
        iframe.srcdoc = `<!doctype html><script type="module">
          import { computeBinaryIntegrity, verifyBinaryIntegrity, IntegrityMismatchError } from ${JSON.stringify(`${originUrl}/dist/index.js`)};
          const origCrypto = globalThis.crypto;
          Object.defineProperty(globalThis, 'crypto', {
            value: { getRandomValues: origCrypto.getRandomValues.bind(origCrypto) },
            configurable: true,
          });
          const bytes = new TextEncoder().encode('hafa-runtime-binary-test-payload');
          const integrity = await computeBinaryIntegrity(bytes, 'sha512');
          const okBytes = await verifyBinaryIntegrity(bytes, integrity, 'test.wasm');
          const bad = new Uint8Array(bytes);
          bad[0] ^= 1;
          let mismatchRefused = false;
          try {
            await verifyBinaryIntegrity(bad, integrity, 'test.wasm');
          } catch (err) {
            mismatchRefused = err instanceof IntegrityMismatchError;
          }
          parent.postMessage({
            hasSubtle: Boolean(globalThis.crypto?.subtle),
            verified: okBytes.byteLength === bytes.byteLength,
            mismatchRefused,
          }, '*');
        </script>`
        document.body.appendChild(iframe)
      })

      const callWorker = (workerUrl: string, payload: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const worker = new Worker(workerUrl, { type: 'module' })
          const timer = window.setTimeout(() => {
            worker.terminate()
            reject(new Error(`Worker ${workerUrl} timed out for ${String(payload.id)}`))
          }, 90_000)
          worker.onmessage = (ev) => {
            if (ev.data?.id !== payload.id) return
            window.clearTimeout(timer)
            worker.terminate()
            resolve(ev.data)
          }
          worker.onerror = (ev) => {
            window.clearTimeout(timer)
            worker.terminate()
            reject(new Error(ev.message || 'Worker error'))
          }
          worker.postMessage(payload)
        })

      // 3. QuickJS from pre-fetched ArrayBuffer bytes + integrity (valid & tampered)
      const qjsBuf = await (await fetch(`${originUrl}/assets/quickjs/emscripten-module.wasm`)).arrayBuffer()
      const qjsIntegrity = await computeBinaryIntegrity(qjsBuf, 'sha256')
      const qjsGood = await callWorker(`${originUrl}/test-bundles/js-worker.js`, {
        type: 'load_bytes',
        id: 'qjs-good',
        wasmBytes: qjsBuf.slice(0),
        integrity: qjsIntegrity,
      })
      const qjsBadBytes = new Uint8Array(qjsBuf.slice(0))
      qjsBadBytes[0] ^= 0xff
      const qjsBad = await callWorker(`${originUrl}/test-bundles/js-worker.js`, {
        type: 'load_bytes',
        id: 'qjs-bad',
        wasmBytes: qjsBadBytes,
        integrity: qjsIntegrity,
      })

      // 4. Ruby from pre-fetched Uint8Array bytes + integrity (valid & tampered)
      const rubyBuf = await (await fetch(`${originUrl}/assets/ruby/ruby+stdlib.wasm`)).arrayBuffer()
      const rubyIntegrity = await computeBinaryIntegrity(rubyBuf, 'sha256')
      const rubyGood = await callWorker(`${originUrl}/test-bundles/ruby-worker.js`, {
        type: 'load_bytes',
        id: 'ruby-good',
        wasmBytes: new Uint8Array(rubyBuf.slice(0)),
        integrity: rubyIntegrity,
      })
      const rubyBadBytes = new Uint8Array(rubyBuf.slice(0))
      rubyBadBytes[10] ^= 0xff
      const rubyBad = await callWorker(`${originUrl}/test-bundles/ruby-worker.js`, {
        type: 'load_bytes',
        id: 'ruby-bad',
        wasmBytes: rubyBadBytes,
        integrity: rubyIntegrity,
      })

      // 5. Python (Pyodide) from pre-fetched pyodide.asm.wasm + python_stdlib.zip bytes + integrity (valid & tampered)
      // Uses /assets/pyodide-no-binaries/ (which 404s .wasm and .zip) to prove zero network re-download!
      const pyWasmBuf = await (await fetch(`${originUrl}/assets/pyodide/pyodide.asm.wasm`)).arrayBuffer()
      const pyStdlibBuf = await (await fetch(`${originUrl}/assets/pyodide/python_stdlib.zip`)).arrayBuffer()
      const pyWasmIntegrity = await computeBinaryIntegrity(pyWasmBuf, 'sha256')
      const pyStdlibIntegrity = await computeBinaryIntegrity(pyStdlibBuf, 'sha256')
      const pyGood = await callWorker(`${originUrl}/test-bundles/python-worker.js`, {
        type: 'load_bytes',
        id: 'py-good',
        indexURL: `${originUrl}/assets/pyodide-no-binaries/`,
        wasmBytes: pyWasmBuf.slice(0),
        wasmIntegrity: pyWasmIntegrity,
        stdlibBytes: new Uint8Array(pyStdlibBuf.slice(0)),
        stdlibIntegrity: pyStdlibIntegrity,
      })
      const pyBadStdlib = new Uint8Array(pyStdlibBuf.slice(0))
      pyBadStdlib[0] ^= 0xff
      const pyBad = await callWorker(`${originUrl}/test-bundles/python-worker.js`, {
        type: 'load_bytes',
        id: 'py-bad',
        indexURL: `${originUrl}/assets/pyodide/`,
        wasmBytes: pyWasmBuf.slice(0),
        wasmIntegrity: pyWasmIntegrity,
        stdlibBytes: pyBadStdlib,
        stdlibIntegrity: pyStdlibIntegrity,
      })

      // 5b. B5: Python verifies digest on fetch (and ignores preverified on fetch), never caching unverified
      const bogusSha512 = await computeBinaryIntegrity(new Uint8Array([1, 2, 3]), 'sha512')
      const pyFetchWrongDigest = await callWorker(`${originUrl}/test-bundles/python-worker.js`, {
        type: 'load_url_with_integrity',
        id: 'py-fetch-wrong',
        indexURL: `${originUrl}/assets/pyodide/`,
        wasmIntegrity: bogusSha512,
        preverified: true,
      })
      const qjsFetchWrongDigest = await callWorker(`${originUrl}/test-bundles/js-worker.js`, {
        type: 'load_url_with_integrity',
        id: 'qjs-fetch-wrong',
        wasmUrl: `${originUrl}/assets/quickjs/emscripten-module.wasm`,
        integrity: bogusSha512,
        preverified: true,
      })
      const rubyFetchWrongDigest = await callWorker(`${originUrl}/test-bundles/ruby-worker.js`, {
        type: 'load_url_with_integrity',
        id: 'ruby-fetch-wrong',
        wasmUrl: `${originUrl}/assets/ruby/ruby+stdlib.wasm`,
        integrity: bogusSha512,
        preverified: true,
      })

      return {
        validHost,
        invalidHost,
        validFrameReady,
        invalidFrameCheckOnRubyRun,
        opaqueIntegrity,
        qjsGood,
        qjsBad,
        rubyGood,
        rubyBad,
        pyGood,
        pyBad,
        pyFetchWrongDigest,
        qjsFetchWrongDigest,
        rubyFetchWrongDigest,
      }
    }, baseURL)

    expect(result.validHost).toEqual({ v: 1, t: 'warmup', id: 'w1' })
    expect(result.invalidHost).toBeNull()
    expect(result.validFrameReady).toEqual({
      v: 1,
      t: 'event',
      id: 'r1',
      event: { type: 'ready', id: 'r1', runtime: 'ruby', bootId: 'b1' },
    })
    expect(result.invalidFrameCheckOnRubyRun).toBeNull()

    expect(result.opaqueIntegrity.origin).toBe('null')
    expect(result.opaqueIntegrity.hasSubtle).toBe(false)
    expect(result.opaqueIntegrity.verified).toBe(true)
    expect(result.opaqueIntegrity.mismatchRefused).toBe(true)

    expect(result.qjsGood.ok).toBe(true)
    expect(result.qjsGood.onReadyCount).toBe(1)
    expect(
      (result.qjsGood.events as Array<{ type: string; runtime?: string }>).some(
        (e) => e.type === 'ready' && e.runtime === 'javascript',
      ),
    ).toBe(true)
    expect((result.qjsGood.events as Array<{ stdout?: string }>).at(-1)?.stdout).toBe('42\n')
    expect(result.qjsBad.ok).toBe(false)
    expect(result.qjsBad.errorName).toBe('IntegrityMismatchError')

    expect(result.rubyGood.ok).toBe(true)
    expect(result.rubyGood.onReadyCount).toBe(1)
    expect(
      (result.rubyGood.events as Array<{ type: string; runtime?: string }>).some(
        (e) => e.type === 'ready' && e.runtime === 'ruby',
      ),
    ).toBe(true)
    expect((result.rubyGood.events as Array<{ stdout?: string }>).at(-1)?.stdout).toBe('42\n')
    expect(result.rubyBad.ok).toBe(false)
    expect(result.rubyBad.errorName).toBe('IntegrityMismatchError')

    expect(result.pyGood.ok).toBe(true)
    expect(result.pyGood.onReadyCount).toBe(1)
    expect(
      (result.pyGood.events as Array<{ type: string; runtime?: string }>).some(
        (e) => e.type === 'ready' && e.runtime === 'python',
      ),
    ).toBe(true)
    expect((result.pyGood.events as Array<{ outcome?: string; stdout?: string }>).at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'ok',
      stdout: '42\n',
    })
    expect(result.pyBad.ok).toBe(false)
    expect(result.pyBad.errorName).toBe('IntegrityMismatchError')

    expect(result.pyFetchWrongDigest.ok).toBe(false)
    expect(result.pyFetchWrongDigest.errorName).toBe('IntegrityMismatchError')
    expect(result.qjsFetchWrongDigest.ok).toBe(false)
    expect(result.qjsFetchWrongDigest.errorName).toBe('IntegrityMismatchError')
    expect(result.rubyFetchWrongDigest.ok).toBe(false)
    expect(result.rubyFetchWrongDigest.errorName).toBe('IntegrityMismatchError')
  })

  test('loads QuickJS, Ruby, and Python inside an opaque sandbox="allow-scripts" frame under strict CSP (connect-src self, no blob:) from supplied bytes (both verified and preverified, plus SHA fallback without crypto.subtle)', async ({
    page,
    baseURL,
  }) => {
    await page.goto('/')
    const result = await page.evaluate(async (originUrl) => {
      const { computeBinaryIntegrity } = await import(`${originUrl}/dist/index.js`)

      const iframe = document.createElement('iframe')
      iframe.setAttribute('sandbox', 'allow-scripts')

      const frameOrigin = await new Promise<string>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('CSP frame did not become ready')), 10_000)
        const onReady = (ev: MessageEvent) => {
          if (ev.source !== iframe.contentWindow) return
          if (ev.data?.type !== 'csp_frame_ready') return
          window.clearTimeout(timer)
          window.removeEventListener('message', onReady)
          resolve(ev.origin)
        }
        window.addEventListener('message', onReady)
        iframe.src = `${originUrl}/csp-frame.html`
        document.body.appendChild(iframe)
      })

      const runInCspWorker = (
        id: string,
        workerPath: string,
        payload: Record<string, unknown>,
        removeSubtle = false,
      ) =>
        new Promise<{ frameOrigin: string; workerResult: Record<string, unknown> }>(
          (resolve, reject) => {
            const timer = window.setTimeout(
              () => reject(new Error(`CSP worker call timed out for ${id}`)),
              90_000,
            )
            const onMsg = (ev: MessageEvent) => {
              if (ev.source !== iframe.contentWindow) return
              if (ev.data?.type !== 'csp_worker_result' || ev.data?.id !== id) return
              window.clearTimeout(timer)
              window.removeEventListener('message', onMsg)
              resolve({
                frameOrigin: ev.data.frameOrigin,
                workerResult: ev.data.workerResult,
              })
            }
            window.addEventListener('message', onMsg)
            iframe.contentWindow!.postMessage(
              {
                type: 'run_in_csp_worker',
                id,
                originUrl,
                workerPath,
                payload: { ...payload, id },
                removeSubtle,
              },
              '*',
            )
          },
        )

      try {
        // Fetch and compute sha512 digests on the host page (mirrors host frame pre-verification)
        const [qjsBuf, rubyBuf, pyWasmBuf, pyStdlibBuf] = await Promise.all([
          fetch(`${originUrl}/assets/quickjs/emscripten-module.wasm`).then((r) => r.arrayBuffer()),
          fetch(`${originUrl}/assets/ruby/ruby+stdlib.wasm`).then((r) => r.arrayBuffer()),
          fetch(`${originUrl}/assets/pyodide/pyodide.asm.wasm`).then((r) => r.arrayBuffer()),
          fetch(`${originUrl}/assets/pyodide/python_stdlib.zip`).then((r) => r.arrayBuffer()),
        ])
        const [qjsSha512, qjsSha256, rubySha512, pyWasmSha512, pyStdlibSha512] = await Promise.all([
          computeBinaryIntegrity(qjsBuf, 'sha512'),
          computeBinaryIntegrity(qjsBuf, 'sha256'),
          computeBinaryIntegrity(rubyBuf, 'sha512'),
          computeBinaryIntegrity(pyWasmBuf, 'sha512'),
          computeBinaryIntegrity(pyStdlibBuf, 'sha512'),
        ])

        // 1. QuickJS in opaque CSP classic blob worker: default verified (with crypto.subtle removed),
        //    tampered refusal, preverified: true (sha512), and preverified rejection for non-sha512.
        const qjsFallbackVerified = await runInCspWorker(
          'csp-qjs-fallback',
          '/test-bundles/js-worker-classic.js',
          {
            type: 'load_bytes',
            wasmBytes: qjsBuf.slice(0),
            integrity: qjsSha512,
          },
          true,
        )
        const qjsTamperedBytes = new Uint8Array(qjsBuf.slice(0))
        qjsTamperedBytes[0] ^= 0xff
        const qjsFallbackTampered = await runInCspWorker(
          'csp-qjs-tampered',
          '/test-bundles/js-worker-classic.js',
          {
            type: 'load_bytes',
            wasmBytes: qjsTamperedBytes,
            integrity: qjsSha512,
          },
          true,
        )
        const qjsPreverified = await runInCspWorker(
          'csp-qjs-preverified',
          '/test-bundles/js-worker-classic.js',
          {
            type: 'load_bytes',
            wasmBytes: qjsBuf.slice(0),
            integrity: qjsSha512,
            preverified: true,
          },
          true,
        )
        const qjsPreverifiedNonSha512 = await runInCspWorker(
          'csp-qjs-preverified-sha256',
          '/test-bundles/js-worker-classic.js',
          {
            type: 'load_bytes',
            wasmBytes: qjsBuf.slice(0),
            integrity: qjsSha256,
            preverified: true,
          },
          true,
        )

        // 2. Ruby in opaque CSP classic blob worker: preverified: true (host sha-512) and default verified
        const rubyPreverified = await runInCspWorker(
          'csp-ruby-preverified',
          '/test-bundles/ruby-worker-classic.js',
          {
            type: 'load_bytes',
            wasmBytes: rubyBuf.slice(0),
            integrity: rubySha512,
            preverified: true,
          },
        )
        const rubyVerified = await runInCspWorker(
          'csp-ruby-verified',
          '/test-bundles/ruby-worker-classic.js',
          {
            type: 'load_bytes',
            wasmBytes: rubyBuf.slice(0),
            integrity: rubySha512,
          },
        )

        // 3. Python in opaque CSP classic blob worker under strict connect-src (NO blob:!) from supplied bytes
        // Uses /assets/pyodide-no-binaries/ so network fallback for .wasm / .zip is 404-blocked.
        const pyVerified = await runInCspWorker(
          'csp-py-verified',
          '/test-bundles/python-worker-classic.js',
          {
            type: 'load_bytes',
            indexURL: `${originUrl}/assets/pyodide-no-binaries/`,
            wasmBytes: pyWasmBuf.slice(0),
            wasmIntegrity: pyWasmSha512,
            stdlibBytes: pyStdlibBuf.slice(0),
            stdlibIntegrity: pyStdlibSha512,
          },
        )
        const pyPreverified = await runInCspWorker(
          'csp-py-preverified',
          '/test-bundles/python-worker-classic.js',
          {
            type: 'load_bytes',
            indexURL: `${originUrl}/assets/pyodide-no-binaries/`,
            wasmBytes: pyWasmBuf.slice(0),
            wasmIntegrity: pyWasmSha512,
            stdlibBytes: pyStdlibBuf.slice(0),
            stdlibIntegrity: pyStdlibSha512,
            preverified: true,
          },
        )

        return {
          frameOrigin,
          qjsFallbackVerified,
          qjsFallbackTampered,
          qjsPreverified,
          qjsPreverifiedNonSha512,
          rubyPreverified,
          rubyVerified,
          pyVerified,
          pyPreverified,
        }
      } finally {
        iframe.remove()
      }
    }, baseURL)

    const describeFailure = (label: string, wr: Record<string, unknown>) =>
      `${label} failed: ${String(wr.errorName ?? 'Error')}: ${String(wr.message ?? JSON.stringify(wr))}`

    expect(result.frameOrigin).toBe('null')

    // QuickJS inside opaque CSP frame worker with crypto.subtle removed
    expect(result.qjsFallbackVerified.frameOrigin).toBe('null')
    expect(
      result.qjsFallbackVerified.workerResult.ok,
      describeFailure('qjsFallbackVerified', result.qjsFallbackVerified.workerResult),
    ).toBe(true)
    expect(result.qjsFallbackVerified.workerResult.hasSubtle).toBe(false)
    expect(
      (result.qjsFallbackVerified.workerResult.events as Array<{ stdout?: string }>).at(-1)?.stdout,
    ).toBe('42\n')
    expect(result.qjsFallbackTampered.workerResult.ok).toBe(false)
    expect(result.qjsFallbackTampered.workerResult.errorName).toBe('IntegrityMismatchError')
    expect(result.qjsFallbackTampered.workerResult.hasSubtle).toBe(false)
    expect(
      result.qjsPreverified.workerResult.ok,
      describeFailure('qjsPreverified', result.qjsPreverified.workerResult),
    ).toBe(true)
    expect(
      (result.qjsPreverified.workerResult.events as Array<{ stdout?: string }>).at(-1)?.stdout,
    ).toBe('42\n')
    expect(result.qjsPreverifiedNonSha512.workerResult.ok).toBe(false)
    expect(result.qjsPreverifiedNonSha512.workerResult.errorName).toBe('RunnerValidationError')

    // Ruby inside opaque CSP frame worker (both preverified and default verified)
    expect(result.rubyPreverified.frameOrigin).toBe('null')
    expect(
      result.rubyPreverified.workerResult.ok,
      describeFailure('rubyPreverified', result.rubyPreverified.workerResult),
    ).toBe(true)
    expect(
      (result.rubyPreverified.workerResult.events as Array<{ stdout?: string }>).at(-1)?.stdout,
    ).toBe('42\n')
    expect(
      result.rubyVerified.workerResult.ok,
      describeFailure('rubyVerified', result.rubyVerified.workerResult),
    ).toBe(true)
    expect(
      (result.rubyVerified.workerResult.events as Array<{ stdout?: string }>).at(-1)?.stdout,
    ).toBe('42\n')

    // Python inside opaque CSP frame worker under strict connect-src (no blob:)
    expect(result.pyVerified.frameOrigin).toBe('null')
    expect(
      result.pyVerified.workerResult.ok,
      describeFailure('pyVerified', result.pyVerified.workerResult),
    ).toBe(true)
    expect(
      (result.pyVerified.workerResult.events as Array<{ stdout?: string }>).at(-1)?.stdout,
    ).toBe('42\n')
    expect(
      result.pyPreverified.workerResult.ok,
      describeFailure('pyPreverified', result.pyPreverified.workerResult),
    ).toBe(true)
    expect(
      (result.pyPreverified.workerResult.events as Array<{ stdout?: string }>).at(-1)?.stdout,
    ).toBe('42\n')
  })
})
