/**
 * Get a hint: hands the learner's code and last run back to their CSG Learn exercise.
 *
 *   https://learn.codeschoolofguam.com/hint-handoff?lesson=<id>&block=<id>[&cohort_id=<id>]#handoff=<payload>
 *
 * The payload uses the same encoding as `#project=` links and travels only in the fragment,
 * which browsers never send to a server. The URL is built in the click handler and opened
 * at once, so no link, attribute, or text on the page (and so nothing analytics or session
 * replay can capture) ever holds it.
 */
import { LEARN_PRODUCTION_ORIGIN, encodeProjectPayload, isLocalLearnOrigin, parseReturnUrl, type ReturnOriginOptions } from './starterLinks'
import type { RunnerOutcome } from './runnerOutcome'

export const HINT_HANDOFF_PATH = '/hint-handoff'
/** The whole hand-off URL; over this, the hand-off goes without code and Learn asks for a paste. */
export const HINT_HANDOFF_MAX_URL_LENGTH = 32_000
export const HINT_CODE_MAX_CHARS = 8_000
export const HINT_MAX_FILES = 8
export const HINT_PATH_MAX_CHARS = 100
export const HINT_OUTPUT_MAX_CHARS = 3_000
/** Phones and tablets open the exercise in the same tab; desktops open a new one. */
export const HINT_SAME_TAB_QUERY = '(max-width: 640px), (pointer: coarse)'

const LEARN_ID = /^[1-9][0-9]{0,17}$/
const LESSON_PATH = /^\/lessons\/([1-9][0-9]{0,17})$/
const BLOCK_HASH = /^#block-([1-9][0-9]{0,17})$/
const TRACEBACK_HEADER = 'Traceback (most recent call last):'

export interface HintTarget {
  origin: string
  lessonId: string
  blockId: string
  cohortId: string | null
}

export interface HintFile {
  path: string
  content: string
}

export interface HintRun {
  at: string
  status: 'ok' | 'error'
  output: string
  outputTrimmed: boolean
}

export interface HintHandoffPayload {
  v: 1
  files: HintFile[]
  omitted: string[]
  run: HintRun | null
  changedSinceRun: boolean
}

/** The last finished run of a project, kept in memory only. */
export interface HintRunRecord {
  projectId: string
  at: string
  outcome: RunnerOutcome
  /** The project's files when the run finished, to tell whether the code changed since. */
  filesSignature: string
}

/**
 * Reads a stored lesson return as a Get a hint target. Only `/lessons/<id>#block-<id>` on
 * an allowed CSG Learn origin qualifies; `cohort_id` is the one query key carried over.
 */
export function parseHintTarget(returnUrl: string | null | undefined, options: ReturnOriginOptions = {}): HintTarget | null {
  const href = parseReturnUrl(returnUrl, options)
  if (!href) return null
  const url = new URL(href)
  const lesson = LESSON_PATH.exec(url.pathname)
  const block = BLOCK_HASH.exec(url.hash)
  if (!lesson || !block) return null
  const cohortId = url.searchParams.get('cohort_id')
  return {
    origin: url.origin,
    lessonId: lesson[1],
    blockId: block[1],
    cohortId: cohortId && LEARN_ID.test(cohortId) ? cohortId : null,
  }
}

/**
 * Only CSG Learn production (and, in development builds, a local Learn server) receives
 * code. A deploy preview runs unreviewed code, so it gets the hand-off without it.
 */
export function hintHandoffCarriesCode(origin: string, options: ReturnOriginOptions = {}) {
  return origin === LEARN_PRODUCTION_ORIGIN || isLocalLearnOrigin(origin, options)
}

function validHintPath(path: string) {
  if (!path || path.length > HINT_PATH_MAX_CHARS) return false
  for (const char of path) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  return true
}

/**
 * Entry file first, then project order, within the code bounds. A file that would pass
 * the total is left out and listed in `omitted`. Returns null when the entry file alone
 * doesn't fit, so no code is sent.
 */
