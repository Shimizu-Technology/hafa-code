import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, setAuthTokenGetter } from './api'
import { readList } from './accountLists'
import { createProject } from './projectStorage'
import { setOpenWorkspace, storageKey } from './workspaceAccount'

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

function projectPayload(id: number) {
  return {
    id,
    title: `Project ${id}`,
    kind: 'ruby',
    entry_path: 'main.rb',
    visibility: 'private',
    organization_id: 20,
    archived_at: null,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-01T00:00:00Z',
    lock_version: 0,
    files: [{ path: 'main.rb', language: 'ruby', content: `puts ${id}`, position: 0 }],
  }
}

function summaryPayload(id: number) {
  return {
    id,
    title: `Student project ${id}`,
    kind: 'ruby',
    entry_path: 'main.rb',
    visibility: 'private',
    organization_id: 20,
    owner: { id: 8, full_name: 'Ana Student' },
    organization: { id: 20, name: 'Robotics', slug: 'robotics' },
    archived_at: null,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-01T00:00:00Z',
    file_count: 1,
    unresolved_feedback_count: 0,
  }
}

afterEach(() => {
  setAuthTokenGetter(async () => null)
  vi.unstubAllGlobals()
})

describe('API authentication failures', () => {
  it('returns the normal error result when the token provider rejects', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    setAuthTokenGetter(async () => {
      throw new Error('Session token unavailable')
    })

    await expect(api.getInvitation('test-invite')).resolves.toEqual({
      data: null,
      error: 'Session token unavailable',
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('paginated project APIs', () => {
  it('requests owned projects and accumulates every page', async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ projects: [projectPayload(1)], pagination: { page: 1, total_pages: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ projects: [projectPayload(2)], pagination: { page: 2, total_pages: 2 } }))
    vi.stubGlobal('fetch', fetchSpy)

    const result = await api.getProjects('20', { ownedOnly: true })

    expect(result.data?.map((project) => project.id)).toEqual(['1', '2'])
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/api/v1/projects?page=1&per_page=100&organization_id=20&owned_only=true')
    expect(String(fetchSpy.mock.calls[1][0])).toContain('/api/v1/projects?page=2&per_page=100&organization_id=20&owned_only=true')
  })

  it('requests one student and accumulates classroom summary pages', async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ projects: [summaryPayload(41)], pagination: { page: 1, total_pages: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ projects: [summaryPayload(42)], pagination: { page: 2, total_pages: 2 } }))
    vi.stubGlobal('fetch', fetchSpy)

    const result = await api.getOrganizationProjects('20', { studentId: 8 })

    expect(result.data?.map((project) => project.id)).toEqual(['41', '42'])
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/api/v1/organizations/20/projects?page=1&per_page=100&student_id=8')
    expect(String(fetchSpy.mock.calls[1][0])).toContain('/api/v1/organizations/20/projects?page=2&per_page=100&student_id=8')
  })

  it('propagates an error from a later classroom summary page', async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ projects: [summaryPayload(41)], pagination: { page: 1, total_pages: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ error: 'Page two unavailable' }, 503))
    vi.stubGlobal('fetch', fetchSpy)

    await expect(api.getOrganizationProjects('20', { studentId: 8 })).resolves.toEqual({
      data: null,
      error: 'Page two unavailable',
    })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
})

