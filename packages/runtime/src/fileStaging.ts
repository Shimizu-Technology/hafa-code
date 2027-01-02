import { RunnerValidationError, type RuntimeFile } from './protocol.js'

export interface StagedFile {
  path: string
  content: string
  language?: string
}

/** Validates and normalizes a workspace-relative path (supports nested subdirectories, blocks traversal). */
export function safeProjectPath(path: string): string {
  const normalized = path.trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized || normalized.includes('\0') || /[\r\n"]/.test(normalized)) {
    throw new RunnerValidationError(`Unsupported project path: ${path}`)
  }
  const segments = normalized.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new RunnerValidationError(`Unsupported project path: ${path}`)
  }
  return segments.join('/')
}

export function parentDirectory(path: string): string {
  return path.includes('/') ? path.split('/').slice(0, -1).join('/') : ''
}

/**
 * Normalizes the file set for a run: validates every path, ensures `entryPath` is present
 * with the latest `entryCode`, and preserves all helper files (including nested paths).
 */
export function stageProjectFiles(
  files: RuntimeFile[],
  entryPath: string,
  entryCode?: string,
): { entryPath: string; files: StagedFile[] } {
  const safeEntry = safeProjectPath(entryPath)
  const staged = new Map<string, StagedFile>()
  for (const file of files) {
    const safePath = safeProjectPath(file.path)
    staged.set(safePath, {
      path: safePath,
      content: file.content,
      language: file.language,
    })
  }
  if (entryCode !== undefined) {
    const existing = staged.get(safeEntry)
    staged.set(safeEntry, {
      path: safeEntry,
      content: entryCode,
      language: existing?.language,
    })
  } else if (!staged.has(safeEntry)) {
    throw new RunnerValidationError(`Entry file not found: ${safeEntry}`)
  }
  return { entryPath: safeEntry, files: Array.from(staged.values()) }
}

// ─── Ruby staging ────────────────────────────────────────────────────────────

export function rubyStringLiteral(value: string): string {
  const bytes = Array.from(new TextEncoder().encode(value))
  return `[${bytes.join(',')}].pack('C*').force_encoding('UTF-8')`
}

export function buildRubyFileTable(
  files: RuntimeFile[],
  entryPath: string,
  entryCode?: string,
): { entryPath: string; fileMap: Record<string, string> } {
  const rubyFiles = files.filter((file) => !file.language || file.language === 'ruby' || file.path.endsWith('.rb'))
  const { entryPath: safeEntry, files: staged } = stageProjectFiles(rubyFiles, entryPath, entryCode)
  const fileMap: Record<string, string> = {}
  for (const file of staged) {
    fileMap[file.path] = file.content
  }
  return { entryPath: safeEntry, fileMap }
}

/**
 * Shared Ruby `require_relative` resolver that normalizes `.` and `..` segments across nested paths.
 * Used by both interactive Run (DefaultRubyVM) and multi-file WASI staging.
 */
export const RUBY_REQUIRE_RELATIVE_RESOLVER = String.raw`
$hafa_code_resolve_path = ->(caller_path, rel_path) {
  base = caller_path.include?("/") ? caller_path.split("/")[0...-1] : []
  parts = rel_path.start_with?("/") ? rel_path.sub(%r{\A/+}, "").split("/") : base + rel_path.split("/")
  normalized = []
  parts.each do |segment|
    next if segment.empty? || segment == "."
    if segment == ".."
      normalized.pop
    else
      normalized.push(segment)
    end
  end
  candidate = normalized.join("/")
  candidate = "#{candidate}.rb" unless candidate.end_with?(".rb")
  candidate
}
`

// ─── JavaScript multi-file ESM bundler ───────────────────────────────────────

export function normalizeModulePath(fromPath: string, specifier: string): string {
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) return specifier
  const basePath = specifier.startsWith('/') ? '' : parentDirectory(fromPath)
  const segments = `${basePath ? `${basePath}/` : ''}${specifier.replace(/^\/+/, '')}`.split('/')
  const normalized: string[] = []
  segments.forEach((segment) => {
    if (!segment || segment === '.') return
    if (segment === '..') normalized.pop()
    else normalized.push(segment)
  })
  return normalized.join('/')
}

