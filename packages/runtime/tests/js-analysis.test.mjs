import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  analyzeJavaScriptProject,
  bundleJavaScriptProject,
} from '../dist/file-staging.js'

describe('file-staging: analyzeJavaScriptProject and bundleJavaScriptProject (acorn)', () => {
  it('keeps legacy single-file programs unwrapped even with import/export in strings, templates, comments, regexes, and property names', () => {
    const legacyCode = `
      // import foo from './helper.js'
      /* export const bar = 1; export default 2; */
      const s1 = "import x from './a.js'";
      const s2 = 'export function nope() {}';
      const tpl = \`import { a } from './b.js' and export const z = \${1 + 1}\`;
      const re = /import\\s+export/g;
      const obj = { import: 10, export: 20 };
      const sum = obj.import + obj.export;
      function greet(name) { return "Hi " + name; }
      class Box {}
    `
    const files = [{ path: 'main.js', content: legacyCode }]
    const analysis = analyzeJavaScriptProject(files, 'main.js')

    assert.equal(analysis.moduleProgram, false)
    assert.equal(analysis.syntaxError, undefined)
    assert.equal(analysis.entry.path, 'main.js')
    assert.deepEqual(analysis.entry.exportNames, [])
    assert.equal(analysis.entry.hasDefault, false)
    assert.ok(analysis.entry.topLevelNames.includes('sum'))
    assert.ok(analysis.entry.topLevelNames.includes('greet'))
    assert.ok(analysis.entry.topLevelNames.includes('Box'))
    assert.equal(Object.getPrototypeOf(analysis.exportOrigins), null)
    assert.deepEqual(Object.keys(analysis.exportOrigins), [])

    const bundled = bundleJavaScriptProject(files, 'main.js', analysis)
    assert.equal(bundled.moduleProgram, false)
    assert.equal(bundled.code, legacyCode)
  })

  it('keeps unparseable single-file programs unwrapped so QuickJS reports the error directly', () => {
    const broken = 'const x = (1 + ;'
    const files = [{ path: 'main.js', content: broken }]
    const analysis = analyzeJavaScriptProject(files, 'main.js')

    assert.equal(analysis.moduleProgram, false)
    assert.ok(analysis.syntaxError)
    assert.equal(analysis.syntaxError.path, 'main.js')
    assert.equal(analysis.syntaxError.line, 1)

    const bundled = bundleJavaScriptProject(files, 'main.js', analysis)
    assert.equal(bundled.moduleProgram, false)
    assert.equal(bundled.code, broken)
  })

  it('computes entry topLevelNames, resolved exportNames, and exportOrigins with relativeFromEntry for nested entries', () => {
    const files = [
      {
        path: 'src/main.js',
        content: [
          "import { helperTotal } from './lib/helper.js'",
          "export { sharedVal } from './shared/values.js'",
          "export * from './reexported.js'",
          'const localTotal = helperTotal + 1',
          'export function publicFn() { return localTotal }',
          'export default function mainDefault() { return publicFn() }',
        ].join('\n'),
      },
      {
        path: 'src/lib/helper.js',
        content: 'export const helperTotal = 41\nexport function notReExported() { return 99 }',
      },
      {
        path: 'src/shared/values.js',
        content: 'export const sharedVal = 7',
      },
      {
        path: 'src/reexported.js',
        content: 'export const starExport = "yes"\nexport default "ignoredByStar"',
      },
      {
        path: 'topUtil.js',
        content: 'export const topThing = true',
      },
    ]

    const analysis = analyzeJavaScriptProject(files, 'src/main.js')
    assert.equal(analysis.moduleProgram, true)
    assert.equal(analysis.syntaxError, undefined)
    assert.equal(analysis.entry.path, 'src/main.js')
    assert.equal(analysis.entry.hasDefault, true)
    assert.ok(analysis.entry.topLevelNames.includes('localTotal'))
    assert.ok(analysis.entry.topLevelNames.includes('publicFn'))
    assert.ok(analysis.entry.topLevelNames.includes('mainDefault'))
    assert.ok(!analysis.entry.exportNames.includes('localTotal'))
    assert.deepEqual(
      [...analysis.entry.exportNames].sort(),
      ['publicFn', 'sharedVal', 'starExport'],
    )
    assert.deepEqual(analysis.exportOrigins.notReExported, [
      { path: 'src/lib/helper.js', relativeFromEntry: './lib/helper.js' },
    ])
    assert.deepEqual(analysis.exportOrigins.topThing, [
      { path: 'topUtil.js', relativeFromEntry: '../topUtil.js' },
    ])

    // Execute the generated bundle directly to verify module semantics and live exports
    const bundled = bundleJavaScriptProject(files, 'src/main.js', analysis)
    assert.equal(bundled.moduleProgram, true)
    const exportsObj = new Function(`return ${bundled.code}`)()
    assert.equal(exportsObj.publicFn(), 42)
    assert.equal(exportsObj.default(), 42)
    assert.equal(exportsObj.sharedVal, 7)
    assert.equal(exportsObj.starExport, 'yes')
    assert.equal('localTotal' in exportsObj, false)
  })

  it('reports multi-file syntax errors with exact file and line', () => {
    const files = [
      { path: 'src/main.js', content: "import { x } from './bad.js'\nconsole.log(x)" },
      { path: 'src/bad.js', content: 'export const a = 1\nexport const x = (\n' },
    ]
    const analysis = analyzeJavaScriptProject(files, 'src/main.js')
    assert.equal(analysis.moduleProgram, true)
    assert.ok(analysis.syntaxError)
    assert.equal(analysis.syntaxError.path, 'src/bad.js')
    assert.ok(analysis.syntaxError.line >= 2)
  })

  it('supports dynamic import() and live bindings across modules', async () => {
    const files = [
      {
        path: 'src/main.js',
        content: [
          'export let count = 0',
          'export function inc() { count += 1 }',
          "export async function loadGreeting() {",
          "  const mod = await import('./lib/greet.js')",
          "  return mod.greet('Guam')",
          '}',
        ].join('\n'),
      },
      {
        path: 'src/lib/greet.js',
        content: 'export function greet(name) { return `Hafa Adai, ${name}!` }',
      },
    ]

    const analysis = analyzeJavaScriptProject(files, 'src/main.js')
    assert.equal(analysis.moduleProgram, true)
    const bundled = bundleJavaScriptProject(files, 'src/main.js', analysis)
    const exportsObj = new Function(`return ${bundled.code}`)()

    assert.equal(exportsObj.count, 0)
    exportsObj.inc()
    assert.equal(exportsObj.count, 1)
    assert.equal(await exportsObj.loadGreeting(), 'Hafa Adai, Guam!')
  })

  it('handles circular export * from without infinite recursion', () => {
    const files = [
      { path: 'a.js', content: "export * from './b.js'\nexport const a = 1" },
      { path: 'b.js', content: "export * from './a.js'\nexport const b = 2" },
    ]
    const analysis = analyzeJavaScriptProject(files, 'a.js')
    assert.deepEqual([...analysis.entry.exportNames].sort(), ['a', 'b'])
  })

  it('handles Object.prototype export names like toString and valueOf without crashing (S1)', () => {
    const files = [
      { path: 'main.js', content: "import './helper.js'\nexport const ok = 1" },
      {
        path: 'helper.js',
        content: 'export function toString() { return "s" }\nexport const valueOf = 7\nexport const constructor = 9',
      },
    ]
    const analysis = analyzeJavaScriptProject(files, 'main.js')
    assert.equal(Object.getPrototypeOf(analysis.exportOrigins), null)
    assert.deepEqual(analysis.exportOrigins.toString, [
      { path: 'helper.js', relativeFromEntry: './helper.js' },
    ])
    assert.deepEqual(analysis.exportOrigins.valueOf, [
      { path: 'helper.js', relativeFromEntry: './helper.js' },
    ])
    assert.deepEqual(analysis.exportOrigins.constructor, [
      { path: 'helper.js', relativeFromEntry: './helper.js' },
    ])
  })

  it('preserves parentheses in export default (expr) (S2)', () => {
    const cases = [
      { content: 'export default ({ a: 1 })', check: (v) => assert.deepEqual(v, { a: 1 }) },
      { content: 'const t = 21\nexport default (t * 2)', check: (v) => assert.equal(v, 42) },
      { content: 'export default ((3 + 4))', check: (v) => assert.equal(v, 7) },
      {
        content: 'export default (function named() { return 99 })',
        check: (v) => assert.equal(v(), 99),
      },
    ]
    for (const c of cases) {
      const files = [{ path: 'main.js', content: c.content }]
      const analysis = analyzeJavaScriptProject(files, 'main.js')
      assert.equal(analysis.moduleProgram, true)
      assert.equal(analysis.syntaxError, undefined)
      const bundled = bundleJavaScriptProject(files, 'main.js', analysis)
      const exportsObj = new Function(`return ${bundled.code}`)()
      c.check(exportsObj.default)
    }
  })

  it('allows `const module = ...` and enforces strict mode in module programs (S3 + nit)', () => {
    const files = [
      { path: 'main.js', content: 'const module = { name: "ok" }\nexport { module }' },
    ]
    const analysis = analyzeJavaScriptProject(files, 'main.js')
    const bundled = bundleJavaScriptProject(files, 'main.js', analysis)
    const exportsObj = new Function(`return ${bundled.code}`)()
    assert.deepEqual(exportsObj.module, { name: 'ok' })

    // Strict mode: assigning to an undeclared variable must throw ReferenceError
    const sloppyFiles = [{ path: 'main.js', content: 'export const x = 1\nundeclaredStrictCheck = 2' }]
    const sloppyAnalysis = analyzeJavaScriptProject(sloppyFiles, 'main.js')
    const sloppyBundled = bundleJavaScriptProject(sloppyFiles, 'main.js', sloppyAnalysis)
    assert.throws(() => new Function(`return ${sloppyBundled.code}`)(), ReferenceError)
  })

  it('supports live import bindings, shorthand objects, re-exports, shadowing, and strict-mode immutability (S4)', () => {
    const files = [
      {
        path: 'main.js',
        content: [
          "import defVal, { count, inc, checkThis } from './counter.js'",
          'export { count as reExportedCount }',
          'export function snapshot() { return { count, defVal } }',
          'export function bumpTwice() {',
          '  inc()',
          '  inc()',
          '  return count',
          '}',
          'export function shadowed(count) { return count * 10 }',
          'export function thisInsideImported() { return checkThis() }',
          'export function tryMutate() { count = 99 }',
        ].join('\n'),
      },
      {
        path: 'counter.js',
        content: [
          'export let count = 0',
          'let label = "v1"',
          'export default label',
          'export function inc() { count += 1 }',
          'export function checkThis() { return this }',
        ].join('\n'),
      },
    ]

    const analysis = analyzeJavaScriptProject(files, 'main.js')
    assert.equal(analysis.syntaxError, undefined)
    const bundled = bundleJavaScriptProject(files, 'main.js', analysis)
    const exportsObj = new Function(`return ${bundled.code}`)()

    assert.deepEqual(exportsObj.snapshot(), { count: 0, defVal: 'v1' })
    assert.equal(exportsObj.reExportedCount, 0)
    assert.equal(exportsObj.bumpTwice(), 2)
    assert.deepEqual(exportsObj.snapshot(), { count: 2, defVal: 'v1' })
    assert.equal(exportsObj.reExportedCount, 2)
    assert.equal(exportsObj.shadowed(5), 50)
    assert.equal(exportsObj.thisInsideImported(), undefined)
    assert.throws(() => exportsObj.tryMutate(), TypeError)
  })

  it('inserts a semicolon for removed `export { a }` so following `(` or `[` lines do not merge (S5)', () => {
    const files = [
      {
        path: 'main.js',
        content: [
          'const a = 1',
          'export { a }',
          '(function() { return 2 })()',
          'const b = 3',
          'export { b }',
          '[10, 20].forEach(() => {})',
        ].join('\n'),
      },
    ]
    const analysis = analyzeJavaScriptProject(files, 'main.js')
    const bundled = bundleJavaScriptProject(files, 'main.js', analysis)
    const exportsObj = new Function(`return ${bundled.code}`)()
    assert.equal(exportsObj.a, 1)
    assert.equal(exportsObj.b, 3)
  })

  it('memoises diamond `export *` graphs (45 files in milliseconds)', () => {
    const files = []
    // 22 levels x 2 nodes + leaf = 45 files, each level re-exporting both children in next level
    for (let level = 0; level < 22; level += 1) {
      const nextA = level === 21 ? './leaf.js' : `./n${level + 1}a.js`
      const nextB = level === 21 ? './leaf.js' : `./n${level + 1}b.js`
      files.push({
        path: `n${level}a.js`,
        content: `export * from '${nextA}'\nexport * from '${nextB}'\nexport const a${level} = ${level}`,
      })
      files.push({
        path: `n${level}b.js`,
        content: `export * from '${nextA}'\nexport * from '${nextB}'\nexport const b${level} = ${level}`,
      })
    }
    files.push({ path: 'leaf.js', content: 'export const leaf = 42' })

    const start = performance.now()
    const analysis = analyzeJavaScriptProject(files, 'n0a.js')
    const elapsedMs = performance.now() - start

    assert.equal(analysis.syntaxError, undefined)
    assert.ok(analysis.entry.exportNames.includes('leaf'))
    assert.ok(analysis.entry.exportNames.includes('a0'))
    assert.ok(analysis.entry.exportNames.includes('b21'))
    assert.ok(elapsedMs < 500, `Expected memoised diamond to finish quickly, took ${elapsedMs}ms`)
  })

  it('reports clear syntaxError messages for top-level await and hashbangs', () => {
    const tlaFiles = [{ path: 'main.js', content: 'export const x = await Promise.resolve(1)\n' }]
    const tla = analyzeJavaScriptProject(tlaFiles, 'main.js')
    assert.ok(tla.syntaxError)
    assert.equal(tla.syntaxError.path, 'main.js')
    assert.equal(tla.syntaxError.line, 1)
    assert.match(tla.syntaxError.message, /Top-level await is not supported/i)

    const hbFiles = [{ path: 'main.js', content: '#!/usr/bin/env node\nexport const x = 1\n' }]
    const hb = analyzeJavaScriptProject(hbFiles, 'main.js')
    assert.ok(hb.syntaxError)
    assert.equal(hb.syntaxError.path, 'main.js')
    assert.equal(hb.syntaxError.line, 1)
    assert.match(hb.syntaxError.message, /Hashbang/i)
  })
})
