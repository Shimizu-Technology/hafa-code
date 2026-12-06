import { describe, expect, test, vi } from 'vitest'
import {
  HINT_CODE_MAX_CHARS,
  HINT_HANDOFF_MAX_URL_LENGTH,
  HINT_OUTPUT_MAX_CHARS,
  HINT_SAME_TAB_QUERY,
  buildHintHandoffUrl,
  hintFilesSignature,
  hintHandoffCarriesCode,
  openHintHandoff,
  parseHintTarget,
  selectHintFiles,
  trimRunOutput,
  type HintFile,
  type HintHandoffPayload,
  type HintRunRecord,
  type HintTarget,
} from './hintHandoff'
import { decodeHintHandoff } from '../test/hintHandoff'

const PROD_TARGET: HintTarget = { origin: 'https://learn.codeschoolofguam.com', lessonId: '42', blockId: '9', cohortId: '7' }

const decodeHandoff = decodeHintHandoff as (url: string) => HintHandoffPayload

function runRecord(files: HintFile[], outcome: Partial<HintRunRecord['outcome']> = {}): HintRunRecord {
  return {
    projectId: 'p1',
    at: '2026-12-06T10:15:00.000Z',
    outcome: { status: 'error', stdout: 'Total: 3\n', stderr: 'Traceback (most recent call last):\nNameError: name x is not defined', durationMs: 12, ...outcome },
    filesSignature: hintFilesSignature(files),
  }
}

describe('hint target from the stored lesson link', () => {
  test('reads the lesson, block, and cohort from an allowed Learn return', () => {
    expect(parseHintTarget('https://learn.codeschoolofguam.com/lessons/42?cohort_id=7#block-9')).toEqual(PROD_TARGET)
    expect(parseHintTarget('https://learn.codeschoolofguam.com/lessons/42#block-9')).toEqual({ ...PROD_TARGET, cohortId: null })
    expect(parseHintTarget('https://deploy-preview-12--csg-learn.netlify.app/lessons/42#block-9')?.origin).toBe('https://deploy-preview-12--csg-learn.netlify.app')
  })

  test('needs /lessons/<id> with #block-<id> on an allowed origin', () => {
    for (const url of [
      'https://learn.codeschoolofguam.com/lessons/42',
      'https://learn.codeschoolofguam.com/lessons/42#block-x',
      'https://learn.codeschoolofguam.com/lessons/042#block-9',
      'https://learn.codeschoolofguam.com/lessons/42/edit#block-9',
      'https://learn.codeschoolofguam.com/dashboard#block-9',
      'https://evil.example/lessons/42#block-9',
      'javascript:alert(1)',
      null,
    ]) expect(parseHintTarget(url)).toBeNull()
    expect(parseHintTarget('https://learn.codeschoolofguam.com/lessons/42?cohort_id=abc#block-9')?.cohortId).toBeNull()
  })

  test('rejects look-alike and spoofed origins', () => {
    for (const url of [
      'https://learn.codeschoolofguam.com./lessons/42#block-9',
      'https://deploy-preview-12--csg-learn.netlify.app./lessons/42#block-9',
      'https://learn.codeschoolofguam.com.evil.example/lessons/42#block-9',
      'https://learn.codeschoolofguam.com@evil.example/lessons/42#block-9',
      'https://user@learn.codeschoolofguam.com/lessons/42#block-9',
      'https://learn.codeschoolofguam.com:8443/lessons/42#block-9',
      'http://learn.codeschoolofguam.com/lessons/42#block-9',
      'https://learn.codeschoolofguam.com\\@evil.example/lessons/42#block-9',
    ]) expect(parseHintTarget(url)).toBeNull()
    expect(parseHintTarget('https://LEARN.CodeSchoolOfGuam.com/lessons/42#block-9')?.origin).toBe('https://learn.codeschoolofguam.com')
  })

  test('accepts a local Learn server only when development origins are allowed', () => {
    expect(parseHintTarget('http://localhost:5173/lessons/42#block-9')).toBeNull()
    expect(parseHintTarget('http://localhost:5173/lessons/42#block-9', { allowDevOrigins: true })?.origin).toBe('http://localhost:5173')
  })
})

