import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const PACKAGE_NAME = '@shimizu/hafa-runtime'
const REQUIRED_FILES = [
  'package/package.json',
  'package/README.md',
  'package/dist/index.js',
  'package/dist/index.d.ts',
]

const ALLOWED_STATIC_FILES = new Set([
  'package/package.json',
  'package/README.md',
  'package/LICENSE',
  'package/LICENSE.txt',
])

const ALLOWED_DIST_FILES = new Set([
  'package/dist/index.js',
  'package/dist/index.d.ts',
  'package/dist/protocol.js',
  'package/dist/protocol.d.ts',
  'package/dist/integrity.js',
  'package/dist/integrity.d.ts',
  'package/dist/limits.js',
  'package/dist/limits.d.ts',
  'package/dist/file-staging.js',
  'package/dist/file-staging.d.ts',
  'package/dist/project-files.js',
  'package/dist/project-files.d.ts',
  'package/dist/js-analysis.js',
  'package/dist/js-analysis.d.ts',
  'package/dist/stdin.js',
  'package/dist/stdin.d.ts',
  'package/dist/traceback.js',
  'package/dist/traceback.d.ts',
  'package/dist/frame-protocol.js',
  'package/dist/frame-protocol.d.ts',
  'package/dist/workers/python.js',
  'package/dist/workers/python.d.ts',
  'package/dist/workers/ruby.js',
  'package/dist/workers/ruby.d.ts',
  'package/dist/workers/javascript.js',
  'package/dist/workers/javascript.d.ts',
])

const ALLOWED_DIST_SOURCE_MAPS = new Set(
  [...ALLOWED_DIST_FILES].map((filePath) => `${filePath}.map`),
)

const FORBIDDEN_LIFECYCLE_SCRIPTS = new Set([
  'preinstall',
  'install',
  'postinstall',
  'prepare',
  'prepublish',
  'prepublishOnly',
  'publish',
])

const ALLOWED_DEPENDENCIES = new Set(['acorn'])
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+$/
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

export const DEFAULT_ALLOWED_EMAILS = Object.freeze([])

const EMAIL_ADDRESS_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-]|\.[A-Za-z0-9])/g

function keyPattern(body) {
  return new RegExp(`(?:\\b|(?<=\\\\[bnrtfv0]|\\\\x[0-9A-Fa-f]{2}|\\\\u[0-9A-Fa-f]{4}))${body}\\b`)
}

