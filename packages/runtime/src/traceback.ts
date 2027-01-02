import type { ErrorLocation, RuntimeLanguage } from './protocol.js'

export const PYTHON_PROJECT_ROOT = '/home/pyodide/project'
export const RUBY_PROJECT_ROOT = '/csg/project'

const PYTHON_FRAME_LINE = /^(\s*)File "([^"]+)", line (\d+)(.*)$/
const RUBY_EMBEDDED_SYNTAX_LINE = /:in\s+[`'][^`']*[`']:\s+([^\s:][^:\n]*):(\d+)(?::|$)/
const RUBY_FRAME_LINE =
  /^\s*(?:from\s+|[A-Za-z_][\w:]*:\s+)?([^\s:][^:\n]*):(\d+)(?::|$)/
// Match `:line:col` before `:line` from the right so filenames containing parentheses
// (`my(main).js`) or colons (`lesson:one.js`) parse cleanly.
const JS_PAREN_FRAME_COL = /^\s*at\s+(?:.*?\s+)?\((.+):(\d+):\d+\)\s*$/
const JS_PAREN_FRAME_LINE = /^\s*at\s+(?:.*?\s+)?\((.+):(\d+)\)\s*$/
const JS_BARE_FRAME_COL = /^\s*at\s+([^\s()\n]+):(\d+):\d+\s*$/
const JS_BARE_FRAME_LINE = /^\s*at\s+([^\s()\n]+):(\d+)\s*$/
const JS_SYNTAX_COL = /\((.+):(\d+):\d+\)\s*$/
const JS_SYNTAX_LINE = /\((.+):(\d+)\)\s*$/

export interface CleanedTraceback {
  text: string
  hiddenFrames: number
}

/**
 * Removes Pyodide and standard-library frames from a Python traceback so a
 * learner sees only their own files, with project-relative paths. When the
 * traceback has no project frames at all, it is returned unchanged.
 */
export function cleanPythonTraceback(
  message: string,
  projectRoot = PYTHON_PROJECT_ROOT,
): CleanedTraceback {
  const prefix = `${projectRoot}/`
  const lines = message.split('\n')
  const hasProjectFrame = lines.some((line) => {
    const match = PYTHON_FRAME_LINE.exec(line)
    return match ? match[2].startsWith(prefix) : false
  })
  if (!hasProjectFrame) return { text: message, hiddenFrames: 0 }

  const kept: string[] = []
  let hiddenFrames = 0
  let skippingFrame = false
  let frameIndent = 0

  for (const line of lines) {
    const frame = PYTHON_FRAME_LINE.exec(line)
    if (frame) {
      frameIndent = frame[1].length
      skippingFrame = !frame[2].startsWith(prefix)
      if (skippingFrame) {
        hiddenFrames += 1
        continue
      }
      kept.push(`${frame[1]}File "${frame[2].slice(prefix.length)}", line ${frame[3]}${frame[4]}`)
      continue
    }

    const indent = line.length - line.trimStart().length
    if (skippingFrame && line.trim() && indent > frameIndent) continue
    skippingFrame = false
    kept.push(line.split(prefix).join(''))
  }

  return { text: kept.join('\n'), hiddenFrames }
}

function normalizeCandidatePath(rawPath: string, language: RuntimeLanguage): string {
  const trimmed = rawPath.trim()
  if (language === 'python' && trimmed.startsWith(`${PYTHON_PROJECT_ROOT}/`)) {
    return trimmed.slice(PYTHON_PROJECT_ROOT.length + 1)
  }
  if (language === 'ruby' && trimmed.startsWith(`${RUBY_PROJECT_ROOT}/`)) {
    return trimmed.slice(RUBY_PROJECT_ROOT.length + 1)
  }
  return trimmed
}

function isInternalFramePath(path: string, language: RuntimeLanguage): boolean {
  if (!path) return true
  if (path.startsWith('<') && path.endsWith('>')) return true
  if (path === 'eval' || path.startsWith('(eval') || path === 'anonymous' || path === '<anonymous>') {
    return true
  }
  if (language === 'python') {
    return path.startsWith('/lib/') || path.startsWith('/home/pyodide/')
  }
  if (language === 'ruby') {
    return (
      path === 'eval_async' ||
      path.startsWith('/usr/') ||
      path.startsWith('/lib/') ||
      path.startsWith('/csg/')
    )
  }
  return path.startsWith('native') || path.includes('://')
}

function pickLocation(
  candidates: ErrorLocation[],
  language: RuntimeLanguage,
  projectPaths?: readonly string[],
): ErrorLocation | undefined {
  if (candidates.length === 0) return undefined
  const pathSet = projectPaths && projectPaths.length > 0 ? new Set(projectPaths) : null

  // Python tracebacks list outermost first and innermost (error site) last.
  // Ruby and JS stack traces list innermost (error site) first.
  const ordered = language === 'python' ? [...candidates].reverse() : candidates

  // When explicit project paths are supplied, return only locations belonging to the project
  // so internal runner frames (like `eval_async` or `<hafa-bundle>`) are never reported.
  if (pathSet) {
    return ordered.find((loc) => pathSet.has(loc.path))
  }

  return ordered.find((loc) => !isInternalFramePath(loc.path, language))
}

/**
 * Extracts the project-relative `{ path, line }` of an error from a Python, Ruby,
 * or JavaScript traceback or syntax error message.
 */
export function locateError(
  language: RuntimeLanguage,
  traceback: string,
  projectPaths?: readonly string[],
): ErrorLocation | undefined {
  if (!traceback) return undefined
  const lines = traceback.split('\n')
  const candidates: ErrorLocation[] = []

  if (language === 'python') {
    for (const line of lines) {
      const match = PYTHON_FRAME_LINE.exec(line)
      if (!match) continue
      const path = normalizeCandidatePath(match[2], 'python')
      const lineNo = Number(match[3])
      if (Number.isInteger(lineNo) && lineNo > 0) {
        candidates.push({ path, line: lineNo })
      }
    }
    return pickLocation(candidates, 'python', projectPaths)
  }

  if (language === 'ruby') {
    for (const line of lines) {
      // Interactive `Binding#eval` syntax errors embed the learner's `path:line:` after `:in '...': `.
      const embedded = RUBY_EMBEDDED_SYNTAX_LINE.exec(line)
      if (embedded) {
        const path = normalizeCandidatePath(embedded[1], 'ruby')
        const lineNo = Number(embedded[2])
        if (Number.isInteger(lineNo) && lineNo > 0) {
          candidates.push({ path, line: lineNo })
        }
      }
      const match = RUBY_FRAME_LINE.exec(line)
      if (!match) continue
      const path = normalizeCandidatePath(match[1], 'ruby')
      const lineNo = Number(match[2])
      if (Number.isInteger(lineNo) && lineNo > 0) {
        candidates.push({ path, line: lineNo })
      }
    }
    return pickLocation(candidates, 'ruby', projectPaths)
  }

  for (const line of lines) {
    const match =
      JS_PAREN_FRAME_COL.exec(line) ??
      JS_PAREN_FRAME_LINE.exec(line) ??
      JS_BARE_FRAME_COL.exec(line) ??
      JS_BARE_FRAME_LINE.exec(line) ??
      JS_SYNTAX_COL.exec(line) ??
      JS_SYNTAX_LINE.exec(line)
    if (!match) continue
    const path = normalizeCandidatePath(match[1], 'javascript')
    const lineNo = Number(match[2])
    if (Number.isInteger(lineNo) && lineNo > 0) {
      candidates.push({ path, line: lineNo })
    }
  }
  return pickLocation(candidates, 'javascript', projectPaths)
}
