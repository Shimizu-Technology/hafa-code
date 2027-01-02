import {
  DEFAULT_OUTPUT_CHARS,
  MAX_CHECK_MESSAGE_CHARS,
  MAX_OUTPUT_EVENT_CHARS,
  MAX_PROMPT_CHARS,
  MAX_STDIN_CHARS,
  type CheckStatus,
  type CheckVerdict,
  type RunEvent,
  type RunLimits,
  type RunMode,
  type RunOutcome,
  type RunRequest,
  type RuntimeFile,
  type RuntimeLanguage,
} from './protocol.js'
import { validateProjectFiles } from './project-files.js'

export const FRAME_PROTOCOL_VERSION = 1 as const

export type FrameKind = 'python' | 'ruby-check' | 'ruby-run' | 'javascript'

export type HostRunRequest = Omit<RunRequest, 'assets'>

export interface FrameCheckSpec {
  code: string
  readsError: boolean
}

export type HostToFrameMessage =
  | { v: 1; t: 'warmup'; id: string }
  | { v: 1; t: 'run'; id: string; request: HostRunRequest }
  | { v: 1; t: 'check'; id: string; request: HostRunRequest; checkId: string; check: FrameCheckSpec }
  | { v: 1; t: 'stdin'; id: string; value: string }
  | { v: 1; t: 'stop'; id: string }

export type HostMessage = HostToFrameMessage

export type FrameToHostMessage =
  | { v: 1; t: 'ready'; id: string; kind: FrameKind; bootId: string }
  | { v: 1; t: 'event'; id: string; event: RunEvent }
  | { v: 1; t: 'check_result'; id: string; checkId: string; verdict: CheckVerdict; stdout: string }

export type FrameMessage = FrameToHostMessage

export type MessageValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

const FRAME_KINDS = new Set<string>(['python', 'ruby-check', 'ruby-run', 'javascript'])
const LANGUAGES = new Set<string>(['python', 'ruby', 'javascript'])
const RUN_MODES = new Set<string>(['interactive', 'oneshot'])
const RUN_OUTCOMES = new Set<string>(['ok', 'program_error', 'stopped', 'output_limit', 'needs_input'])
const ERROR_KINDS = new Set<string>(['load_failed', 'validation', 'input_unsupported', 'internal'])
const TIMEOUT_PHASES = new Set<string>(['startup', 'execution'])
const CHECK_STATUSES = new Set<string>([
  'pass',
  'fail',
  'skip',
  'not_run',
  'needs_input',
  'timeout',
  'error',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasExactKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): string | null {
  const allowed = new Set<string>([...required, ...optional])
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
      return `Missing required key "${key}".`
    }
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return `Unexpected key "${key}".`
    }
  }
  return null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function validateLimits(raw: unknown): MessageValidationResult<RunLimits> {
  if (!isPlainObject(raw)) return { ok: false, error: 'limits must be an object.' }
  const keyErr = hasExactKeys(raw, ['executionMs', 'startupMs', 'outputChars'])
  if (keyErr) return { ok: false, error: `limits: ${keyErr}` }
  if (!isPositiveFiniteNumber(raw.executionMs)) {
    return { ok: false, error: 'limits.executionMs must be a positive number.' }
  }
  if (!isPositiveFiniteNumber(raw.startupMs)) {
    return { ok: false, error: 'limits.startupMs must be a positive number.' }
  }
  if (!isPositiveFiniteNumber(raw.outputChars)) {
    return { ok: false, error: 'limits.outputChars must be a positive number.' }
  }
  return {
    ok: true,
    value: {
      executionMs: raw.executionMs,
      startupMs: raw.startupMs,
      outputChars: raw.outputChars,
    },
  }
}

