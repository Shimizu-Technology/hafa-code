import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { POSTHOG_NO_CAPTURE_CLASS, REPLAY_MASK_OUTPUT_CLASS, REPLAY_MASK_TEXT_SELECTOR } from '../lib/analytics'
import { copyPreviewNote, previewIsUnfinished } from '../lib/unfinishedPreviews'
import { WebPreview } from './WebPreview'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

it('sends Web console errors to the learning coach with source context', () => {
  const onErrorAdviceChange = vi.fn()
  let receiveMessage: ((event: MessageEvent) => void) | null = null
  const port = {
    close: vi.fn(),
    postMessage: vi.fn(),
    start: vi.fn(),
    get onmessage() { return receiveMessage },
    set onmessage(listener) { receiveMessage = listener },
  } as unknown as MessagePort

  render(<WebPreview
    projectId="p"
    entryPath="index.html"
    files={[
      { path: 'index.html', language: 'html', content: '<h1>Test</h1>' },
      { path: 'script.js', language: 'javascript', content: 'console.log(button)' },
      { path: 'feature.js', language: 'javascript', content: 'console.log(feature)' },
    ]}
    onErrorAdviceChange={onErrorAdviceChange}
  />)
  const frame = screen.getByTitle('Web preview') as HTMLIFrameElement
  act(() => window.dispatchEvent(new MessageEvent('message', {
    data: { source: 'hafa-code-preview-connect' },
    source: frame.contentWindow,
    ports: [port],
  })))
  act(() => receiveMessage?.({
    data: { source: 'hafa-code-preview-console', level: 'error', message: 'ReferenceError: feature is not defined', path: 'feature.js', line: 7 },
  } as MessageEvent))

  expect(onErrorAdviceChange).toHaveBeenLastCalledWith(expect.objectContaining({
    kind: 'web',
    advice: expect.objectContaining({
      title: 'The page script cannot find that name',
      location: 'feature.js · line 7',
      guideTopicId: 'web-dom-events',
    }),
  }))
})

it('uses neutral entry-file context when a project with multiple scripts reports no source', () => {
  const onErrorAdviceChange = vi.fn()
  let receiveMessage: ((event: MessageEvent) => void) | null = null
  const port = {
    close: vi.fn(),
    postMessage: vi.fn(),
    start: vi.fn(),
    get onmessage() { return receiveMessage },
    set onmessage(listener) { receiveMessage = listener },
  } as unknown as MessagePort

  render(<WebPreview
    projectId="p"
    entryPath="index.html"
    files={[
      { path: 'index.html', language: 'html', content: '<h1>Test</h1>' },
      { path: 'first.js', language: 'javascript', content: 'console.log(first)' },
      { path: 'second.js', language: 'javascript', content: 'console.log(second)' },
    ]}
    onErrorAdviceChange={onErrorAdviceChange}
  />)
  const frame = screen.getByTitle('Web preview') as HTMLIFrameElement
  act(() => window.dispatchEvent(new MessageEvent('message', {
    data: { source: 'hafa-code-preview-connect' },
    source: frame.contentWindow,
    ports: [port],
  })))
  act(() => receiveMessage?.({
    data: { source: 'hafa-code-preview-console', level: 'error', message: 'ReferenceError: missing is not defined' },
  } as MessageEvent))

  expect(onErrorAdviceChange).toHaveBeenLastCalledWith(expect.objectContaining({
    advice: expect.objectContaining({ location: 'index.html' }),
  }))
})

