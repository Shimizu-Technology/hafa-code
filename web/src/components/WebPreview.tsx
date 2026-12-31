import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Globe, Play, RefreshCw } from 'lucide-react'
import { REPLAY_MASK_OUTPUT_CLASSES } from '../lib/analytics'
import { buildHtmlPreview, previewForRun, type ProjectFile } from '../lib/codeRunner'
import { coachRunnerError, type ErrorCoachContext } from '../lib/errorCoach'
import { notePreviewEnded, notePreviewStarted, previewIsUnfinished } from '../lib/unfinishedPreviews'

interface PreviewConsoleMessage {
  source: 'hafa-code-preview-console'
  level: 'log' | 'warn' | 'error'
  message: string
  path?: string
  line?: number
}

function isPreviewConsoleLevel(level: unknown): level is PreviewConsoleMessage['level'] {
  return level === 'log' || level === 'warn' || level === 'error'
}

type WebPreviewProps = {
  projectId: string
  files: ProjectFile[]
  entryPath: string
  onErrorAdviceChange?: (context: ErrorCoachContext) => void
}

export function WebPreview({ projectId, files, entryPath, onErrorAdviceChange }: WebPreviewProps) {
  // Looked up once, when the preview opens. Until Run is pressed it shows nothing.
  const [waiting, setWaiting] = useState(() => previewIsUnfinished(projectId))
  const waitedRef = useRef(false)
  const runRef = useRef('')
  const draftPreview = useMemo(() => buildHtmlPreview(files, entryPath), [entryPath, files])
  const [renderedPreview, setRenderedPreview] = useState(() => draftPreview)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const previewPortRef = useRef<MessagePort | null>(null)
  const filesRef = useRef(files)
  const [consoleMessages, setConsoleMessages] = useState<PreviewConsoleMessage[]>([])
  const previewFrameUrl = useMemo(() => `/preview-frame.html?parent=${encodeURIComponent(window.location.origin)}`, [])
  const previewIsStale = draftPreview !== renderedPreview
  const latestError = useMemo(
    () => [...consoleMessages].reverse().find((message) => message.level === 'error'),
    [consoleMessages],
  )
  const errorAdvice = useMemo(() => latestError ? coachRunnerError('web', entryPath, {
    status: 'error', stdout: '', stderr: latestError.message, durationMs: 0,
  }, latestError.path ? { path: latestError.path, ...(latestError.line ? { line: latestError.line } : {}) } : undefined) : null, [entryPath, latestError])

  useEffect(() => {
    onErrorAdviceChange?.(errorAdvice ? { advice: errorAdvice, kind: 'web' } : null)
  }, [errorAdvice, onErrorAdviceChange])

  useEffect(() => {
    filesRef.current = files
  }, [files])

  const sendPreviewToFrame = useCallback((html: string) => {
    if (!previewPortRef.current) return
    const run = crypto.randomUUID()
    // This page takes the place of the one before it, which will not report any more.
    notePreviewEnded(runRef.current)
    notePreviewStarted(projectId, run, waitedRef.current)
    runRef.current = run
    waitedRef.current = false
    previewPortRef.current.postMessage({
      source: 'hafa-code-preview-update',
      html: previewForRun(html, run),
    })
  }, [projectId])

  const refreshPreview = useCallback(() => {
    if (waiting) waitedRef.current = true
    setWaiting(false)
    setRenderedPreview(draftPreview)
    setConsoleMessages([])
    sendPreviewToFrame(draftPreview)
  }, [draftPreview, sendPreviewToFrame, waiting])

  const connectPreviewPort = useCallback((port: MessagePort) => {
    previewPortRef.current?.close()
    previewPortRef.current = port

    port.onmessage = (event) => {
      const message = event.data as Partial<Omit<PreviewConsoleMessage, 'source'>> & { source?: string; run?: string }
      if (message.source === 'hafa-code-preview-loaded') {
        // Only its own run: the same project may be running in another tab.
        if (typeof message.run === 'string') notePreviewEnded(message.run)
        return
      }
      if (message.source !== 'hafa-code-preview-console' || !message.level || !message.message) return
      const level = message.level
      if (!isPreviewConsoleLevel(level)) return

      const nextMessage: PreviewConsoleMessage = {
        source: 'hafa-code-preview-console',
        level,
        message: String(message.message),
        ...(typeof message.path === 'string' && filesRef.current.some((file) => file.path === message.path)
          ? { path: message.path, ...(Number.isInteger(message.line) && Number(message.line) > 0 ? { line: Number(message.line) } : {}) }
          : {}),
      }
      setConsoleMessages((current) => [
        ...current,
        nextMessage,
      ].slice(-20))
    }
    port.start()

    sendPreviewToFrame(renderedPreview)
  }, [renderedPreview, sendPreviewToFrame])

  useEffect(() => {
    const handlePreviewConnect = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return

      const message = event.data as { source?: string }
      const port = event.ports[0]
      if (message.source !== 'hafa-code-preview-connect' || !port) return

      connectPreviewPort(port)
    }

    window.addEventListener('message', handlePreviewConnect)
    return () => window.removeEventListener('message', handlePreviewConnect)
  }, [connectPreviewPort])

  useEffect(() => () => {
    previewPortRef.current?.close()
    previewPortRef.current = null
  }, [])

  return (
    <section className="panel preview-panel">
      <div className="panel-header runner-header">
        <div className="runner-title">
          <h2><Globe size={18} aria-hidden="true" /> Preview</h2>
          <p className="helper-text">{previewIsStale ? 'You have changes the preview has not shown yet.' : 'Your page runs in a sandboxed frame.'}</p>
        </div>
        <button className={waiting || previewIsStale ? 'primary' : 'secondary'} type="button" onClick={refreshPreview} data-hafa-run-button>
          {waiting ? <><Play size={16} aria-hidden="true" /> Run</> : <><RefreshCw size={16} aria-hidden="true" /> Refresh</>}
        </button>
      </div>
      {waiting ? (
        <div className="preview-waiting">
          <p><strong>Check your loops, then press Run.</strong> A loop that never ends can freeze this page, so it waits for you.</p>
        </div>
      ) : (
        <iframe
          ref={iframeRef}
          className={REPLAY_MASK_OUTPUT_CLASSES}
          title="Web preview"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          src={previewFrameUrl}
        />
      )}
      <div className="preview-console" aria-live="polite">
        <div className="preview-console-header">
          <span>Browser console</span>
          {consoleMessages.length > 0 && (
            <button className="ghost compact" type="button" onClick={() => setConsoleMessages([])}>Clear</button>
          )}
        </div>
        <div className={`preview-console-messages ${REPLAY_MASK_OUTPUT_CLASSES}`}>
          {consoleMessages.length === 0 ? (
            <p>No console messages yet.</p>
          ) : (
            consoleMessages.map((message, index) => (
              <pre key={`${message.level}-${index}`} className={`preview-console-line ${message.level}`}>{message.message}</pre>
            ))
          )}
        </div>
      </div>
    </section>
  )
}