export function selectHintFiles(files: readonly HintFile[], entryPath: string): { files: HintFile[]; omitted: string[] } | null {
  const entry = files.find((file) => file.path === entryPath) ?? files[0]
  if (!entry || !validHintPath(entry.path) || entry.content.length > HINT_CODE_MAX_CHARS) return null
  const selected: HintFile[] = [{ path: entry.path, content: entry.content }]
  const omitted: string[] = []
  let total = entry.content.length
  for (const file of files) {
    if (file === entry || !validHintPath(file.path)) continue
    if (selected.length >= HINT_MAX_FILES || total + file.content.length > HINT_CODE_MAX_CHARS) {
      omitted.push(file.path)
      continue
    }
    selected.push({ path: file.path, content: file.content })
    total += file.content.length
  }
  return { files: selected, omitted }
}

/**
 * Keeps the end of the run output: at most 3,000 characters, starting at a line boundary,
 * or at the last Python traceback when all of it fits.
 */
export function trimRunOutput(output: string): { output: string; trimmed: boolean } {
  if (output.length <= HINT_OUTPUT_MAX_CHARS) return { output, trimmed: false }
  const earliest = output.length - HINT_OUTPUT_MAX_CHARS
  const traceback = output.lastIndexOf(TRACEBACK_HEADER)
  if (traceback >= earliest) return { output: output.slice(traceback), trimmed: true }
  const lineStart = output.indexOf('\n', earliest - 1)
  if (lineStart !== -1 && lineStart + 1 < output.length) return { output: output.slice(lineStart + 1), trimmed: true }
  // One very long line: cut it, without leaving half of a surrogate pair at the start.
  const start = /[\uDC00-\uDFFF]/.test(output[earliest]) ? earliest + 1 : earliest
  return { output: output.slice(start), trimmed: true }
}

/** What the learner saw: printed output, then errors. */
export function runOutputText(outcome: Pick<RunnerOutcome, 'stdout' | 'stderr'>) {
  if (!outcome.stdout || !outcome.stderr) return outcome.stdout || outcome.stderr
  return `${outcome.stdout}${outcome.stdout.endsWith('\n') ? '' : '\n'}${outcome.stderr}`
}

export function hintFilesSignature(files: readonly HintFile[]) {
  return JSON.stringify(files.map((file) => [file.path, file.content]))
}

export function hintRunFromRecord(record: HintRunRecord): HintRun {
  const { output, trimmed } = trimRunOutput(runOutputText(record.outcome))
  return {
    at: record.at,
    status: record.outcome.status === 'success' ? 'ok' : 'error',
    output,
    outputTrimmed: trimmed || Boolean(record.outcome.outputLimited),
  }
}

export interface HintHandoffInput {
  target: HintTarget
  files: readonly HintFile[]
  entryPath: string
  /** The project's last finished run in this session, if any. */
  run: HintRunRecord | null
  allowDevOrigins?: boolean
}

/**
 * Builds the hand-off URL. Code is attached only for an origin allowed to receive it and
 * only when it fits the bounds; otherwise the URL has no fragment and Learn asks for a paste.
 */
export function buildHintHandoffUrl(input: HintHandoffInput): { url: string; carriesCode: boolean } {
  const { target } = input
  const query = new URLSearchParams({ lesson: target.lessonId, block: target.blockId })
  if (target.cohortId) query.set('cohort_id', target.cohortId)
  const base = `${target.origin}${HINT_HANDOFF_PATH}?${query.toString()}`
  if (!hintHandoffCarriesCode(target.origin, { allowDevOrigins: input.allowDevOrigins })) return { url: base, carriesCode: false }

  const selection = selectHintFiles(input.files, input.entryPath)
  if (!selection) return { url: base, carriesCode: false }
  const payload: HintHandoffPayload = {
    v: 1,
    files: selection.files,
    omitted: selection.omitted,
    run: input.run ? hintRunFromRecord(input.run) : null,
    changedSinceRun: input.run ? input.run.filesSignature !== hintFilesSignature(input.files) : false,
  }
  const url = `${base}#handoff=${encodeProjectPayload(JSON.stringify(payload))}`
  return url.length <= HINT_HANDOFF_MAX_URL_LENGTH ? { url, carriesCode: true } : { url: base, carriesCode: false }
}

type HintWindow = Pick<Window, 'open' | 'matchMedia'> & { location: Pick<Location, 'assign'> }

/** Opens the hand-off: same tab on phones and tablets, a new tab on desktops. */
export function openHintHandoff(url: string, win: HintWindow = window) {
  const sameTab = typeof win.matchMedia === 'function' && win.matchMedia(HINT_SAME_TAB_QUERY).matches
  if (sameTab) win.location.assign(url)
  else win.open(url, '_blank', 'noopener')
}