function validateHostRunRequest(raw: unknown): MessageValidationResult<HostRunRequest> {
  if (!isPlainObject(raw)) return { ok: false, error: 'request must be an object.' }
  const keyErr = hasExactKeys(
    raw,
    ['id', 'language', 'mode', 'entryPath', 'files', 'limits'],
    ['stdin'],
  )
  if (keyErr) return { ok: false, error: `request: ${keyErr}` }
  if (!isNonEmptyString(raw.id)) return { ok: false, error: 'request.id must be a non-empty string.' }
  if (typeof raw.language !== 'string' || !LANGUAGES.has(raw.language)) {
    return { ok: false, error: 'request.language must be python, ruby, or javascript.' }
  }
  if (typeof raw.mode !== 'string' || !RUN_MODES.has(raw.mode)) {
    return { ok: false, error: 'request.mode must be interactive or oneshot.' }
  }
  if (!isNonEmptyString(raw.entryPath)) {
    return { ok: false, error: 'request.entryPath must be a non-empty string.' }
  }
  if (!Array.isArray(raw.files)) {
    return { ok: false, error: 'request.files must be an array.' }
  }
  const files: RuntimeFile[] = []
  for (let i = 0; i < raw.files.length; i += 1) {
    const file = raw.files[i]
    if (!isPlainObject(file)) {
      return { ok: false, error: `request.files[${i}] must be an object.` }
    }
    const fileKeyErr = hasExactKeys(file, ['path', 'content'])
    if (fileKeyErr) return { ok: false, error: `request.files[${i}]: ${fileKeyErr}` }
    if (typeof file.path !== 'string' || typeof file.content !== 'string') {
      return { ok: false, error: `request.files[${i}] must have string path and content.` }
    }
    files.push({ path: file.path, content: file.content })
  }
  const fileCheck = validateProjectFiles(files, raw.entryPath)
  if (!fileCheck.ok) {
    return { ok: false, error: `request.files: ${fileCheck.error}` }
  }

  let stdin: string | undefined
  if (Object.prototype.hasOwnProperty.call(raw, 'stdin') && raw.stdin !== undefined) {
    if (typeof raw.stdin !== 'string') {
      return { ok: false, error: 'request.stdin must be a string.' }
    }
    if (raw.stdin.length > MAX_STDIN_CHARS) {
      return { ok: false, error: `request.stdin exceeds ${MAX_STDIN_CHARS} characters.` }
    }
    stdin = raw.stdin
  }

  const limits = validateLimits(raw.limits)
  if (!limits.ok) return limits

  return {
    ok: true,
    value: {
      id: raw.id,
      language: raw.language as RuntimeLanguage,
      mode: raw.mode as RunMode,
      entryPath: fileCheck.entryPath,
      files: fileCheck.files,
      ...(stdin !== undefined ? { stdin } : {}),
      limits: limits.value,
    },
  }
}

function requestMatchesKind(
  request: HostRunRequest,
  kind: FrameKind,
  messageType: 'run' | 'check',
): string | null {
  if (messageType === 'check') {
    if (kind === 'ruby-run') return 'check messages are forbidden on ruby-run frames.'
    if (request.mode !== 'oneshot') return 'check requests must use oneshot mode.'
    if (kind === 'python' && request.language !== 'python') return 'python frame requires python language.'
    if (kind === 'ruby-check' && request.language !== 'ruby') return 'ruby-check frame requires ruby language.'
    if (kind === 'javascript' && request.language !== 'javascript') {
      return 'javascript frame requires javascript language.'
    }
    return null
  }

  if (kind === 'python' && request.language !== 'python') {
    return 'python frame requires python language.'
  }
  if (kind === 'ruby-run') {
    if (request.language !== 'ruby' || request.mode !== 'interactive') {
      return 'ruby-run frame requires interactive ruby requests.'
    }
  }
  if (kind === 'ruby-check') {
    if (request.language !== 'ruby' || request.mode !== 'oneshot') {
      return 'ruby-check frame requires oneshot ruby requests.'
    }
  }
  if (kind === 'javascript' && request.language !== 'javascript') {
    return 'javascript frame requires javascript language.'
  }
  return null
}

