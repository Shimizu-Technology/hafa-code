import {
  parse,
  type AnyNode,
  type ExportAllDeclaration,
  type ExportDefaultDeclaration,
  type ExportNamedDeclaration,
  type Identifier,
  type ImportDeclaration,
  type ImportExpression,
  type Literal,
  type Pattern,
  type Program,
} from 'acorn'
import type { RuntimeFile } from './protocol.js'
import {
  parentDirectory,
  stageProjectFiles,
  type BundledJavaScript,
  type JsAnalysis,
  type JsExportOrigin,
  type JsSyntaxError,
} from './project-files.js'

interface AcornSyntaxError extends SyntaxError {
  loc?: { line: number; column: number }
}

interface ImportCheckSpec {
  specifier: string
  imported: string // 'default' for default import, '*' for namespace import, or named export
  line: number
  column: number
}

interface ParsedModuleInfo {
  path: string
  content: string
  ast: Program
  hasEsmStatement: boolean
  topLevelNames: string[]
  directExports: string[]
  localImports: Map<string, { specifier: string; imported: string }>
  localExportAliases: Array<{ local: string; exported: string }>
  hasDirectDefault: boolean
  namedReExports: Array<{
    specifier: string
    imported: string
    exported: string
    line: number
    column: number
  }>
  wildcardReExports: Array<{
    specifier: string
    exportedNamespace: string | null
  }>
  staticImportChecks: ImportCheckSpec[]
}

type BindingOrigin = { originPath: string; originName: string } | 'ambiguous'

interface ResolvedExports {
  exportNames: string[]
  hasDefault: boolean
  bindings: Map<string, BindingOrigin>
  ambiguousNames: Set<string>
}

function isJavaScriptFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase()
  return lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')
}

function nodeLocation(
  node: { loc?: { start?: { line?: number; column?: number } | null } | null } | null | undefined,
): {
  line: number
  column: number
} {
  const line =
    typeof node?.loc?.start?.line === 'number' && node.loc.start.line > 0 ? node.loc.start.line : 1
  const column =
    typeof node?.loc?.start?.column === 'number' && node.loc.start.column >= 0
      ? node.loc.start.column + 1
      : 1
  return { line, column }
}

function parseAcornSyntaxError(filePath: string, error: unknown): JsSyntaxError {
  const err = error as AcornSyntaxError
  const line = typeof err?.loc?.line === 'number' && err.loc.line > 0 ? err.loc.line : 1
  const column = typeof err?.loc?.column === 'number' && err.loc.column >= 0 ? err.loc.column + 1 : 1
  const message = error instanceof Error ? error.message : String(error)
  return { path: filePath, line, column, message }
}

function findTopLevelAwait(node: unknown): { line: number; column: number } | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findTopLevelAwait(item)
      if (found) return found
    }
    return null
  }
  const astNode = node as Record<string, unknown>
  const type = astNode.type
  if (
    type === 'FunctionDeclaration' ||
    type === 'FunctionExpression' ||
    type === 'ArrowFunctionExpression' ||
    type === 'StaticBlock'
  ) {
    return null
  }
  if (type === 'AwaitExpression' || (type === 'ForOfStatement' && astNode.await === true)) {
    return nodeLocation(astNode as { loc?: { start?: { line?: number; column?: number } } })
  }
  for (const key of Object.keys(astNode)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') {
      continue
    }
    const child = astNode[key]
    if (child && typeof child === 'object') {
      const found = findTopLevelAwait(child)
      if (found) return found
    }
  }
  return null
}

function findUnsupportedFeatureError(
  filePath: string,
  content: string,
  ast: Program,
  isModule: boolean,
): JsSyntaxError | undefined {
  // Plain single-file scripts natively support hashbangs in QuickJS; only wrapped modules cannot.
  if (isModule && content.startsWith('#!')) {
    return {
      path: filePath,
      line: 1,
      column: 1,
      message: 'Hashbang (#!) lines are not supported in browser JavaScript modules.',
    }
  }
  const tla = findTopLevelAwait(ast.body)
  if (tla) {
    return {
      path: filePath,
      line: tla.line,
      column: tla.column,
      message:
        'Top-level await is not supported in browser JavaScript modules. Wrap it in an async function instead.',
    }
  }
  return undefined
}

function normalizeRelativeSegments(fromPath: string, specifier: string): string {
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    return specifier
  }
  const basePath = specifier.startsWith('/') ? '' : parentDirectory(fromPath)
  let cleanSpec = specifier
  while (cleanSpec.startsWith('/')) {
    cleanSpec = cleanSpec.slice(1)
  }
  const combined = basePath ? `${basePath}/${cleanSpec}` : cleanSpec
  const normalized: string[] = []
  for (const segment of combined.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (normalized.length === 0) return specifier
      normalized.pop()
    } else {
      normalized.push(segment)
    }
  }
  return normalized.join('/')
}

function resolveModuleSpecifier(
  fromPath: string,
  specifier: string,
  modulePaths: ReadonlySet<string>,
): string {
  const normalized = normalizeRelativeSegments(fromPath, specifier)
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    return normalized
  }
  if (modulePaths.has(normalized)) return normalized

  const candidates = [
    `${normalized}.js`,
    `${normalized}.mjs`,
    `${normalized}.cjs`,
    `${normalized}/index.js`,
  ]
  for (const candidate of candidates) {
    if (modulePaths.has(candidate)) return candidate
  }
  return normalized
}

function computeRelativeFromEntry(entryPath: string, targetPath: string): string {
  const fromParts = parentDirectory(entryPath).split('/').filter(Boolean)
  const toParts = targetPath.split('/').filter(Boolean)

  let common = 0
  while (
    common < fromParts.length &&
    common < toParts.length - 1 &&
    fromParts[common] === toParts[common]
  ) {
    common += 1
  }

  const upCount = fromParts.length - common
  const rest = toParts.slice(common)
  if (upCount === 0) {
    return `./${rest.join('/')}`
  }
  return `${'../'.repeat(upCount)}${rest.join('/')}`
}

function collectPatternNames(pattern: Pattern | null | undefined, out: string[]): void {
  if (!pattern) return
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name)
      break
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          collectPatternNames(prop.argument, out)
        } else {
          collectPatternNames(prop.value, out)
        }
      }
      break
    case 'ArrayPattern':
      for (const elem of pattern.elements) {
        collectPatternNames(elem, out)
      }
      break
    case 'RestElement':
      collectPatternNames(pattern.argument, out)
      break
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, out)
      break
    default:
      break
  }
}

function getExportKeyName(node: Identifier | Literal): string {
  if (node.type === 'Identifier') return node.name
  return String(node.value ?? '')
}

function dedupePreserveOrder(names: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const name of names) {
    if (!seen.has(name)) {
      seen.add(name)
      out.push(name)
    }
  }
  return out
}

