import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import release from '../../vendor/openjdk-8/release.json'
import { downloadJavaCompiler, JAVA_LOAD_FAILED, JavaLoadError } from './javaCompiler'

const root = process.cwd()
const jar = new Uint8Array([0x50, 0x4b, 3, 4, 9, 9])
const file = { url: '/assets/tools-abc.jar', bytes: jar.byteLength }
const answers = (...responses: Array<Response | Error>) => {
  const fetchFile = vi.fn<typeof fetch>()
  responses.forEach((response) => response instanceof Error ? fetchFile.mockRejectedValueOnce(response) : fetchFile.mockResolvedValueOnce(response))
  vi.stubGlobal('fetch', fetchFile)
  return fetchFile
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the Java compiler we host', () => {
  it('is the unmodified file from the recorded OpenJDK release', () => {
    const content = readFileSync(join(root, 'vendor/openjdk-8/tools.jar'))
    expect(content.byteLength).toBe(release.bytes)
    expect(createHash('sha256').update(content).digest('hex')).toBe(release.sha256)
  })

  it('ships with its license and is not fetched from anyone else', () => {
    expect(readFileSync(join(root, 'vendor/openjdk-8/LICENSE'), 'utf8')).toContain('"CLASSPATH" EXCEPTION TO THE GPL')
    for (const path of ['public/_headers', 'src/workers/javaRunner.worker.ts', 'public/javaRunner.bootstrap.js']) {
      expect(readFileSync(join(root, path), 'utf8')).not.toContain('javafiddle')
    }
  })
})

describe('downloadJavaCompiler', () => {
  it('returns the compiler after one download', async () => {
    const fetchFile = answers(new Response(jar))
    expect(await downloadJavaCompiler(file, 1_000)).toEqual(jar)
    expect(fetchFile).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a web page', new Response('<!doctype html>')],
    ['a cut-off jar', new Response(jar.slice(0, 5))],
    ['the right size but not a jar', new Response(new Uint8Array(6))],
  ])('asks the server again when the saved copy is %s', async (_name, damaged) => {
    const fetchFile = answers(damaged, new Response(jar))
    expect(await downloadJavaCompiler(file, 1_000)).toEqual(jar)
    expect(fetchFile).toHaveBeenLastCalledWith('/assets/tools-abc.jar?fresh=1', expect.objectContaining({ cache: 'reload' }))
  })

  it('refuses a file that is still wrong, a missing file, and a lost connection', async () => {
    answers(new Response('<!doctype html>'), new Response('<!doctype html>'))
    await expect(downloadJavaCompiler(file, 1_000)).rejects.toThrow('not the expected jar')
    answers(new Response('gone', { status: 404 }))
    await expect(downloadJavaCompiler(file, 1_000)).rejects.toThrow('404')
    answers(new TypeError('Failed to fetch'))
    await expect(downloadJavaCompiler(file, 1_000)).rejects.toThrow('Failed to fetch')
  })

  it('gives up after the time limit', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason as Error))
    }))
    const result = expect(downloadJavaCompiler(file, 1_000)).rejects.toThrow('did not finish downloading in 1 seconds')
    await vi.advanceTimersByTimeAsync(1_000)
    await result
  })
})

it('tells the learner in plain words, the same way wherever Java fails to start', () => {
  expect(new JavaLoadError(new TypeError('Failed to fetch')).message).toBe(JAVA_LOAD_FAILED)
  const bootstrap = readFileSync(join(root, 'public/javaRunner.bootstrap.js'), 'utf8')
  expect(bootstrap).toContain(JSON.stringify(JAVA_LOAD_FAILED).slice(1, -1))
})
