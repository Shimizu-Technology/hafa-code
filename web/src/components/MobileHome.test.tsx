import type { ReactNode } from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createProject } from '../lib/projectStorage'
import { MobileHome } from './MobileHome'

vi.mock('../hooks/usePhoneLayout', () => ({ usePhoneLayout: () => true }))
afterEach(cleanup)

it('previews the start of a very long line', () => {
  const project = createProject('javascript')
  const file = { ...project.files[0], content: `${'/* '.repeat(20_000)}\nsecond line` }
  render(<MobileHome active file={file} project={project} onContinue={vi.fn()} onNewProject={vi.fn()} onOpenGuide={vi.fn()} onOpenPractice={vi.fn()} onRun={vi.fn()} />)
  const [first, second] = screen.getByRole('button', { name: /Continue coding/ }).querySelectorAll('code > span')
  expect(first.textContent).toHaveLength(201)
  expect(second.textContent).toBe('2second line')
})

it('offers Sign in beside where the work is, only to someone who is not signed in', () => {
  const project = createProject('javascript')
  const home = (account: ReactNode) => <MobileHome account={account} active file={project.files[0]} project={project} onContinue={vi.fn()} onNewProject={vi.fn()} onOpenGuide={vi.fn()} onOpenPractice={vi.fn()} onRun={vi.fn()} />
  const { rerender } = render(home(<button type="button">Sign in</button>))
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy()
  expect(screen.getByText(/stays in this browser until you sign in/)).toBeTruthy()
  rerender(home(null))
  expect(screen.queryByText(/stays in this browser/)).toBeNull()
})
