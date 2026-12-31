import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Database, Loader2, Play, RotateCcw, Square } from 'lucide-react'
import { REPLAY_MASK_OUTPUT_CLASSES } from '../lib/analytics'
import { RUNNER_STARTUP_TIMEOUT_MS, RUNNER_TIMEOUT_MS, type ProjectFile, type SavedProject } from '../lib/codeRunner'
import { coachRunnerError, type ErrorCoachContext } from '../lib/errorCoach'
import type { RunnerOutcome } from '../lib/runnerOutcome'
import { emptyEntryHint, entryFileIsEmpty } from '../lib/workspace'
import type { SqlQueryResult, SqlRunnerRequest, SqlRunnerResponse } from '../workers/sqlRunnerProtocol'

type SqlStatus = 'idle' | 'loading' | 'running' | 'success' | 'error' | 'stopped'
type SqlAction = 'run' | 'reset'

interface SqlRunnerPanelProps {
  project: SavedProject
  entryFile: ProjectFile
  onOpenFile?: (path: string) => void
  onRunCancel?: () => void
  /** Called when a run starts, with the files it was given; editing during the run does not change them. */
  onRunStart?: (files: SavedProject['files']) => void
  onRunComplete?: (outcome: RunnerOutcome) => void
  onErrorAdviceChange?: (context: ErrorCoachContext) => void
}

function displayCell(value: string | number | null) {
  return value === null ? 'NULL' : String(value)
}

function resultAsText(result: SqlQueryResult) {
  if (!result.columns.length) return `${result.changeCount} row${result.changeCount === 1 ? '' : 's'} changed`
  return [result.columns.join(' | '), ...result.rows.map((row) => row.map(displayCell).join(' | '))].join('\n')
}