function inspectProgram(filePath: string, content: string, ast: Program): ParsedModuleInfo {
  const topLevelNames: string[] = []
  const directExports: string[] = []
  const localImports = new Map<string, { specifier: string; imported: string }>()
  const localExportAliases: Array<{ local: string; exported: string }> = []
  const namedReExports: ParsedModuleInfo['namedReExports'] = []
  const wildcardReExports: ParsedModuleInfo['wildcardReExports'] = []
  const staticImportChecks: ImportCheckSpec[] = []
  let hasEsmStatement = false
  let hasDirectDefault = false

  for (const stmt of ast.body) {
    switch (stmt.type) {
      case 'VariableDeclaration':
        for (const decl of stmt.declarations) {
          collectPatternNames(decl.id, topLevelNames)
        }
        break
      case 'FunctionDeclaration':
        if (stmt.id) topLevelNames.push(stmt.id.name)
        break
      case 'ClassDeclaration':
        if (stmt.id) topLevelNames.push(stmt.id.name)
        break
      case 'ImportDeclaration': {
        hasEsmStatement = true
        const specifier = String(stmt.source.value ?? '')
        for (const spec of stmt.specifiers) {
          const loc = nodeLocation(spec)
          if (spec.type === 'ImportDefaultSpecifier') {
            localImports.set(spec.local.name, { specifier, imported: 'default' })
            staticImportChecks.push({
              specifier,
              imported: 'default',
              line: loc.line,
              column: loc.column,
            })
          } else if (spec.type === 'ImportSpecifier') {
            const imported = getExportKeyName(spec.imported)
            localImports.set(spec.local.name, { specifier, imported })
            staticImportChecks.push({
              specifier,
              imported,
              line: loc.line,
              column: loc.column,
            })
          }
        }
        break
      }
      case 'ExportNamedDeclaration':
        hasEsmStatement = true
        if (stmt.declaration) {
          const declNames: string[] = []
          if (stmt.declaration.type === 'VariableDeclaration') {
            for (const decl of stmt.declaration.declarations) {
              collectPatternNames(decl.id, declNames)
            }
          } else if (stmt.declaration.id) {
            declNames.push(stmt.declaration.id.name)
          }
          topLevelNames.push(...declNames)
          directExports.push(...declNames)
        } else if (stmt.source) {
          const specifier = String(stmt.source.value ?? '')
          for (const spec of stmt.specifiers) {
            const imported = getExportKeyName(spec.local)
            const exported = getExportKeyName(spec.exported)
            const loc = nodeLocation(spec)
            namedReExports.push({
              specifier,
              imported,
              exported,
              line: loc.line,
              column: loc.column,
            })
            staticImportChecks.push({
              specifier,
              imported,
              line: loc.line,
              column: loc.column,
            })
          }
        } else {
          for (const spec of stmt.specifiers) {
            const local = getExportKeyName(spec.local)
            const exported = getExportKeyName(spec.exported)
            localExportAliases.push({ local, exported })
            if (exported === 'default') {
              hasDirectDefault = true
            } else {
              directExports.push(exported)
            }
          }
        }
        break
      case 'ExportDefaultDeclaration':
        hasEsmStatement = true
        hasDirectDefault = true
        if (
          (stmt.declaration.type === 'FunctionDeclaration' ||
            stmt.declaration.type === 'ClassDeclaration') &&
          stmt.declaration.id
        ) {
          topLevelNames.push(stmt.declaration.id.name)
        }
        break
      case 'ExportAllDeclaration':
        hasEsmStatement = true
        wildcardReExports.push({
          specifier: String(stmt.source.value ?? ''),
          exportedNamespace: stmt.exported ? getExportKeyName(stmt.exported) : null,
        })
        break
      default:
        break
    }
  }

  return {
    path: filePath,
    content,
    ast,
    hasEsmStatement,
    topLevelNames: dedupePreserveOrder(topLevelNames),
    directExports: dedupePreserveOrder(directExports),
    localImports,
    localExportAliases,
    hasDirectDefault,
    namedReExports,
    wildcardReExports,
    staticImportChecks,
  }
}

function sameOrigin(a: BindingOrigin, b: BindingOrigin): boolean {
  if (a === 'ambiguous' || b === 'ambiguous') return false
  return a.originPath === b.originPath && a.originName === b.originName
}

function resolveModuleExportsInner(
  filePath: string,
  parsedMap: ReadonlyMap<string, ParsedModuleInfo>,
  modulePaths: ReadonlySet<string>,
  memo: Map<string, ResolvedExports>,
  visiting: Set<string>,
): { result: ResolvedExports; hitCycle: boolean } {
  const cached = memo.get(filePath)
  if (cached) {
    return { result: cached, hitCycle: false }
  }
  if (visiting.has(filePath)) {
    return {
      result: {
        exportNames: [],
        hasDefault: false,
        bindings: new Map(),
        ambiguousNames: new Set(),
      },
      hitCycle: true,
    }
  }
  const info = parsedMap.get(filePath)
  if (!info) {
    return {
      result: {
        exportNames: [],
        hasDefault: false,
        bindings: new Map(),
        ambiguousNames: new Set(),
      },
      hitCycle: false,
    }
  }

  visiting.add(filePath)
  const directBindings = new Map<string, BindingOrigin>()
  const orderedNames: string[] = []
  let hasDefault = info.hasDirectDefault
  let hitCycle = false

  const addDirect = (name: string, origin: BindingOrigin) => {
    if (!directBindings.has(name)) {
      directBindings.set(name, origin)
      orderedNames.push(name)
    }
  }

  // 1. Direct declarations & local `export { local as exported }`
  const aliasMap = new Map<string, string>()
  for (const alias of info.localExportAliases) {
    aliasMap.set(alias.exported, alias.local)
  }
  for (const name of info.directExports) {
    const localName = aliasMap.get(name) ?? name
    const imp = info.localImports.get(localName)
    if (imp) {
      const targetPath = resolveModuleSpecifier(filePath, imp.specifier, modulePaths)
      const target = resolveModuleExportsInner(targetPath, parsedMap, modulePaths, memo, visiting)
      if (target.hitCycle) hitCycle = true
      const targetOrigin =
        imp.imported === 'default'
          ? { originPath: targetPath, originName: 'default' }
          : target.result.bindings.get(imp.imported) ?? {
              originPath: targetPath,
              originName: imp.imported,
            }
      addDirect(name, targetOrigin)
    } else {
      addDirect(name, { originPath: filePath, originName: localName })
    }
  }

  // 2. Named re-exports (`export { a as b } from './mod.js'`)
  for (const reExport of info.namedReExports) {
    if (reExport.exported === 'default') {
      hasDefault = true
      continue
    }
    const targetPath = resolveModuleSpecifier(filePath, reExport.specifier, modulePaths)
    const target = resolveModuleExportsInner(targetPath, parsedMap, modulePaths, memo, visiting)
    if (target.hitCycle) hitCycle = true
    const targetOrigin =
      reExport.imported === 'default'
        ? { originPath: targetPath, originName: 'default' }
        : target.result.bindings.get(reExport.imported) ?? {
            originPath: targetPath,
            originName: reExport.imported,
          }
    addDirect(reExport.exported, targetOrigin)
  }

  // 3. Namespace re-exports (`export * as ns from './mod.js'`)
  for (const wild of info.wildcardReExports) {
    if (wild.exportedNamespace) {
      if (wild.exportedNamespace === 'default') {
        hasDefault = true
      } else {
        addDirect(wild.exportedNamespace, {
          originPath: filePath,
          originName: wild.exportedNamespace,
        })
      }
    }
  }

  // 4. Wildcard re-exports (`export * from './mod.js'`) with ambiguity detection (ES spec).
  const starBindings = new Map<string, BindingOrigin>()
  const starOrder: string[] = []
  for (const wild of info.wildcardReExports) {
    if (wild.exportedNamespace) continue
    const targetPath = resolveModuleSpecifier(filePath, wild.specifier, modulePaths)
    const target = resolveModuleExportsInner(targetPath, parsedMap, modulePaths, memo, visiting)
    if (target.hitCycle) hitCycle = true

    for (const [expName, expOrigin] of target.result.bindings.entries()) {
      if (expName === 'default') continue
      // Direct/named exports always shadow `export *`.
      if (directBindings.has(expName)) continue

      const existing = starBindings.get(expName)
      if (existing === undefined) {
        starBindings.set(expName, expOrigin)
        starOrder.push(expName)
      } else if (existing === 'ambiguous' || expOrigin === 'ambiguous') {
        starBindings.set(expName, 'ambiguous')
      } else if (!sameOrigin(existing, expOrigin)) {
        // Two different bindings exported under the same name -> ambiguous (excluded).
        starBindings.set(expName, 'ambiguous')
      }
      // If `sameOrigin(existing, expOrigin)` -> valid diamond re-export; keep existing binding.
    }
  }

  visiting.delete(filePath)

  const bindings = new Map<string, BindingOrigin>(directBindings)
  const ambiguousNames = new Set<string>()
  const finalNames: string[] = [...orderedNames]

  for (const name of starOrder) {
    const origin = starBindings.get(name)!
    bindings.set(name, origin)
    if (origin === 'ambiguous') {
      ambiguousNames.add(name)
    } else {
      finalNames.push(name)
    }
  }

  const result: ResolvedExports = {
    exportNames: dedupePreserveOrder(finalNames),
    hasDefault,
    bindings,
    ambiguousNames,
  }
  if (!hitCycle || visiting.size === 0) {
    memo.set(filePath, result)
  }
  return { result, hitCycle }
}