export function resolveModulePath(fromPath: string, specifier: string, modulePaths: Set<string>): string {
  const normalized = normalizeModulePath(fromPath, specifier)
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) return normalized
  if (modulePaths.has(normalized)) return normalized

  const candidates = [
    `${normalized}.js`,
    `${normalized}.mjs`,
    `${normalized}.cjs`,
    `${normalized}/index.js`,
  ]
  return candidates.find((candidate) => modulePaths.has(candidate)) ?? normalized
}

function exportTarget(name: string) {
  return `__hafa_exports__[${JSON.stringify(name)}]`
}

function replaceOutsideBlockComments(
  code: string,
  pattern: RegExp,
  replacer: (match: string, ...groups: string[]) => string,
) {
  const blockCommentRanges: Array<[number, number]> = []
  code.replace(/\/\*[\s\S]*?\*\//g, (match, offset: number) => {
    blockCommentRanges.push([offset, offset + match.length])
    return match
  })

  return code.replace(pattern, (match: string, ...args: Array<string | number>) => {
    const offset = args[args.length - 2] as number
    const isInsideBlockComment = blockCommentRanges.some(([start, end]) => offset >= start && offset < end)
    if (isInsideBlockComment) return match
    return replacer(match, ...(args.slice(0, -2) as string[]))
  })
}

function namedImportPattern(bindings: string) {
  return `{ ${bindings
    .replace(/[{}]/g, '')
    .split(',')
    .map((part) => {
      const [importedName, localName] = part.split(/\s+as\s+/).map((value) => value.trim()).filter(Boolean)
      return localName ? `${importedName}: ${localName}` : importedName
    })
    .filter(Boolean)
    .join(', ')} }`
}

export function transformJavaScriptModule(path: string, code: string, modulePaths: Set<string>): string {
  const exportedNames = new Set<string>()
  const exportAliases: Array<{ localName: string; exportedName: string }> = []
  let hasDefaultExport = false
  let reExportIndex = 0
  let transformed = code

  transformed = transformed.replace(/import\s+([\s\S]+?)\s+from\s+['"]([^'"]+)['"];?/g, (_match, bindings: string, specifier: string) => {
    const resolved = resolveModulePath(path, specifier, modulePaths)
    const trimmed = bindings.trim()
    if (trimmed.startsWith('{')) return `const ${namedImportPattern(trimmed)} = __hafa_require__(${JSON.stringify(resolved)});`
    if (trimmed.startsWith('* as ')) return `const ${trimmed.replace('* as ', '').trim()} = __hafa_require__(${JSON.stringify(resolved)});`
    return `const ${trimmed} = __hafa_require__(${JSON.stringify(resolved)}).default;`
  })

  transformed = transformed.replace(/import\s+['"]([^'"]+)['"];?/g, (_match, specifier: string) => {
    const resolved = resolveModulePath(path, specifier, modulePaths)
    return `__hafa_require__(${JSON.stringify(resolved)});`
  })

  transformed = transformed.replace(/export\s+\*\s+from\s+['"]([^'"]+)['"];?/g, (_match, specifier: string) => {
    const resolved = resolveModulePath(path, specifier, modulePaths)
    return `Object.assign(__hafa_exports__, __hafa_require__(${JSON.stringify(resolved)}));`
  })

  transformed = transformed.replace(/export\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?/g, (_match, names: string, specifier: string) => {
    const resolved = resolveModulePath(path, specifier, modulePaths)
    return names.split(',').map((part: string) => {
      const [importedName, exportedName] = part.split(/\s+as\s+/).map((value) => value.trim()).filter(Boolean)
      if (!importedName) return ''
      const sourceName = importedName === 'default' ? 'default' : importedName
      const targetName = exportedName || importedName
      const sourceIdentifier = `__hafa_reexport_${reExportIndex++}__`
      return `const ${sourceIdentifier} = __hafa_require__(${JSON.stringify(resolved)})[${JSON.stringify(sourceName)}];\n${exportTarget(targetName)} = ${sourceIdentifier};`
    }).filter(Boolean).join('\n')
  })

  transformed = replaceOutsideBlockComments(transformed, /(^|[;\n])(\s*)export\s+default\s+/g, (_match, prefix: string, spacing: string) => {
    hasDefaultExport = true
    return `${prefix}${spacing}const __hafa_default__ = `
  })
  if (hasDefaultExport) exportedNames.add('default')

  transformed = transformed.replace(/export\s+(function|class)\s+([A-Za-z_$][\w$]*)/g, (_match, keyword: string, name: string) => {
    exportedNames.add(name)
    return `${keyword} ${name}`
  })

  transformed = transformed.replace(/export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/g, (_match, keyword: string, name: string) => {
    exportedNames.add(name)
    return `${keyword} ${name}`
  })

  transformed = transformed.replace(/export\s+\{([^}]+)\};?/g, (_match, names: string) => {
    names.split(',').forEach((part: string) => {
      const [localName, exportedName] = part.split(/\s+as\s+/).map((value) => value.trim()).filter(Boolean)
      if (localName) exportAliases.push({ localName, exportedName: exportedName || localName })
    })
    return ''
  })

  const exportLines = Array.from(exportedNames).map((name) => {
    if (name === 'default') return `${exportTarget('default')} = __hafa_default__;`
    return `${exportTarget(name)} = ${name};`
  }).concat(exportAliases.map(({ localName, exportedName }) => {
    const localExpression = localName === 'default' ? '__hafa_default__' : localName
    return `${exportTarget(exportedName)} = ${localExpression};`
  }))

  return `${transformed}\n${exportLines.join('\n')}`
}

