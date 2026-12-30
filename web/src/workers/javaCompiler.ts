/** Shown in the output panel; its button then says "Try again". */
export const JAVA_LOAD_FAILED = 'Java couldn’t load. Your code is safe.\nCheck your connection, then choose Try again.'

/** Java itself did not start, so nothing the learner wrote is at fault. */
export class JavaLoadError extends Error {
  constructor(cause: unknown) {
    super(JAVA_LOAD_FAILED, { cause })
    this.name = 'JavaLoadError'
  }
}

export interface JavaCompilerFile { url: string; bytes: number }

/** A jar is a zip file: it opens with "PK\3\4". An error page or a cut-off file is not the compiler. */
function isCompiler(content: Uint8Array, expectedBytes: number) {
  return content.byteLength === expectedBytes
    && content[0] === 0x50 && content[1] === 0x4b && content[2] === 3 && content[3] === 4
}

/** Downloads the self-hosted Java 8 compiler (web/vendor/openjdk-8) and checks that it is all there. */
export async function downloadJavaCompiler({ url, bytes }: JavaCompilerFile, timeoutMs: number): Promise<Uint8Array> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`The Java compiler did not finish downloading in ${timeoutMs / 1000} seconds.`)), timeoutMs)
  try {
    const attempt = async (address: string, cache?: RequestCache) => {
      const response = await fetch(address, { signal: controller.signal, cache })
      if (!response.ok) throw new Error(`The Java compiler download answered ${response.status}.`)
      return new Uint8Array(await response.arrayBuffer())
    }
    const saved = await attempt(url)
    if (isCompiler(saved, bytes)) return saved
    // The browser may have kept a damaged copy, so ask the server itself once.
    const fresh = await attempt(`${url}?fresh=1`, 'reload')
    if (isCompiler(fresh, bytes)) return fresh
    throw new Error(`The Java compiler download was ${fresh.byteLength} bytes and is not the expected jar.`)
  } finally {
    clearTimeout(timer)
  }
}
