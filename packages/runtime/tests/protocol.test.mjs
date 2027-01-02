import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  randomHex,
  RUNTIME_VERSIONS,
  SUPPORTED_RUNTIME_LANGUAGES,
} from '../dist/index.js'
import * as protocolMod from '../dist/protocol.js'
import * as limitsMod from '../dist/limits.js'
import * as fileStagingMod from '../dist/file-staging.js'
import * as stdinMod from '../dist/stdin.js'
import * as tracebackMod from '../dist/traceback.js'
import * as frameProtocolMod from '../dist/frame-protocol.js'
import * as pythonWorker from '../dist/workers/python.js'
import * as rubyWorker from '../dist/workers/ruby.js'
import * as javascriptWorker from '../dist/workers/javascript.js'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('@shimizu/hafa-runtime packaging and exports', () => {
  it('enforces 0.2 packaging rules in package.json', () => {
    const pkg = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))
    assert.equal(pkg.name, '@shimizu/hafa-runtime')
    assert.match(pkg.version, /^0\.2\.0(?:-test\.\d+)?$/)
    assert.equal(pkg.private, true)
    assert.equal(pkg.type, 'module')
    assert.equal(pkg.sideEffects, false)
    assert.deepEqual(Object.keys(pkg.dependencies), ['acorn'])
    assert.match(pkg.dependencies.acorn, /^\d+\.\d+\.\d+$/)
    assert.equal(pkg.peerDependencies.pyodide, '314.0.3')
    assert.ok(pkg.peerDependencies['@bjorn3/browser_wasi_shim'])
    assert.ok(pkg.peerDependencies['@ruby/wasm-wasi'])
    assert.ok(pkg.peerDependencies['@jitl/quickjs-wasmfile-release-sync'])
    assert.ok(pkg.peerDependencies['quickjs-emscripten'])
    assert.equal(pkg.peerDependencies['@ruby/3.3-wasm-wasi'], undefined)
    assert.deepEqual(Object.keys(pkg.exports).sort(), [
      '.',
      './file-staging',
      './frame-protocol',
      './limits',
      './protocol',
      './stdin',
      './traceback',
      './workers/javascript',
      './workers/python',
      './workers/ruby',
    ])
  })

  it('exports supported languages and pinned runtime versions from root and protocol', () => {
    assert.deepEqual(SUPPORTED_RUNTIME_LANGUAGES, ['python', 'ruby', 'javascript'])
    assert.deepEqual(RUNTIME_VERSIONS, {
      pyodide: '314.0.3',
      ruby: '2.9.3-2.9.4',
      quickjs: '0.32.0',
    })
    assert.deepEqual(protocolMod.RUNTIME_VERSIONS, RUNTIME_VERSIONS)
  })

  it('exports all pinned subpath APIs', () => {
    assert.equal(typeof limitsMod.createExecutionTimer, 'function')
    assert.equal(typeof limitsMod.createRunOutput, 'function')
    assert.equal(typeof fileStagingMod.safeProjectPath, 'function')
    assert.equal(typeof fileStagingMod.validateProjectFiles, 'function')
    assert.equal(typeof fileStagingMod.stageProjectFiles, 'function')
    assert.equal(typeof fileStagingMod.analyzeJavaScriptProject, 'function')
    assert.equal(typeof fileStagingMod.bundleJavaScriptProject, 'function')
    assert.equal(typeof fileStagingMod.RUBY_REQUIRE_RELATIVE_RESOLVER, 'string')
    assert.equal(typeof stdinMod.createStdinBridge, 'function')
    assert.equal(typeof stdinMod.createAuthoredStdinReader, 'function')
    assert.equal(typeof stdinMod.NeedsInputError, 'function')
    assert.equal(typeof tracebackMod.cleanPythonTraceback, 'function')
    assert.equal(typeof tracebackMod.locateError, 'function')
    assert.equal(typeof frameProtocolMod.validateHostMessage, 'function')
    assert.equal(typeof frameProtocolMod.validateFrameMessage, 'function')
    assert.equal(typeof protocolMod.isTerminalRunEvent, 'function')
    assert.equal(typeof protocolMod.MAX_PROMPT_CHARS, 'number')
  })

  it('exports worker functions and metadata from each worker subpath', () => {
    assert.equal(pythonWorker.WORKER_LANGUAGE, 'python')
    assert.equal(pythonWorker.WORKER_RUNTIME_VERSION, RUNTIME_VERSIONS.pyodide)
    assert.equal(typeof pythonWorker.loadPythonRuntime, 'function')
    assert.equal(typeof pythonWorker.runPython, 'function')
    assert.equal(typeof pythonWorker.runPythonHarness, 'function')

    assert.equal(rubyWorker.WORKER_LANGUAGE, 'ruby')
    assert.equal(rubyWorker.WORKER_RUNTIME_VERSION, RUNTIME_VERSIONS.ruby)
    assert.equal(typeof rubyWorker.loadRubyModule, 'function')
    assert.equal(typeof rubyWorker.runRubyInteractive, 'function')
    assert.equal(typeof rubyWorker.runRubyHarness, 'function')
    assert.equal(typeof rubyWorker.runRubyOneShot, 'function')

    assert.equal(javascriptWorker.WORKER_LANGUAGE, 'javascript')
    assert.equal(javascriptWorker.WORKER_RUNTIME_VERSION, RUNTIME_VERSIONS.quickjs)
    assert.equal(typeof javascriptWorker.loadQuickJs, 'function')
    assert.equal(typeof javascriptWorker.runJavaScript, 'function')
    assert.equal(typeof javascriptWorker.runJavaScriptHarness, 'function')
  })

  it('generates 64-char hex nonces via crypto.getRandomValues', () => {
    const a = randomHex(32)
    const b = randomHex(32)
    assert.match(a, /^[0-9a-f]{64}$/)
    assert.match(b, /^[0-9a-f]{64}$/)
    assert.notEqual(a, b)
  })
})
