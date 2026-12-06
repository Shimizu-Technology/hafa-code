import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { POSTHOG_NO_CAPTURE_CLASS, REPLAY_MASK_OUTPUT_CLASS, REPLAY_MASK_TEXT_SELECTOR } from '../../../lib/analytics'

vi.mock('../rustMonaco', () => ({}))
vi.mock('@monaco-editor/react', () => ({
  default: () => {
    throw new Error('Failed to fetch dynamically imported module')
  },
}))

const { RustEditor } = await import('../RustEditor')

afterEach(cleanup)

it('keeps the lab usable and offers a reload when the editor cannot load', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<RustEditor value={'fn main() {}'} theme="hafa-light" diagnostics={[]} onChange={() => {}} onRun={() => {}} />)
  expect(await screen.findByText('The editor could not load. Your code is saved in this browser.')).toBeTruthy()
  const reloadButton = screen.getByRole('button', { name: 'Reload the page' })
  expect(reloadButton).toBeTruthy()
  expect(reloadButton.closest(`.${REPLAY_MASK_OUTPUT_CLASS}`)).toBeNull()
  expect(reloadButton.closest(`.${POSTHOG_NO_CAPTURE_CLASS}`)).toBeNull()

  const readOnlyCode = screen.getByLabelText('Code (read-only)')
  expect(readOnlyCode.textContent).toBe('fn main() {}')
  expect(readOnlyCode.classList.contains(REPLAY_MASK_OUTPUT_CLASS)).toBe(true)
  expect(readOnlyCode.classList.contains(POSTHOG_NO_CAPTURE_CLASS)).toBe(true)
  expect(readOnlyCode.matches(REPLAY_MASK_TEXT_SELECTOR)).toBe(true)
})