function validateRunEvent(
  raw: unknown,
  maxOutputChars: number,
): MessageValidationResult<RunEvent> {
  if (!isPlainObject(raw)) return { ok: false, error: 'event must be an object.' }
  if (typeof raw.type !== 'string') return { ok: false, error: 'event.type must be a string.' }
  if (!isNonEmptyString(raw.id)) return { ok: false, error: 'event.id must be a non-empty string.' }

  switch (raw.type) {
    case 'ready': {
      const keyErr = hasExactKeys(raw, ['type', 'id', 'runtime'], ['bootId'])
      if (keyErr) return { ok: false, error: `event: ${keyErr}` }
      if (typeof raw.runtime !== 'string' || !LANGUAGES.has(raw.runtime)) {
        return { ok: false, error: 'event.runtime must be python, ruby, or javascript.' }
      }
      if (raw.bootId !== undefined && !isNonEmptyString(raw.bootId)) {
        return { ok: false, error: 'event.bootId must be a non-empty string.' }
      }
      return {
        ok: true,
        value: {
          type: 'ready',
          id: raw.id,
          runtime: raw.runtime as RuntimeLanguage,
          ...(raw.bootId !== undefined ? { bootId: raw.bootId } : {}),
        },
      }
    }
    case 'started': {
      const keyErr = hasExactKeys(raw, ['type', 'id', 'bootId'])
      if (keyErr) return { ok: false, error: `event: ${keyErr}` }
      if (!isNonEmptyString(raw.bootId)) {
        return { ok: false, error: 'event.bootId must be a non-empty string.' }
      }
      return { ok: true, value: { type: 'started', id: raw.id, bootId: raw.bootId } }
    }
    case 'output': {
      const keyErr = hasExactKeys(raw, ['type', 'id', 'stream', 'text'])
      if (keyErr) return { ok: false, error: `event: ${keyErr}` }
      if (raw.stream !== 'stdout' && raw.stream !== 'stderr') {
        return { ok: false, error: 'event.stream must be stdout or stderr.' }
      }
      if (typeof raw.text !== 'string') {
        return { ok: false, error: 'event.text must be a string.' }
      }
      if (raw.text.length > MAX_OUTPUT_EVENT_CHARS) {
        return {
          ok: false,
          error: `event.text exceeds ${MAX_OUTPUT_EVENT_CHARS} characters.`,
        }
      }
      return {
        ok: true,
        value: { type: 'output', id: raw.id, stream: raw.stream, text: raw.text },
      }
    }
    case 'input_request': {
      const keyErr = hasExactKeys(raw, ['type', 'id', 'prompt'])
      if (keyErr) return { ok: false, error: `event: ${keyErr}` }
      if (typeof raw.prompt !== 'string') {
        return { ok: false, error: 'event.prompt must be a string.' }
      }
      if (raw.prompt.length > MAX_PROMPT_CHARS) {
        return {
          ok: false,
          error: `event.prompt exceeds ${MAX_PROMPT_CHARS} characters.`,
        }
      }
      return {
        ok: true,
        value: { type: 'input_request', id: raw.id, prompt: raw.prompt },
      }
    }
    case 'finished': {
      const keyErr = hasExactKeys(
        raw,
        ['type', 'id', 'outcome', 'exitCode', 'stdout', 'stderr', 'durationMs'],
        ['traceback', 'fullTraceback', 'location'],
      )
      if (keyErr) return { ok: false, error: `event: ${keyErr}` }
      if (typeof raw.outcome !== 'string' || !RUN_OUTCOMES.has(raw.outcome)) {
        return { ok: false, error: 'event.outcome is invalid.' }
      }
      if (typeof raw.exitCode !== 'number' || !Number.isInteger(raw.exitCode)) {
        return { ok: false, error: 'event.exitCode must be an integer.' }
      }
      if (typeof raw.stdout !== 'string' || typeof raw.stderr !== 'string') {
        return { ok: false, error: 'event.stdout and event.stderr must be strings.' }
      }
      if (raw.stdout.length > maxOutputChars) {
        return {
          ok: false,
          error: `event.stdout exceeds ${maxOutputChars} characters.`,
        }
      }
      if (raw.stderr.length > maxOutputChars) {
        return {
          ok: false,
          error: `event.stderr exceeds ${maxOutputChars} characters.`,
        }
      }
      if (!isNonNegativeFiniteNumber(raw.durationMs)) {
        return { ok: false, error: 'event.durationMs must be a non-negative number.' }
      }
      if (raw.traceback !== undefined && typeof raw.traceback !== 'string') {
        return { ok: false, error: 'event.traceback must be a string.' }
      }
      if (raw.fullTraceback !== undefined && typeof raw.fullTraceback !== 'string') {
        return { ok: false, error: 'event.fullTraceback must be a string.' }
      }
      let location: { path: string; line: number } | undefined
      if (raw.location !== undefined) {
        if (!isPlainObject(raw.location)) {
          return { ok: false, error: 'event.location must be an object.' }
        }
        const locKeyErr = hasExactKeys(raw.location, ['path', 'line'])
        if (locKeyErr) return { ok: false, error: `event.location: ${locKeyErr}` }
        if (
          !isNonEmptyString(raw.location.path) ||
          typeof raw.location.line !== 'number' ||
          !Number.isInteger(raw.location.line) ||
          raw.location.line < 1
        ) {
          return { ok: false, error: 'event.location must have non-empty path and positive integer line.' }
        }
        location = { path: raw.location.path, line: raw.location.line }
      }
      return {
        ok: true,
        value: {
          type: 'finished',
          id: raw.id,
          outcome: raw.outcome as RunOutcome,
          exitCode: raw.exitCode,
          stdout: raw.stdout,
          stderr: raw.stderr,
          ...(raw.traceback !== undefined ? { traceback: raw.traceback } : {}),
          ...(raw.fullTraceback !== undefined ? { fullTraceback: raw.fullTraceback } : {}),
          ...(location ? { location } : {}),
          durationMs: raw.durationMs,
        },
      }
    }
    case 'error': {
      const keyErr = hasExactKeys(raw, ['type', 'id', 'kind', 'message'])
      if (keyErr) return { ok: false, error: `event: ${keyErr}` }
      if (typeof raw.kind !== 'string' || !ERROR_KINDS.has(raw.kind)) {
        return { ok: false, error: 'event.kind is invalid.' }
      }
      if (typeof raw.message !== 'string') {
        return { ok: false, error: 'event.message must be a string.' }
      }
      return {
        ok: true,
        value: {
          type: 'error',
          id: raw.id,
          kind: raw.kind as 'load_failed' | 'validation' | 'input_unsupported' | 'internal',
          message: raw.message,
        },
      }
    }
    case 'timeout': {
      const keyErr = hasExactKeys(raw, ['type', 'id', 'phase', 'limitMs'])
      if (keyErr) return { ok: false, error: `event: ${keyErr}` }
      if (typeof raw.phase !== 'string' || !TIMEOUT_PHASES.has(raw.phase)) {
        return { ok: false, error: 'event.phase must be startup or execution.' }
      }
      if (!isPositiveFiniteNumber(raw.limitMs)) {
        return { ok: false, error: 'event.limitMs must be a positive number.' }
      }
      return {
        ok: true,
        value: {
          type: 'timeout',
          id: raw.id,
          phase: raw.phase as 'startup' | 'execution',
          limitMs: raw.limitMs,
        },
      }
    }
    default:
      return { ok: false, error: `Unknown event type "${raw.type}".` }
  }
}