function resolveModuleExports(
  filePath: string,
  parsedMap: ReadonlyMap<string, ParsedModuleInfo>,
  modulePaths: ReadonlySet<string>,
  memo: Map<string, ResolvedExports>,
): ResolvedExports {
  return resolveModuleExportsInner(filePath, parsedMap, modulePaths, memo, new Set()).result
}

/**
 * Validates static named imports, default imports, and named re-exports against existing
 * target modules in `parsedMap`. Missing files are left to runtime `__hafa_require__` so
 * missing-module errors report at the learner's import line.
 */
function validateModuleLinks(
  orderedFiles: readonly RuntimeFile[],
  parsedMap: ReadonlyMap<string, ParsedModuleInfo>,
  modulePaths: ReadonlySet<string>,
  exportMemo: Map<string, ResolvedExports>,
): JsSyntaxError | undefined {
  for (const file of orderedFiles) {
    const info = parsedMap.get(file.path)
    if (!info) continue
    for (const check of info.staticImportChecks) {
      const targetPath = resolveModuleSpecifier(file.path, check.specifier, modulePaths)
      if (!parsedMap.has(targetPath)) continue
      const targetExports = resolveModuleExports(targetPath, parsedMap, modulePaths, exportMemo)
      if (check.imported === 'default') {
        if (!targetExports.hasDefault) {
          return {
            path: file.path,
            line: check.line,
            column: check.column,
            message: `The requested module '${check.specifier}' does not provide an export named 'default'`,
          }
        }
      } else {
        const binding = targetExports.bindings.get(check.imported)
        if (!binding) {
          return {
            path: file.path,
            line: check.line,
            column: check.column,
            message: `The requested module '${check.specifier}' does not provide an export named '${check.imported}'`,
          }
        }
        if (binding === 'ambiguous') {
          return {
            path: file.path,
            line: check.line,
            column: check.column,
            message: `The requested module '${check.specifier}' contains conflicting star exports for name '${check.imported}'`,
          }
        }
      }
    }
  }
  return undefined
}

function collectJsFiles(files: readonly RuntimeFile[], entryPath: string): {
  safeEntry: string
  jsFiles: RuntimeFile[]
} {
  const staged = stageProjectFiles(files, entryPath)
  const jsFiles = staged.files.filter(
    (file) => file.path === staged.entryPath || isJavaScriptFilePath(file.path),
  )
  return { safeEntry: staged.entryPath, jsFiles }
}

/**
 * Parses and analyzes a JavaScript project with `acorn` (no regular expressions over program text).
 * Returns module mode, top-level entry bindings, resolved entry exports, non-entry export origins,
 * and syntax error coordinates when parsing or static module linking fails.
 */
