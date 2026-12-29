/**
 * Monaco themes for Hafa Code's code surface. Both themes sit on the dark
 * `--surface-code` color (the editor stays dark in light mode, like the terminal),
 * so the caret and selection use the on-dark focus color for contrast.
 * Values mirror the CSS tokens in App.css; Monaco cannot read CSS variables.
 */
type ThemeRule = { token: string; foreground?: string; fontStyle?: string }
type ThemeData = {
  base: 'vs-dark'
  inherit: boolean
  rules: ThemeRule[]
  colors: Record<string, string>
}

export type HafaEditorTheme = 'hafa-light' | 'hafa-dark'

const syntax: ThemeRule[] = [
  { token: '', foreground: 'e6ebf7' },
  { token: 'comment', foreground: '909bb8', fontStyle: 'italic' },
  { token: 'keyword', foreground: 'ff9a80' },
  { token: 'keyword.control', foreground: 'ff9a80' },
  { token: 'string', foreground: 'ffd166' },
  { token: 'string.escape', foreground: 'ffab6b' },
  { token: 'string.key.json', foreground: '7cc4ff' },
  { token: 'number', foreground: 'c9a7ff' },
  { token: 'regexp', foreground: 'ffab6b' },
  { token: 'type', foreground: '6fe0c5' },
  { token: 'type.identifier', foreground: '6fe0c5' },
  { token: 'identifier', foreground: 'e6ebf7' },
  { token: 'function', foreground: '7cc4ff' },
  { token: 'namespace', foreground: '6fe0c5' },
  { token: 'annotation', foreground: 'c9a7ff' },
  { token: 'delimiter', foreground: 'b3bdd6' },
  { token: 'operator', foreground: 'b3bdd6' },
  { token: 'operator.sql', foreground: 'ff9a80' },
  { token: 'tag', foreground: 'ff9a80' },
  { token: 'metatag', foreground: '909bb8' },
  { token: 'attribute.name', foreground: '7cc4ff' },
  { token: 'attribute.value', foreground: 'ffd166' },
  { token: 'attribute.value.number', foreground: 'c9a7ff' },
  { token: 'attribute.value.unit', foreground: 'c9a7ff' },
  { token: 'predefined', foreground: '7cc4ff' },
  { token: 'variable', foreground: 'e6ebf7' },
  { token: 'constant', foreground: 'c9a7ff' },
]

function themeFor(surface: string, raised: string): ThemeData {
  return {
    base: 'vs-dark',
    inherit: true,
    rules: syntax,
    colors: {
      'editor.background': surface,
      'editor.foreground': '#e6ebf7',
      'editorLineNumber.foreground': '#6d789a',
      'editorLineNumber.activeForeground': '#e6ebf7',
      'editorCursor.foreground': '#ffd166',
      'editor.selectionBackground': '#7cc4ff40',
      'editor.inactiveSelectionBackground': '#7cc4ff22',
      'editor.lineHighlightBackground': raised,
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': '#ffffff14',
      'editorIndentGuide.activeBackground1': '#ffffff33',
      'editorBracketHighlight.foreground1': '#ffd166',
      'editorBracketHighlight.foreground2': '#ff9ed0',
      'editorBracketHighlight.foreground3': '#7cc4ff',
      'editorBracketMatch.background': '#7dd3c726',
      'editorBracketMatch.border': '#7dd3c780',
      'editorWidget.background': raised,
      'editorWidget.border': '#262f4b',
      'editorSuggestWidget.background': raised,
      'editorSuggestWidget.selectedBackground': '#2a3452',
      'focusBorder': '#7dd3c7',
      'scrollbarSlider.background': '#e6ebf71f',
      'scrollbarSlider.hoverBackground': '#e6ebf733',
      'editorError.foreground': '#ff9a80',
      'editorWarning.foreground': '#ffd166',
    },
  }
}

export const HAFA_EDITOR_THEMES: Record<HafaEditorTheme, ThemeData> = {
  'hafa-light': themeFor('#0b1122', '#121a30'),
  'hafa-dark': themeFor('#0b1122', '#121a30'),
}

type MonacoLike = { editor: { defineTheme: (name: string, data: ThemeData) => void } }

export function defineHafaEditorThemes(monaco: MonacoLike) {
  for (const [name, data] of Object.entries(HAFA_EDITOR_THEMES)) monaco.editor.defineTheme(name, data)
}

export function editorThemeFor(resolvedTheme: 'light' | 'dark'): HafaEditorTheme {
  return resolvedTheme === 'dark' ? 'hafa-dark' : 'hafa-light'
}
