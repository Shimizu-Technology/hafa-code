import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { WORK_NOT_KEPT, WORK_STAYS_HERE } from '../lib/whereWorkIs'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { POSTHOG_NO_CAPTURE_CLASS, REPLAY_MASK_OUTPUT_CLASS } from '../lib/analytics'
import { PROJECT_KINDS, projectKindDefinition } from '../lib/codeRunner'
import { FIRST_PROGRAM } from '../lib/sailGuam'
import { FrontDoor } from './FrontDoor'

const run = vi.hoisted(() => vi.fn())
vi.mock('../hooks/useQuickRun', () => ({ useQuickRun: () => ({ run, warm: vi.fn() }) }))

function calls(...legs: Array<[string, number]>) {
  return { stdout: legs.map((leg) => `\u0001sail ${JSON.stringify(leg)}\n`).join(''), stderr: '', finished: true }
}

function open(returning = false, note = WORK_STAYS_HERE) {
  const props = { account: <button type="button">Sign in</button>, note, returning, onLeave: vi.fn(), onNewProject: vi.fn(), onOpenPractice: vi.fn(), onOpenProject: vi.fn() }
  render(<FrontDoor {...props} />)
  return props
}

describe('FrontDoor', () => {
  afterEach(() => {
    cleanup()
    run.mockReset()
    localStorage.clear()
  })

  it('runs the code, offers the fix, and opens the finished program in the editor', async () => {
    const user = userEvent.setup()
    const { onOpenProject } = open()
    run.mockResolvedValueOnce(calls(['west', 10], ['south', 8], ['east', 4]))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await screen.findByText('Aground near Hågat.')
    await user.click(screen.getByRole('button', { name: 'Change 8 to 15' }))
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Your first program/).value).toContain('sail("south", 15)')

    run.mockResolvedValueOnce(calls(['west', 10], ['south', 15], ['east', 4]))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await user.click(await screen.findByRole('button', { name: /Keep going in the editor/ }))
    const project = onOpenProject.mock.calls[0][0]
    expect(project).toMatchObject({ kind: 'web', entryPath: 'index.html', openPath: 'route.js' })
    expect(project.files[0].content).toContain('sail("south", 15)')
  })

  it('says that JavaScript is loading only while it is, and that it is the first time only when it is', async () => {
    vi.useFakeTimers()
    try {
      open()
      const says = () => document.querySelector('.door-report')!.textContent
      const press = () => {
        let start!: () => void
        let end!: (result: ReturnType<typeof calls>) => void
        run.mockImplementationOnce((_path, _code, onStart) => { start = onStart; return new Promise((resolve) => { end = resolve }) })
        fireEvent.click(screen.getByRole('button', { name: 'Run' }))
        return { start, end }
      }
      const wait = () => act(() => vi.advanceTimersByTimeAsync(1_000))

      const first = press()
      await wait()
      expect(says()).toContain('Getting JavaScript ready…')
      act(() => first.start())
      expect(says()).toContain('Running your code…')
      await act(async () => first.end(calls(['west', 2])))

      const second = press()
      act(() => second.start())
      await wait()
      expect(says()).toContain('Running your code…')
      expect(says()).not.toContain('first run')
      await act(async () => second.end(calls(['west', 2])))

      // A program that was cut short leaves a runner that has to load again.
      const third = press()
      await wait()
      expect(says()).toContain('Getting JavaScript ready…')
      expect(says()).not.toContain('first run')
      act(() => third.start())
      expect(says()).toContain('Running your code…')
      await act(async () => third.end(calls(['west', 2])))
    } finally {
      vi.useRealTimers()
    }
  })

  it('promises to keep work here only when the browser does', () => {
    open()
    expect(screen.getByText(/stays in this browser/)).toBeTruthy()
    cleanup()
    open(false, WORK_NOT_KEPT)
    expect(screen.queryByText(/stays in this browser/)).toBeNull()
    expect(screen.getByText(/can't keep your work/)).toBeTruthy()
  })

  it('counts one mile as one mile', () => {
    open()
    fireEvent.change(screen.getByLabelText(/^Your first program/), { target: { value: 'sail("north", 1)\nsail("east", 2)' } })
    expect(screen.getByRole('button', { name: 'Change 1 mile north' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Change 2 miles east' })).toBeTruthy()
  })

  it.each([
    ['ran to the end', calls(['west', 2]), false],
    ['was stopped', { stdout: '', stderr: JSON.stringify({ message: 'interrupted' }), finished: true }, true],
    ['printed too much', { stdout: '', stderr: 'too much', limited: true }, true],
    ['asked for a wrong direction', calls(['up', 2]), true],
    ['was cut short by leaving', { stdout: '', stderr: '' }, true],
    ['never ran', null, true],
  ])('a program that %s opens in the editor, and must wait there: %s', async (_name, result, waits) => {
    const user = userEvent.setup()
    const { onOpenProject } = open()
    fireEvent.change(screen.getByLabelText(/^Your first program/), { target: { value: `sail("west", 2) // ${_name}` } })
    if (result) {
      run.mockResolvedValueOnce(result)
      await user.click(screen.getByRole('button', { name: 'Run' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run' }).getAttribute('aria-busy')).toBeNull())
    }
    await user.click(screen.getByRole('button', { name: 'Open editor' }))
    expect(onOpenProject.mock.calls[0][0].unfinished).toBe(waits)
  })

  it('forgets that a program ran to the end when it is run again and stopped, or changed', async () => {
    const user = userEvent.setup()
    const { onOpenProject } = open()
    const field = screen.getByLabelText(/^Your first program/)
    const text = 'if (Date.now() > 5) while (true) {}'
    fireEvent.change(field, { target: { value: text } })
    const press = async (result: Awaited<ReturnType<typeof run>>) => {
      run.mockResolvedValueOnce(result)
      await user.click(screen.getByRole('button', { name: 'Run' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run' }).getAttribute('aria-busy')).toBeNull())
      await user.click(screen.getByRole('button', { name: 'Open editor' }))
      return onOpenProject.mock.lastCall![0].unfinished
    }
    expect(await press(calls(['west', 2]))).toBe(false)
    expect(await press({ stdout: '', stderr: JSON.stringify({ message: 'interrupted' }) })).toBe(true)
    expect(await press(calls(['west', 2]))).toBe(false)
    fireEvent.change(field, { target: { value: `${text} // changed` } })
    await user.click(screen.getByRole('button', { name: 'Open editor' }))
    expect(onOpenProject.mock.lastCall![0].unfinished).toBe(true)
  })

  it('changes a picked number without typing', async () => {
    const user = userEvent.setup()
    open()
    screen.getByRole('button', { name: 'Change 8 miles south' }).focus()
    await user.keyboard('{Enter}')
    const slider = await screen.findByRole('slider', { name: 'Sail south 8 miles' })
    await waitFor(() => expect(document.activeElement).toBe(slider))
    await user.click(screen.getByRole('button', { name: 'One mile more' }))
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Your first program/).value).toContain('sail("south", 9)')
  })

  it('offers no fix for a program that changed while the boat was sailing', async () => {
    const user = userEvent.setup()
    open()
    let finish: (result: ReturnType<typeof calls>) => void = () => {}
    run.mockReturnValueOnce(new Promise<ReturnType<typeof calls>>((resolve) => { finish = resolve }))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await user.type(screen.getByLabelText(/^Your first program/), '{Control>}{Home}{/Control}// more')
    finish(calls(['west', 10], ['south', 8], ['east', 4]))
    await screen.findByText('Aground near Hågat.')
    expect(screen.queryByRole('button', { name: 'Change 8 to 15' })).toBeNull()
  })

  it('offers the finished program only while it is the one that ran', async () => {
    const user = userEvent.setup()
    open()
    const field = screen.getByLabelText<HTMLTextAreaElement>(/^Your first program/)
    const route = 'sail("west", 10)\nsail("south", 15)\nsail("east", 4)'
    const arrived = calls(['west', 10], ['south', 15], ['east', 4])
    const keepGoing = () => screen.queryByRole('button', { name: /Keep going in the editor/ })
    const type = (value: string) => fireEvent.change(field, { target: { value } })
    type(route)
    run.mockResolvedValueOnce(arrived)
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(keepGoing()).toBeTruthy())

    // Changed after it arrived, then changed back.
    type('sale(')
    expect(keepGoing()).toBeNull()
    type(route)
    expect(keepGoing()).toBeTruthy()

    // Changed while the next run is under way.
    let finish: (result: typeof arrived) => void = () => {}
    run.mockReturnValueOnce(new Promise<typeof arrived>((resolve) => { finish = resolve }))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(keepGoing()).toBeNull()
    type('sale(')
    finish(arrived)
    await screen.findByText(/You made it/)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run' }).getAttribute('aria-busy')).toBeNull())
    expect(keepGoing()).toBeNull()
  })

  it('hides the program and its messages from session replay, like the editor and output', async () => {
    const user = userEvent.setup()
    open()
    const secret = 'my secret note'
    fireEvent.change(screen.getByLabelText(/^Your first program/), { target: { value: `// ${secret}` } })
    run.mockResolvedValueOnce({ stdout: '', stderr: `Error: ${secret}` })
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await screen.findByText(/The code stopped/)
    const shown = [...document.querySelectorAll('*')].filter(({ childNodes }) => [...childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.includes(secret)))
    expect(shown.length).toBeGreaterThanOrEqual(3)
    for (const element of shown) {
      expect(element.closest(`.${REPLAY_MASK_OUTPUT_CLASS}`), element.outerHTML).toBeTruthy()
      expect(element.closest(`.${POSTHOG_NO_CAPTURE_CLASS}`), element.outerHTML).toBeTruthy()
    }
  })

  it('names the starting point on the map, not a boat that may have sailed', () => {
    open()
    expect(screen.getByRole('img', { name: /Map of Guam/ }).getAttribute('aria-label')).toMatch(/starts at Hagåtña/)
  })

  it('keeps the program when the page closes and opens again', () => {
    open()
    fireEvent.change(screen.getByLabelText(/^Your first program/), { target: { value: 'sail("west", 2)' } })
    cleanup()
    open()
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Your first program/).value).toBe('sail("west", 2)')
    expect(run).not.toHaveBeenCalled()
  })

  it('keeps the caret in place when a curly quote is straightened', () => {
    open()
    const field = screen.getByLabelText<HTMLTextAreaElement>(/^Your first program/)
    fireEvent.change(field, { target: { value: 'sail(“west", 2)', selectionStart: 6, selectionEnd: 6 } })
    expect(field.value).toBe('sail("west", 2)')
    expect(field.selectionStart).toBe(6)
  })

  it('puts a typing mistake in plain words and offers a fresh start', async () => {
    const user = userEvent.setup()
    open()
    const field = screen.getByLabelText<HTMLTextAreaElement>(/^Your first program/)
    await user.clear(field)
    await user.type(field, 'sale()')
    run.mockResolvedValueOnce({ stdout: '', stderr: JSON.stringify({ name: 'ReferenceError', message: "'sale' is not defined", stack: 'at route.js:1' }) })
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await screen.findByText(/isn’t a word this program knows/)
    await user.click(screen.getByRole('button', { name: 'Start again' }))
    expect(field.value).toContain('sail("west", 10)')

    // Their own code is one tap away until they write something else.
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    expect(field.value).toBe('sale()')
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('takes Undo away once the first program has been changed or run', async () => {
    const user = userEvent.setup()
    open()
    const field = screen.getByLabelText<HTMLTextAreaElement>(/^Your first program/)
    const lose = async () => {
      fireEvent.change(field, { target: { value: 'sale()' } })
      run.mockResolvedValueOnce({ stdout: '', stderr: 'nope' })
      await user.click(screen.getByRole('button', { name: 'Run' }))
      await user.click(await screen.findByRole('button', { name: 'Start again' }))
      expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
    }
    await lose()
    await user.type(field, '// mine')
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    await lose()
    run.mockResolvedValueOnce(calls(['west', 10], ['south', 8], ['east', 4]))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await screen.findByText('Aground near Hågat.')
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('blames the boat’s commands, not printing, for a sail() loop that never ends', async () => {
    const user = userEvent.setup()
    open()
    const stderr = 'The program printed too much, so it was stopped. Check for a loop that never ends.'
    run.mockResolvedValueOnce({ ...calls(['west', 1], ['west', 1], ['west', 1]), stderr, limited: true })
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await screen.findByText(/The boat got too many commands/)
    run.mockResolvedValueOnce({ stdout: `${calls(['west', 1]).stdout}${'hi\n'.repeat(5)}`, stderr, limited: true })
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await screen.findByText(/The program printed too much/)
  })

  it('opens a Python project from "Open editor" when the program was not touched', async () => {
    const user = userEvent.setup()
    const { onNewProject, onOpenProject } = open()
    await user.click(screen.getByRole('button', { name: 'Open editor' }))
    expect(onNewProject).toHaveBeenCalledWith('python')
    expect(onOpenProject).not.toHaveBeenCalled()
  })

  it.each(['changed', 'ran'])('opens the visitor’s route from "Open editor" once they %s it', async (what) => {
    const user = userEvent.setup()
    const { onNewProject, onOpenProject } = open()
    if (what === 'changed') fireEvent.change(screen.getByLabelText(/^Your first program/), { target: { value: 'sail("west", 2)' } })
    else {
      run.mockResolvedValueOnce(calls(['west', 10], ['south', 8], ['east', 4]))
      await user.click(screen.getByRole('button', { name: 'Run' }))
      await screen.findByText('Aground near Hågat.')
    }
    await user.click(screen.getByRole('button', { name: 'Open editor' }))
    expect(onNewProject).not.toHaveBeenCalled()
    expect(onOpenProject.mock.calls[0][0]).toMatchObject({ title: 'Sail Guam', openPath: 'route.js' })
    expect(onOpenProject.mock.calls[0][0].files[0].content).toBe(what === 'changed' ? 'sail("west", 2)\n' : FIRST_PROGRAM)
  })

  it('stores only an edited program', () => {
    open()
    expect(localStorage).toHaveLength(0)
    const field = screen.getByLabelText<HTMLTextAreaElement>(/^Your first program/)
    fireEvent.change(field, { target: { value: 'sail("west", 2)' } })
    expect(localStorage).toHaveLength(1)
    fireEvent.change(field, { target: { value: FIRST_PROGRAM.trimEnd() } })
    expect(localStorage).toHaveLength(0)
  })

  it('shows samples that fit their card without wrapping', () => {
    for (const kind of PROJECT_KINDS) {
      for (const line of projectKindDefinition(kind).sample.split('\n')) expect(line.length, line).toBeLessThanOrEqual(24)
    }
  })

  it('is one tap from a Python project and from every language', async () => {
    const user = userEvent.setup()
    const { onNewProject } = open()
    await user.click(screen.getByRole('button', { name: 'New Python project' }))
    expect(onNewProject).toHaveBeenLastCalledWith('python')
    const languages = within(screen.getByRole('region', { name: 'Pick a language. Start typing.' }))
    for (const kind of PROJECT_KINDS) {
      await user.click(languages.getByRole('button', { name: `Open a new ${projectKindDefinition(kind).label} project` }))
      expect(onNewProject).toHaveBeenLastCalledWith(kind)
    }
  })

  it('takes someone with saved work back to it, even with an edited route', async () => {
    const { onLeave, onOpenProject } = open(true)
    fireEvent.change(screen.getByLabelText(/^Your first program/), { target: { value: 'sail("west", 2)' } })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Back to my code' }))
    expect(onLeave).toHaveBeenCalledOnce()
    expect(onOpenProject).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
  })
})
