import { expect, test } from '@playwright/test'

test.describe('@shimizu/hafa-runtime in real browsers', () => {
  test('loads the root barrel ESM module cleanly', async ({ page }) => {
    await page.goto('/')
    const result = await page.evaluate(async () => {
      const mod = await import('/dist/index.js')
      return {
        languages: [...mod.SUPPORTED_RUNTIME_LANGUAGES],
        versions: { ...mod.RUNTIME_VERSIONS },
      }
    })

    expect(result.languages).toEqual(['python', 'ruby', 'javascript'])
    expect(result.versions).toEqual({
      pyodide: '314.0.3',
      ruby: '2.9.3-2.9.4',
      quickjs: '0.32.0',
    })
  })

  test('loads cleanly inside an opaque sandbox="allow-scripts" iframe', async ({ page, baseURL }) => {
    await page.goto('/')
    const frameResult = await page.evaluate(async (originUrl) => {
      return await new Promise<{ origin: string; versions: Record<string, string> }>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('Opaque frame timed out')), 10_000)
        const iframe = document.createElement('iframe')
        iframe.setAttribute('sandbox', 'allow-scripts')
        const onMessage = (event: MessageEvent) => {
          if (event.source !== iframe.contentWindow) return
          window.clearTimeout(timer)
          window.removeEventListener('message', onMessage)
          iframe.remove()
          if (event.data?.error) {
            reject(new Error(event.data.error))
            return
          }
          resolve({ origin: event.origin, versions: event.data.versions })
        }
        window.addEventListener('message', onMessage)
        iframe.srcdoc = `<!doctype html><script type="module">
          import { RUNTIME_VERSIONS } from ${JSON.stringify(`${originUrl}/dist/index.js`)};
          parent.postMessage({ versions: RUNTIME_VERSIONS }, '*');
        </script>`
        document.body.appendChild(iframe)
      })
    }, baseURL)

    expect(frameResult.origin).toBe('null')
    expect(frameResult.versions).toEqual({
      pyodide: '314.0.3',
      ruby: '2.9.3-2.9.4',
      quickjs: '0.32.0',
    })
  })

  test('loads each worker subpath inside a real module Web Worker', async ({ page, baseURL }) => {
    await page.goto('/')
    const workerResults = await page.evaluate(async (originUrl) => {
      const entries = [
        { language: 'python', path: '/dist/workers/python.js' },
        { language: 'ruby', path: '/dist/workers/ruby.js' },
        { language: 'javascript', path: '/dist/workers/javascript.js' },
      ]

      const out: Record<string, { language: string; version: string }> = {}
      for (const entry of entries) {
        const workerCode = `
          import { WORKER_LANGUAGE, WORKER_RUNTIME_VERSION } from ${JSON.stringify(`${originUrl}${entry.path}`)};
          self.postMessage({ language: WORKER_LANGUAGE, version: WORKER_RUNTIME_VERSION });
        `
        const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }))
        try {
          out[entry.language] = await new Promise((resolve, reject) => {
            const worker = new Worker(blobUrl, { type: 'module' })
            const timer = window.setTimeout(() => {
              worker.terminate()
              reject(new Error(`${entry.language} worker timed out`))
            }, 10_000)
            worker.onmessage = (event) => {
              window.clearTimeout(timer)
              worker.terminate()
              resolve(event.data)
            }
            worker.onerror = (event) => {
              window.clearTimeout(timer)
              worker.terminate()
              reject(new Error(event.message || `${entry.language} worker error`))
            }
          })
        } finally {
          URL.revokeObjectURL(blobUrl)
        }
      }
      return out
    }, baseURL)

    expect(workerResults).toEqual({
      python: { language: 'python', version: '314.0.3' },
      ruby: { language: 'ruby', version: '2.9.3-2.9.4' },
      javascript: { language: 'javascript', version: '0.32.0' },
    })
  })
})
