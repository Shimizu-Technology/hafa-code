export type RuntimeLanguage = 'python' | 'ruby' | 'javascript'

export const SUPPORTED_RUNTIME_LANGUAGES: readonly RuntimeLanguage[] = [
  'python',
  'ruby',
  'javascript',
] as const

export const RUNTIME_VERSIONS = {
  pyodide: '314.0.3',
  ruby: '2.9.3-2.9.4',
  quickjs: '0.32.0',
} as const

export const MAX_OUTPUT_EVENT_CHARS = 16_384
export const MAX_STDIN_CHARS = 10_000
export const MAX_CHECK_MESSAGE_CHARS = 2_000
export const MAX_PROMPT_CHARS = 2_000

export const DEFAULT_OUTPUT_CHARS = 100_000
export const DEFAULT_EXECUTION_MS: Readonly<Record<RuntimeLanguage, number>> = {
  python: 5_000,
  ruby: 3_000,
  javascript: 3_000,
}
export const DEFAULT_STARTUP_MS: Readonly<Record<RuntimeLanguage, number>> = {
  python: 120_000,
  ruby: 30_000,
  javascript: 30_000,
}

export interface RuntimeFile {
  path: string
  content: string
}

export type RunMode = 'interactive' | 'oneshot'

export interface RunLimits {
  executionMs: number
  startupMs: number
  outputChars: number
}

export interface RunRequest {
  id: string
  language: RuntimeLanguage
  mode: RunMode
  entryPath: string
  files: RuntimeFile[]
  stdin?: string
  limits: RunLimits
  assets: {
    indexURL?: string
    wasmUrl?: string
  }
}

export type RunOutcome =
  | 'ok'
  | 'program_error'
  | 'stopped'
  | 'output_limit'
  | 'needs_input'

export interface ErrorLocation {
  path: string
  line: number
}

/**
 * Events emitted by a runner during a single Run.
 * Non-terminal events: `ready` (sent once per runtime boot), `started`, `output`, `input_request`.
 * Terminal events (exactly one per Run): `finished`, `error`, `timeout`.
 */
export type RunEvent =
  | { type: 'ready'; id: string; runtime: RuntimeLanguage; bootId?: string }
  | { type: 'started'; id: string; bootId: string }
  | { type: 'output'; id: string; stream: 'stdout' | 'stderr'; text: string }
  | { type: 'input_request'; id: string; prompt: string }
  | {
      type: 'finished'
      id: string
      outcome: RunOutcome
      exitCode: number
      stdout: string
      stderr: string
      traceback?: string
      fullTraceback?: string
      location?: { path: string; line: number }
      durationMs: number
    }
  | {
      type: 'error'
      id: string
      kind: 'load_failed' | 'validation' | 'input_unsupported' | 'internal'
      message: string
    }
  | {
      type: 'timeout'
      id: string
      phase: 'startup' | 'execution'
      limitMs: number
    }

export type TerminalRunEvent = Extract<RunEvent, { type: 'finished' | 'error' | 'timeout' }>
export type NonTerminalRunEvent = Exclude<RunEvent, TerminalRunEvent>

export function isTerminalRunEvent(event: RunEvent): event is TerminalRunEvent {
  return event.type === 'finished' || event.type === 'error' || event.type === 'timeout'
}

export type CheckStatus =
  | 'pass'
  | 'fail'
  | 'skip'
  | 'not_run'
  | 'needs_input'
  | 'timeout'
  | 'error'

export interface CheckVerdict {
  status: CheckStatus
  message: string
}

export class RunnerValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RunnerValidationError'
  }
}

/** Generates a cryptographically random lowercase hex string using crypto.getRandomValues. */
export function randomHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
