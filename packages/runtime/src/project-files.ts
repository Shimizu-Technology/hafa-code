import { RunnerValidationError, type RuntimeFile } from './protocol.js'

export const PROJECT_MAX_FILES = 50
export const PROJECT_MAX_TOTAL_BYTES = 2 * 1024 * 1024
export const PROJECT_MAX_FILE_BYTES = 500 * 1024
export const PROJECT_MAX_PATH_LENGTH = 160

export interface JsSyntaxError {
  path: string
  line: number
  column: number
  message: string
}

export interface JsExportOrigin {
  path: string
  relativeFromEntry: string
}

export interface JsAnalysis {
  moduleProgram: boolean
  syntaxError?: JsSyntaxError
  entry: {
    path: string
    topLevelNames: string[]
    exportNames: string[]
    hasDefault: boolean
  }
  exportOrigins: Record<string, JsExportOrigin[]>
}

export interface BundledJavaScript {
  code: string
  moduleProgram: boolean
  entryPath: string
}

export type ProjectFilesValidation =
  | { ok: true; entryPath: string; files: RuntimeFile[] }
  | { ok: false; error: string }

const utf8Encoder = new TextEncoder()

/**
 * Validates and normalizes a workspace-relative path.
 * Enforces: <= 160 chars, no leading/trailing slashes, no backslashes, no empty / `.` / `..` segments,
 * no hidden files or folders (segments starting with `.`), and no control/quote characters.
 */
export function safeProjectPath(rawPath: string): string {
  if (typeof rawPath !== 'string') {
    throw new RunnerValidationError('File path must be a string.')
  }
  const normalized = rawPath.trim()
  if (!normalized) {
    throw new RunnerValidationError('File path cannot be empty.')
  }
  if (normalized.length > PROJECT_MAX_PATH_LENGTH) {
    throw new RunnerValidationError(
      `File path exceeds ${PROJECT_MAX_PATH_LENGTH} characters: ${normalized}`,
    )
  }
  if (normalized.includes('\0') || normalized.includes('\\') || /[\r\n"]/.test(normalized)) {
    throw new RunnerValidationError(`Unsupported project path: ${rawPath}`)
  }
  if (normalized.startsWith('/') || normalized.endsWith('/')) {
    throw new RunnerValidationError(`Unsupported project path: ${rawPath}`)
  }
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new RunnerValidationError(`Unsupported project path: ${rawPath}`)
    }
    if (segment.startsWith('.')) {
      throw new RunnerValidationError(`Hidden files are not allowed: ${rawPath}`)
    }
  }
  return segments.join('/')
}

export function parentDirectory(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? '' : path.slice(0, slash)
}

/**
 * Validates a project's file list and entry path against the Wave 1 limits and path rules:
 * at most 50 files, 2 MB total, 500 KB per file, valid unique paths (<= 160 chars,
 * no empty/./.. segments, no hidden files), and entryPath present in files.
 */
export function validateProjectFiles(
  files: readonly RuntimeFile[],
  entryPath: string,
): ProjectFilesValidation {
  if (!Array.isArray(files)) {
    return { ok: false, error: 'Project files must be an array.' }
  }
  if (files.length === 0) {
    return { ok: false, error: 'Project must contain at least one file.' }
  }
  if (files.length > PROJECT_MAX_FILES) {
    return { ok: false, error: `Project cannot contain more than ${PROJECT_MAX_FILES} files.` }
  }

  let safeEntry: string
  try {
    safeEntry = safeProjectPath(entryPath)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  const seen = new Set<string>()
  const dirs = new Set<string>()
  const normalizedFiles: RuntimeFile[] = []
  let totalBytes = 0

  for (const file of files) {
    if (!file || typeof file !== 'object') {
      return { ok: false, error: 'Each project file must be an object with path and content.' }
    }
    let safePath: string
    try {
      safePath = safeProjectPath(file.path)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (typeof file.content !== 'string') {
      return { ok: false, error: `File content must be a string for ${safePath}.` }
    }
    if (seen.has(safePath)) {
      return { ok: false, error: `Duplicate file path: ${safePath}` }
    }
    seen.add(safePath)

    let parent = parentDirectory(safePath)
    while (parent) {
      dirs.add(parent)
      parent = parentDirectory(parent)
    }

    const byteLength = utf8Encoder.encode(file.content).byteLength
    if (byteLength > PROJECT_MAX_FILE_BYTES) {
      return {
        ok: false,
        error: `File ${safePath} exceeds the 500 KB limit (${byteLength} bytes).`,
      }
    }
    totalBytes += byteLength
    if (totalBytes > PROJECT_MAX_TOTAL_BYTES) {
      return {
        ok: false,
        error: `Project exceeds the 2 MB total size limit (${totalBytes} bytes).`,
      }
    }

    normalizedFiles.push({ path: safePath, content: file.content })
  }

  for (const filePath of seen) {
    if (dirs.has(filePath)) {
      return {
        ok: false,
        error: `Path conflict: "${filePath}" cannot be both a file and a folder.`,
      }
    }
  }

  if (!seen.has(safeEntry)) {
    return { ok: false, error: `Entry file not found: ${safeEntry}` }
  }

  return { ok: true, entryPath: safeEntry, files: normalizedFiles }
}

/**
 * Validates and stages a project's files, throwing `RunnerValidationError` on invalid input.
 */
export function stageProjectFiles(
  files: readonly RuntimeFile[],
  entryPath: string,
): { entryPath: string; files: RuntimeFile[] } {
  const result = validateProjectFiles(files, entryPath)
  if (!result.ok) {
    throw new RunnerValidationError(result.error)
  }
  return { entryPath: result.entryPath, files: result.files }
}

// ─── Ruby staging ────────────────────────────────────────────────────────────

export function rubyStringLiteral(value: string): string {
  const bytes = Array.from(utf8Encoder.encode(value))
  return `[${bytes.join(',')}].pack('C*').force_encoding('UTF-8')`
}

export function buildRubyFileTable(
  files: readonly RuntimeFile[],
  entryPath: string,
): { entryPath: string; fileMap: Record<string, string> } {
  const { entryPath: safeEntry, files: staged } = stageProjectFiles(files, entryPath)
  const fileMap: Record<string, string> = Object.create(null)
  for (const file of staged) {
    fileMap[file.path] = file.content
  }
  return { entryPath: safeEntry, fileMap }
}

/**
 * Shared Ruby `require_relative` resolver that normalizes `.` and `..` segments across nested
 * project paths and refuses escapes above the project root, absolute paths, hidden files,
 * backslashes, and null bytes (returns `nil` so `require_relative` raises `LoadError`).
 */
export const RUBY_REQUIRE_RELATIVE_RESOLVER = String.raw`
$hafa_code_resolve_path = ->(caller_path, rel_path) {
  rel = rel_path.to_s
  return nil if rel.empty? || rel.include?("\0") || rel.include?("\\") || rel.start_with?("/")
  clean_caller = caller_path.to_s.sub(%r{\A/csg/project/}, "")
  base = clean_caller.include?("/") ? clean_caller.split("/")[0...-1] : []
  normalized = base.dup
  rel.split("/").each do |segment|
    next if segment.empty? || segment == "."
    if segment == ".."
      return nil if normalized.empty?
      normalized.pop
    else
      return nil if segment.start_with?(".")
      normalized.push(segment)
    end
  end
  return nil if normalized.empty?
  candidate = normalized.join("/")
  candidate = "#{candidate}.rb" unless candidate.end_with?(".rb")
  candidate
}
`
