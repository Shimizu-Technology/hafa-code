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

interface ParsedModuleInfo {
  path: string
  content: string
  ast: Program
  hasEsmStatement: boolean
  topLevelNames: string[]
  directExports: string[]
  hasDirectDefault: boolean
  namedReExports: Array<{
    specifier: string
    imported: string
    exported: string
  }>
  wildcardReExports: Array<{
    specifier: string
    exportedNamespace: string | null
  }>
}

function isJavaScriptFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase()
  return lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')
}

function parseAcornSyntaxError(filePath: string, error: unknown): JsSyntaxError {
  const err = error as AcornSyntaxError
  const line = typeof err?.loc?.line === 'number' && err.loc.line > 0 ? err.loc.line : 1
  const column = typeof err?.loc?.column === 'number' && err.loc.column >= 0 ? err.loc.column + 1 : 1
  const message = error instanceof Error ? error.message : String(error)
  return { path: filePath, line, column, message }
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
  const namedReExports: ParsedModuleInfo['namedReExports'] = []
  const wildcardReExports: ParsedModuleInfo['wildcardReExports'] = []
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
      case 'ImportDeclaration':
        hasEsmStatement = true
        break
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
            namedReExports.push({ specifier, imported, exported })
          }
        } else {
          for (const spec of stmt.specifiers) {
            const exported = getExportKeyName(spec.exported)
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
    hasDirectDefault,
    namedReExports,
    wildcardReExports,
  }
}

