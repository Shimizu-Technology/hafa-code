import { act, cleanup, render } from '@testing-library/react'
import { flushSync } from 'react-dom'
import { StrictMode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEditorText } from './useEditorText'

/** Stands in for Monaco: typing and outside edits both report a change, as the real editor does. */
function fakeEditor(initial: string) {
  let text = initial
  let onChange: (value: string) => void = () => {}
  const change = (next: string) => { text = next; onChange(next) }
  const editor = {
    getValue: () => text,
    getModel: () => ({ getFullModelRange: () => 'all' }),
    executeEdits: vi.fn((_source: string, [edit]: Array<{ text: string }>) => change(edit.text)),
    pushUndoStop: vi.fn(),
    setValue: vi.fn(change),
  }
  return { editor, type: (letters: string) => change(text + letters), open: (next: string) => { text = next }, listen: (listener: typeof onChange) => { onChange = listener } }
}

function setUp({ content = 'a', readOnly = false } = {}) {
  const fake = fakeEditor(content)
  const app = {} as { content: string; setContent: (next: string) => void; open: (document: string, content: string) => void; commitTyped: () => void; refuse: boolean; sent: number; typed: Array<[document: string, content: string, basedOn: string]> }
  app.sent = 0
  app.typed = []
  function Host() {
    const [file, setFile] = useState({ document: 'one', content })
    const { commitTyped, handleChange, handleMount } = useEditorText({
      document: file.document,
      content: file.content,
      revision: 0,
      readOnly,
      onType: (next, basedOn) => {
        app.sent += 1
        app.typed.push([file.document, next, basedOn])
        setFile((current) => current.document === file.document && current.content === basedOn && !app.refuse ? { ...current, content: next } : current)
      },
    })
    Object.assign(app, {
      content: file.content,
      commitTyped,
      setContent: (next: string) => setFile((current) => ({ ...current, content: next })),
      open: (document: string, next: string) => setFile({ document, content: next }),
      mount: handleMount,
    })
    fake.listen(handleChange)
    return null
  }
  render(<StrictMode><Host /></StrictMode>)
  act(() => (app as unknown as { mount: (editor: unknown) => void }).mount(fake.editor))
  return { app, fake }
}

/** Lets waiting letters go, as the next browser task does. */
const nextTask = () => act(() => { vi.runAllTimers() })

describe('useEditorText', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('sends typed letters to the app and never puts them back', () => {
    const { app, fake } = setUp()
    act(() => fake.type('b'))
    act(() => { fake.type('c'); fake.type('d') })
    nextTask()
    expect(app.content).toBe('abcd')
    expect(fake.editor.getValue()).toBe('abcd')
    expect(fake.editor.executeEdits).not.toHaveBeenCalled()
  })

  it('keeps a letter typed after the app drew an older one but before it finished', () => {
    const { app, fake } = setUp()
    act(() => {
      flushSync(() => fake.type('b'))
      fake.type('c')
      flushSync(() => app.commitTyped())
      fake.type('d')
    })
    nextTask()
    expect(app.content).toBe('abcd')
    expect(fake.editor.getValue()).toBe('abcd')
    expect(fake.editor.executeEdits).not.toHaveBeenCalled()
  })

  it('shows text from elsewhere as an edit the learner can undo', () => {
    const { app, fake } = setUp()
    act(() => app.setContent('restored'))
    expect(fake.editor.getValue()).toBe('restored')
    expect(fake.editor.executeEdits).toHaveBeenCalledOnce()
    act(() => fake.type('!'))
    expect(app.content).toBe('restored!')
  })

  it('shows text from elsewhere even when more letters were typed before it was drawn', () => {
    const { app, fake } = setUp()
    act(() => { fake.type('b'); app.setContent('restored'); fake.type('c'); fake.type('d') })
    nextTask()
    expect(app.content).toBe('restored')
    expect(fake.editor.getValue()).toBe('restored')
    act(() => fake.type('!'))
    expect(app.content).toBe('restored!')
    expect(fake.editor.getValue()).toBe('restored!')
  })

  it('shows text from elsewhere that matches what the learner had before typing', () => {
    const { app, fake } = setUp()
    act(() => { fake.type('b'); app.setContent('a') })
    expect(app.content).toBe('a')
    expect(fake.editor.getValue()).toBe('a')
  })

  it('goes back to the app text when the app refuses a change', () => {
    const { app, fake } = setUp()
    app.refuse = true
    act(() => fake.type('b'))
    expect(fake.editor.getValue()).toBe('a')
  })

  it('takes a long burst of changes in one task without piling up updates', () => {
    const { app, fake } = setUp()
    const letters = 'x'.repeat(300)
    act(() => { for (const letter of letters) fake.type(letter) })
    nextTask()
    expect(app.content).toBe('a' + letters)
    expect(fake.editor.getValue()).toBe('a' + letters)
    expect(app.sent).toBe(2)
  })

  it('sends letters still waiting to the file they were typed in', () => {
    const { app, fake } = setUp()
    act(() => { fake.type('b'); fake.type('c'); fake.open('two'); app.open('two', 'two') })
    nextTask()
    expect(app.typed.at(-1)).toEqual(['one', 'abc', 'ab'])
    expect(app.content).toBe('two')
    expect(fake.editor.getValue()).toBe('two')
  })

  it('sends letters still waiting when the editor closes', () => {
    const { app, fake } = setUp()
    act(() => { fake.type('b'); fake.type('c') })
    cleanup()
    expect(app.typed.at(-1)).toEqual(['one', 'abc', 'ab'])
  })

  it('leaves a newly opened file alone unless its text changed while it was closed', () => {
    const { app, fake } = setUp()
    act(() => { fake.open('two'); app.open('two', 'two') })
    expect(fake.editor.executeEdits).not.toHaveBeenCalled()
    act(() => fake.type('!'))
    expect(app.content).toBe('two!')
    act(() => { fake.open('ab'); app.open('one', 'restored') })
    expect(fake.editor.getValue()).toBe('restored')
  })

  it('replaces the value of a read-only editor', () => {
    const { app, fake } = setUp({ readOnly: true })
    act(() => app.setContent('review'))
    expect(fake.editor.setValue).toHaveBeenCalledExactlyOnceWith('review')
    expect(app.content).toBe('review')
  })

  it('renders typed letters before a click is handled', () => {
    const { app, fake } = setUp()
    const seen: string[] = []
    const button = document.body.appendChild(document.createElement('button'))
    button.addEventListener('click', () => seen.push(app.content))
    act(() => { fake.type('b'); button.click() })
    button.remove()
    expect(seen).toEqual(['ab'])
  })
})
