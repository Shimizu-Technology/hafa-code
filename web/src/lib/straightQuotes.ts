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
  for (let index = length - 1; index >= 0; index -= 1) {
    const character = line[index]
    const comment = character === '/' && line[index + 1] === '/' && line[index - 1] !== ':'
    ends[''][index] = comment ? 1 : ends[character === '"' || character === "'" ? character : ''][index + 1]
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

/**
 * Phones type curly quotes, which JavaScript doesn't accept around text. Only the quotes that open
 * or close a string change; curly quotes inside a string, a comment or a template stay as written.
 * The result is always the same length, so the caret can stay where it was.
 */
export function straightenQuotes(source: string) {
  let comment = false
  let template = false
  return source.split('\n').map((line) => {
    let open: Quote = ''
    let fixed = ''
    let ends: Endings | undefined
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
        if (character === '`') template = !template
        fixed += character
        continue
      }
      if (!open && pair === '//') return fixed + line.slice(index)
      if (!open && pair === '/*') { comment = true; fixed += pair; index += 1; continue }
      const quote = FAMILIES[character]
      if (!quote || (open && open !== quote)) {
        fixed += character
      } else if (!open) {
        open = quote
        fixed += quote
      } else if (character === quote || closesText(line, index, quote, ends ??= lineEndings(line))) {
        open = ''
        fixed += quote
      } else {
        fixed += character
      }
    }
    return fixed
  }).join('\n')
}
