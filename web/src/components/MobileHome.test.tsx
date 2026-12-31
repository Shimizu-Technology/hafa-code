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
