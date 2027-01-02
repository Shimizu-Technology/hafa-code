window.addEventListener('message', async (event) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object' || msg.type !== 'run_in_csp_worker') return

  const { id, originUrl, workerPath, payload, removeSubtle } = msg
  let blobUrl = null
  let worker = null

  try {
    const subtlePatch = removeSubtle
      ? `
        const __origCrypto = globalThis.crypto;
        Object.defineProperty(globalThis, 'crypto', {
          value: { getRandomValues: __origCrypto.getRandomValues.bind(__origCrypto) },
          configurable: true,
        });
      `
      : ''
    const workerSource = `${subtlePatch}
      import(${JSON.stringify(`${originUrl}${workerPath}`)})
        .then(() => {
          self.postMessage({ type: '__csp_worker_ready__', id: ${JSON.stringify(id)} });
        })
        .catch((err) => {
          self.postMessage({
            id: ${JSON.stringify(id)},
            ok: false,
            errorName: err instanceof Error ? err.name : 'Error',
            message: err instanceof Error ? err.message : String(err),
          });
        });
    `
    blobUrl = URL.createObjectURL(new Blob([workerSource], { type: 'application/javascript' }))
    worker = new Worker(blobUrl, { type: 'module' })

    const workerResult = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`CSP worker timed out for ${id}`))
      }, 90_000)
      worker.onmessage = (ev) => {
        if (ev.data?.type === '__csp_worker_ready__' && ev.data?.id === id) {
          worker.postMessage(payload)
          return
        }
        if (ev.data?.id !== id) return
        clearTimeout(timer)
        resolve(ev.data)
      }
      worker.onerror = (ev) => {
        clearTimeout(timer)
        reject(new Error(ev.message || `CSP worker error for ${id}`))
      }
    })

    parent.postMessage(
      {
        type: 'csp_worker_result',
        id,
        frameOrigin: window.origin,
        workerResult,
      },
      '*',
    )
  } catch (error) {
    parent.postMessage(
      {
        type: 'csp_worker_result',
        id,
        frameOrigin: window.origin,
        workerResult: {
          ok: false,
          errorName: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        },
      },
      '*',
    )
  } finally {
    worker?.terminate()
    if (blobUrl) URL.revokeObjectURL(blobUrl)
  }
})

parent.postMessage({ type: 'csp_frame_ready', frameOrigin: window.origin }, '*')