export function analyzeJavaScriptProject(
  files: readonly RuntimeFile[],
  entryPath: string,
): JsAnalysis {
  const { safeEntry, jsFiles } = collectJsFiles(files, entryPath)
  const modulePaths = new Set(jsFiles.map((file) => file.path))
  const entryFile = jsFiles.find((file) => file.path === safeEntry)!

  // Single-file fast path: try module first, fall back to script for legacy non-strict code.
  if (jsFiles.length === 1) {
    let ast: Program | null = null
    let syntaxError: JsSyntaxError | undefined

    try {
      ast = parse(entryFile.content, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        locations: true,
        allowHashBang: true,
      })
    } catch (moduleError) {
      try {
        ast = parse(entryFile.content, {
          ecmaVersion: 'latest',
          sourceType: 'script',
          locations: true,
          allowHashBang: true,
        })
      } catch (scriptError) {
        syntaxError = parseAcornSyntaxError(safeEntry, scriptError ?? moduleError)
      }
    }

    if (!ast) {
      return {
        moduleProgram: false,
        syntaxError,
        entry: {
          path: safeEntry,
          topLevelNames: [],
          exportNames: [],
          hasDefault: false,
        },
        exportOrigins: Object.create(null) as Record<string, JsExportOrigin[]>,
      }
    }

    const info = inspectProgram(safeEntry, entryFile.content, ast)
    const unsupportedError = findUnsupportedFeatureError(
      safeEntry,
      entryFile.content,
      ast,
      info.hasEsmStatement,
    )
    if (!info.hasEsmStatement) {
      return {
        moduleProgram: false,
        ...(unsupportedError ? { syntaxError: unsupportedError } : {}),
        entry: {
          path: safeEntry,
          topLevelNames: info.topLevelNames,
          exportNames: [],
          hasDefault: false,
        },
        exportOrigins: Object.create(null) as Record<string, JsExportOrigin[]>,
      }
    }

    const parsedMap = new Map<string, ParsedModuleInfo>([[safeEntry, info]])
    const exportMemo = new Map<string, ResolvedExports>()
    const resolvedEntry = resolveModuleExports(safeEntry, parsedMap, modulePaths, exportMemo)
    const linkError = unsupportedError ?? validateModuleLinks([entryFile], parsedMap, modulePaths, exportMemo)
    return {
      moduleProgram: true,
      ...(linkError ? { syntaxError: linkError } : {}),
      entry: {
        path: safeEntry,
        topLevelNames: info.topLevelNames,
        exportNames: resolvedEntry.exportNames,
        hasDefault: resolvedEntry.hasDefault,
      },
      exportOrigins: Object.create(null) as Record<string, JsExportOrigin[]>,
    }
  }

  // Multi-file project: always a module program; parse entry first so entry errors surface first.
  const orderedFiles = [entryFile, ...jsFiles.filter((file) => file.path !== safeEntry)]
  const parsedMap = new Map<string, ParsedModuleInfo>()
  let firstSyntaxError: JsSyntaxError | undefined

  for (const file of orderedFiles) {
    try {
      const ast = parse(file.content, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        locations: true,
        allowHashBang: true,
      })
      const unsupportedError = findUnsupportedFeatureError(file.path, file.content, ast, true)
      if (unsupportedError && !firstSyntaxError) {
        firstSyntaxError = unsupportedError
      }
      parsedMap.set(file.path, inspectProgram(file.path, file.content, ast))
    } catch (error) {
      if (!firstSyntaxError) {
        firstSyntaxError = parseAcornSyntaxError(file.path, error)
      }
    }
  }

  const exportMemo = new Map<string, ResolvedExports>()
  if (!firstSyntaxError) {
    firstSyntaxError = validateModuleLinks(orderedFiles, parsedMap, modulePaths, exportMemo)
  }

  const entryInfo = parsedMap.get(safeEntry)
  const entryResolved = entryInfo
    ? resolveModuleExports(safeEntry, parsedMap, modulePaths, exportMemo)
    : { exportNames: [], hasDefault: false, bindings: new Map(), ambiguousNames: new Set() }

  const exportOrigins: Record<string, JsExportOrigin[]> = Object.create(null)
  for (const file of jsFiles) {
    if (file.path === safeEntry) continue
    if (!parsedMap.has(file.path)) continue
    const resolved = resolveModuleExports(file.path, parsedMap, modulePaths, exportMemo)
    const relativeFromEntry = computeRelativeFromEntry(safeEntry, file.path)
    for (const exportName of resolved.exportNames) {
      const list = Object.hasOwn(exportOrigins, exportName)
        ? exportOrigins[exportName]
        : (exportOrigins[exportName] = [])
      if (!list.some((item) => item.path === file.path)) {
        list.push({ path: file.path, relativeFromEntry })
      }
    }
  }

  return {
    moduleProgram: true,
    ...(firstSyntaxError ? { syntaxError: firstSyntaxError } : {}),
    entry: {
      path: safeEntry,
      topLevelNames: entryInfo?.topLevelNames ?? [],
      exportNames: entryResolved.exportNames,
      hasDefault: entryResolved.hasDefault,
    },
    exportOrigins,
  }
}

// ─── AST-based module transformer (zero regexes over program text) ───────────

interface TextEdit {
  start: number
  end: number
  replacement: string
}

interface LiveImportBinding {
  tempVar: string
  prop: string
}

function countChar(text: string, target: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === target) count += 1
  }
  return count
}

function preserveLines(originalSlice: string, replacement: string): string {
  const originalLines = countChar(originalSlice, '\n')
  const replacementLines = countChar(replacement, '\n')
  if (originalLines > replacementLines) {
    return `${replacement}${'\n'.repeat(originalLines - replacementLines)}`
  }
  return replacement
}

function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return source
  // Apply from end to start; if an insertion shares a boundary with a range ending there,
  // sort higher `end` first so zero-length trailing insertions (like `;`) run first.
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end)
  let output = source
  for (const edit of sorted) {
    const originalSlice = source.slice(edit.start, edit.end)
    const padded = preserveLines(originalSlice, edit.replacement)
    output = output.slice(0, edit.start) + padded + output.slice(edit.end)
  }
  return output
}

function collectImportExpressions(node: unknown, out: ImportExpression[]): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) {
      collectImportExpressions(item, out)
    }
    return
  }
  const astNode = node as Record<string, unknown>
  if (astNode.type === 'ImportExpression') {
    out.push(astNode as unknown as ImportExpression)
  }
  for (const key of Object.keys(astNode)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') {
      continue
    }
    const child = astNode[key]
    if (child && typeof child === 'object') {
      collectImportExpressions(child, out)
    }
  }
}

function collectVarDeclsInFunction(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) collectVarDeclsInFunction(item, out)
    return
  }
  const astNode = node as Record<string, unknown>
  const type = astNode.type
  if (
    type === 'FunctionDeclaration' ||
    type === 'FunctionExpression' ||
    type === 'ArrowFunctionExpression' ||
    type === 'StaticBlock'
  ) {
    return
  }
  if (type === 'VariableDeclaration' && astNode.kind === 'var') {
    const decls = astNode.declarations as Array<{ id: Pattern }>
    const names: string[] = []
    for (const decl of decls) collectPatternNames(decl.id, names)
    for (const name of names) out.add(name)
    return
  }
  for (const key of Object.keys(astNode)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') {
      continue
    }
    const child = astNode[key]
    if (child && typeof child === 'object') {
      collectVarDeclsInFunction(child, out)
    }
  }
}

function collectBlockLexicalDecls(statements: readonly unknown[], out: Set<string>): void {
  for (const raw of statements) {
    if (!raw || typeof raw !== 'object') continue
    const stmt = raw as Record<string, unknown>
    if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
      const decls = stmt.declarations as Array<{ id: Pattern }>
      const names: string[] = []
      for (const decl of decls) collectPatternNames(decl.id, names)
      for (const name of names) out.add(name)
    } else if (
      (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') &&
      stmt.id &&
      typeof stmt.id === 'object'
    ) {
      const id = stmt.id as { name?: string }
      if (id.name) out.add(id.name)
    }
  }
}

/**
 * Walks the module AST to rewrite:
 * - all non-shadowed references to imported live bindings (with ES-spec parameter-initializer
 *   and class-expression scoping), and
 * - `import.meta` MetaProperty nodes to `__hafa_meta__`.
 */
