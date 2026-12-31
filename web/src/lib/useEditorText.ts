import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type * as MonacoApi from 'monaco-editor'
import { LEAVING_EVENT } from './workspaceOpening'

type Editor = Pick<MonacoApi.editor.IStandaloneCodeEditor, 'executeEdits' | 'getModel' | 'getValue' | 'pushUndoStop' | 'setValue'>

type EditorTextOptions = {
  /** Names the open file; another file (or project) is another document. */
  document: string
  /** The open file's text as the app has it. */
  content: string
  /** Goes up when the app replaces this text on purpose, so that counts even if the text is the same. */
  revision: number
  readOnly: boolean
  /** A typed change, with the app text it was made on. */
  onType: (content: string, basedOn: string) => void
  /** The page closes, or its account leaves, and all that was typed has been passed on. */
  onLeave?: () => void
}

/**
 * Keeps the editor and the app on the same text.
 *
 * On a slow computer the app renders a letter only after the next ones are typed. If that late
 * render were put into the editor, the newer letters would be gone. So typed text only goes from
 * the editor to the app; the editor takes text back only when it came from somewhere else, such
 * as a restored checkpoint. Typed text is sent in numbered steps, and `rendered` says how many of
 * them are in the `content` of this render, so its own older text is never mistaken for new text.
 */
export function useEditorText({ document, content, revision, readOnly, onType, onLeave }: EditorTextOptions) {
  const editorRef = useRef<Editor | null>(null)
  const showingRef = useRef(false)
  const [rendered, setRendered] = useState(0)
  const [, setCommit] = useState(0)
  // texts[0] is what the app should hold after `first` steps, texts[1] after one more, …
  const sentRef = useRef({ document, revision, first: 0, texts: [content] })
  const waitingRef = useRef<{ content: string; onType: EditorTextOptions['onType'] } | null>(null)
  const timerRef = useRef(0)

  /** Sends the newest typed text, at most once per browser task: React refuses long runs of updates without a pause. */
  const sendTyped = useCallback(function send() {
    const waiting = waitingRef.current
    if (!waiting) return
    waitingRef.current = null
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => { timerRef.current = 0; send() })
    const { first, texts } = sentRef.current
    const basedOn = texts[texts.length - 1]
    texts.push(waiting.content)
    setRendered(first + texts.length - 1)
    waiting.onType(waiting.content, basedOn)
  }, [])

  const show = useCallback((text: string) => {
    const editor = editorRef.current
    const model = editor?.getModel()
    if (!editor || !model || editor.getValue() === text) return
    showingRef.current = true
    try {
      if (readOnly) editor.setValue(text)
      else {
        // An edit, not a new value, so the learner can undo it.
        editor.executeEdits('', [{ range: model.getFullModelRange(), text, forceMoveMarkers: true }])
        editor.pushUndoStop()
      }
    } finally {
      showingRef.current = false
    }
  }, [readOnly])

  // Runs after every render: each one may bring typed text back, or text from elsewhere.
  useEffect(() => {
    const sent = sentRef.current
    sent.texts.splice(0, rendered - sent.first)
    sent.first = rendered
    if (sent.document === document && sent.revision === revision && sent.texts[0] === content) return
    // Letters still waiting belong to the file that was open, or to the text this replaces.
    if (sent.document === document) waitingRef.current = null
    else sendTyped()
    // The app refuses steps typed on the text this replaces, so they end here too.
    sent.document = document
    sent.revision = revision
    sent.texts.fill(content)
    show(content)
  })

  const handleChange = (value: string | undefined) => {
    if (showingRef.current) return
    waitingRef.current = { content: value ?? '', onType }
    if (!timerRef.current) sendTyped()
  }

  const handleMount = (editor: Editor) => {
    editorRef.current = editor
    const { texts } = sentRef.current
    show(texts[texts.length - 1])
  }

  /** Renders anything typed that the app has not rendered yet, so Run, Copy and Share use it. */
  const commitTyped = useCallback(() => {
    sendTyped()
    if (sentRef.current.texts.length > 1) flushSync(() => setCommit((count) => count + 1))
  }, [sendTyped])

  // Before the app lets go of the text.
  useLayoutEffect(() => sendTyped, [sendTyped])

  useEffect(() => {
    // Before the page goes away. No timer runs after this, and a slow computer may not get to draw the page once
    // more, so the app stores the text in this same step: the browser lets the page draw between two of them.
    const leave = () => {
      sendTyped()
      onLeave?.()
    }
    window.addEventListener('pagehide', leave, true)
    window.addEventListener(LEAVING_EVENT, leave)
    return () => {
      window.removeEventListener('pagehide', leave, true)
      window.removeEventListener(LEAVING_EVENT, leave)
    }
  }, [onLeave, sendTyped])

  useEffect(() => {
    // Before any button hears the click, including one made from the keyboard.
    window.addEventListener('click', commitTyped, true)
    const commitWhenHidden = () => { if (window.document.visibilityState === 'hidden') commitTyped() }
    window.addEventListener('visibilitychange', commitWhenHidden, true)
    return () => {
      window.removeEventListener('click', commitTyped, true)
      window.removeEventListener('visibilitychange', commitWhenHidden, true)
    }
  }, [commitTyped])

  return { commitTyped, handleChange, handleMount }
}