export function SqlRunnerPanel({ project, entryFile, onOpenFile, onRunCancel, onRunStart, onRunComplete, onErrorAdviceChange }: SqlRunnerPanelProps) {
  const [status, setStatus] = useState<SqlStatus>('idle')
  const [result, setResult] = useState<SqlQueryResult | null>(null)
  const [error, setError] = useState('')
  const [failurePhase, setFailurePhase] = useState<RunnerOutcome['failurePhase']>()
  const phaseRef = useRef<RunnerOutcome['failurePhase']>('startup')
  const [durationMs, setDurationMs] = useState<number | null>(null)
  const [resetNotice, setResetNotice] = useState('')
  const [action, setAction] = useState<SqlAction>('run')
  const workerRef = useRef<Worker | null>(null)
  const requestIdRef = useRef<string | null>(null)
  const actionRef = useRef<SqlAction>('run')
  const timerRef = useRef<number | null>(null)
  const startedAtRef = useRef<number | null>(null)
  const detachWorkerListenersRef = useRef<() => void>(() => {})
  const runRef = useRef<() => void>(() => {})
  const onRunCancelRef = useRef(onRunCancel)
  const onRunStartRef = useRef(onRunStart)
  const onRunCompleteRef = useRef(onRunComplete)

  useEffect(() => {
    onRunCancelRef.current = onRunCancel
    onRunStartRef.current = onRunStart
    onRunCompleteRef.current = onRunComplete
  }, [onRunCancel, onRunStart, onRunComplete])

  const clearTimer = useCallback(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current)
    timerRef.current = null
  }, [])

  const destroyWorker = useCallback(() => {
    clearTimer()
    const worker = workerRef.current
    const requestId = requestIdRef.current
    if (worker && requestId) {
      try {
        worker.postMessage({ id: requestId, type: 'abort' } satisfies SqlRunnerRequest)
      } catch {
        // A worker that already failed cannot receive cleanup messages; termination below is sufficient.
      }
    }
    detachWorkerListenersRef.current()
    detachWorkerListenersRef.current = () => {}
    worker?.terminate()
    workerRef.current = null
    requestIdRef.current = null
  }, [clearTimer])

  const finishWithError = useCallback((message: string, nextStatus: SqlStatus = 'error') => {
    setFailurePhase(phaseRef.current)
    clearTimer()
    requestIdRef.current = null
    const elapsed = startedAtRef.current === null ? 0 : Math.round(performance.now() - startedAtRef.current)
    setStatus(nextStatus)
    setError(message)
    setResult(null)
    setDurationMs(elapsed)
    if (actionRef.current === 'run') {
      onRunCompleteRef.current?.({ status: nextStatus === 'stopped' ? 'stopped' : 'error', stdout: '', stderr: message, durationMs: elapsed, failurePhase: phaseRef.current })
    }
    startedAtRef.current = null
  }, [clearTimer])

  const getWorker = useCallback(() => {
    if (workerRef.current) return workerRef.current
    const worker = new Worker(new URL('../workers/sqlRunner.worker.ts', import.meta.url), { type: 'module' })
    const handleMessage = (event: MessageEvent<SqlRunnerResponse>) => {
      if (event.data.id !== requestIdRef.current) return
      if (event.data.type === 'started') {
        phaseRef.current = 'execution'
        clearTimer()
        setStatus('running')
        timerRef.current = window.setTimeout(() => {
          destroyWorker()
          finishWithError(`SQL execution stopped after ${RUNNER_TIMEOUT_MS}ms.`, 'error')
        }, RUNNER_TIMEOUT_MS + 250)
        return
      }

      clearTimer()
      requestIdRef.current = null
      setDurationMs(event.data.durationMs)
      if (event.data.error) {
        const nextPhase = event.data.errorKind === 'validation' ? 'validation' : phaseRef.current
        setFailurePhase(nextPhase)
        setStatus('error')
        setError(event.data.error)
        setResult(null)
        if (actionRef.current === 'run') {
          onRunCompleteRef.current?.({ status: 'error', stdout: '', stderr: event.data.error, durationMs: event.data.durationMs, failurePhase: nextPhase })
        }
      } else if (actionRef.current === 'reset') {
        setStatus('success')
        setError('')
        setResult(null)
        setResetNotice(`Database reset from schema.sql and seed.sql · ${event.data.tableCount ?? 0} table${event.data.tableCount === 1 ? '' : 's'} ready`)
      } else if (event.data.result) {
        setStatus('success')
        setError('')
        setResult(event.data.result)
        setResetNotice(event.data.result.databaseReset ? 'Schema or seed changed, so the database was rebuilt before this run.' : '')
        onRunCompleteRef.current?.({ status: 'success', stdout: resultAsText(event.data.result), stderr: '', durationMs: event.data.durationMs })
      }
      startedAtRef.current = null
    }
    const handleError = (event: ErrorEvent) => {
      if (!requestIdRef.current) return
      const message = event.message || 'The SQLite browser worker stopped unexpectedly.'
      destroyWorker()
      finishWithError(message)
    }
    worker.addEventListener('message', handleMessage)
    worker.addEventListener('error', handleError)
    detachWorkerListenersRef.current = () => {
      worker.removeEventListener('message', handleMessage)
      worker.removeEventListener('error', handleError)
    }
    workerRef.current = worker
    return worker
  }, [clearTimer, destroyWorker, finishWithError])

  const start = useCallback((action: SqlAction) => {
    if (requestIdRef.current) return
    const requestId = crypto.randomUUID()
    requestIdRef.current = requestId
    actionRef.current = action
    if (action === 'run') onRunStartRef.current?.(project.files)
    setAction(action)
    startedAtRef.current = performance.now()
    setStatus('loading')
    phaseRef.current = 'startup'
    setFailurePhase(undefined)
    setError('')
    setResetNotice('')
    if (action === 'run') setResult(null)
    timerRef.current = window.setTimeout(() => {
      destroyWorker()
      finishWithError('The SQLite runtime took too long to load. Check your connection, then try again.')
    }, RUNNER_STARTUP_TIMEOUT_MS)

    try {
      const worker = getWorker()
      worker.postMessage(action === 'run'
        ? { id: requestId, type: 'run', entryPath: entryFile.path, files: project.files }
        : { id: requestId, type: 'reset', files: project.files } satisfies SqlRunnerRequest)
    } catch (workerError) {
      destroyWorker()
      finishWithError(workerError instanceof Error ? workerError.message : 'The SQLite browser worker could not start.')
    }
  }, [destroyWorker, entryFile.path, finishWithError, getWorker, project.files])

  const stop = () => {
    onRunCancelRef.current?.()
    destroyWorker()
    finishWithError('SQL execution stopped.', 'stopped')
  }

  useEffect(() => {
    runRef.current = () => start('run')
  }, [start])

  useEffect(() => {
    const handleRun = () => runRef.current()
    const handleCancel = () => {
      if (requestIdRef.current) stop()
    }
    window.addEventListener('hafa-code-run-active-project', handleRun)
    window.addEventListener('hafa-code-cancel-active-run', handleCancel)
    return () => {
      window.removeEventListener('hafa-code-run-active-project', handleRun)
      window.removeEventListener('hafa-code-cancel-active-run', handleCancel)
    }
  })

  useEffect(() => () => {
    const cancelled = requestIdRef.current !== null
    destroyWorker()
    if (cancelled) onRunCancelRef.current?.()
  }, [destroyWorker])

  const advice = useMemo(() => error && status !== 'stopped'
    ? coachRunnerError('sql', entryFile.path, { status: 'error', stdout: '', stderr: error, durationMs: durationMs ?? 0, failurePhase })
    : null, [durationMs, entryFile.path, error, failurePhase, status])

  useEffect(() => {
    onErrorAdviceChange?.(advice ? { advice, kind: 'sql' } : null)
  }, [advice, onErrorAdviceChange])

  const busy = status === 'loading' || status === 'running'
  const entryIsEmpty = entryFileIsEmpty(entryFile)
  const emptyHintId = useId()
  const rowLabel = result ? `${result.rowCount} row${result.rowCount === 1 ? '' : 's'}` : ''
  const schemaFile = project.files.find((file) => file.path === 'schema.sql')
  const seedFile = project.files.find((file) => file.path === 'seed.sql')

  return (
    <section className="panel output-panel sql-output-panel" data-run-status={status}>
      <div className="panel-header runner-header">
        <div className="runner-title">
          <h2><Database size={18} aria-hidden="true" /> Results</h2>
          <p className="helper-text">A private SQLite database for this project. Editing schema.sql or seed.sql rebuilds it.</p>
        </div>
        <div className="sql-runner-actions">
          <button className="secondary" type="button" onClick={() => start('reset')} disabled={busy}>
            <RotateCcw size={16} /> Reset database
          </button>
          {busy ? (
            <button className="secondary" type="button" onClick={stop} data-hafa-run-button><Square size={16} aria-hidden="true" /> Stop</button>
          ) : (
            <button className="primary" type="button" onClick={() => start('run')} disabled={entryIsEmpty} aria-describedby={entryIsEmpty ? emptyHintId : undefined} data-hafa-run-button><Play size={16} aria-hidden="true" /> Run SQL</button>
          )}
        </div>
      </div>

      {entryIsEmpty && !busy && <p className="run-empty-hint" id={emptyHintId}>{emptyEntryHint(entryFile.path)}</p>}

      <div className="sql-workspace-map" aria-label="SQL database setup">
        <div>
          <p className="eyebrow">What can I query?</p>
          <p><strong>schema.sql</strong> defines the tables and columns. <strong>seed.sql</strong> shows the starting rows. <strong>{entryFile.path}</strong> is the query that runs.</p>
        </div>
        <div className="sql-workspace-map-actions">
          <button className="secondary compact" type="button" onClick={() => onOpenFile?.('schema.sql')} disabled={!schemaFile || !onOpenFile}>
            View schema
          </button>
          <button className="secondary compact" type="button" onClick={() => onOpenFile?.('seed.sql')} disabled={!seedFile || !onOpenFile}>
            View starter rows
          </button>
        </div>
      </div>

      <div className={`sql-result-stage ${REPLAY_MASK_OUTPUT_CLASSES}`} aria-live="polite">
        {busy && (
          <div className="runner-progress" role="status">
            <Loader2 className="spin" size={18} />
            <div><strong>{status === 'loading' ? 'Preparing SQLite…' : action === 'reset' ? 'Resetting database…' : `Running ${entryFile.path}…`}</strong><span>The first run downloads SQLite. Later queries start faster.</span></div>
          </div>
        )}
        {!busy && error && <div className="sql-message error" role="alert"><strong>SQLite could not run this SQL.</strong><pre>{error}</pre>{advice && <p><b>{advice.title}.</b> {advice.explanation}</p>}</div>}
        {!busy && resetNotice && <p className="sql-message success">{resetNotice}</p>}
        {!busy && result && result.columns.length > 0 && (
          <div className="sql-table-region" role="region" aria-label={`Query result, ${rowLabel}`} tabIndex={0}>
            <table>
              <caption>Query result · {rowLabel}{result.rowsTruncated ? ` · showing first ${result.rows.length}` : ''}</caption>
              <thead><tr>{result.columns.map((column, index) => <th key={`${column}-${index}`} scope="col">{column}</th>)}</tr></thead>
              <tbody>
                {result.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((value, columnIndex) => <td key={columnIndex} className={value === null ? 'sql-null' : ''}>{displayCell(value)}</td>)}</tr>)}
              </tbody>
            </table>
            {result.rowCount === 0 && <p className="sql-empty-result">The query ran successfully and returned 0 rows.</p>}
          </div>
        )}
        {!busy && result && result.columns.length === 0 && (
          <div className="sql-message success"><strong>Statement complete.</strong><span>{result.changeCount} row{result.changeCount === 1 ? '' : 's'} changed across {result.statementCount} statement{result.statementCount === 1 ? '' : 's'}.</span></div>
        )}
        {!busy && !error && !result && !resetNotice && (
          <div className="empty-output"><p>Run {entryFile.path} to query the project database. Use the setup links above whenever you need to check its shape or starter data.</p></div>
        )}
      </div>

      <div className="terminal-footer" data-dock-avoid>
        <span>{busy ? status === 'loading' ? 'Loading runtime' : 'Running' : status === 'idle' ? 'Ready' : status === 'success' ? 'Query finished' : status === 'error' ? 'Error' : status}</span>
        <span className="terminal-footer-detail">{durationMs === null ? `${RUNNER_TIMEOUT_MS / 1000}s query limit` : `Ran in ${durationMs} ms`}</span>
      </div>
    </section>
  )
}
