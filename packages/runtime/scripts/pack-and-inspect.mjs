import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectTarball } from './inspect-pack.mjs'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const options = {
    outDir: undefined,
    skipBuild: false,
    expectedVersion: undefined,
    outputManifest: undefined,
    writeSha512: undefined,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out-dir') {
      options.outDir = path.resolve(argv[++i])
    } else if (arg === '--skip-build') {
      options.skipBuild = true
    } else if (arg === '--expected-version') {
      options.expectedVersion = argv[++i]
    } else if (arg === '--output-manifest') {
      options.outputManifest = path.resolve(argv[++i])
    } else if (arg === '--write-sha512') {
      options.writeSha512 = path.resolve(argv[++i])
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

const options = parseArgs(process.argv.slice(2))
const managedTempDir = !options.outDir
const outDir = options.outDir ?? path.join(os.tmpdir(), `hafa-runtime-pack-${process.pid}-${Date.now()}`)

mkdirSync(outDir, { recursive: true })

try {
  if (!options.skipBuild) {
    execFileSync('npm', ['run', 'build'], { cwd: PACKAGE_ROOT, stdio: 'inherit' })
  }

  for (const existing of readdirSync(outDir)) {
    if (existing.endsWith('.tgz')) {
      rmSync(path.join(outDir, existing), { force: true })
    }
  }

  execFileSync('npm', ['pack', '--pack-destination', outDir], { cwd: PACKAGE_ROOT, stdio: 'inherit' })

  const tarballs = readdirSync(outDir).filter((name) => name.endsWith('.tgz'))
  if (tarballs.length !== 1) {
    throw new Error(`Expected exactly 1 packed tarball in ${outDir}, found ${tarballs.length}: ${tarballs.join(', ')}`)
  }

  const tarballPath = path.join(outDir, tarballs[0])
  const manifest = inspectTarball(tarballPath, { expectedVersion: options.expectedVersion })

  if (options.outputManifest) {
    writeFileSync(options.outputManifest, `${JSON.stringify(manifest, null, 2)}\n`)
  }
  if (options.writeSha512) {
    writeFileSync(options.writeSha512, `${manifest.integrity}\n`)
  }

  console.log(`Inspected ${manifest.filename} (${manifest.bytes} bytes, ${manifest.integrity})`)
} finally {
  if (managedTempDir) {
    rmSync(outDir, { recursive: true, force: true })
  }
}
