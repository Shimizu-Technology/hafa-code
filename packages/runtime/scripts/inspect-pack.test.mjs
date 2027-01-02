import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { DEFAULT_ALLOWED_EMAILS, inspectTarball } from './inspect-pack.mjs'

function makeTarball(files, { symlinks = [] } = {}) {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'hafa-inspect-test-'))
  const stageDir = path.join(workDir, 'stage')
  const tarballPath = path.join(workDir, 'shimizu-hafa-runtime-0.1.0.tgz')
  mkdirSync(stageDir, { recursive: true })

  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(stageDir, relPath)
    mkdirSync(path.dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, content)
  }

  for (const { linkPath, target } of symlinks) {
    const fullPath = path.join(stageDir, linkPath)
    mkdirSync(path.dirname(fullPath), { recursive: true })
    symlinkSync(target, fullPath)
  }

  const topEntries = Object.keys(files)
    .concat(symlinks.map((entry) => entry.linkPath))
    .map((entry) => entry.split('/')[0])
  const uniqueTop = [...new Set(topEntries)]
  execFileSync('tar', ['-czf', tarballPath, '-C', stageDir, ...uniqueTop])
  return {
    tarballPath,
    cleanup() {
      rmSync(workDir, { recursive: true, force: true })
    },
  }
}

function validPackageFiles(overrides = {}) {
  return {
    'package/package.json': `${JSON.stringify(
      {
        name: '@shimizu/hafa-runtime',
        version: '0.1.0',
        private: true,
        type: 'module',
        sideEffects: false,
        exports: {
          '.': {
            types: './dist/index.d.ts',
            import: './dist/index.js',
          },
        },
        dependencies: {
          acorn: '8.18.0',
        },
      },
      null,
      2,
    )}\n`,
    'package/README.md': '# @shimizu/hafa-runtime\n',
    'package/dist/index.js': 'export const RUNTIME_VERSIONS = { pyodide: "314.0.3" };\n',
    'package/dist/index.d.ts': 'export declare const RUNTIME_VERSIONS: { readonly pyodide: "314.0.3" };\n',
    ...overrides,
  }
}

