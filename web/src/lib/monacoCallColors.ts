import { language as go } from 'monaco-editor/esm/vs/basic-languages/go/go.js'
import { language as java } from 'monaco-editor/esm/vs/basic-languages/java/java.js'
import { language as python } from 'monaco-editor/esm/vs/basic-languages/python/python.js'
import { language as ruby } from 'monaco-editor/esm/vs/basic-languages/ruby/ruby.js'
import { language as typescript } from 'monaco-editor/esm/vs/basic-languages/typescript/typescript.js'

/**
 * Monaco's bundled tokenizers give a function call the same color as any other name. This adds
 * one coloring rule per language: a name followed by "(" is a `function` token (see
 * monacoThemes.ts). Only colors change. The rule goes in before Monaco registers the language,
 * which it does the first time a file of that language opens. JavaScript shares TypeScript's rules.
 */
type Tokenizer = { tokenizer: Record<string, unknown[]>; builtins?: string[] }

/** Python 2 made these keywords in Monaco's list; learners call them as functions. */
const PYTHON_WORDS_BEFORE_PARENTHESES = ['and', 'as', 'assert', 'await', 'case', 'del', 'elif', 'else', 'except', 'for', 'from', 'if', 'in', 'is', 'lambda', 'match', 'not', 'or', 'raise', 'return', 'while', 'with', 'yield']

function colorCalls(language: Tokenizer, state: string, words: string, name: RegExp, position = 0) {
  language.tokenizer[state].splice(position, 0, [name, { cases: { [`@${words}`]: 'keyword', '@default': 'function' } }])
}

// The tokenizers share module state, so a hot reload in development must not add the rules twice.
const marker = python as unknown as Tokenizer & { hafaCallColors?: boolean; hafaWords?: string[] }
if (!marker.hafaCallColors) {
  marker.hafaCallColors = true
  marker.hafaWords = PYTHON_WORDS_BEFORE_PARENTHESES
  // After comments, numbers, and strings (which own the f in f"…").
  colorCalls(marker, 'root', 'hafaWords', /[a-zA-Z_]\w*(?=\s*\()/, 3)
  colorCalls(typescript as unknown as Tokenizer, 'common', 'keywords', /#?[a-z_$][\w$]*(?=\s*\()/)
  colorCalls(java as unknown as Tokenizer, 'root', 'keywords', /[a-z_$][\w$]*(?=\s*\()/)
  // Ruby calls these without parentheses.
  ;(ruby as unknown as Tokenizer).builtins?.push('puts', 'print', 'gets')
  colorCalls(go as unknown as Tokenizer, 'root', 'keywords', /[a-zA-Z_]\w*(?=\s*\()/)
}
