import type { RunnerResponse } from './protocol.js'

/** Generous for real lessons, small enough that a runaway loop cannot freeze or crash the tab. */
export const OUTPUT_LIMIT_CHARS = 1_000_000
export const OUTPUT_LIMIT_LINES = 10_000
export const OUTPUT_LIMIT_MESSAGE = 'Output limit reached — check your loop. Stopped this program because it printed more than 10,000 lines or 1 MB of output.'

export const RUNNER_TIMEOUT_MS = 3_000
export const PYTHON_TIMEOUT_MS = 5_000
export const RUNNER_STARTUP_TIMEOUT_MS = 30_000
export const PYTHON_STARTUP_TIMEOUT_MS = 120_000

const FLUSH_INTERVAL_MS = 50
const FLUSH_SIZE_CHARS = 16_384

type Stream = 'stdout' | 'stderr'

interface RunOutputOptions {
  maxChars?: number
  maxLines?: number
  now?: () => number
  schedule?: (callback: () => void, delayMs: number) => unknown
}

function countNewlines(text: string) {
  let count = 0
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) count += 1
  return count
}

function sliceToLineLimit(text: string, allowedLines: number) {
  let index = -1
  for (let line = 0; line < allowedLines; line += 1) {
    index = text.indexOf('\n', index + 1)
    if (index === -1) return text
  }
  return text.slice(0, index + 1)
}

/**
 * Collects a run's output in the worker, sends it to the host in batches, and
 * stops accepting output once the cap is reached so the page stays responsive.
 */
export function createRunOutput(
  id: string,
  post: (message: RunnerResponse) => void,
  {
    maxChars = OUTPUT_LIMIT_CHARS,
    maxLines = OUTPUT_LIMIT_LINES,
    now = () => performance.now(),
    schedule = (callback, delayMs) => setTimeout(callback, delayMs),
  }: RunOutputOptions = {},
) {
  const captured: Record<Stream, string[]> = { stdout: [], stderr: [] }
  let pending: { stream: Stream; text: string }[] = []
  let pendingChars = 0
  let totalChars = 0
  let totalLines = 0
  let lastFlushAt = now()
  let flushScheduled = false
  let limited = false

  const flush = () => {
    flushScheduled = false
    if (pending.length === 0) return
    const batches = pending
    pending = []
    pendingChars = 0
    lastFlushAt = now()
    batches.forEach(({ stream, text }) => post({ id, type: 'output', stream, text }))
  }

  const queue = (stream: Stream, text: string) => {
    if (!text) return
    captured[stream].push(text)
    const last = pending[pending.length - 1]
    if (last?.stream === stream) last.text += text
    else pending.push({ stream, text })
    pendingChars += text.length
  }

  const write = (stream: Stream, text: string) => {
    if (limited) return false
    const lines = countNewlines(text)
    const overChars = totalChars + text.length > maxChars
    const overLines = totalLines + lines > maxLines
    if (overChars || overLines) {
      let allowed = overChars ? text.slice(0, Math.max(0, maxChars - totalChars)) : text
      allowed = sliceToLineLimit(allowed, Math.max(0, maxLines - totalLines))
      queue(stream, allowed)
      totalChars += allowed.length
      totalLines += countNewlines(allowed)
      limited = true
      flush()
      post({ id, type: 'output_limit', text: OUTPUT_LIMIT_MESSAGE })
      return false
    }

    queue(stream, text)
    totalChars += text.length
    totalLines += lines
    if (pendingChars >= FLUSH_SIZE_CHARS || now() - lastFlushAt >= FLUSH_INTERVAL_MS) {
      flush()
    } else if (!flushScheduled) {
      flushScheduled = true
      schedule(flush, FLUSH_INTERVAL_MS)
    }
    return true
  }

  return {
    write,
    flush,
    get limited() { return limited },
    stdout: () => captured.stdout.join(''),
    stderr: () => captured.stderr.join(''),
    hasStderr: () => captured.stderr.length > 0,
  }
}

export type RunOutput = ReturnType<typeof createRunOutput>

export interface ExecutionTimerOptions {
  startupTimeoutMs: number
  executionTimeoutMs: number
  onStartupTimeout: () => void
  onExecutionTimeout: () => void
  now?: () => number
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
}

/**
 * Headless startup + execution timeout controller extracted from Hafa Code's RunnerPanel.
 * Pauses the execution budget while waiting for interactive input and resumes the remaining
 * budget once input arrives, so waiting on a prompt never triggers a false timeout while an
 * infinite loop after input still times out.
 */
export function createExecutionTimer(options: ExecutionTimerOptions) {
  const now = options.now ?? (() => performance.now())
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle))

  let handle: ReturnType<typeof setTimeout> | null = null
  let phase: 'idle' | 'startup' | 'executing' | 'input' = 'idle'
  let remainingMs = options.executionTimeoutMs
  let sliceStartedAt: number | null = null
  let pausedCount = 0
  let totalPausedMs = 0
  let pauseStartedAt: number | null = null

  const clear = () => {
    if (handle !== null) {
      clearTimer(handle)
      handle = null
    }
  }

  const armExecution = (budgetMs: number) => {
    clear()
    const effectiveMs = Math.max(1, Math.round(budgetMs))
    remainingMs = effectiveMs
    sliceStartedAt = now()
    phase = 'executing'
    handle = setTimer(() => {
      handle = null
      phase = 'idle'
      options.onExecutionTimeout()
    }, effectiveMs)
  }

  return {
    startStartup() {
      clear()
      remainingMs = options.executionTimeoutMs
      sliceStartedAt = null
      pauseStartedAt = null
      phase = 'startup'
      handle = setTimer(() => {
        handle = null
        phase = 'idle'
        options.onStartupTimeout()
      }, options.startupTimeoutMs)
    },
    startExecution(resetBudget = false) {
      armExecution(resetBudget ? options.executionTimeoutMs : remainingMs)
    },
    pauseForInput() {
      if (phase !== 'executing') return
      clear()
      if (sliceStartedAt !== null) {
        remainingMs = Math.max(1, remainingMs - (now() - sliceStartedAt))
        sliceStartedAt = null
      }
      pauseStartedAt = now()
      pausedCount += 1
      phase = 'input'
    },
    resumeAfterInput() {
      if (phase !== 'input') return
      if (pauseStartedAt !== null) {
        totalPausedMs += now() - pauseStartedAt
        pauseStartedAt = null
      }
      armExecution(remainingMs)
    },
    stop() {
      clear()
      if (pauseStartedAt !== null) {
        totalPausedMs += now() - pauseStartedAt
        pauseStartedAt = null
      }
      sliceStartedAt = null
      phase = 'idle'
    },
    getState() {
      return {
        phase,
        remainingMs: Math.round(remainingMs),
        pausedCount,
        totalPausedMs: Math.round(totalPausedMs),
      }
    },
  }
}