it('validates source metadata against the latest files after the port connects', () => {
  const onErrorAdviceChange = vi.fn()
  let receiveMessage: ((event: MessageEvent) => void) | null = null
  const port = {
    close: vi.fn(),
    postMessage: vi.fn(),
    start: vi.fn(),
    get onmessage() { return receiveMessage },
    set onmessage(listener) { receiveMessage = listener },
  } as unknown as MessagePort
  const indexFile = { path: 'index.html', language: 'html' as const, content: '<h1>Test</h1>' }
  const view = render(<WebPreview
    projectId="p"
    entryPath="index.html"
    files={[indexFile, { path: 'old.js', language: 'javascript', content: 'old()' }]}
    onErrorAdviceChange={onErrorAdviceChange}
  />)
  const frame = screen.getByTitle('Web preview') as HTMLIFrameElement
  act(() => window.dispatchEvent(new MessageEvent('message', {
    data: { source: 'hafa-code-preview-connect' },
    source: frame.contentWindow,
    ports: [port],
  })))

  view.rerender(<WebPreview
    projectId="p"
    entryPath="index.html"
    files={[indexFile, { path: 'new.js', language: 'javascript', content: 'newName()' }]}
    onErrorAdviceChange={onErrorAdviceChange}
  />)
  act(() => receiveMessage?.({
    data: { source: 'hafa-code-preview-console', level: 'error', message: 'ReferenceError: newName is not defined', path: 'new.js' },
  } as MessageEvent))
  expect(onErrorAdviceChange).toHaveBeenLastCalledWith(expect.objectContaining({
    advice: expect.objectContaining({ location: 'new.js' }),
  }))

  act(() => screen.getByRole('button', { name: 'Clear' }).click())
  expect(onErrorAdviceChange).toHaveBeenLastCalledWith(null)

  act(() => receiveMessage?.({
    data: { source: 'hafa-code-preview-console', level: 'error', message: 'ReferenceError: old is not defined', path: 'old.js', line: 3 },
  } as MessageEvent))
  expect(onErrorAdviceChange).toHaveBeenLastCalledWith(expect.objectContaining({
    advice: expect.objectContaining({ location: 'index.html' }),
  }))
})

it('marks the sandboxed preview frame and console messages for replay masking while keeping Clear outside', () => {
  let receiveMessage: ((event: MessageEvent) => void) | null = null
  const port = {
    close: vi.fn(),
    postMessage: vi.fn(),
    start: vi.fn(),
    get onmessage() { return receiveMessage },
    set onmessage(listener) { receiveMessage = listener },
  } as unknown as MessagePort

  const { container } = render(<WebPreview
    projectId="p"
    entryPath="index.html"
    files={[{ path: 'index.html', language: 'html', content: '<h1>Hello</h1>' }]}
  />)

  const frame = screen.getByTitle('Web preview') as HTMLIFrameElement
  expect(frame.classList.contains(REPLAY_MASK_OUTPUT_CLASS)).toBe(true)
  expect(frame.classList.contains(POSTHOG_NO_CAPTURE_CLASS)).toBe(true)

  act(() => window.dispatchEvent(new MessageEvent('message', {
    data: { source: 'hafa-code-preview-connect' },
    source: frame.contentWindow,
    ports: [port],
  })))
  act(() => receiveMessage?.({
    data: { source: 'hafa-code-preview-console', level: 'log', message: 'Hello from preview' },
  } as MessageEvent))

  const messages = container.querySelector('.preview-console-messages')
  expect(messages).toBeTruthy()
  expect(messages?.classList.contains(REPLAY_MASK_OUTPUT_CLASS)).toBe(true)
  expect(messages?.classList.contains(POSTHOG_NO_CAPTURE_CLASS)).toBe(true)
  expect(messages?.matches(REPLAY_MASK_TEXT_SELECTOR)).toBe(true)

  const logLine = screen.getByText('Hello from preview')
  expect(logLine.closest(`.${REPLAY_MASK_OUTPUT_CLASS}`)).toBe(messages)
  expect(logLine.closest(`.${POSTHOG_NO_CAPTURE_CLASS}`)).toBe(messages)

  const clearButton = screen.getByRole('button', { name: 'Clear' })
  expect(clearButton.closest(`.${REPLAY_MASK_OUTPUT_CLASS}`)).toBeNull()
  expect(clearButton.closest(`.${POSTHOG_NO_CAPTURE_CLASS}`)).toBeNull()
})

