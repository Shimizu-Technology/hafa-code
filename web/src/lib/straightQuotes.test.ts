import { expect, test } from 'vitest'
import { straightenQuotes } from './straightQuotes'

test.each([
  ['both quotes curly', 'sail(“south”, 15)', 'sail("south", 15)'],
  ['the opening one already fixed while typing', 'sail("south”, 15)', 'sail("south", 15)'],
  ['another call after it', 'sail("south”, 15); sail("west", 2)', 'sail("south", 15); sail("west", 2)'],
  ['single quotes', 'sail(‘south’, 15)', "sail('south', 15)"],
  ['curly quotes inside a string', 'print("she said “hi” to me")', 'print("she said “hi” to me")'],
  ['an apostrophe inside a string', 'print("Malesso’")', 'print("Malesso’")'],
  ['an apostrophe before a comment that has one', "print('I’m sailing') // don't", "print('I’m sailing') // don't"],
  ['a closing quote before a comment with an apostrophe', "sail('south’, 15) // don't", "sail('south', 15) // don't"],
  ['an address inside a string', 'print("see “http://x” now")', 'print("see “http://x” now")'],
  ['a comment', '// Sail to Malesso’', '// Sail to Malesso’'],
  ['a comment over two lines', '/* “a\nb” */ sail(“west”, 1)', '/* “a\nb” */ sail("west", 1)'],
  ['a template', 'print(`“hi”`)', 'print(`“hi”`)'],
])('%s', (_name, typed, fixed) => {
  expect(straightenQuotes(typed)).toBe(fixed)
  expect(fixed).toHaveLength(typed.length)
})

test('keeps up with a very long line full of curly quotes', () => {
  const typed = `print("${'“a” '.repeat(40_000)}")`
  expect(straightenQuotes(typed)).toBe(typed)
  const single = `print('${'I’m '.repeat(40_000)}')`
  expect(straightenQuotes(single)).toBe(single)
})