/**
 * Validates a Host -> Frame envelope against exact keys, version, types, bounds, and frame kind.
 * Host-sent `assets` fields are rejected (assets are frame-owned).
 * Returns the validated message, or `null` if invalid.
 */
export function validateHostMessage(
  value: unknown,
  kind?: FrameKind,
): HostToFrameMessage | null {
  if (!isPlainObject(value)) return null
  if (value.v !== FRAME_PROTOCOL_VERSION) return null
  if (!isNonEmptyString(value.id)) return null
  if (typeof value.t !== 'string') return null

  switch (value.t) {
    case 'warmup': {
      if (hasExactKeys(value, ['v', 't', 'id'])) return null
      return { v: 1, t: 'warmup', id: value.id }
    }
    case 'stop': {
      if (hasExactKeys(value, ['v', 't', 'id'])) return null
      return { v: 1, t: 'stop', id: value.id }
    }
    case 'stdin': {
      if (hasExactKeys(value, ['v', 't', 'id', 'value'])) return null
      if (kind && kind !== 'python' && kind !== 'ruby-run') return null
      if (typeof value.value !== 'string') return null
      if (value.value.length > MAX_STDIN_CHARS) return null
      return { v: 1, t: 'stdin', id: value.id, value: value.value }
    }
    case 'run': {
      if (hasExactKeys(value, ['v', 't', 'id', 'request'])) return null
      const req = validateHostRunRequest(value.request)
      if (!req.ok) return null
      if (req.value.id !== value.id) return null
      if (kind && requestMatchesKind(req.value, kind, 'run')) return null
      return { v: 1, t: 'run', id: value.id, request: req.value }
    }
    case 'check': {
      if (hasExactKeys(value, ['v', 't', 'id', 'request', 'checkId', 'check'])) return null
      if (!isNonEmptyString(value.checkId)) return null
      if (!isPlainObject(value.check)) return null
      if (hasExactKeys(value.check, ['code', 'readsError'])) return null
      if (typeof value.check.code !== 'string') return null
      if (typeof value.check.readsError !== 'boolean') return null
      const req = validateHostRunRequest(value.request)
      if (!req.ok) return null
      if (req.value.id !== value.id) return null
      if (req.value.mode !== 'oneshot') return null
      if (kind && requestMatchesKind(req.value, kind, 'check')) return null
      return {
        v: 1,
        t: 'check',
        id: value.id,
        request: req.value,
        checkId: value.checkId,
        check: {
          code: value.check.code,
          readsError: value.check.readsError,
        },
      }
    }
    default:
      return null
  }
}

