import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POSTHOG_NO_CAPTURE_CLASS, REPLAY_MASK_OUTPUT_CLASS, REPLAY_MASK_TEXT_SELECTOR } from '../lib/analytics'
import { RUNNER_STARTUP_TIMEOUT_MS } from '../lib/codeRunner'
import type { SqlRunnerRequest, SqlRunnerResponse } from '../workers/sqlRunnerProtocol'
import { SqlRunnerPanel } from './SqlRunnerPanel'

class FakeSqlWorker {
  static instances: FakeSqlWorker[] = []
  messages: SqlRunnerRequest[] = []
  messageListener: ((event: MessageEvent<SqlRunnerResponse>) => void) | null = null
  errorListener: ((event: ErrorEvent) => void) | null = null
  terminated = false

  constructor() {
    FakeSqlWorker.instances.push(this)
  }

  postMessage(message: SqlRunnerRequest) {
    this.messages.push(message)
  }

  terminate() {
    this.terminated = true
  }

  addEventListener(type: string, listener: EventListener) {
    if (type === 'message') this.messageListener = listener as (event: MessageEvent<SqlRunnerResponse>) => void
    if (type === 'error') this.errorListener = listener as (event: ErrorEvent) => void
  }

  removeEventListener(type: string, listener: EventListener) {
    if (type === 'message' && this.messageListener === listener) this.messageListener = null
    if (type === 'error' && this.errorListener === listener) this.errorListener = null
  }

  respond(message: SqlRunnerResponse) {
    this.messageListener?.({ data: message } as MessageEvent<SqlRunnerResponse>)
  }
}

const project = {
  id: 'sql-project',
  title: 'SQL Data Playground',
  kind: 'sql' as const,
  visibility: 'private' as const,
  organizationId: null,
  entryPath: 'main.sql',
  files: [
    { path: 'main.sql', language: 'sql' as const, content: 'SELECT name FROM learners;' },
    { path: 'schema.sql', language: 'sql' as const, content: 'CREATE TABLE learners (name TEXT);' },
    { path: 'seed.sql', language: 'sql' as const, content: "INSERT INTO learners VALUES ('Lina');" },
  ],
  createdAt: '2026-09-06T00:00:00.000Z',
  updatedAt: '2026-09-06T00:00:00.000Z',
}

