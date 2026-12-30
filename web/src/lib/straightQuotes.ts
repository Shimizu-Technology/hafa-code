const FAMILIES: Record<string, string> = { '"': '"', '“': '"', '”': '"', "'": "'", '‘': "'", '’': "'" }

/** Whether every string on the rest of a line is closed, reading straight quotes only. */
function endsOutsideText(rest: string, open: string) {
  for (let index = 0; index < rest.length; index += 1) {
    const character = rest[index]
    if (open) {
      if (character === '\\') index += 1
      else if (character === open) open = ''
    } else if (character === '/' && rest[index + 1] === '/' && rest[index - 1] !== ':') return true
    else if (character === '"' || character === "'") open = character
  }
  return !open
}

/** Whether a curly quote inside a string ends it, or is a character in it. */
function closesText(line: string, index: number, quote: string) {
  const rest = line.slice(index + 1)
  if (!endsOutsideText(rest, quote)) return true
  const apostrophe = quote === "'" && /\p{L}/u.test(line[index - 1] ?? '') && /\p{L}/u.test(rest[0] ?? '')
  return !apostrophe && endsOutsideText(rest, '')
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
    let open = ''
    let fixed = ''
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
      } else if (character === quote || closesText(line, index, quote)) {
        open = ''
        fixed += quote
      } else {
        fixed += character
      }
    }
    return fixed
  }).join('\n')
}
