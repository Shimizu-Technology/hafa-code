import type { ProjectFileLanguage } from './projectTypes'

/**
 * Colors for short read-only samples shown before (or without) the Monaco editor.
 * It is a tint, not a parser: the classes match the editor theme in monacoThemes.ts.
 */
export type TintKind = 'plain' | 'keyword' | 'string' | 'number' | 'call' | 'type' | 'comment'
export interface TintToken { text: string; kind: TintKind }

const KEYWORDS: Partial<Record<ProjectFileLanguage, string>> = {
  javascript: 'const let var if else for of in while do return function class extends new import from export default true false null undefined try catch throw async await',
  typescript: 'const let var if else for of in while do return function class extends new import from export default true false null undefined try catch throw async await string number boolean type interface',
  python: 'def return if elif else for while in not and or is import from as with class try except finally raise lambda pass break continue True False None',
  ruby: 'def end do if elsif else unless while until return class module require true false nil yield then case when',
  java: 'public private protected static final void class int double boolean char long if else for while do return new import package true false null',
  go: 'package import func var const type struct if else for range return switch case default true false nil',
  sql: 'SELECT FROM WHERE ORDER BY GROUP HAVING DESC ASC INSERT INTO VALUES CREATE TABLE UPDATE SET DELETE JOIN LEFT ON AS AND OR NOT NULL PRIMARY KEY DEFAULT INTEGER TEXT LIMIT',
}

const LINE_COMMENT: Partial<Record<ProjectFileLanguage, RegExp>> = {
  python: /#.*/y,
  ruby: /#.*/y,
  sql: /--.*/y,
}
const STRING = /f?"(?:\\.|[^"\\\n])*"?|f?'(?:\\.|[^'\\\n])*'?|`(?:\\.|[^`\\])*`?/y
const NUMBER = /\d+(?:\.\d+)?/y
const WORD = /[A-Za-z_$][\w$]*/y
/** Here and in tintCode, a comment left open runs to the end, so the rest is read only once. */
const TAG = /<!--[\s\S]*?(?:-->|$)|<!?\/?[\w-]+|\/?>/y

function matchAt(pattern: RegExp, source: string, index: number) {
  pattern.lastIndex = index
  return pattern.exec(source)?.[0] ?? ''
}

export function tintCode(source: string, language: ProjectFileLanguage): TintToken[] {
  const tokens: TintToken[] = []
  const keywords = new Set((KEYWORDS[language] ?? '').split(' '))
  const comment = LINE_COMMENT[language] ?? /\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/y
  const markup = language === 'html'
  let insideTag = false
  const push = (text: string, kind: TintKind) => {
    const previous = tokens[tokens.length - 1]
    if (previous && previous.kind === kind) previous.text += text
    else tokens.push({ text, kind })
  }

  for (let index = 0; index < source.length;) {
    let text: string
    if (markup && (text = matchAt(TAG, source, index))) {
      push(text, text.startsWith('<!--') ? 'comment' : 'keyword')
      insideTag = text.startsWith('<') && !text.startsWith('<!--')
    } else if (!markup && (text = matchAt(comment, source, index))) push(text, 'comment')
    else if ((!markup || insideTag) && (text = matchAt(STRING, source, index))) push(text, 'string')
    else if (!markup && (text = matchAt(NUMBER, source, index))) push(text, 'number')
    else if ((text = matchAt(WORD, source, index))) {
      const kind: TintKind = markup ? (insideTag ? 'call' : 'plain')
        : keywords.has(text) || (language === 'sql' && keywords.has(text.toUpperCase())) ? 'keyword'
          : /^\s*\(/.test(source.slice(index + text.length, index + text.length + 4)) || (language === 'ruby' && text === 'puts') ? 'call'
            : /^[A-Z]/.test(text) ? 'type'
              : 'plain'
      push(text, kind)
    } else {
      text = source[index]
      push(text, 'plain')
    }
    index += text.length
  }
  return tokens
}
