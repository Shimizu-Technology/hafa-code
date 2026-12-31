import { useCallback, useEffect, useRef } from 'react'
import { RUNNER_STARTUP_TIMEOUT_MS, RUNNER_TIMEOUT_MS, projectKindDefinition } from '../lib/codeRunner'
import type { RunnerResponse, RunRequest } from '../workers/runnerProtocol'

export interface QuickRunResult {
  stdout: string
  stderr: string
  /** Stopped for printing too much. */
  limited?: boolean
  /** The runner said the program was over. Not set when it was cut short from here. */
  finished?: boolean
}

const NOT_LOADED = 'The code runner could not load. Check your connection, then press Run again.'

/** One-off JavaScript runs in the same sandboxed worker the workspace uses, with the same time limit. */
export function useQuickRun() {
  const workerRef = useRef<Worker | null>(null)
  const cancelRef = useRef<(() => void) | null>(null)

  const stop = useCallback(() => {
    cancelRef.current?.()
    cancelRef.current = null
    workerRef.current?.terminate()
    workerRef.current = null
  }, [])

  const warm = useCallback(() => {
    try {
      workerRef.current ??= projectKindDefinition('javascript').runner!.createWorker()
    } catch {
      // The browser would not start one; a run says so.
    }
    return workerRef.current
  }, [])

  useEffect(() => stop, [stop])

  /** `onStart`: JavaScript has loaded and the program begins. */
  const run = useCallback((path: string, code: string, onStart?: () => void) => new Promise<QuickRunResult>((resolve) => {
    if (cancelRef.current) stop()
    const worker = warm()
    if (!worker) {
      resolve({ stdout: '', stderr: NOT_LOADED })
      return
    }
    const id = crypto.randomUUID()
    let stdout = ''
    let stderr = ''
    let started = false
    let timer = 0
    const settle = (result: QuickRunResult) => {
      window.clearTimeout(timer)
      worker.removeEventListener('message', receive)
      worker.removeEventListener('error', fail)
      cancelRef.current = null
      resolve(result)
    }
    const giveUp = (message: string, limited = false) => {
      settle({ stdout, stderr: message, limited })
      stop()
    }
    const fail = () => giveUp(NOT_LOADED)
    const receive = ({ data }: MessageEvent<RunnerResponse>) => {
      if (data.id !== id) return
      if (data.type === 'started') {
        started = true
        onStart?.()
        window.clearTimeout(timer)
        timer = window.setTimeout(() => giveUp(JSON.stringify({ message: 'interrupted' })), RUNNER_TIMEOUT_MS + 250)
      } else if (data.type === 'output') {
        if (data.stream === 'stderr') stderr += data.text ?? ''
        else stdout += data.text ?? ''
      } else if (data.type === 'output_limit') {
        giveUp('The program printed too much, so it was stopped. Check for a loop that never ends.', true)
      } else if (data.type === 'result' && !started) {
        // JavaScript itself never loaded, and this worker would keep giving the same answer.
        fail()
      } else if (data.type === 'result') {
        settle({ stdout: stdout || data.stdout || '', stderr: stderr || data.stderr || '', finished: true })
      }
    }
    cancelRef.current = () => settle({ stdout: '', stderr: '' })
    worker.addEventListener('message', receive)
    worker.addEventListener('error', fail)
    timer = window.setTimeout(fail, RUNNER_STARTUP_TIMEOUT_MS)
    const request: RunRequest = {
      id,
      type: 'run',
      code,
      entryPath: path,
      files: [{ path, language: 'javascript', content: code }],
      timeoutMs: RUNNER_TIMEOUT_MS,
      startupTimeoutMs: RUNNER_STARTUP_TIMEOUT_MS,
    }
    worker.postMessage(request)
  }), [stop, warm])

  return { run, warm }
}
