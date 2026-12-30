import { expect, test } from 'vitest'
import { straightenQuotes } from './straightQuotes'

test.each([
  ['both quotes curly', 'sail(“south”, 15)', 'sail("south", 15)'],
  ['the opening one already fixed while typing', 'sail("south”, 15)', 'sail("south", 15)'],
  ['another call after it', 'sail("south”, 15); sail("west", 2)', 'sail("south", 15); sail("west", 2)'],
  ['single quotes', 'sail(‘south’, 15)', "sail('south', 15)"],
  ['curly quotes inside a string', 'print("she said “hi” to me")', 'print("she said “hi” to me")'],
  ['curly quotes and a comment mark inside a string', 'print("“hi” /*")', 'print("“hi” /*")'],
  ['curly quotes and slashes inside a string', 'print("see “hi” // ")', 'print("see “hi” // ")'],
  ['a single-quoted string with curly quotes and a comment mark', "print('‘hi’ /*')", "print('‘hi’ /*')"],
  ['an apostrophe inside a string', 'print("Malesso’")', 'print("Malesso’")'],
  ['an apostrophe before a comment that has one', "print('I’m sailing') // don't", "print('I’m sailing') // don't"],
  ['a closing quote before a comment with an apostrophe', "sail('south’, 15) // don't", "sail('south', 15) // don't"],
  ['an address inside a string', 'print("see “http://x” now")', 'print("see “http://x” now")'],
  ['a comment', '// Sail to Malesso’', '// Sail to Malesso’'],
  ['a comment over two lines', '/* “a\nb” */ sail(“west”, 1)', '/* “a\nb” */ sail("west", 1)'],
  ['a template', 'print(`“hi”`)', 'print(`“hi”`)'],
  ['a template inside a template', 'print(`a ${`“b”`} “c”`)', 'print(`a ${`“b”`} “c”`)'],
  ['a string and an object inside a template', 'print(`“a” ${f({ x: “b” })} “c”`)', 'print(`“a” ${f({ x: "b" })} “c”`)'],
  ['a comment block with an apostrophe after the call', "sail(‘west’, 10) /* don't change this */", "sail('west', 10) /* don't change this */"],
  ['two comment blocks after the call', "sail(‘west’, 10) /* don't */ /*/ can't */", "sail('west', 10) /* don't */ /*/ can't */"],
  ['a string inside a template with a quote after it', 'print(`a ${"“hi”"} quote " end`)', 'print(`a ${"“hi”"} quote " end`)'],
  ['a string carried on to the next line', 'x = "hello\\\n“world”"', 'x = "hello\\\n“world”"'],
  ['a string that was never closed', 'x = "hello\nsail(“west”, 1)', 'x = "hello\nsail("west", 1)'],
  ['a pattern', 'const r = /[/“”]\\/“/; r.test("“")', 'const r = /[/“”]\\/“/; r.test("“")'],
  ['a pattern after return', 'return /“/.test(a)', 'return /“/.test(a)'],
  ['a pattern after a condition', 'if (ready) /[“”]/u.test(“a”)', 'if (ready) /[“”]/u.test("a")'],
  ['a division after a bracket and one more', 'x = (a) / f(“b”) / 2', 'x = (a) / f("b") / 2'],
  ['a division', 'x = a / 2; sail(“west”, b / 2)', 'x = a / 2; sail("west", b / 2)'],
  ['a division after a bracket', 'x = (a) / 2; sail(“west”, f(b) / 2)', 'x = (a) / 2; sail("west", f(b) / 2)'],
])('%s', (_name, typed, fixed) => {
  expect(straightenQuotes(typed)).toBe(fixed)
  expect(fixed).toHaveLength(typed.length)
})

test('keeps up with a very long line full of curly quotes', () => {
  const typed = `print("${'“a” '.repeat(40_000)}")`
  expect(straightenQuotes(typed)).toBe(typed)
  const single = `print('${'I’m '.repeat(40_000)}')`
  expect(straightenQuotes(single)).toBe(single)
  const patterns = '= /['.repeat(40_000)
  expect(straightenQuotes(patterns)).toBe(patterns)
  const afterBrackets = ') /['.repeat(40_000)
  expect(straightenQuotes(afterBrackets)).toBe(afterBrackets)
})
