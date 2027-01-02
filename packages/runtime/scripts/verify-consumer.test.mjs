import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { computeIntegrity } from './inspect-pack.mjs'
import { assertLockIntegrity, shouldRestoreConsumerManifests } from './verify-consumer.mjs'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VERIFY_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'verify-consumer.mjs')

function createMockWebConsumer() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hafa-verify-consumer-test-'))
  const webDir = path.join(root, 'web')
  const toolsDir = path.join(webDir, 'stubs', 'tools')
  mkdirSync(toolsDir, { recursive: true })
  mkdirSync(path.join(webDir, 'scripts'), { recursive: true })
  mkdirSync(path.join(webDir, 'src', 'workers'), { recursive: true })

  writeFileSync(
    path.join(toolsDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'mock-consumer-tools',
        version: '1.0.0',
        private: true,
        bin: {
          tsc: './tsc.mjs',
          vite: './vite.mjs',
          vitest: './vitest.mjs',
        },
      },
      null,
      2,
    )}\n`,
  )

  const tscStub = '#!/usr/bin/env node\nprocess.exit(0)\n'
  const viteStub = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const configIndex = args.indexOf('--config')
const configPath = configIndex >= 0 ? args[configIndex + 1] : ''
if (configPath.endsWith('vite.root.config.mjs')) {
  const probeDir = path.dirname(configPath)
  mkdirSync(path.join(probeDir, 'dist-root'), { recursive: true })
  writeFileSync(
    path.join(probeDir, 'dist-root', 'root-bundle.js'),
    'export const RUNTIME_VERSIONS = { pyodide: "314.0.3", ruby: "2.9.3-2.9.4", quickjs: "0.32.0" };\\n',
  )
  writeFileSync(
    path.join(probeDir, 'root-modules.json'),
    JSON.stringify(['/mock/node_modules/@shimizu/hafa-runtime/dist/index.js'], null, 2),
  )
}
process.exit(0)
`
  const vitestStub = '#!/usr/bin/env node\nprocess.exit(0)\n'

  for (const [name, content] of [
    ['tsc.mjs', tscStub],
    ['vite.mjs', viteStub],
    ['vitest.mjs', vitestStub],
  ]) {
    const filePath = path.join(toolsDir, name)
    writeFileSync(filePath, content)
    chmodSync(filePath, 0o755)
  }

  writeFileSync(path.join(webDir, 'scripts', 'build-go-runtime.mjs'), 'process.exit(0)\n')
  writeFileSync(
    path.join(webDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'mock-web-consumer',
        version: '0.0.0',
        private: true,
        type: 'module',
        devDependencies: {
          'mock-consumer-tools': 'file:./stubs/tools',
        },
      },
      null,
      2,
    )}\n`,
  )

  execFileSync('npm', ['install', '--no-audit', '--no-fund'], {
    cwd: webDir,
    stdio: 'pipe',
  })

  return {
    root,
    webDir,
    pkgPath: path.join(webDir, 'package.json'),
    lockPath: path.join(webDir, 'package-lock.json'),
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

describe('verify-consumer', () => {
  it('requires a matching integrity digest in web/package-lock.json', () => {
    const expected = 'sha512-abc123=='
    assert.throws(
      () => assertLockIntegrity({ packages: {} }, expected),
      /Expected node_modules\/@shimizu\/hafa-runtime entry/,
    )
    assert.throws(
      () =>
        assertLockIntegrity(
          { packages: { 'node_modules/@shimizu/hafa-runtime': { version: '0.1.0' } } },
          expected,
        ),
      /to include an integrity digest/,
    )
    assert.throws(
      () =>
        assertLockIntegrity(
          { packages: { 'node_modules/@shimizu/hafa-runtime': { integrity: 'sha512-wrong==' } } },
          expected,
        ),
      /must match packed tarball/,
    )
    assert.doesNotThrow(() =>
      assertLockIntegrity(
        { packages: { 'node_modules/@shimizu/hafa-runtime': { integrity: expected } } },
        expected,
      ),
    )
  })

  it('restores manifests automatically for internal tarballs but not for --tarball callers', () => {
    assert.equal(shouldRestoreConsumerManifests({ restore: false, managedTempPack: true }), true)
    assert.equal(shouldRestoreConsumerManifests({ restore: true, managedTempPack: false }), true)
    assert.equal(shouldRestoreConsumerManifests({ restore: false, managedTempPack: false }), false)
  })

  it('leaves web/package.json and web/package-lock.json byte-identical after a run without --tarball', () => {
    const fixture = createMockWebConsumer()
    try {
      const pkgBefore = readFileSync(fixture.pkgPath)
      const lockBefore = readFileSync(fixture.lockPath)

      execFileSync(
        process.execPath,
        [VERIFY_SCRIPT, '--web-dir', fixture.webDir, '--skip-web-build'],
        { cwd: PACKAGE_ROOT, stdio: 'pipe' },
      )

      const pkgAfter = readFileSync(fixture.pkgPath)
      const lockAfter = readFileSync(fixture.lockPath)

      assert.equal(pkgAfter.equals(pkgBefore), true, 'web/package.json must be byte-identical after internal-tarball run')
      assert.equal(
        lockAfter.equals(lockBefore),
        true,
        'web/package-lock.json must be byte-identical after internal-tarball run',
      )
      assert.equal(
        existsSync(path.join(fixture.webDir, 'node_modules', '@shimizu', 'hafa-runtime')),
        false,
        'installed @shimizu/hafa-runtime should be cleaned up when restoring internal-tarball run',
      )
    } finally {
      fixture.cleanup()
    }
  })

  it('preserves caller manifests when --tarball is provided without --restore', () => {
    const fixture = createMockWebConsumer()
    const packDir = mkdtempSync(path.join(os.tmpdir(), 'hafa-verify-caller-tar-'))
    try {
      execFileSync('npm', ['run', 'build'], { cwd: PACKAGE_ROOT, stdio: 'pipe' })
      execFileSync('npm', ['pack', '--pack-destination', packDir], { cwd: PACKAGE_ROOT, stdio: 'pipe' })
      const [tarballName] = readdirSync(packDir).filter((name) => name.endsWith('.tgz'))
      assert.ok(tarballName, 'Expected a packed tarball')
      const tarballPath = path.join(packDir, tarballName)
      const { integrity } = computeIntegrity(tarballPath)

      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          '--tarball',
          tarballPath,
          '--expected-integrity',
          integrity,
          '--web-dir',
          fixture.webDir,
          '--skip-web-build',
        ],
        { cwd: PACKAGE_ROOT, stdio: 'pipe' },
      )

      const pkgAfter = JSON.parse(readFileSync(fixture.pkgPath, 'utf8'))
      const lockAfter = JSON.parse(readFileSync(fixture.lockPath, 'utf8'))
      assert.ok(pkgAfter.dependencies?.['@shimizu/hafa-runtime'], 'Expected --tarball run to keep dependency in package.json')
      assert.equal(lockAfter.packages?.['node_modules/@shimizu/hafa-runtime']?.integrity, integrity)
      assert.equal(existsSync(tarballPath), true, 'Caller tarball must remain untouched')
    } finally {
      fixture.cleanup()
      rmSync(packDir, { recursive: true, force: true })
    }
  })
})