describe('a page that did not finish loading last time', () => {
  const files = [{ path: 'index.html', language: 'html' as const, content: '<h1>Test</h1>' }]
  const runIn = (html: string) => /'hafa-code-preview-loaded', run: '([^']+)'/.exec(html)?.[1]
  const connect = (frame = screen.getByTitle('Web preview') as HTMLIFrameElement) => {
    const posted: Array<{ html: string }> = []
    const port = { close: vi.fn(), postMessage: (message: { html: string }) => posted.push(message), start: vi.fn(), onmessage: null } as unknown as MessagePort
    act(() => window.dispatchEvent(new MessageEvent('message', { data: { source: 'hafa-code-preview-connect' }, source: frame.contentWindow, ports: [port] })))
    /** The page that was sent `back` pages before the last one reports that it has loaded. */
    const loaded = (back = 0) => act(() => port.onmessage?.(new MessageEvent('message', { data: { source: 'hafa-code-preview-loaded', run: runIn(posted[posted.length - 1 - back].html) } })))
    return { posted, loaded }
  }

  it('waits for Run on the next visit, says what to check, and sends the page only then', () => {
    render(<WebPreview projectId="p" entryPath="index.html" files={files} />)
    connect()
    // The tab was closed here, with no more code of ours run.
    cleanup()
    const { rerender } = render(<WebPreview projectId="p" entryPath="index.html" files={files} />)
    expect(screen.queryByTitle('Web preview')).toBeNull()
    expect(screen.getByText('Check your loops, then press Run.')).toBeTruthy()
    rerender(<WebPreview projectId="p" entryPath="index.html" files={[{ ...files[0], content: '<h1>Edited</h1>' }]} />)
    expect(screen.queryByTitle('Web preview')).toBeNull()

    act(() => screen.getByRole('button', { name: 'Run' }).click())
    const { posted, loaded } = connect()
    expect(posted).toEqual([{ source: 'hafa-code-preview-update', html: expect.stringContaining('Edited') }])
    expect(previewIsUnfinished('p')).toBe(true)
    loaded()
    expect(previewIsUnfinished('p')).toBe(false)
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy()
  })

  it('names its run without touching the text of the project', () => {
    const script = "const note = { run: 'this-run-of-the-preview' }"
    render(<WebPreview projectId="p" entryPath="index.html" files={[{ ...files[0], content: '<html><head></head><body></body></html>' }, { path: 'app.js', language: 'javascript', content: script }]} />)
    const { posted, loaded } = connect()
    expect(posted[0].html).toContain(JSON.stringify(script))
    loaded()
    expect(previewIsUnfinished('p')).toBe(false)
  })

  it('is noted before the page is sent, and again on Refresh', () => {
    render(<WebPreview projectId="p" entryPath="index.html" files={files} />)
    expect(previewIsUnfinished('p')).toBe(false)
    const { loaded } = connect()
    loaded()
    act(() => screen.getByRole('button', { name: 'Refresh' }).click())
    expect(previewIsUnfinished('p')).toBe(true)
    expect(previewIsUnfinished('another')).toBe(false)
  })

  it('is still noted when an earlier run of the same project reports late, here or in another tab', () => {
    const one = render(<WebPreview projectId="p" entryPath="index.html" files={files} />)
    const two = render(<WebPreview projectId="p" entryPath="index.html" files={files} />)
    const a = connect(one.getAllByTitle('Web preview')[0] as HTMLIFrameElement)
    const b = connect(two.getAllByTitle('Web preview')[1] as HTMLIFrameElement)
    a.loaded()
    b.loaded()
    expect(previewIsUnfinished('p')).toBe(false)
    act(() => screen.getAllByRole('button', { name: 'Refresh' })[0].click())
    act(() => screen.getAllByRole('button', { name: 'Refresh' })[1].click())
    a.loaded()
    // Three seconds later the first tab's page reports again.
    a.loaded()
    b.loaded(1)
    expect(previewIsUnfinished('p')).toBe(true)
    b.loaded()
    expect(localStorage.getItem('hafa-code-unfinished-previews-v1')).toBeNull()
  })

  it('is forgotten once a later run in the same tab ends well', () => {
    render(<WebPreview projectId="p" entryPath="index.html" files={files} />)
    const { loaded } = connect()
    // Refreshed before the first page had loaded, which therefore never reports.
    act(() => screen.getByRole('button', { name: 'Refresh' }).click())
    loaded()
    expect(previewIsUnfinished('p')).toBe(false)
  })

  it('is forgotten under both IDs when the project got a new one meanwhile', () => {
    const { rerender } = render(<WebPreview projectId="local" entryPath="index.html" files={files} />)
    const { loaded } = connect()
    copyPreviewNote('local', '12')
    rerender(<WebPreview projectId="12" entryPath="index.html" files={files} />)
    loaded()
    expect(localStorage.getItem('hafa-code-unfinished-previews-v1')).toBeNull()
  })

  it('opens as usual when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('Blocked', 'SecurityError') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Blocked', 'SecurityError') })
    render(<WebPreview projectId="p" entryPath="index.html" files={files} />)
    const { loaded } = connect()
    expect(previewIsUnfinished('p')).toBe(true)
    loaded()
    expect(previewIsUnfinished('p')).toBe(false)
  })
})
