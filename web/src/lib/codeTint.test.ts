import { expect, test } from 'vitest'
import { PROJECT_KIND_DEFINITIONS } from './languageRegistry'
import { tintCode } from './codeTint'

test('keeps every character of every starter file', () => {
  for (const { starterFiles } of Object.values(PROJECT_KIND_DEFINITIONS)) {
    for (const { content, language } of starterFiles) {
      expect(tintCode(content, language).map(({ text }) => text).join('')).toBe(content)
    }
  }
})

test('tells calls, strings, numbers, keywords and comments apart', () => {
  const kinds = Object.fromEntries(tintCode('for i in range(3): print("hi") # done', 'python').map(({ text, kind }) => [text.trim(), kind]))
  expect(kinds).toMatchObject({ for: 'keyword', range: 'call', 3: 'number', print: 'call', '"hi"': 'string', '# done': 'comment' })
})

test.each([['javascript', '/*'], ['html', '<!--']] as const)('reads a long %s file with many open comments quickly', (language, opener) => {
  const source = `${opener} `.repeat(40_000)
  const start = performance.now()
  expect(tintCode(source, language)).toEqual([{ text: source, kind: 'comment' }])
  expect(performance.now() - start).toBeLessThan(500)
})
