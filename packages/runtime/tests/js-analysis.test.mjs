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
    assert.deepEqual(analysis.exportOrigins, {})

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
})
