import type { ProjectKind } from './projectTypes'
import type { RunnerOutcome } from './runnerOutcome'

export interface ErrorCoachAdvice {
  title: string
  explanation: string
  location: string | null
  steps: readonly string[]
  guideTopicId: string
}

export type ErrorCoachContext = {
  advice: ErrorCoachAdvice
  kind: ProjectKind
} | null

export interface ErrorSourceLocation {
  path: string
  line?: number
}

type ErrorRule = {
  pattern: RegExp
  title: string
  explanation: string
  steps: readonly string[]
  topic: string
}

const basicsTopic: Record<ProjectKind, string> = {
  ruby: 'ruby-output-comments',
  javascript: 'javascript-output-variables',
  typescript: 'typescript-output-types',
  python: 'python-output-comments',
  java: 'java-output-comments',
  go: 'go-output-comments',
  sql: 'sql-select',
  web: 'web-dom-events',
}

const loopsTopic: Record<Exclude<ProjectKind, 'web'>, string> = {
  ruby: 'ruby-loops', javascript: 'javascript-loops', typescript: 'typescript-functions', python: 'python-loops', java: 'java-loops', go: 'go-loops', sql: 'sql-filter-sort',
}

const sharedRules: Partial<Record<ProjectKind, readonly ErrorRule[]>> = {
  java: [
    { pattern: /';' expected|expected ';'/i, title: 'Java is expecting a semicolon', explanation: 'A statement is not clearly finished, often on this line or the line just before it.', steps: ['Check the reported line and the previous line.', 'Add the missing `;` after the statement.', 'Run again to reveal any next compiler message.'], topic: 'java-output-comments' },
    { pattern: /cannot find symbol/i, title: 'Java cannot find that name', explanation: 'The compiler does not see a matching variable, method, or class in this scope.', steps: ['Compare spelling and capitalization with the declaration.', 'Make sure the name is declared before it is used.', 'Check that it is visible inside this method or class.'], topic: 'java-variables-types' },
    { pattern: /incompatible types|cannot be converted/i, title: 'These Java types do not match', explanation: 'A value is being assigned, passed, or returned where Java expects a different type.', steps: ['Read the “found” and “required” types in the terminal.', 'Check the variable or method declaration.', 'Convert the value only if that matches your intent.'], topic: 'java-variables-types' },
    { pattern: /NullPointerException/i, title: 'Java found null instead of an object', explanation: 'Code tried to use a method or field on a value that currently points to nothing.', steps: ['Find the first line in your file named by the stack trace.', 'Identify which value before the dot could be `null`.', 'Initialize it or handle the missing-value case.'], topic: 'java-classes-objects' },
    { pattern: /ArrayIndexOutOfBoundsException/i, title: 'The Java array index is outside the array', explanation: 'The requested position is smaller than zero or at least the array length.', steps: ['Inspect the index shown in the message.', 'Remember that the first item is index 0.', 'Keep loop conditions below `array.length`.'], topic: 'java-arrays-arraylist' },
    { pattern: /InputMismatchException/i, title: 'Scanner received a different kind of input', explanation: 'The entered value does not match the type requested by the Scanner method.', steps: ['Check whether the code expects text, an integer, or a decimal.', 'Enter a value in that format.', 'Use the matching Scanner method.'], topic: 'java-scanner-input' },
  ],
  go: [
    { pattern: /declared and not used/i, title: 'Go found a variable you never use', explanation: 'Go refuses to build a program that declares a local variable and never reads it, because that is usually a mistake.', steps: ['Open the line in the message and find the variable name after the colon.', 'Use the variable, or delete the line if you no longer need it.', 'While experimenting, `_ = name` keeps it without printing it.'], topic: 'go-variables-types' },
    { pattern: /imported and not used/i, title: 'This import is not used', explanation: 'Every imported package must be used somewhere in the file. Go stops the build when one is left over.', steps: ['Find the package named in the message in your import list.', 'Delete that import, or call something from the package.', 'Run again; each file keeps its own import list.'], topic: 'go-output-comments' },
    { pattern: /is not available in Hafa Code's browser Go runner/i, title: 'That package is not available here', explanation: 'Hafa Code’s browser runner includes a focused set of standard-library packages. Network, file, process, and third-party packages are not part of it.', steps: ['Read the list of available packages in the message.', 'Rewrite the program with one of those packages.', 'Move projects that need other packages to a local Go installation.'], topic: 'go-output-comments' },
    { pattern: /undefined: /i, title: 'Go cannot find that name', explanation: 'The compiler does not see a variable, function, or type with this name where it is used.', steps: ['Compare spelling and capitalization with the declaration.', 'Declare the name before using it, inside the same function or at package level.', 'Names from another package need the package prefix, such as `strings.ToUpper`.'], topic: 'go-variables-types' },
    { pattern: /cannot use .+ as .+ value|mismatched types|cannot convert/i, title: 'These Go types do not match', explanation: 'A value is being assigned, passed, or returned where Go expects a different type, and Go never converts types silently.', steps: ['Read the two types named in the message.', 'Check the declaration of the variable, parameter, or result.', 'Convert explicitly, such as `float64(count)` or `strconv.Itoa(n)`, only when that matches your intent.'], topic: 'go-variables-types' },
    { pattern: /has no field or method/i, title: 'That field or method does not exist', explanation: 'The value’s type does not declare the field or method named after the dot. Go names are case-sensitive.', steps: ['Read the type named in the message.', 'Compare the name after the dot with the struct fields and methods of that type.', 'Check capitalization: `Name` and `name` are different names.'], topic: 'go-structs-methods' },
    { pattern: /missing return/i, title: 'A function can finish without returning a value', explanation: 'A function that declares results must return on every path. Go found a path that reaches the closing brace without a `return`.', steps: ['Open the function that ends at the reported line.', 'Follow each `if` and `else` branch to its end.', 'Add a final `return` with values of the declared result types.'], topic: 'go-functions-errors' },
    { pattern: /index out of range|out of bounds|bounds out of range/i, title: 'The index is outside the slice', explanation: 'The program asked for a position that the slice, array, or string does not have. The first item is index 0 and the last is `len(items) - 1`. Hafa Code’s interpreter reports this as “reflect: slice index out of range”.', steps: ['Open the first `main.go` line listed under the panic.', 'Print `len(...)` of the slice and the index just before that line.', 'Keep loop conditions below the length, such as `i < len(items)`.'], topic: 'go-slices-maps' },
    { pattern: /assignment to entry in nil map/i, title: 'This map was never created', explanation: 'A map declared with `var counts map[string]int` is nil. Reading from it is allowed, but writing to it panics.', steps: ['Find where the map is declared.', 'Create it with `make(map[string]int)` or a literal such as `map[string]int{}`.', 'Run again to confirm the assignment works.'], topic: 'go-slices-maps' },
    { pattern: /all goroutines are asleep - deadlock/i, title: 'Every goroutine is waiting', explanation: 'Each goroutine is blocked, usually waiting on a channel that nothing will ever send to, receive from, or close. Nothing can continue, so Go stops the program.', steps: ['Find the channel send or receive where main waits.', 'Make sure another goroutine sends the value, or give the channel a buffer.', 'Close a channel before ranging over it, and call `wg.Done()` for every `wg.Add`.'], topic: 'go-goroutines-channels' },
    { pattern: /nil pointer dereference|on zero Value/i, title: 'Go followed a nil pointer', explanation: 'The code used a field or method through a pointer that does not point to a value yet. Hafa Code’s interpreter may report this as “call of reflect.Value… on zero Value”.', steps: ['Open the first `main.go` line listed under the panic.', 'Find the pointer before the dot and where it should be set.', 'Create the value with `&Type{...}` or check `if p != nil` first.'], topic: 'go-structs-methods' },
    { pattern: /newer Go built-in/i, title: 'This built-in is not available in Hafa Code yet', explanation: 'The program is valid Go, but Hafa Code’s browser interpreter does not support this built-in function yet.', steps: ['Read the suggestion at the end of the message.', 'Rewrite that line with an `if` comparison or a loop.', 'Run again to reveal any next message.'], topic: 'go-slices-maps' },
    { pattern: /syntax error:/i, title: 'Go could not read this syntax', explanation: 'A brace, parenthesis, quote, or keyword is missing or out of place near the reported position.', steps: ['Open the reported line and the line above it.', 'Match every `{` with `}` and keep `} else {` on one line.', 'Fix the first message, then run again.'], topic: 'go-conditionals' },
  ],
  python: [
    { pattern: /Interactive input requires a browser with WebAssembly JSPI support/i, title: 'This browser cannot ask for input', explanation: 'Interactive Python input is unavailable in this browser. This browser can still run Python programs that do not call input().', steps: ['For this lesson, replace input() with a sample value, such as name = "Lina".', 'Keep this project in the same browser and device; download a Workspace backup after the lesson.', 'Run again after changing the sample value.'], topic: 'python-variables-types' },
    { pattern: /IndentationError|TabError/i, title: 'Python’s indentation does not line up', explanation: 'Python uses indentation to decide which statements belong together.', steps: ['Open the reported line and compare it with the block above.', 'Use consistent spaces for the whole block.', 'Indent code after a line ending in `:`.'], topic: 'python-conditionals' },
    { pattern: /NameError/i, title: 'Python does not know that name', explanation: 'A variable or function is being used before Python can find its definition.', steps: ['Check spelling and capitalization.', 'Define the name before this line runs.', 'Check whether it was created inside a different function.'], topic: 'python-variables-types' },
    { pattern: /TypeError/i, title: 'Python received an incompatible value', explanation: 'An operation or function received a type of value it cannot use this way.', steps: ['Read the last error line for the two types involved.', 'Inspect the values passed into that operation.', 'Convert a value only when that matches your goal.'], topic: 'python-variables-types' },
    { pattern: /IndexError/i, title: 'The Python list index is out of range', explanation: 'The requested position does not exist in the list.', steps: ['Check the list length and requested index.', 'Remember that the first item is index 0.', 'Keep loops within `range(len(items))` when indexes are needed.'], topic: 'python-lists-dictionaries' },
    { pattern: /SyntaxError/i, title: 'Python could not read this syntax', explanation: 'A punctuation mark, keyword, or expression is incomplete near the reported line.', steps: ['Check the reported line and the line above it.', 'Look for a missing colon, quote, or closing bracket.', 'Fix the first syntax error, then run again.'], topic: 'python-output-comments' },
  ],
  ruby: [
    { pattern: /undefined local variable or method|NameError/i, title: 'Ruby does not know that name', explanation: 'Ruby cannot find a matching local variable or method at this point.', steps: ['Check spelling and capitalization.', 'Define the variable before this line runs.', 'Confirm the name is available in this scope.'], topic: 'ruby-variables-types' },
    { pattern: /NoMethodError/i, title: 'That Ruby value does not have this method', explanation: 'The method name may be misspelled, or the value may be a different object than expected.', steps: ['Find the value immediately before the dot.', 'Print or inspect that value and its class.', 'Check the method name in the guide or declaration.'], topic: 'ruby-methods' },
    { pattern: /syntax error|SyntaxError/i, title: 'Ruby could not read this syntax', explanation: 'A keyword, delimiter, or expression is incomplete near the reported line.', steps: ['Check the reported line and the line above it.', 'Look for a missing `end`, quote, bracket, or comma.', 'Fix the first syntax error, then run again.'], topic: 'ruby-output-comments' },
  ],
  javascript: [
    { pattern: /ReferenceError/i, title: 'JavaScript cannot find that name', explanation: 'A variable or function is being used before it is available.', steps: ['Check spelling and capitalization.', 'Declare the name before this line runs.', 'Check whether it only exists inside another block or function.'], topic: 'javascript-output-variables' },
    { pattern: /TypeError/i, title: 'JavaScript cannot use that value this way', explanation: 'A method, property, or operation does not fit the value it received.', steps: ['Find the first line from your file in the error.', 'Inspect the value immediately before the dot or operation.', 'Handle missing values before using them.'], topic: 'javascript-errors' },
    { pattern: /SyntaxError/i, title: 'JavaScript could not read this syntax', explanation: 'A bracket, quote, comma, or expression is incomplete near the error.', steps: ['Check the reported line and the line above it.', 'Match every opening bracket or quote with a closing one.', 'Fix the first syntax error, then run again.'], topic: 'javascript-output-variables' },
  ],
  typescript: [
    { pattern: /TS2322|not assignable to type/i, title: 'This value does not match the TypeScript type', explanation: 'The compiler found a value whose type differs from the variable, property, parameter, or return type.', steps: ['Read the two types named in the first diagnostic.', 'Open the reported file, line, and column.', 'Correct the value or the annotation so they describe the same intent.'], topic: 'typescript-output-types' },
    { pattern: /TS2304|Cannot find name/i, title: 'TypeScript cannot find that name', explanation: 'The name is misspelled, out of scope, or uses an API that the browser runner does not provide.', steps: ['Compare spelling and capitalization with the declaration.', 'Declare or import the name before using it.', 'Remember that Hafa Code does not provide DOM or Node globals.'], topic: 'typescript-output-types' },
    { pattern: /TS2307|Cannot find module/i, title: 'TypeScript cannot find that module', explanation: 'The import does not resolve to a TypeScript file inside this project.', steps: ['Use a relative path beginning with `./` or `../`.', 'Compare its spelling and folders with the Files list.', 'Do not import npm packages in the browser learning runner.'], topic: 'typescript-modules' },
    { pattern: /TS2339|does not exist on type/i, title: 'That property is not on this TypeScript type', explanation: 'The current type does not declare the property or method used after the dot.', steps: ['Read the type named in the diagnostic.', 'Check the property spelling and object interface.', 'Narrow a union before using properties that belong to only one choice.'], topic: 'typescript-objects-interfaces' },
    { pattern: /TS7006|implicitly has an 'any' type/i, title: 'TypeScript needs a parameter type', explanation: 'Strict checking could not infer a safe type for this parameter.', steps: ['Decide what values the function should accept.', 'Add an annotation after the parameter name.', 'Use a union when more than one type is intentional.'], topic: 'typescript-functions' },
    { pattern: /SyntaxError|error TS1\d{3}/i, title: 'TypeScript could not read this syntax', explanation: 'A delimiter, keyword, or expression is incomplete near the first diagnostic.', steps: ['Open the first reported file and line.', 'Match every opening bracket, quote, and parenthesis.', 'Fix the first diagnostic, then run again.'], topic: 'typescript-output-types' },
  ],
  sql: [
    { pattern: /no such table/i, title: 'SQLite cannot find that table', explanation: 'The table name does not match a table created by schema.sql.', steps: ['Compare the name with the CREATE TABLE statement in schema.sql.', 'Check spelling and underscores.', 'Reset the database after fixing the schema.'], topic: 'sql-schema-data' },
    { pattern: /no such column|has no column named/i, title: 'SQLite cannot find that column', explanation: 'The column is missing, misspelled, or needs a table alias.', steps: ['Compare the column with schema.sql.', 'Check the table alias before the dot.', 'Run a simple SELECT * to inspect the available columns.'], topic: 'sql-select' },
    { pattern: /syntax error|incomplete input/i, title: 'SQLite could not read this SQL', explanation: 'A keyword, comma, quote, parenthesis, or clause is incomplete near the named token.', steps: ['Read the word after “near” in the error.', 'Check the clause immediately before it.', 'Match quotes and parentheses, then run again.'], topic: 'sql-select' },
    { pattern: /constraint failed|UNIQUE constraint|NOT NULL constraint|FOREIGN KEY constraint/i, title: 'A database rule rejected this change', explanation: 'The new or updated row violates a rule declared in schema.sql.', steps: ['Read which constraint and column failed.', 'Inspect the row values being inserted or updated.', 'Change the data, or adjust the schema only if the rule is wrong.'], topic: 'sql-change-data' },
    { pattern: /ambiguous column name/i, title: 'SQLite needs the table for this column', explanation: 'More than one joined table has a column with this name.', steps: ['Give each table a short alias.', 'Prefix the column with its alias, such as `l.name`.', 'Use clear aliases in SELECT, JOIN, and ORDER BY.'], topic: 'sql-joins' },
  ],
  web: [
    { pattern: /Failed to load/i, title: 'The page could not load a file', explanation: 'A script, stylesheet, image, or other resource points to a path the preview cannot resolve.', steps: ['Compare the path with the file name in the project.', 'Check spelling, capitalization, and relative folders.', 'Refresh the preview after correcting the reference.'], topic: 'web-links-images' },
    { pattern: /ReferenceError/i, title: 'The page script cannot find that name', explanation: 'JavaScript in the preview is using a variable or function that is not available.', steps: ['Check spelling and capitalization.', 'Declare it before the code that uses it.', 'Refresh the preview to run the updated script.'], topic: 'web-dom-events' },
    { pattern: /TypeError|SyntaxError/i, title: 'The page script stopped on an error', explanation: 'The browser could not understand the script or use one of its values.', steps: ['Read the first error in the console.', 'Check the matching script line for syntax or a missing element.', 'Fix that first error, then refresh the preview.'], topic: 'web-dom-events' },
  ],
}

export function errorCoachGuideTopicIds(kind: ProjectKind) {
  const topics = [
    basicsTopic[kind],
    ...(kind === 'web' ? [] : [loopsTopic[kind]]),
    ...(sharedRules[kind] ?? []).map((rule) => rule.topic),
  ]
  return [...new Set(topics)]
}

const PYTHON_PROJECT_PREFIX = '/home/pyodide/project/'

function isRuntimeInternalPath(path: string) {
  return path.startsWith('<') || (path.startsWith('/') && !path.startsWith(PYTHON_PROJECT_PREFIX))
}

/** Python lists the failing line last, so prefer the last frame that points into the learner's files. */
function pythonFrameLocation(message: string) {
  const frames = Array.from(message.matchAll(/File ["']([^"']+)["'], line (\d+)/g))
    .map((match) => ({ path: match[1], line: match[2] }))
    .filter((frame) => !isRuntimeInternalPath(frame.path))
  const frame = frames[frames.length - 1]
  return frame ? `${frame.path.replace(PYTHON_PROJECT_PREFIX, '')} · line ${frame.line}` : null
}

function errorLocation(message: string, entryPath: string) {
  const pythonLocation = pythonFrameLocation(message)
  if (pythonLocation) return pythonLocation
  const candidates = [
    /([^\s():]+\.(?:java|rb|js|ts|py|go|sql|html)):(\d+)(?::\d+)?/,
    /\(([^\s():]+\.(?:java|rb|js|ts|py|go|sql|html)):(\d+)(?::\d+)?\)/,
  ]
  for (const pattern of candidates) {
    const match = pattern.exec(message)
    if (match) return `${match[1]} · line ${match[2]}`
  }
  return entryPath || null
}

export interface ErrorPlace { path: string; line: number }

/** The file and line that advice points at, when it names a line. */
export function errorPlace(location: string | null | undefined): ErrorPlace | null {
  const [, path, line] = location?.match(/^(.+) · line (\d+)$/) ?? []
  return line ? { path, line: Number(line) } : null
}

export function coachRunnerError(kind: ProjectKind, entryPath: string, outcome: RunnerOutcome, source?: ErrorSourceLocation): ErrorCoachAdvice | null {
  if (outcome.status !== 'error' && outcome.status !== 'timeout') return null
  if (outcome.failurePhase === 'startup') {
    return {
      title: 'The browser runtime could not start',
      explanation: 'The runtime stopped before your program started. Its download or initialization may have failed or taken too long.',
      location: null,
      steps: ['Check your connection, then try running once more.', 'Save or export your project before reloading the page.', 'If startup keeps failing, share the loading message with your instructor.'],
      guideTopicId: basicsTopic[kind],
    }
  }
  if (outcome.outputLimited) {
    const topic = kind === 'web' ? 'web-dom-events' : loopsTopic[kind]
    return { title: 'Your program printed too much', explanation: 'Hafa Code stopped the program after a very large amount of output. A loop that never reaches its stopping condition is the usual cause.', location: entryPath || null, steps: ['Find the loop that prints and check its stopping condition.', 'Make sure the loop variable changes each time through.', 'Print less often, or add a counter that stops after a few rounds.'], guideTopicId: topic }
  }
  if (outcome.status === 'timeout') {
    const topic = kind === 'web' ? 'web-dom-events' : loopsTopic[kind]
    return { title: 'The program kept running too long', explanation: 'This often means a loop never reaches its stopping condition or the program needs more time than the browser allows.', location: entryPath || null, steps: ['Check loop conditions and whether their values change.', 'Temporarily add output inside the loop to follow its progress.', 'Reduce the amount of work in one run, then try again.'], guideTopicId: topic }
  }

  const message = outcome.stderr.trim()
  if (!message) return null
  // Explain the error the learner reads first; later messages are often side effects.
  const rules = sharedRules[kind] ?? []
  const headline = errorHeadline(kind, message) ?? message
  const rule = rules.find((candidate) => candidate.pattern.test(headline)) ?? rules.find((candidate) => candidate.pattern.test(message))
  return {
    title: rule?.title ?? `Let’s decode this ${kind === 'web' ? 'browser' : kind} error`,
    explanation: rule?.explanation ?? 'Start with the first error and the first line that points into your own file; later messages are often side effects.',
    location: source ? `${source.path}${source.line ? ` · line ${source.line}` : ''}` : errorLocation(message, entryPath),
    steps: rule?.steps ?? ['Read the final error line for the immediate cause.', 'Open the first referenced line in your file.', 'Make one focused change, then run again.'],
    guideTopicId: rule?.topic ?? basicsTopic[kind],
  }
}

/**
 * The one line a learner should read first. Python prints the cause (including
 * "Did you mean …") on the last line; other runtimes lead with it.
 */
export function errorHeadline(kind: ProjectKind, stderr: string) {
  const lines = stderr.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim())
  if (lines.length === 0) return null
  if (kind === 'python') {
    const unindented = lines.filter((line) => !/^\s/.test(line) && !/^Traceback \(most recent call last\):$/.test(line))
    return unindented[unindented.length - 1] ?? lines[lines.length - 1]
  }
  return lines[0].trim()
}