function collectModuleBodyRewriteEdits(
  ast: Program,
  importedBindings: ReadonlyMap<string, LiveImportBinding>,
  edits: TextEdit[],
): void {
  const scopeStack: Set<string>[] = []

  const isShadowed = (name: string): boolean => {
    for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
      if (scopeStack[i].has(name)) return true
    }
    return false
  }

  const lookupBinding = (name: string): LiveImportBinding | undefined => {
    if (importedBindings.size === 0 || isShadowed(name)) return undefined
    return importedBindings.get(name)
  }

  const bindingReadExpr = (binding: LiveImportBinding): string =>
    `${binding.tempVar}[${JSON.stringify(binding.prop)}]`

  const bindingCalleeExpr = (binding: LiveImportBinding): string =>
    `__hafa_get__(${binding.tempVar}, ${JSON.stringify(binding.prop)})`

  const visitPattern = (node: unknown, mode: 'binding' | 'assign'): void => {
    if (!node || typeof node !== 'object') return
    const p = node as Record<string, unknown>
    switch (p.type) {
      case 'Identifier':
        if (mode === 'assign') {
          const binding = lookupBinding(String(p.name))
          if (binding) {
            edits.push({
              start: p.start as number,
              end: p.end as number,
              replacement: bindingReadExpr(binding),
            })
          }
        }
        break
      case 'ObjectPattern': {
        const props = p.properties as Array<Record<string, unknown>>
        for (const prop of props) {
          if (prop.type === 'RestElement') {
            visitPattern(prop.argument, mode)
            continue
          }
          if (prop.computed) {
            visitExpr(prop.key, false)
          }
          if (mode === 'assign' && prop.shorthand === true) {
            const keyNode = prop.key as Record<string, unknown>
            const valNode = prop.value as Record<string, unknown>
            if (valNode.type === 'Identifier') {
              const binding = lookupBinding(String(valNode.name))
              if (binding) {
                edits.push({
                  start: prop.start as number,
                  end: prop.end as number,
                  replacement: `${String(keyNode.name)}: ${bindingReadExpr(binding)}`,
                })
              }
              continue
            }
            if (valNode.type === 'AssignmentPattern') {
              const leftNode = valNode.left as Record<string, unknown>
              if (leftNode.type === 'Identifier') {
                const binding = lookupBinding(String(leftNode.name))
                if (binding) {
                  edits.push({
                    start: leftNode.start as number,
                    end: leftNode.end as number,
                    replacement: `${String(keyNode.name)}: ${bindingReadExpr(binding)}`,
                  })
                }
              } else {
                visitPattern(valNode.left, 'assign')
              }
              visitExpr(valNode.right, false)
              continue
            }
          }
          visitPattern(prop.value, mode)
        }
        break
      }
      case 'ArrayPattern': {
        const elems = p.elements as Array<unknown>
        for (const elem of elems) {
          if (elem) visitPattern(elem, mode)
        }
        break
      }
      case 'RestElement':
        visitPattern(p.argument, mode)
        break
      case 'AssignmentPattern':
        visitPattern(p.left, mode)
        visitExpr(p.right, false)
        break
      case 'MemberExpression':
        visitExpr(p, false)
        break
      default:
        break
    }
  }

  const visitFunction = (fn: Record<string, unknown>): void => {
    // Parameter-initializer scope contains the function-expression name and parameter names,
    // NOT body `var`/`let`/`const` declarations (per ES spec: `function f(a = x) { var x = 99 }`).
    const paramScope = new Set<string>()
    if (fn.type === 'FunctionExpression' && fn.id && typeof fn.id === 'object') {
      const idName = (fn.id as { name?: string }).name
      if (idName) paramScope.add(idName)
    }
    const params = fn.params as Pattern[]
    const paramNames: string[] = []
    for (const param of params) collectPatternNames(param, paramNames)
    for (const name of paramNames) paramScope.add(name)

    scopeStack.push(paramScope)
    for (const param of params) {
      visitPattern(param, 'binding')
    }

    const body = fn.body as Record<string, unknown>
    if (body.type === 'BlockStatement') {
      const bodyScope = new Set<string>()
      collectVarDeclsInFunction(body.body, bodyScope)
      collectBlockLexicalDecls(body.body as unknown[], bodyScope)
      scopeStack.push(bodyScope)
      for (const stmt of body.body as unknown[]) {
        visitStmt(stmt)
      }
      scopeStack.pop()
    } else {
      visitExpr(body, false)
    }
    scopeStack.pop()
  }

  const visitClass = (cls: Record<string, unknown>): void => {
    // Introduce the class-expression name BEFORE visiting `superClass` so
    // `const C = class Base extends Base {}` preserves TDZ ReferenceError instead of
    // resolving `extends Base` to an outer import.
    let pushed = false
    if (cls.type === 'ClassExpression' && cls.id && typeof cls.id === 'object') {
      const idName = (cls.id as { name?: string }).name
      if (idName) {
        scopeStack.push(new Set([idName]))
        pushed = true
      }
    }
    if (cls.superClass) {
      visitExpr(cls.superClass, false)
    }
    const body = cls.body as { body?: Array<Record<string, unknown>> } | undefined
    for (const member of body?.body ?? []) {
      if (member.type === 'StaticBlock') {
        const scope = new Set<string>()
        collectVarDeclsInFunction(member.body, scope)
        collectBlockLexicalDecls(member.body as unknown[], scope)
        scopeStack.push(scope)
        for (const stmt of member.body as unknown[]) visitStmt(stmt)
        scopeStack.pop()
        continue
      }
      if (member.computed && member.key) {
        visitExpr(member.key, false)
      }
      if (member.value) {
        visitExpr(member.value, false)
      }
    }
    if (pushed) scopeStack.pop()
  }

  const visitExpr = (node: unknown, asCallee: boolean): void => {
    if (!node || typeof node !== 'object') return
    const expr = node as Record<string, unknown>
    switch (expr.type) {
      case 'Identifier': {
        const binding = lookupBinding(String(expr.name))
        if (binding) {
          edits.push({
            start: expr.start as number,
            end: expr.end as number,
            replacement: asCallee ? bindingCalleeExpr(binding) : bindingReadExpr(binding),
          })
        }
        break
      }
      case 'MetaProperty': {
        const meta = expr.meta as { name?: string } | undefined
        const prop = expr.property as { name?: string } | undefined
        if (meta?.name === 'import' && prop?.name === 'meta') {
          edits.push({
            start: expr.start as number,
            end: expr.end as number,
            replacement: '__hafa_meta__',
          })
        }
        break
      }
      case 'ParenthesizedExpression':
        visitExpr(expr.expression, asCallee)
        break
      case 'CallExpression':
        visitExpr(expr.callee, true)
        for (const arg of expr.arguments as unknown[]) visitExpr(arg, false)
        break
      case 'NewExpression':
        visitExpr(expr.callee, false)
        for (const arg of expr.arguments as unknown[]) visitExpr(arg, false)
        break
      case 'TaggedTemplateExpression':
        visitExpr(expr.tag, true)
        visitExpr(expr.quasi, false)
        break
      case 'MemberExpression':
        visitExpr(expr.object, false)
        if (expr.computed) visitExpr(expr.property, false)
        break
      case 'ChainExpression':
        visitExpr(expr.expression, false)
        break
      case 'ObjectExpression': {
        for (const prop of expr.properties as Array<Record<string, unknown>>) {
          if (prop.type === 'SpreadElement') {
            visitExpr(prop.argument, false)
            continue
          }
          if (prop.shorthand === true) {
            const keyNode = prop.key as Record<string, unknown>
            const valNode = prop.value as Record<string, unknown>
            if (keyNode.type === 'Identifier' && valNode.type === 'Identifier') {
              const binding = lookupBinding(String(valNode.name))
              if (binding) {
                edits.push({
                  start: prop.start as number,
                  end: prop.end as number,
                  replacement: `${String(keyNode.name)}: ${bindingReadExpr(binding)}`,
                })
              }
              continue
            }
          }
          if (prop.computed) visitExpr(prop.key, false)
          visitExpr(prop.value, false)
        }
        break
      }
      case 'ArrayExpression':
        for (const elem of expr.elements as unknown[]) {
          if (elem) visitExpr(elem, false)
        }
        break
      case 'SpreadElement':
        visitExpr(expr.argument, false)
        break
      case 'AssignmentExpression':
        visitPattern(expr.left, 'assign')
        visitExpr(expr.right, false)
        break
      case 'UpdateExpression':
        visitExpr(expr.argument, false)
        break
      case 'UnaryExpression':
      case 'AwaitExpression':
      case 'YieldExpression':
        if (expr.argument) visitExpr(expr.argument, false)
        break
      case 'BinaryExpression':
      case 'LogicalExpression':
        visitExpr(expr.left, false)
        visitExpr(expr.right, false)
        break
      case 'ConditionalExpression':
        visitExpr(expr.test, false)
        visitExpr(expr.consequent, false)
        visitExpr(expr.alternate, false)
        break
      case 'SequenceExpression':
        for (const sub of expr.expressions as unknown[]) visitExpr(sub, false)
        break
      case 'TemplateLiteral':
        for (const sub of expr.expressions as unknown[]) visitExpr(sub, false)
        break
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        visitFunction(expr)
        break
      case 'ClassExpression':
        visitClass(expr)
        break
      case 'ImportExpression':
        visitExpr(expr.source, false)
        break
      case 'Literal':
      case 'ThisExpression':
      case 'Super':
      case 'PrivateIdentifier':
        break
      default:
        break
    }
  }

  const visitStmt = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    const stmt = node as Record<string, unknown>
    switch (stmt.type) {
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'EmptyStatement':
      case 'DebuggerStatement':
      case 'BreakStatement':
      case 'ContinueStatement':
        break
      case 'ExportNamedDeclaration':
        if (stmt.declaration) visitStmt(stmt.declaration)
        break
      case 'ExportDefaultDeclaration': {
        const decl = stmt.declaration as Record<string, unknown>
        if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
          visitStmt(decl)
        } else {
          visitExpr(decl, false)
        }
        break
      }
      case 'VariableDeclaration':
        for (const decl of stmt.declarations as Array<Record<string, unknown>>) {
          visitPattern(decl.id, 'binding')
          if (decl.init) visitExpr(decl.init, false)
        }
        break
      case 'FunctionDeclaration':
        visitFunction(stmt)
        break
      case 'ClassDeclaration':
        visitClass(stmt)
        break
      case 'BlockStatement': {
        const scope = new Set<string>()
        collectBlockLexicalDecls(stmt.body as unknown[], scope)
        scopeStack.push(scope)
        for (const inner of stmt.body as unknown[]) visitStmt(inner)
        scopeStack.pop()
        break
      }
      case 'ExpressionStatement':
        visitExpr(stmt.expression, false)
        break
      case 'ReturnStatement':
      case 'ThrowStatement':
        if (stmt.argument) visitExpr(stmt.argument, false)
        break
      case 'IfStatement':
        visitExpr(stmt.test, false)
        visitStmt(stmt.consequent)
        if (stmt.alternate) visitStmt(stmt.alternate)
        break
      case 'SwitchStatement': {
        visitExpr(stmt.discriminant, false)
        const scope = new Set<string>()
        const cases = stmt.cases as Array<Record<string, unknown>>
        for (const c of cases) {
          collectBlockLexicalDecls(c.consequent as unknown[], scope)
        }
        scopeStack.push(scope)
        for (const c of cases) {
          if (c.test) visitExpr(c.test, false)
          for (const inner of c.consequent as unknown[]) visitStmt(inner)
        }
        scopeStack.pop()
        break
      }
      case 'WhileStatement':
      case 'DoWhileStatement':
        visitExpr(stmt.test, false)
        visitStmt(stmt.body)
        break
      case 'ForStatement': {
        const scope = new Set<string>()
        const init = stmt.init as Record<string, unknown> | null
        if (init && init.type === 'VariableDeclaration' && init.kind !== 'var') {
          collectBlockLexicalDecls([init], scope)
        }
        scopeStack.push(scope)
        if (init) {
          if (init.type === 'VariableDeclaration') visitStmt(init)
          else visitExpr(init, false)
        }
        if (stmt.test) visitExpr(stmt.test, false)
        if (stmt.update) visitExpr(stmt.update, false)
        visitStmt(stmt.body)
        scopeStack.pop()
        break
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        const scope = new Set<string>()
        const left = stmt.left as Record<string, unknown>
        if (left.type === 'VariableDeclaration' && left.kind !== 'var') {
          collectBlockLexicalDecls([left], scope)
        }
        scopeStack.push(scope)
        if (left.type === 'VariableDeclaration') visitStmt(left)
        else visitPattern(left, 'assign')
        visitExpr(stmt.right, false)
        visitStmt(stmt.body)
        scopeStack.pop()
        break
      }
      case 'TryStatement': {
        visitStmt(stmt.block)
        const handler = stmt.handler as Record<string, unknown> | null
        if (handler) {
          const scope = new Set<string>()
          if (handler.param) {
            const names: string[] = []
            collectPatternNames(handler.param as Pattern, names)
            for (const name of names) scope.add(name)
          }
          scopeStack.push(scope)
          if (handler.param) visitPattern(handler.param, 'binding')
          visitStmt(handler.body)
          scopeStack.pop()
        }
        if (stmt.finalizer) visitStmt(stmt.finalizer)
        break
      }
      case 'LabeledStatement':
        visitStmt(stmt.body)
        break
      case 'WithStatement':
        visitExpr(stmt.object, false)
        visitStmt(stmt.body)
        break
      default:
        break
    }
  }

  for (const stmt of ast.body) {
    visitStmt(stmt)
  }
}