describe('an answer that comes after another account’s workspace opened', () => {
  const [first, second] = [{ id: 1, person: 'person_1' }, { id: 2, person: 'person_2' }]
  const own = { ...createProject('ruby', 'Loops'), files: [{ path: 'main.rb', language: 'ruby' as const, content: 'puts 42' }] }
  const store = (id: number) => localStorage.setItem(storageKey('hafa-code-projects-v2', id), JSON.stringify({ activeProjectId: own.id, projects: [own], confirmed: {} }))
  /** Lets everything that is not waiting for the network run. */
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 5) })
  const waitFor = (request: Promise<unknown>) => {
    const arrived = vi.fn()
    request.then(arrived, arrived)
    return arrived
  }
  let answer!: (response: Response) => void
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    localStorage.clear()
    setOpenWorkspace(first)
    setAuthTokenGetter(async () => 'token')
    fetchSpy = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve }))
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => setOpenWorkspace(null))

  it.each([
    ['the second student’s', () => setOpenWorkspace(second)],
    ['nobody’s', () => setOpenWorkspace(null)],
    ['the first student’s own, opened again', () => { setOpenWorkspace(second); setOpenWorkspace(first) }],
  ])('brings no project list to %s', async (_name, change) => {
    const arrived = waitFor(api.getProjects())
    await settle()
    change()
    answer(jsonResponse({ projects: [projectPayload(1)], pagination: { page: 1, total_pages: 3 } }))
    await settle()
    expect(arrived).not.toHaveBeenCalled()
    // The next page is not asked for under the other account.
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('settles only the stored copy of the account that saved', async () => {
    store(1)
    store(2)
    const arrived = waitFor(api.createProject(own))
    await settle()
    setOpenWorkspace(second)
    answer(jsonResponse({ project: { ...projectPayload(42), title: own.title, organization_id: null, files: [{ ...own.files[0], position: 0 }] } }, 201))
    await settle()
    expect(arrived).not.toHaveBeenCalled()
    // Its text is in the account to the letter, so nothing of it stays here.
    expect(readList(1)).toBeNull()
    expect(readList(2)?.projects.map(({ id }) => id)).toEqual([own.id])
  })

  it('leaves the text where it is when the save was refused', async () => {
    store(1)
    const cloudOwn = { ...own, id: '42', lockVersion: 0 }
    localStorage.setItem(storageKey('hafa-code-projects-v2', 1), JSON.stringify({ activeProjectId: '42', projects: [cloudOwn], confirmed: { 42: 'another text' } }))
    const before = { ...localStorage }
    const arrived = waitFor(api.updateProject(cloudOwn))
    await settle()
    setOpenWorkspace(second)
    answer(jsonResponse({ code: 'project_conflict', project: projectPayload(42) }, 409))
    await settle()
    expect(arrived).not.toHaveBeenCalled()
    expect({ ...localStorage }).toEqual(before)
  })

  it('tells nobody of a refusal that was still being read when the other workspace opened', async () => {
    const arrived = waitFor(api.createProject(own))
    await settle()
    let read!: (body: unknown) => void
    answer({ ok: false, status: 503, json: () => new Promise((resolve) => { read = resolve }) } as Response)
    await settle()
    setOpenWorkspace(second)
    read({ error: 'Busy' })
    await settle()
    // Whoever hears of it would try again, now under the second account.
    expect(arrived).not.toHaveBeenCalled()
  })

  it('never sends a save under the account that signed in while the token was fetched', async () => {
    let giveToken!: (token: string) => void
    setAuthTokenGetter(() => new Promise((resolve) => { giveToken = resolve }))
    const arrived = waitFor(api.createProject(own))
    setOpenWorkspace(second)
    giveToken('token of the second student')
    await settle()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(arrived).not.toHaveBeenCalled()
  })

  it('never sends a save when someone else is signed in and the workspace has not heard yet', async () => {
    setAuthTokenGetter(async () => undefined)
    waitFor(api.createProject(own))
    await settle()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('answers a request that nobody can sign yet, so that Share does not wait for good', async () => {
    setAuthTokenGetter(async () => undefined)
    const arrived = waitFor(api.createShare(own))
    await settle()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(arrived).toHaveBeenCalledWith(expect.objectContaining({ data: null, error: 'Still checking who is signed in. Try again in a moment.' }))
  })
})

describe('a request that changes a project', () => {
  const asks = () => [
    ['create', () => api.createProject(createProject('python'))],
    ['save', () => api.updateProject({ ...createProject('python'), id: '7' })],
    ['duplicate', () => api.duplicateProject('7', null)],
    ['archive', () => api.archiveProject('7')],
    ['restore', () => api.unarchiveProject('7')],
    ['restore a checkpoint of', () => api.restoreCheckpoint('7', '1')],
  ] as const

  it.each(asks())('always answers, also when the reply to %s cannot be read', async (_name, ask) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ project: { id: 7, files: null } }))
    expect(await ask()).toMatchObject({ data: null, error: expect.stringContaining("can't tell"), code: 'no_answer' })
  })

  const lost: Array<[string, () => Promise<Response>]> = [
    ['the connection drops', async () => { throw new TypeError('Failed to fetch') }],
    ['the reply breaks off', async () => new Response('{', { status: 200 })],
    ['the reply is a page', async () => new Response('<html></html>', { status: 200 })],
    ['the reply is empty', async () => new Response(null, { status: 204 })],
    ['the reply says nothing', async () => Response.json(null)],
    ...[502, 503, 504].map((status): [string, () => Promise<Response>] => [`something on the way answers ${status}`, async () => new Response('<html></html>', { status })]),
  ]
  it.each(lost.flatMap(([what, reply]) => asks().map(([name, ask]) => [name, what, reply, ask] as const)))('does not call %s failed when %s', async (_name, _what, reply, ask) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(reply)
    expect(await ask()).toMatchObject({ data: null, error: expect.stringContaining("can't tell"), code: 'no_answer' })
  })

  it('says what the server itself says, and what was never sent', async () => {
    const save = () => api.updateProject({ ...createProject('python'), id: '7' })
    const request = vi.spyOn(globalThis, 'fetch').mockReset().mockImplementation(async () => Response.json({ error: 'Not now', code: 'email_unconfirmed' }, { status: 503 }))
    expect(await save()).toMatchObject({ error: 'Not now', code: 'email_unconfirmed' })
    setAuthTokenGetter(async () => undefined)
    try {
      expect(await save()).toMatchObject({ error: 'Still checking who is signed in. Try again in a moment.', code: null })
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      setAuthTokenGetter(async () => null)
    }
  })

  it('does not call a checkpoint failed either, when its answer is lost', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new TypeError('Failed to fetch') })
    expect(await api.createCheckpoint('7', 'Before lunch')).toMatchObject({ data: null, error: expect.stringContaining("can't tell"), code: 'no_answer' })
  })

  it('also when a refusal cannot be read', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ code: 'project_conflict', project: { id: 7, files: null } }, { status: 409 }))
    expect(await api.updateProject({ ...createProject('python'), id: '7' })).toMatchObject({ data: null, error: expect.any(String), conflictProject: null })
  })

  it('waits for a new project as long as it takes, because asking twice would make two', async () => {
    vi.useFakeTimers()
    try {
      const request = vi.spyOn(globalThis, 'fetch').mockReset().mockImplementation(() => new Promise(() => {}))
      const answered = vi.fn()
      void api.createProject(createProject('python')).then(answered)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(answered).not.toHaveBeenCalled()
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(asks().slice(1))('gives up on %s after a minute without an answer, and does not call it unsaved', async (_name, ask) => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | null | undefined
      vi.spyOn(globalThis, 'fetch').mockImplementation((_url, options) => { signal = options?.signal; return new Promise(() => {}) })
      const answered = vi.fn()
      void ask().then(answered)
      await vi.advanceTimersByTimeAsync(59_000)
      expect(answered).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(answered).toHaveBeenCalledWith(expect.objectContaining({ data: null, code: 'no_answer', error: expect.stringContaining("can't tell") }))
      expect(signal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