describe('inspect-pack', () => {
  it('accepts a clean allowlisted tarball and computes its sha512 integrity', () => {
    const fixture = makeTarball(validPackageFiles())
    try {
      const manifest = inspectTarball(fixture.tarballPath, { expectedVersion: '0.1.0' })
      assert.equal(manifest.name, '@shimizu/hafa-runtime')
      assert.equal(manifest.version, '0.1.0')
      assert.match(manifest.integrity, /^sha512-[A-Za-z0-9+/]+=*$/)
      assert.deepEqual(manifest.files, [
        'package/README.md',
        'package/dist/index.d.ts',
        'package/dist/index.js',
        'package/package.json',
      ])
    } finally {
      fixture.cleanup()
    }
  })

  it('accepts a source map whose sources stay inside packages/runtime/src', () => {
    const map = JSON.stringify({
      version: 3,
      file: 'index.js',
      sources: ['../src/index.ts'],
      names: [],
      mappings: '',
    })
    const fixture = makeTarball(
      validPackageFiles({
        'package/dist/index.js': 'export const x = 1;\n//# sourceMappingURL=index.js.map\n',
        'package/dist/index.js.map': map,
      }),
    )
    try {
      const manifest = inspectTarball(fixture.tarballPath)
      assert.ok(manifest.files.includes('package/dist/index.js.map'))
    } finally {
      fixture.cleanup()
    }
  })

  it('rejects stray files outside the allowlist', () => {
    for (const strayPath of [
      'package/.env',
      'package/config.json',
      'package/scripts/helper.mjs',
      'package/dist/index.test.js',
      'package/dist/notes.txt',
      'package/dist/answers/week1.js',
      'package/dist/app-config.js',
      'package/dist/answers/week1.d.ts',
    ]) {
      const fixture = makeTarball(validPackageFiles({ [strayPath]: 'export const stray = 1;\n' }))
      try {
        assert.throws(
          () => inspectTarball(fixture.tarballPath),
          /Stray file not in allowlist/,
          `Expected failure for stray file ${strayPath}`,
        )
      } finally {
        fixture.cleanup()
      }
    }
  })

  it('rejects source maps with sources outside packages/runtime/src', () => {
    const badSources = [
      '../../web/src/App.tsx',
      '../scripts/inspect-pack.mjs',
      '/Users/example/secret.ts',
      'file:///etc/passwd',
    ]
    for (const badSource of badSources) {
      const map = JSON.stringify({
        version: 3,
        file: 'index.js',
        sources: [badSource],
        names: [],
        mappings: '',
      })
      const fixture = makeTarball(
        validPackageFiles({
          'package/dist/index.js.map': map,
        }),
      )
      try {
        assert.throws(
          () => inspectTarball(fixture.tarballPath),
          /outside packages\/runtime\/src/,
          `Expected failure for source map referencing ${badSource}`,
        )
      } finally {
        fixture.cleanup()
      }
    }
  })

  it('rejects inline data: source maps referencing sources outside packages/runtime/src', () => {
    const badMap = Buffer.from(
      JSON.stringify({
        version: 3,
        file: 'index.js',
        sources: ['../../api/config/secrets.rb'],
        names: [],
        mappings: '',
      }),
    ).toString('base64')
    const fixture = makeTarball(
      validPackageFiles({
        'package/dist/index.js': `export const x = 1;\n//# sourceMappingURL=data:application/json;base64,${badMap}\n`,
      }),
    )
    try {
      assert.throws(() => inspectTarball(fixture.tarballPath), /outside packages\/runtime\/src/)
    } finally {
      fixture.cleanup()
    }
  })

  it('rejects secrets, app config, account code, course challenges, and personal data', () => {
    const badSnippets = [
      ['Anthropic key', 'export const k = "sk-ant-api03-1234567890abcdef";\n', /Anthropic API key/],
      ['OpenAI legacy key', 'export const k = "sk-1234567890abcdefghij123456";\n', /OpenAI API key/],
      ['OpenAI project key', 'export const k = "sk-proj-1234567890abcdef1234";\n', /OpenAI API key/],
      ['Google API key', 'export const k = "AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe";\n', /Google API key/],
      ['Resend API key', 'export const k = "re_123456789_Abcdefghijklmnop";\n', /Resend API key/],
      ['npm token', 'export const k = "npm_1234567890abcdef1234567890abcdef1234";\n', /npm token/],
      ['Clerk key', 'export const k = "pk_live_1234567890abcdef";\n', /Clerk API key/],
      ['Stripe webhook secret', 'export const s = "whsec_test_1234567890abcdef";\n', /Stripe key or webhook secret/],
      ['GitHub token', 'export const t = "ghp_123456789012345678901234567890123456";\n', /GitHub token/],
      ['GitHub token after escaped newline', 'export const t = "prefix\\nghp_123456789012345678901234567890123456";\n', /GitHub token/],
      ['PEM private key', 'export const p = "-----BEGIN RSA PRIVATE KEY-----";\n', /private key PEM header/],
      ['env var', 'export const d = process.env.DATABASE_URL;\n', /secret or app environment variable/],
      ['Clerk bridge', 'export const c = "@clerk/clerk-react";\n', /Hafa Code account or analytics code/],
      ['Practice lab challenge', 'export const q = "Build a greeting";\n', /Hafa Code course answers or practice challenges/],
      ['Shimizu email', 'export const e = "student@shimizu-technology.com";\n', /email address/],
      ['Arbitrary email', 'export const e = "learner@example.org";\n', /email address/],
      ['Local path', 'export const l = "/Users/dev/hafa-code/secret";\n', /local machine absolute path/],
      ['randomUUID', 'export const id = () => crypto.randomUUID();\n', /crypto\.randomUUID/],
    ]

    for (const [name, snippet, expectedError] of badSnippets) {
      const fixture = makeTarball(validPackageFiles({ 'package/dist/index.js': snippet }))
      try {
        assert.throws(
          () => inspectTarball(fixture.tarballPath),
          expectedError,
          `Expected failure for ${name}`,
        )
      } finally {
        fixture.cleanup()
      }
    }
  })

  it('defaults the email exception list to empty and only allows explicitly listed emails', () => {
    assert.deepEqual(DEFAULT_ALLOWED_EMAILS, [])

    const fixture = makeTarball(
      validPackageFiles({
        'package/dist/index.js': 'export const contact = "support@example.org";\n',
      }),
    )
    try {
      assert.throws(() => inspectTarball(fixture.tarballPath), /email address/)
      const manifest = inspectTarball(fixture.tarballPath, {
        allowedEmails: ['Support@Example.org'],
      })
      assert.equal(manifest.name, '@shimizu/hafa-runtime')
      assert.throws(
        () => inspectTarball(fixture.tarballPath, { allowedEmails: ['other@example.org'] }),
        /email address/,
      )
    } finally {
      fixture.cleanup()
    }
  })

  it('rejects sentence-ending email addresses while accepting versioned package specifiers', () => {
    const readmeFixture = makeTarball(
      validPackageFiles({
        'package/README.md': '# @shimizu/hafa-runtime\n\nContact leon@example.com.\n',
      }),
    )
    try {
      assert.throws(() => inspectTarball(readmeFixture.tarballPath), /email address/)
    } finally {
      readmeFixture.cleanup()
    }

    const jsFixture = makeTarball(
      validPackageFiles({
        'package/dist/index.js': '// Ask learner@example.org.\nexport const ok = true;\n',
      }),
    )
    try {
      assert.throws(() => inspectTarball(jsFixture.tarballPath), /email address/)
    } finally {
      jsFixture.cleanup()
    }

    const specifiersFixture = makeTarball(
      validPackageFiles({
        'package/README.md':
          '# @shimizu/hafa-runtime\n\nUses pyodide@314.0.3/full/pyodide.mjs and browser_wasi_shim@0.4.2.\n',
        'package/dist/index.js':
          'export const DEPS = ["pyodide@314.0.3/full/pyodide.mjs", "browser_wasi_shim@0.4.2"];\n',
      }),
    )
    try {
      const manifest = inspectTarball(specifiersFixture.tarballPath)
      assert.equal(manifest.name, '@shimizu/hafa-runtime')
    } finally {
      specifiersFixture.cleanup()
    }
  })

  it('allows ordinary re_ identifiers while rejecting real-shaped Resend API keys', () => {
    const identifierFixture = makeTarball(
      validPackageFiles({
        'package/dist/index.js': 'export function re_raise_learner_error(err) { throw err; }\n',
      }),
    )
    try {
      const manifest = inspectTarball(identifierFixture.tarballPath)
      assert.equal(manifest.name, '@shimizu/hafa-runtime')
    } finally {
      identifierFixture.cleanup()
    }

    const fakeKeyFixture = makeTarball(
      validPackageFiles({
        'package/dist/index.js': 'export const key = "re_98765432_AbCdEfGhIjKlMnOpQrStUvWx";\n',
      }),
    )
    try {
      assert.throws(() => inspectTarball(fakeKeyFixture.tarballPath), /Resend API key/)
    } finally {
      fakeKeyFixture.cleanup()
    }
  })

  it('rejects missing private: true, optionalDependencies, lifecycle scripts, and symlinks', () => {
    const publicPkg = JSON.parse(validPackageFiles()['package/package.json'])
    delete publicPkg.private
    const fixturePublic = makeTarball(validPackageFiles({ 'package/package.json': JSON.stringify(publicPkg) }))
    try {
      assert.throws(() => inspectTarball(fixturePublic.tarballPath), /"private": true/)
    } finally {
      fixturePublic.cleanup()
    }

    for (const optionalDependencies of [{ fsevents: '2.3.3' }, {}]) {
      const optPkg = JSON.parse(validPackageFiles()['package/package.json'])
      optPkg.optionalDependencies = optionalDependencies
      const fixtureOpt = makeTarball(validPackageFiles({ 'package/package.json': JSON.stringify(optPkg) }))
      try {
        assert.throws(() => inspectTarball(fixtureOpt.tarballPath), /optionalDependencies/)
      } finally {
        fixtureOpt.cleanup()
      }
    }

    const hookPkg = JSON.parse(validPackageFiles()['package/package.json'])
    hookPkg.scripts = { postinstall: 'echo bad' }
    const fixtureHook = makeTarball(validPackageFiles({ 'package/package.json': JSON.stringify(hookPkg) }))
    try {
      assert.throws(() => inspectTarball(fixtureHook.tarballPath), /lifecycle script "postinstall"/)
    } finally {
      fixtureHook.cleanup()
    }

    const fixtureSymlink = makeTarball(validPackageFiles(), {
      symlinks: [{ linkPath: 'package/dist/link.js', target: '/etc/passwd' }],
    })
    try {
      assert.throws(() => inspectTarball(fixtureSymlink.tarballPath), /Disallowed tar entry type/)
    } finally {
      fixtureSymlink.cleanup()
    }
  })
})