describe('where the code can go', () => {
  test('production builds send code only to CSG Learn production', () => {
    expect(hintHandoffCarriesCode('https://learn.codeschoolofguam.com')).toBe(true)
    expect(hintHandoffCarriesCode('https://deploy-preview-12--csg-learn.netlify.app')).toBe(false)
    expect(hintHandoffCarriesCode('http://localhost:5173')).toBe(false)
    for (const origin of [
      'https://learn.codeschoolofguam.com.',
      'https://learn.codeschoolofguam.com:8443',
      'https://learn.codeschoolofguam.com.evil.example',
      'https://evil.example',
    ]) expect(hintHandoffCarriesCode(origin)).toBe(false)
    expect(hintHandoffCarriesCode('http://localhost:5173', { allowDevOrigins: true })).toBe(true)
  })

  test('a deploy preview gets the return link without the code', () => {
    const files = [{ path: 'main.py', content: 'print("CANARY-PREVIEW")' }]
    const { url, carriesCode } = buildHintHandoffUrl({ target: { ...PROD_TARGET, origin: 'https://deploy-preview-12--csg-learn.netlify.app' }, files, entryPath: 'main.py', run: null })
    expect(carriesCode).toBe(false)
    expect(url).toBe('https://deploy-preview-12--csg-learn.netlify.app/hint-handoff?lesson=42&block=9&cohort_id=7')
  })
})

describe('the hand-off address', () => {
  test('puts only the ids in the query and the code and last run in the fragment', () => {
    const files = [{ path: 'helpers.py', content: 'def add(a, b):\n    return a + b\n' }, { path: 'main.py', content: 'print(add(1, x))  # CANARY-CODE' }]
    const { url, carriesCode } = buildHintHandoffUrl({ target: PROD_TARGET, files, entryPath: 'main.py', run: runRecord(files) })
    expect(carriesCode).toBe(true)
    const parsed = new URL(url)
    expect(`${parsed.origin}${parsed.pathname}${parsed.search}`).toBe('https://learn.codeschoolofguam.com/hint-handoff?lesson=42&block=9&cohort_id=7')
    expect(`${parsed.pathname}${parsed.search}`).not.toContain('CANARY')
    expect(decodeHandoff(url)).toEqual({
      v: 1,
      files: [files[1], files[0]],
      omitted: [],
      run: { at: '2026-12-06T10:15:00.000Z', status: 'error', output: 'Total: 3\nTraceback (most recent call last):\nNameError: name x is not defined', outputTrimmed: false },
      changedSinceRun: false,
    })
  })

  test('says when the code has not run in this session or changed since the run', () => {
    const files = [{ path: 'main.py', content: 'print(1)' }]
    expect(decodeHandoff(buildHintHandoffUrl({ target: PROD_TARGET, files, entryPath: 'main.py', run: null }).url)).toMatchObject({ run: null, changedSinceRun: false })
    const run = runRecord(files, { status: 'success', stdout: '1\n', stderr: '' })
    const edited = [{ path: 'main.py', content: 'print(2)' }]
    expect(decodeHandoff(buildHintHandoffUrl({ target: PROD_TARGET, files: edited, entryPath: 'main.py', run }).url)).toMatchObject({ run: { status: 'ok', output: '1\n' }, changedSinceRun: true })
  })

  test('sends no code when the result is over the URL bound', () => {
    // Hard-to-compress paths of files left out of the bounds push the address past 32,000 characters.
    let seed = 1
    const randomPath = () => Array.from({ length: 96 }, () => {
      seed = (seed * 48271) % 2147483647
      return 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[seed % 62]
    }).join('') + '.py'
    const files = [{ path: 'main.py', content: 'print("CANARY-LARGE")' }, ...Array.from({ length: 400 }, () => ({ path: randomPath(), content: 'x'.repeat(HINT_CODE_MAX_CHARS) }))]
    const { url, carriesCode } = buildHintHandoffUrl({ target: PROD_TARGET, files, entryPath: 'main.py', run: null })
    expect(carriesCode).toBe(false)
    expect(url).toBe('https://learn.codeschoolofguam.com/hint-handoff?lesson=42&block=9&cohort_id=7')
  })

  test('keeps the largest project the bounds allow under the URL bound', () => {
    const files = Array.from({ length: 8 }, (_, index) => ({ path: `file${index}.py`, content: `${index}`.repeat(1_000) }))
    const output = 'line of output\n'.repeat(500)
    const { url, carriesCode } = buildHintHandoffUrl({ target: PROD_TARGET, files, entryPath: 'file0.py', run: runRecord(files, { stdout: output, stderr: '' }) })
    expect(carriesCode).toBe(true)
    expect(url.length).toBeLessThanOrEqual(HINT_HANDOFF_MAX_URL_LENGTH)
    const payload = decodeHandoff(url)
    expect(payload.files.reduce((sum, file) => sum + file.content.length, 0)).toBe(HINT_CODE_MAX_CHARS)
    expect(payload.run?.output.length).toBeLessThanOrEqual(HINT_OUTPUT_MAX_CHARS)
    expect(payload.run?.outputTrimmed).toBe(true)
  })
})

