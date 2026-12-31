import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

// Compare the whole list with the parts CI runs side by side, without launching any servers.
const parts = Number(process.argv[2])
assert.ok(Number.isInteger(parts) && parts > 0, 'Usage: node scripts/verify-e2e-coverage.mjs <number of parts>')

function inventory(...args) {
  const result = spawnSync(process.execPath, ['node_modules/playwright/cli.js', 'test', '--list', '--reporter=json', ...args], {
    encoding: 'utf8',
    env: { ...process.env, CI: '1', E2E_BROWSER: 'chromium' },
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const report = JSON.parse(result.stdout)
  assert.deepEqual(report.errors, [])
  const identities = []
  function visit(suite, parents = []) {
    const titles = [...parents, suite.title]
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) identities.push(JSON.stringify([test.projectName, spec.file, ...titles, spec.title]))
    }
    for (const child of suite.suites ?? []) visit(child, titles)
  }
  for (const suite of report.suites) visit(suite)
  assert.ok(identities.length > 0, 'No tests selected')
  return identities.sort()
}

const whole = inventory()
assert.equal(new Set(whole).size, whole.length, 'Each test must be listed exactly once')
const split = Array.from({ length: parts }, (_, index) => inventory(`--shard=${index + 1}/${parts}`))
assert.deepEqual(split.flat().sort(), whole, 'The parts together must run every test exactly once')
console.log(`Coverage verified: ${whole.length} tests = ${split.map(({ length }) => length).join(' + ')}; no omissions or duplicates`)
