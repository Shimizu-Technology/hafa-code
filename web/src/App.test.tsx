import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { COACH_WAITS_QUERY, LEARNING_SIDECAR_OVERLAY_QUERY } from './hooks/useOverlaySidecar'
import { RUNNER_STARTUP_TIMEOUT_MS, RUNNER_TIMEOUT_MS, type ProjectCheckpoint, type ProjectFile, type SavedProject } from './lib/codeRunner'
import type { ErrorCoachContext } from './lib/errorCoach'
import { languageGuideFor } from './lib/languageGuides'
import { practiceChallengeById, practiceChallengesFor } from './lib/practiceLab'
import { completePracticeChallenge, completedPracticeChallengeIds, practiceChallengeIdForProject, preservePracticeConflictLinks } from './lib/practiceProgress'
import { createConflictCopy, createLocalCheckpoint, createProject, encodeProjectForShare, readStoredLibrary } from './lib/projectStorage'
import type { ProjectLibrary } from './lib/projectStorage'
import type { RunnerOutcome } from './lib/runnerOutcome'
import { api } from './lib/api'
import { createAccountLibrary } from './lib/accountLibrary'
import { fingerprint, readList } from './lib/accountLists'
import { rememberLastAccount, setOpenWorkspace } from './lib/workspaceAccount'
import { noteDeparture, passOnTyped, resetArrivalForTests } from './lib/workspaceOpening'
import type { useAuthContext } from './contexts/AuthContext'
import { createWorkspaceBackup, serializeWorkspaceBackup } from './lib/workspaceBackup'
import { buildStarterLink } from './lib/starterLinks'
import { decodeHintHandoff } from './test/hintHandoff'
import { resetLessonLinksCache } from './lib/lessonLinks'
import { rememberRemoval } from './lib/removedProjects'

const editorHarness = vi.hoisted(() => ({ onChange: undefined as undefined | ((value: string) => void), onDrawn: undefined as undefined | (() => void) }))

vi.mock('@monaco-editor/react', () => ({
  default: function Editor({ path, defaultValue, onChange }: { path?: string; defaultValue?: string; onChange?: (value: string) => void }) {
    editorHarness.onChange = onChange
    useLayoutEffect(() => editorHarness.onDrawn?.())
    return <textarea aria-label="Code editor" data-document={path} value={defaultValue ?? ''} onChange={(event) => onChange?.(event.target.value)} />
  },
}))

const runnerHarness = vi.hoisted(() => ({
  onErrorAdviceChange: undefined as undefined | ((context: ErrorCoachContext) => void),
  onRunCancel: undefined as undefined | (() => void),
  onRunStart: undefined as undefined | ((files: ProjectFile[]) => void),
  onRunComplete: undefined as undefined | ((outcome: RunnerOutcome) => void),
  mountCount: 0,
  unmountCount: 0,
}))

type AppAuthContext = ReturnType<typeof useAuthContext>
type FakeAuth = Omit<AppAuthContext, 'account'> & Partial<Pick<AppAuthContext, 'account'>>

const authHarness = vi.hoisted(() => ({
  value: null as unknown as FakeAuth,
  accounts: new Map<number, AppAuthContext['account']>(),
  /** Signed in, the workspace is that student's. Signed out, it is the browser's own unless a test says otherwise. */
  account(): AppAuthContext['account'] {
    const { account, isSignedIn, user } = authHarness.value
    if (account !== undefined || !isSignedIn) return account ?? null
    const id = user?.id ?? 7
    if (!authHarness.accounts.has(id)) authHarness.accounts.set(id, { id, person: `person_${id}` })
    return authHarness.accounts.get(id)!
  },
}))

vi.mock('./contexts/AuthContext', () => ({
  useAuthContext: () => ({ ...authHarness.value, account: authHarness.account() }),
}))

vi.mock('./components/RunnerPanel', async () => {
  const { useEffect, useState } = await import('react')

  return { RunnerPanel: ({ onErrorAdviceChange, onRunCancel, onRunStart, onRunComplete }: {
    onErrorAdviceChange?: typeof runnerHarness.onErrorAdviceChange
    onRunCancel?: typeof runnerHarness.onRunCancel
    onRunStart?: typeof runnerHarness.onRunStart
    onRunComplete?: typeof runnerHarness.onRunComplete
  }) => {
    const [active, setActive] = useState(false)
    runnerHarness.onErrorAdviceChange = onErrorAdviceChange
    runnerHarness.onRunCancel = onRunCancel
    runnerHarness.onRunStart = onRunStart
    runnerHarness.onRunComplete = onRunComplete
    useEffect(() => {
      runnerHarness.mountCount += 1
      return () => { runnerHarness.unmountCount += 1 }
    }, [])
    return (
      <section aria-label="Test runner">
        <button type="button" onClick={() => setActive(true)}>{active ? 'Test run active' : 'Start test run'}</button>
      </section>
    )
  } }
})

const STORAGE_KEY = 'hafa-code-projects-v2'
const TEST_CLOUD_AUTH: AppAuthContext['cloudAuth'] = { status: 'ready', retryReloadsPage: false, openSignIn: () => {}, openSignUp: () => {}, mountUserButton: null }

async function openProjectMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'More project actions' }))
  return screen.getByRole('group', { name: 'Project actions' })
}

async function importFile(user: ReturnType<typeof userEvent.setup>, project: object) {
  const file = Object.assign(new File([], 'project.json', { type: 'application/json' }), { text: () => Promise.resolve(JSON.stringify(project)) })
  await user.upload(document.querySelector<HTMLInputElement>('input[accept="application/json,.json"]')!, file)
}

async function openSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Workspace and display settings' }))
  return screen.getByRole('group', { name: 'Workspace and display settings' })
}

/** The list of the workspace that is open. */
function storedLibrary() {
  const account = authHarness.account()
  return JSON.parse(localStorage.getItem(account ? `${STORAGE_KEY}:${account.id}` : STORAGE_KEY) ?? 'null') as ProjectLibrary
}

/** Saves as another signed-out tab does: it has taken in everything saved so far. */
function saveInAnotherTab(change: (library: ProjectLibrary) => ProjectLibrary) {
  const list = storedLibrary() as ProjectLibrary & { tabs?: Record<string, number> }
  const newValue = JSON.stringify({ ...change(list), tabs: { ...list.tabs, other: (list.tabs?.other ?? 0) + 1 } })
  localStorage.setItem(STORAGE_KEY, newValue)
}

