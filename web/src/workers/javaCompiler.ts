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

/** Downloads the self-hosted Java 8 compiler (web/vendor/openjdk-8) and returns it only if it is that exact file. */
export async function downloadJavaCompiler(file: JavaCompilerFile, timeoutMs: number): Promise<ArrayBuffer> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`The Java compiler did not finish downloading in ${timeoutMs / 1000} seconds.`)), timeoutMs)
  try {
    const attempt = async (cache: RequestCache) => {
      const response = await fetch(file.url, { signal: controller.signal, cache })
      if (!response.ok) throw new Error(`The Java compiler download answered ${response.status}.`)
      return response.arrayBuffer()
    }
    const saved = await attempt('default')
    if (await isCompiler(saved, file)) return saved
    // The browser may have kept a damaged copy. "reload" asks the server and replaces it.
    const fresh = await attempt('reload')
    if (await isCompiler(fresh, file)) return fresh
    throw new Error(`The Java compiler download was ${fresh.byteLength} bytes and is not the expected file.`)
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
    downloadJavaCompiler(file, data.timeoutMs).then(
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
