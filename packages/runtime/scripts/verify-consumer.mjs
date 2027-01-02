import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { computeIntegrity, inspectTarball } from './inspect-pack.mjs'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..')

const FORBIDDEN_ROOT_BUNDLE_MARKERS = [
  'loadPyodide',
  'pyodide.asm',
  '@ruby/wasm-wasi',
  'DefaultRubyVM',
  'quickjs-emscripten',
  'newQuickJSWASMModule',
  '@jitl/quickjs-wasmfile-release-sync',
  '@bjorn3/browser_wasi_shim',
  'WORKER_LANGUAGE',
  'WORKER_RUNTIME_VERSION',
  'ecmaVersion',
]

const FORBIDDEN_ROOT_MODULE_PATTERNS = [
  /\/node_modules\/pyodide\//,
  /\/node_modules\/@ruby\//,
  /\/node_modules\/@bjorn3\//,
  /\/node_modules\/quickjs-emscripten\//,
  /\/node_modules\/@jitl\//,
  /\/node_modules\/acorn\//,
  /\/@shimizu\/hafa-runtime\/dist\/workers\//,
]

function parseArgs(argv) {
  const options = {
    tarball: undefined,
    expectedIntegrity: undefined,
    webDir: path.join(REPO_ROOT, 'web'),
    restore: false,
    skipWebBuild: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--tarball') {
      options.tarball = path.resolve(argv[++i])
    } else if (arg === '--expected-integrity') {
      options.expectedIntegrity = argv[++i]
    } else if (arg === '--web-dir') {
      options.webDir = path.resolve(argv[++i])
    } else if (arg === '--restore') {
      options.restore = true
    } else if (arg === '--skip-web-build') {
      options.skipWebBuild = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function listFilesRecursive(dir, prefix = '') {
  const results = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full, rel))
    } else if (entry.isFile()) {
      results.push(rel)
    }
  }
  return results.sort()
}

function run(command, args, cwd, extraEnv = {}) {
  execFileSync(command, args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  })
}

export function shouldRestoreConsumerManifests({ restore, managedTempPack }) {
  return Boolean(restore || managedTempPack)
}

export function assertLockIntegrity(lockData, expectedIntegrity) {
  const lockEntry = lockData?.packages?.['node_modules/@shimizu/hafa-runtime']
  assert.ok(lockEntry, 'Expected node_modules/@shimizu/hafa-runtime entry in web/package-lock.json')
  assert.ok(
    typeof lockEntry.integrity === 'string' && lockEntry.integrity.length > 0,
    'Expected web/package-lock.json entry for @shimizu/hafa-runtime to include an integrity digest',
  )
  assert.equal(
    lockEntry.integrity,
    expectedIntegrity,
    `web/package-lock.json integrity (${lockEntry.integrity}) must match packed tarball (${expectedIntegrity})`,
  )
}