function resolveModuleExports(
  filePath: string,
  parsedMap: ReadonlyMap<string, ParsedModuleInfo>,
  modulePaths: ReadonlySet<string>,
  visiting: Set<string> = new Set(),
): { exportNames: string[]; hasDefault: boolean } {
  if (visiting.has(filePath)) {
    return { exportNames: [], hasDefault: false }
  }
  const info = parsedMap.get(filePath)
  if (!info) {
    return { exportNames: [], hasDefault: false }
  }

  visiting.add(filePath)
  const names: string[] = [...info.directExports]
  let hasDefault = info.hasDirectDefault

  for (const reExport of info.namedReExports) {
    if (reExport.exported === 'default') {
      hasDefault = true
    } else {
      names.push(reExport.exported)
    }
  }

  for (const wild of info.wildcardReExports) {
    if (wild.exportedNamespace) {
      if (wild.exportedNamespace === 'default') {
        hasDefault = true
      } else {
        names.push(wild.exportedNamespace)
      }
      continue
    }
    const targetPath = resolveModuleSpecifier(filePath, wild.specifier, modulePaths)
    const targetExports = resolveModuleExports(targetPath, parsedMap, modulePaths, visiting)
    // Per ES spec, `export * from` forwards all named exports except `default`.
    names.push(...targetExports.exportNames)
  }

  visiting.delete(filePath)
  return { exportNames: dedupePreserveOrder(names), hasDefault }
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
 * and syntax error coordinates when parsing fails.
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
        // Keep the module error if script also failed; report exact file/line/column.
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
        exportOrigins: {},
      }
    }

    const info = inspectProgram(safeEntry, entryFile.content, ast)
    if (!info.hasEsmStatement) {
      return {
        moduleProgram: false,
        entry: {
          path: safeEntry,
          topLevelNames: info.topLevelNames,
          exportNames: [],
          hasDefault: false,
        },
        exportOrigins: {},
      }
    }

    const parsedMap = new Map<string, ParsedModuleInfo>([[safeEntry, info]])
    const resolvedEntry = resolveModuleExports(safeEntry, parsedMap, modulePaths)
    return {
      moduleProgram: true,
      entry: {
        path: safeEntry,
        topLevelNames: info.topLevelNames,
        exportNames: resolvedEntry.exportNames,
        hasDefault: resolvedEntry.hasDefault,
      },
      exportOrigins: {},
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
      parsedMap.set(file.path, inspectProgram(file.path, file.content, ast))
    } catch (error) {
      if (!firstSyntaxError) {
        firstSyntaxError = parseAcornSyntaxError(file.path, error)
      }
    }
  }

  const entryInfo = parsedMap.get(safeEntry)
  const entryResolved = entryInfo
    ? resolveModuleExports(safeEntry, parsedMap, modulePaths)
    : { exportNames: [], hasDefault: false }

  const exportOrigins: Record<string, JsExportOrigin[]> = {}
  for (const file of jsFiles) {
    if (file.path === safeEntry) continue
    if (!parsedMap.has(file.path)) continue
    const resolved = resolveModuleExports(file.path, parsedMap, modulePaths)
    const relativeFromEntry = computeRelativeFromEntry(safeEntry, file.path)
    for (const exportName of resolved.exportNames) {
      const list = exportOrigins[exportName] ?? (exportOrigins[exportName] = [])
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

function formatImportDeclaration(
  stmt: ImportDeclaration,
  filePath: string,
  modulePaths: ReadonlySet<string>,
  counter: { next: number },
): string {
  const specifier = String(stmt.source.value ?? '')
  const resolved = resolveModuleSpecifier(filePath, specifier, modulePaths)
  const reqCall = `__hafa_require__(${JSON.stringify(resolved)})`

  if (stmt.specifiers.length === 0) {
    return `${reqCall};`
  }

  let defaultLocal: string | null = null
  let namespaceLocal: string | null = null
  const namedPairs: Array<{ imported: string; local: string }> = []

  for (const spec of stmt.specifiers) {
    if (spec.type === 'ImportDefaultSpecifier') {
      defaultLocal = spec.local.name
    } else if (spec.type === 'ImportNamespaceSpecifier') {
      namespaceLocal = spec.local.name
    } else if (spec.type === 'ImportSpecifier') {
      namedPairs.push({
        imported: getExportKeyName(spec.imported),
        local: spec.local.name,
      })
    }
  }

  // Single simple forms
  if (defaultLocal && !namespaceLocal && namedPairs.length === 0) {
    return `const ${defaultLocal} = ${reqCall}.default;`
  }
  if (namespaceLocal && !defaultLocal && namedPairs.length === 0) {
    return `const ${namespaceLocal} = ${reqCall};`
  }
  if (namedPairs.length > 0 && !defaultLocal && !namespaceLocal) {
    const destruct = namedPairs
      .map(({ imported, local }) => `${JSON.stringify(imported)}: ${local}`)
      .join(', ')
    return `const { ${destruct} } = ${reqCall};`
  }

  // Combined forms (e.g. `import def, { a, b } from './mod.js'` or `import def, * as ns from './mod.js'`)
  const tempVar = `__hafa_imp_${counter.next++}__`
  const parts = [`const ${tempVar} = ${reqCall};`]
  if (defaultLocal) {
    parts.push(`const ${defaultLocal} = ${tempVar}.default;`)
  }
  if (namespaceLocal) {
    parts.push(`const ${namespaceLocal} = ${tempVar};`)
  }
  if (namedPairs.length > 0) {
    const destruct = namedPairs
      .map(({ imported, local }) => `${JSON.stringify(imported)}: ${local}`)
      .join(', ')
    parts.push(`const { ${destruct} } = ${tempVar};`)
  }
  return parts.join(' ')
}

function formatLiveExportLine(exportedName: string, localExpr: string): string {
  return `Object.defineProperty(__hafa_exports__, ${JSON.stringify(exportedName)}, { enumerable: true, configurable: true, get: function() { return ${localExpr}; } });`
}

function transformModuleSource(
  filePath: string,
  source: string,
  modulePaths: ReadonlySet<string>,
): string {
  const ast = parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    allowHashBang: true,
  })

  const edits: TextEdit[] = []
  const hoistedExportLines: string[] = []
  const trailingExportLines: string[] = []
  const counter = { next: 0 }

  for (const stmt of ast.body) {
    if (stmt.type === 'ImportDeclaration') {
      edits.push({
        start: stmt.start,
        end: stmt.end,
        replacement: formatImportDeclaration(stmt, filePath, modulePaths, counter),
      })
      continue
    }

    if (stmt.type === 'ExportNamedDeclaration') {
      const exportStmt = stmt as ExportNamedDeclaration
      if (exportStmt.declaration) {
        // Strip only `export ` prefix so inner nodes (like dynamic import()) remain disjoint.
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
            trailingExportLines.push(formatLiveExportLine(name, name))
          }
        } else if (exportStmt.declaration.type === 'FunctionDeclaration' && exportStmt.declaration.id) {
          const name = exportStmt.declaration.id.name
          hoistedExportLines.push(formatLiveExportLine(name, name))
        } else if (exportStmt.declaration.type === 'ClassDeclaration' && exportStmt.declaration.id) {
          const name = exportStmt.declaration.id.name
          trailingExportLines.push(formatLiveExportLine(name, name))
        }
      } else if (exportStmt.source) {
        const specifier = String(exportStmt.source.value ?? '')
        const resolved = resolveModuleSpecifier(filePath, specifier, modulePaths)
        const tempVar = `__hafa_re_${counter.next++}__`
        const pieces = [`const ${tempVar} = __hafa_require__(${JSON.stringify(resolved)});`]
        for (const spec of exportStmt.specifiers) {
          const imported = getExportKeyName(spec.local)
          const exported = getExportKeyName(spec.exported)
          pieces.push(
            `Object.defineProperty(__hafa_exports__, ${JSON.stringify(exported)}, { enumerable: true, configurable: true, get: function() { return ${tempVar}[${JSON.stringify(imported)}]; } });`,
          )
        }
        edits.push({
          start: exportStmt.start,
          end: exportStmt.end,
          replacement: pieces.join(' '),
        })
      } else {
        for (const spec of exportStmt.specifiers) {
          const local = getExportKeyName(spec.local)
          const exported = getExportKeyName(spec.exported)
          trailingExportLines.push(formatLiveExportLine(exported, local))
        }
        edits.push({
          start: exportStmt.start,
          end: exportStmt.end,
          replacement: '',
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
        const line = formatLiveExportLine('default', decl.id.name)
        if (decl.type === 'FunctionDeclaration') {
          hoistedExportLines.push(line)
        } else {
          trailingExportLines.push(line)
        }
      } else {
        edits.push({
          start: defaultStmt.start,
          end: decl.start,
          replacement: 'const __hafa_default__ = ',
        })
        trailingExportLines.push(formatLiveExportLine('default', '__hafa_default__'))
      }
      continue
    }

    if (stmt.type === 'ExportAllDeclaration') {
      const allStmt = stmt as ExportAllDeclaration
      const specifier = String(allStmt.source.value ?? '')
      const resolved = resolveModuleSpecifier(filePath, specifier, modulePaths)
      if (allStmt.exported) {
        const exported = getExportKeyName(allStmt.exported)
        edits.push({
          start: allStmt.start,
          end: allStmt.end,
          replacement: `__hafa_exports__[${JSON.stringify(exported)}] = __hafa_require__(${JSON.stringify(resolved)});`,
        })
      } else {
        const tempVar = `__hafa_star_${counter.next++}__`
        edits.push({
          start: allStmt.start,
          end: allStmt.end,
          replacement: `const ${tempVar} = __hafa_require__(${JSON.stringify(resolved)}); for (const __hafa_k__ of Object.keys(${tempVar})) { if (__hafa_k__ !== "default" && !Object.prototype.hasOwnProperty.call(__hafa_exports__, __hafa_k__)) { Object.defineProperty(__hafa_exports__, __hafa_k__, Object.getOwnPropertyDescriptor(${tempVar}, __hafa_k__)); } }`,
        })
      }
    }
  }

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
  const prefix = hoistedExportLines.length > 0 ? `${hoistedExportLines.join(' ')} ` : ''
  const suffix = trailingExportLines.length > 0 ? `\n${trailingExportLines.join('\n')}` : ''
  return `${prefix}${transformedBody}${suffix}`
}

