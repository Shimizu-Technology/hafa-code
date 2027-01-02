import {
  DEFAULT_OUTPUT_CHARS,
  MAX_OUTPUT_EVENT_CHARS,
  type RunEvent,
} from './protocol.js'

export const OUTPUT_LIMIT_CHARS = DEFAULT_OUTPUT_CHARS
export const OUTPUT_LIMIT_MESSAGE =
  'Output limit reached — check your loop. Stopped this program because it printed too much output.'

export const RUNNER_TIMEOUT_MS = 3_000
export const PYTHON_TIMEOUT_MS = 5_000
export const RUNNER_STARTUP_TIMEOUT_MS = 30_000
export const PYTHON_STARTUP_TIMEOUT_MS = 120_000

const FLUSH_INTERVAL_MS = 50

type Stream = 'stdout' | 'stderr'
type TimerHandle = ReturnType<typeof setTimeout>

export interface RunOutputOptions {
  maxChars?: number
  maxLines?: number
  maxEventChars?: number
  now?: () => number
  schedule?: (callback: () => void, delayMs: number) => TimerHandle
  clearSchedule?: (handle: TimerHandle) => void
  onLimit?: () => void
}

function countNewlines(text: string): number {
  let count = 0
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) {
    count += 1
  }
  return count
}

function sliceToLineLimit(text: string, allowedLines: number): string {
  if (!Number.isFinite(allowedLines)) return text
  if (allowedLines <= 0) {
    const newline = text.indexOf('\n')
    return newline === -1 ? text : text.slice(0, newline)
  }
  let index = -1
  for (let line = 0; line < allowedLines; line += 1) {
    index = text.indexOf('\n', index + 1)
    if (index === -1) return text
  }
  return text.slice(0, index + 1)
}

/**
 * Collects a run's output in the worker, emits bounded output RunEvents (<= 16,384 chars each),
 * and stops accepting output once the host-set cap is reached.
 */
