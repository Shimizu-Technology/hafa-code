import { expect, test, vi } from 'vitest'

const empty = vi.hoisted(() => () => ({ language: { tokenizer: { root: [], common: [] }, builtins: [] } }))
vi.mock('monaco-editor/esm/vs/basic-languages/go/go.js', empty)
vi.mock('monaco-editor/esm/vs/basic-languages/java/java.js', empty)
vi.mock('monaco-editor/esm/vs/basic-languages/python/python.js', empty)
vi.mock('monaco-editor/esm/vs/basic-languages/ruby/ruby.js', empty)
vi.mock('monaco-editor/esm/vs/basic-languages/typescript/typescript.js', empty)

test('Python words before a parenthesis stay keywords, and calls are calls', async () => {
  const { language } = await import('monaco-editor/esm/vs/basic-languages/python/python.js')
  await import('./monacoCallColors')
  const { hafaWords, tokenizer } = language as unknown as { hafaWords: string[]; tokenizer: { root: Array<[RegExp, { cases: Record<string, string> }]> } }
  const [[name, { cases }]] = tokenizer.root
  const color = (code: string) => cases[hafaWords.includes(code.match(name)![0]) ? '@hafaWords' : '@default']
  expect(['else (1)', 'not (1)', 'print(1)', 'total (1)'].map(color)).toEqual(['keyword', 'keyword', 'function', 'function'])
})
