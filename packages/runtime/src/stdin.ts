export class RunStoppedError extends Error {
  constructor(message = 'Execution stopped.') {
    super(message)
    this.name = 'RunStoppedError'
  }
}

export class NeedsInputError extends Error {
  constructor(message = 'Needs input') {
    super(message)
    this.name = 'NeedsInputError'
  }
}

export interface StdinBridge {
  read(prompt?: string): Promise<string>
  write(value: string): void
  abort(reason?: Error): void
  isPending(): boolean
  isAborted(): boolean
}

/**
 * Interactive stdin bridge for Run mode. Suspends execution until the host supplies
 * a line via `write()`, or rejects on `abort()`.
 */
export function createStdinBridge(onRequest: (prompt: string) => void): StdinBridge {
  let pending: { resolve: (value: string) => void; reject: (reason: Error) => void } | null = null
  let aborted = false
  let abortReason: Error | null = null

  return {
    read(prompt = '') {
      if (aborted) {
        return Promise.reject(abortReason ?? new RunStoppedError())
      }
      if (pending) {
        return Promise.reject(new Error('Program input is already pending.'))
      }
      return new Promise<string>((resolve, reject) => {
        pending = { resolve, reject }
        onRequest(prompt)
      })
    },
    write(value: string) {
      const request = pending
      pending = null
      request?.resolve(value)
    },
    abort(reason = new RunStoppedError()) {
      aborted = true
      abortReason = reason
      const request = pending
      pending = null
      request?.reject(reason)
    },
    isPending() {
      return pending !== null
    },
    isAborted() {
      return aborted
    },
  }
}

/**
 * Splits authored check input into discrete lines for one-shot runs.
 * Completely separate from interactive Run stdin: never prompts or hangs.
 */
export function splitAuthoredInputLines(input?: string | readonly string[]): string[] {
  if (input === undefined) return []
  if (Array.isArray(input)) return input.map(String)
  if (typeof input !== 'string' || input.length === 0) return []
  const normalized = input.replace(/\r\n/g, '\n')
  const parts = normalized.split('\n')
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop()
  }
  return parts
}

export interface AuthoredStdinReader {
  nextLine(options?: { trailingNewline?: boolean }): string
  remaining(): number
  readonly lines: readonly string[]
}

/**
 * One-shot synchronous reader for authored check input.
 * Throws `NeedsInputError` immediately when authored input runs out.
 */
export function createAuthoredStdinReader(input?: string | readonly string[]): AuthoredStdinReader {
  const lines = splitAuthoredInputLines(input)
  let cursor = 0
  return {
    lines,
    nextLine(options?: { trailingNewline?: boolean }): string {
      if (cursor >= lines.length) {
        throw new NeedsInputError('Needs input')
      }
      const line = lines[cursor++]
      return options?.trailingNewline ? `${line}\n` : line
    },
    remaining(): number {
      return Math.max(0, lines.length - cursor)
    },
  }
}