export interface BundledJavaScript {
  code: string
  isModuleBundle: boolean
  entryPath: string
}

/**
 * Bundles a JS project for QuickJS.
 * - Single-file programs without `import`/`export` are returned verbatim so top-level declarations
 *   remain in QuickJS global scope (preserves old single-file Hafa Class checks).
 * - Multi-file or ESM programs are wrapped in per-module `Function` scopes; the bundle evaluates
 *   to the entry module's `exports` object (`__hafa_require__(entryPath)`), so checks can inspect
 *   the entry module's named and default exports without leaking unexported module locals.
 */
export function bundleJavaScriptProject(
  files: RuntimeFile[],
  entryPath: string,
  fallbackCode: string,
): BundledJavaScript {
  const jsFiles = files.filter((file) => !file.language || file.language === 'javascript' || /\.[cm]?js$/i.test(file.path))
  const { entryPath: safeEntry, files: staged } = stageProjectFiles(jsFiles, entryPath, fallbackCode)
  if (staged.length <= 1 && !/\bimport\b|\bexport\b/.test(fallbackCode)) {
    return { code: fallbackCode, isModuleBundle: false, entryPath: safeEntry }
  }

  const modulePaths = new Set(staged.map((file) => file.path))
  const modules = Object.fromEntries(staged.map((file) => [file.path, transformJavaScriptModule(file.path, file.content, modulePaths)]))
  const moduleObject = JSON.stringify(modules).replace(/</g, '\\u003c')

  const code = `(() => {
const __hafa_modules__ = ${moduleObject};
const __hafa_cache__ = Object.create(null);
function __hafa_require__(path) {
  if (__hafa_cache__[path]) return __hafa_cache__[path].exports;
  const source = __hafa_modules__[path];
  if (source === undefined) throw new Error("Cannot find module " + path);
  const module = { exports: Object.create(null) };
  __hafa_cache__[path] = module;
  const __hafa_exports__ = module.exports;
  const fn = new Function("__hafa_require__", "__hafa_exports__", "module", source + "\\nreturn module.exports;");
  module.exports = fn(__hafa_require__, __hafa_exports__, module);
  return module.exports;
}
return __hafa_require__(${JSON.stringify(safeEntry)});
})()`

  return { code, isModuleBundle: true, entryPath: safeEntry }
}