/**
 * Validates a Frame -> Host envelope against exact keys, version, types, bounds, and frame kind.
 * Enforces `event.id === id`, `input_request` restricted to `python` and `ruby-run`,
 * and `check_result` forbidden from `ruby-run`.
 * Returns the validated message, or `null` if invalid.
 */
export function validateFrameMessage(
  value: unknown,
  kind?: FrameKind,
  options?: { maxOutputChars?: number },
): FrameToHostMessage | null {
  if (!isPlainObject(value)) return null
  if (value.v !== FRAME_PROTOCOL_VERSION) return null
  if (!isNonEmptyString(value.id)) return null
  if (typeof value.t !== 'string') return null

  const maxOutputChars = options?.maxOutputChars ?? DEFAULT_OUTPUT_CHARS

  switch (value.t) {
    case 'ready': {
      if (hasExactKeys(value, ['v', 't', 'id', 'kind', 'bootId'])) return null
      if (typeof value.kind !== 'string' || !FRAME_KINDS.has(value.kind)) return null
      if (kind && value.kind !== kind) return null
      if (!isNonEmptyString(value.bootId)) return null
      return {
        v: 1,
        t: 'ready',
        id: value.id,
        kind: value.kind as FrameKind,
        bootId: value.bootId,
      }
    }
    case 'event': {
      if (hasExactKeys(value, ['v', 't', 'id', 'event'])) return null
      const event = validateRunEvent(value.event, maxOutputChars)
      if (!event.ok) return null
      if (event.value.id !== value.id) return null
      if (event.value.type === 'ready' && kind) {
        if (kind === 'python' && event.value.runtime !== 'python') return null
        if ((kind === 'ruby-run' || kind === 'ruby-check') && event.value.runtime !== 'ruby') {
          return null
        }
        if (kind === 'javascript' && event.value.runtime !== 'javascript') return null
      }
      if (
        event.value.type === 'input_request' &&
        kind &&
        kind !== 'python' &&
        kind !== 'ruby-run'
      ) {
        return null
      }
      return { v: 1, t: 'event', id: value.id, event: event.value }
    }
    case 'check_result': {
      if (hasExactKeys(value, ['v', 't', 'id', 'checkId', 'verdict', 'stdout'])) return null
      if (kind === 'ruby-run') return null
      if (!isNonEmptyString(value.checkId)) return null
      if (!isPlainObject(value.verdict)) return null
      if (hasExactKeys(value.verdict, ['status', 'message'])) return null
      if (typeof value.verdict.status !== 'string' || !CHECK_STATUSES.has(value.verdict.status)) {
        return null
      }
      if (typeof value.verdict.message !== 'string') return null
      if (value.verdict.message.length > MAX_CHECK_MESSAGE_CHARS) return null
      if (typeof value.stdout !== 'string') return null
      if (value.stdout.length > maxOutputChars) return null
      return {
        v: 1,
        t: 'check_result',
        id: value.id,
        checkId: value.checkId,
        verdict: {
          status: value.verdict.status as CheckStatus,
          message: value.verdict.message,
        },
        stdout: value.stdout,
      }
    }
    default:
      return null
  }
}
