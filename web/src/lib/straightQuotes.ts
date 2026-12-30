type Quote = '' | '"' | "'"
const FAMILIES: Record<string, Quote> = { '"': '"', '“': '"', '”': '"', "'": "'", '‘': "'", '’': "'" }

type Endings = Record<Quote, Uint8Array>

/**
 * For every place in a line: starting there, outside text or inside one kind of quote, is every
 * string closed by the end? Reads straight quotes only, and the line once, from the end back.
 */
function lineEndings(line: string): Endings {
  const { length } = line
  const ends: Endings = { '': new Uint8Array(length + 1), '"': new Uint8Array(length + 1), "'": new Uint8Array(length + 1) }
  ends[''][length] = 1
  // Where the next two comment blocks from here end, for one that starts here.
  let blockEnds = [length, length]
  for (let index = length - 1; index >= 0; index -= 1) {
    const character = line[index]
    const pair = line.slice(index, index + 2)
    if (pair === '//' && line[index - 1] !== ':') ends[''][index] = 1
    else if (pair === '/*') ends[''][index] = ends[''][blockEnds[0] >= index + 4 ? blockEnds[0] : blockEnds[1]]
    else ends[''][index] = ends[character === '"' || character === "'" ? character : ''][index + 1]
    if (pair === '*/') blockEnds = [index + 2, blockEnds[0]]
    for (const quote of ['"', "'"] as const) {
      if (character === '\\') ends[quote][index] = ends[quote][Math.min(index + 2, length)]
      else ends[quote][index] = ends[character === quote ? '' : quote][index + 1]
    }
  }
  return ends
}

/** Whether a curly quote inside a string ends it, or is a character in it. */
function closesText(line: string, index: number, quote: Quote, ends: Endings) {
  if (!ends[quote][index + 1]) return true
  const apostrophe = quote === "'" && /\p{L}/u.test(line[index - 1] ?? '') && /\p{L}/u.test(line[index + 1] ?? '')
  return !apostrophe && ends[''][index + 1] === 1
}

/** A curly quote that opens a word, as in "“hi” she said": text, however the line goes on. */
const OPENS_WORD = /[\s"'([{][“‘][\p{L}\p{N}]/u

/** A slash after one of these starts a pattern such as /“/; anywhere else it divides. */
const BEFORE_PATTERN = /(?:^|[=(,:[!&|?{};+*%~^<>-]|\b(?:return|typeof|case))\s*$/
const PATTERN = /\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\//y
/** After a bracket, as in `if (ready) /“/.test(name)`, a slash usually divides. Only a pattern is tested. */
const AFTER_BRACKET = /\)\s*$/
const IS_TESTED = /[a-z]*\.(?:test|exec)\(/y

/** Far more patterns than anyone writes on one line. */
const MOST_LOOKS = 100

/**
 * Phones type curly quotes, which JavaScript doesn't accept around text. Only the quotes that open
 * or close a string change; curly quotes inside a string, a comment, a template or a pattern stay
 * as written.
 * The result is always the same length, so the caret can stay where it was.
 */
export function straightenQuotes(source: string) {
  let comment = false
  let template = false
  // Code inside a template's ${ }: how many { are open in each, from the outermost in.
  const inserts: number[] = []
  let open: Quote = ''
  // Curly pairs open inside a string that began with a straight quote.
  let inner: number | null = null
  return source.split('\n').map((line) => {
    let fixed = ''
    let ends: Endings | undefined
    const last: Record<Quote, number> = { '': -1, '"': line.lastIndexOf('"'), "'": line.lastIndexOf("'") }
    // Each look for a pattern's end can read the whole line.
    let looks = 0
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index]
      const pair = line.slice(index, index + 2)
      if (comment) {
        if (pair === '*/') { comment = false; fixed += pair; index += 1 } else fixed += character
        continue
      }
      if (character === '\\' && (open || template)) {
        fixed += pair
        index += 1
        continue
      }
      if (template || (!open && character === '`')) {
        if (template && pair === '${') {
          inserts.push(0)
          template = false
          fixed += pair
          index += 1
          continue
        }
        if (character === '`') template = !template
        fixed += character
        continue
      }
      if (!open && inserts.length > 0) {
        if (character === '{') inserts[inserts.length - 1] += 1
        else if (character === '}' && inserts[inserts.length - 1] > 0) inserts[inserts.length - 1] -= 1
        else if (character === '}') { inserts.pop(); template = true; fixed += character; continue }
      }
      if (!open && pair === '//') return fixed + line.slice(index)
      if (!open && pair === '/*') { comment = true; fixed += pair; index += 1; continue }
      const before = !open && character === '/' && looks < MOST_LOOKS ? line.slice(Math.max(0, index - 24), index) : null
      const bracket = before !== null && AFTER_BRACKET.test(before)
      if (before !== null && (bracket || BEFORE_PATTERN.test(before))) {
        looks += 1
        PATTERN.lastIndex = index
        const pattern = PATTERN.exec(line)?.[0]
        IS_TESTED.lastIndex = index + (pattern?.length ?? 0)
        if (pattern && (!bracket || IS_TESTED.test(line))) { fixed += pattern; index += pattern.length - 1; continue }
      }
      const quote = FAMILIES[character]
      if (!quote || (open && open !== quote)) {
        fixed += character
      } else if (!open) {
        open = quote
        inner = character === quote ? 0 : null
        fixed += quote
      } else if (inner !== null && index < last[quote] && OPENS_WORD.test(line.slice(index - 1, index + 2))) {
        inner += 1
        fixed += character
      } else if (inner && (character === '”' || character === '’')) {
        inner -= 1
        fixed += character
      } else if (character === quote || closesText(line, index, quote, ends ??= lineEndings(line))) {
        open = ''
        fixed += quote
      } else {
        fixed += character
      }
    }
    // Text ends with its line, unless a backslash carries it on.
    if (!/(?:^|[^\\])(?:\\\\)*\\$/.test(line)) open = ''
    return fixed
  }).join('\n')
}
