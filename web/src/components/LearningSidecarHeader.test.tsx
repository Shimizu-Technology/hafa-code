import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LearningSidecarHeader } from './LearningSidecarHeader'

describe('LearningSidecarHeader', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it.each([
    [390, 'Back to code', false],
    [768, 'Close learning sidecar', false],
    [1179, 'Close learning sidecar', false],
    [1180, 'Close learning sidecar', true],
    [1600, 'Close learning sidecar', true],
  ])('says it stays beside the code only where it does (%s px)', (width, close, beside) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: width <= Number(query.match(/max-width: (\d+)px/)![1]), addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    render(<LearningSidecarHeader titleId="title" title="Python learning" closeLabel="Close learning sidecar" onBackToCode={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByRole('button').getAttribute('aria-label') ?? screen.getByRole('button').textContent).toBe(close)
    expect(Boolean(screen.queryByText('Stays beside your code'))).toBe(beside)
  })

  it.each([[true, 'onBackToCode'], [false, 'onClose']])('goes back to the code from a phone, and only closes beside it (phone: %s)', (phone, called) => {
    vi.stubGlobal('matchMedia', () => ({ matches: phone, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const actions = { onBackToCode: vi.fn(), onClose: vi.fn() }
    render(<LearningSidecarHeader titleId="title" title="Python learning" closeLabel="Close learning sidecar" {...actions} />)
    fireEvent.click(screen.getByRole('button'))
    expect(Object.entries(actions).filter(([, action]) => action.mock.calls.length).map(([name]) => name)).toEqual([called])
  })
})