const FORBIDDEN_CONTENT_RULES = [
  { label: 'private key PEM header', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'Anthropic API key', regex: keyPattern('sk-ant-[A-Za-z0-9_-]{10,}') },
  { label: 'OpenAI API key', regex: keyPattern('sk-(?:proj-[A-Za-z0-9_-]{12,}|(?!ant-)[A-Za-z0-9_-]{20,})') },
  { label: 'Google API key', regex: keyPattern('AIza[0-9A-Za-z_-]{20,}') },
  {
    label: 'Resend API key',
    regex: keyPattern('re_(?=[A-Za-z0-9_]*[A-Z])(?=[A-Za-z0-9_]*[0-9])[A-Za-z0-9_]{20,}'),
  },
  { label: 'npm token', regex: keyPattern('npm_[A-Za-z0-9]{16,}') },
  { label: 'Clerk API key', regex: keyPattern('(?:pk|sk)_(?:live|test)_[A-Za-z0-9]{10,}') },
  { label: 'Stripe key or webhook secret', regex: keyPattern('(?:rk|whsec)_(?:live|test)?_?[A-Za-z0-9]{10,}') },
  { label: 'GitHub token', regex: keyPattern('(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}') },
  { label: 'AWS access key', regex: keyPattern('AKIA[0-9A-Z]{16}') },
  {
    label: 'secret or app environment variable',
    regex: /\b(?:DATABASE_URL|E2E_DATABASE_URL|SECRET_KEY_BASE|CLERK_SECRET_KEY|CLERK_PUBLISHABLE_KEY|VITE_CLERK_PUBLISHABLE_KEY|VITE_POSTHOG_KEY|POSTHOG_API_KEY|RESEND_API_KEY|STRIPE_SECRET_KEY|NETLIFY_AUTH_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|VITE_E2E_AUTH)\b/,
  },
  { label: 'credentialed database or cache URL', regex: /\b(?:postgres(?:ql)?|redis|mysql):\/\/[^\s'"]+:[^\s'"]+@/i },
  {
    label: 'Hafa Code account or analytics code',
    regex: /@clerk\/clerk-react|\bClerkBridge\b|clerk\.code\.shimizu-technology\.com|clerk\.accounts\.dev|\bposthog-js\b|\/api\/v1\/|\btest_token_/,
  },
  {
    label: 'Hafa Code course answers or practice challenges',
    regex: /\bpracticeLab\b|\bPracticeLab\b|\bLearningSidecar\b|\bstarterLinks\b|Build a greeting/,
  },
  {
    label: 'local machine absolute path',
    regex: /(?:^|[\s"'`(=])(?:\/Users\/[A-Za-z0-9._-]+\/|\/home\/runner\/|[A-Z]:\\Users\\)/,
  },
]

function normalizeTarEntryPath(rawPath) {
  let normalized = rawPath.replace(/^\.\//, '')
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

function isAllowedFile(entryPath) {
  return (
    ALLOWED_STATIC_FILES.has(entryPath) ||
    ALLOWED_DIST_FILES.has(entryPath) ||
    ALLOWED_DIST_SOURCE_MAPS.has(entryPath)
  )
}

function collectExportTargets(exportsField, targets = []) {
  if (typeof exportsField === 'string') {
    targets.push(exportsField)
    return targets
  }
  if (exportsField && typeof exportsField === 'object') {
    for (const value of Object.values(exportsField)) {
      collectExportTargets(value, targets)
    }
  }
  return targets
}

function scanTextForForbiddenPatterns(label, text, errors, allowedEmails = DEFAULT_ALLOWED_EMAILS) {
  for (const rule of FORBIDDEN_CONTENT_RULES) {
    if (rule.regex.test(text)) {
      errors.push(`${label}: matched forbidden pattern (${rule.label}).`)
    }
  }

  const allowedEmailSet = new Set(allowedEmails.map((email) => email.toLowerCase()))
  for (const match of text.matchAll(EMAIL_ADDRESS_RE)) {
    if (!allowedEmailSet.has(match[0].toLowerCase())) {
      errors.push(`${label}: matched forbidden pattern (email address).`)
      break
    }
  }
}

function validateSourceMapObject(mapLabel, mapEntryPath, mapObj, errors, allowedEmails = DEFAULT_ALLOWED_EMAILS) {
  if (!mapObj || typeof mapObj !== 'object' || mapObj.version !== 3) {
    errors.push(`${mapLabel}: invalid source map (expected version 3 JSON object).`)
    return
  }

  if (!Array.isArray(mapObj.sources) || mapObj.sources.length === 0) {
    errors.push(`${mapLabel}: source map must have a non-empty sources array.`)
    return
  }

  const sourceRoot = typeof mapObj.sourceRoot === 'string' ? mapObj.sourceRoot : ''
  if (sourceRoot) {
    if (sourceRoot.startsWith('/') || sourceRoot.includes('\\') || URL_SCHEME_RE.test(sourceRoot)) {
      errors.push(`${mapLabel}: sourceRoot escapes packages/runtime/src (${sourceRoot}).`)
      return
    }
  }

  const relMapPath = mapEntryPath.replace(/^package\//, '')
  const mapDirInRepo = path.posix.join('packages/runtime', path.posix.dirname(relMapPath))

  for (const source of mapObj.sources) {
    if (typeof source !== 'string' || source.length === 0) {
      errors.push(`${mapLabel}: invalid source map entry (${String(source)}).`)
      continue
    }
    if (source.startsWith('/') || source.includes('\\') || URL_SCHEME_RE.test(source)) {
      errors.push(`${mapLabel}: source map references source outside packages/runtime/src (${source}).`)
      continue
    }
    const combined = path.posix.normalize(path.posix.join(mapDirInRepo, sourceRoot, source))
    if (!combined.startsWith('packages/runtime/src/') || combined === 'packages/runtime/src/') {
      errors.push(
        `${mapLabel}: source map references source outside packages/runtime/src (${source} -> ${combined}).`,
      )
    }
  }

  if (Array.isArray(mapObj.sourcesContent)) {
    mapObj.sourcesContent.forEach((content, index) => {
      if (typeof content === 'string') {
        scanTextForForbiddenPatterns(`${mapLabel} sourcesContent[${index}]`, content, errors, allowedEmails)
      }
    })
  }
}

function validateInlineOrLinkedSourceMaps(
  entryPath,
  content,
  fileSet,
  errors,
  allowedEmails = DEFAULT_ALLOWED_EMAILS,
) {
  const directiveRe = /\/\/[#@]\s*sourceMappingURL=([^\s]+)|\/\*[#@]\s*sourceMappingURL=([^\s*]+)\s*\*\//g
  for (const match of content.matchAll(directiveRe)) {
    const target = (match[1] ?? match[2] ?? '').trim()
    if (!target) continue

    if (target.startsWith('data:')) {
      const commaIndex = target.indexOf(',')
      if (commaIndex === -1) {
        errors.push(`${entryPath}: malformed inline sourceMappingURL.`)
        continue
      }
      const meta = target.slice(5, commaIndex)
      const payload = target.slice(commaIndex + 1)
      let decoded
      try {
        decoded = meta.includes(';base64')
          ? Buffer.from(payload, 'base64').toString('utf8')
          : decodeURIComponent(payload)
        const parsed = JSON.parse(decoded)
        validateSourceMapObject(`${entryPath} (inline source map)`, entryPath, parsed, errors, allowedEmails)
      } catch (error) {
        errors.push(`${entryPath}: unable to parse inline source map (${error.message}).`)
      }
      continue
    }

    if (target.startsWith('/') || target.includes('\\') || URL_SCHEME_RE.test(target)) {
      errors.push(`${entryPath}: sourceMappingURL must not be absolute or external (${target}).`)
      continue
    }

    const resolvedMap = path.posix.normalize(path.posix.join(path.posix.dirname(entryPath), target))
    if (!resolvedMap.startsWith('package/dist/') || !fileSet.has(resolvedMap)) {
      errors.push(`${entryPath}: sourceMappingURL points outside archive dist (${target} -> ${resolvedMap}).`)
    }
  }
}

export function computeIntegrity(tarballPath) {
  const bytes = readFileSync(tarballPath)
  return {
    bytes: bytes.length,
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

export function inspectTarball(tarballPath, { expectedVersion, allowedEmails = DEFAULT_ALLOWED_EMAILS } = {}) {
  const resolvedTarball = path.resolve(tarballPath)
  const errors = []

  const listRaw = execFileSync('tar', ['-tzf', resolvedTarball], { encoding: 'utf8' })
  const verboseRaw = execFileSync('tar', ['-tvzf', resolvedTarball], { encoding: 'utf8' })
  const listLines = listRaw.split(/\r?\n/).filter(Boolean)
  const verboseLines = verboseRaw.split(/\r?\n/).filter(Boolean)

  if (listLines.length === 0) {
    throw new Error('Tarball is empty.')
  }
  if (listLines.length !== verboseLines.length) {
    throw new Error(`Tar listing mismatch (${listLines.length} paths vs ${verboseLines.length} metadata rows).`)
  }

  const fileEntries = []
  const seenFiles = new Set()

  for (let index = 0; index < listLines.length; index += 1) {
    const rawPath = listLines[index]
    const typeChar = verboseLines[index][0]

    if (typeChar !== '-' && typeChar !== 'd') {
      errors.push(`Disallowed tar entry type '${typeChar}' for ${rawPath} (symlinks/hardlinks/devices are forbidden).`)
      continue
    }

    if (rawPath.startsWith('/') || rawPath.includes('\\') || rawPath.includes('\0')) {
      errors.push(`Unsafe tar entry path: ${rawPath}`)
      continue
    }

    const segments = rawPath.split('/').filter(Boolean)
    if (segments.includes('..')) {
      errors.push(`Path traversal entry in tarball: ${rawPath}`)
      continue
    }

    const normalized = normalizeTarEntryPath(rawPath)
    if (normalized !== 'package' && !normalized.startsWith('package/')) {
      errors.push(`Entry outside package/ root: ${rawPath}`)
      continue
    }

    if (typeChar === 'd') continue

    if (seenFiles.has(normalized)) {
      errors.push(`Duplicate tar entry: ${normalized}`)
      continue
    }
    seenFiles.add(normalized)
    fileEntries.push(normalized)

    if (!isAllowedFile(normalized)) {
      errors.push(`Stray file not in allowlist: ${normalized}`)
    }
  }

  for (const requiredFile of REQUIRED_FILES) {
    if (!seenFiles.has(requiredFile)) {
      errors.push(`Missing required file in tarball: ${requiredFile}`)
    }
  }

  // Only extract after path/type validation succeeds so malformed archives cannot escape temp dir.
  if (errors.length > 0) {
    throw new Error(`Archive inspection failed:\n- ${errors.join('\n- ')}`)
  }

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'hafa-runtime-inspect-'))
  try {
    execFileSync('tar', ['-xzf', resolvedTarball, '-C', tempDir])

    const pkgJsonPath = path.join(tempDir, 'package', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))

    if (pkg.name !== PACKAGE_NAME) {
      errors.push(`package.json name must be ${PACKAGE_NAME}, got ${String(pkg.name)}.`)
    }
    if (pkg.private !== true) {
      errors.push('package.json must set "private": true so the package cannot be published to npm.')
    }
    if (pkg.type !== 'module') {
      errors.push(`package.json must set "type": "module", got ${String(pkg.type)}.`)
    }
    if (pkg.sideEffects !== false) {
      errors.push('package.json must set "sideEffects": false.')
    }
    if (pkg.publishConfig !== undefined) {
      errors.push('package.json must not define publishConfig.')
    }
    if (expectedVersion && pkg.version !== expectedVersion) {
      errors.push(`package.json version (${pkg.version}) does not match expected version (${expectedVersion}).`)
    }

    for (const scriptName of Object.keys(pkg.scripts ?? {})) {
      if (FORBIDDEN_LIFECYCLE_SCRIPTS.has(scriptName)) {
        errors.push(`package.json must not define lifecycle script "${scriptName}".`)
      }
    }

    for (const [depName, depVersion] of Object.entries(pkg.dependencies ?? {})) {
      if (!ALLOWED_DEPENDENCIES.has(depName)) {
        errors.push(`Disallowed dependency in package.json: ${depName}`)
      } else if (typeof depVersion !== 'string' || !EXACT_SEMVER_RE.test(depVersion)) {
        errors.push(`Dependency ${depName} must be exact-pinned semver, got ${String(depVersion)}.`)
      }
    }

    if (pkg.optionalDependencies !== undefined) {
      errors.push('package.json must not define optionalDependencies.')
    }

    for (const exportTarget of collectExportTargets(pkg.exports)) {
      const normalizedExport = path.posix.normalize(path.posix.join('package', exportTarget))
      if (!seenFiles.has(normalizedExport)) {
        errors.push(`package.json export target missing from tarball: ${exportTarget} (${normalizedExport}).`)
      }
    }

    for (const entryPath of fileEntries) {
      const extractedPath = path.join(tempDir, ...entryPath.split('/'))
      const text = readFileSync(extractedPath, 'utf8')
      scanTextForForbiddenPatterns(entryPath, text, errors, allowedEmails)

      if (entryPath.startsWith('package/dist/') && /\brandomUUID\b/.test(text)) {
        errors.push(`${entryPath}: built output must not reference crypto.randomUUID.`)
      }

      if (entryPath.endsWith('.map')) {
        let parsedMap
        try {
          parsedMap = JSON.parse(text)
        } catch (error) {
          errors.push(`${entryPath}: invalid JSON source map (${error.message}).`)
          continue
        }
        validateSourceMapObject(entryPath, entryPath, parsedMap, errors, allowedEmails)
      } else if (entryPath.endsWith('.js') || entryPath.endsWith('.d.ts')) {
        validateInlineOrLinkedSourceMaps(entryPath, text, seenFiles, errors, allowedEmails)
      }
    }

    if (errors.length > 0) {
      throw new Error(`Archive inspection failed:\n- ${errors.join('\n- ')}`)
    }

    const hashes = computeIntegrity(resolvedTarball)
    return {
      name: pkg.name,
      version: pkg.version,
      filename: path.basename(resolvedTarball),
      bytes: hashes.bytes,
      integrity: hashes.integrity,
      sha256: hashes.sha256,
      files: fileEntries.sort(),
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function parseCliArgs(argv) {
  const args = { tarball: null, expectedVersion: undefined, outputManifest: undefined, writeSha512: undefined }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--expected-version') {
      args.expectedVersion = argv[++i]
    } else if (token === '--output-manifest') {
      args.outputManifest = argv[++i]
    } else if (token === '--write-sha512') {
      args.writeSha512 = argv[++i]
    } else if (!token.startsWith('--') && !args.tarball) {
      args.tarball = token
    } else {
      throw new Error(`Unknown argument: ${token}`)
    }
  }
  if (!args.tarball) {
    throw new Error(
      'Usage: node scripts/inspect-pack.mjs <tarball.tgz> [--expected-version <semver>] [--output-manifest <file>] [--write-sha512 <file>]',
    )
  }
  return args
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const cli = parseCliArgs(process.argv.slice(2))
    const manifest = inspectTarball(cli.tarball, { expectedVersion: cli.expectedVersion })
    if (cli.outputManifest) {
      writeFileSync(cli.outputManifest, `${JSON.stringify(manifest, null, 2)}\n`)
    }
    if (cli.writeSha512) {
      writeFileSync(cli.writeSha512, `${manifest.integrity}\n`)
    }
    console.log(JSON.stringify(manifest, null, 2))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