export function runVerifyConsumer(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  const webDir = options.webDir
  const webPkgPath = path.join(webDir, 'package.json')
  const webLockPath = path.join(webDir, 'package-lock.json')
  const originalWebPkg = readFileSync(webPkgPath, 'utf8')
  const originalWebLock = readFileSync(webLockPath, 'utf8')

  const tempPackDir = options.tarball ? null : mkdtempSync(path.join(os.tmpdir(), 'hafa-consumer-pack-'))
  const tempExtractDir = mkdtempSync(path.join(os.tmpdir(), 'hafa-consumer-tar-'))
  const probeDir = path.join(webDir, '.runtime-consumer-probe')
  const consumerTestFile = path.join(webDir, 'src', 'workers', '__runtimeConsumer.test.ts')

  try {
    let tarballPath = options.tarball
    if (!tarballPath) {
      run('npm', ['run', 'build'], PACKAGE_ROOT)
      run('npm', ['pack', '--pack-destination', tempPackDir], PACKAGE_ROOT)
      const tarballs = readdirSync(tempPackDir).filter((name) => name.endsWith('.tgz'))
      assert.equal(tarballs.length, 1, `Expected 1 packed tarball, found ${tarballs.length}`)
      tarballPath = path.join(tempPackDir, tarballs[0])
    }

    // 1. Inspect archive and verify sha512 matches the expected release integrity.
    const manifest = inspectTarball(tarballPath)
    const hashes = computeIntegrity(tarballPath)
    assert.equal(hashes.integrity, manifest.integrity)
    if (options.expectedIntegrity) {
      assert.equal(
        hashes.integrity,
        options.expectedIntegrity,
        `Tarball sha512 mismatch: got ${hashes.integrity}, expected ${options.expectedIntegrity}`,
      )
    }
    console.log(`Verified tarball ${manifest.filename} (${manifest.integrity})`)

    // 2. Replace any workspace/file link in web/package.json and install the exact packed tarball.
    const webPkg = JSON.parse(originalWebPkg)
    let replacedWorkspaceLink = false
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      if (webPkg[section]?.['@shimizu/hafa-runtime']) {
        delete webPkg[section]['@shimizu/hafa-runtime']
        replacedWorkspaceLink = true
      }
    }
    if (replacedWorkspaceLink) {
      writeFileSync(webPkgPath, `${JSON.stringify(webPkg, null, 2)}\n`)
    }

    run('npm', ['install', '--no-audit', '--no-fund', '--save-exact', tarballPath], webDir)

    // 3. Prove web/node_modules/@shimizu/hafa-runtime is the unpacked tarball (not a workspace symlink)
    //    and that every file matches the verified tarball byte-for-byte.
    const installedDir = path.join(webDir, 'node_modules', '@shimizu', 'hafa-runtime')
    assert.equal(existsSync(installedDir), true, 'Expected @shimizu/hafa-runtime in web/node_modules')
    assert.equal(
      lstatSync(installedDir).isSymbolicLink(),
      false,
      '@shimizu/hafa-runtime must be installed from the packed tarball, not symlinked to the workspace',
    )

    execFileSync('tar', ['-xzf', tarballPath, '-C', tempExtractDir])
    const unpackedRefDir = path.join(tempExtractDir, 'package')
    const expectedFiles = listFilesRecursive(unpackedRefDir)
    const installedFiles = listFilesRecursive(installedDir)
    assert.deepEqual(installedFiles, expectedFiles, 'Installed package file list must match the packed tarball exactly')
    for (const relFile of expectedFiles) {
      assert.equal(
        sha256File(path.join(installedDir, relFile)),
        sha256File(path.join(unpackedRefDir, relFile)),
        `Installed file ${relFile} differs from packed tarball`,
      )
    }

    const updatedLock = JSON.parse(readFileSync(webLockPath, 'utf8'))
    assertLockIntegrity(updatedLock, manifest.integrity)
    console.log(`Verified unpacked @shimizu/hafa-runtime@${manifest.version} matches packed tarball byte-for-byte`)

    // 4. Prove TypeScript and Vite 8 in Hafa Code's real web/ app resolve the package cleanly
    //    and that importing the root barrel pulls in NO runtime or worker code.
    rmSync(probeDir, { recursive: true, force: true })
    mkdirSync(probeDir, { recursive: true })

    writeFileSync(
      path.join(probeDir, 'root-entry.ts'),
      [
        "import * as runtime from '@shimizu/hafa-runtime'",
        "import type { RunRequest } from '@shimizu/hafa-runtime'",
        'export const barrel = runtime',
        'export type ProbeRequest = RunRequest',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(probeDir, 'workers-entry.ts'),
      [
        "import * as pythonWorker from '@shimizu/hafa-runtime/workers/python'",
        "import * as rubyWorker from '@shimizu/hafa-runtime/workers/ruby'",
        "import * as javascriptWorker from '@shimizu/hafa-runtime/workers/javascript'",
        "import type { CheckVerdict } from '@shimizu/hafa-runtime/protocol'",
        'export const workers = { pythonWorker, rubyWorker, javascriptWorker }',
        'export type ProbeVerdict = CheckVerdict',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(probeDir, 'tsconfig.json'),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2023',
            lib: ['ES2023', 'DOM'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            verbatimModuleSyntax: true,
          },
          include: ['./*.ts'],
        },
        null,
        2,
      )}\n`,
    )
    const rootModulesFile = path.join(probeDir, 'root-modules.json')
    writeFileSync(
      path.join(probeDir, 'vite.root.config.mjs'),
      [
        "import { writeFileSync } from 'node:fs'",
        "import { defineConfig } from 'vite'",
        'export default defineConfig({',
        '  plugins: [{',
        "    name: 'record-root-modules',",
        '    generateBundle(_options, bundle) {',
        '      const moduleIds = new Set(this.getModuleIds())',
        '      for (const item of Object.values(bundle)) {',
        "        if (item.type === 'chunk') {",
        '          for (const id of Object.keys(item.modules)) moduleIds.add(id)',
        '        }',
        '      }',
        `      writeFileSync(${JSON.stringify(rootModulesFile)}, JSON.stringify([...moduleIds].sort(), null, 2))`,
        '    },',
        '  }],',
        '  build: {',
        `    outDir: ${JSON.stringify(path.join(probeDir, 'dist-root'))},`,
        '    emptyOutDir: true,',
        '    minify: false,',
        '    lib: {',
        `      entry: ${JSON.stringify(path.join(probeDir, 'root-entry.ts'))},`,
        "      formats: ['es'],",
        "      fileName: 'root-bundle',",
        '    },',
        '  },',
        '})',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(probeDir, 'vite.workers.config.mjs'),
      [
        "import { defineConfig } from 'vite'",
        'export default defineConfig({',
        '  build: {',
        `    outDir: ${JSON.stringify(path.join(probeDir, 'dist-workers'))},`,
        '    emptyOutDir: true,',
        '    minify: false,',
        '    lib: {',
        `      entry: ${JSON.stringify(path.join(probeDir, 'workers-entry.ts'))},`,
        "      formats: ['es'],",
        "      fileName: 'workers-bundle',",
        '    },',
        '  },',
        '})',
        '',
      ].join('\n'),
    )

    const tscBin = path.join(webDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')
    const viteBin = path.join(webDir, 'node_modules', '.bin', process.platform === 'win32' ? 'vite.cmd' : 'vite')
    const vitestBin = path.join(webDir, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest')

    run(tscBin, ['-p', path.join(probeDir, 'tsconfig.json')], webDir)
    run(viteBin, ['build', '--config', path.join(probeDir, 'vite.root.config.mjs')], webDir)
    run(viteBin, ['build', '--config', path.join(probeDir, 'vite.workers.config.mjs')], webDir)

    const rootBundleDir = path.join(probeDir, 'dist-root')
    const rootBundleFiles = listFilesRecursive(rootBundleDir).filter((file) => file.endsWith('.js') || file.endsWith('.mjs'))
    assert.ok(rootBundleFiles.length >= 1, 'Expected at least one JS output from root-barrel Vite build')
    const rootBundleSource = rootBundleFiles
      .map((file) => readFileSync(path.join(rootBundleDir, file), 'utf8'))
      .join('\n')

    assert.ok(rootBundleSource.includes('314.0.3'), 'Root barrel bundle should include RUNTIME_VERSIONS.pyodide')
    assert.ok(rootBundleSource.includes('2.9.3-2.9.4'), 'Root barrel bundle should include RUNTIME_VERSIONS.ruby')
    assert.ok(rootBundleSource.includes('0.32.0'), 'Root barrel bundle should include RUNTIME_VERSIONS.quickjs')

    const rootModuleIds = JSON.parse(readFileSync(rootModulesFile, 'utf8'))
    assert.ok(
      rootModuleIds.some((id) => id.replaceAll('\\', '/').includes('/@shimizu/hafa-runtime/dist/')),
      `Expected @shimizu/hafa-runtime modules in root bundle graph, got: ${rootModuleIds.join(', ')}`,
    )
    for (const moduleId of rootModuleIds) {
      const normalizedId = moduleId.replaceAll('\\', '/')
      for (const pattern of FORBIDDEN_ROOT_MODULE_PATTERNS) {
        assert.equal(
          pattern.test(normalizedId),
          false,
          `Root barrel bundle must not resolve runtime or worker module: ${normalizedId}`,
        )
      }
    }

    for (const marker of FORBIDDEN_ROOT_BUNDLE_MARKERS) {
      assert.equal(
        rootBundleSource.includes(marker),
        false,
        `Root barrel bundle must not pull in runtime or worker marker "${marker}"`,
      )
    }
    console.log(`Verified root barrel bundles cleanly in Vite 8 (${rootModuleIds.length} modules, no runtime or worker code)`)
    rmSync(probeDir, { recursive: true, force: true })

    // 5. Run Hafa Code's real web/ production build (unless explicitly skipped).
    if (!options.skipWebBuild) {
      run('npm', ['run', 'build'], webDir)
    }

    // 6. Run Hafa Code's web/ runtime tests plus a consumer test against the installed tarball.
    mkdirSync(path.dirname(consumerTestFile), { recursive: true })
    writeFileSync(
      consumerTestFile,
      [
        "import { describe, expect, it } from 'vitest'",
        "import { RUNTIME_VERSIONS, SUPPORTED_RUNTIME_LANGUAGES } from '@shimizu/hafa-runtime'",
        "import * as pythonWorker from '@shimizu/hafa-runtime/workers/python'",
        "import * as rubyWorker from '@shimizu/hafa-runtime/workers/ruby'",
        "import * as javascriptWorker from '@shimizu/hafa-runtime/workers/javascript'",
        '',
        "describe('@shimizu/hafa-runtime packed tarball consumer check', () => {",
        "  it('exports runtime versions and supported languages from the root barrel', () => {",
        "    expect(SUPPORTED_RUNTIME_LANGUAGES).toEqual(['python', 'ruby', 'javascript'])",
        "    expect(RUNTIME_VERSIONS).toEqual({ pyodide: '314.0.3', ruby: '2.9.3-2.9.4', quickjs: '0.32.0' })",
        '  })',
        '',
        "  it('resolves all worker subpaths cleanly', () => {",
        "    expect(pythonWorker.WORKER_LANGUAGE).toBe('python')",
        "    expect(pythonWorker.WORKER_RUNTIME_VERSION).toBe(RUNTIME_VERSIONS.pyodide)",
        "    expect(rubyWorker.WORKER_LANGUAGE).toBe('ruby')",
        "    expect(rubyWorker.WORKER_RUNTIME_VERSION).toBe(RUNTIME_VERSIONS.ruby)",
        "    expect(javascriptWorker.WORKER_LANGUAGE).toBe('javascript')",
        "    expect(javascriptWorker.WORKER_RUNTIME_VERSION).toBe(RUNTIME_VERSIONS.quickjs)",
        '  })',
        '})',
        '',
      ].join('\n'),
    )

    run('node', ['scripts/build-go-runtime.mjs'], webDir)
    run(vitestBin, ['run', 'src/workers/'], webDir)
    console.log('Consumer verification passed.')
  } finally {
    rmSync(probeDir, { recursive: true, force: true })
    rmSync(consumerTestFile, { force: true })
    rmSync(tempExtractDir, { recursive: true, force: true })
    if (shouldRestoreConsumerManifests({ restore: options.restore, managedTempPack: Boolean(tempPackDir) })) {
      writeFileSync(webPkgPath, originalWebPkg)
      writeFileSync(webLockPath, originalWebLock)
      rmSync(path.join(webDir, 'node_modules', '@shimizu', 'hafa-runtime'), { recursive: true, force: true })
    }
    if (tempPackDir) rmSync(tempPackDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runVerifyConsumer()
}
