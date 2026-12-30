import { useImperativeHandle, useMemo, useRef, type ChangeEvent, type KeyboardEvent, type MouseEvent, type Ref } from 'react'
import { tintCode } from '../lib/codeTint'
import type { ProjectFileLanguage } from '../lib/projectTypes'
import { straightenQuotes } from '../lib/straightQuotes'

/** Colored read-only code for samples outside the Monaco editor. */
export function TintedCode({ source, language }: { source: string; language: ProjectFileLanguage }) {
  const tokens = useMemo(() => tintCode(source, language), [source, language])
  return <>{tokens.map((token, index) => (token.kind === 'plain' ? token.text : <span key={index} className={`tint-${token.kind}`}>{token.text}</span>))}</>
}

/** A number in the source that can be picked with a tap instead of typed. */
export interface FieldNumber { start: number; end: number; label: string }

export interface CodeFieldHandle {
  /**
   * Replaces part of the text as if it were typed, so Ctrl+Z or ⌘Z brings the old text back. On a
   * touch screen that would open the keyboard, so there it answers false and changes nothing.
   */
  type: (start: number, end: number, text: string) => boolean
}

type CodeFieldProps = {
  ref?: Ref<CodeFieldHandle>
  id: string
  label: string
  value: string
  language: ProjectFileLanguage
  onChange: (value: string) => void
  onRun: () => void
  numbers?: readonly FieldNumber[]
  pickedNumber?: number | null
  /** `typing` is true for a mouse, which also puts the caret on the number. */
  onPickNumber?: (index: number, typing: boolean) => void
}

/**
 * A few lines of editable, colored code that work before Monaco has loaded. The text the
 * learner edits is a plain textarea laid exactly over its colored copy.
 */
export function CodeField({ ref, id, label, value, language, onChange, onRun, numbers = [], pickedNumber = null, onPickNumber }: CodeFieldProps) {
  const fieldRef = useRef<HTMLTextAreaElement>(null)
  useImperativeHandle(ref, () => ({
    type(start, end, text) {
      const field = fieldRef.current
      if (!field || typeof document.execCommand !== 'function' || !window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return false
      field.focus({ preventScroll: true })
      field.setSelectionRange(start, end)
      return document.execCommand('insertText', false, text)
    },
  }), [])
  const lines = value.split('\n').length
  const change = ({ target }: ChangeEvent<HTMLTextAreaElement>) => {
    const fixed = straightenQuotes(target.value)
    if (fixed !== target.value) {
      // Changing the field here, before React does, is what keeps the caret in place.
      const { selectionStart, selectionEnd } = target
      target.value = fixed
      target.setSelectionRange(selectionStart, selectionEnd)
    }
    onChange(fixed)
  }
  const runFromKeyboard = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
    event.preventDefault()
    onRun()
  }
  const pickNumber = (event: MouseEvent, index: number) => {
    const typing = event.detail > 0 && (event.nativeEvent as PointerEvent).pointerType === 'mouse'
    onPickNumber?.(index, typing)
    if (!typing) return
    fieldRef.current?.focus()
    fieldRef.current?.setSelectionRange(numbers[index].start, numbers[index].end)
  }
  return (
    <div className="code-field">
      <div className="code-field-lines" aria-hidden="true">{Array.from({ length: lines }, (_, index) => <span key={index}>{index + 1}</span>)}</div>
      <div className="code-field-scroll">
        <div className="code-field-body">
          <pre aria-hidden="true"><TintedCode source={value} language={language} />{'\n'}</pre>
          <textarea
            ref={fieldRef}
            id={id}
            aria-label={label}
            value={value}
            rows={lines}
            wrap="off"
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={change}
            onKeyDown={runFromKeyboard}
          />
          {numbers.length > 0 && (
            <div className="code-field-numbers">
              {numbers.map(({ start, end, label: name }, index) => (
                <span key={index}>
                  {value.slice(index ? numbers[index - 1].end : 0, start)}
                  <button type="button" aria-label={name} aria-pressed={pickedNumber === index} onClick={(event) => pickNumber(event, index)}>{value.slice(start, end)}</button>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
