import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  PROJECT_MAX_FILE_BYTES,
  PROJECT_MAX_FILES,
  PROJECT_MAX_PATH_LENGTH,
  PROJECT_MAX_TOTAL_BYTES,
  safeProjectPath,
  stageProjectFiles,
  validateProjectFiles,
} from '../dist/file-staging.js'
import { RunnerValidationError } from '../dist/protocol.js'

describe('file-staging: safeProjectPath and validateProjectFiles', () => {
  it('accepts valid flat and nested paths', () => {
    assert.equal(safeProjectPath('main.py'), 'main.py')
    assert.equal(safeProjectPath(' src/lib/helper.js '), 'src/lib/helper.js')
    assert.equal(safeProjectPath('a'.repeat(PROJECT_MAX_PATH_LENGTH)), 'a'.repeat(PROJECT_MAX_PATH_LENGTH))
  })

  it('rejects invalid paths, escapes, hidden files, and overlong paths', () => {
    const invalid = [
      '',
      '   ',
      '/etc/passwd',
      'dir/',
      'a//b.py',
      './main.py',
      '../secret.py',
      'src/../main.py',
      '.env',
      'src/.hidden.py',
      'src\\helper.py',
      'bad\0name.py',
      'bad"name.py',
      'bad\nname.py',
      'a'.repeat(PROJECT_MAX_PATH_LENGTH + 1),
    ]
    for (const candidate of invalid) {
      assert.throws(() => safeProjectPath(candidate), RunnerValidationError, `Expected failure for ${JSON.stringify(candidate)}`)
    }
  })

  it('enforces max file count (50), per-file size (500 KB), total size (2 MB), duplicates, and missing entry', () => {
    // 50 files ok
    const fifty = Array.from({ length: PROJECT_MAX_FILES }, (_, i) => ({
      path: `f${i}.py`,
      content: 'x = 1',
    }))
    assert.equal(validateProjectFiles(fifty, 'f0.py').ok, true)

    // 51 files rejected
    const fiftyOne = [...fifty, { path: 'f50.py', content: 'x = 1' }]
    assert.equal(validateProjectFiles(fiftyOne, 'f0.py').ok, false)

    // 500 KB exact ok, 500 KB + 1 byte rejected (UTF-8 multi-byte tested too)
    const exactFile = { path: 'main.py', content: 'a'.repeat(PROJECT_MAX_FILE_BYTES) }
    assert.equal(validateProjectFiles([exactFile], 'main.py').ok, true)
    const overFile = { path: 'main.py', content: 'a'.repeat(PROJECT_MAX_FILE_BYTES + 1) }
    assert.equal(validateProjectFiles([overFile], 'main.py').ok, false)
    // Multi-byte UTF-8: 250,000 3-byte chars = 750,000 bytes > 500 KB
    const overUtf8 = { path: 'main.py', content: 'あ'.repeat(200_000) }
    assert.equal(validateProjectFiles([overUtf8], 'main.py').ok, false)

    // 2 MB total limit: 5 files of 450 KB = 2.25 MB > 2 MB
    const chunk = 'a'.repeat(450 * 1024)
    const overTotal = [0, 1, 2, 3, 4].map((i) => ({ path: `f${i}.py`, content: chunk }))
    assert.ok(overTotal.length * chunk.length > PROJECT_MAX_TOTAL_BYTES)
    assert.equal(validateProjectFiles(overTotal, 'f0.py').ok, false)

    // Duplicate paths rejected (including whitespace-trimmed duplicates)
    assert.equal(
      validateProjectFiles(
        [
          { path: 'main.py', content: 'a = 1' },
          { path: ' main.py ', content: 'a = 2' },
        ],
        'main.py',
      ).ok,
      false,
    )

    // Missing entry rejected
    assert.equal(validateProjectFiles([{ path: 'helper.py', content: '' }], 'main.py').ok, false)

    // Empty files list rejected
    assert.equal(validateProjectFiles([], 'main.py').ok, false)

    // Path that is both a file and a folder rejected (in either order and nested)
    assert.equal(
      validateProjectFiles(
        [
          { path: 'lib', content: 'x = 1' },
          { path: 'lib/a.py', content: 'y = 2' },
        ],
        'lib/a.py',
      ).ok,
      false,
    )
    assert.equal(
      validateProjectFiles(
        [
          { path: 'lib/a.py', content: 'y = 2' },
          { path: 'lib', content: 'x = 1' },
        ],
        'lib/a.py',
      ).ok,
      false,
    )
    assert.equal(
      validateProjectFiles(
        [
          { path: 'src/lib', content: 'x = 1' },
          { path: 'src/lib/nested/mod.js', content: 'export const y = 2' },
        ],
        'src/lib/nested/mod.js',
      ).ok,
      false,
    )

    // stageProjectFiles throws RunnerValidationError on invalid input
    assert.throws(() => stageProjectFiles([], 'main.py'), RunnerValidationError)
  })
})