describe('SqlRunnerPanel', () => {
  beforeEach(() => {
    FakeSqlWorker.instances = []
    vi.stubGlobal('Worker', FakeSqlWorker)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('renders query rows as an accessible table and reuses the project worker for reset', async () => {
    const user = userEvent.setup()
    const onRunComplete = vi.fn()
    const onRunStart = vi.fn()
    const view = render(<SqlRunnerPanel project={project} entryFile={project.files[0]} onRunStart={onRunStart} onRunComplete={onRunComplete} />)

    await user.click(screen.getByRole('button', { name: 'Run SQL' }))
    expect(onRunStart).toHaveBeenCalledOnce()
    expect(onRunStart).toHaveBeenCalledWith(project.files)
    const worker = FakeSqlWorker.instances[0]
    const run = worker.messages[0]
    expect(run.type).toBe('run')
    act(() => {
      worker.respond({ id: run.id, type: 'started', action: 'run' })
      worker.respond({
        id: run.id,
        type: 'result',
        durationMs: 18,
        result: { columns: ['name'], rows: [['Lina']], rowCount: 1, rowsTruncated: false, changeCount: 0, statementCount: 1, databaseReset: true },
      })
    })

    expect(screen.getByRole('region', { name: 'Query result, 1 row' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'name' })).toBeTruthy()
    expect(screen.getByRole('cell', { name: 'Lina' })).toBeTruthy()
    expect(onRunComplete).toHaveBeenCalledWith({ status: 'success', stdout: 'name\nLina', stderr: '', durationMs: 18 })

    await user.click(screen.getByRole('button', { name: 'Reset database' }))
    const reset = worker.messages.at(-1)!
    expect(reset.type).toBe('reset')
    act(() => {
      worker.respond({ id: reset.id, type: 'started', action: 'reset' })
      worker.respond({ id: reset.id, type: 'result', durationMs: 8, tableCount: 1 })
    })
    expect(screen.getByText('Database reset from schema.sql and seed.sql · 1 table ready')).toBeTruthy()
    expect(FakeSqlWorker.instances).toHaveLength(1)

    view.unmount()
    expect(worker.terminated).toBe(true)
    expect(worker.messageListener).toBeNull()
    expect(worker.errorListener).toBeNull()
  })

  it('names the configured entry file in the empty-state guidance', () => {
    const queryProject = { ...project, entryPath: 'query.sql', files: [{ ...project.files[0], path: 'query.sql' }, ...project.files.slice(1)] }
    render(<SqlRunnerPanel project={queryProject} entryFile={queryProject.files[0]} />)

    expect(screen.getByText(/Run query\.sql to query the project database/)).toBeTruthy()
  })

  it('takes learners directly to the schema and starter rows', async () => {
    const user = userEvent.setup()
    const onOpenFile = vi.fn()
    render(<SqlRunnerPanel project={project} entryFile={project.files[0]} onOpenFile={onOpenFile} />)

    expect(screen.getByText('What can I query?')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'View schema' }))
    await user.click(screen.getByRole('button', { name: 'View starter rows' }))

    expect(onOpenFile).toHaveBeenNthCalledWith(1, 'schema.sql')
    expect(onOpenFile).toHaveBeenNthCalledWith(2, 'seed.sql')
  })

  it('shows a SQL-specific error and sends it to Coach', async () => {
    const user = userEvent.setup()
    const onRunComplete = vi.fn()
    const onErrorAdviceChange = vi.fn()
    render(<SqlRunnerPanel project={project} entryFile={project.files[0]} onRunComplete={onRunComplete} onErrorAdviceChange={onErrorAdviceChange} />)

    await user.click(screen.getByRole('button', { name: 'Run SQL' }))
    const worker = FakeSqlWorker.instances[0]
    const run = worker.messages[0]
    act(() => {
      worker.respond({ id: run.id, type: 'started', action: 'run' })
      worker.respond({ id: run.id, type: 'result', durationMs: 9, error: 'no such table: missing_table' })
    })

    expect(screen.getByRole('alert').textContent).toContain('no such table: missing_table')
    expect(onRunComplete).toHaveBeenCalledWith({ status: 'error', stdout: '', stderr: 'no such table: missing_table', durationMs: 9, failurePhase: 'execution' })
    expect(onErrorAdviceChange).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'sql', advice: expect.objectContaining({ title: 'SQLite cannot find that table' }) }))
  })

  it('gives runtime recovery for SQL startup timeout', () => {
    vi.useFakeTimers()
    const onErrorAdviceChange = vi.fn()
    render(<SqlRunnerPanel project={project} entryFile={project.files[0]} onErrorAdviceChange={onErrorAdviceChange} />)
    act(() => window.dispatchEvent(new Event('hafa-code-run-active-project')))
    act(() => vi.advanceTimersByTime(RUNNER_STARTUP_TIMEOUT_MS))
    expect(onErrorAdviceChange).toHaveBeenLastCalledWith(expect.objectContaining({ advice: expect.objectContaining({ title: 'The browser runtime could not start', location: null }) }))
  })

  it('preserves SQL project validation before the runtime starts', () => {
    const onErrorAdviceChange = vi.fn()
    const onRunComplete = vi.fn()
    render(<SqlRunnerPanel project={project} entryFile={project.files[0]} onErrorAdviceChange={onErrorAdviceChange} onRunComplete={onRunComplete} />)
    act(() => window.dispatchEvent(new Event('hafa-code-run-active-project')))
    const worker = FakeSqlWorker.instances[0]
    const request = worker.messages[0]
    act(() => worker.respond({ id: request.id, type: 'result', durationMs: 1, errorKind: 'validation', error: 'SQL entry file not found: main.sql' }))
    expect(onRunComplete).toHaveBeenCalledWith(expect.objectContaining({ failurePhase: 'validation', stderr: 'SQL entry file not found: main.sql' }))
    expect(onErrorAdviceChange).toHaveBeenLastCalledWith(expect.objectContaining({ advice: expect.objectContaining({ location: 'main.sql', title: 'Let’s decode this sql error' }) }))
  })

  it('terminates the database worker when a learner stops a query', async () => {
    const user = userEvent.setup()
    const onRunCancel = vi.fn()
    const onRunComplete = vi.fn()
    render(<SqlRunnerPanel project={project} entryFile={project.files[0]} onRunCancel={onRunCancel} onRunComplete={onRunComplete} />)

    await user.click(screen.getByRole('button', { name: 'Run SQL' }))
    const worker = FakeSqlWorker.instances[0]
    const run = worker.messages[0]
    act(() => worker.respond({ id: run.id, type: 'started', action: 'run' }))
    await user.click(screen.getByRole('button', { name: 'Stop' }))

    expect(worker.messages).toContainEqual({ id: run.id, type: 'abort' })
    expect(worker.terminated).toBe(true)
    expect(onRunCancel).toHaveBeenCalledOnce()
    expect(onRunComplete).toHaveBeenCalledWith(expect.objectContaining({ status: 'stopped', stderr: 'SQL execution stopped.' }))
    expect(screen.getByRole('alert').textContent).toContain('SQL execution stopped.')
    expect(screen.getByRole('alert').textContent).not.toMatch(/decode|could not start/)
  })

  it('recovers when the browser cannot create a SQLite worker', async () => {
    const user = userEvent.setup()
    const onRunComplete = vi.fn()
    vi.stubGlobal('Worker', class {
      constructor() {
        throw new Error('Worker creation blocked')
      }
    })
    render(<SqlRunnerPanel project={project} entryFile={project.files[0]} onRunComplete={onRunComplete} />)

    await user.click(screen.getByRole('button', { name: 'Run SQL' }))

    expect(screen.getByRole('alert').textContent).toContain('Worker creation blocked')
    expect(onRunComplete).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', stderr: 'Worker creation blocked' }))
    expect(screen.getByRole('button', { name: 'Run SQL' })).toBeTruthy()
  })

  it('recovers when the browser rejects the first worker message', async () => {
    const user = userEvent.setup()
    const onRunComplete = vi.fn()
    class RejectingSqlWorker extends FakeSqlWorker {
      postMessage() {
        throw new Error('Worker messaging blocked')
      }
    }
    vi.stubGlobal('Worker', RejectingSqlWorker)
    render(<SqlRunnerPanel project={project} entryFile={project.files[0]} onRunComplete={onRunComplete} />)

    await user.click(screen.getByRole('button', { name: 'Run SQL' }))

    expect(screen.getByRole('alert').textContent).toContain('Worker messaging blocked')
    expect(onRunComplete).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', stderr: 'Worker messaging blocked' }))
    expect(FakeSqlWorker.instances[0].terminated).toBe(true)
    expect(screen.getByRole('button', { name: 'Run SQL' })).toBeTruthy()
  })

  it('marks SQL query result and error containers for replay masking and autocapture exclusion', async () => {
    const user = userEvent.setup()
    const { container } = render(<SqlRunnerPanel project={project} entryFile={project.files[0]} />)
    const stage = container.querySelector('.sql-result-stage')
    expect(stage).toBeTruthy()
    expect(stage?.classList.contains(REPLAY_MASK_OUTPUT_CLASS)).toBe(true)
    expect(stage?.classList.contains(POSTHOG_NO_CAPTURE_CLASS)).toBe(true)
    expect(stage?.matches(REPLAY_MASK_TEXT_SELECTOR)).toBe(true)

    await user.click(screen.getByRole('button', { name: 'Run SQL' }))
    const worker = FakeSqlWorker.instances[0]
    const firstRun = worker.messages[0]
    act(() => {
      worker.respond({ id: firstRun.id, type: 'started', action: 'run' })
      worker.respond({
        id: firstRun.id,
        type: 'result',
        durationMs: 12,
        result: { columns: ['name'], rows: [['Lina']], rowCount: 1, rowsTruncated: false, changeCount: 0, statementCount: 1, databaseReset: true },
      })
    })
    const cell = screen.getByRole('cell', { name: 'Lina' })
    expect(cell.closest(`.${REPLAY_MASK_OUTPUT_CLASS}`)).toBe(stage)
    expect(cell.closest(`.${POSTHOG_NO_CAPTURE_CLASS}`)).toBe(stage)

    await user.click(screen.getByRole('button', { name: 'Run SQL' }))
    const errorRun = worker.messages.at(-1)!
    act(() => {
      worker.respond({ id: errorRun.id, type: 'started', action: 'run' })
      worker.respond({ id: errorRun.id, type: 'result', durationMs: 7, error: 'no such table: missing_table' })
    })
    const errorText = screen.getByText(/no such table: missing_table/)
    expect(errorText.closest(`.${REPLAY_MASK_OUTPUT_CLASS}`)).toBe(stage)
    expect(errorText.closest(`.${POSTHOG_NO_CAPTURE_CLASS}`)).toBe(stage)
  })
})
