import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROJECT_KINDS, projectKindDefinition } from '../lib/codeRunner'
import { FrontDoor } from './FrontDoor'

const run = vi.hoisted(() => vi.fn())
vi.mock('../hooks/useQuickRun', () => ({ useQuickRun: () => ({ run, warm: vi.fn() }) }))

function calls(...legs: Array<[string, number]>) {
  return { stdout: legs.map((leg) => `\u0001sail ${JSON.stringify(leg)}\n`).join(''), stderr: '' }
}

function open(returning = false) {
  const props = { account: <button type="button">Sign in</button>, returning, onLeave: vi.fn(), onNewProject: vi.fn(), onOpenPractice: vi.fn(), onOpenProject: vi.fn() }
  render(<FrontDoor {...props} />)
  return props
}

describe('FrontDoor', () => {
  afterEach(() => {
    cleanup()
    run.mockReset()
    sessionStorage.clear()
  })

  it('runs the code, offers the fix, and opens the finished program in the editor', async () => {
    const user = userEvent.setup()
    const { onOpenProject } = open()
    run.mockResolvedValueOnce(calls(['west', 10], ['south', 8], ['east', 4]))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await screen.findByText('Aground near Hågat.')
    await user.click(screen.getByRole('button', { name: 'Change 8 to 15' }))
    expect(screen.getByLabelText<HTMLTextAreaElement>('Your first program').value).toContain('sail("south", 15)')

    run.mockResolvedValueOnce(calls(['west', 10], ['south', 15], ['east', 4]))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await user.click(await screen.findByRole('button', { name: /Keep going in the editor/ }))
    const project = onOpenProject.mock.calls[0][0]
    expect(project).toMatchObject({ kind: 'web', entryPath: 'index.html', openPath: 'route.js' })
    expect(project.files[0].content).toContain('sail("south", 15)')
  })

  it('changes a picked number without typing', async () => {
    const user = userEvent.setup()
    open()
    screen.getByRole('button', { name: 'Change 8 miles south' }).focus()
    await user.keyboard('{Enter}')
    const slider = await screen.findByRole('slider', { name: 'Sail south 8 miles' })
    await waitFor(() => expect(document.activeElement).toBe(slider))
    await user.click(screen.getByRole('button', { name: 'One mile more' }))
    expect(screen.getByLabelText<HTMLTextAreaElement>('Your first program').value).toContain('sail("south", 9)')
  })

  it('offers no fix for a program that changed while the boat was sailing', async () => {
    const user = userEvent.setup()
    open()
    let finish: (result: ReturnType<typeof calls>) => void = () => {}
    run.mockReturnValueOnce(new Promise<ReturnType<typeof calls>>((resolve) => { finish = resolve }))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await user.type(screen.getByLabelText('Your first program'), '{Control>}{Home}{/Control}// more')
    finish(calls(['west', 10], ['south', 8], ['east', 4]))
    await screen.findByText('Aground near Hågat.')
    expect(screen.queryByRole('button', { name: 'Change 8 to 15' })).toBeNull()
  })

  it('keeps the program when the page closes and opens again', () => {
    open()
    fireEvent.change(screen.getByLabelText('Your first program'), { target: { value: 'sail("west", 2)' } })
    cleanup()
    open()
    expect(screen.getByLabelText<HTMLTextAreaElement>('Your first program').value).toBe('sail("west", 2)')
    expect(run).not.toHaveBeenCalled()
  })

  it('keeps the caret in place when a curly quote is straightened', () => {
    open()
    const field = screen.getByLabelText<HTMLTextAreaElement>('Your first program')
    fireEvent.change(field, { target: { value: 'sail(“west", 2)', selectionStart: 6, selectionEnd: 6 } })
    expect(field.value).toBe('sail("west", 2)')
    expect(field.selectionStart).toBe(6)
  })

  it('puts a typing mistake in plain words and offers a fresh start', async () => {
    const user = userEvent.setup()
    open()
    const field = screen.getByLabelText<HTMLTextAreaElement>('Your first program')
    await user.clear(field)
    await user.type(field, 'sale()')
    run.mockResolvedValueOnce({ stdout: '', stderr: JSON.stringify({ name: 'ReferenceError', message: "'sale' is not defined", stack: 'at route.js:1' }) })
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await screen.findByText(/isn’t a word this program knows/)
    await user.click(screen.getByRole('button', { name: 'Start again' }))
    expect(field.value).toContain('sail("west", 10)')
  })

  it('is one tap from the editor, from a Python project, and from every language', async () => {
    const user = userEvent.setup()
    const { onLeave, onNewProject } = open()
    await user.click(screen.getByRole('button', { name: 'Open editor' }))
    expect(onLeave).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'New Python project' }))
    expect(onNewProject).toHaveBeenLastCalledWith('python')
    const languages = within(screen.getByRole('region', { name: 'Pick a language. Start typing.' }))
    for (const kind of PROJECT_KINDS) {
      await user.click(languages.getByRole('button', { name: `Open a new ${projectKindDefinition(kind).label} project` }))
      expect(onNewProject).toHaveBeenLastCalledWith(kind)
    }
  })

  it('takes someone with saved work back to it', () => {
    open(true)
    expect(screen.getByRole('button', { name: 'Back to my code' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
  })
})