function formatLiveExportLine(exportedName: string, localExpr: string): string {
  return `Object.defineProperty(__hafa_exports__, ${JSON.stringify(exportedName)}, { enumerable: true, configurable: true, get: function() { return ${localExpr}; } });`
}

function transformModuleSource(
  filePath: string,
  source: string,
  modulePaths: ReadonlySet<string>,
  ambiguousNames: ReadonlySet<string>,
): string {
  const ast = parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    allowHashBang: true,
    preserveParens: true,
  })

  const edits: TextEdit[] = []
  // Prefix order on line 1 (zero newlines added so original line numbers remain exact):
  // 1. Local export getter registrations (available immediately for cyclic dependencies).
  // 2. Hoisted static imports & re-export requires (in source order).
  // 3. Re-export getters referencing hoisted imports & wildcard `export *` loops.
  const hoistedLocalExports: string[] = []
  const hoistedDependencyInits: string[] = []
  const hoistedPostImportExports: string[] = []
  const hoistedStarExports: string[] = []
  const counter = { next: 0 }
  const importedBindings = new Map<string, LiveImportBinding>()

  // First pass: register all static import binding names (so local `export { imported }`
  // specifiers anywhere in the module resolve cleanly), without emitting requires yet.
  const importTempVars = new Map<ImportDeclaration, string>()
  for (const stmt of ast.body) {
    if (stmt.type === 'ImportDeclaration') {
      const tempVar = `__hafa_imp_${counter.next++}__`
      importTempVars.set(stmt, tempVar)
      for (const spec of stmt.specifiers) {
        if (spec.type === 'ImportDefaultSpecifier') {
          importedBindings.set(spec.local.name, { tempVar, prop: 'default' })
        } else if (spec.type === 'ImportSpecifier') {
          importedBindings.set(spec.local.name, {
            tempVar,
            prop: getExportKeyName(spec.imported),
          })
        }
      }
    }
  }

  // Second pass (single source-order pass): queue imports, `export ... from`, and
  // `export * from` dependency initializations in exact source order.
  for (const stmt of ast.body) {
    if (stmt.type === 'ImportDeclaration') {
      const specifier = String(stmt.source.value ?? '')
      const resolved = resolveModuleSpecifier(filePath, specifier, modulePaths)
      const reqCall = `__hafa_require__(${JSON.stringify(resolved)})`
      if (stmt.specifiers.length === 0) {
        hoistedDependencyInits.push(`${reqCall};`)
      } else {
        const tempVar = importTempVars.get(stmt)!
        const parts = [`const ${tempVar} = ${reqCall};`]
        for (const spec of stmt.specifiers) {
          if (spec.type === 'ImportNamespaceSpecifier') {
            parts.push(`const ${spec.local.name} = ${tempVar};`)
          }
        }
        hoistedDependencyInits.push(parts.join(' '))
      }
      edits.push({
        start: stmt.start,
        end: stmt.end,
        replacement: ';',
      })
      continue
    }

    if (stmt.type === 'ExportNamedDeclaration') {
      const exportStmt = stmt as ExportNamedDeclaration
      if (exportStmt.declaration) {
        edits.push({
          start: exportStmt.start,
          end: exportStmt.declaration.start,
          replacement: '',
        })
        if (exportStmt.declaration.type === 'VariableDeclaration') {
          const names: string[] = []
          for (const decl of exportStmt.declaration.declarations) {
            collectPatternNames(decl.id, names)
          }
          for (const name of names) {
            hoistedLocalExports.push(formatLiveExportLine(name, name))
          }
        } else if (exportStmt.declaration.type === 'FunctionDeclaration' && exportStmt.declaration.id) {
          const name = exportStmt.declaration.id.name
          hoistedLocalExports.push(formatLiveExportLine(name, name))
        } else if (exportStmt.declaration.type === 'ClassDeclaration' && exportStmt.declaration.id) {
          const name = exportStmt.declaration.id.name
          hoistedLocalExports.push(formatLiveExportLine(name, name))
        }
      } else if (exportStmt.source) {
        const specifier = String(exportStmt.source.value ?? '')
        const resolved = resolveModuleSpecifier(filePath, specifier, modulePaths)
        const tempVar = `__hafa_re_${counter.next++}__`
        hoistedDependencyInits.push(`const ${tempVar} = __hafa_require__(${JSON.stringify(resolved)});`)
        for (const spec of exportStmt.specifiers) {
          const imported = getExportKeyName(spec.local)
          const exported = getExportKeyName(spec.exported)
          hoistedPostImportExports.push(
            formatLiveExportLine(exported, `${tempVar}[${JSON.stringify(imported)}]`),
          )
        }
        edits.push({
          start: exportStmt.start,
          end: exportStmt.end,
          replacement: ';',
        })
      } else {
        for (const spec of exportStmt.specifiers) {
          const local = getExportKeyName(spec.local)
          const exported = getExportKeyName(spec.exported)
          const binding = importedBindings.get(local)
          if (binding) {
            hoistedPostImportExports.push(
              formatLiveExportLine(exported, `${binding.tempVar}[${JSON.stringify(binding.prop)}]`),
            )
          } else {
            hoistedLocalExports.push(formatLiveExportLine(exported, local))
          }
        }
        edits.push({
          start: exportStmt.start,
          end: exportStmt.end,
          replacement: ';',
        })
      }
      continue
    }

    if (stmt.type === 'ExportDefaultDeclaration') {
      const defaultStmt = stmt as ExportDefaultDeclaration
      const decl = defaultStmt.declaration
      if (
        (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') &&
        decl.id
      ) {
        edits.push({
          start: defaultStmt.start,
          end: decl.start,
          replacement: '',
        })
        hoistedLocalExports.push(formatLiveExportLine('default', decl.id.name))
      } else {
        // Assign through `{ default: (<expr>) }.default` so anonymous default functions,
        // async functions, arrows, and classes receive `.name === "default"` (matching ES
        // module semantics) rather than leaking an internal `__hafa_default__` name.
        edits.push({
          start: defaultStmt.start,
          end: decl.start,
          replacement: 'const __hafa_default__ = ({ default: (',
        })
        edits.push({
          start: decl.end,
          end: defaultStmt.end,
          replacement: ') }).default;',
        })
        hoistedLocalExports.push(formatLiveExportLine('default', '__hafa_default__'))
      }
      continue
    }

    if (stmt.type === 'ExportAllDeclaration') {
      const allStmt = stmt as ExportAllDeclaration
      const specifier = String(allStmt.source.value ?? '')
      const resolved = resolveModuleSpecifier(filePath, specifier, modulePaths)
      if (allStmt.exported) {
        const exported = getExportKeyName(allStmt.exported)
        const tempVar = `__hafa_ns_${counter.next++}__`
        hoistedDependencyInits.push(`const ${tempVar} = __hafa_require__(${JSON.stringify(resolved)});`)
        hoistedPostImportExports.push(formatLiveExportLine(exported, tempVar))
      } else {
        const tempVar = `__hafa_star_${counter.next++}__`
        hoistedDependencyInits.push(`const ${tempVar} = __hafa_require__(${JSON.stringify(resolved)});`)
        const ambiguousCheck =
          ambiguousNames.size > 0
            ? ` && !__hafa_ambiguous__.has(__hafa_k__)`
            : ''
        hoistedStarExports.push(
          `for (const __hafa_k__ of Object.keys(${tempVar})) { if (__hafa_k__ !== "default"${ambiguousCheck} && !Object.prototype.hasOwnProperty.call(__hafa_exports__, __hafa_k__)) { Object.defineProperty(__hafa_exports__, __hafa_k__, Object.getOwnPropertyDescriptor(${tempVar}, __hafa_k__)); } };`,
        )
      }
      edits.push({
        start: allStmt.start,
        end: allStmt.end,
        replacement: ';',
      })
    }
  }

  // Rewrite live references to imported bindings and `import.meta`.
  collectModuleBodyRewriteEdits(ast, importedBindings, edits)

  // Rewrite every dynamic `import(expr)` via disjoint prefix/suffix edits.
  const importExpressions: ImportExpression[] = []
  collectImportExpressions(ast as unknown as AnyNode, importExpressions)
  for (const imp of importExpressions) {
    edits.push({
      start: imp.start,
      end: imp.source.start,
      replacement: `__hafa_dynamic_import__(${JSON.stringify(filePath)}, (`,
    })
    edits.push({
      start: imp.source.end,
      end: imp.end,
      replacement: '))',
    })
  }

  const transformedBody = applyTextEdits(source, edits)
  const prefixParts: string[] = []
  if (ambiguousNames.size > 0 && hoistedStarExports.length > 0) {
    prefixParts.push(`const __hafa_ambiguous__ = new Set(${JSON.stringify([...ambiguousNames])});`)
  }
  prefixParts.push(...hoistedLocalExports)
  prefixParts.push(...hoistedDependencyInits)
  prefixParts.push(...hoistedPostImportExports)
  prefixParts.push(...hoistedStarExports)
  const prefix = prefixParts.length > 0 ? `${prefixParts.join(' ')} ` : ''
  return `${prefix}${transformedBody}`
}

