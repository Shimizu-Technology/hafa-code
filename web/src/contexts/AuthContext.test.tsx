import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLayoutEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClerkBridgeProps, ClerkSnapshot } from './ClerkBridge'

const bridge = vi.hoisted(() => ({
  imports: 0,
  fail: false,
  crash: false,
  props: null as null | { onSnapshot: (snapshot: ClerkSnapshot) => void },
}))

// Stands in for the lazy Clerk chunk; counting imports proves when Clerk would download.
function bridgeFactory() {
  bridge.imports += 1
  if (bridge.fail) throw new Error('chunk failed')
  return {
    default: (props: ClerkBridgeProps) => {
      if (bridge.crash) throw new Error('Clerk render failed')
      bridge.props = props
      return null
    },
  }
}
vi.mock('./ClerkBridge', bridgeFactory)

const api = vi.hoisted(() => ({
  createSession: vi.fn(async () => ({
    data: { user: { id: 7, email: 'learner@example.com' }, organizations: [{ id: 3, name: 'FDMS' }] },
  })),
  tokenGetter: null as null | (() => Promise<string | null | undefined>),
}))

const scheduler = vi.hoisted(() => ({ afterEditorCalls: 0 }))

// Counts the after-editor path while keeping its real timing.
vi.mock('../lib/startupScheduler', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/startupScheduler')>()
  return {
    ...actual,
    runAfterEditor: (...args: Parameters<typeof actual.runAfterEditor>) => {
      scheduler.afterEditorCalls += 1
      return actual.runAfterEditor(...args)
    },
  }
})

vi.mock('../lib/api', () => ({
  api: { createSession: api.createSession },
  setAuthTokenGetter: (getter: () => Promise<string | null | undefined>) => { api.tokenGetter = getter },
}))

function snapshot(overrides: Partial<ClerkSnapshot> = {}): ClerkSnapshot {
  return {
    isLoaded: true,
    isSignedIn: false,
    userId: null,
    failed: false,
    unsure: false,
    getToken: async () => 'clerk-token',
    openSignIn: vi.fn(),
    openSignUp: vi.fn(),
    signOut: vi.fn(async () => {}),
    mountUserButton: () => () => {},
    ...overrides,
  }
}

async function renderProvider() {
  const { CloudAuthProvider, resetClerkStartupPlanForTests, useAuthContext } = await import('./AuthContext')
  const { setOpenWorkspace } = await import('../lib/workspaceAccount')
  resetClerkStartupPlanForTests()
  function Probe() {
    const auth = useAuthContext()
    // As the workspace does.
    useLayoutEffect(() => setOpenWorkspace(auth.account), [auth.account])
    return (
      <div>
        <p data-testid="state">{`${auth.cloudAuth.status}|${auth.isLoading ? 'loading' : 'settled'}|${auth.isSignedIn ? 'in' : 'out'}|${auth.user?.email ?? '-'}`}</p>
        <p data-testid="account">{auth.account?.id ?? 'browser'}</p>
        <button type="button" onClick={auth.cloudAuth.openSignIn}>Sign in</button>
        <p data-testid="unconfirmed">{auth.unconfirmed?.message}</p>
        <button type="button" onClick={() => { void auth.unconfirmed?.retry() }}>Ask again</button>
        <button type="button" onClick={() => { void auth.unconfirmed?.signOut() }}>Sign out</button>
      </div>
    )
  }
  render(<CloudAuthProvider publishableKey="pk_test_aGFmYS1lMmUuY2xlcmsuYWNjb3VudHMuZGV2JA"><Probe /></CloudAuthProvider>)
}

const state = () => screen.getByTestId('state').textContent

function clearCookies() {
  for (const name of ['__client_uat', '__client_uat_abc123', '__session']) {
    document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
  }
}