export function createRunOutput(
  id: string,
  post: (event: RunEvent) => void,
  {
    maxChars = OUTPUT_LIMIT_CHARS,
    maxLines = Number.POSITIVE_INFINITY,
    maxEventChars = MAX_OUTPUT_EVENT_CHARS,
    now = () => performance.now(),
    schedule = (callback, delayMs) => setTimeout(callback, delayMs),
    clearSchedule = (handle) => clearTimeout(handle),
    onLimit,
  }: RunOutputOptions = {},
) {
  const effectiveMaxChars = Math.max(0, Math.floor(maxChars))
  const effectiveMaxEventChars = Math.max(1, Math.min(MAX_OUTPUT_EVENT_CHARS, Math.floor(maxEventChars)))
  const captured: Record<Stream, string[]> = { stdout: [], stderr: [] }
  let pending: Array<{ stream: Stream; text: string }> = []
  let pendingChars = 0
  let totalChars = 0
  let totalLines = 0
  let lastFlushAt = now()
  let flushTimer: TimerHandle | null = null
  let limited = false

  const clearPendingTimer = () => {
    if (flushTimer !== null) {
      clearSchedule(flushTimer)
      flushTimer = null
    }
  }

  const emitChunked = (stream: Stream, text: string) => {
    for (let offset = 0; offset < text.length; offset += effectiveMaxEventChars) {
      post({
        type: 'output',
        id,
        stream,
        text: text.slice(offset, offset + effectiveMaxEventChars),
      })
    }
  }

  const flush = () => {
    clearPendingTimer()
    if (pending.length === 0) return
    const batches = pending
    pending = []
    pendingChars = 0
    lastFlushAt = now()
    for (const { stream, text } of batches) {
      emitChunked(stream, text)
    }
  }

  const queue = (stream: Stream, text: string) => {
    if (!text) return
    captured[stream].push(text)
    const last = pending[pending.length - 1]
    if (last?.stream === stream) {
      last.text += text
    } else {
      pending.push({ stream, text })
    }
    pendingChars += text.length
  }

  const write = (stream: Stream, text: string): boolean => {
    if (limited) return false
    if (!text) return true

    const lines = countNewlines(text)
    const overChars = totalChars + text.length > effectiveMaxChars
    const overLines = Number.isFinite(maxLines) && totalLines + lines > maxLines

    if (overChars || overLines) {
      let allowed = overChars ? text.slice(0, Math.max(0, effectiveMaxChars - totalChars)) : text
      if (overLines) {
        allowed = sliceToLineLimit(allowed, Math.max(0, maxLines - totalLines))
      }
      if (allowed) {
        queue(stream, allowed)
        totalChars += allowed.length
        totalLines += countNewlines(allowed)
      }
      limited = true
      flush()
      onLimit?.()
      return false
    }

    queue(stream, text)
    totalChars += text.length
    totalLines += lines

    if (pendingChars >= effectiveMaxEventChars || now() - lastFlushAt >= FLUSH_INTERVAL_MS) {
      flush()
    } else if (flushTimer === null) {
      flushTimer = schedule(flush, FLUSH_INTERVAL_MS)
    }
    return true
  }

  return {
    write,
    flush,
    get limited() {
      return limited
    },
    get totalChars() {
      return totalChars
    },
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
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle
  clearTimer?: (handle: TimerHandle) => void
}

export interface ExecutionTimerState {
  phase: 'idle' | 'startup' | 'executing' | 'input'
  remainingMs: number
  pausedCount: number
  totalPausedMs: number
}

export interface ExecutionTimer {
  startStartup(): void
  startExecution(resetBudget?: boolean): void
  pauseForInput(): void
  resumeAfterInput(): void
  stop(): void
  getState(): ExecutionTimerState
}

/**
 * Headless startup + execution timeout controller.
 * Pauses the execution budget while waiting for interactive input and resumes the remaining
 * budget once input arrives, so waiting on a prompt never triggers a false timeout while an
 * infinite loop after input still times out.
 */
export function createExecutionTimer(options: ExecutionTimerOptions): ExecutionTimer {
  const now = options.now ?? (() => performance.now())
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle))

  let handle: TimerHandle | null = null
  let phase: 'idle' | 'startup' | 'executing' | 'input' = 'idle'
  let remainingMs = Math.max(1, options.executionTimeoutMs)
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
      remainingMs = 0
      sliceStartedAt = null
      options.onExecutionTimeout()
    }, effectiveMs)
  }

  return {
    startStartup() {
      clear()
      remainingMs = Math.max(1, options.executionTimeoutMs)
      sliceStartedAt = null
      pauseStartedAt = null
      phase = 'startup'
      handle = setTimer(() => {
        handle = null
        phase = 'idle'
        options.onStartupTimeout()
      }, Math.max(1, Math.round(options.startupTimeoutMs)))
    },
    startExecution(resetBudget = false) {
      armExecution(resetBudget ? options.executionTimeoutMs : remainingMs)
    },
    pauseForInput() {
      if (phase !== 'executing') return
      clear()
      if (sliceStartedAt !== null) {
        remainingMs = Math.max(1, remainingMs - Math.max(0, now() - sliceStartedAt))
        sliceStartedAt = null
      }
      pauseStartedAt = now()
      pausedCount += 1
      phase = 'input'
    },
    resumeAfterInput() {
      if (phase !== 'input') return
      if (pauseStartedAt !== null) {
        totalPausedMs += Math.max(0, now() - pauseStartedAt)
        pauseStartedAt = null
      }
      armExecution(remainingMs)
    },
    stop() {
      clear()
      if (pauseStartedAt !== null) {
        totalPausedMs += Math.max(0, now() - pauseStartedAt)
        pauseStartedAt = null
      }
      sliceStartedAt = null
      phase = 'idle'
    },
    getState() {
      const liveRemaining =
        phase === 'executing' && sliceStartedAt !== null
          ? Math.max(0, remainingMs - Math.max(0, now() - sliceStartedAt))
          : remainingMs
      return {
        phase,
        remainingMs: Math.round(liveRemaining),
        pausedCount,
        totalPausedMs: Math.round(totalPausedMs),
      }
    },
  }
}