/**
 * Bundles a JavaScript project for QuickJS using `acorn` AST rewriting (no regexes over program text).
 * - Single-file programs with no ESM statement (or unparseable legacy programs) return verbatim,
 *   unwrapped, so top-level bindings remain global and QuickJS reports any syntax error directly.
 * - Module programs (multi-file or containing import/export statements) are wrapped in per-module
 *   scopes with hoisted live ES module bindings; the bundle evaluates to the entry module's exports object.
 */
export function bundleJavaScriptProject(
  files: readonly RuntimeFile[],
  entryPath: string,
  analysis: JsAnalysis,
): BundledJavaScript {
  const { safeEntry, jsFiles } = collectJsFiles(files, entryPath)
  const entryFile = jsFiles.find((file) => file.path === safeEntry)!

  if (!analysis.moduleProgram) {
    return {
      code: entryFile.content,
      moduleProgram: false,
      entryPath: safeEntry,
    }
  }

  if (analysis.syntaxError) {
    return {
      code: entryFile.content,
      moduleProgram: true,
      entryPath: safeEntry,
    }
  }

  const modulePaths = new Set(jsFiles.map((file) => file.path))
  const parsedMap = new Map<string, ParsedModuleInfo>()
  for (const file of jsFiles) {
    const ast = parse(file.content, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: true,
      allowHashBang: true,
    })
    parsedMap.set(file.path, inspectProgram(file.path, file.content, ast))
  }
  const exportMemo = new Map<string, ResolvedExports>()

  const modules: Record<string, string> = Object.create(null)
  for (const file of jsFiles) {
    const resolved = resolveModuleExports(file.path, parsedMap, modulePaths, exportMemo)
    modules[file.path] = transformModuleSource(
      file.path,
      file.content,
      modulePaths,
      resolved.ambiguousNames,
    )
  }

  const moduleObject = JSON.stringify(modules).split('<').join('\\u003c')
  const code = `(() => {
const __hafa_modules__ = Object.assign(Object.create(null), ${moduleObject});
const __hafa_cache__ = Object.create(null);
function __hafa_get__(mod, key) { return mod[key]; }
function __hafa_resolve__(fromPath, specifier) {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) return specifier;
  const slash = fromPath.lastIndexOf("/");
  const basePath = specifier.startsWith("/") ? "" : (slash === -1 ? "" : fromPath.slice(0, slash));
  let cleanSpec = specifier;
  while (cleanSpec.startsWith("/")) cleanSpec = cleanSpec.slice(1);
  const combined = basePath ? basePath + "/" + cleanSpec : cleanSpec;
  const normalized = [];
  for (const segment of combined.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (normalized.length === 0) return specifier;
      normalized.pop();
    } else {
      normalized.push(segment);
    }
  }
  const base = normalized.join("/");
  if (Object.prototype.hasOwnProperty.call(__hafa_modules__, base)) return base;
  const candidates = [base + ".js", base + ".mjs", base + ".cjs", base + "/index.js"];
  for (let i = 0; i < candidates.length; i += 1) {
    if (Object.prototype.hasOwnProperty.call(__hafa_modules__, candidates[i])) return candidates[i];
  }
  return base;
}
function __hafa_require__(path) {
  if (Object.prototype.hasOwnProperty.call(__hafa_cache__, path)) {
    const cached = __hafa_cache__[path];
    if (cached.failed) throw cached.error;
    return cached.exports;
  }
  if (!Object.prototype.hasOwnProperty.call(__hafa_modules__, path)) throw new Error("Cannot find module " + path);
  const source = __hafa_modules__[path];
  const __hafa_module__ = { exports: Object.create(null), failed: false, error: undefined };
  __hafa_cache__[path] = __hafa_module__;
  const __hafa_exports__ = __hafa_module__.exports;
  const __hafa_meta__ = Object.assign(Object.create(null), { url: "file:///" + path });
  try {
    const fn = typeof __hafa_compile_module__ === "function"
      ? __hafa_compile_module__(path, source)
      : new Function("__hafa_require__", "__hafa_dynamic_import__", "__hafa_exports__", "__hafa_module__", "__hafa_get__", "__hafa_meta__", "'use strict';" + source + "\\nreturn __hafa_module__.exports;");
    __hafa_module__.exports = fn(__hafa_require__, __hafa_dynamic_import__, __hafa_exports__, __hafa_module__, __hafa_get__, __hafa_meta__);
  } catch (err) {
    __hafa_module__.failed = true;
    __hafa_module__.error = err;
    throw err;
  }
  return __hafa_module__.exports;
}
function __hafa_dynamic_import__(fromPath, specifier) {
  return Promise.resolve().then(function() {
    const resolved = __hafa_resolve__(fromPath, String(specifier));
    return __hafa_require__(resolved);
  });
}
return __hafa_require__(${JSON.stringify(safeEntry)});
})()`

  return {
    code,
    moduleProgram: true,
    entryPath: safeEntry,
  }
}
