import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { RUNTIME_VERSIONS, SUPPORTED_RUNTIME_LANGUAGES } from '../dist/index.js'
import * as pythonWorker from '../dist/workers/python.js'
import * as rubyWorker from '../dist/workers/ruby.js'
import * as javascriptWorker from '../dist/workers/javascript.js'

describe('@shimizu/hafa-runtime built exports', () => {
  it('exports supported languages and pinned runtime versions from root', () => {
    assert.deepEqual(SUPPORTED_RUNTIME_LANGUAGES, ['python', 'ruby', 'javascript'])
    assert.deepEqual(RUNTIME_VERSIONS, {
      pyodide: '314.0.3',
      ruby: '2.9.3-2.9.4',
      quickjs: '0.32.0',
    })
  })

  it('exports matching language and version metadata from each worker subpath', () => {
    assert.equal(pythonWorker.WORKER_LANGUAGE, 'python')
    assert.equal(pythonWorker.WORKER_RUNTIME_VERSION, RUNTIME_VERSIONS.pyodide)
    assert.equal(rubyWorker.WORKER_LANGUAGE, 'ruby')
    assert.equal(rubyWorker.WORKER_RUNTIME_VERSION, RUNTIME_VERSIONS.ruby)
    assert.equal(javascriptWorker.WORKER_LANGUAGE, 'javascript')
    assert.equal(javascriptWorker.WORKER_RUNTIME_VERSION, RUNTIME_VERSIONS.quickjs)
  })
})