describe('App language guide practice projects', () => {
  beforeEach(() => {
    localStorage.clear()
    authHarness.value = {
      isSignedIn: false,
      isLoading: true,
      user: null,
      organizations: [],
      syncSession: async () => {},
      cloudAuth: TEST_CLOUD_AUTH,
    }
    runnerHarness.onErrorAdviceChange = undefined
    runnerHarness.onRunCancel = undefined
    runnerHarness.onRunStart = undefined
    runnerHarness.onRunComplete = undefined
    runnerHarness.mountCount = 0
    runnerHarness.unmountCount = 0
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    })
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('follows a Theme or Color-safe change made in the Rust Lab in another tab, and a cleared storage', () => {
    render(<App />)
    const shell = document.querySelector('main.app-shell')!
    expect(shell.getAttribute('data-theme')).toBe('light')

    localStorage.setItem('hafa-code-theme-v1', 'dark')
    localStorage.setItem('hafa-code-color-mode-v1', 'colorblind')
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'hafa-code-theme-v1', newValue: 'dark' }))
      window.dispatchEvent(new StorageEvent('storage', { key: 'hafa-code-color-mode-v1', newValue: 'colorblind' }))
    })
    expect(shell.getAttribute('data-theme')).toBe('dark')
    expect(shell.getAttribute('data-color-mode')).toBe('colorblind')

    localStorage.clear()
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })) })
    expect(shell.getAttribute('data-theme')).toBe('light')
    expect(shell.getAttribute('data-color-mode')).toBe('default')
  })

  it('opens a complete example in a new private project without changing the original', async () => {
    const user = userEvent.setup()
    render(<App />)

    const initialLibrary = storedLibrary()
    const originalProject = initialLibrary.projects[0]
    const topic = languageGuideFor('ruby').topics.find((candidate) => candidate.id === 'ruby-variables-types')!

    await user.click(screen.getAllByRole('button', { name: 'Ruby guide' })[0])
    const learningSidecar = screen.getByRole('complementary', { name: 'Ruby learning' })
    expect(document.querySelector('.layout-grid')?.contains(learningSidecar)).toBe(false)
    await user.type(await screen.findByRole('searchbox'), 'variables')
    await user.click(screen.getByRole('button', { name: /variables and data types/i }))
    await user.click(screen.getByRole('button', { name: 'Try example' }))

    await waitFor(() => expect(storedLibrary().projects).toHaveLength(2))
    const updatedLibrary = storedLibrary()
    const practiceProject = updatedLibrary.projects.find((candidate) => candidate.id === updatedLibrary.activeProjectId)!

    expect(updatedLibrary.projects.find((candidate) => candidate.id === originalProject.id)).toEqual(originalProject)
    expect(practiceProject).toMatchObject({
      title: topic.practiceProject.title,
      kind: 'ruby',
      visibility: 'private',
      entryPath: topic.practiceProject.entryPath,
      files: topic.practiceProject.files,
    })
    expect(screen.getByLabelText('Project name')).toHaveProperty('value', topic.practiceProject.title)
    expect(screen.getByLabelText('Code editor')).toHaveProperty('value', topic.practiceProject.files[0].content)
    expect(screen.getByRole('status').textContent).toMatch(/previous project is unchanged/i)
  })

  describe('the front page and the workspace behind it', () => {
    beforeEach(() => { authHarness.value = { ...authHarness.value, isLoading: false } })
    afterEach(() => window.history.replaceState(null, '', '/'))

    it.each(['New Python project', 'Open a new Ruby project', 'Fix this one yourself', 'Open editor', 'Open practice'].flatMap((button) => [
      [button, 'a tab', true], [button, 'a tab on an older version of the site', false],
    ] as const))('when "%s" is pressed, keeps work saved by %s', async (button, _name, merges) => {
      const user = userEvent.setup()
      render(<App />)
      await screen.findByRole('heading', { name: /Watch it go/ })

      // Another tab, meanwhile: the starter was edited, and a new project was made and edited.
      const [starter] = storedLibrary().projects
      vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
      const later = new Date(Date.now() + 1_000).toISOString()
      const mine = { ...createProject('python', 'Made in the other tab'), files: [{ path: 'main.py', language: 'python' as const, content: 'print("mine")' }] }
      const edited = { ...starter, files: [{ ...starter.files[0], content: '# edited there' }], updatedAt: later }
      const theirs = { activeProjectId: mine.id, projects: [mine, edited] }
      if (merges) saveInAnotherTab(() => theirs)
      else localStorage.setItem(STORAGE_KEY, JSON.stringify(theirs))

      await user.click(screen.getByRole('button', { name: button }))
      act(() => editorHarness.onChange?.('# typed here afterwards'))
      const { activeProjectId, projects } = storedLibrary()
      expect(projects.find(({ id }) => id === mine.id)?.files[0].content).toBe('print("mine")')
      expect(projects.find(({ id }) => id === activeProjectId)?.files[0].content).toBe('# typed here afterwards')
      if (activeProjectId !== starter.id) expect(projects.find(({ id }) => id === starter.id)?.files[0].content).toBe('# edited there')
      expect(new Set(projects.map(({ id }) => id)).size).toBe(projects.length)
    })

    it.each([
      ['Open editor', ['Python Playground']], ['Open practice', ['Python Playground']], ['Open a new Ruby project', ['Ruby Playground']], ['Fix this one yourself', ['Fix the miles']],
    ])('leaves only the project "%s" opens', async (button, titles) => {
      vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
      render(<App />)
      await userEvent.setup().click(await screen.findByRole('button', { name: button }))
      expect(storedLibrary().projects.map(({ title }) => title)).toEqual(titles)
      expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe(titles[0])
    })

    it.each([
      ['renamed', (starter: SavedProject) => ({ ...starter, title: 'My Ruby', updatedAt: new Date(Date.now() + 1_000).toISOString() })],
      ['renamed, with a clock that is behind', (starter: SavedProject) => ({ ...starter, title: 'My Ruby', updatedAt: new Date(Date.now() - 60_000).toISOString() })],
      ['edited and put back', (starter: SavedProject) => ({ ...starter, updatedAt: new Date(Date.now() + 1_000).toISOString() })],
      ['saved as a checkpoint', (starter: SavedProject) => { createLocalCheckpoint(starter); return starter }],
      ['opened', (starter: SavedProject) => { localStorage.removeItem('hafa-code-front-page'); return starter }],
    ])('keeps the starter when another tab has %s it', async (_name, change) => {
      vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
      render(<App />)
      const button = await screen.findByRole('button', { name: 'Open editor' })
      const { activeProjectId, projects: [starter] } = storedLibrary()
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId, projects: [change(starter)] }))
      await userEvent.setup().click(button)
      expect(storedLibrary().projects.map(({ id }) => id)).toContain(starter.id)
      expect(storedLibrary().projects).toHaveLength(2)
    })

    it('opens About in a new tab when a shared project could not be saved', async () => {
      const mine = createProject('ruby', 'Mine')
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: mine.id, projects: [mine] }))
      window.history.replaceState(null, '', `/#project=${encodeProjectForShare(createProject('python', 'From a friend'))}`)
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
      render(<App />)
      expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('From a friend')
      const about = screen.getByRole<HTMLAnchorElement>('link', { name: 'About Hafa Code' })
      about.addEventListener('click', (event) => event.preventDefault())
      await userEvent.setup().click(about)
      expect(about.target).toBe('_blank')
    })

    it('opens About in this tab only while this tab’s work is in storage', async () => {
      const user = userEvent.setup()
      window.history.replaceState(null, '', '/?lang=python')
      render(<App />)
      const about = screen.getByRole<HTMLAnchorElement>('link', { name: 'About Hafa Code' })
      expect(about.getAttribute('href')).toBe('/?about')
      const stay = (event: Event) => event.preventDefault()
      window.addEventListener('click', stay)
      await user.click(about)
      expect(about.target).toBe('')

      const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
      act(() => editorHarness.onChange?.('print("only here")'))
      // A small checkpoint that still fits does not mean the project was saved.
      full.mockRestore()
      act(() => document.querySelector<HTMLButtonElement>('.checkpoint-popover-header button')!.click())
      expect(screen.getByText('Checkpoint saved locally.')).toBeTruthy()
      await user.click(about)
      expect(about.target).toBe('_blank')
      expect(about.rel).toContain('noopener')

      act(() => editorHarness.onChange?.('print("saved again")'))
      await user.click(about)
      expect(about.target).toBe('')
      window.removeEventListener('click', stay)
    })

    it('stops saying that the backup is unavailable once a save tried again gets through', async () => {
      window.history.replaceState(null, '', '/?lang=python')
      render(<App />)
      const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
      act(() => editorHarness.onChange?.('# typed while it was full'))
      expect(screen.getByText(/Local backup is unavailable/)).toBeTruthy()
      full.mockRestore()
      await waitFor(() => expect(screen.queryByText(/Local backup is unavailable/)).toBeNull(), { timeout: 2_000 })
      expect(storedLibrary().projects[0].files[0].content).toBe('# typed while it was full')
    })

    describe('when browser Back brings the page back from memory', () => {
      const comeBack = () => act(() => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })) })
      const editElsewhere = (change: (library: ProjectLibrary) => ProjectLibrary) => localStorage.setItem(STORAGE_KEY, JSON.stringify(change(storedLibrary())))

      it('takes in what other tabs saved, before the next edit', () => {
        window.history.replaceState(null, '', '/?lang=python')
        render(<App />)
        const other = createProject('javascript', 'Made in the other tab')
        saveInAnotherTab(({ projects }) => ({ activeProjectId: other.id, projects: [other, ...projects] }))
        comeBack()
        act(() => editorHarness.onChange?.('# after Back'))
        expect(storedLibrary().projects.map(({ title }) => title)).toEqual(['Made in the other tab', 'Python Playground'])
        expect(storedLibrary().projects[1].files[0].content).toBe('# after Back')
      })

      it('keeps text it could not save in a Conflict Copy, open in the same editor', () => {
        window.history.replaceState(null, '', '/?lang=python')
        render(<App />)
        const editor = screen.getByLabelText('Code editor').dataset.document
        const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
        act(() => editorHarness.onChange?.('# never saved'))
        full.mockRestore()
        editElsewhere(({ activeProjectId, projects: [project] }) => ({ activeProjectId, projects: [{ ...project, files: [{ ...project.files[0], content: '# theirs' }], updatedAt: new Date(Date.now() + 60_000).toISOString() }] }))
        comeBack()
        expect(storedLibrary().projects.map(({ title, files }) => [title, files[0].content])).toEqual([
          ['Python Playground Conflict Copy', '# never saved'], ['Python Playground', '# theirs'],
        ])
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Python Playground Conflict Copy')
        expect(screen.getByLabelText('Code editor').dataset.document).toBe(editor)
        expect(screen.getByText(/Your version is safe in a new Conflict Copy/)).toBeTruthy()
      })

      it('leaves a signed-in library to the cloud', () => {
        authHarness.value = { ...authHarness.value, isSignedIn: true, isLoading: false }
        window.history.replaceState(null, '', '/?lang=python')
        render(<App />)
        const other = createProject('javascript', 'Not uploaded yet by the other tab')
        editElsewhere(({ projects }) => ({ activeProjectId: other.id, projects: [other, ...projects] }))
        comeBack()
        act(() => editorHarness.onChange?.('# after Back'))
        expect(storedLibrary().projects.map(({ title }) => title)).toEqual(['Python Playground'])
      })
    })

    describe('while another signed-out tab is open', () => {
      const heard = async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
        await act(() => new Promise((resolve) => { window.setTimeout(resolve, 130) }))
      }
      const openPython = () => {
        window.history.replaceState(null, '', '/?lang=python')
        render(<App />)
      }
      const saves = () => vi.spyOn(Storage.prototype, 'setItem').mock.calls.filter(([key]) => key === STORAGE_KEY).length

      it('shows its new project at once, keeps this one open, and saves nothing for it', async () => {
        openPython()
        const other = createProject('javascript', 'Made in the other tab')
        saveInAnotherTab(({ projects }) => ({ activeProjectId: other.id, projects: [other, ...projects] }))
        const before = saves()
        await heard()
        expect(document.querySelector('.sidebar-content')?.textContent).toContain('Made in the other tab')
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Python Playground')
        expect(saves()).toBe(before)
      })

      it('says so when the open project was deleted there, and opens another one', async () => {
        const [open, left] = [createProject('python', 'Goes away'), createProject('ruby', 'Stays')]
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: open.id, projects: [open, left] }))
        render(<App />)
        rememberRemoval(open)
        saveInAnotherTab(() => ({ activeProjectId: left.id, projects: [left] }))
        await heard()
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Stays')
        expect(screen.getByText('“Goes away” was deleted in another tab.')).toBeTruthy()
        act(() => editorHarness.onChange?.('# typed'))
        expect(storedLibrary().projects.map(({ title }) => title)).toEqual(['Stays'])
      })

      it('notes the version of a cloud project deleted here, which another tab then lets go of, and its owner still gets it', async () => {
        // Only one without an owner still shows to a visitor. The others are in their owner's list.
        const [left, stays] = [{ ...createProject('python', 'Left here'), id: '73', lockVersion: 0 }, createProject('ruby', 'Stays')]
        const both = { activeProjectId: '73', projects: [left, stays] }
        localStorage.setItem(STORAGE_KEY, JSON.stringify(both))
        const { rerender } = render(<App />)
        rememberRemoval(left)
        saveInAnotherTab(() => ({ activeProjectId: stays.id, projects: [stays] }))
        await heard()
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Stays')
        expect(screen.getByText('“Left here” was deleted in another tab.')).toBeTruthy()

        vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [left], error: null })
        authHarness.value = { ...authHarness.value, isLoading: false, isSignedIn: true, user: { id: 1, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' } }
        rerender(<App />)
        await waitFor(() => expect(storedLibrary().projects.map(({ id }) => id)).toContain('73'))
        expect(document.querySelector('.sidebar-content')?.textContent).toContain('Left here')
      })

      it('deletes for good', async () => {
        const [open, left] = [createProject('python', 'Goes away'), createProject('ruby', 'Stays')]
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: open.id, projects: [open, left] }))
        render(<App />)
        const user = userEvent.setup()
        await user.click(within(await openProjectMenu(user)).getByRole('button', { name: /Delete/ }))
        await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /Delete/ }))
        // A tab that had not heard writes it back.
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: open.id, projects: [open, left] }))
        await heard()
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Stays')
        expect(document.querySelector('.sidebar-content')?.textContent).not.toContain('Goes away')
      })

      it('puts back work that a tab on an older version of the site overwrote, once that tab is quiet', async () => {
        openPython()
        const [project] = storedLibrary().projects
        act(() => editorHarness.onChange?.('# mine'))
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: 'x', projects: [{ ...project, id: 'x', title: 'Old tab' }] }))
        await heard()
        expect(storedLibrary().projects.map(({ title }) => title)).toEqual(['Old tab'])
        await waitFor(() => expect(storedLibrary().projects.map(({ title }) => title).sort()).toEqual(['Old tab', 'Python Playground']), { timeout: 2_000 })
        expect(storedLibrary().activeProjectId).toBe('x')
        // Until this tab is loaded again it does not show a project it cannot tell the owner of.
        expect(document.querySelector('.sidebar-content')?.textContent).not.toContain('Old tab')
      })

      describe('that is still checking sign-in', () => {
        beforeEach(() => { authHarness.value = { ...authHarness.value, isLoading: true } })
        /** From before projects had an owner, so nobody knows whose it is. */
        const cloudProject = (id: string, title: string): SavedProject => ({ ...createProject('python', title), id, lockVersion: 0 })
        const type = (content: string) => ({ activeProjectId, projects: [project, ...others] }: ProjectLibrary) => ({ activeProjectId, projects: [{ ...project, files: [{ ...project.files[0], content }], updatedAt: new Date(Date.now() + 1_000).toISOString() }, ...others] })

        it('takes in an edit made there and saves nothing in answer', async () => {
          openPython()
          saveInAnotherTab(type('# typed in the other tab'))
          const before = saves()
          const saved = localStorage.getItem(STORAGE_KEY)
          await heard()
          await heard()
          expect(saves()).toBe(before)
          expect(localStorage.getItem(STORAGE_KEY)).toBe(saved)
          expect(screen.getByLabelText<HTMLTextAreaElement>('Code editor').value).toBe('# typed in the other tab')
        })

        it('keeps its own letters and the other tab’s project, and neither shows nor drops a cloud project', async () => {
          const mine = createProject('python', 'Mine')
          localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: mine.id, projects: [mine, cloudProject('11', 'Here since the start')] }))
          render(<App />)
          const [other, later] = [createProject('ruby', 'Made in the other tab'), cloudProject('12', 'Saved since')]
          saveInAnotherTab(({ activeProjectId }) => ({ activeProjectId, projects: [other, mine, later] }))
          act(() => editorHarness.onChange?.('# typed here'))
          const titles = () => storedLibrary().projects.map(({ title }) => title).sort()
          // The other tab took the first one off the list. This one still shows it, and does not put it back.
          expect(titles()).toEqual(['Made in the other tab', 'Mine', 'Saved since'])
          const sidebar = document.querySelector('.sidebar-content')!.textContent
          expect(sidebar).toContain('Made in the other tab')
          expect(sidebar).toContain('Here since the start')
          expect(sidebar).not.toContain('Saved since')
        })

        it('leaves the last edit in the browser’s own list when it turns out that someone is signed in', async () => {
          vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [], error: null })
          window.history.replaceState(null, '', '/?lang=python')
          const { rerender } = render(<App />)
          saveInAnotherTab(type('# typed in the other tab'))
          authHarness.value = { ...authHarness.value, isLoading: false, isSignedIn: true, user: { id: 7, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' } }
          rerender(<App />)
          await act(async () => {})
          expect(localStorage.getItem(STORAGE_KEY)).toContain('# typed in the other tab')
          expect(JSON.stringify(storedLibrary())).not.toContain('# typed in the other tab')
          expect(await screen.findByRole('dialog', { name: 'Is this project yours?' })).toBeTruthy()
        })

        describe('and shows a cloud project left here after sign-out', () => {
          const [left, mine] = [cloudProject('73', 'Left here'), createProject('python', 'Mine')]
          const start = () => {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: '73', projects: [left, mine] }))
            const { rerender } = render(<App />)
            return () => {
              authHarness.value = { ...authHarness.value, isLoading: false }
              rerender(<App />)
            }
          }
          const contents = () => storedLibrary().projects.map(({ files }) => files[0].content)

          it.each([
            ['an edit made', type('# typed in the other tab')],
            ['its deletion', ({ projects }: ProjectLibrary) => ({ activeProjectId: mine.id, projects: projects.filter(({ id }) => id !== '73') })],
          ])('keeps %s there when it turns out that nobody is signed in, and saves nothing', async (_name, change) => {
            const nobodySignedIn = start()
            saveInAnotherTab(change)
            await heard()
            const [before, saved] = [saves(), localStorage.getItem(STORAGE_KEY)]
            nobodySignedIn()
            await heard()
            expect(saves()).toBe(before)
            expect(localStorage.getItem(STORAGE_KEY)).toBe(saved)
          })

          it('has every letter in storage when it says so, also after the other tab changed the same project', async () => {
            start()
            saveInAnotherTab(type('# typed in the other tab'))
            await heard()
            act(() => editorHarness.onChange?.('# typed here'))
            await act(() => new Promise((resolve) => { window.setTimeout(resolve) }))
            act(() => editorHarness.onChange?.('# typed here, and on'))
            expect(screen.getAllByText('Autosaved locally').length).toBeGreaterThan(0)
            expect(contents().sort()).toEqual([mine.files[0].content, '# typed here, and on', '# typed in the other tab'].sort())
            expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Left here Conflict Copy')
            expect(screen.getByLabelText<HTMLTextAreaElement>('Code editor').value).toBe('# typed here, and on')
          })
        })
      })

      describe('and a question about the open project is waiting for an answer', () => {
        const [open, left] = [createProject('javascript', 'Goes away'), createProject('python', 'Stays')]
        const start = () => {
          localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: open.id, projects: [open, left, createProject('ruby', 'Also stays')] }))
          render(<App />)
          return userEvent.setup()
        }
        const deleteElsewhere = async () => {
          rememberRemoval(open)
          saveInAnotherTab(({ projects }) => ({ activeProjectId: left.id, projects: projects.filter(({ id }) => id !== open.id) }))
          await heard()
          expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Stays')
        }
        const menuItem = async (user: ReturnType<typeof userEvent.setup>, name: string) => user.click(within(await openProjectMenu(user)).getByRole('button', { name }))
        const prompts: Array<[string, (user: ReturnType<typeof userEvent.setup>) => Promise<unknown>]> = [
          ['restore a checkpoint', async (user) => {
            act(() => document.querySelector<HTMLButtonElement>('.checkpoint-popover-header button')!.click())
            act(() => document.querySelector<HTMLButtonElement>('.checkpoint-card')!.click())
            await user.tab()
          }],
          ['delete', (user) => menuItem(user, 'Delete')],
          ['archive', (user) => menuItem(user, 'Archive')],
          ['duplicate', (user) => menuItem(user, 'Duplicate')],
          ['share', (user) => user.click(screen.getByRole('button', { name: 'Share' }))],
          ['create a file', (user) => user.click(screen.getAllByRole('button', { name: 'Create file' })[0])],
        ]

        it.each(prompts)('to %s, closes it when that project is deleted there, and changes nothing', async (_name, ask) => {
          const user = start()
          await ask(user)
          expect(document.querySelector('.modal-sheet')).toBeTruthy()
          await deleteElsewhere()
          expect(document.querySelector('.modal-sheet')).toBeNull()
          expect(screen.getByText('“Goes away” is no longer open here, so nothing was changed.')).toBeTruthy()
          expect(storedLibrary().projects.map(({ title }) => title).sort()).toEqual(['Also stays', 'Stays'])
          expect(storedLibrary().projects.find(({ id }) => id === left.id)?.files).toEqual(left.files)
        })

        it('keeps the prompt open while the project stays, whatever else is saved there', async () => {
          const user = start()
          await menuItem(user, 'Delete')
          saveInAnotherTab(({ projects, activeProjectId }) => ({ activeProjectId, projects: [createProject('sql', 'New there'), ...projects] }))
          await heard()
          await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete project' }))
          expect(storedLibrary().projects.map(({ title }) => title).sort()).toEqual(['Also stays', 'New there', 'Stays'])
        })

        it('still shows a share link that was already made', async () => {
          vi.spyOn(api, 'createShare').mockResolvedValue({ data: { token: 'abc' }, error: null } as Awaited<ReturnType<typeof api.createShare>>)
          const user = start()
          await user.click(screen.getByRole('button', { name: 'Share' }))
          await user.click(screen.getByRole('button', { name: 'Create share link' }))
          await screen.findByLabelText('Share URL')
          await deleteElsewhere()
          expect(screen.getByLabelText<HTMLInputElement>('Share URL').value).toContain('#share=abc')
        })

        it.each([
          ['fails', { data: null, error: 'Network error' }],
          ['arrives', { data: { token: 'abc' }, error: null }],
        ])('does not ask again when the link being made %s after that', async (_name, answer) => {
          type Answer = Awaited<ReturnType<typeof api.createShare>>
          let finish: (answer: Answer) => void = () => {}
          const create = vi.spyOn(api, 'createShare').mockReturnValue(new Promise<Answer>((resolve) => { finish = resolve }))
          const user = start()
          await user.click(screen.getByRole('button', { name: 'Share' }))
          await user.click(screen.getByRole('button', { name: 'Create share link' }))
          await deleteElsewhere()
          await act(async () => finish(answer as Answer))
          expect(document.querySelector('.modal-sheet')).toBeNull()
          expect(create).toHaveBeenCalledTimes(1)
          // Sharing the next project starts from its own question.
          await user.click(screen.getByRole('button', { name: 'Share' }))
          expect(screen.getByRole('button', { name: 'Create share link' })).toBeTruthy()
        })

        it('says so when the file to rename was deleted there', async () => {
          const user = start()
          const second = { path: 'more.js', language: 'javascript' as const, content: '' }
          saveInAnotherTab(({ projects, activeProjectId }) => ({ activeProjectId, projects: projects.map((project) => project.id === open.id ? { ...open, files: [...open.files, second], updatedAt: '2098-01-01T00:00:00.000Z' } : project) }))
          await heard()
          await user.click(screen.getAllByRole('button', { name: 'Rename more.js' })[0])
          const path = await screen.findByLabelText('Path')
          saveInAnotherTab(({ projects, activeProjectId }) => ({ activeProjectId, projects: projects.map((project) => project.id === open.id ? { ...open, updatedAt: '2099-01-01T00:00:00.000Z' } : project) }))
          await heard()
          await user.clear(path)
          await user.type(path, 'other.js{Enter}')
          expect(screen.getByRole('alert').textContent).toBe('more.js is no longer in this project.')
          expect(storedLibrary().projects.find(({ id }) => id === open.id)?.files.map(({ path: name }) => name)).toEqual(open.files.map(({ path: name }) => name))
        })

        it('does not give the next project the rest of a name being typed', async () => {
          const user = start()
          const name = screen.getByLabelText<HTMLInputElement>('Project name')
          await user.type(name, ' soon')
          open.title = 'Goes away soon'
          rememberRemoval(storedLibrary().projects.find(({ id }) => id === open.id)!)
          open.title = 'Goes away'
          saveInAnotherTab(({ projects }) => ({ activeProjectId: left.id, projects: projects.filter(({ id }) => id !== open.id) }))
          await heard()
          await user.keyboard(' or later')
          expect(storedLibrary().projects.map(({ title }) => title).sort()).toEqual(['Also stays', 'Stays'])
        })
      })

      it('settles on a restored backup after the text was changed since', async () => {
        openPython()
        const user = userEvent.setup()
        const backup = serializeWorkspaceBackup(createWorkspaceBackup({ library: storedLibrary(), theme: 'light', colorMode: 'default' }))
        const [{ updatedAt }] = storedLibrary().projects
        act(() => editorHarness.onChange?.('# changed since'))
        await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Workspace backup' }))
        fireEvent.change(document.querySelector('.workspace-transfer-sheet input[type="file"]')!, { target: { files: [{ text: async () => backup }] } })
        await screen.findByText(/Workspace restored: 1 project/)
        const [restored] = storedLibrary().projects
        expect(restored.files[0].content).not.toBe('# changed since')
        expect(Date.parse(restored.updatedAt)).toBeGreaterThan(Date.parse(updatedAt))
        // Written, a moment later, as a tab that merges, so the others take it.
        await waitFor(() => expect((storedLibrary() as ProjectLibrary & { tabs?: object }).tabs).toBeTruthy())
      })

      it('answers no save with one of its own while other tabs go on typing, and leaves an account’s projects in the list', async () => {
        openPython()
        const [mine] = storedLibrary().projects
        const theirs: SavedProject = { ...createProject('ruby', 'In an account'), id: '11', owner: { id: 1, fullName: 'Student One' }, lockVersion: 0 }
        const write = (content: string) => localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: '11', projects: [{ ...theirs, files: [{ ...theirs.files[0], content }] }] }))
        act(() => editorHarness.onChange?.('# mine'))
        for (const content of ['t', 'ty', 'typ']) {
          write(content)
          const before = saves()
          await heard()
          expect(saves()).toBe(before)
        }
        // Quiet now: this tab's work goes back beside theirs.
        await waitFor(() => expect(storedLibrary().projects.map(({ id }) => id).sort()).toEqual(['11', mine.id].sort()), { timeout: 2_000 })
      })

      it('puts it back before the page goes away', () => {
        openPython()
        act(() => editorHarness.onChange?.('# mine'))
        const old = createProject('ruby', 'Old tab')
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: old.id, projects: [old] }))
        window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
        act(() => { window.dispatchEvent(new Event('pagehide')) })
        expect(storedLibrary().projects.map(({ files }) => files[0].content)).toContain('# mine')
      })
    })

    it('opens the same front page program once, also when Back brings the page back', async () => {
      vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
      const user = userEvent.setup()
      render(<App />)
      const again = createProject('python', 'Fix the miles')
      const open = await screen.findByRole('button', { name: 'Fix this one yourself' })
      saveInAnotherTab(({ activeProjectId, projects }) => ({ activeProjectId, projects: [{ ...again, files: [{ path: 'main.py', language: 'python', content: "# Miles to Malesso'\nmiles = 10 + 15 + 4\nprint(mils)\n" }] }, ...projects] }))
      await user.click(open)
      expect(storedLibrary().projects.filter(({ title }) => title.startsWith('Fix the miles'))).toHaveLength(1)
      expect(storedLibrary().activeProjectId).toBe(again.id)
    })

    it('lets a link to work win over About', async () => {
      window.history.replaceState(null, '', '/?about&lang=python')
      render(<App />)
      expect(screen.queryByRole('heading', { name: /Watch it go/ })).toBeNull()
      expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toMatch(/^Python/)
      // A reload goes to the work as well.
      await waitFor(() => expect(window.location.search).toBe(''))
    })
  })

  it('shows storage recovery guidance and clears it after a successful workspace restore', async () => {
    const user = userEvent.setup()
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage access denied', 'SecurityError')
    })
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage quota exceeded', 'QuotaExceededError')
    })

    render(<App />)

    expect((await screen.findByRole('alert')).textContent).toMatch(/local backup is unavailable/i)

    getItem.mockRestore()
    setItem.mockRestore()
    const recoveredProject = createProject('python', 'Recovered workspace')
    const backup = serializeWorkspaceBackup(createWorkspaceBackup({
      library: { activeProjectId: recoveredProject.id, projects: [recoveredProject] },
      theme: 'light',
      colorMode: 'default',
    }))
    await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Workspace backup' }))
    fireEvent.change(document.querySelector('.workspace-transfer-sheet input[type="file"]')!, {
      target: { files: [{ text: async () => backup }] },
    })

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(await screen.findByText(/Workspace restored: 1 project/)).toBeTruthy()
  })

  it('restores work without an account, and says how to get the rest', async () => {
    const user = userEvent.setup()
    render(<App />)
    const inAccount = { ...createProject('python', 'Loops'), id: '11', owner: { id: 7, fullName: 'Demo Student' } }
    const own = createProject('python', 'Lists')
    const restore = async (projects: SavedProject[]) => {
      const text = JSON.stringify({ format: 'hafa-code-workspace', version: 1, data: { library: { activeProjectId: '11', projects } } })
      if (!document.querySelector('.workspace-transfer-sheet')) await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Workspace backup' }))
      fireEvent.change(document.querySelector('.workspace-transfer-sheet input[type="file"]')!, { target: { files: [{ text: async () => text }] } })
    }
    await restore([inAccount])
    expect(await screen.findByText('Sign in first, then restore this file.')).toBeTruthy()
    await restore([inAccount, own])
    expect(await screen.findByText('Workspace restored: 1 project and your learning progress were added. 1 project belongs to an account. Sign in and restore this file again to add it.')).toBeTruthy()
    expect(storedLibrary().projects.map(({ title }) => title)).toContain('Lists')
    expect(storedLibrary().projects.map(({ title }) => title)).not.toContain('Loops')
  })

  it('restores a backed-up lesson project with its Back to your lesson link', async () => {
    const user = userEvent.setup()
    render(<App />)
    const lessonProject = createProject('python', 'Lesson 2 — values')
    const otherBrowserLinks = {
      projects: { [lessonProject.id]: { returnUrl: 'https://learn.codeschoolofguam.com/lessons/42', returnLabel: 'Lesson 2', starterKey: 'csg:lesson-2', updatedAt: '2026-10-20T00:00:00.000Z' } },
      starters: { 'csg:lesson-2': lessonProject.id },
    }
    const backup = JSON.parse(serializeWorkspaceBackup(createWorkspaceBackup({
      library: { activeProjectId: lessonProject.id, projects: [lessonProject] },
      theme: 'light',
      colorMode: 'default',
    })))
    backup.data.lessonLinks = otherBrowserLinks
    await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Workspace backup' }))
    fireEvent.change(document.querySelector('.workspace-transfer-sheet input[type="file"]')!, {
      target: { files: [{ text: async () => JSON.stringify(backup) }] },
    })

    expect(await screen.findByText(/Workspace restored: 1 project/)).toBeTruthy()
    const bar = screen.getByRole('region', { name: 'Lesson' })
    expect(within(bar).getByRole('link', { name: /Back to your lesson/ }).getAttribute('href')).toBe('https://learn.codeschoolofguam.com/lessons/42')
    expect(JSON.parse(localStorage.getItem('hafa-code-lesson-links-v1')!).starters).toEqual({ 'csg:lesson-2': lessonProject.id })
  })

  describe('on a shared computer', () => {
    const student = (id: number) => ({ isSignedIn: true, isLoading: false, user: { id, email: `student${id}@example.com`, first_name: 'Student', last_name: String(id), full_name: `Student ${id}`, role: 'user' as const }, organizations: [], syncSession: vi.fn(), cloudAuth: TEST_CLOUD_AUTH })
    /** The page says this once the sign-in service has answered, and the account provider has noted who left. */
    const become = (id: number | null) => {
      const left = authHarness.account()
      if (left) {
        passOnTyped()
        noteDeparture({ left: left.id, signedIn: id, mistaken: false })
      }
      authHarness.value = id ? student(id) : { ...student(0), isSignedIn: false, user: null }
    }
    const withText = (project: SavedProject, content: string): SavedProject => ({ ...project, files: [{ ...project.files[0], content }] })
    const inCloud = (id: string, owner: number, title: string, content = `# ${title}`): SavedProject => ({ ...withText(createProject('python', title), content), id, owner: { id: owner, fullName: `Student ${owner}` }, lockVersion: 0, updatedAt: '2026-12-01T00:00:00.000Z' })
    const guestList = () => (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as ProjectLibrary | null)?.projects.map(({ title }) => title) ?? []
    const sidebar = () => document.querySelector('.sidebar-content')?.textContent
    const everywhere = () => document.documentElement.outerHTML
    const getProjects = { mockResolvedValue: (value: Awaited<ReturnType<typeof api.getProjects>>) => vi.mocked(api.getProjects).mockResolvedValue(value), mockReturnValue: (value: ReturnType<typeof api.getProjects>) => vi.mocked(api.getProjects).mockReturnValue(value) }
    beforeEach(() => {
      vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [], error: null })
      vi.spyOn(api, 'getCheckpoints').mockResolvedValue({ data: [], error: null })
      vi.spyOn(api, 'createProject').mockReturnValue(new Promise(() => {}))
      vi.spyOn(api, 'updateProject').mockReturnValue(new Promise(() => {}))
      setOpenWorkspace(null)
      resetArrivalForTests()
    })
    afterEach(() => setOpenWorkspace(null))

    it.each([['another student', 2], ['nobody', null]])('starts afresh for %s: no project, prompt or running program of the first student stays', async (_name, next) => {
      const user = userEvent.setup()
      getProjects.mockResolvedValue({ data: [inCloud('11', 1, 'Private loops'), inCloud('12', 1, 'Private page')], error: null })
      become(1)
      const open = render(<App />)
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Private loops'))
      await user.click(screen.getByRole('button', { name: 'Start test run' }))
      await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Delete' }))
      expect(screen.getByRole('alertdialog').textContent).toContain('Private loops')

      getProjects.mockResolvedValue({ data: [], error: null })
      become(next)
      open.rerender(<App />)
      await act(async () => {})
      expect(everywhere()).not.toContain('Private')
      expect(document.querySelector('.modal-sheet')).toBeNull()
      expect(screen.getByRole('button', { name: 'Start test run' })).toBeTruthy()
      // The account has it to the letter, so it is gone from this computer too.
      expect(Object.values({ ...localStorage }).join()).not.toContain('Private')
    })

    it.each([[1, '1 project has changes that are only on this computer. Sign in here to send it to your account.'], [2, '2 projects have changes that are only on this computer. Sign in here to send them to your account.']])('says at sign-out how many projects wait (%i), without a title or a name', async (count, message) => {
      become(1)
      const open = render(<App />)
      await act(async () => {})
      for (let index = 0; index < count; index += 1) {
        await userEvent.setup().click(screen.getAllByRole('button', { name: 'Python' })[0])
        act(() => editorHarness.onChange?.(`# never sent ${index}`))
      }
      become(null)
      open.rerender(<App />)
      expect(await screen.findByText(`You're signed out. ${message}`)).toBeTruthy()
      expect(everywhere()).not.toContain('never sent')
      // The next student does not see it either, and the first one still has it.
      become(2)
      open.rerender(<App />)
      await act(async () => {})
      expect(everywhere()).not.toContain('never sent')
      become(1)
      open.rerender(<App />)
      await act(async () => {})
      expect(storedLibrary().projects.filter(({ files }) => files[0].content.startsWith('# never sent'))).toHaveLength(count)
    })

    it('keeps what was typed while the account’s projects were loading, and sends it', async () => {
      const old = inCloud('11', 1, 'Loops', '# as sent')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [old], confirmed: { 11: fingerprint(old) } }))
      let answer!: (result: Awaited<ReturnType<typeof api.getProjects>>) => void
      getProjects.mockReturnValue(new Promise((resolve) => { answer = resolve }))
      become(1)
      render(<App />)
      act(() => editorHarness.onChange?.('# typed while loading'))
      await act(async () => answer({ data: [old], error: null }))
      expect(storedLibrary().projects[0].files[0].content).toBe('# typed while loading')
      await waitFor(() => expect(api.updateProject).toHaveBeenCalledWith(expect.objectContaining({ id: '11', files: [expect.objectContaining({ content: '# typed while loading' })] })), { timeout: 3_000 })
    })

    it('sends unsent work from an earlier visit whichever project is open, and leaves what the account has alone', async () => {
      const [sent, typed] = [inCloud('11', 1, 'Sent'), inCloud('12', 1, 'Typed on', '# typed offline')]
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [sent, typed], confirmed: { 11: fingerprint(sent), 12: 'another text' } }))
      getProjects.mockResolvedValue({ data: [sent, inCloud('12', 1, 'Typed on', '# as sent')], error: null })
      become(1)
      render(<App />)
      await waitFor(() => expect(api.updateProject).toHaveBeenCalled(), { timeout: 3_000 })
      expect(vi.mocked(api.updateProject).mock.calls.map(([{ id, files }]) => [id, files[0].content])).toEqual([['12', '# typed offline']])
      expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Sent')
    })

    it('says whose work it shows while nobody can say who is signed in, and works on', async () => {
      const own = inCloud('11', 1, 'Loops')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [own], confirmed: { 11: fingerprint(own) } }))
      rememberLastAccount({ id: 1, person: 'person_1' })
      authHarness.value = { ...student(1), isSignedIn: false, user: null, account: { id: 1, person: 'person_1' }, cloudAuth: { ...TEST_CLOUD_AUTH, status: 'unavailable', retryReloadsPage: true } }
      render(<App />)
      expect(await screen.findByText("We can't check who's signed in. This is the work of the last person signed in here.")).toBeTruthy()
      act(() => editorHarness.onChange?.('# typed while cut off'))
      expect(createAccountLibrary(1).isUnsent(storedLibrary().projects[0])).toBe(true)
      expect(api.getProjects).not.toHaveBeenCalled()
    })

    it.each([
      ['the account cannot be checked', false, /^New work stays in this browser until you sign in again/],
      ['the browser keeps nothing', true, /^This browser can't keep your work/],
    ])('says on a phone where the work is, while %s', async (_name, full, note) => {
      const own = inCloud('11', 1, 'Loops')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [own], confirmed: { 11: fingerprint(own) } }))
      rememberLastAccount({ id: 1, person: 'person_1' })
      authHarness.value = { ...student(1), isSignedIn: false, user: null, account: { id: 1, person: 'person_1' }, cloudAuth: { ...TEST_CLOUD_AUTH, status: 'unavailable', retryReloadsPage: true } }
      if (full) vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
      vi.stubEnv('VITE_CLERK_PUBLISHABLE_KEY', 'pk_test_ZXhhbXBsZS5jb20k')
      vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ matches: query.includes('max-width: 640px'), media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList)
      render(<App />)
      await userEvent.setup().click(within(screen.getByRole('navigation', { name: 'Workspace sections' })).getByRole('button', { name: 'Home' }))
      expect(await screen.findByText(note)).toBeTruthy()
    })

    it('puts nothing more into the list of a student who signed out in another tab', async () => {
      const own = inCloud('11', 1, 'Loops')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [own], confirmed: { 11: fingerprint(own) } }))
      rememberLastAccount({ id: 1, person: 'person_1' })
      authHarness.value = { ...student(1), isSignedIn: false, user: null, account: { id: 1, person: 'person_1' } }
      render(<App />)
      await act(async () => {})
      const heard = vi.fn()
      window.addEventListener('storage', heard)
      rememberLastAccount({ id: 2, person: 'person_2' })
      act(() => editorHarness.onChange?.('# by the next student'))
      window.removeEventListener('storage', heard)
      expect(localStorage.getItem(`${STORAGE_KEY}:1`)).not.toContain('by the next student')
      // The sign-in provider hears this, and closes the workspace.
      expect(heard).toHaveBeenCalled()
    })

    it('gives a project’s checkpoints its number when it gets one', async () => {
      const own = withText(createProject('python', 'Loops'), '# typed')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: own.id, projects: [own], confirmed: {} }))
      setOpenWorkspace({ id: 1, person: 'person_1' })
      createLocalCheckpoint(own, 'Before lunch')
      vi.mocked(api.createProject).mockResolvedValue({ data: { ...own, id: '42', owner: { id: 1, fullName: 'Student 1' }, lockVersion: 0 }, error: null, status: 201, code: null, conflictProject: null })
      become(1)
      render(<App />)
      await waitFor(() => expect(storedLibrary().projects.map(({ id }) => id)).toEqual(['42']), { timeout: 3_000 })
      // Neither the account's empty history nor the new number hides it.
      expect(await screen.findByTitle('Restore Before lunch')).toBeTruthy()
    })

    describe('with projects made without signing in', () => {
      const [loops, page] = [withText(createProject('python', 'Loops'), '# loops'), withText(createProject('ruby', 'My page'), '# page')]
      const start = async (id = 1) => {
        if (!localStorage.getItem(STORAGE_KEY)) localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: loops.id, projects: [loops, page] }))
        become(id)
        const open = render(<App />)
        await act(async () => {})
        return open
      }
      const question = () => screen.queryByRole('dialog', { name: 'Are these projects yours?' })

      it('sends none before the answer, and adds the ones that were picked', async () => {
        const user = userEvent.setup()
        setOpenWorkspace(null)
        createLocalCheckpoint(loops, 'Before lunch')
        await start()
        expect(question()).toBeTruthy()
        expect(sidebar()).not.toContain('Loops')
        expect(api.createProject).not.toHaveBeenCalled()
        // On a class computer the quick answer must not take other students' work along.
        expect(screen.getAllByRole<HTMLInputElement>('checkbox').map(({ checked }) => checked)).toEqual([false, false])
        expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add to my account' }).disabled).toBe(true)
        await user.click(screen.getByRole('checkbox', { name: /Loops/ }))
        await user.click(screen.getByRole('button', { name: 'Add to my account' }))
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Loops')
        expect(guestList()).toEqual(['My page'])
        expect(storedLibrary().projects.map(({ title }) => title)).toContain('Loops')
        expect(await screen.findByTitle('Restore Before lunch')).toBeTruthy()
        const sent = () => vi.mocked(api.createProject).mock.calls.map(([{ title }]) => title)
        await waitFor(() => expect(sent()).toContain('Loops'), { timeout: 3_000 })
        expect(sent()).not.toContain('My page')
      })

      it.each([
        ['Leave them here', (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: 'Leave them here' }))],
        ['closing', (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
      ])('leaves them for the browser after %s, asks this account no more, and asks the next one', async (_name, leave) => {
        const open = await start()
        await leave(userEvent.setup())
        expect(question()).toBeNull()
        expect(guestList()).toEqual(['Loops', 'My page'])
        open.unmount()
        const again = await start()
        expect(question()).toBeNull()
        again.unmount()
        await start(2)
        expect(question()).toBeTruthy()
      })

      it('moves nothing when storage is full, says so, and asks again', async () => {
        const open = await start()
        const setItem = Storage.prototype.setItem
        const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
          if (key === `${STORAGE_KEY}:1`) throw new DOMException('Full', 'QuotaExceededError')
          setItem.call(this, key, value)
        })
        await userEvent.setup().click(screen.getByRole('button', { name: 'Choose all' }))
        await userEvent.setup().click(screen.getByRole('button', { name: 'Add to my account' }))
        full.mockRestore()
        expect(screen.getByText(/storage is full, so your projects could not be added. They are still here/)).toBeTruthy()
        expect(guestList()).toEqual(['Loops', 'My page'])
        open.unmount()
        await start()
        expect(question()).toBeTruthy()
      })
    })

    it('opens the language of a link that was followed before anyone could say who was signed in', async () => {
      const own = inCloud('11', 1, 'Loops')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [own], confirmed: { 11: fingerprint(own) } }))
      getProjects.mockResolvedValue({ data: [own], error: null })
      window.history.replaceState(null, '', '/?lang=ruby')
      become(null)
      const open = render(<App />)
      await act(async () => {})
      expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Ruby Playground')
      become(1)
      open.rerender(<App />)
      await act(async () => {})
      expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Ruby Playground')
      expect(sidebar()).toContain('Loops')
      expect(window.location.search).toBe('')
      // Once is enough: the next student on this page did not follow it.
      become(null)
      open.rerender(<App />)
      become(2)
      getProjects.mockResolvedValue({ data: [inCloud('21', 2, 'Page')], error: null })
      open.rerender(<App />)
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Page'))
    })

    describe('a language link with work done before signing in', () => {
      const names = () => storedLibrary().projects.map(({ title }) => title)
      const start = async (address = '/?lang=python') => {
        window.history.replaceState(null, '', address)
        become(null)
        const open = render(<App />)
        await act(async () => {})
        act(() => editorHarness.onChange?.('# my work'))
        become(1)
        open.rerender(<App />)
        await act(async () => {})
        return open
      }

      it('makes no second, empty project when that work is added', async () => {
        await start()
        // The only one is ticked: it is almost always the student's own.
        expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(true)
        expect(screen.queryByRole('button', { name: 'Choose all' })).toBeNull()
        // Nothing goes out before the answer, not even an untouched starter.
        await act(() => new Promise((resolve) => { setTimeout(resolve, 1_200) }))
        expect(api.createProject).not.toHaveBeenCalled()
        await userEvent.setup().click(screen.getByRole('button', { name: 'Add to my account' }))
        expect(names()).toEqual(['Python Playground'])
        await waitFor(() => expect(api.createProject).toHaveBeenCalledTimes(1), { timeout: 3_000 })
        expect(vi.mocked(api.createProject).mock.calls[0][0].files[0].content).toBe('# my work')
      })

      it('opens the language in the account when that work is left', async () => {
        await start()
        await userEvent.setup().click(screen.getByRole('button', { name: 'Leave it here' }))
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Python Playground')
        expect(storedLibrary().projects[0].files[0].content).not.toBe('# my work')
        await waitFor(() => expect(api.createProject).toHaveBeenCalled(), { timeout: 3_000 })
      })

      it.each([
        ['nothing else in it, and makes one', [], 'Python Playground'],
        ['a project of that language', [inCloud('31', 1, 'My loops')], 'My loops'],
      ])('opens the language, not other work that is added, in an account with %s', async (_name, inAccount, title) => {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: 'r', projects: [{ ...withText(createProject('ruby', 'Ruby work'), '# ruby'), id: 'r' }] }))
        getProjects.mockResolvedValue({ data: inAccount, error: null })
        window.history.replaceState(null, '', '/?lang=python')
        become(null)
        const open = render(<App />)
        await act(async () => {})
        become(1)
        open.rerender(<App />)
        await act(async () => {})
        await userEvent.setup().click(screen.getByRole('button', { name: 'Add to my account' }))
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe(title)
        expect(names()).toEqual(expect.arrayContaining(['Ruby work', title]))
        expect(names()).toHaveLength(2)
      })

      it('opens the added work of that language, when there is other work too', async () => {
        const made = (kind: 'python' | 'ruby', title: string) => ({ ...withText(createProject(kind, title), `# ${title}`), id: title })
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: 'Ruby work', projects: [made('ruby', 'Ruby work'), made('python', 'Python work')] }))
        getProjects.mockResolvedValue({ data: [{ ...inCloud('31', 1, 'My loops'), updatedAt: new Date(Date.now() + 60_000).toISOString() }], error: null })
        window.history.replaceState(null, '', '/?lang=python')
        become(null)
        const open = render(<App />)
        await act(async () => {})
        become(1)
        open.rerender(<App />)
        await act(async () => {})
        await userEvent.setup().click(screen.getByRole('button', { name: 'Choose all' }))
        await userEvent.setup().click(screen.getByRole('button', { name: 'Add to my account' }))
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Python work')
      })

      it('passes over an archived project, when the one that was open stays behind', async () => {
        const made = (title: string, minute: number) => ({ ...withText(createProject('python', title), `# ${title}`), id: title, updatedAt: `2026-12-01T00:0${minute}:00.000Z` })
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: 'Newest', projects: [{ ...made('Put away', 1), archivedAt: '2026-12-01T00:01:00.000Z' }, made('In use', 2), made('Newest', 3)] }))
        getProjects.mockResolvedValue({ data: [inCloud('31', 1, 'My loops')].map((own) => ({ ...own, updatedAt: '2026-12-01T00:04:00.000Z' })), error: null })
        window.history.replaceState(null, '', '/?lang=python')
        become(null)
        const open = render(<App />)
        await act(async () => {})
        become(1)
        open.rerender(<App />)
        await act(async () => {})
        const user = userEvent.setup()
        await user.click(screen.getByRole('checkbox', { name: /Put away/ }))
        await user.click(screen.getByRole('checkbox', { name: /In use/ }))
        await user.click(screen.getByRole('button', { name: 'Add to my account' }))
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('In use')
      })

      it('is no link for the next student, when the first one never answered', async () => {
        const open = await start('/?lang=ruby')
        getProjects.mockResolvedValue({ data: [inCloud('21', 2, 'Page')], error: null })
        become(2)
        open.rerender(<App />)
        await act(async () => {})
        await userEvent.setup().click(screen.getByRole('button', { name: 'Leave it here' }))
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Page')
      })

      it('sends the starter that waited for the answer when there was no link', async () => {
        const open = await start('/')
        await act(() => new Promise((resolve) => { setTimeout(resolve, 1_200) }))
        expect(api.createProject).not.toHaveBeenCalled()
        await userEvent.setup().click(screen.getByRole('button', { name: 'Leave it here' }))
        await waitFor(() => expect(api.createProject).toHaveBeenCalledTimes(1), { timeout: 3_000 })
        open.unmount()
      })
    })

    it('keeps text that was taken back while a save was on its way, when the student signs out before the answer', async () => {
      const own = inCloud('11', 1, 'Loops', '# as before')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [own], confirmed: { 11: fingerprint(own) } }))
      getProjects.mockResolvedValue({ data: [own], error: null })
      become(1)
      const open = render(<App />)
      await act(async () => {})
      act(() => editorHarness.onChange?.('# sent'))
      await waitFor(() => expect(api.updateProject).toHaveBeenCalledTimes(1), { timeout: 3_000 })
      act(() => editorHarness.onChange?.('# as before'))
      become(null)
      open.rerender(<App />)
      await act(async () => {})
      const kept = JSON.parse(localStorage.getItem(`${STORAGE_KEY}:1`) ?? 'null') as ProjectLibrary | null
      expect(kept?.projects.map(({ files }) => files[0].content)).toEqual(['# as before'])
    })

    it('keeps an invitation for the student who signs in to answer it', async () => {
      window.history.replaceState(null, '', '/#invite=token')
      vi.spyOn(api, 'getInvitation').mockReturnValue(new Promise(() => {}))
      const accept = vi.spyOn(api, 'acceptInvitation').mockReturnValue(new Promise(() => {}))
      become(null)
      const open = render(<App />)
      await act(async () => {})
      expect(accept).not.toHaveBeenCalled()
      become(1)
      open.rerender(<App />)
      await waitFor(() => expect(accept).toHaveBeenCalledWith('token'))
    })

    const openInvitation = async (...answers: Array<Awaited<ReturnType<typeof api.acceptInvitation>>>) => {
      const invitation = { id: 5, role: 'student' as const, organization: { id: 7, name: 'Period 1', slug: 'period-1' }, token: 'token', expires_at: '2027-02-01T00:00:00Z' }
      window.history.replaceState(null, '', '/#invite=token')
      vi.spyOn(api, 'getInvitation').mockResolvedValue({ data: invitation as unknown as Awaited<ReturnType<typeof api.getInvitation>>['data'], error: null })
      const accept = vi.spyOn(api, 'acceptInvitation')
      answers.forEach((answer) => accept.mockResolvedValueOnce(answer))
      become(1)
      render(<App />)
      await act(async () => {})
      return accept
    }
    const unconfirmed = { data: null, error: "We couldn't confirm your email address right now. Try again in a moment.", status: 503, code: 'email_unconfirmed' }

    it('still says that the student joined once the class’s projects have loaded', async () => {
      let answer!: (result: Awaited<ReturnType<typeof api.getProjects>>) => void
      vi.mocked(api.getProjects).mockImplementation((organizationId) => organizationId ? new Promise((resolve) => { answer = resolve }) : Promise.resolve({ data: [], error: null }))
      await openInvitation({ data: { id: 7, name: 'Period 1', slug: 'period-1', role: 'student' }, error: null, status: 200 })
      expect(await screen.findByText('Joined Period 1.')).toBeTruthy()
      await act(async () => answer({ data: [{ ...inCloud('31', 1, 'Class work'), organizationId: '7' }], error: null }))
      expect(sidebar()).toContain('Class work')
      expect(screen.getByText('Joined Period 1.')).toBeTruthy()
    })

    it('says that an email address could not be confirmed, and joins on the next try without a reload', async () => {
      const accept = await openInvitation(unconfirmed, unconfirmed, { data: { id: 7, name: 'Period 1', slug: 'period-1', role: 'student' }, error: null, status: 200 })
      const card = screen.getByRole('region', { name: 'Organization invitation' })
      expect(within(card).getByRole('alert').textContent).toBe(unconfirmed.error)
      // It waits for the student, and stays when it fails again.
      expect(accept).toHaveBeenCalledTimes(1)
      const user = userEvent.setup()
      await user.click(within(card).getByRole('button', { name: 'Try again' }))
      expect(within(card).getByRole('alert').textContent).toBe(unconfirmed.error)
      await user.click(within(card).getByRole('button', { name: 'Try again' }))
      expect(await screen.findByText('Joined Period 1.')).toBeTruthy()
      expect(accept).toHaveBeenCalledTimes(3)
      expect(screen.queryByRole('region', { name: 'Organization invitation' })).toBeNull()
      expect(window.location.hash).toBe('')
    })

    it.each([['there is no connection', 0, 'Failed to fetch'], ['the server fails', 502, 'Request failed with status 502']])('keeps the invitation open when %s, and joins on the next try', async (_name, status, error) => {
      const accept = await openInvitation(unconfirmed, { data: null, error, status }, { data: { id: 7, name: 'Period 1', slug: 'period-1', role: 'student' }, error: null, status: 200 })
      const card = screen.getByRole('region', { name: 'Organization invitation' })
      const user = userEvent.setup()
      await user.click(within(card).getByRole('button', { name: 'Try again' }))
      expect(within(card).getByRole('alert').textContent).toBe("We couldn't accept the invitation right now. Try again in a moment.")
      expect(accept).toHaveBeenCalledTimes(2)
      await user.click(within(card).getByRole('button', { name: 'Try again' }))
      expect(await screen.findByText('Joined Period 1.')).toBeTruthy()
    })

    it('says so before the account of a new student can open, keeps the work here usable, and joins by itself afterwards', async () => {
      const accept = await openInvitation()
      become(null)
      const [retry, signOut] = [vi.fn(async () => {}), vi.fn(async () => {})]
      authHarness.value = { ...authHarness.value, cloudAuth: { ...TEST_CLOUD_AUTH, status: 'checking' }, unconfirmed: { message: unconfirmed.error, retry, signOut } }
      cleanup()
      accept.mockReset().mockResolvedValue({ data: { id: 7, name: 'Period 1', slug: 'period-1', role: 'student' }, error: null, status: 200 })
      const open = render(<App />)
      const card = await screen.findByRole('region', { name: 'Organization invitation' })
      expect(within(card).getByRole('alert').textContent).toBe(unconfirmed.error)
      expect(within(card).queryByRole('button', { name: /Sign in|Create account/ })).toBeNull()
      expect(screen.getByLabelText('Project name')).toBeTruthy()
      await userEvent.setup().click(within(card).getByRole('button', { name: 'Try again' }))
      expect(retry).toHaveBeenCalledTimes(1)
      expect(accept).not.toHaveBeenCalled()
      await userEvent.setup().click(within(card).getByRole('button', { name: 'Sign out' }))
      expect(signOut).toHaveBeenCalledTimes(1)

      // This button asks for the account again. It must not look like the way to sign out.
      authHarness.value = { ...authHarness.value, unconfirmed: { message: 'Still here.', signOutFailed: true, retry, signOut } }
      open.rerender(<App />)
      expect(within(card).queryByRole('button', { name: 'Try again' })).toBeNull()
      await userEvent.setup().click(within(card).getByRole('button', { name: 'Retry sign-in' }))
      expect([retry.mock.calls.length, signOut.mock.calls.length]).toEqual([2, 1])

      become(1)
      open.rerender(<App />)
      expect(await screen.findByText('Joined Period 1.')).toBeTruthy()
      expect(accept).toHaveBeenCalledTimes(1)
    })

    it('says that an invitation is for someone else, and to whom this account belongs, until it is closed', async () => {
      let refuse!: (answer: Awaited<ReturnType<typeof api.acceptInvitation>>) => void
      vi.spyOn(api, 'acceptInvitation').mockReturnValueOnce(new Promise((resolve) => { refuse = resolve }))
      const accept = await openInvitation()
      await act(async () => refuse({ data: null, error: 'This invitation is for a different account.', status: 403 }))
      const card = screen.getByRole('region', { name: 'Organization invitation' })
      expect(within(card).getByRole('alert').textContent).toBe("This invitation is for a different account. You're signed in as student1@example.com.")
      expect(within(card).queryByRole('button', { name: 'Try again' })).toBeNull()
      // Still there for the right person, who may sign in next.
      expect(window.location.hash).toBe('#invite=token')
      await userEvent.setup().click(within(card).getByRole('button', { name: 'Close' }))
      expect(screen.queryByRole('region', { name: 'Organization invitation' })).toBeNull()
      expect(window.location.hash).toBe('')
      expect(accept).toHaveBeenCalledTimes(1)
    })

    it('gives a backup that was still being read to nobody else', async () => {
      const own = inCloud('21', 2, 'Page')
      localStorage.setItem(`${STORAGE_KEY}:2`, JSON.stringify({ activeProjectId: '21', projects: [own], confirmed: { 21: fingerprint(own) } }))
      const mine = createProject('python', 'Private loops')
      const backup = serializeWorkspaceBackup(createWorkspaceBackup({ library: { activeProjectId: mine.id, projects: [mine] }, theme: 'light', colorMode: 'default' }))
      become(1)
      const open = render(<App />)
      await act(async () => {})
      await userEvent.setup().click(within(await openProjectMenu(userEvent.setup())).getByRole('button', { name: /backup/i }))
      let read!: (text: string) => void
      const file = new File([], 'backup.json')
      Object.defineProperty(file, 'text', { value: () => new Promise<string>((resolve) => { read = resolve }) })
      fireEvent.change(document.querySelector('.workspace-transfer input[type=file], [role=dialog] input[type=file]')!, { target: { files: [file] } })
      getProjects.mockResolvedValue({ data: [own], error: null })
      become(2)
      open.rerender(<App />)
      await act(async () => {})
      await act(async () => read(backup))
      expect(everywhere()).not.toContain('Private loops')
      expect(localStorage.getItem(`${STORAGE_KEY}:2`)).not.toContain('Private loops')
    })

    it('keeps the starter of an empty list when a checkpoint was saved on it before the projects arrived', async () => {
      let answer!: (result: Awaited<ReturnType<typeof api.getProjects>>) => void
      getProjects.mockReturnValue(new Promise((resolve) => { answer = resolve }))
      become(1)
      render(<App />)
      await act(async () => {})
      createLocalCheckpoint(storedLibrary().projects[0], 'Before lunch')
      await act(async () => answer({ data: [inCloud('11', 1, 'Loops')], error: null }))
      expect(sidebar()).toContain('Loops')
      expect(sidebar()).toContain('Playground')
    })

    it('puts text back that another tab wrote over, when the page goes away before it was sent', async () => {
      const own = inCloud('11', 1, 'Loops')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [own], confirmed: { 11: fingerprint(own) } }))
      getProjects.mockResolvedValue({ data: [own], error: null })
      become(1)
      render(<App />)
      await act(async () => {})
      const other = createAccountLibrary(1)
      act(() => editorHarness.onChange?.('# typed here'))
      other.save({ activeProjectId: '11', projects: [{ ...withText(own, '# typed there'), updatedAt: new Date().toISOString() }] }, true)
      const contents = () => storedLibrary().projects.map(({ files }) => files[0].content)
      expect(contents()).toEqual(['# typed there'])
      act(() => { window.dispatchEvent(new Event('pagehide')) })
      expect(contents()).toEqual(['# typed here', '# typed there'])
    })

    it('keeps the letters of two tabs that close at once, one on top of the other', async () => {
      const own = inCloud('11', 1, 'Loops', '# loops')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [own], confirmed: { 11: fingerprint(own) } }))
      getProjects.mockResolvedValue({ data: [own], error: null })
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      become(1)
      render(<App />)
      await act(async () => {})
      const other = createAccountLibrary(1)
      await act(async () => {
        editorHarness.onChange?.('# typed her')
        editorHarness.onChange?.('# typed here')
        other.save({ activeProjectId: '11', projects: [{ ...withText(own, '# typed there'), updatedAt: new Date().toISOString() }] }, false)
        // A browser runs what a handler has queued before it tells the page that it is hidden.
        window.dispatchEvent(new Event('pagehide'))
        await Promise.resolve()
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
        const contents = readList(1)!.projects.map(({ files }) => files[0].content)
        expect(contents.sort()).toEqual(['# typed here', '# typed there'])
      })
      expect(readList(1)!.projects.map(({ files }) => files[0].content).sort()).toEqual(['# typed here', '# typed there'])
    })

    it.each([['online', true], ['offline', false]])('leaves a letter typed in the same moment as the sign-out in its own project, and says that it is only here: %s', async (_name, online) => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
      sessionStorage.clear()
      const own = inCloud('11', 1, 'Loops', '# loops')
      getProjects.mockResolvedValue({ data: [own], error: null })
      become(1)
      const open = render(<App />)
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Loops'))
      // Drawn is not yet ready: nobody can type and sign out before the page has finished opening the project.
      await act(async () => {})
      act(() => {
        editorHarness.onChange?.('# typed her')
        editorHarness.onChange?.('# typed here')
        become(null)
        open.rerender(<App />)
      })
      await act(async () => {})
      expect(readList(1)!.projects.map(({ id, files }) => [id, files[0].content])).toEqual([['11', '# typed here']])
      expect(await screen.findByText(/^You're signed out\. 1 project has changes that are only on this computer\./)).toBeTruthy()
      expect(localStorage.getItem(STORAGE_KEY) ?? '').not.toContain('typed')
      expect(everywhere()).not.toContain('typed here')
    })

    it('sends nothing after a project was archived or restored: the account has it already', async () => {
      const [own, other] = [inCloud('11', 1, 'Loops'), inCloud('12', 1, 'Lists')]
      const answer = (archivedAt: string | null, lockVersion: number) => ({ data: { ...own, archivedAt, lockVersion, updatedAt: `2026-12-02T00:00:0${lockVersion}.000Z` }, error: null, status: 200, code: null, conflictProject: null })
      getProjects.mockResolvedValue({ data: [own, other], error: null })
      // Archiving saves the project first.
      const saves = vi.mocked(api.updateProject).mockResolvedValue(answer(null, 1))
      vi.spyOn(api, 'archiveProject').mockResolvedValue(answer('2026-12-02T00:00:00.000Z', 2))
      let restored!: (result: ReturnType<typeof answer>) => void
      vi.spyOn(api, 'unarchiveProject').mockReturnValue(new Promise((resolve) => { restored = resolve }))
      become(1)
      render(<App />)
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Loops'))
      const user = userEvent.setup()
      await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Archive' }))
      await user.click(screen.getByRole('button', { name: 'Archive project' }))
      await screen.findByText('Loops archived.')
      const list = document.querySelector<HTMLElement>('.sidebar-content')!
      await user.click(within(list).getByRole('button', { name: /^Archived/ }))
      await user.click(within(list).getByRole('button', { name: /Loops/ }))
      await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Restore' }))
      const later = () => act(() => new Promise((resolve) => { setTimeout(resolve, 1_000) }))
      await later()
      expect(saves).toHaveBeenCalledTimes(1)
      await act(async () => restored(answer(null, 3)))
      await later()
      expect(saves).toHaveBeenCalledTimes(1)
    }, 15_000)

    describe('a new project, when answers are slow or lost', () => {
      afterEach(() => { vi.useRealTimers() })
      const texts = (projects: SavedProject[]) => projects.map(({ files }) => files[0].content)
      const kept = () => texts(readList(1)!.projects)
      const type = (text: string) => act(async () => editorHarness.onChange!(text))
      const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
      const send = async () => { await type('# line 1'); await later(1_000) }

      /** An account whose API knows the key of each project, as Rails does. Answers come `after` so many milliseconds, or never. */
      async function openEmpty(delays: number[], owner = 1) {
        vi.useFakeTimers()
        const made = new Map<string, SavedProject>()
        const keys: string[] = []
        vi.mocked(api.createProject).mockRestore()
        vi.mocked(api.updateProject).mockRestore()
        vi.mocked(api.getProjects).mockImplementation(async () => ({ data: [...made.values()], error: null }))
        const reply = async (project: SavedProject, status: number) => {
          const answer = Response.json({ project: { ...project, id: Number(project.id), entry_path: project.entryPath, owner: { id: owner, full_name: 'Student' }, lock_version: project.lockVersion, created_at: project.createdAt, updated_at: project.updatedAt } }, { status })
          await new Promise((resolve) => { setTimeout(resolve, delays.shift() ?? 0) })
          return answer
        }
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
          const id = /projects\/(\d+)$/.exec(String(url))?.[1]
          if (!options?.body || !(id || String(url).endsWith('/api/v1/projects'))) return Response.json({ comments: [], unread_count: 0 })
          const sent = JSON.parse(String(options.body)) as { title: string; kind: SavedProject['kind']; entry_path: string; client_key: string; lock_version?: number; files: SavedProject['files'] }
          if (id) {
            const [key, stored] = [...made].find(([, project]) => project.id === id)!
            if (stored.lockVersion !== sent.lock_version) return Response.json({ error: 'Conflict', code: 'project_conflict', project: { ...stored, id: Number(id), lock_version: stored.lockVersion, created_at: stored.createdAt, updated_at: stored.updatedAt } }, { status: 409 })
            made.set(key, { ...stored, title: sent.title, files: sent.files, lockVersion: stored.lockVersion! + 1 })
            return reply(made.get(key)!, 200)
          }
          keys.push(sent.client_key)
          const known = made.get(sent.client_key)
          if (!known) made.set(sent.client_key, { ...inCloud(String(50 + made.size), owner, sent.title), kind: sent.kind, entryPath: sent.entry_path, files: sent.files })
          return reply(made.get(sent.client_key)!, known ? 200 : 201)
        })
        become(owner)
        const open = render(<App />)
        await later(0)
        return { open, keys, inAccount: () => texts([...made.values()]), made }
      }

      it('is made once however late the answers are, and is not called saved before it is', async () => {
        const { keys, inAccount } = await openEmpty(Array(4).fill(5 * 60_000))
        await send()
        for (let line = 2; line <= 8; line += 1) {
          await type(`# line ${line}`)
          await later(30_000)
          expect(screen.queryByText(/Saved to cloud/)).toBeNull()
        }
        expect(kept()).toEqual(['# line 8'])
        await later(5 * 60_000)
        expect(inAccount()).toEqual(['# line 8'])
        expect(kept()).toEqual(['# line 8'])
        expect(screen.getByText(/Saved to cloud/)).toBeTruthy()
        expect(keys.length).toBeGreaterThan(1)
        expect(new Set(keys).size).toBe(1)
      })

      it('is one project after a reload too, with what was typed since', async () => {
        const { open, inAccount } = await openEmpty([5 * 60_000])
        await send()
        await type('# line 2')
        act(() => { window.dispatchEvent(new Event('pagehide')) })
        open.unmount()
        setOpenWorkspace(null)
        resetArrivalForTests()
        render(<App />)
        for (let second = 0; second < 5; second += 1) await later(1_000)
        expect(inAccount()).toEqual(['# line 2'])
        expect(kept()).toEqual(['# line 2'])
        expect(screen.getByLabelText<HTMLTextAreaElement>('Code editor').value).toBe('# line 2')
      })

      it.each([['the only project', false], ['one of two', true]])('stays in the list when its unsent double is deleted while that is being sent again: %s', async (_name, hasOther) => {
        const { open, made, keys } = await openEmpty([5 * 60_000, 30_000])
        await send()
        if (hasOther) made.set('other', inCloud('12', 1, 'Lists', '# lists'))
        act(() => { window.dispatchEvent(new Event('pagehide')) })
        open.unmount()
        setOpenWorkspace(null)
        resetArrivalForTests()
        render(<App />)
        for (let second = 0; second < 3; second += 1) await later(1_000)
        expect(keys).toHaveLength(2)
        const ids = () => readList(1)!.projects.map(({ id }) => id).sort()
        expect(ids()).toHaveLength(hasOther ? 3 : 2)
        const press = (name: string) => act(async () => screen.getByRole('button', { name }).click())
        await press('More project actions')
        await press('Delete')
        await press('Delete project')
        await later(500)
        const left = hasOther ? ['12', '50'] : ['50']
        expect(ids()).toEqual(left)
        await later(60_000)
        expect(ids()).toEqual(left)
        expect(screen.getByLabelText('Project name')).toBeTruthy()
      })

      it('becomes a project of its own when someone went on with the one it made', async () => {
        const { made, inAccount } = await openEmpty([5 * 60_000])
        await send()
        const [key, first] = [...made][0]
        made.set(key, { ...withText(first, '# from the other computer'), lockVersion: 1 })
        await type('# line 2')
        await later(70_000)
        expect(inAccount()).toEqual(['# from the other computer', '# line 2'])
        expect(kept()).toEqual(['# line 2'])
        expect(screen.queryByText(/conflict/i)).toBeNull()
      })

      it('waits here for its owner after a sign-out', async () => {
        const { open } = await openEmpty([5 * 60_000])
        await send()
        await type('# line 2')
        expect(sessionStorage.getItem('hafa-code-sent-v1')).toMatch(/\d/)
        become(null)
        open.rerender(<App />)
        await later(0)
        expect(everywhere()).not.toContain('line 2')
        expect(sessionStorage.getItem('hafa-code-sent-v1')).toBeNull()
        expect(screen.getByText(/1 project has changes that are only on this computer/)).toBeTruthy()
        await later(5 * 60_000)
        expect(kept()).toEqual(['# line 2'])
      })
    })

    it('keeps the open file open when a project that is only in this browser is restored', async () => {
      const own = withText(createProject('python', 'Loops'), '# loops')
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: own.id, projects: [{ ...own, files: [...own.files, { path: 'helper.py', language: 'python', content: '# helps' }], archivedAt: '2026-12-01T00:00:00.000Z' }, createProject('python', 'Lists')] }))
      render(<App />)
      await act(async () => {})
      const helper = () => screen.getAllByText('helper.py').map((label) => label.closest<HTMLButtonElement>('.file-tabs button, .file-row-main')).find(Boolean)!
      const user = userEvent.setup()
      await user.click(helper())
      await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Restore' }))
      await screen.findByText('Loops restored.')
      expect(helper().closest('.active')).toBeTruthy()
    })

    it.each([
      ['signed in', true, 'New work is saved to your account.'],
      ['still being checked', undefined, ''],
      ['not checked yet', null, 'New work stays in this browser until you sign in again.'],
      ['signed out', false, 'Your work stays in this browser until you sign in or share it.'],
    ])('says on the front page where work is, for someone %s', async (_name, signedIn, line) => {
      window.history.replaceState(null, '', '/?about')
      // While it is being checked, this browser may not know of an account yet.
      if (signedIn || signedIn === null) rememberLastAccount({ id: 1, person: 'person_1' })
      authHarness.value = signedIn ? student(1) : { ...student(1), isSignedIn: false, isLoading: signedIn === undefined, user: null, account: signedIn === null ? { id: 1, person: 'person_1' } : null }
      render(<App />)
      await act(async () => {})
      expect(document.querySelector('.door-footer p')?.textContent).toBe(line)
    })

    describe('typing while the account is asked to do something with the project', () => {
      type SaveResult = Awaited<ReturnType<typeof api.updateProject>>

      /** An account whose server refuses a save made on an older version, as Rails does. Each answer waits for the test. */
      async function openLoops(archived = false) {
        const user = userEvent.setup()
        const main = inCloud('11', 1, 'Loops')
        let stored: SavedProject = { ...main, files: [...main.files, { path: 'helper.py', language: 'python', content: '# helps' }], archivedAt: archived ? '2026-12-01T00:00:00.000Z' : null }
        getProjects.mockResolvedValue({ data: archived ? [inCloud('12', 1, 'Lists'), stored] : [stored, inCloud('12', 1, 'Lists')], error: null })
        const waiting: Array<{ name: string; answer: (arrives?: boolean) => void }> = []
        const asked = (name: string, change: () => Partial<SavedProject> | null) => new Promise<SaveResult>((resolve) => {
          waiting.push({ name, answer: (arrives = true) => {
            const next = change()
            if (next) stored = { ...stored, ...next, lockVersion: stored.lockVersion! + 1, updatedAt: new Date(Date.now() + 1_000).toISOString() }
            resolve(!arrives ? { data: null, error: "No answer came back, so we can't tell if this went through", status: 0, code: 'no_answer', conflictProject: null } : next
              ? { data: stored, error: null, status: 200, code: null, conflictProject: null }
              : { data: null, error: 'Conflict', status: 409, code: 'project_conflict', conflictProject: stored })
          } })
        })
        vi.mocked(api.updateProject).mockImplementation((sent) => asked('save', () => sent.lockVersion === stored.lockVersion ? { title: sent.title, files: sent.files } : null))
        vi.spyOn(api, 'archiveProject').mockImplementation(() => asked('archive', () => ({ archivedAt: '2026-12-02T00:00:00.000Z' })))
        vi.spyOn(api, 'unarchiveProject').mockImplementation(() => asked('restore', () => ({ archivedAt: null })))
        vi.spyOn(api, 'createCheckpoint').mockResolvedValue({ data: null, error: 'Not in this test' } as Awaited<ReturnType<typeof api.createCheckpoint>>)
        become(1)
        render(<App />)
        await screen.findAllByText('Lists')
        if (archived) {
          const list = document.querySelector<HTMLElement>('.sidebar-content')!
          await user.click(within(list).getByRole('button', { name: /^Archived/ }))
          await user.click(within(list).getByRole('button', { name: /Loops/ }))
        }
        await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Loops'))
        return {
          user,
          type: (text: string) => act(async () => editorHarness.onChange!(text)),
          server: () => stored,
          /** The student's other computer saves the same project. */
          saveElsewhere: (text: string) => { stored = { ...withText(stored, text), lockVersion: stored.lockVersion! + 1 } },
          /** Lets the server answer the next request, which has to be this one. */
          answer: async (name: string, arrives = true) => {
            await waitFor(() => expect(waiting[0]?.name).toBe(name), { timeout: 3_000 })
            await act(async () => waiting.shift()!.answer(arrives))
          },
          expectKept: async (text: string) => {
            const mine = () => readList(1)!.projects.filter(({ title }) => title.includes('Loops')).map(({ id, files }) => [id, files[0].content])
            await waitFor(() => expect(mine()).toEqual([['11', text]]))
            // Every save that is still to come gets its answer.
            await waitFor(async () => {
              const next = waiting.shift()
              if (next) await act(async () => next.answer())
              expect(stored.files[0].content).toBe(text)
            }, { timeout: 4_000 })
            await act(async () => {})
            expect(mine()).toEqual([['11', text]])
          },
        }
      }
      const archive = async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Archive' }))
        await user.click(screen.getByRole('button', { name: 'Archive project' }))
      }
      const restore = async (user: ReturnType<typeof userEvent.setup>) => user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Restore' }))

      it('keeps what is typed while a checkpoint saves the project first', async () => {
        const { user, type, answer, expectKept } = await openLoops()
        await user.click(screen.getAllByRole('button', { name: 'Save' })[0])
        await type('# typed meanwhile')
        await answer('save')
        await expectKept('# typed meanwhile')
      }, 15_000)

      it.each(['save', 'archive'])('keeps what is typed while an archive waits for its %s', async (moment) => {
        const { user, type, answer, expectKept } = await openLoops()
        await archive(user)
        if (moment === 'archive') await answer('save')
        await type('# typed meanwhile')
        if (moment === 'save') await answer('save')
        await answer('archive')
        await screen.findByText('Loops archived.')
        await expectKept('# typed meanwhile')
      }, 15_000)

      it.each(['before', 'during'])('keeps what is typed in an archived project just %s its restore', async (moment) => {
        const { user, type, answer, expectKept } = await openLoops(true)
        if (moment === 'before') await type('# typed meanwhile')
        await restore(user)
        if (moment === 'before') await answer('save')
        else await type('# typed meanwhile')
        await answer('restore')
        await screen.findByText('Loops restored.')
        await expectKept('# typed meanwhile')
      }, 15_000)

      it.each(['archive', 'restore'])('keeps both texts when another computer saved just before the %s', async (action) => {
        const { user, type, answer, server, saveElsewhere } = await openLoops(action === 'restore')
        if (action === 'archive') {
          await archive(user)
          await answer('save')
        } else await restore(user)
        saveElsewhere('# from the other computer')
        await type('# typed meanwhile')
        await answer(action)
        await answer('save')
        await screen.findByText(/^Another tab saved first/)
        expect(server().files[0].content).toBe('# from the other computer')
        expect(readList(1)!.projects.filter(({ title }) => title.includes('Loops')).map(({ title, files }) => [title, files[0].content]).sort()).toEqual([
          ['Loops Conflict Copy', '# typed meanwhile'],
          ['Loops', '# from the other computer'],
        ])
      }, 15_000)

      it('keeps a second edit made in the same millisecond as the text that was sent', async () => {
        const { user, type, answer, expectKept } = await openLoops()
        vi.spyOn(Date.prototype, 'toISOString').mockImplementation(() => '2026-12-05T00:00:00.000Z')
        await type('# one')
        await answer('save')
        await type('# two')
        await waitFor(() => expect(api.updateProject).toHaveBeenCalledTimes(2), { timeout: 3_000 })
        await type('# three')
        await answer('save')
        await user.click(screen.getAllByRole('button', { name: 'Save' })[0])
        await type('# four')
        await answer('save')
        await expectKept('# four')
      }, 15_000)

      it('finds out by itself about a save whose answer never came, and makes no copy of it', async () => {
        const { user, type, answer, server } = await openLoops()
        await type('# typed first')
        await archive(user)
        // Rails has saved it, and nobody here knows.
        await answer('save', false)
        expect(await screen.findByText(/^No answer came back, so we can't tell if this went through\. Your local copy is still safe/)).toBeTruthy()
        expect(screen.queryByText(/failed/)).toBeNull()
        await answer('save')
        await screen.findByText('Saved to cloud + local backup')
        expect(server().files[0].content).toBe('# typed first')
        await archive(user)
        await answer('save')
        await answer('archive')
        await screen.findByText('Loops archived.')
        expect(readList(1)!.projects.filter(({ title }) => title.includes('Conflict'))).toEqual([])
      }, 15_000)

      it.each(['the next save', 'a checkpoint'])('goes over its own earlier text when %s finds out that the account has it', async (finder) => {
        const { user, type, answer, server } = await openLoops()
        await type('# typed first')
        await answer('save', false)
        await type('# typed since')
        if (finder === 'a checkpoint') await user.click(screen.getAllByRole('button', { name: 'Save' })[0])
        await answer('save')
        await answer('save')
        await waitFor(() => expect(server().files[0].content).toBe('# typed since'))
        await screen.findByText('Saved to cloud + local backup')
        expect(readList(1)!.projects.filter(({ title }) => title.includes('Conflict'))).toEqual([])
      }, 15_000)

      it.each([[401, 'the next save'], [429, 'the next save'], [500, 'the next save'], [401, 'a checkpoint'], [500, 'a checkpoint']] as const)('still knows its own earlier text after a %s in between, for %s', async (status, finder) => {
        const { user, type, answer, server } = await openLoops()
        await type('# typed first')
        await answer('save', false)
        const before = vi.mocked(api.updateProject).mock.calls.length
        // Says nothing about what the account has.
        vi.mocked(api.updateProject).mockResolvedValueOnce({ data: null, error: 'Not now', status, code: null, conflictProject: null })
        await type('# typed since')
        if (finder === 'a checkpoint') await user.click(screen.getAllByRole('button', { name: 'Save' })[0])
        await waitFor(() => expect(api.updateProject).toHaveBeenCalledTimes(before + 1), { timeout: 5_000 })
        await type('# typed last')
        await answer('save')
        await answer('save')
        await waitFor(() => expect(server().files[0].content).toBe('# typed last'))
        await screen.findByText('Saved to cloud + local backup')
        expect(readList(1)!.projects.filter(({ title }) => title.includes('Conflict'))).toEqual([])
      }, 15_000)

      it('keeps the text of a second Save in mind when the first one is answered', async () => {
        const { user, type, answer, server } = await openLoops()
        const save = () => user.click(screen.getAllByRole('button', { name: 'Save' })[0])
        await save()
        await type('# typed first')
        await save()
        await answer('save')
        await answer('save', false)
        await type('# typed since')
        await answer('save')
        await answer('save')
        await waitFor(() => expect(server().files[0].content).toBe('# typed since'))
        await screen.findByText('Saved to cloud + local backup')
        expect(readList(1)!.projects.filter(({ title }) => title.includes('Conflict'))).toEqual([])
      }, 15_000)

      it('asks for the same copy again when nobody knows if it was made, and for a new one after that', async () => {
        const { user, answer } = await openLoops()
        const lost = { data: null, error: "No answer came back, so we can't tell if this went through", status: 0, code: 'no_answer', conflictProject: null }
        const copy = vi.spyOn(api, 'duplicateProject').mockResolvedValueOnce(lost).mockResolvedValueOnce({ ...lost, error: 'Not now', status: 500, code: null }).mockResolvedValue({ data: inCloud('13', 1, 'Loops Copy'), error: null, status: 200, code: null, conflictProject: null })
        const duplicate = async () => {
          await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Duplicate' }))
          await user.click(screen.getByRole('button', { name: 'Duplicate here' }))
          await answer('save')
        }
        await duplicate()
        await screen.findByText(/^No answer came back/)
        const keys = () => copy.mock.calls.map(([, , key]) => key)
        // A server in trouble does not say if it was made.
        for (const says of [/^Could not duplicate project: Not now/, /^Project duplicated/]) {
          await user.click(screen.getByRole('button', { name: 'Duplicate here' }))
          await answer('save')
          await screen.findByText(says)
        }
        expect(new Set(keys()).size).toBe(1)
        await user.click(within(document.querySelector<HTMLElement>('.sidebar-content')!).getByRole('button', { name: /^Loops(?! Copy)/ }))
        await duplicate()
        await waitFor(() => expect(keys()).toHaveLength(4))
        expect(keys()[3]).not.toBe(keys()[0])
      }, 15_000)

      it.each([
        ['the copy is in the account', 'at the copy', [404, 'Loops Copy'], /^Project duplicated/],
        ['the copy is in the account', 'at the save before it', [404, 'Loops Copy'], /^Project duplicated/],
        ['the original was closed to them', 'at the copy', [403, 'Loops Copy'], /^Project duplicated/],
        ['no copy arrived', 'at the copy', [404, 'Other Copy'], /^Could not duplicate project: Gone/],
      ] as const)('looks for the copy when the original has gone since a lost answer: %s, found out %s', async (_name, foundOut, [status, title], says) => {
        const { user, answer, server } = await openLoops()
        const nothing = { data: null, conflictProject: null }
        const gone = { ...nothing, error: 'Gone', status, code: null }
        vi.spyOn(api, 'duplicateProject').mockResolvedValueOnce({ ...nothing, error: "No answer came back, so we can't tell if this went through", status: 0, code: 'no_answer' }).mockResolvedValue(gone)
        await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Duplicate' }))
        await user.click(screen.getByRole('button', { name: 'Duplicate here' }))
        await answer('save')
        await screen.findByText(/^No answer came back/)
        vi.mocked(api.getProjects).mockClear()
        getProjects.mockResolvedValue({ data: [{ ...server(), id: '13', title, lockVersion: 0 }], error: null })
        if (foundOut === 'at the save before it') vi.mocked(api.updateProject).mockResolvedValue(gone)
        await user.click(screen.getByRole('button', { name: 'Duplicate here' }))
        if (foundOut === 'at the copy') await answer('save')
        await screen.findByText(says)
        expect(api.getProjects).toHaveBeenCalledTimes(1)
        expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe(title === 'Loops Copy' ? title : 'Loops')
      }, 15_000)

      it.each([
        ['stays quiet: its text is in the account, as the copy', false, 404, 1, /^Project duplicated/],
        ['still says so when only a classmate has the same text', false, 404, 2, /^Cloud save failed: Gone/],
        ['still says so when more was typed in it', true, 404, 1, /^Cloud save failed: Gone/],
        ['still says so when the server is in trouble', false, 500, 1, /^Cloud save failed: Gone/],
      ] as const)('a late save of an original that has gone %s', async (_name, typeMore, status, owner, says) => {
        const { user, answer, type, server } = await openLoops()
        const nothing = { data: null, conflictProject: null }
        const gone = { ...nothing, error: 'Gone', status: 404, code: null }
        vi.spyOn(api, 'duplicateProject').mockResolvedValue({ ...nothing, error: "No answer came back, so we can't tell if this went through", status: 0, code: 'no_answer' })
        await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Duplicate' }))
        await user.click(screen.getByRole('button', { name: 'Duplicate here' }))
        await answer('save')
        await screen.findByText(/^No answer came back/)
        getProjects.mockResolvedValue({ data: [{ ...server(), id: '13', title: 'Loops Copy', lockVersion: 0, owner: { id: owner, fullName: 'Student' } }], error: null })
        const save = vi.mocked(api.updateProject).mockResolvedValue(gone)
        await user.click(screen.getByRole('button', { name: 'Duplicate here' }))
        await screen.findByText(/^Project duplicated/)
        save.mockClear().mockResolvedValue({ ...gone, status })
        if (typeMore) {
          await user.click(within(document.querySelector<HTMLElement>('.sidebar-content')!).getByRole('button', { name: /^Loops(?! Copy)/ }))
          await type('# more')
        }
        await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3_000 })
        await act(async () => {})
        expect(document.querySelector('.toast')?.textContent).toMatch(says)
      }, 15_000)

      it('sends a letter that arrives just as the project is archived', async () => {
        const { user, answer, server } = await openLoops()
        await archive(user)
        await answer('save')
        // The editor passes the letter on after the answer, as it lets go of the project.
        await act(async () => {
          const passOn = editorHarness.onChange!
          await answer('archive')
          passOn('# last letter')
        })
        await screen.findByText('Loops archived.')
        await answer('save')
        expect(server().files[0].content).toBe('# last letter')
      }, 15_000)

      it('keeps the open file open when the project is restored', async () => {
        const { user, answer } = await openLoops(true)
        const helper = () => screen.getAllByText('helper.py').map((label) => label.closest<HTMLButtonElement>('.file-tabs button, .file-row-main')).find(Boolean)!
        await user.click(helper())
        await restore(user)
        await answer('restore')
        await screen.findByText('Loops restored.')
        expect(helper().closest('.active')).toBeTruthy()
      }, 15_000)

      it('waits for a save already on its way before it archives', async () => {
        const { user, type, answer, expectKept } = await openLoops()
        await type('# typed first')
        await waitFor(() => expect(api.updateProject).toHaveBeenCalledTimes(1), { timeout: 3_000 })
        await archive(user)
        await answer('save')
        await answer('save')
        await answer('archive')
        await screen.findByText('Loops archived.')
        await expectKept('# typed first')
      }, 15_000)

      it.each(['Archive', 'Duplicate', 'Save checkpoint', 'Restore'])('%s takes in a save on its way before it sends what was typed since', async (action) => {
        const { user, type, answer, server } = await openLoops(action === 'Restore')
        vi.spyOn(api, 'duplicateProject').mockResolvedValue({ data: null, error: 'Not in this test', status: 422, code: null, conflictProject: null })
        await type('# typed first')
        await waitFor(() => expect(api.updateProject).toHaveBeenCalledTimes(1), { timeout: 3_000 })
        await type('# typed since')
        if (action === 'Archive') await archive(user)
        else if (action === 'Restore') await restore(user)
        else if (action === 'Save checkpoint') await user.click(screen.getAllByRole('button', { name: 'Save' })[0])
        else {
          await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Duplicate' }))
          await user.click(screen.getByRole('button', { name: 'Duplicate here' }))
        }
        await answer('save')
        await answer('save')
        if (action === 'Archive' || action === 'Restore') await answer(action.toLowerCase())
        if (action === 'Duplicate') await waitFor(() => expect(api.duplicateProject).toHaveBeenCalledTimes(1))
        if (action === 'Save checkpoint') await waitFor(() => expect(api.createCheckpoint).toHaveBeenCalledTimes(1))
        expect(vi.mocked(api.updateProject).mock.calls.map(([{ lockVersion }]) => lockVersion)).toEqual([0, 1])
        expect(server().files[0].content).toBe('# typed since')
        expect(screen.queryByText(/conflict/i)).toBeNull()
      }, 15_000)

      it('does not call a checkpoint failed when nobody knows if its save went through', async () => {
        const { user, type, answer } = await openLoops()
        await type('# typed first')
        await user.click(screen.getAllByRole('button', { name: 'Save' })[0])
        await answer('save', false)
        expect(await screen.findByText(/^No answer came back, so we can't tell if this went through\..* The checkpoint was saved in this browser only\.$/)).toBeTruthy()
        // Feedback has its own line, and nothing answers it in this test.
        expect(screen.queryAllByText(/failed|could not/i).filter((line) => !line.matches('.feedback-error'))).toEqual([])
      }, 15_000)

      it('says so when a save was never confirmed and no other try is coming', async () => {
        const { type, answer } = await openLoops()
        await type('# typed first')
        for (let tries = 0; tries < 4; tries += 1) {
          await waitFor(() => expect(api.updateProject).toHaveBeenCalledTimes(tries + 1), { timeout: 7_000 })
          await answer('save', false)
        }
        expect(screen.getByText('Not confirmed · edit or reconnect to try again')).toBeTruthy()
        expect(screen.queryByText(/failed/)).toBeNull()
      }, 25_000)

      it('still keeps both texts when a checkpoint is what finds out that another computer saved', async () => {
        const { user, type, answer, server, saveElsewhere } = await openLoops(true)
        await restore(user)
        saveElsewhere('# from the other computer')
        await type('# typed meanwhile')
        await answer('restore')
        await user.click(screen.getAllByRole('button', { name: 'Save' })[0])
        await answer('save')
        await answer('save')
        await screen.findByText(/^Another tab saved first/)
        expect(server().files[0].content).toBe('# from the other computer')
        expect(readList(1)!.projects.map(({ files }) => files[0].content)).toEqual(expect.arrayContaining(['# typed meanwhile', '# from the other computer']))
      }, 15_000)
    })

    it('hands a project that another tab made meanwhile to nobody, when it learns that someone else is here', async () => {
      const theirs = inCloud('11', 1, 'Private loops')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [theirs], confirmed: { 11: fingerprint(theirs) } }))
      rememberLastAccount({ id: 1, person: 'person_1' })
      authHarness.value = { ...student(1), isSignedIn: false, isLoading: true, user: null, account: { id: 1, person: 'person_1' } }
      const open = render(<App />)
      await act(async () => {})
      createAccountLibrary(1).save({ activeProjectId: '11', projects: [theirs, createProject('python', 'Private draft')] }, true)
      noteDeparture({ left: 1, signedIn: null, mistaken: true })
      authHarness.value = { ...student(1), isSignedIn: false, user: null, account: null }
      open.rerender(<App />)
      await act(async () => {})
      expect(everywhere()).not.toContain('Private')
      expect(guestList()).not.toContain('Private draft')
    })

    it.each([
      ['another tab’s text of it, kept as a Conflict Copy', async (theirs: SavedProject) => {
        createAccountLibrary(1).save({ activeProjectId: '11', projects: [withText(theirs, '# Private, from the other tab')] }, false)
        fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Private, renamed here' } })
        await screen.findByText(/Its version is safe in a new Conflict Copy/)
      }],
      ['a duplicate of it', async () => {
        const user = userEvent.setup()
        await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Duplicate' }))
        await user.click(screen.getByRole('button', { name: 'Duplicate here' }))
        await waitFor(() => expect(readList(1)!.projects).toHaveLength(2))
      }],
    ])('hands no copy of an account’s project to a guest, when it learns that nobody is here: %s', async (_name, copy) => {
      const theirs = inCloud('11', 1, 'Private loops', '# Private')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [theirs], confirmed: { 11: fingerprint(theirs) } }))
      rememberLastAccount({ id: 1, person: 'person_1' })
      authHarness.value = { ...student(1), isSignedIn: false, isLoading: true, user: null, account: { id: 1, person: 'person_1' } }
      const open = render(<App />)
      await act(async () => {})
      await copy(theirs)
      expect(readList(1)!.projects).toHaveLength(2)
      noteDeparture({ left: 1, signedIn: null, mistaken: true })
      authHarness.value = { ...student(1), isSignedIn: false, user: null, account: null }
      open.rerender(<App />)
      await act(async () => {})
      expect(everywhere()).not.toContain('Private')
      expect(localStorage.getItem(STORAGE_KEY) ?? '').not.toContain('Private')
      // It waits for the student it belongs to.
      expect(readList(1)!.projects.map(({ title }) => title)).toContainEqual(expect.stringMatching(/ Copy$/))
    })

    it.each([['', ['Lesson one']], [', with their duplicate of it', ['Lesson one Copy', 'Lesson one']]])('brings a lesson that was opened before anyone could say who was signed in to the person who opened it%s', async (_name, titles) => {
      const theirs = inCloud('11', 1, 'Private loops')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [theirs], confirmed: { 11: fingerprint(theirs) } }))
      window.history.replaceState(null, '', `/#project=${encodeProjectForShare({ ...createProject('python', 'Lesson one'), files: [{ path: 'main.py', language: 'python', content: '# lesson' }] })}`)
      rememberLastAccount({ id: 1, person: 'person_1' })
      authHarness.value = { ...student(1), isSignedIn: false, isLoading: true, user: null, account: { id: 1, person: 'person_1' } }
      const open = render(<App />)
      await act(async () => {})
      expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Lesson one')
      if (titles.length > 1) {
        const user = userEvent.setup()
        await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Duplicate' }))
        await user.click(screen.getByRole('button', { name: 'Duplicate here' }))
        await waitFor(() => expect(readList(1)!.projects).toHaveLength(3))
      }
      noteDeparture({ left: 1, signedIn: null, mistaken: true })
      authHarness.value = { ...student(1), isSignedIn: false, user: null, account: null }
      open.rerender(<App />)
      await act(async () => {})
      expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe(titles[0])
      expect(guestList()).toEqual(expect.arrayContaining(titles))
      expect(everywhere()).not.toContain('Private loops')
      expect(localStorage.getItem(`${STORAGE_KEY}:1`) ?? '').not.toContain('Lesson one')
    })

    it('lets a signed-in student change and save a copy from an older link that names its maker', async () => {
      const made = { ...createProject('python', 'From a classmate'), owner: { id: 2, fullName: 'Demo Maker' } }
      const oldLink = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(made))))
      const create = vi.spyOn(api, 'createProject').mockResolvedValue({ data: null, error: 'Service unavailable' } as never)
      window.history.replaceState(null, '', `/#project=${encodeURIComponent(oldLink)}`)
      authHarness.value = student(1)
      render(<App />)
      await waitFor(() => expect(create).toHaveBeenCalled(), { timeout: 4000 })
      expect(create.mock.calls[0][0]).toMatchObject({ title: 'From a classmate', files: made.files })
      expect(document.body.textContent).not.toContain('Demo Maker')
      expect(everywhere()).not.toContain('Demo Maker')
    })

    it("saves a classmate's exported class project as the student's own, outside the class", async () => {
      const made = { ...createProject('python', 'From a classmate'), owner: { id: 2, fullName: 'Demo Maker' }, organizationId: '9', organization: { id: 9, name: 'Demo Class', slug: 'demo-class' }, visibility: 'organization' }
      const create = vi.spyOn(api, 'createProject').mockResolvedValue({ data: null, error: 'Service unavailable' } as never)
      authHarness.value = student(1)
      render(<App />)
      await act(async () => {})
      await importFile(userEvent.setup(), made)
      const sent = () => create.mock.calls.map(([project]) => project).find(({ title }) => title === 'From a classmate')
      await waitFor(() => expect(sent()).toBeTruthy(), { timeout: 4000 })
      expect(sent()).toMatchObject({ files: made.files, organizationId: null, visibility: 'private' })
      expect(everywhere()).not.toContain('Demo Class')
    })

    it('leaves nothing of a visitor with the student whose list showed, when a letter comes in the same moment as the answer', async () => {
      const theirs = inCloud('11', 1, 'Private loops')
      localStorage.setItem(`${STORAGE_KEY}:1`, JSON.stringify({ activeProjectId: '11', projects: [theirs], confirmed: { 11: fingerprint(theirs) } }))
      rememberLastAccount({ id: 1, person: 'person_1' })
      authHarness.value = { ...student(1), isSignedIn: false, isLoading: true, user: null, account: { id: 1, person: 'person_1' } }
      window.history.replaceState(null, '', `/#project=${encodeProjectForShare(createProject('python', 'Lesson one'))}`)
      const open = render(<App />)
      await act(async () => {})
      await act(async () => editorHarness.onChange?.('# visitor'))
      act(() => {
        editorHarness.onChange?.('# visitor a')
        editorHarness.onChange?.('# visitor ab')
        passOnTyped()
        noteDeparture({ left: 1, signedIn: null, mistaken: true })
        authHarness.value = { ...student(1), isSignedIn: false, user: null, account: null }
        open.rerender(<App />)
      })
      await act(async () => {})
      expect(localStorage.getItem(STORAGE_KEY)).toContain('# visitor ab')
      expect(localStorage.getItem(`${STORAGE_KEY}:1`) ?? '').not.toContain('visitor')
    })
  })

  it('does not claim an unconfirmed cloud save when local storage is unavailable', async () => {
    authHarness.value = {
      isSignedIn: true,
      isLoading: false,
      user: { id: 7, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' },
      organizations: [],
      syncSession: vi.fn(),
      cloudAuth: TEST_CLOUD_AUTH,
    }
    vi.spyOn(api, 'getProjects').mockResolvedValue({ data: null, error: 'offline' })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage access denied', 'SecurityError')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage quota exceeded', 'QuotaExceededError')
    })

    render(<App />)

    // One about storage and one about the cloud.
    await screen.findAllByRole('alert')
    // The label it settles on. "Checking cloud save" shows only for a moment before it.
    await waitFor(() => expect(
      [...document.querySelectorAll('.save-status')].map((element) => element.textContent),
    ).toContain('Waiting to save · local backup unavailable'))
  })

  it('keeps the active runner mounted when a local project receives its cloud id', async () => {
    const user = userEvent.setup()
    authHarness.value = {
      isSignedIn: true,
      isLoading: false,
      user: { id: 7, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' },
      organizations: [],
      syncSession: vi.fn(),
      cloudAuth: TEST_CLOUD_AUTH,
    }
    vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [], error: null })
    vi.spyOn(api, 'getProjectComments').mockResolvedValue({ data: { comments: [], unread_count: 0 }, error: null })
    let resolveCreate!: (result: Awaited<ReturnType<typeof api.createProject>>) => void
    const createResult = new Promise<Awaited<ReturnType<typeof api.createProject>>>((resolve) => {
      resolveCreate = resolve
    })
    const createCloudProject = vi.spyOn(api, 'createProject').mockReturnValue(createResult)

    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Start test run' }))
    expect(screen.getByRole('button', { name: 'Test run active' })).toBeTruthy()
    expect(runnerHarness.mountCount).toBe(1)

    await waitFor(() => expect(createCloudProject).toHaveBeenCalledTimes(1), { timeout: 2_000 })
    const localProject = createCloudProject.mock.calls[0][0]
    await act(async () => {
      resolveCreate({
        data: {
          ...localProject,
          id: '42',
          owner: { id: 7, fullName: 'Student One' },
          lockVersion: 0,
        },
        error: null,
        status: 201,
        code: null,
        conflictProject: null,
      })
      await createResult
    })

    await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
    expect(screen.getByRole('button', { name: 'Test run active' })).toBeTruthy()
    expect(runnerHarness.mountCount).toBe(1)
    expect(runnerHarness.unmountCount).toBe(0)
  })

  describe('the first cloud save', () => {
    const cloudUser = { id: 7, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' }
    const editor = () => screen.getByLabelText<HTMLTextAreaElement>('Code editor')

    /** Renders a signed-in workspace and stops with its first save sent but not answered. */
    async function renderUntilFirstSave() {
      authHarness.value = { isSignedIn: true, isLoading: false, user: cloudUser, organizations: [], syncSession: vi.fn(), cloudAuth: TEST_CLOUD_AUTH }
      vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [], error: null })
      vi.spyOn(api, 'getCheckpoints').mockResolvedValue({ data: [], error: null })
      vi.spyOn(api, 'getProjectComments').mockResolvedValue({ data: { comments: [], unread_count: 0 }, error: null })
      vi.spyOn(api, 'updateProject').mockImplementation(async (project) => ({ data: project, error: null, status: 200, code: null, conflictProject: null }))
      let answer!: (result: Awaited<ReturnType<typeof api.createProject>>) => void
      const create = vi.spyOn(api, 'createProject').mockReturnValue(new Promise((resolve) => { answer = resolve }))
      render(<App />)
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1), { timeout: 2_000 })
      const sent = create.mock.calls[0][0]
      return {
        sent,
        answer: () => answer({ data: { ...sent, id: '42', owner: { id: 7, fullName: 'Student One' }, lockVersion: 0 }, error: null, status: 201, code: null, conflictProject: null }),
      }
    }

    it('keeps the same editor document', async () => {
      const save = await renderUntilFirstSave()
      const before = editor().dataset.document
      await act(async () => save.answer())
      await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
      expect(editor().dataset.document).toBe(before)
    })

    it('leaves no second project when an older tab writes back what was typed meanwhile', async () => {
      const save = await renderUntilFirstSave()
      act(() => editorHarness.onChange?.('typed while it was being saved'))
      const local = storedLibrary()
      expect(local.projects[0].files[0].content).toBe('typed while it was being saved')
      await act(async () => save.answer())
      await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...local, projects: [...storedLibrary().projects, ...local.projects] }))
      expect(readStoredLibrary().projects.map(({ id }) => id)).toEqual(['42'])
    })

    it('keeps a prompt open, for the same project, when it gets its cloud id', async () => {
      const save = await renderUntilFirstSave()
      const user = userEvent.setup()
      await user.click(screen.getAllByRole('button', { name: 'Create file' })[0])
      await act(async () => save.answer())
      const path = screen.getByLabelText('Path')
      await user.clear(path)
      await user.type(path, 'more.rb{Enter}')
      expect(storedLibrary().projects.map(({ id, files }) => [id, files.length])).toEqual([['42', 2]])
    })

    it('keeps a letter typed just before the answer is drawn', async () => {
      const save = await renderUntilFirstSave()
      await act(async () => {
        editorHarness.onChange!('typed as the save returned')
        save.answer()
      })
      await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
      expect(editor().value).toBe('typed as the save returned')
    })

    it('keeps a letter typed after the answer, before the page has caught up', async () => {
      const save = await renderUntilFirstSave()
      await act(async () => {
        const typeInOldRender = editorHarness.onChange!
        save.answer()
        for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
        typeInOldRender('typed right after')
      })
      await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
      expect(editor().value).toBe('typed right after')
      await waitFor(() => expect(api.updateProject).toHaveBeenCalledWith(expect.objectContaining({ id: '42', files: [expect.objectContaining({ content: 'typed right after' })] })), { timeout: 2_000 })
    })

    it('saves a letter typed after the answer when another project opens in the same moment', async () => {
      const save = await renderUntilFirstSave()
      vi.mocked(api.createProject).mockReturnValue(new Promise(() => {}))
      await act(async () => {
        const typeInOldRender = editorHarness.onChange!
        save.answer()
        for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
        typeInOldRender('typed right after')
        screen.getAllByRole('button', { name: 'JS' })[0].click()
      })
      await waitFor(() => expect(storedLibrary().activeProjectId).not.toBe('42'))
      await waitFor(() => expect(api.updateProject).toHaveBeenCalledWith(expect.objectContaining({ id: '42', files: [expect.objectContaining({ content: 'typed right after' })] })), { timeout: 2_000 })
    })

    /** Two quick edits: the first is on its way, the second still waits for the next browser task. */
    const deleteTwice = () => { editorHarness.onChange!('ab'); editorHarness.onChange!('a') }

    for (const [name, leave] of [
      ['the page closes or goes back', () => window.dispatchEvent(new Event('pagehide'))],
      ['the page is hidden', () => {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
      }],
    ] as const) {
      it(`keeps the last edit when ${name} before it is sent`, async () => {
        const save = await renderUntilFirstSave()
        await act(async () => save.answer())
        await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
        await act(async () => editorHarness.onChange!('abc'))
        let kept = { content: '', unsent: false }
        const saves: Array<{ drawn: string; stored: string; at: string }> = []
        const setItem = Storage.prototype.setItem
        act(() => {
          deleteTwice()
          const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
            const stored = key.startsWith(STORAGE_KEY) && (JSON.parse(value) as ProjectLibrary).projects.find(({ id }) => id === '42')
            if (stored) saves.push({ drawn: editor().value, stored: stored.files[0].content, at: stored.updatedAt })
            setItem.call(this, key, value)
          })
          // A browser may draw the page between two handlers, so the first one has to store it.
          let storedAtOnce = false
          window.addEventListener('pagehide', () => { storedAtOnce = saves.at(-1)?.stored === 'a' }, { capture: true, once: true })
          leave()
          if (name.startsWith('the page closes')) expect(storedAtOnce).toBe(true)
          // Read before any timer can run, as when the page is gone.
          const project = storedLibrary().projects.find(({ id }) => id === '42')!
          kept = { content: project.files[0].content, unsent: createAccountLibrary(7).isUnsent(project) }
          // A page that stays in memory is drawn a moment later.
          vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
          document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
          storage.mockRestore()
        })
        // A browser gives a closing page about half a second. On a slow computer, drawing it takes longer.
        if (name.startsWith('the page closes')) expect(saves[0]).toMatchObject({ drawn: 'abc', stored: 'a' })
        // One edit has one time, however often it is stored.
        expect(new Set(saves.filter(({ stored }) => stored === 'a').map(({ at }) => at)).size).toBe(1)
        expect(kept.content).toBe('a')
        expect(kept.unsent).toBe(true)
        if (name.startsWith('the page closes')) {
          expect(api.updateProject).toHaveBeenLastCalledWith(expect.objectContaining({ id: '42', files: [expect.objectContaining({ content: 'a' })] }))
        }
      })
    }

    it('keeps letters typed between a drawing and the save that follows it, when the page closes then', async () => {
      const save = await renderUntilFirstSave()
      const textIn = (raw: string | null) => (JSON.parse(raw ?? '{"projects":[]}') as ProjectLibrary).projects.find(({ id }) => id === '42')?.files[0].content
      let typed = false
      let kept: string | undefined
      const setItem = Storage.prototype.setItem
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
        setItem.call(this, key, value)
        if (!key.startsWith(STORAGE_KEY) || !typed || kept !== undefined || textIn(value) === undefined) return
        kept = ''
        editorHarness.onChange!('ab')
        window.dispatchEvent(new Event('pagehide'))
        kept = textIn(localStorage.getItem(key))
      })
      // As in a browser: what follows a drawing comes in a later task.
      const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      environment.IS_REACT_ACT_ENVIRONMENT = false
      try {
        editorHarness.onDrawn = () => queueMicrotask(() => {
          if (typed) return
          typed = true
          editorHarness.onChange!('a')
        })
        save.answer()
        await vi.waitFor(() => expect(kept).toBeTruthy())
      } finally {
        editorHarness.onDrawn = undefined
        environment.IS_REACT_ACT_ENVIRONMENT = true
      }
      expect(kept).toBe('ab')
    })

    it('drops a waiting edit when a checkpoint restores the text the app already had', async () => {
      const user = userEvent.setup()
      const save = await renderUntilFirstSave()
      const checkpoint = { id: '7', projectId: '42', title: 'Before lunch', createdAt: new Date().toISOString() }
      vi.mocked(api.getCheckpoints).mockResolvedValue({ data: [checkpoint as unknown as ProjectCheckpoint], error: null })
      let restore!: (result: Awaited<ReturnType<typeof api.restoreCheckpoint>>) => void
      vi.spyOn(api, 'restoreCheckpoint').mockReturnValue(new Promise((resolve) => { restore = resolve }))
      await act(async () => save.answer())
      await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
      await act(async () => editorHarness.onChange!('abc'))
      await user.click(await screen.findByTitle('Restore Before lunch'))
      await user.click(screen.getByRole('button', { name: 'Restore checkpoint' }))

      const current = storedLibrary().projects.find(({ id }) => id === '42')!
      await act(async () => {
        deleteTwice()
        restore({ data: { ...current, files: [{ ...current.files[0], content: 'ab' }] }, error: null } as Awaited<ReturnType<typeof api.restoreCheckpoint>>)
      })
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
      expect(editor().value).toBe('ab')
      expect(storedLibrary().projects.find(({ id }) => id === '42')!.files[0].content).toBe('ab')
    })

    describe('a checkpoint restore and a cloud save', () => {
      type SaveResult = Awaited<ReturnType<typeof api.updateProject>>
      type RestoreResult = Awaited<ReturnType<typeof api.restoreCheckpoint>>

      /** A cloud project whose server refuses a save made on an older version, as Rails does. Replies wait for the test. */
      async function renderWithServer() {
        const user = userEvent.setup()
        const save = await renderUntilFirstSave()
        const checkpoint = { id: '7', projectId: '42', title: 'Before lunch', createdAt: new Date().toISOString() }
        vi.mocked(api.getCheckpoints).mockResolvedValue({ data: [checkpoint as unknown as ProjectCheckpoint], error: null })
        await act(async () => save.answer())
        await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
        let stored: SavedProject = { ...storedLibrary().projects.find(({ id }) => id === '42')!, lockVersion: 0 }
        const saves: Array<{ sent: SavedProject; reply: () => void }> = []
        const restores: Array<{ reply: (fails?: boolean) => void }> = []
        const store = (next: Partial<SavedProject>) => {
          stored = { ...stored, ...next, lockVersion: stored.lockVersion! + 1, updatedAt: new Date(Date.now() + 1_000 * (stored.lockVersion! + 1)).toISOString() }
          return stored
        }
        vi.mocked(api.updateProject).mockImplementation((sent) => new Promise<SaveResult>((resolve) => {
          saves.push({ sent, reply: () => resolve(sent.lockVersion === stored.lockVersion
            ? { data: store({ files: sent.files }), error: null, status: 200, code: null, conflictProject: null }
            : { data: null, error: 'Conflict', status: 409, code: 'project_conflict', conflictProject: stored }) })
        }))
        vi.spyOn(api, 'restoreCheckpoint').mockImplementation(() => new Promise<RestoreResult>((resolve) => {
          restores.push({ reply: (fails) => resolve((fails
            ? { data: null, error: 'Try later' }
            : { data: store({ files: [{ ...stored.files[0], content: 'from the checkpoint' }] }), error: null }) as RestoreResult) })
        }))
        const type = (text: string) => act(async () => editorHarness.onChange!(text))
        const restore = async () => {
          await user.click(await screen.findByTitle('Restore Before lunch'))
          await user.click(screen.getByRole('button', { name: 'Restore checkpoint' }))
        }
        return { saves, restores, type, restore, server: () => stored }
      }

      const expectRestored = (text = 'from the checkpoint') => {
        expect(editor().value).toBe(text)
        expect(storedLibrary().activeProjectId).toBe('42')
        expect(storedLibrary().projects.map(({ title }) => title).filter((title) => title.includes('Conflict Copy'))).toEqual([])
      }
      const wait = (time: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, time)) })

      it('sends no save while the restore is on its way, and saves what is typed after it', async () => {
        const { saves, restores, type, restore, server } = await renderWithServer()
        await restore()
        await waitFor(() => expect(restores).toHaveLength(1))
        await type('typed while waiting')
        // Longer than autosave waits.
        await wait(1_300)
        const early = saves.length
        await act(async () => restores[0].reply())
        for (const save of saves) await act(async () => save.reply())
        await wait(50)
        expectRestored()
        expect(early).toBe(0)

        await type('from the checkpoint, and more')
        await waitFor(() => expect(saves.at(-1)?.sent.files[0].content).toBe('from the checkpoint, and more'), { timeout: 2_000 })
        await act(async () => saves.forEach((save) => save.reply()))
        await waitFor(() => expect(server().files[0].content).toBe('from the checkpoint, and more'))
        expectRestored('from the checkpoint, and more')
      })

      it('lets a save already on its way finish first, so its answer cannot replace the restored text', async () => {
        const { saves, restores, type, restore } = await renderWithServer()
        await type('saved just before')
        await waitFor(() => expect(saves).toHaveLength(1), { timeout: 2_000 })
        await restore()
        await wait(50)
        // The order that went wrong: save sent, restore answered, then the 409.
        if (restores.length) await act(async () => restores[0].reply())
        await act(async () => saves[0].reply())
        await waitFor(() => expect(restores).toHaveLength(1))
        await act(async () => restores[0].reply())
        await wait(50)
        expectRestored()
      })

      it('sends the held save when the restore fails', async () => {
        const { saves, restores, type, restore } = await renderWithServer()
        await restore()
        await waitFor(() => expect(restores).toHaveLength(1))
        await type('typed while waiting')
        await wait(1_300)
        await act(async () => restores[0].reply(true))
        await waitFor(() => expect(saves.at(-1)?.sent.files[0].content).toBe('typed while waiting'), { timeout: 2_000 })
        expect(saves).toHaveLength(1)
        expectRestored('typed while waiting')
      })
    })

    describe('a save refused because another tab saved first', () => {
      type SaveResult = Awaited<ReturnType<typeof api.updateProject>>

      /** Stops with a save sent that the server is about to refuse. */
      async function renderUntilRefusal() {
        const save = await renderUntilFirstSave()
        await act(async () => save.answer())
        await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
        const document = editor().dataset.document
        const opened = storedLibrary().projects.find(({ id }) => id === '42')!
        const other = { ...opened, lockVersion: 9, updatedAt: new Date(Date.now() + 5_000).toISOString(), files: [{ ...opened.files[0], content: 'from the other tab' }] }
        let answer!: (result: SaveResult) => void
        vi.mocked(api.updateProject).mockReset().mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
          .mockImplementation(async (project) => ({ data: project, error: null, status: 200, code: null, conflictProject: null }))
        vi.mocked(api.createProject).mockReset().mockImplementation(async (project) => ({ data: { ...project, id: '43', owner: { id: 7, fullName: 'Student One' }, lockVersion: 0 }, error: null, status: 201, code: null, conflictProject: null }))
        await act(async () => editorHarness.onChange!('one'))
        await waitFor(() => expect(api.updateProject).toHaveBeenCalledTimes(1), { timeout: 2_000 })
        return { document, refuse: () => answer({ data: null, error: 'Conflict', status: 409, code: 'project_conflict', conflictProject: other }) }
      }

      const projects = () => storedLibrary().projects
      const copy = () => projects().find(({ title }) => title.includes('Conflict Copy'))
      const expectKept = async (text: string, document: string | undefined) => {
        await waitFor(() => expect(copy()?.files[0].content).toBe(text))
        expect(editor().value).toBe(text)
        // The same document, so the cursor and undo stay where they were.
        expect(editor().dataset.document).toBe(document)
        expect(projects().find(({ id }) => id === '42')!.files[0].content).toBe('from the other tab')
        expect(projects().filter(({ title }) => title.includes('Conflict Copy'))).toHaveLength(1)
        // The copy reaches the cloud with every letter, and the other tab's version is not saved again.
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_300)) })
        const uploads = [...vi.mocked(api.createProject).mock.calls, ...vi.mocked(api.updateProject).mock.calls.slice(1)].map(([project]) => project)
        expect(uploads.at(-1)!.files[0].content).toBe(text)
        expect(editor().value).toBe(text)
        expect(vi.mocked(api.updateProject).mock.calls.slice(1).filter(([project]) => project.id === '42')).toEqual([])
      }

      it('keeps what was typed while the save was on its way', async () => {
        const { document, refuse } = await renderUntilRefusal()
        await act(async () => editorHarness.onChange!('one two'))
        await act(async () => refuse())
        await expectKept('one two', document)
      })

      it('keeps letters typed around the moment the refusal arrives', async () => {
        const { document, refuse } = await renderUntilRefusal()
        await act(async () => {
          const typeInOldRender = editorHarness.onChange!
          // Sent, but not drawn yet.
          typeInOldRender('one two')
          // Waiting for the next browser task.
          typeInOldRender('one two three')
          refuse()
          for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
          typeInOldRender('one two three four')
        })
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
        await expectKept('one two three four', document)
      })
    })

    it('gives a project restored under its old local ID a document of its own', async () => {
      const user = userEvent.setup()
      const save = await renderUntilFirstSave()
      const savedDocument = editor().dataset.document
      await act(async () => save.answer())
      await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))

      const backup = serializeWorkspaceBackup(createWorkspaceBackup({
        library: { activeProjectId: save.sent.id, projects: [{ ...save.sent, title: 'From the backup' }] },
        theme: 'light',
        colorMode: 'default',
      }))
      await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Workspace backup' }))
      fireEvent.change(document.querySelector('.workspace-transfer-sheet input[type="file"]')!, { target: { files: [{ text: async () => backup }] } })

      expect(await screen.findByText(/Workspace restored/)).toBeTruthy()
      expect(storedLibrary().activeProjectId).toBe(save.sent.id)
      expect(storedLibrary().projects.map(({ id }) => id)).toContain('42')
      expect(editor().dataset.document).not.toBe(savedDocument)
    })
  })

  it('still saves a new project when the signed-in user arrives during the save delay', async () => {
    const signedInUser = { id: 7, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' }
    authHarness.value = {
      isSignedIn: true,
      isLoading: false,
      user: null,
      organizations: [],
      syncSession: vi.fn(),
      cloudAuth: TEST_CLOUD_AUTH,
    }
    vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [], error: null })
    vi.spyOn(api, 'getProjectComments').mockResolvedValue({ data: { comments: [], unread_count: 0 }, error: null })
    const createCloudProject = vi.spyOn(api, 'createProject').mockImplementation(async (localProject) => ({
      data: { ...localProject, id: '42', owner: { id: 7, fullName: 'Student One' }, lockVersion: 0 },
      error: null,
      status: 201,
      code: null,
      conflictProject: null,
    }) as never)

    const { rerender } = render(<App />)
    // The project list has loaded and the first save is waiting out its debounce...
    await waitFor(() => expect(api.getProjects).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    // ...when the session finishes and the user arrives.
    authHarness.value = { ...authHarness.value, user: signedInUser }
    rerender(<App />)

    await waitFor(() => expect(createCloudProject).toHaveBeenCalledTimes(1), { timeout: 2_000 })
    await waitFor(() => expect(storedLibrary().activeProjectId).toBe('42'))
  })

  it('opens desktop error advice directly in the docked Coach', () => {
    render(<App />)

    act(() => runnerHarness.onErrorAdviceChange?.({
      kind: 'ruby',
      advice: {
        title: 'Ruby cannot find that name',
        explanation: 'Ruby does not know this name yet.',
        location: 'main.rb · line 2',
        steps: ['Check spelling.', 'Assign the value.', 'Run again.'],
        guideTopicId: 'ruby-variables-types',
      },
    }))

    expect(screen.getByRole('complementary', { name: 'Ruby learning' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Coach/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('heading', { name: 'Ruby cannot find that name' })).toBeTruthy()
  })

  it.each([
    ['a drawer', 'dialog', [COACH_WAITS_QUERY, LEARNING_SIDECAR_OVERLAY_QUERY]],
    ['a column that moves Output', 'complementary', [COACH_WAITS_QUERY]],
  ])('keeps compact error advice behind the non-disruptive Coach launcher where the Coach is %s', async (_name, role, matching) => {
    const user = userEvent.setup()
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: matching.includes(query),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
    render(<App />)

    act(() => runnerHarness.onErrorAdviceChange?.({
      kind: 'ruby',
      advice: {
        title: 'Ruby cannot find that name',
        explanation: 'Ruby does not know this name yet.',
        location: 'main.rb · line 2',
        steps: ['Check spelling.', 'Assign the value.', 'Run again.'],
        guideTopicId: 'ruby-variables-types',
      },
    }))

    expect(screen.queryByRole(role, { name: 'Ruby learning' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Fix this error' }))
    expect(screen.getByRole(role, { name: 'Ruby learning' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Coach/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('creates a practice project with the retained Coach guide language', async () => {
    const user = userEvent.setup()
    render(<App />)

    act(() => runnerHarness.onErrorAdviceChange?.({
      kind: 'java',
      advice: {
        title: 'Java cannot find that name',
        explanation: 'The compiler cannot see it.',
        location: 'Main.java · line 4',
        steps: ['Check spelling.', 'Declare the name.', 'Run again.'],
        guideTopicId: 'java-variables-types',
      },
    }))
    await user.click(screen.getByRole('button', { name: 'Review Variables and types' }))
    await user.click(screen.getByRole('button', { name: 'Try example' }))

    const updatedLibrary = storedLibrary()
    const practiceProject = updatedLibrary.projects.find((candidate) => candidate.id === updatedLibrary.activeProjectId)!
    const topic = languageGuideFor('java').topics.find((candidate) => candidate.id === 'java-variables-types')!
    expect(practiceProject).toMatchObject({
      kind: 'java',
      entryPath: topic.practiceProject.entryPath,
      files: topic.practiceProject.files,
    })
    expect(screen.getByLabelText('Project name')).toHaveProperty('value', topic.practiceProject.title)
  })

  it('starts an all-language lab challenge as a separate private project', async () => {
    const user = userEvent.setup()
    render(<App />)

    const originalProject = storedLibrary().projects[0]
    const challenge = practiceChallengeById('java-variables-greeting')!
    await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    await user.click(within(screen.getByRole('navigation', { name: 'Practice languages' })).getByRole('button', { name: 'Java' }))
    await user.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])

    await waitFor(() => expect(storedLibrary().projects).toHaveLength(2))
    const updatedLibrary = storedLibrary()
    const practiceProject = updatedLibrary.projects.find((candidate) => candidate.id === updatedLibrary.activeProjectId)!

    expect(updatedLibrary.projects.find((candidate) => candidate.id === originalProject.id)).toEqual(originalProject)
    expect(practiceProject).toMatchObject({
      title: challenge.project.title,
      kind: 'java',
      visibility: 'private',
      entryPath: challenge.project.entryPath,
      files: challenge.project.files,
    })
    expect(practiceChallengeIdForProject(practiceProject.id)).toBe(challenge.id)
    expect(screen.getByRole('heading', { name: challenge.title })).toBeTruthy()
  })

  it('starts the next unfinished challenge directly after a passing result', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    await user.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])
    fireEvent.change(screen.getByLabelText('Code editor'), {
      target: { value: 'name = "Lina"\nlessons = 4\nputs "Hafa adai, #{name}!"\nputs "Lessons: #{lessons}"\n' },
    })
    await user.click(screen.getByRole('button', { name: 'Check my work' }))
    act(() => runnerHarness.onRunComplete?.({
      status: 'success',
      stdout: 'Hafa adai, Lina!\nLessons: 4\n',
      stderr: '',
      durationMs: 12,
    }))

    expect(screen.getByText('Up next · Starter')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Next challenge' }))

    await waitFor(() => expect(storedLibrary().projects).toHaveLength(3))
    expect(screen.getByLabelText('Project name')).toHaveProperty('value', 'Practice · Ruby Order Total')
    expect(screen.getByRole('heading', { name: 'Calculate an order total' })).toBeTruthy()
  })

  it('skips completed challenges and returns to the highlighted recommendation in the lab', async () => {
    const user = userEvent.setup()
    completePracticeChallenge('ruby-arithmetic-total')
    const { container } = render(<App />)

    await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    await user.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])
    fireEvent.change(screen.getByLabelText('Code editor'), {
      target: { value: 'name = "Lina"\nlessons = 4\nputs "Hafa adai, #{name}!"\nputs "Lessons: #{lessons}"\n' },
    })
    await user.click(screen.getByRole('button', { name: 'Check my work' }))
    act(() => runnerHarness.onRunComplete?.({
      status: 'success', stdout: 'Hafa adai, Lina!\nLessons: 4\n', stderr: '', durationMs: 12,
    }))

    expect(screen.getByText('Up next · Starter')).toBeTruthy()
    expect(screen.getByText('Choose an access message')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Back to Practice Lab' }))

    const practicePanel = screen.getByRole('tabpanel', { name: 'Practice lab' })
    expect(within(practicePanel).getByRole('button', { name: /Ruby 2\/15/ }).getAttribute('aria-current')).toBe('page')
    expect(within(practicePanel).getByText('Your place')).toBeTruthy()
    expect(container.querySelector('[data-practice-challenge-id="ruby-conditional-access"]')?.classList.contains('current')).toBe(true)
  })

  it('wraps from the last challenge to an unfinished earlier challenge', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    await user.click(within(screen.getByLabelText('Challenge filters')).getByRole('button', { name: 'Stretch' }))
    await user.click(screen.getAllByRole('button', { name: 'Start challenge' }).at(-1)!)
    fireEvent.change(screen.getByLabelText('Code editor'), {
      target: { value: 'requests = [{ name: "Card question", priority: 1 }, { name: "Password reset", priority: 3 }, { name: "Address update", priority: 2 }]\nranked = requests.sort_by { |request| -request[:priority] }\nputs ranked.map { |request| request[:name] }.join(" > ")\n' },
    })
    await user.click(screen.getByRole('button', { name: 'Check my work' }))
    act(() => runnerHarness.onRunComplete?.({
      status: 'success', stdout: 'Password reset > Address update > Card question\n', stderr: '', durationMs: 12,
    }))

    expect(screen.getByText('Up next · Starter')).toBeTruthy()
    expect(screen.getByText('Build a greeting')).toBeTruthy()
  })

  it('shows the language-complete fallback after the final unfinished challenge', async () => {
    const user = userEvent.setup()
    practiceChallengesFor('ruby').slice(1).forEach((challenge) => completePracticeChallenge(challenge.id))
    render(<App />)

    await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    await user.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])
    fireEvent.change(screen.getByLabelText('Code editor'), {
      target: { value: 'name = "Lina"\nlessons = 4\nputs "Hafa adai, #{name}!"\nputs "Lessons: #{lessons}"\n' },
    })
    await user.click(screen.getByRole('button', { name: 'Check my work' }))
    act(() => runnerHarness.onRunComplete?.({
      status: 'success', stdout: 'Hafa adai, Lina!\nLessons: 4\n', stderr: '', durationMs: 12,
    }))

    expect(screen.getByText('Language complete')).toBeTruthy()
    expect(screen.getByText('You finished every ruby challenge.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Next challenge' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Explore Practice Lab' })).toBeTruthy()
  })

  it('ignores a delayed practice result after the learner switches projects', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    await user.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])
    await user.click(screen.getByRole('button', { name: 'Check my work' }))
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeTruthy()

    await user.click(screen.getAllByRole('button', { name: /^Ruby Playground Ruby/ })[0])
    act(() => runnerHarness.onRunComplete?.({
      status: 'success',
      stdout: 'Hafa adai, Lina!\nLessons: 4\n',
      stderr: '',
      durationMs: 12,
    }))

    expect(screen.getByLabelText('Project name')).toHaveProperty('value', 'Ruby Playground')
    expect(screen.queryByText('Challenge complete')).toBeNull()
    expect(completedPracticeChallengeIds()).toEqual([])
  })

  it('checks the code snapshot that was sent to the runner', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    await user.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])
    fireEvent.change(screen.getByLabelText('Code editor'), {
      target: { value: 'name = "Lina"\nlessons = 4\nputs "Hafa adai, #{name}!"\nputs "Lessons: #{lessons}"\n' },
    })
    await user.click(screen.getByRole('button', { name: 'Check my work' }))

    fireEvent.change(screen.getByLabelText('Code editor'), { target: { value: 'puts "edited while running"\n' } })
    act(() => runnerHarness.onRunComplete?.({
      status: 'success',
      stdout: 'Hafa adai, Lina!\nLessons: 4\n',
      stderr: '',
      durationMs: 12,
    }))

    expect(screen.getByText('Challenge complete')).toBeTruthy()
  })

  it('keeps a new practice check pending after cancelling an older run', async () => {
    const user = userEvent.setup()
    const relayRunnerCancellation = () => runnerHarness.onRunCancel?.()
    window.addEventListener('hafa-code-cancel-active-run', relayRunnerCancellation)

    try {
      render(<App />)
      await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
      await user.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])
      fireEvent.change(screen.getByLabelText('Code editor'), {
        target: { value: 'name = "Lina"\nlessons = 4\nputs "Hafa adai, #{name}!"\nputs "Lessons: #{lessons}"\n' },
      })

      await user.click(screen.getByRole('button', { name: 'Check my work' }))
      act(() => runnerHarness.onRunComplete?.({
        status: 'success',
        stdout: 'Hafa adai, Lina!\nLessons: 4\n',
        stderr: '',
        durationMs: 12,
      }))

      expect(screen.getByText('Challenge complete')).toBeTruthy()
    } finally {
      window.removeEventListener('hafa-code-cancel-active-run', relayRunnerCancellation)
    }
  })

  it('restores the challenge panel for a practice conflict copy', async () => {
    const user = userEvent.setup()
    const view = render(<App />)
    await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    await user.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])

    const currentLibrary = storedLibrary()
    const practiceProject = currentLibrary.projects.find((candidate) => candidate.id === currentLibrary.activeProjectId)!
    const conflictCopy = createConflictCopy(practiceProject)
    preservePracticeConflictLinks(practiceProject.id, conflictCopy.id, practiceProject.id)
    view.unmount()
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      activeProjectId: conflictCopy.id,
      projects: [conflictCopy, ...currentLibrary.projects],
    }))

    render(<App />)

    expect(practiceChallengeIdForProject(conflictCopy.id)).toBe('ruby-variables-greeting')
    expect(screen.getByRole('heading', { name: 'Build a greeting' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Check my work' })).toBeTruthy()
  })

  it('lets the learner retry after manually stopping a practice run', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    await user.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])
    await user.click(screen.getByRole('button', { name: 'Check my work' }))

    act(() => runnerHarness.onRunComplete?.({
      status: 'stopped',
      stdout: '',
      stderr: 'Execution stopped.',
      durationMs: 5,
    }))

    expect(screen.getByRole('button', { name: 'Check my work' })).toBeTruthy()
    expect(screen.queryByText(/almost there/i)).toBeNull()
  })

  it('recovers if a practice runner never reports an outcome', () => {
    vi.useFakeTimers()
    render(<App />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Practice' })[0])
    fireEvent.click(screen.getAllByRole('button', { name: 'Start challenge' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Check my work' }))

    act(() => vi.advanceTimersByTime(RUNNER_STARTUP_TIMEOUT_MS + RUNNER_TIMEOUT_MS + 2_000))

    expect(screen.getByRole('button', { name: 'Check my work' })).toBeTruthy()
    expect(screen.getByRole('status').textContent).toMatch(/ended before a result arrived/i)
  })

  it('shows and confirms the destination before duplicating a project', async () => {
    const user = userEvent.setup()
    render(<App />)
    expect(storedLibrary().projects).toHaveLength(1)

    await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Duplicate' }))

    const dialog = screen.getByRole('dialog', { name: 'Where should the copy live?' })
    expect(within(dialog).getByRole('radio', { name: /Personal projects/ })).toHaveProperty('checked', true)
    expect(storedLibrary().projects).toHaveLength(1)

    await user.click(within(dialog).getByRole('button', { name: 'Duplicate here' }))

    await waitFor(() => expect(storedLibrary().projects).toHaveLength(2))
    expect(screen.getByRole('status').textContent).toMatch(/duplicated into Personal projects/i)
    expect(screen.queryByRole('dialog', { name: 'Where should the copy live?' })).toBeNull()
  })

  it('keeps a failed cloud copy retryable and sends the selected classroom', async () => {
    const user = userEvent.setup()
    const cloudProject = {
      ...createConflictCopy(createProject('ruby')),
      id: '42',
      title: 'Cloud starter',
      owner: { id: 7, fullName: 'Student One' },
      organizationId: null,
      organization: null,
      lockVersion: 3,
    }
    const cloudCopy = {
      ...cloudProject,
      id: '43',
      title: 'Cloud starter Copy',
      organizationId: '20',
      organization: { id: 20, name: 'Robotics', slug: 'robotics' },
      lockVersion: 0,
    }
    authHarness.value = {
      isSignedIn: true,
      isLoading: false,
      user: { id: 7, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' },
      organizations: [{ id: 20, name: 'Robotics', slug: 'robotics', role: 'student' }],
      syncSession: vi.fn(),
      cloudAuth: TEST_CLOUD_AUTH,
    }
    vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [cloudProject], error: null })
    vi.spyOn(api, 'getProjectComments').mockResolvedValue({ data: { comments: [], unread_count: 0 }, error: null })
    const updateProject = vi.spyOn(api, 'updateProject').mockResolvedValue({
      data: cloudProject,
      error: null,
      status: 200,
      code: null,
      conflictProject: null,
    })
    // The unsynced local starter also saves to the cloud; keep that quiet so it cannot replace the copy notice.
    vi.spyOn(api, 'createProject').mockImplementation(async (localProject) => ({ data: { ...localProject, id: '99' }, error: null, status: 201, code: null, conflictProject: null }) as never)
    const duplicateCloudProject = vi.spyOn(api, 'duplicateProject')
      .mockResolvedValueOnce({ data: null, error: 'Classroom service unavailable', status: 503, code: null, conflictProject: null })
      .mockResolvedValueOnce({ data: cloudCopy, error: null, status: 201, code: null, conflictProject: null })

    render(<App />)
    await user.click((await screen.findAllByRole('button', { name: /^Cloud starter Ruby/ }))[0])
    expect(screen.getByLabelText('Project name')).toHaveProperty('value', 'Cloud starter')
    await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Duplicate' }))
    const dialog = screen.getByRole('dialog', { name: 'Where should the copy live?' })
    await user.click(within(dialog).getByRole('radio', { name: /Robotics/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Duplicate here' }))

    // A failed copy is an error toast, announced as an alert.
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Classroom service unavailable/i))
    expect(duplicateCloudProject).toHaveBeenLastCalledWith('42', '20', expect.any(String))
    expect(within(dialog).getByRole('button', { name: 'Duplicate here' })).toHaveProperty('disabled', false)
    expect(updateProject).toHaveBeenCalledWith(expect.objectContaining({ id: '42' }))

    await user.click(within(dialog).getByRole('button', { name: 'Duplicate here' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Where should the copy live?' })).toBeNull())
    expect(duplicateCloudProject).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status').textContent).toMatch(/duplicated into Robotics/i)
  })

  it('keeps the selected cloud copy when another autosave completes in the same turn', async () => {
    const user = userEvent.setup()
    const source = { ...createProject('ruby'), id: '42', title: 'Cloud starter', owner: { id: 7, fullName: 'Student One' }, lockVersion: 0 }
    const copy = { ...source, id: '43', title: 'Cloud starter Copy' }
    authHarness.value = {
      isSignedIn: true, isLoading: false,
      user: { id: 7, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' },
      organizations: [], syncSession: vi.fn(), cloudAuth: TEST_CLOUD_AUTH,
    }
    vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [source], error: null })
    vi.spyOn(api, 'getProjectComments').mockResolvedValue({ data: { comments: [], unread_count: 0 }, error: null })
    vi.spyOn(api, 'getCheckpoints').mockResolvedValue({ data: [], error: null })
    vi.spyOn(api, 'updateProject').mockResolvedValue({ data: source, error: null, status: 200, code: null, conflictProject: null })
    let resolveCreate!: (result: Awaited<ReturnType<typeof api.createProject>>) => void
    const createResult = new Promise<Awaited<ReturnType<typeof api.createProject>>>((resolve) => { resolveCreate = resolve })
    const create = vi.spyOn(api, 'createProject').mockReturnValue(createResult)
    let resolveDuplicate!: (result: Awaited<ReturnType<typeof api.duplicateProject>>) => void
    const duplicateResult = new Promise<Awaited<ReturnType<typeof api.duplicateProject>>>((resolve) => { resolveDuplicate = resolve })
    const duplicate = vi.spyOn(api, 'duplicateProject').mockReturnValue(duplicateResult)

    render(<App />)
    // The untouched starter leaves when the account has projects, so the one that autosaves is made here.
    await screen.findAllByRole('button', { name: /^Cloud starter Ruby/ })
    await user.click(screen.getAllByRole('button', { name: 'Python' })[0])
    await waitFor(() => expect(create).toHaveBeenCalled(), { timeout: 2_000 })
    const autosavingProject = create.mock.calls[0][0]
    await user.click(screen.getAllByRole('button', { name: /^Cloud starter Ruby/ })[0])
    await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Duplicate' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Where should the copy live?' })).getByRole('button', { name: 'Duplicate here' }))
    await waitFor(() => expect(duplicate).toHaveBeenCalled())
    await act(async () => {
      resolveDuplicate({ data: copy, error: null, status: 201, code: null, conflictProject: null })
      resolveCreate({ data: { ...autosavingProject, id: '44', owner: source.owner, lockVersion: 0 }, error: null, status: 201, code: null, conflictProject: null })
      await Promise.all([duplicateResult, createResult])
    })
    expect(screen.getByLabelText('Project name')).toHaveProperty('value', 'Cloud starter Copy')
    expect(storedLibrary().activeProjectId).toBe('43')
    expect(storedLibrary().projects.some((candidate) => candidate.id === '43')).toBe(true)
    expect(storedLibrary().projects.some((candidate) => candidate.id === '44')).toBe(true)
  })

  it('opens an imported project among the personal ones, also from an archived classroom, and saves it', async () => {
    const user = userEvent.setup()
    const organization = { id: 20, name: 'Period 1', slug: 'period-1', role: 'student' as const, archived_at: '2026-12-01T00:00:00Z' }
    authHarness.value = {
      isSignedIn: true,
      isLoading: false,
      user: { id: 7, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' },
      organizations: [organization],
      syncSession: vi.fn(),
      cloudAuth: TEST_CLOUD_AUTH,
    }
    const inClass = { ...createProject('ruby', 'Class loops'), id: '42', organizationId: '20', organization, owner: { id: 7, fullName: 'Student One' }, lockVersion: 0 }
    vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [inClass], error: null })
    const create = vi.spyOn(api, 'createProject').mockReturnValue(new Promise(() => {}))
    render(<App />)
    await user.selectOptions(within(await openSettings(user)).getByLabelText('Switch workspace'), '20')
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('Class loops'))
    expect(screen.getByLabelText('Project name')).toHaveProperty('disabled', true)

    await importFile(user, createProject('python', 'From a classmate'))
    expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('From a classmate')
    expect(screen.getByLabelText('Project name')).toHaveProperty('disabled', false)
    expect(document.querySelector('.sidebar-content')?.textContent).toContain('From a classmate')
    await waitFor(() => expect(create.mock.calls.map(([{ title, organizationId }]) => [title, organizationId])).toContainEqual(['From a classmate', null]), { timeout: 4_000 })
  })

  describe('in a classroom', () => {
    const organization = { id: 20, name: 'Period 1', slug: 'period-1', role: 'student' as const }
    const owner = { id: 7, fullName: 'Student One' }
    const saved = (id: string, title: string, organizationId: string | null) => ({ ...createProject('ruby', title), id, organizationId, organization: organizationId ? organization : null, owner, lockVersion: 0 })
    const openName = () => screen.getByLabelText<HTMLInputElement>('Project name').value
    beforeEach(() => {
      authHarness.value = {
        isSignedIn: true,
        isLoading: false,
        user: { id: 7, email: 'student@example.com', first_name: 'Student', last_name: 'One', full_name: 'Student One', role: 'user' },
        organizations: [organization],
        syncSession: vi.fn(),
        cloudAuth: TEST_CLOUD_AUTH,
      }
      vi.spyOn(api, 'createProject').mockReturnValue(new Promise(() => {}))
      vi.spyOn(api, 'getCheckpoints').mockResolvedValue({ data: [], error: null })
    })

    it.each([['some', [saved('41', 'My loops', null)]], ['no', []]])('keeps what it says about an import when %s personal projects load after it', async (_name, personal) => {
      const user = userEvent.setup()
      const getProjects = vi.spyOn(api, 'getProjects').mockImplementation(async (id) => ({ data: id ? [saved('42', 'Class loops', '20')] : personal, error: null }))
      render(<App />)
      await user.selectOptions(within(await openSettings(user)).getByLabelText('Switch workspace'), '20')
      await waitFor(() => expect(document.querySelector('.sidebar-content')?.textContent).toContain('Class loops'))
      getProjects.mockClear()
      await importFile(user, createProject('python', 'From a file'))
      await waitFor(() => expect(getProjects.mock.calls.map(([id]) => id ?? null)).toContain(null))
      await act(async () => {})
      expect(document.querySelector('.toast')?.textContent).toMatch(/import/i)
    })

    it('ignores the projects of a classroom that was left before they came', async () => {
      const user = userEvent.setup()
      let answer!: () => void
      vi.spyOn(api, 'getProjects').mockImplementation((id) => id
        ? new Promise((resolve) => { answer = () => resolve({ data: [], error: null }) })
        : Promise.resolve({ data: [], error: null }))
      render(<App />)
      await user.selectOptions(within(await openSettings(user)).getByLabelText('Switch workspace'), '20')
      await waitFor(() => expect(answer).toBeTruthy())
      await importFile(user, createProject('python', 'From a file'))
      await act(async () => answer())
      expect(openName()).toBe('From a file')
      expect(storedLibrary().projects.map(({ title }) => title)).not.toContain('Period 1 Ruby Playground')
    })

    it('ignores an older answer for the same classroom', async () => {
      const user = userEvent.setup()
      const answers: Array<(title: string) => void> = []
      vi.spyOn(api, 'getProjects').mockImplementation((id) => id
        ? new Promise((resolve) => { answers.push((title) => resolve({ data: [saved('42', title, '20')], error: null })) })
        : Promise.resolve({ data: [], error: null }))
      render(<App />)
      const workspace = within(await openSettings(user)).getByLabelText('Switch workspace')
      for (const id of ['20', 'personal', '20']) await user.selectOptions(workspace, id)
      await waitFor(() => expect(answers).toHaveLength(2))
      const sidebar = () => document.querySelector('.sidebar-content')?.textContent
      await act(async () => answers[0]('Class loops, older'))
      expect(sidebar()).not.toContain('older')
      await act(async () => answers[1]('Class loops, newer'))
      expect(sidebar()).toContain('Class loops, newer')
    })

    it('keeps what one restore added when another follows at once', async () => {
      const user = userEvent.setup()
      vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [], error: null })
      render(<App />)
      await openSettings(user)
      await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Workspace backup' }))
      const file = (title: string) => {
        const project = createProject('python', title)
        return { text: async () => JSON.stringify({ format: 'hafa-code-workspace', version: 1, data: { library: { activeProjectId: project.id, projects: [project] } } }) }
      }
      const input = document.querySelector('.workspace-transfer-sheet input[type="file"]')!
      await act(async () => { for (const title of ['Loops', 'Lists']) fireEvent.change(input, { target: { files: [file(title)] } }) })
      expect(storedLibrary().projects.map(({ title }) => title)).toEqual(expect.arrayContaining(['Loops', 'Lists']))
    })

    it('opens a project of the open workspace after a restore, not one of a classroom', async () => {
      const user = userEvent.setup()
      vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [], error: null })
      render(<App />)
      await openSettings(user)
      const text = JSON.stringify({ format: 'hafa-code-workspace', version: 1, data: { library: { activeProjectId: '42', projects: [saved('42', 'Class loops', '20'), saved('41', 'My loops', null)] } } })
      await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Workspace backup' }))
      fireEvent.change(document.querySelector('.workspace-transfer-sheet input[type="file"]')!, { target: { files: [{ text: async () => text }] } })
      expect(await screen.findByText(/Workspace restored: 2 projects/)).toBeTruthy()
      expect(openName()).toBe('My loops')
      expect(document.querySelector('.sidebar-content')?.textContent).toContain('My loops')
    })
  })

  it('keeps student source out of teacher workspace storage until a review is opened', async () => {
    const user = userEvent.setup()
    const organization = { id: 20, name: 'Robotics', slug: 'robotics', role: 'instructor' as const }
    const student = {
      id: 8,
      membership_id: 18,
      email: 'student@example.com',
      first_name: 'Student',
      last_name: 'One',
      full_name: 'Student One',
      role: 'user',
      organization_role: 'student' as const,
      joined_at: '2026-09-01T00:00:00Z',
    }
    const summary = {
      id: '42',
      title: 'Student loops',
      kind: 'ruby' as const,
      entryPath: 'main.rb',
      visibility: 'private' as const,
      organizationId: '20',
      owner: { id: 8, fullName: 'Student One' },
      organization: { id: 20, name: 'Robotics', slug: 'robotics' },
      archivedAt: null,
      createdAt: '2026-09-01T00:00:00Z',
      updatedAt: '2026-09-05T00:00:00Z',
      fileCount: 1,
      unresolvedFeedbackCount: 1,
    }
    const reviewedProject = {
      ...createProject('ruby'),
      id: '42',
      title: 'Student loops',
      organizationId: '20',
      organization,
      owner: { id: 8, fullName: 'Student One' },
      files: [{ path: 'main.rb', language: 'ruby' as const, content: 'puts "student secret"' }],
    }
    authHarness.value = {
      isSignedIn: true,
      isLoading: false,
      user: { id: 7, email: 'teacher@example.com', first_name: 'Tess', last_name: 'Teacher', full_name: 'Tess Teacher', role: 'user' },
      organizations: [organization],
      syncSession: vi.fn(),
      cloudAuth: TEST_CLOUD_AUTH,
    }
    const getProjects = vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [], error: null })
    vi.spyOn(api, 'getOrgMembers').mockResolvedValue({ data: [student], error: null })
    vi.spyOn(api, 'getOrgInvitations').mockResolvedValue({ data: { emailAvailable: false, invitations: [] }, error: null })
    vi.spyOn(api, 'getOrganizationProjects').mockResolvedValue({ data: [summary], error: null })
    const getProject = vi.spyOn(api, 'getProject').mockResolvedValue({ data: reviewedProject, error: null })
    vi.spyOn(api, 'getProjectComments').mockResolvedValue({ data: { comments: [], unread_count: 0 }, error: null })
    vi.spyOn(api, 'getCheckpoints').mockResolvedValue({ data: [], error: null })

    render(<App />)
    await user.selectOptions(within(await openSettings(user)).getByLabelText('Switch workspace'), '20')
    await waitFor(() => expect(getProjects).toHaveBeenCalledWith('20', { ownedOnly: true }))
    await user.click(screen.getByRole('button', { name: 'Classroom' }))
    expect(await screen.findByText('Student loops')).toBeTruthy()
    expect(Object.values({ ...localStorage }).join()).not.toContain('student secret')

    await user.click(screen.getByRole('button', { name: 'Open review' }))
    await waitFor(() => expect(getProject).toHaveBeenCalledWith('42'))
    expect(screen.getByLabelText('Project name')).toHaveProperty('value', 'Student loops')
    expect(screen.getByLabelText('Project name')).toHaveProperty('disabled', true)
    expect(screen.getByLabelText('Code editor')).toHaveProperty('value', 'puts "student secret"')
    const actions = await openProjectMenu(user)
    expect(within(actions).getByRole('button', { name: 'Archive' })).toHaveProperty('disabled', true)
    expect(within(actions).getByRole('button', { name: 'Delete' })).toHaveProperty('disabled', true)
    expect(within(actions).getByRole('button', { name: 'Duplicate' })).toHaveProperty('disabled', false)
    expect(Object.values({ ...localStorage }).join()).not.toContain('student secret')

    // An imported project closes the review and opens as the teacher's own.
    vi.spyOn(api, 'createProject').mockReturnValue(new Promise(() => {}))
    await importFile(user, createProject('python', 'My example'))
    expect(screen.getByLabelText<HTMLInputElement>('Project name').value).toBe('My example')
    expect(Object.values({ ...localStorage }).join()).not.toContain('student secret')
  })

  describe('inviting a class', () => {
    const organization = { id: 20, name: 'Period 1', slug: 'period-1', role: 'owner' as const }
    const otherClass = { id: 30, name: 'Period 2', slug: 'period-2', role: 'owner' as const }
    const invited = (id: number, delivery_status: 'pending' | 'sent' | 'failed') =>
      ({ id, token: `token-${id}`, email: `student${id}@example.test`, role: 'student' as const, invitation_url: `https://example.test/#invite=token-${id}`, delivery_status, expires_at: '2027-02-01T00:00:00Z' })

    const openInvitations = async (user: ReturnType<typeof userEvent.setup>, emailAvailable: boolean, invitations = [invited(1, 'pending')]) => {
      authHarness.value = {
        isSignedIn: true,
        isLoading: false,
        user: { id: 7, email: 'teacher@example.com', first_name: 'Tess', last_name: 'Teacher', full_name: 'Tess Teacher', role: 'user' },
        organizations: [organization, otherClass],
        syncSession: vi.fn(),
        cloudAuth: TEST_CLOUD_AUTH,
      }
      vi.spyOn(api, 'getProjects').mockResolvedValue({ data: [], error: null })
      vi.spyOn(api, 'getOrgMembers').mockResolvedValue({ data: [], error: null })
      vi.spyOn(api, 'getOrganizationProjects').mockResolvedValue({ data: [], error: null })
      vi.spyOn(api, 'getOrgInvitations').mockImplementation(async (id) => ({ data: { emailAvailable, invitations: id === '20' ? invitations : [] }, error: null }))
      render(<App />)
      return openClass(user, '20')
    }

    const openClass = async (user: ReturnType<typeof userEvent.setup>, id: string) => {
      await user.selectOptions(within(await openSettings(user)).getByLabelText('Switch workspace'), id)
      await user.click(await screen.findByRole('button', { name: 'Classroom' }))
      await user.click(await screen.findByRole('tab', { name: 'Invitations' }))
      return document.getElementById('classroom-invitations-panel')!
    }

    it('promises no email when the server can send none, and has every link', async () => {
      const user = userEvent.setup()
      const panel = await openInvitations(user, false, Array.from({ length: 9 }, (_, index) => invited(index + 1, 'pending')))
      expect(within(panel).getByRole('button', { name: 'Create link' })).toBeTruthy()
      expect(panel.textContent).toContain('Copy it and send it to them yourself.')
      expect(panel.textContent).not.toMatch(/emails each|send invite|resend/i)
      expect(within(panel).getAllByRole('button', { name: /^Copy link for student\d@example\.test$/ })).toHaveLength(9)
      expect(within(panel).getByRole('button', { name: 'Revoke invitation for student9@example.test' })).toBeTruthy()

      await user.click(within(panel).getByLabelText('Student emails'))
      await user.paste('a@example.test b@example.test')
      expect(within(panel).getByRole('button', { name: 'Create links' })).toBeTruthy()
    })

    it('sends once, also when clicked twice, and says what became of the email', async () => {
      const user = userEvent.setup()
      const panel = await openInvitations(user, true)
      let answer!: (value: Awaited<ReturnType<typeof api.createOrgInvitation>>) => void
      const create = vi.spyOn(api, 'createOrgInvitation').mockReturnValue(new Promise((resolve) => { answer = resolve }))
      await user.click(within(panel).getByLabelText('Student emails'))
      await user.paste('student2@example.test')
      await user.dblClick(within(panel).getByRole('button', { name: 'Send invite' }))
      expect(within(panel).getByRole('button', { name: 'Sending…' })).toHaveProperty('disabled', true)
      expect(create).toHaveBeenCalledOnce()

      await act(async () => answer({ data: invited(2, 'failed'), error: null }))
      expect(await screen.findByText(/^The email could not be sent\. The link/)).toBeTruthy()
      expect(within(panel).getByText('student · not sent')).toBeTruthy()
      expect(within(panel).getByRole('button', { name: 'Send invite' })).toHaveProperty('disabled', false)

      vi.spyOn(api, 'resendOrgInvitation').mockResolvedValue({ data: invited(2, 'sent'), error: null })
      await user.click(within(panel).getByRole('button', { name: 'Resend to student2@example.test' }))
      expect(await screen.findByText('Invitation sent. The link is in the classroom panel too.')).toBeTruthy()
      expect(within(panel).getByText('student · sent')).toBeTruthy()
    })

    it.each(['one', 'several', 'resend', 'revoke'] as const)('keeps a late answer (%s) out of another class', async (kind) => {
      const user = userEvent.setup()
      const copied = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: copied }, configurable: true })
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      let answer!: () => void
      const late = <T,>(value: T) => new Promise<T>((resolve) => { answer = () => resolve(value) })
      vi.spyOn(api, 'createOrgInvitation').mockReturnValue(late({ data: invited(2, 'sent'), error: null }))
      const panel = await openInvitations(user, true)
      if (kind === 'several') vi.spyOn(api, 'createOrgInvitations').mockReturnValue(late({ data: { invitations: [invited(2, 'sent'), invited(3, 'sent')], errors: [] }, error: null }))
      if (kind === 'resend') vi.spyOn(api, 'resendOrgInvitation').mockReturnValue(late({ data: invited(1, 'sent'), error: null }))
      if (kind === 'revoke') vi.spyOn(api, 'deleteOrgInvitation').mockReturnValue(late({ data: null, error: null, status: 204 }))
      if (kind === 'one' || kind === 'several') {
        await user.click(within(panel).getByLabelText('Student emails'))
        await user.paste(kind === 'one' ? 'student2@example.test' : 'student2@example.test student3@example.test')
        await user.click(within(panel).getByRole('button', { name: /^Send invites?$/ }))
      } else {
        await user.click(within(panel).getByRole('button', { name: kind === 'resend' ? 'Resend to student1@example.test' : 'Revoke invitation for student1@example.test' }))
      }

      const other = await openClass(user, '30')
      await act(async () => answer())
      expect(await screen.findByText(kind === 'revoke' ? 'Invitation revoked.' : 'Your invitations for Period 1 are done. Open that classroom to see them.')).toBeTruthy()
      expect(within(other).queryByText(/student\d@example\.test/)).toBeNull()
      expect(within(other).queryByLabelText('Latest invite link')).toBeNull()
      expect(within(other).getByLabelText('Student emails')).toHaveProperty('value', '')
      expect(within(other).getByRole('button', { name: 'Send invite' })).toHaveProperty('disabled', false)
      expect(copied).not.toHaveBeenCalled()
    })

    it.each(['one', 'several', 'resend', 'revoke'] as const)('names the class when a late answer (%s) says that it failed', async (kind) => {
      const user = userEvent.setup()
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      let answer!: () => void
      const failed = () => new Promise<{ data: null; error: string; status: number }>((resolve) => { answer = () => resolve({ data: null, error: 'Server error', status: 500 }) })
      vi.spyOn(api, 'createOrgInvitation').mockImplementation(failed)
      vi.spyOn(api, 'createOrgInvitations').mockImplementation(failed)
      vi.spyOn(api, 'resendOrgInvitation').mockImplementation(failed)
      vi.spyOn(api, 'deleteOrgInvitation').mockImplementation(failed)
      const says = { one: 'create invitation', several: 'create invitations', resend: 'resend invitation', revoke: 'revoke invitation' }[kind]
      const ask = async (panel: HTMLElement) => {
        if (kind === 'resend' || kind === 'revoke') return user.click(within(panel).getByRole('button', { name: kind === 'resend' ? 'Resend to student1@example.test' : 'Revoke invitation for student1@example.test' }))
        await user.clear(within(panel).getByLabelText('Student emails'))
        await user.paste(kind === 'one' ? 'student2@example.test' : 'student2@example.test student3@example.test')
        await user.click(within(panel).getByRole('button', { name: /^Send invites?$/ }))
      }
      const panel = await openInvitations(user, true)
      await ask(panel)
      await act(async () => answer())
      expect(await screen.findByText(`Could not ${says}: Server error`)).toBeTruthy()

      await ask(panel)
      await openClass(user, '30')
      await act(async () => answer())
      expect(await screen.findByText(`Could not ${says} for Period 1: Server error`)).toBeTruthy()
    })

    it('sends once when two clicks come before the page is drawn again', async () => {
      const user = userEvent.setup()
      const panel = await openInvitations(user, true)
      const create = vi.spyOn(api, 'createOrgInvitation').mockReturnValue(new Promise(() => {}))
      await user.click(within(panel).getByLabelText('Student emails'))
      await user.paste('student2@example.test')
      act(() => { for (let click = 0; click < 2; click += 1) fireEvent.submit(panel.querySelector('form')!) })
      expect(create).toHaveBeenCalledOnce()
    })

    it('keeps a late list out of another class', async () => {
      const user = userEvent.setup()
      await openInvitations(user, true, [])
      let answer!: () => void
      vi.spyOn(api, 'getOrgInvitations').mockImplementation((id) => id === '30'
        ? new Promise((resolve) => { answer = () => resolve({ data: { emailAvailable: true, invitations: [invited(7, 'sent')] }, error: null }) })
        : Promise.resolve({ data: { emailAvailable: true, invitations: [] }, error: null }))
      await openClass(user, '30')
      const panel = await openClass(user, '20')
      await act(async () => answer())
      expect(within(panel).queryByText('student7@example.test')).toBeNull()
    })

    it('sends nothing before it knows whether the server can send email', async () => {
      const user = userEvent.setup()
      const answers: Array<(value: Awaited<ReturnType<typeof api.getOrgInvitations>>) => void> = []
      const create = vi.spyOn(api, 'createOrgInvitation')
      const ready = openInvitations(user, true)
      vi.spyOn(api, 'getOrgInvitations').mockImplementation(() => new Promise((resolve) => { answers.push(resolve) }))
      const panel = await ready
      await user.click(within(panel).getByLabelText('Student emails'))
      await user.paste('student2@example.test')
      expect(within(panel).getByRole('button', { name: 'Loading…' })).toHaveProperty('disabled', true)
      expect(panel.textContent).not.toMatch(/create link|send it to them yourself|emails each/i)

      await act(async () => answers.at(-1)!({ data: null, error: 'Server error' }))
      expect(within(panel).getByRole('alert').textContent).toContain("Couldn't load the invitations.")
      expect(within(panel).getByRole('button', { name: 'Invite' })).toHaveProperty('disabled', true)
      fireEvent.submit(panel.querySelector('form')!)
      expect(create).not.toHaveBeenCalled()

      await user.click(within(panel).getByRole('button', { name: 'Try again' }))
      expect(within(panel).queryByRole('alert')).toBeNull()
      await act(async () => answers.at(-1)!({ data: { emailAvailable: true, invitations: [] }, error: null }))
      expect(within(panel).getByRole('button', { name: 'Send invite' })).toHaveProperty('disabled', false)
      expect(within(panel).getByLabelText('Student emails')).toHaveProperty('value', 'student2@example.test')
    })
  })

  describe('pilot learner trust', () => {
    it('shows the guide for the open project language, not the language the page started with', async () => {
      const user = userEvent.setup()
      render(<App />)
      await user.click(screen.getAllByRole('button', { name: 'Python' })[0])
      await user.click(screen.getAllByRole('button', { name: /practice lab/i })[0])
      await user.click(screen.getByRole('tab', { name: /Guide/ }))
      expect(screen.getByRole('complementary', { name: 'Python learning' })).toBeTruthy()
      expect(screen.queryByRole('complementary', { name: 'Ruby learning' })).toBeNull()
    })

    it('numbers a second default project instead of repeating its name', async () => {
      const user = userEvent.setup()
      render(<App />)
      await user.click(screen.getAllByRole('button', { name: 'Python' })[0])
      await user.click(screen.getAllByRole('button', { name: 'Python' })[0])
      expect(storedLibrary().projects.map((project) => project.title)).toEqual(['Python Playground (2)', 'Python Playground', 'Ruby Playground'])
      expect(screen.getAllByText('1 file').length).toBeGreaterThan(0)
    })

    it('restores a default name when the project name is cleared', async () => {
      const user = userEvent.setup()
      render(<App />)
      const name = screen.getByLabelText('Project name')
      await user.clear(name)
      await user.type(name, '   {Enter}')
      expect(name).toHaveProperty('value', 'Ruby Playground')
      expect(name.getAttribute('maxlength')).toBe('120')
    })

    it('asks before Share creates a server snapshot', async () => {
      const user = userEvent.setup()
      const createShare = vi.spyOn(api, 'createShare').mockResolvedValue({ data: { token: 'abc' } as never, error: null })
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true })
      render(<App />)
      await user.click(screen.getAllByRole('button', { name: 'Share' })[0])
      expect(screen.getByRole('dialog', { name: 'Share a copy of this project?' }).textContent).toContain('Anyone with the link can open and copy this snapshot for 30 days')
      expect(createShare).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(createShare).not.toHaveBeenCalled()

      await user.click(screen.getAllByRole('button', { name: 'Share' })[0])
      await user.click(screen.getByRole('button', { name: 'Create share link' }))
      await waitFor(() => expect(createShare).toHaveBeenCalledOnce())
      expect(await screen.findByRole('dialog', { name: 'Copy project link' })).toBeTruthy()
      expect((screen.getByLabelText('Share URL') as HTMLInputElement).value).toMatch(/#share=abc$/)
    })

    it('asks again before falling back to an offline link when the server share fails', async () => {
      const user = userEvent.setup()
      const createShare = vi.spyOn(api, 'createShare').mockResolvedValue({ data: null, error: 'Service unavailable' })
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      render(<App />)
      await user.click(screen.getAllByRole('button', { name: 'Share' })[0])
      await user.click(screen.getByRole('button', { name: 'Create share link' }))
      const failed = await screen.findByRole('dialog', { name: 'The share link could not be created' })
      expect(failed.textContent).toContain('It does not expire')
      expect(writeText).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(createShare).toHaveBeenCalledTimes(2))
      await user.click(await screen.findByRole('button', { name: 'Create offline link' }))
      expect(await screen.findByRole('dialog', { name: 'Copy project link' })).toBeTruthy()
      expect((screen.getByLabelText('Share URL') as HTMLInputElement).value).toMatch(/#project=[A-Za-z0-9_-]+$/)
      expect(writeText).toHaveBeenCalledOnce()
    })

    it('ignores a share link that finishes after the learner closed Share', async () => {
      const user = userEvent.setup()
      let finish: (value: Awaited<ReturnType<typeof api.createShare>>) => void = () => {}
      vi.spyOn(api, 'createShare').mockImplementation(() => new Promise((resolve) => { finish = resolve }))
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      render(<App />)
      await user.click(screen.getAllByRole('button', { name: 'Share' })[0])
      await user.click(screen.getByRole('button', { name: 'Create share link' }))
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await user.click(screen.getAllByRole('button', { name: 'Share' })[0])
      await act(async () => { finish({ data: { token: 'stale' } as never, error: null }) })
      expect(writeText).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog', { name: 'Share a copy of this project?' })).toBeTruthy()
    })

    it('copies the code in the open file from the editor header', async () => {
      const user = userEvent.setup()
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      render(<App />)
      await user.click(screen.getByRole('button', { name: 'Copy code' }))
      expect(writeText).toHaveBeenCalledWith(storedLibrary().projects[0].files[0].content)
      expect(screen.getByRole('button', { name: 'Code copied' })).toBeTruthy()
    })

    it('downloads a one-file project as source code', async () => {
      const user = userEvent.setup()
      const createObjectURL = vi.fn(() => 'blob:hafa')
      Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true })
      Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true })
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
      render(<App />)
      await user.click(within(await openProjectMenu(user)).getByRole('button', { name: 'Download code (.rb)' }))
      expect(click).toHaveBeenCalled()
      expect(screen.getByText(/Downloaded ruby-playground.rb/)).toBeTruthy()
    })
  
  describe('lesson handoff', () => {
    const LESSON_URL = 'https://learn.codeschoolofguam.com/lessons/42'
    const starterCode = 'def total(items):\n    pass\n'
    const lessonLink = (files = [{ path: 'expense_summary.py', content: starterCode }], options: { returnUrl?: string; hintHelper?: boolean } = {}) => {
      const url = new URL(buildStarterLink({
        title: 'Expense summary project',
        kind: 'python',
        files,
        starterKey: 'csg-python-pilot:project',
        returnUrl: options.returnUrl ?? LESSON_URL,
        returnLabel: 'Independent expense-summary project',
        hintHelper: options.hintHelper,
      }).url)
      return `${url.pathname}${url.search}${url.hash}`
    }

    beforeEach(() => resetLessonLinksCache())
    afterEach(() => window.history.replaceState(null, '', '/'))

    it('shows Back to your lesson, the school badge, and Copy code for Learn, with Run still the only primary', async () => {
      const user = userEvent.setup()
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      window.history.replaceState(null, '', lessonLink())
      render(<App />)

      const bar = screen.getByRole('region', { name: 'Lesson' })
      const back = within(bar).getByRole('link', { name: /Back to your lesson/ })
      expect(back.getAttribute('href')).toBe(LESSON_URL)
      expect(back.getAttribute('target')).toBeNull()
      expect(within(bar).getByText('Code School of Guam')).toBeTruthy()
      expect(within(bar).getByText('Independent expense-summary project')).toBeTruthy()
      const primaries = [...document.querySelectorAll('.coding-stage button.primary, .app-bar button.primary')]
      expect(primaries.every((button) => button.hasAttribute('data-hafa-run-button'))).toBe(true)

      await user.click(within(bar).getByRole('button', { name: /Copy code for Learn/ }))
      expect(writeText).toHaveBeenCalledWith(starterCode)
      expect(screen.getByText('Code copied. Paste it into the lesson’s submission box.')).toBeTruthy()
      expect(within(bar).getByRole('button', { name: 'Copied' })).toBeTruthy()
    })

    it('explains how to copy by hand when the clipboard is blocked', async () => {
      const user = userEvent.setup()
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, configurable: true })
      const files = [{ path: 'expense_summary.py', content: starterCode }, { path: 'helper.py', content: 'value = 2' }]
      const combined = `----- expense_summary.py -----\n${starterCode}\n\n----- helper.py -----\nvalue = 2`
      window.history.replaceState(null, '', lessonLink(files))
      render(<App />)
      await user.click(screen.getByRole('button', { name: /Copy code for Learn/ }))
      expect(screen.getByRole('dialog', { name: 'Copy your code' }).textContent).toContain('Your code may not have been copied.')
      expect(document.querySelector('.toast')?.textContent).toContain('Your code may not have been copied. It’s ready to select and copy.')
      expect((screen.getByRole('textbox', { name: 'Code to copy' }) as HTMLTextAreaElement).value).toBe(combined)
      await user.click(screen.getByRole('button', { name: 'Select all code' }))
      const field = screen.getByRole('textbox', { name: 'Code to copy' }) as HTMLTextAreaElement
      expect(field.selectionStart).toBe(0)
      expect(field.selectionEnd).toBe(combined.length)
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog', { name: 'Copy your code' })).toBeNull()
    })

    it('returns to the Copy button when focus moves during a pending clipboard request', async () => {
      const user = userEvent.setup()
      let rejectCopy!: (error: Error) => void
      const writeText = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectCopy = reject }))
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      window.history.replaceState(null, '', lessonLink())
      render(<App />)
      const copy = screen.getByRole('button', { name: /Copy code for Learn/ })
      await user.click(copy)
      expect(writeText).toHaveBeenCalledOnce()
      await user.click(screen.getByLabelText('Project name'))
      expect(document.activeElement).toBe(screen.getByLabelText('Project name'))
      await act(async () => rejectCopy(new Error('denied after focus moved')))
      expect(await screen.findByRole('dialog', { name: 'Copy your code' })).toBeTruthy()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(document.activeElement).toBe(copy))
    })

    it('keeps the lesson bar after a reload and only on the project that came from the lesson', async () => {
      const user = userEvent.setup()
      window.history.replaceState(null, '', lessonLink())
      const first = render(<App />)
      expect(screen.getByRole('region', { name: 'Lesson' })).toBeTruthy()
      first.unmount()

      window.history.replaceState(null, '', '/')
      render(<App />)
      expect(screen.getByRole('region', { name: 'Lesson' })).toBeTruthy()
      await user.click(screen.getAllByRole('button', { name: 'Python' })[0])
      expect(screen.queryByRole('region', { name: 'Lesson' })).toBeNull()
    })

    it('leaves the lesson target out of offline Share links', async () => {
      const user = userEvent.setup()
      vi.spyOn(api, 'createShare').mockResolvedValue({ data: null, error: 'Service unavailable' })
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true })
      window.history.replaceState(null, '', lessonLink())
      render(<App />)
      await user.click(screen.getAllByRole('button', { name: 'Share' })[0])
      await user.click(screen.getByRole('button', { name: 'Create share link' }))
      await user.click(await screen.findByRole('button', { name: 'Create offline link' }))
      const shareUrl = (await screen.findByLabelText('Share URL') as HTMLInputElement).value
      expect(shareUrl).not.toMatch(/return|starter|codeschoolofguam/)
    })

    it('reopens edited work from the lesson link and offers a non-destructive Start over', async () => {
      const user = userEvent.setup()
      window.history.replaceState(null, '', lessonLink())
      const first = render(<App />)
      fireEvent.change(screen.getByLabelText('Code editor'), { target: { value: 'print("my work")\n' } })
      await waitFor(() => expect(storedLibrary().projects[0].files[0].content).toBe('print("my work")\n'))
      first.unmount()

      window.history.replaceState(null, '', lessonLink())
      render(<App />)
      expect(screen.getByLabelText('Code editor')).toHaveProperty('value', 'print("my work")\n')
      // Another tab opens a different lesson link meanwhile; Start over must not drop its record.
      const stored = JSON.parse(localStorage.getItem('hafa-code-lesson-links-v1')!)
      stored.projects['other-tab-project'] = { returnUrl: 'https://learn.codeschoolofguam.com/lessons/7', returnLabel: 'Lesson 7', starterKey: 'csg:lesson-7', updatedAt: new Date().toISOString() }
      stored.starters['csg:lesson-7'] = 'other-tab-project'
      localStorage.setItem('hafa-code-lesson-links-v1', JSON.stringify(stored))
      const toast = screen.getByText('Welcome back. Your saved work on “Expense summary project” is open.').closest('.toast') as HTMLElement
      await user.click(within(toast).getByRole('button', { name: 'Start over' }))
      expect(JSON.parse(localStorage.getItem('hafa-code-lesson-links-v1')!).starters).toMatchObject({ 'csg:lesson-7': 'other-tab-project' })

      await waitFor(() => expect(storedLibrary().projects).toHaveLength(2))
      expect(screen.getByLabelText('Code editor')).toHaveProperty('value', starterCode)
      expect(screen.getByLabelText('Project name')).toHaveProperty('value', 'Expense summary project (2)')
      expect(storedLibrary().projects.find((project) => project.title === 'Expense summary project')?.files[0].content).toBe('print("my work")\n')
      expect(screen.getByText(/Your earlier work is still in Projects/)).toBeTruthy()
      expect(screen.getByRole('region', { name: 'Lesson' })).toBeTruthy()
    })

    describe('Get a hint', () => {
      const BLOCK_RETURN = 'https://learn.codeschoolofguam.com/lessons/42?cohort_id=7#block-9'
      const CANARY_CODE = 'print(total)  # CANARY-CODE-7f3a'
      const CANARY_OUTPUT = 'NameError: CANARY-OUTPUT-91c2'
      const helperLink = () => lessonLink([{ path: 'expense_summary.py', content: starterCode }], { returnUrl: BLOCK_RETURN, hintHelper: true })
      const decode = decodeHintHandoff

      it('shows only when the stored lesson link carries the helper flag', () => {
        window.history.replaceState(null, '', lessonLink([{ path: 'expense_summary.py', content: starterCode }], { returnUrl: BLOCK_RETURN }))
        const first = render(<App />)
        expect(within(screen.getByRole('region', { name: 'Lesson' })).queryByRole('button', { name: 'Get a hint' })).toBeNull()
        first.unmount()

        window.history.replaceState(null, '', helperLink())
        const second = render(<App />)
        expect(within(screen.getByRole('region', { name: 'Lesson' })).getByRole('button', { name: 'Get a hint' })).toBeTruthy()
        second.unmount()

        // After a reload the stored link still shows it, without the flag in the address.
        window.history.replaceState(null, '', '/')
        render(<App />)
        expect(screen.getByRole('button', { name: 'Get a hint' })).toBeTruthy()
      })

      it('needs a return to an exercise block', () => {
        window.history.replaceState(null, '', lessonLink([{ path: 'expense_summary.py', content: starterCode }], { hintHelper: true }))
        render(<App />)
        expect(screen.getByRole('region', { name: 'Lesson' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Get a hint' })).toBeNull()
      })

      it('builds the hand-off at the tap for a signed-out learner and never puts it on the page', async () => {
        const user = userEvent.setup()
        authHarness.value = { ...authHarness.value, isSignedIn: false, isLoading: false, user: null }
        const open = vi.spyOn(window, 'open').mockReturnValue(null)
        window.history.replaceState(null, '', helperLink())
        render(<App />)
        fireEvent.change(screen.getByLabelText('Code editor'), { target: { value: CANARY_CODE } })
        act(() => runnerHarness.onRunComplete?.({ status: 'error', stdout: '', stderr: CANARY_OUTPUT, durationMs: 9 }))

        const button = screen.getByRole('button', { name: 'Get a hint' })
        expect(button.tagName).toBe('BUTTON')
        const pageBefore = document.documentElement.outerHTML
        expect(pageBefore).not.toMatch(/hint-handoff|handoff=/i)
        expect(pageBefore).not.toContain(CANARY_OUTPUT)

        // Session replay records DOM mutations; nothing the tap changes may carry the hand-off.
        const recorded: string[] = []
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            if (record.type === 'attributes' && record.attributeName) recorded.push((record.target as Element).getAttribute(record.attributeName) ?? '')
            if (record.type === 'characterData') recorded.push(record.target.textContent ?? '')
            record.addedNodes.forEach((node) => recorded.push(node instanceof Element ? node.outerHTML : node.textContent ?? ''))
          }
        })
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
        await user.click(button)
        await act(async () => {})
        observer.disconnect()

        expect(open).toHaveBeenCalledOnce()
        const [url, target, features] = open.mock.calls[0]
        expect([target, features]).toEqual(['_blank', 'noopener'])
        const parsed = new URL(String(url))
        expect(`${parsed.origin}${parsed.pathname}${parsed.search}`).toBe('https://learn.codeschoolofguam.com/hint-handoff?lesson=42&block=9&cohort_id=7')
        expect(decode(String(url))).toMatchObject({
          v: 1,
          files: [{ path: 'expense_summary.py', content: CANARY_CODE }],
          run: { status: 'error', output: CANARY_OUTPUT, outputTrimmed: false },
          changedSinceRun: false,
        })

        const fragment = parsed.hash
        for (const text of [...recorded, document.documentElement.outerHTML]) {
          expect(text).not.toMatch(/hint-handoff|handoff=/i)
          expect(text).not.toContain(fragment.slice(1, 40))
          expect(text).not.toContain(CANARY_OUTPUT)
        }
        expect(window.location.href).not.toMatch(/handoff/i)
        open.mockRestore()
      })

      it('says when the code changed since the last run', async () => {
        const user = userEvent.setup()
        const open = vi.spyOn(window, 'open').mockReturnValue(null)
        window.history.replaceState(null, '', helperLink())
        render(<App />)
        act(() => runnerHarness.onRunComplete?.({ status: 'success', stdout: 'ok\n', stderr: '', durationMs: 9 }))
        fireEvent.change(screen.getByLabelText('Code editor'), { target: { value: CANARY_CODE } })
        await user.click(screen.getByRole('button', { name: 'Get a hint' }))
        expect(decode(String(open.mock.calls[0][0]))).toMatchObject({ run: { status: 'ok', output: 'ok\n' }, changedSinceRun: true })
        open.mockRestore()
      })

      it('pairs the output with the code the run was given when the learner edits during the run', async () => {
        const user = userEvent.setup()
        const open = vi.spyOn(window, 'open').mockReturnValue(null)
        window.history.replaceState(null, '', helperLink())
        render(<App />)
        const submitted: ProjectFile[] = [{ path: 'expense_summary.py', language: 'python', content: starterCode }]
        act(() => runnerHarness.onRunStart?.(submitted))
        fireEvent.change(screen.getByLabelText('Code editor'), { target: { value: CANARY_CODE } })
        act(() => runnerHarness.onRunComplete?.({ status: 'success', stdout: 'ok\n', stderr: '', durationMs: 9 }))
        await user.click(screen.getByRole('button', { name: 'Get a hint' }))
        expect(decode(String(open.mock.calls[0][0]))).toMatchObject({
          files: [{ path: 'expense_summary.py', content: CANARY_CODE }],
          run: { status: 'ok', output: 'ok\n' },
          changedSinceRun: true,
        })
        open.mockRestore()
      })
    })
  })

  describe('learner-first hierarchy', () => {
    it('welcomes a first visit, then collapses to the app bar once a Python project exists', async () => {
      const user = userEvent.setup()
      render(<App />)
      expect(screen.getByRole('heading', { level: 1, name: 'Hafa Code' })).toBeTruthy()
      const welcome = document.querySelector<HTMLElement>('.welcome-hero')!
      expect(welcome.getAttribute('aria-labelledby')).toBe('welcome-title')
      await user.click(within(welcome).getByRole('button', { name: 'New Python project' }))
      expect(document.querySelector('.welcome-hero')).toBeNull()
      expect(screen.getByLabelText('Project name')).toHaveProperty('value', 'Python Playground')
      expect(document.querySelector('.app-bar')).toBeTruthy()
    })

    it('shows only the compact app bar to a returning learner', () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: 'p1', projects: [{ ...createProject('python', 'Expenses'), id: 'p1' }] }))
      render(<App />)
      expect(document.querySelector('.welcome-hero')).toBeNull()
      expect(screen.getByLabelText('Project name')).toHaveProperty('value', 'Expenses')
      // Share is a secondary action; Archive and Delete wait in the More menu.
      expect(screen.getByRole('button', { name: 'Share' }).className).not.toContain('primary')
      expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull()
    })

    it('keeps Run as the only primary action in the workspace', () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ activeProjectId: 'p1', projects: [{ ...createProject('python', 'Expenses'), id: 'p1' }] }))
      render(<App />)
      const primaries = [...document.querySelectorAll('.coding-stage button.primary, .app-bar button.primary')]
      expect(primaries.length).toBeGreaterThan(0)
      expect(primaries.every((button) => button.hasAttribute('data-hafa-run-button'))).toBe(true)
    })

    it('tones toasts by meaning and lets info leave on its own', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      render(<App />)
      await user.click(screen.getAllByRole('button', { name: 'Python' })[0])
      const toast = document.querySelector('.floating-dock .toast')!
      expect(toast.getAttribute('data-tone')).toBe('success')
      expect(toast.getAttribute('role')).toBe('status')
      act(() => { vi.advanceTimersByTime(4_100) })
      expect(document.querySelector('.floating-dock .toast')).toBeNull()
    })

    it('renders an accessible Help & Contact link in the footer', () => {
      render(<App />)
      const footer = screen.getByRole('contentinfo', { name: 'About and support' })
      const supportLink = within(footer).getByRole('link', { name: /support@shimizu-technology\.com/i })
      expect(supportLink.getAttribute('href')).toBe('mailto:support@shimizu-technology.com')
    })
  })
})
})