describe('code bounds', () => {
  test('entry file first, then project order, leaving out files that would pass the total', () => {
    const files = [
      { path: 'a.py', content: 'a'.repeat(3_000) },
      { path: 'big.py', content: 'b'.repeat(5_000) },
      { path: 'main.py', content: 'm'.repeat(2_000) },
      { path: 'c.py', content: 'c'.repeat(3_000) },
    ]
    expect(selectHintFiles(files, 'main.py')).toEqual({ files: [files[2], files[0], files[3]], omitted: ['big.py'] })
  })

  test('at most 8 files', () => {
    const files = Array.from({ length: 10 }, (_, index) => ({ path: `f${index}.py`, content: 'x' }))
    const selection = selectHintFiles(files, 'f9.py')!
    expect(selection.files.map((file) => file.path)).toEqual(['f9.py', 'f0.py', 'f1.py', 'f2.py', 'f3.py', 'f4.py', 'f5.py', 'f6.py'])
    expect(selection.omitted).toEqual(['f7.py', 'f8.py'])
  })

  test('one file may use the whole total; an entry file over it sends no code', () => {
    expect(selectHintFiles([{ path: 'main.py', content: 'x'.repeat(HINT_CODE_MAX_CHARS) }], 'main.py')?.files).toHaveLength(1)
    const tooBig = [{ path: 'main.py', content: 'x'.repeat(HINT_CODE_MAX_CHARS + 1) }, { path: 'small.py', content: 'y' }]
    expect(selectHintFiles(tooBig, 'main.py')).toBeNull()
    const { url, carriesCode } = buildHintHandoffUrl({ target: PROD_TARGET, files: tooBig, entryPath: 'main.py', run: null })
    expect(carriesCode).toBe(false)
    expect(new URL(url).hash).toBe('')
  })

  test('drops paths over 100 characters or with control characters', () => {
    const files = [{ path: 'main.py', content: '' }, { path: `${'d/'.repeat(50)}x.py`, content: '' }, { path: 'bad\u0007.py', content: '' }]
    expect(selectHintFiles(files, 'main.py')).toEqual({ files: [files[0]], omitted: [] })
    expect(selectHintFiles([{ path: 'bad\n.py', content: '' }], 'bad\n.py')).toBeNull()
  })
})

describe('run output bounds', () => {
  test('keeps short output whole', () => {
    expect(trimRunOutput('hello\n')).toEqual({ output: 'hello\n', trimmed: false })
  })

  test('keeps the end, starting at a line boundary', () => {
    const output = Array.from({ length: 400 }, (_, index) => `line ${index}`).join('\n')
    const { output: kept, trimmed } = trimRunOutput(output)
    expect(trimmed).toBe(true)
    expect(kept.length).toBeLessThanOrEqual(HINT_OUTPUT_MAX_CHARS)
    expect(kept.startsWith('line ')).toBe(true)
    expect(output.endsWith(kept)).toBe(true)
    expect(output[output.length - kept.length - 1]).toBe('\n')
  })

  test('starts at the last traceback when it fits', () => {
    const traceback = 'Traceback (most recent call last):\n  File "main.py", line 3\nZeroDivisionError: division by zero'
    const output = `${'noise\n'.repeat(1_000)}${traceback}`
    expect(trimRunOutput(output)).toEqual({ output: traceback, trimmed: true })
  })

  test('cuts one long line without splitting a character', () => {
    const output = `x${'😀'.repeat(2_000)}`
    const { output: kept } = trimRunOutput(output)
    expect(kept.length).toBeLessThanOrEqual(HINT_OUTPUT_MAX_CHARS)
    expect(kept.codePointAt(0)).toBe(0x1f600)
  })
})

describe('opening the hand-off', () => {
  const fakeWindow = (sameTab: boolean) => ({
    open: vi.fn(),
    matchMedia: vi.fn((query: string) => ({ matches: sameTab && query === HINT_SAME_TAB_QUERY }) as MediaQueryList),
    location: { assign: vi.fn() },
  })

  test('same tab on phones', () => {
    const win = fakeWindow(true)
    openHintHandoff('https://learn.codeschoolofguam.com/hint-handoff?lesson=1&block=2', win)
    expect(win.location.assign).toHaveBeenCalledWith('https://learn.codeschoolofguam.com/hint-handoff?lesson=1&block=2')
    expect(win.open).not.toHaveBeenCalled()
  })

  test('a new tab without an opener on desktops', () => {
    const win = fakeWindow(false)
    openHintHandoff('https://learn.codeschoolofguam.com/hint-handoff?lesson=1&block=2', win)
    expect(win.open).toHaveBeenCalledWith('https://learn.codeschoolofguam.com/hint-handoff?lesson=1&block=2', '_blank', 'noopener')
    expect(win.location.assign).not.toHaveBeenCalled()
  })
})
