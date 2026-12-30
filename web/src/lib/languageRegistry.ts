import { bytes, sha256 } from '../../vendor/openjdk-8/release.json'
import javaCompilerUrl from '../../vendor/openjdk-8/tools.jar?url'
import { serveJavaCompiler } from '../workers/javaCompiler'
import javaRunnerModuleUrl from '../workers/javaRunner.worker.ts?worker&url'
import type { ProjectFile, ProjectFileLanguage, ProjectKind, RunnerLanguage } from './projectTypes'

export const RUNNER_TIMEOUT_MS = 3_000
export const RUNNER_STARTUP_TIMEOUT_MS = 30_000
export const PYTHON_STARTUP_TIMEOUT_MS = 90_000
export const GO_STARTUP_TIMEOUT_MS = 90_000

function shellArgument(value: string) {
  return /^[a-zA-Z0-9_./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
}

function directoryName(path: string) {
  const segments = path.split('/')
  return segments.length > 1 ? segments.slice(0, -1).join('/') : '.'
}

function createJavaRunnerWorker() {
  const worker = new Worker('/javaRunner.bootstrap.js')
  serveJavaCompiler(worker, { url: javaCompilerUrl, bytes, sha256 })
  worker.postMessage({
    type: '__hafa_initialize',
    moduleUrl: new URL(javaRunnerModuleUrl, window.location.href).href,
  })
  return worker
}

interface FileLanguageDefinition {
  label: string
  monacoLanguage: string
  extensions: readonly string[]
  starterContent: string
  /** Spaces per indent level in the editor; PEP 8 expects 4 for Python. Defaults to 2. */
  tabSize?: number
  /** Indent with tab characters, as gofmt does for Go. Defaults to spaces. */
  indentWithTabs?: boolean
}

export interface RunnerDefinition {
  language: RunnerLanguage
  runLabel: string
  terminalCommand: (entryPath: string) => string
  createWorker: () => Worker
  startupTimeoutMs?: number
  executionTimeoutMs?: number
  startupNote?: string
  /** Shown while a runtime this browser has never loaded is downloading. */
  firstLoadLabel?: string
  /** Start the runtime in the background when a project of this kind opens. */
  prewarm?: boolean
  /** Disclosure label for the unfiltered traceback when the runner hides runtime frames. */
  fullTracebackLabel?: string
}

export interface ProjectKindDefinition {
  kind: ProjectKind
  label: string
  shortLabel: string
  starterTitle: string
  entryPath: string
  /** Two or three short lines for the front page's card. Up to 24 characters each, so none wraps. */
  sample: string
  starterFiles: readonly ProjectFile[]
  preferredEntryPaths: readonly string[]
  defaultFileLanguage: ProjectFileLanguage
  fallbackFileLanguage: ProjectFileLanguage
  newFileCandidates: readonly string[]
  defaultExtension: string
  runner?: RunnerDefinition
}

export const FILE_LANGUAGE_DEFINITIONS = {
  ruby: {
    label: 'Ruby',
    monacoLanguage: 'ruby',
    extensions: ['rb'],
    starterContent: '# Write Ruby here\n',
  },
  javascript: {
    label: 'JS',
    monacoLanguage: 'javascript',
    extensions: ['js', 'mjs', 'cjs'],
    starterContent: '// Write JavaScript here\n',
  },
  typescript: {
    label: 'TS',
    monacoLanguage: 'typescript',
    extensions: ['ts'],
    starterContent: '// Write TypeScript here\n',
  },
  python: {
    label: 'Python',
    monacoLanguage: 'python',
    extensions: ['py', 'pyw'],
    starterContent: '# Write Python here\n',
    tabSize: 4,
  },
  java: {
    label: 'Java',
    monacoLanguage: 'java',
    extensions: ['java'],
    starterContent: '// Write Java here\n',
  },
  go: {
    label: 'Go',
    monacoLanguage: 'go',
    extensions: ['go'],
    starterContent: 'package main\n',
    tabSize: 4,
    indentWithTabs: true,
  },
  sql: {
    label: 'SQL',
    monacoLanguage: 'sql',
    extensions: ['sql'],
    starterContent: '-- Write SQL here\n',
  },
  html: {
    label: 'HTML',
    monacoLanguage: 'html',
    extensions: ['html', 'htm'],
    starterContent: '<!doctype html>\n<html>\n  <head>\n    <meta charset="utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n    <title>New Page</title>\n  </head>\n  <body>\n    <h1>New page</h1>\n  </body>\n</html>\n',
  },
  css: {
    label: 'CSS',
    monacoLanguage: 'css',
    extensions: ['css'],
    starterContent: '/* Write CSS here */\n',
  },
  json: {
    label: 'JSON',
    monacoLanguage: 'json',
    extensions: ['json'],
    starterContent: '{\n  "message": "Hafa adai"\n}\n',
  },
  plain: {
    label: 'Text',
    monacoLanguage: 'javascript',
    extensions: [],
    starterContent: '',
  },
} as const satisfies Record<ProjectFileLanguage, FileLanguageDefinition>

export const PROJECT_KIND_DEFINITIONS = {
  ruby: {
    kind: 'ruby',
    label: 'Ruby',
    shortLabel: 'Ruby',
    starterTitle: 'Ruby Playground',
    entryPath: 'main.rb',
    sample: '3.times do\n  puts "Hafa adai"\nend',
    starterFiles: [
      { path: 'main.rb', language: 'ruby', content: 'puts "Hafa adai, Ruby!"\n\n3.times do |i|\n  puts "Line #{i + 1}"\nend\n' },
    ],
    preferredEntryPaths: ['main.rb'],
    defaultFileLanguage: 'ruby',
    fallbackFileLanguage: 'ruby',
    newFileCandidates: ['helper.rb', 'greeting.rb', 'practice.rb'],
    defaultExtension: 'rb',
    runner: {
      language: 'ruby',
      runLabel: 'Ruby',
      terminalCommand: (entryPath) => `ruby ${entryPath}`,
      createWorker: () => new Worker(new URL('../workers/rubyRunner.worker.ts', import.meta.url), { type: 'module' }),
    },
  },
  javascript: {
    kind: 'javascript',
    label: 'JavaScript',
    shortLabel: 'JS',
    starterTitle: 'JavaScript Playground',
    entryPath: 'main.js',
    sample: 'const hi = "Hafa adai"\nconsole.log(hi)',
    starterFiles: [
      { path: 'main.js', language: 'javascript', content: 'console.log("Hafa adai, JavaScript!")\n\nfor (let i = 1; i <= 3; i++) {\n  console.log(`Line ${i}`)\n}\n' },
    ],
    preferredEntryPaths: ['main.js', 'index.js'],
    defaultFileLanguage: 'javascript',
    fallbackFileLanguage: 'plain',
    newFileCandidates: ['helper.js', 'utils.js', 'practice.js'],
    defaultExtension: 'js',
    runner: {
      language: 'javascript',
      runLabel: 'JS',
      terminalCommand: (entryPath) => `node ${entryPath}`,
      createWorker: () => new Worker(new URL('../workers/javascriptRunner.worker.ts', import.meta.url), { type: 'module' }),
    },
  },
  typescript: {
    kind: 'typescript',
    label: 'TypeScript',
    shortLabel: 'TS',
    starterTitle: 'TypeScript Playground',
    entryPath: 'main.ts',
    sample: 'const miles: number = 29\nconsole.log(miles)',
    starterFiles: [
      { path: 'main.ts', language: 'typescript', content: 'import { greeting } from "./greeting"\n\nconst learner: string = "Lina"\nconst lessons: number = 3\nconsole.log(greeting(learner, lessons))\n' },
      { path: 'greeting.ts', language: 'typescript', content: 'export function greeting(name: string, lessons: number): string {\n  return `Hafa adai, ${name}! Lessons: ${lessons}`\n}\n' },
    ],
    preferredEntryPaths: ['main.ts', 'index.ts'],
    defaultFileLanguage: 'typescript',
    fallbackFileLanguage: 'typescript',
    newFileCandidates: ['helper.ts', 'types.ts', 'practice.ts'],
    defaultExtension: 'ts',
    runner: {
      language: 'typescript',
      runLabel: 'TypeScript',
      terminalCommand: (entryPath) => `tsc ${shellArgument(entryPath)} && node ${shellArgument(entryPath.replace(/\.ts$/i, '.js'))}`,
      createWorker: () => new Worker(new URL('../workers/typescriptRunner.worker.ts', import.meta.url), { type: 'module' }),
    },
  },
  python: {
    kind: 'python',
    label: 'Python',
    shortLabel: 'Python',
    starterTitle: 'Python Playground',
    entryPath: 'main.py',
    sample: 'name = "Guam"\nprint("Hafa adai", name)',
    starterFiles: [
      { path: 'main.py', language: 'python', content: 'print("Hafa adai, Python!")\n\nfor line in range(1, 4):\n    print(f"Line {line}")\n' },
    ],
    preferredEntryPaths: ['main.py', 'app.py'],
    defaultFileLanguage: 'python',
    fallbackFileLanguage: 'python',
    newFileCandidates: ['helper.py', 'utils.py', 'practice.py'],
    defaultExtension: 'py',
    runner: {
      language: 'python',
      runLabel: 'Python',
      terminalCommand: (entryPath) => `python ${entryPath}`,
      createWorker: () => new Worker(new URL('../workers/pythonRunner.worker.ts', import.meta.url), { type: 'module' }),
      startupTimeoutMs: PYTHON_STARTUP_TIMEOUT_MS,
      startupNote: 'The first Python run downloads a larger browser runtime and may take longer on a mobile connection. Later runs are faster.',
      firstLoadLabel: 'Downloading Python (first time only)',
      prewarm: true,
      fullTracebackLabel: 'Show full traceback (includes Python’s internal steps)',
    },
  },
  java: {
    kind: 'java',
    label: 'Java',
    shortLabel: 'Java',
    starterTitle: 'Java Playground',
    entryPath: 'Main.java',
    sample: 'String hi = "Hafa adai";\nSystem.out.println(hi);',
    starterFiles: [
      { path: 'Main.java', language: 'java', content: 'public class Main {\n  public static void main(String[] args) {\n    System.out.println("Hafa adai, Java!");\n\n    for (int line = 1; line <= 3; line++) {\n      System.out.println("Line " + line);\n    }\n  }\n}\n' },
    ],
    preferredEntryPaths: ['Main.java'],
    defaultFileLanguage: 'java',
    fallbackFileLanguage: 'java',
    newFileCandidates: ['Helper.java', 'Greeting.java', 'Practice.java'],
    defaultExtension: 'java',
    runner: {
      language: 'java',
      runLabel: 'Java',
      terminalCommand: (entryPath) => {
        const className = entryPath.split('/').pop()?.replace(/\.java$/i, '') ?? 'Main'
        return `javac ${shellArgument(entryPath)} && java -cp ${shellArgument(directoryName(entryPath))} ${shellArgument(className)}`
      },
      createWorker: createJavaRunnerWorker,
      startupTimeoutMs: 120_000,
      executionTimeoutMs: 30_000,
      startupNote: 'The first Java run downloads the browser compiler and may take longer on a mobile connection.',
    },
  },
  go: {
    kind: 'go',
    label: 'Go',
    shortLabel: 'Go',
    starterTitle: 'Go Playground',
    entryPath: 'main.go',
    sample: 'hi := "Hafa adai"\nfmt.Println(hi)',
    starterFiles: [
      { path: 'main.go', language: 'go', content: 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("Hafa adai, Go!")\n\n\tfor line := 1; line <= 3; line++ {\n\t\tfmt.Println("Line", line)\n\t}\n}\n' },
    ],
    preferredEntryPaths: ['main.go'],
    defaultFileLanguage: 'go',
    fallbackFileLanguage: 'plain',
    newFileCandidates: ['helper.go', 'greeting.go', 'practice.go'],
    defaultExtension: 'go',
    runner: {
      language: 'go',
      runLabel: 'Go',
      // The runner builds every top-level .go file together, like `go run .`.
      terminalCommand: () => 'go run .',
      createWorker: () => new Worker(new URL('../workers/goRunner.worker.ts', import.meta.url), { type: 'module' }),
      startupTimeoutMs: GO_STARTUP_TIMEOUT_MS,
      startupNote: 'The first Go run downloads a 4 MB browser runtime and may take longer on a mobile connection. Later runs are faster.',
      firstLoadLabel: 'Downloading Go (first time only)',
    },
  },
  sql: {
    kind: 'sql',
    label: 'SQL',
    shortLabel: 'SQL',
    starterTitle: 'SQL Data Playground',
    entryPath: 'main.sql',
    sample: 'SELECT name, village\nFROM learners;',
    starterFiles: [
      { path: 'main.sql', language: 'sql', content: 'SELECT name, village, completed_lessons\nFROM learners\nORDER BY completed_lessons DESC;\n' },
      { path: 'schema.sql', language: 'sql', content: 'CREATE TABLE learners (\n  id INTEGER PRIMARY KEY,\n  name TEXT NOT NULL,\n  village TEXT NOT NULL,\n  completed_lessons INTEGER NOT NULL DEFAULT 0\n);\n' },
      { path: 'seed.sql', language: 'sql', content: "INSERT INTO learners (name, village, completed_lessons) VALUES\n  ('Lina', 'Hagåtña', 6),\n  ('Mia', 'Dededo', 4),\n  ('Kai', 'Yigo', 2);\n" },
    ],
    preferredEntryPaths: ['main.sql', 'query.sql'],
    defaultFileLanguage: 'sql',
    fallbackFileLanguage: 'sql',
    newFileCandidates: ['query.sql', 'schema-extra.sql', 'seed-extra.sql'],
    defaultExtension: 'sql',
    runner: {
      language: 'sql',
      runLabel: 'SQL',
      terminalCommand: (entryPath) => `sqlite3 :memory: < ${shellArgument(entryPath)}`,
      createWorker: () => new Worker(new URL('../workers/sqlRunner.worker.ts', import.meta.url), { type: 'module' }),
    },
  },
  web: {
    kind: 'web',
    label: 'HTML/CSS/JS',
    shortLabel: 'Web',
    starterTitle: 'Web Page Playground',
    entryPath: 'index.html',
    sample: '<h1>Hafa adai</h1>\n<p>Made on Guam</p>',
    starterFiles: [
      { path: 'index.html', language: 'html', content: '<!doctype html>\n<html>\n  <head>\n    <meta charset="utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n    <title>Hafa Code Page</title>\n    <link rel="stylesheet" href="style.css" />\n  </head>\n  <body>\n    <main>\n      <h1>Hafa adai!</h1>\n      <p>Edit HTML, CSS, and JS to build a page.</p>\n      <button id="hello">Click me</button>\n    </main>\n    <script src="script.js"></script>\n  </body>\n</html>\n' },
      { path: 'style.css', language: 'css', content: 'body {\n  font-family: system-ui, sans-serif;\n  margin: 0;\n  padding: 2rem;\n  background: #0f172a;\n  color: white;\n}\n\nmain {\n  max-width: 680px;\n  margin: auto;\n}\n\nbutton {\n  border: 0;\n  border-radius: 999px;\n  padding: 0.75rem 1rem;\n  background: #ef4444;\n  color: white;\n  font-weight: 700;\n}\n' },
      { path: 'script.js', language: 'javascript', content: 'document.querySelector("#hello")?.addEventListener("click", () => {\n  alert("You shipped your first web interaction!")\n})\n' },
    ],
    preferredEntryPaths: ['index.html', 'main.html'],
    defaultFileLanguage: 'html',
    fallbackFileLanguage: 'plain',
    newFileCandidates: ['about.html', 'styles.css', 'app.js'],
    defaultExtension: 'html',
  },
} as const satisfies Record<ProjectKind, ProjectKindDefinition>

export const PROJECT_KINDS = Object.freeze(Object.keys(PROJECT_KIND_DEFINITIONS)) as readonly ProjectKind[]
export const FILE_LANGUAGES = Object.freeze(Object.keys(FILE_LANGUAGE_DEFINITIONS)) as readonly ProjectFileLanguage[]

export function projectKindDefinition(kind: ProjectKind): ProjectKindDefinition {
  return PROJECT_KIND_DEFINITIONS[kind]
}

export function fileLanguageDefinition(language: ProjectFileLanguage): FileLanguageDefinition {
  return FILE_LANGUAGE_DEFINITIONS[language]
}

const DEFAULT_TAB_SIZE = 2

/** Indent width for a file in the editor: 4 for Python and Go, 2 for everything else. */
export function editorTabSize(language: ProjectFileLanguage): number {
  const definition: FileLanguageDefinition = FILE_LANGUAGE_DEFINITIONS[language]
  return definition.tabSize ?? DEFAULT_TAB_SIZE
}

/** Whether the editor indents a file with spaces; Go uses tabs, like gofmt. */
export function editorInsertsSpaces(language: ProjectFileLanguage): boolean {
  const definition: FileLanguageDefinition = FILE_LANGUAGE_DEFINITIONS[language]
  return !definition.indentWithTabs
}

export function fileLanguageForPath(path: string): ProjectFileLanguage | null {
  const extension = path.toLowerCase().split('.').pop() ?? ''
  return FILE_LANGUAGES.find((language) => (
    FILE_LANGUAGE_DEFINITIONS[language].extensions as readonly string[]
  ).includes(extension)) ?? null
}

export function isProjectKind(value: unknown): value is ProjectKind {
  return typeof value === 'string' && PROJECT_KINDS.includes(value as ProjectKind)
}

export function isProjectFileLanguage(value: unknown): value is ProjectFileLanguage {
  return typeof value === 'string' && FILE_LANGUAGES.includes(value as ProjectFileLanguage)
}

/** Kinds with a runner panel can be run from the editor; web projects use the live preview instead. */
export function projectKindCanRun(kind: ProjectKind) {
  return Boolean(projectKindDefinition(kind).runner)
}
