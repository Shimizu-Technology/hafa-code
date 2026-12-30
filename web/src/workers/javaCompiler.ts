/** Shown in the output panel; its button then says "Try again". */
export const JAVA_LOAD_FAILED = 'Java couldn’t load. Your code is safe.\nCheck your connection, then choose Try again.'

/** Java itself did not start, so nothing the learner wrote is at fault. */
export class JavaLoadError extends Error {
  constructor(cause: unknown) {
    super(JAVA_LOAD_FAILED, { cause })
    this.name = 'JavaLoadError'
  }
}

export interface JavaCompilerFile { url: string; bytes: number; sha256: string }

async function isCompiler(content: ArrayBuffer, { bytes, sha256 }: JavaCompilerFile) {
  if (content.byteLength !== bytes) return false
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', content))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') === sha256
}

/** Not named like the service worker's caches, which it clears after each release. */
export const JAVA_COMPILER_STORE = 'hafa-code-java-compiler'

async function savedCompiler({ url }: JavaCompilerFile) {
  try {
    return await (await (await caches.open(JAVA_COMPILER_STORE)).match(url))?.arrayBuffer()
  } catch {
    // Storage is blocked: download it.
    return undefined
  }
}

async function saveCompiler(url: string, copy: Response) {
  try {
    const store = await caches.open(JAVA_COMPILER_STORE)
    for (const older of await store.keys()) await store.delete(older)
    await store.put(url, copy)
  } catch (error) {
    console.warn('The Java compiler could not be saved for next time:', error)
  }
}

/**
 * Returns the self-hosted Java 8 compiler (web/vendor/openjdk-8), and only that exact file. Safari
 * keeps no file this big in its ordinary cache, so a checked copy is saved here; a damaged download
 * is never saved, and the next try asks the server again.
 */
export async function loadJavaCompiler(file: JavaCompilerFile, timeoutMs: number): Promise<ArrayBuffer> {
  const saved = await savedCompiler(file)
  if (saved && await isCompiler(saved, file)) return saved

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`The Java compiler did not finish downloading in ${timeoutMs / 1000} seconds.`)), timeoutMs)
  try {
    const response = await fetch(file.url, { signal: controller.signal, cache: 'no-store' })
    if (!response.ok) throw new Error(`The Java compiler download answered ${response.status}.`)
    const content = await response.arrayBuffer()
    if (!await isCompiler(content, file)) throw new Error(`The Java compiler download was ${content.byteLength} bytes and is not the expected file.`)
    // A copy: the caller gives this memory away to the worker, and Safari would then save an empty file.
    void saveCompiler(file.url, new Response(content.slice(0)))
    return content
  } finally {
    clearTimeout(timer)
  }
}

interface CompilerRequest { type: 'compiler_request'; timeoutMs: number }
interface CompilerReply { type: 'compiler'; content?: ArrayBuffer; reason?: string }

/**
 * The page fetches the compiler for the Java worker. Learner code runs in that worker, so the
 * worker's own security policy allows no request to this site.
 */
export function serveJavaCompiler(worker: Worker, file: JavaCompilerFile) {
  worker.addEventListener('message', ({ data }: MessageEvent<CompilerRequest>) => {
    if (data.type !== 'compiler_request') return
    loadJavaCompiler(file, data.timeoutMs).then(
      (content) => worker.postMessage({ type: 'compiler', content } satisfies CompilerReply, [content]),
      (error: unknown) => worker.postMessage({ type: 'compiler', reason: String(error) } satisfies CompilerReply),
    )
  })
}

/** The worker's side of serveJavaCompiler. */
export function requestJavaCompiler(timeoutMs: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const receive = ({ data }: MessageEvent<CompilerReply>) => {
      if (data.type !== 'compiler') return
      self.removeEventListener('message', receive)
      if (data.content) resolve(new Uint8Array(data.content))
      else reject(new Error(data.reason))
    }
    self.addEventListener('message', receive)
    self.postMessage({ type: 'compiler_request', timeoutMs } satisfies CompilerRequest)
  })
}
