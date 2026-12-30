import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LearningSidecarHeader } from './LearningSidecarHeader'

describe('LearningSidecarHeader', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it.each([[false, 'Close learning sidecar'], [true, 'Back to code']])('says it stays beside the code only where it does (phone: %s)', (phone, close) => {
    vi.stubGlobal('matchMedia', () => ({ matches: phone, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    render(<LearningSidecarHeader titleId="title" title="Python learning" closeLabel="Close learning sidecar" onClose={vi.fn()} />)
    expect(screen.getByRole('button').getAttribute('aria-label') ?? screen.getByRole('button').textContent).toBe(close)
    expect(Boolean(screen.queryByText('Stays beside your code'))).toBe(!phone)
  })
})
