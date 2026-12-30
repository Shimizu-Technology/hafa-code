const FAMILIES: Record<string, string> = { '"': '"', '“': '"', '”': '"', "'": "'", '‘': "'", '’': "'" }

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
      } else if (character === quote || line.slice(index + 1).split(quote).length % 2) {
        // A curly quote closes the string unless a straight one further along still has to.
        open = ''
        fixed += quote
      } else {
        fixed += character
      }
    }
    return fixed
  }).join('\n')
}
