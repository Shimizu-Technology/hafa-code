import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import release from '../../vendor/openjdk-8/release.json'
import { JAVA_COMPILER_STORE, JAVA_LOAD_FAILED, JavaLoadError, loadJavaCompiler, serveJavaCompiler } from './javaCompiler'

const root = process.cwd()
const jar = new Uint8Array([0x50, 0x4b, 3, 4, 9, 9])
const file = { url: '/assets/tools-abc.jar', bytes: jar.byteLength, sha256: createHash('sha256').update(jar).digest('hex') }
const answers = (...responses: Array<Response | Error>) => {
  const fetchFile = vi.fn<typeof fetch>()
  responses.forEach((response) => response instanceof Error ? fetchFile.mockRejectedValueOnce(response) : fetchFile.mockResolvedValueOnce(response))
  vi.stubGlobal('fetch', fetchFile)
  return fetchFile
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the Java compiler we host', () => {
  it('is the unmodified file from the recorded OpenJDK release', () => {
    const content = readFileSync(join(root, 'vendor/openjdk-8/tools.jar'))
    expect(content.byteLength).toBe(release.bytes)
    expect(createHash('sha256').update(content).digest('hex')).toBe(release.sha256)
  })

  it('ships with its license and is not fetched from anyone else', () => {
    expect(readFileSync(join(root, 'public/licenses/java/LICENSE.txt'), 'utf8')).toContain('"CLASSPATH" EXCEPTION TO THE GPL')
    for (const path of ['public/_headers', 'src/workers/javaRunner.worker.ts', 'public/javaRunner.bootstrap.js']) {
      expect(readFileSync(join(root, path), 'utf8')).not.toContain('javafiddle')
    }
  })
})

/** A stand-in for the browser's Cache Storage that keeps what is put in it. */
function storage(saved: Record<string, Uint8Array<ArrayBuffer>> = {}) {
  const kept = new Map(Object.entries(saved))
  const store = {
    match: async (url: string) => (kept.has(url) ? new Response(kept.get(url)) : undefined),
    keys: async () => [...kept.keys()],
    delete: async (url: string) => kept.delete(url),
    put: async (url: string, response: Response) => { kept.set(url, new Uint8Array(await response.arrayBuffer())) },
  }
  const open = vi.fn(async () => store)
  vi.stubGlobal('caches', { open })
  return { kept, open }
}

describe('loadJavaCompiler', () => {
  const load = async () => new Uint8Array(await loadJavaCompiler(file, 1_000))

  it('downloads once, saves the checked file, and uses it from then on', async () => {
    const { kept, open } = storage({ '/assets/tools-old.jar': new Uint8Array([1]) })
    const fetchFile = answers(new Response(jar))
    expect(await load()).toEqual(jar)
    await vi.waitFor(() => expect([...kept]).toEqual([[file.url, jar]]))
    expect(await load()).toEqual(jar)
    expect(fetchFile).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(JAVA_COMPILER_STORE)
  })

  it.each([
    ['a web page', () => new Response('<!doctype html>')],
    ['a cut-off file', () => new Response(jar.slice(0, 5))],
    ['the right size with one wrong byte', () => new Response(new Uint8Array([0x50, 0x4b, 3, 4, 9, 8]))],
  ])('refuses %s, never saves it, and gets a good one on the next try', async (_name, damaged) => {
    const { kept } = storage()
    const fetchFile = answers(damaged(), new Response(jar))
    await expect(load()).rejects.toThrow('not the expected file')
    expect(kept.size).toBe(0)
    expect(await load()).toEqual(jar)
    expect(fetchFile).toHaveBeenLastCalledWith(file.url, expect.objectContaining({ cache: 'no-store' }))
  })

  it('replaces a saved copy that was damaged', async () => {
    const { kept } = storage({ [file.url]: jar.slice(0, 5) })
    answers(new Response(jar))
    expect(await load()).toEqual(jar)
    await vi.waitFor(() => expect(kept.get(file.url)).toEqual(jar))
  })

  it('works without storage, and reports a missing file and a lost connection', async () => {
    vi.stubGlobal('caches', { open: async () => { throw new Error('blocked') } })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    answers(new Response(jar))
    expect(await load()).toEqual(jar)
    answers(new Response('gone', { status: 404 }))
    await expect(load()).rejects.toThrow('404')
    answers(new TypeError('Failed to fetch'))
    await expect(load()).rejects.toThrow('Failed to fetch')
  })

  it('gives up after the time limit', async () => {
    storage()
    vi.useFakeTimers()
    vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason as Error))
    }))
    const result = expect(loadJavaCompiler(file, 1_000)).rejects.toThrow('did not finish downloading in 1 seconds')
    await vi.advanceTimersByTimeAsync(1_000)
    await result
  })
})

it('hands the compiler, or the reason it is missing, to the Java worker that asks', async () => {
  vi.stubGlobal('caches', { open: async () => { throw new Error('blocked') } })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const worker = Object.assign(new EventTarget(), { postMessage: vi.fn() })
  serveJavaCompiler(worker as unknown as Worker, file)
  const ask = (data: object) => worker.dispatchEvent(new MessageEvent('message', { data }))
  const fetchFile = answers(new Response(jar), new TypeError('Failed to fetch'))
  ask({ type: 'output', text: 'hello' })
  expect(fetchFile).not.toHaveBeenCalled()
  ask({ type: 'compiler_request', timeoutMs: 1_000 })
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledWith({ type: 'compiler', content: expect.anything() }, [expect.anything()]))
  ask({ type: 'compiler_request', timeoutMs: 1_000 })
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'compiler', reason: 'TypeError: Failed to fetch' }))
})

it('is left alone by the service worker, like the license pages', () => {
  const listeners: Record<string, (event: object) => void> = {}
  const source = readFileSync(join(root, 'src/sw.js'), 'utf8').replace('__HAFA_CODE_APP_SHELL__', '[]').replace('__HAFA_CODE_OFFLINE_PICTURES__', '[]')
  const answer = async () => new Response('')
  runInNewContext(source, {
    URL, fetch: answer, caches: { match: answer, open: async () => ({ put: () => {} }) },
    self: { location: { origin: 'https://code.example' }, addEventListener: (name: string, listener: (event: object) => void) => { listeners[name] = listener } },
  })
  const handled = (path: string, mode = 'cors') => {
    const respondWith = vi.fn()
    listeners.fetch({ request: { method: 'GET', mode, url: `https://code.example${path}` }, respondWith, waitUntil: () => {} })
    return respondWith.mock.calls.length === 1
  }
  expect(handled('/assets/index-abc.js')).toBe(true)
  expect(handled('/', 'navigate')).toBe(true)
  expect(handled('/assets/tools-abc.jar')).toBe(false)
  expect(handled('/licenses/java/', 'navigate')).toBe(false)
  expect(handled('/privacy/', 'navigate')).toBe(false)
})

it('tells the learner in plain words, the same way wherever Java fails to start', () => {
  expect(new JavaLoadError(new TypeError('Failed to fetch')).message).toBe(JAVA_LOAD_FAILED)
  const bootstrap = readFileSync(join(root, 'public/javaRunner.bootstrap.js'), 'utf8')
  expect(bootstrap).toContain(JSON.stringify(JAVA_LOAD_FAILED).slice(1, -1))
})