describe('CloudAuthProvider', () => {
  beforeEach(() => {
    vi.resetModules()
    bridge.imports = 0
    bridge.fail = false
    bridge.crash = false
    bridge.props = null
    api.createSession.mockClear()
    scheduler.afterEditorCalls = 0
    clearCookies()
    localStorage.clear()
    window.history.replaceState(null, '', '/')
  })

  afterEach(() => {
    cleanup()
    clearCookies()
    vi.doUnmock('./ClerkBridge')
    vi.doMock('./ClerkBridge', bridgeFactory)
  })

  it('does not download Clerk for an anonymous visit until Sign in is pressed', async () => {
    await renderProvider()
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(state()).toBe('signed-out|settled|out|-')
    expect(bridge.imports).toBe(0)

    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign in' }))
    expect(state()).toBe('opening|settled|out|-')
    await waitFor(() => expect(bridge.props).not.toBeNull())
    expect(bridge.imports).toBe(1)

    // Clerk queues the modal until its script is ready; the provider asks as soon as the bridge exists.
    const loading = snapshot({ isLoaded: false })
    act(() => bridge.props!.onSnapshot(loading))
    expect(loading.openSignIn).toHaveBeenCalledTimes(1)
    act(() => bridge.props!.onSnapshot(snapshot()))
    expect(state()).toBe('ready|settled|out|-')
    expect(localStorage.getItem('hafa-code-sign-in-intent-v1')).not.toBeNull()
  })

  it('loads Clerk after the editor for a likely session and shows a neutral state until it is known', async () => {
    document.cookie = '__client_uat_abc123=1729400000; path=/'
    await renderProvider()
    expect(state()).toBe('checking|loading|out|-')
    await waitFor(() => expect(bridge.props).not.toBeNull())
    expect(scheduler.afterEditorCalls).toBe(1)

    act(() => bridge.props!.onSnapshot(snapshot({ isLoaded: false })))
    expect(state()).toBe('checking|loading|out|-')
    act(() => bridge.props!.onSnapshot(snapshot({ isSignedIn: true, userId: 'user_1' })))
    await waitFor(() => expect(state()).toBe('ready|settled|in|learner@example.com'))
    expect(api.createSession).toHaveBeenCalledTimes(1)
    await expect(api.tokenGetter!()).resolves.toBe('clerk-token')
    expect(localStorage.getItem('hafa-code-signed-in-hint-v1')).toBe('1')
  })

  it('says that the email address could not be confirmed, and keeps asking by itself or when told to', async () => {
    const problem = "We couldn't confirm your email address right now. Try again in a moment."
    const refused = { data: null, error: problem, status: 503, code: 'email_unconfirmed' } as never
    api.createSession.mockResolvedValueOnce(refused).mockResolvedValueOnce(refused)
    document.cookie = '__client_uat_abc123=1729400000; path=/'
    await renderProvider()
    await waitFor(() => expect(bridge.props).not.toBeNull())
    act(() => bridge.props!.onSnapshot(snapshot({ isSignedIn: true, userId: 'user_1' })))
    await waitFor(() => expect(screen.getByTestId('unconfirmed').textContent).toBe(problem))
    // The browser's own workspace stays open meanwhile.
    expect(state()).toBe('checking|settled|out|-')
    expect(screen.getByTestId('account').textContent).toBe('browser')

    await userEvent.setup().click(screen.getByRole('button', { name: 'Ask again' }))
    expect(api.createSession).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('unconfirmed').textContent).toBe(problem)
    await waitFor(() => expect(state()).toBe('ready|settled|in|learner@example.com'), { timeout: 7_000 })
    expect(screen.getByTestId('unconfirmed').textContent).toBe('')
    // The first refusal's own next try did not come on top.
    expect(api.createSession).toHaveBeenCalledTimes(3)
  }, 10_000)

  describe('while the email address can’t be confirmed', () => {
    const refused = { data: null, error: 'Not confirmed.', status: 503, code: 'email_unconfirmed' } as never
    const welcome = (name: string) => ({ data: { user: { id: 7, email: 'learner@example.com' }, organizations: [{ id: 3, name }] } })
    const passed = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
    const press = (name: string) => act(async () => screen.getByRole('button', { name }).click())
    const asked = () => api.createSession.mock.calls.length
    async function refuseFirst(overrides: Partial<ClerkSnapshot> = {}) {
      api.createSession.mockResolvedValueOnce(refused)
      await renderProvider()
      await press('Sign in')
      await waitFor(() => expect(bridge.props).not.toBeNull())
      vi.useFakeTimers()
      act(() => bridge.props!.onSnapshot(snapshot({ isSignedIn: true, userId: 'user_1', ...overrides })))
      await passed(0)
      expect(screen.getByTestId('unconfirmed').textContent).toBe('Not confirmed.')
    }
    /** The server's next answer, when it is told to give it. */
    function nextAnswer() {
      let give!: (answer: ReturnType<typeof welcome>) => void
      api.createSession.mockReturnValueOnce(new Promise((resolve) => { give = resolve }))
      return (answer: ReturnType<typeof welcome>) => act(async () => give(answer))
    }
    afterEach(() => { vi.useRealTimers() })

    it('asks once when told to just before it would have asked by itself', async () => {
      await refuseFirst()
      const answer = nextAnswer()
      await passed(4_900)
      await press('Ask again')
      await press('Ask again')
      await passed(200)
      expect(asked()).toBe(2)
      await answer(welcome('Period 1'))
      expect(state()).toBe('ready|settled|in|learner@example.com')
      await passed(20_000)
      expect(asked()).toBe(2)
    })

    it('can sign out, and no answer or next try opens the account after that', async () => {
      const signOut = vi.fn(async () => {})
      await refuseFirst({ signOut })
      const answer = nextAnswer()
      await press('Ask again')
      await press('Sign out')
      expect(signOut).toHaveBeenCalledTimes(1)
      // Clerk has not said yet that nobody is signed in.
      await press('Ask again')
      await answer(welcome('Period 1'))
      await passed(20_000)
      expect(asked()).toBe(2)
      expect([state(), screen.getByTestId('account').textContent]).toEqual(['checking|settled|out|-', 'browser'])
      act(() => bridge.props!.onSnapshot(snapshot()))
      await passed(20_000)
      expect(asked()).toBe(2)
      expect([state(), screen.getByTestId('unconfirmed').textContent]).toEqual(['ready|settled|out|-', ''])
      expect(localStorage.getItem('hafa-code-last-account-v1')).toBeNull()
    })

    it('says that signing out failed, and opens the account only when told to try again', async () => {
      const signOut = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'))
      await refuseFirst({ signOut })
      const answer = nextAnswer()
      await press('Ask again')
      await press('Sign out')
      expect(screen.getByTestId('unconfirmed').textContent).toBe("We couldn't sign you out. Check your connection, then press Sign out again.")
      await answer(welcome('Period 1'))
      await passed(20_000)
      expect([asked(), state()]).toEqual([2, 'checking|settled|out|-'])
      await press('Sign out')
      expect(signOut).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['answers with an error', () => Promise.resolve({ data: null, error: 'Request failed with status 502', status: 502 } as never)],
      ['refuses the sign-in', () => Promise.resolve({ data: null, error: 'Unable to authenticate user', status: 401 } as never)],
      ['can’t be reached', () => Promise.resolve({ data: null, error: 'Failed to fetch', status: 0 } as never)],
      ['does not answer', () => new Promise<never>(() => {})],
    ])('can sign out too while the server %s', async (_name, answer) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const signOut = vi.fn(async () => {})
      api.createSession.mockImplementationOnce(answer)
      await renderProvider()
      await press('Sign in')
      await waitFor(() => expect(bridge.props).not.toBeNull())
      vi.useFakeTimers()
      act(() => bridge.props!.onSnapshot(snapshot({ isSignedIn: true, userId: 'user_1', signOut })))
      await passed(4_000)
      if (_name === 'does not answer') await passed(1_000)
      expect(screen.getByTestId('unconfirmed').textContent).toBe("We couldn't open your account right now. Try again in a moment.")
      await press('Sign out')
      expect(signOut).toHaveBeenCalledTimes(1)
      const before = asked()
      await passed(20_000)
      expect([asked(), state()]).toEqual([before, 'checking|settled|out|-'])
      vi.mocked(console.error).mockRestore()
    })

    it.each([
      ['the connection drops', 0, 'Failed to fetch'],
      ['the server fails', 502, 'Request failed with status 502'],
    ])('keeps Sign out and the retry when %s on the next try by itself, and signing out ends every try', async (_name, status, error) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const signOut = vi.fn(async () => {})
      await refuseFirst({ signOut })
      const failed = { data: null, error, status } as never
      api.createSession.mockResolvedValueOnce(failed).mockResolvedValueOnce(failed)
      await passed(5_000)
      const notOpened = "We couldn't open your account right now. Try again in a moment."
      expect([asked(), screen.getByTestId('unconfirmed').textContent]).toEqual([2, notOpened])
      await press('Ask again')
      expect([asked(), screen.getByTestId('unconfirmed').textContent]).toEqual([3, notOpened])
      await press('Sign out')
      expect(signOut).toHaveBeenCalledTimes(1)
      await passed(20_000)
      expect([asked(), state()]).toEqual([3, 'checking|settled|out|-'])
      vi.mocked(console.error).mockRestore()
    })

    it('leaves the next student alone when the last one’s sign-out fails late', async () => {
      let fail!: () => void
      await refuseFirst({ signOut: () => new Promise((_, reject) => { fail = () => reject(new Error('gone already')) }) })
      await press('Sign out')
      nextAnswer()
      act(() => bridge.props!.onSnapshot(snapshot({ isSignedIn: true, userId: 'user_2' })))
      await act(async () => fail())
      expect(screen.getByTestId('unconfirmed').textContent).not.toContain('sign you out')
    })

    it('shows the next student nothing of the last one’s, also no button that would act for them', async () => {
      await refuseFirst()
      nextAnswer()
      act(() => bridge.props!.onSnapshot(snapshot({ isSignedIn: true, userId: 'user_2' })))
      await passed(0)
      expect(asked()).toBe(2)
      expect(screen.getByTestId('unconfirmed').textContent).toBe('')
    })
  })

  it('forgets the marker when a likely session turns out to be signed out', async () => {
    localStorage.setItem('hafa-code-signed-in-hint-v1', '1')
    await renderProvider()
    expect(state()).toBe('checking|loading|out|-')
    await waitFor(() => expect(bridge.props).not.toBeNull())
    act(() => bridge.props!.onSnapshot(snapshot()))
    await waitFor(() => expect(state()).toBe('ready|settled|out|-'))
    expect(api.createSession).not.toHaveBeenCalled()
    await expect(api.tokenGetter!()).resolves.toBeNull()
    expect(localStorage.getItem('hafa-code-signed-in-hint-v1')).toBeNull()
  })

  it('settles as unavailable when the Clerk chunk cannot load, and retries on the next press', async () => {
    localStorage.setItem('hafa-code-signed-in-hint-v1', '1')
    bridge.fail = true
    vi.doMock('./ClerkBridge', bridgeFactory)
    await renderProvider()
    await waitFor(() => expect(state()).toBe('unavailable|settled|out|-'), { timeout: 3000 })

    bridge.fail = false
    vi.doMock('./ClerkBridge', bridgeFactory)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(bridge.props).not.toBeNull())
    expect(state()).toBe('opening|settled|out|-')
  })

  it('loads Clerk at once when returning from a Clerk redirect', async () => {
    window.history.replaceState(null, '', '/?__clerk_status=verified')
    await renderProvider()
    await waitFor(() => expect(bridge.props).not.toBeNull())
    expect(state()).toBe('checking|loading|out|-')
    expect(scheduler.afterEditorCalls).toBe(0)
  })

  it('keeps the app running when Clerk throws while rendering', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    localStorage.setItem('hafa-code-signed-in-hint-v1', '1')
    bridge.crash = true
    await renderProvider()
    await waitFor(() => expect(state()).toBe('unavailable|settled|out|-'))
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy()
    vi.mocked(console.error).mockRestore()
  })

  it('stops showing the neutral state when Clerk stalls, so Sign in comes back', async () => {
    vi.useFakeTimers()
    try {
      localStorage.setItem('hafa-code-signed-in-hint-v1', '1')
      await renderProvider()
      expect(state()).toBe('checking|loading|out|-')
      await act(() => vi.advanceTimersByTimeAsync(20_000))
      expect(state()).toBe('signed-out|settled|out|-')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reloads the page to retry when Clerk itself failed to start', async () => {
    const reload = vi.fn()
    const original = window.location
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload } })
    try {
      await renderProvider()
      await userEvent.setup().click(screen.getByRole('button', { name: 'Sign in' }))
      await waitFor(() => expect(bridge.props).not.toBeNull())
      act(() => bridge.props!.onSnapshot(snapshot({ isLoaded: false, failed: true })))
      expect(state()).toBe('unavailable|settled|out|-')
      await userEvent.setup().click(screen.getByRole('button', { name: 'Sign in' }))
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original })
    }
  })

  describe('whose workspace is open', () => {
    const LAST = 'hafa-code-last-account-v1'
    const LEFT = 'hafa-code-signed-out-v1'
    const account = () => screen.getByTestId('account').textContent
    const say = (overrides: Partial<ClerkSnapshot>) => act(() => bridge.props!.onSnapshot(snapshot(overrides)))
    const start = async () => {
      bridge.props = null
      await renderProvider()
      await waitFor(() => expect(bridge.props).not.toBeNull())
    }
    beforeEach(() => {
      localStorage.setItem('hafa-code-signed-in-hint-v1', '1')
      localStorage.setItem(LAST, JSON.stringify({ id: 7, person: 'user_1' }))
      localStorage.setItem(`${LEFT}:7`, 'on arrival')
    })

    it('is the last student’s while sign-in is checked and when it can’t be reached, and theirs again after a recovery', async () => {
      await start()
      expect(account()).toBe('7')
      // What Clerk says when its script runs and its server does not answer.
      say({ unsure: true })
      await act(async () => {})
      expect(account()).toBe('7')
      expect(state()).toBe('unavailable|settled|out|-')
      expect(localStorage.getItem('hafa-code-signed-in-hint-v1')).toBe('1')
      expect(JSON.parse(localStorage.getItem(LAST)!)).toEqual({ id: 7, person: 'user_1' })

      cleanup()
      await start()
      say({ isSignedIn: true, userId: 'user_1' })
      expect(account()).toBe('7')
      await waitFor(() => expect(state()).toBe('ready|settled|in|learner@example.com'))
    })

    it('is nobody’s once Clerk says for certain that nobody is signed in', async () => {
      await start()
      say({})
      await waitFor(() => expect(account()).toBe('browser'))
      // It names nobody, and nothing says that student 7 signed out: they were not here to begin with.
      expect([localStorage.getItem(LAST), localStorage.getItem(`${LEFT}:7`)]).toEqual(['{"mistaken":true}', 'on arrival'])
      // Asked again, the answer is the same, and so is the note.
      say({ unsure: true })
      say({})
      await act(async () => {})
      expect([localStorage.getItem(LAST), localStorage.getItem(`${LEFT}:7`)]).toEqual(['{"mistaken":true}', 'on arrival'])
    })

    it('notes nobody after a sign-out, also of a student who took the place of the one noted', async () => {
      // From an older version of the site: whose sign-in it was is not known.
      localStorage.setItem(LAST, JSON.stringify({ id: 6, person: null }))
      localStorage.setItem(`${LEFT}:6`, 'on arrival')
      await start()
      say({ isSignedIn: true, userId: 'user_1' })
      await waitFor(() => expect(state()).toContain('|in|'))
      expect(JSON.parse(localStorage.getItem(LAST)!)).toEqual({ id: 7, person: 'user_1', mistaken: true })
      expect(localStorage.getItem(`${LEFT}:6`)).toBe('on arrival')
      say({})
      await waitFor(() => expect(account()).toBe('browser'))
      expect(localStorage.getItem(LAST)).toBeNull()
      expect(localStorage.getItem(`${LEFT}:7`)).toMatch(/^[0-9a-f-]{36}$/)
      // Hearing it again does not turn the sign-out into "was never here".
      say({ unsure: true })
      say({})
      await act(async () => {})
      expect(localStorage.getItem(LAST)).toBeNull()
    })

    it('takes in what was just typed before it forgets the account', async () => {
      const { LEAVING_EVENT } = await import('../lib/workspaceOpening')
      const noted: Array<string | null> = []
      const heard = () => noted.push(localStorage.getItem(LAST))
      window.addEventListener(LEAVING_EVENT, heard)
      await start()
      say({ isSignedIn: true, userId: 'user_1' })
      await waitFor(() => expect(state()).toContain('|in|'))
      say({})
      await waitFor(() => expect(account()).toBe('browser'))
      window.removeEventListener(LEAVING_EVENT, heard)
      expect(noted).toEqual([JSON.stringify({ id: 7, person: 'user_1' })])
    })

    it('names nobody and leaves no mark after a sign-out that a full storage refuses to write down', async () => {
      await start()
      say({ isSignedIn: true, userId: 'user_1' })
      await waitFor(() => expect(state()).toContain('|in|'))
      const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
      say({})
      await waitFor(() => expect(account()).toBe('browser'))
      full.mockRestore()
      expect([localStorage.getItem(LAST), localStorage.getItem(`${LEFT}:7`)]).toEqual([null, null])
    })

    it('is never the last student’s for someone else, also not before the server says who that is', async () => {
      let answer!: () => void
      api.createSession.mockImplementationOnce(() => new Promise((resolve) => {
        answer = () => resolve({ data: { user: { id: 8, email: 'second@example.com' }, organizations: [] } })
      }))
      await start()
      say({ isSignedIn: true, userId: 'user_2' })
      await waitFor(() => expect(account()).toBe('browser'))
      expect(state()).toContain('|out|')
      await act(async () => answer())
      expect(account()).toBe('8')
      expect(state()).toBe('ready|settled|in|second@example.com')
      expect(JSON.parse(localStorage.getItem(LAST)!)).toEqual({ id: 8, person: 'user_2' })
    })

    it('closes when another tab signs out and this one cannot ask, but not while its own sign-in works', async () => {
      const elsewhere = (value: string | null) => act(async () => {
        if (value) localStorage.setItem(LAST, value)
        else localStorage.removeItem(LAST)
        window.dispatchEvent(new StorageEvent('storage', { key: LAST }))
      })
      await start()
      say({ unsure: true })
      await act(async () => {})
      await elsewhere(JSON.stringify({ id: 7, person: 'user_1' }))
      expect(account()).toBe('7')
      await elsewhere(JSON.stringify({ id: 8, person: 'user_2' }))
      expect(account()).toBe('browser')
      // The next student is signed in there, and stays so.
      expect(JSON.parse(localStorage.getItem(LAST)!)).toEqual({ id: 8, person: 'user_2' })

      cleanup()
      localStorage.setItem(LAST, JSON.stringify({ id: 7, person: 'user_1' }))
      await start()
      say({ isSignedIn: true, userId: 'user_1' })
      await waitFor(() => expect(state()).toContain('|in|'))
      // A tab that hears late can clear the note of a student who has just signed in here.
      await elsewhere(null)
      expect(account()).toBe('7')
    })

    const NOBODY = {}
    const STUDENT = { isSignedIn: true, userId: 'user_1' }
    const NEXT = { isSignedIn: true, userId: 'user_2' }
    it('has a mark to compare with from its first sign-in on, and keeps it until a sign-out', async () => {
      localStorage.clear()
      localStorage.setItem('hafa-code-signed-in-hint-v1', '1')
      const marks: Array<string | null> = []
      for (const answer of [STUDENT, { unsure: true }, STUDENT, NOBODY, STUDENT]) {
        if (marks.length === 0) await start()
        say(answer)
        await waitFor(() => expect(state()).toContain(answer === STUDENT ? '|in|' : '|out|'))
        marks.push(localStorage.getItem(`${LEFT}:7`))
      }
      expect(marks[0]).toMatch(/^[0-9a-f-]{36}$/)
      expect(marks.slice(1, 3)).toEqual([marks[0], marks[0]])
      // Another one of the same length, which a full storage has room for.
      expect(marks[3]).toMatch(/^[0-9a-f-]{36}$/)
      expect(marks[3]).not.toBe(marks[0])
      expect(marks[4]).toBe(marks[3])
    })

    it('is nobody’s, not a guess from an older list, once it was noted that nobody is signed in', async () => {
      const { createProject } = await import('../lib/projectStorage')
      const theirs = { ...createProject('ruby', 'Private'), id: '11', owner: { id: 7, fullName: 'Student One' } }
      localStorage.setItem('hafa-code-projects-v2', JSON.stringify({ activeProjectId: '11', projects: [theirs] }))
      for (const noted of ['{"mistaken":true}', 'null']) {
        for (const hint of [null, '1']) {
          localStorage.setItem(LAST, noted)
          if (hint) localStorage.setItem('hafa-code-signed-in-hint-v1', hint)
          else localStorage.removeItem('hafa-code-signed-in-hint-v1')
          vi.resetModules()
          await renderProvider()
          expect(account(), `${noted} ${hint}`).toBe('browser')
          cleanup()
        }
      }
    })

    it('keeps a new project with the student when one read of who was last here fails', async () => {
      const { createProject } = await import('../lib/projectStorage')
      const made = createProject('ruby', 'Made here')
      await start()
      const { noteShown, openWorkspaceFor } = await import('../lib/workspaceOpening')
      openWorkspaceFor({ id: 7, person: 'user_1' })
      localStorage.setItem('hafa-code-projects-v2:7', JSON.stringify({ activeProjectId: made.id, projects: [made], confirmed: {} }))
      noteShown([made])
      const getItem = Storage.prototype.getItem
      let fails = true
      const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
        if (key === LAST && fails) { fails = false; throw new DOMException('refused', 'SecurityError') }
        return getItem.call(this, key)
      })
      await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'another' })) })
      read.mockRestore()
      expect(account()).toBe('7')
      openWorkspaceFor(null)
      expect(localStorage.getItem('hafa-code-projects-v2') ?? '').not.toContain('Made here')
      expect(localStorage.getItem('hafa-code-projects-v2:7')).toContain('Made here')
    })

    // What the other tab hears from Clerk, or what one that still runs the site's version of December 2026 stores.
    it.each<[string, Array<Partial<ClerkSnapshot>> | string | null, boolean, string[], (string | null)?, boolean?]>([
      ['goes back to the visitor who made it, when nobody was signed in to begin with', [NOBODY], false, ['Made here']],
      ['goes back to the visitor, when the other tab says so only after the next student is signed in there', [NEXT], false, ['Made here']],
      ['stays with the student, when they signed out there', [STUDENT, NOBODY], false, []],
      ['stays with the student, when the next one is signed in there already', [STUDENT, NEXT], false, []],
      ['stays with the student, when this tab knew them before it lost its connection', [NOBODY], true, []],
      ['goes back to the visitor, when an older tab says that nobody was signed in to begin with', '{"mistaken":true}', false, ['Made here']],
      ['stays with the student, when they signed out in an older tab', null, false, []],
      ['stays with the student, when an older version noted them and left no mark to compare with', [NOBODY], false, [], null],
      ['stays with the student, when the mark can’t be read', [NOBODY], false, [], 'on arrival', false],
    ])('work made in a tab that is still asking, when another tab hears first who is signed in: %s', async (_name, there, signedInHere, inBrowser, arrived = 'on arrival', readable = true) => {
      const list = 'hafa-code-projects-v2'
      const { createProject } = await import('../lib/projectStorage')
      const [theirs, made] = [{ ...createProject('ruby', 'Theirs'), id: '11' }, createProject('ruby', 'Made here')]
      if (arrived === null) localStorage.removeItem(`${LEFT}:7`)
      const before = { ...localStorage }
      // The other tab, with its own copy of the site's code.
      if (Array.isArray(there)) {
        await start()
        for (const answer of there) {
          api.createSession.mockResolvedValue({ data: { user: { id: answer === NEXT ? 8 : 7, email: 'learner@example.com' }, organizations: [] } })
          say(answer)
          await waitFor(() => expect(account()).toBe(answer === NEXT ? '8' : answer === STUDENT ? '7' : 'browser'))
          await waitFor(() => expect(state()).toContain(answer === NOBODY ? '|out|' : '|in|'))
        }
        cleanup()
      } else if (there) localStorage.setItem(LAST, there)
      else localStorage.removeItem(LAST)
      const after = { ...localStorage }

      for (const [own, heard] of [[false, 'event'], [true, 'answer']] as const) {
        if (own && signedInHere) continue
        vi.resetModules()
        localStorage.clear()
        Object.entries(before).forEach(([key, value]) => localStorage.setItem(key, value))
        localStorage.setItem(`${list}:7`, JSON.stringify({ activeProjectId: '11', projects: [theirs], confirmed: { 11: 'typed since' } }))
        api.createSession.mockResolvedValue({ data: { user: { id: 7, email: 'learner@example.com' }, organizations: [] } })
        const getItem = Storage.prototype.getItem
        if (!readable) vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
          if (key === `${LEFT}:7`) throw new DOMException('refused', 'SecurityError')
          return getItem.call(this, key)
        })
        await start()
        expect(account()).toBe('7')
        if (signedInHere) {
          say(STUDENT)
          await waitFor(() => expect(state()).toContain('|in|'))
          say({ unsure: true })
          await act(async () => {})
        }
        const { noteShown, openWorkspaceFor } = await import('../lib/workspaceOpening')
        openWorkspaceFor({ id: 7, person: 'user_1' })
        localStorage.setItem(`${list}:7`, JSON.stringify({ activeProjectId: made.id, projects: [made, theirs], confirmed: { 11: 'typed since' } }))
        noteShown([made, theirs])
        localStorage.removeItem(LAST)
        Object.entries(after).forEach(([key, value]) => localStorage.setItem(key, value))
        if (own) say(NOBODY)
        else await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: LAST })) })
        await waitFor(() => expect(account()).toBe('browser'))
        if (!readable) vi.mocked(Storage.prototype.getItem).mockRestore()
        openWorkspaceFor(null)
        const titles = (key: string) => (JSON.parse(localStorage.getItem(key) ?? '{"projects":[]}') as { projects: Array<{ title: string }> }).projects.map(({ title }) => title)
        expect(titles(list), heard).toEqual(inBrowser)
        expect(titles(`${list}:7`), heard).toEqual(inBrowser.length > 0 ? ['Theirs'] : ['Made here', 'Theirs'])
        cleanup()
      }
    })

    it('gives no token when someone else is signed in than the open workspace belongs to', async () => {
      await start()
      say({ isSignedIn: true, userId: 'user_1' })
      await waitFor(() => expect(state()).toContain('|in|'))
      await expect(api.tokenGetter!()).resolves.toBe('clerk-token')
      const { setOpenWorkspace } = await import('../lib/workspaceAccount')
      setOpenWorkspace({ id: 9, person: 'user_9' })
      await expect(api.tokenGetter!()).resolves.toBeUndefined()
    })
  })
})