/**
 * Bundles a JavaScript project for QuickJS using `acorn` AST rewriting (no regexes over program text).
 * - Single-file programs with no ESM statement (or unparseable legacy programs) return verbatim,
 *   unwrapped, so top-level bindings remain global and QuickJS reports any syntax error directly.
 * - Module programs (multi-file or containing import/export statements) are wrapped in per-module
 *   scopes; the bundle evaluates to the entry module's exports object.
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
  const modules: Record<string, string> = {}
  for (const file of jsFiles) {
    modules[file.path] = transformModuleSource(file.path, file.content, modulePaths)
  }

  const moduleObject = JSON.stringify(modules).split('<').join('\\u003c')
  const code = `(() => {
const __hafa_modules__ = ${moduleObject};
const __hafa_cache__ = Object.create(null);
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
  if (__hafa_cache__[path]) return __hafa_cache__[path].exports;
  const source = __hafa_modules__[path];
  if (source === undefined) throw new Error("Cannot find module " + path);
  const module = { exports: Object.create(null) };
  __hafa_cache__[path] = module;
  const __hafa_exports__ = module.exports;
  const fn = typeof __hafa_compile_module__ === "function"
    ? __hafa_compile_module__(path, source)
    : new Function("__hafa_require__", "__hafa_dynamic_import__", "__hafa_exports__", "module", source + "\\nreturn module.exports;");
  module.exports = fn(__hafa_require__, __hafa_dynamic_import__, __hafa_exports__, module);
  return module.exports;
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
