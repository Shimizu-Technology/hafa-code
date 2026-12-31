import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { PROJECT_LIBRARY_STORAGE_KEY as KEY, createProject, loadProjectLibrary, readStoredLibrary, type ProjectLibrary } from './projectStorage'
import type { SavedProject } from './projectTypes'
import { REMOVED_PROJECTS_STORAGE_KEY, forgetRemoval, readRemovals, rememberRemoval, removalOf } from './removedProjects'
import { createTabLibrary, withTypedSince } from './tabLibrary'
import { moveProjects } from './accountLists'
import { mergeWorkspaceLibraries } from './workspaceBackup'

// Edits and removals share this clock, which only the tests move, so the real date never matters.
vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2027-01-04T00:00:00Z') })
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms)
const now = () => {
  pass(1_000)
  return new Date().toISOString()
}
const project = (id: string, content = id): SavedProject => {
  const made = createProject('python', id)
  const at = now()
  return { ...made, id, createdAt: at, updatedAt: at, files: [{ ...made.files[0], content }] }
}
const starterText = createProject('python').files[0].content
const cloud = (id: string, owner: number, content = `cloud ${id}`): SavedProject => ({ ...project(id, content), owner: { id: owner, fullName: 'Test Student' } })
const list = (...projects: SavedProject[]): ProjectLibrary => ({ activeProjectId: projects[0].id, projects })
const edit = (library: ProjectLibrary, id: string, content: string): ProjectLibrary => ({
  ...library, projects: library.projects.map((item) => item.id === id ? { ...item, updatedAt: now(), files: [{ ...item.files[0], content }] } : item),
})
const texts = ({ projects }: ProjectLibrary) => projects.map(({ files }) => files[0].content).sort()
const store = (library: object) => localStorage.setItem(KEY, JSON.stringify(library))
const stored = () => JSON.parse(localStorage.getItem(KEY)!) as ProjectLibrary & { account?: number; apart?: string[] }
/** A version of the site without this logic writes its whole list and nothing else. */
const oldTab = () => {
  let library = loadProjectLibrary()
  return { get library() { return library }, set(next: ProjectLibrary) { library = next; store({ activeProjectId: next.activeProjectId, projects: next.projects }) } }
}

function openTab(name: string, account?: number, checking = false) {
  const own = createTabLibrary(name)
  let library = loadProjectLibrary()
  let writes = 0
  const counted = <T,>(act: () => T) => {
    const before = localStorage.getItem(KEY)
    const result = act()
    if (localStorage.getItem(KEY) !== before) writes += 1
    return result
  }
  const tab = {
    get library() { return library },
    get writes() { return writes },
    copies: 0,
    removed: [] as string[],
    set(next: ProjectLibrary) {
      library = next
      const user = account
      if (user !== undefined) return counted(() => own.saveForAccount(library, user))
      const result = counted(() => own.sync(library, true, checking))
      tab.take(result)
      return result.saved
    },
    take(result: ReturnType<typeof own.sync>) {
      library = result.library
      tab.copies += result.copies.size
      tab.removed.push(...result.removed.map(({ id }) => id))
    },
    /** What the page does after a `storage` event, and a second later if something was overwritten. */
    hear() {
      if (account !== undefined) return
      const result = counted(() => own.sync(library, false, checking))
      tab.take(result)
      if (result.behind) tab.take(counted(() => own.putBack(library)))
    },
    type(id: string, content: string) { return tab.set(edit(library, id, content)) },
    add(...added: SavedProject[]) { tab.set({ activeProjectId: added[0].id, projects: [...added, ...library.projects] }) },
    remove(id: string) {
      const target = library.projects.find((item) => item.id === id)!
      pass(1_000)
      rememberRemoval(target)
      const projects = library.projects.filter((item) => item !== target)
      tab.set({ activeProjectId: projects[0].id, projects })
    },
    /** Brings a backup back, as the page does: written in one go first, then saved as this tab's own. */
    restore(backup: ProjectLibrary) {
      pass(1_000)
      tab.take({ ...own.merge(library), saved: false, failed: false })
      library = mergeWorkspaceLibraries(library, backup, readRemovals(), readStoredLibrary())
      store(library)
      writes += 1
      forgetRemoval(...library.projects)
      own.wroteElsewhere(library)
      tab.set(library)
    },
    nobodySignedIn() {
      checking = false
      own.signedOut(library, false)
      tab.take(counted(() => own.sync(library, false)))
    },
    signOut() {
      account = undefined
      own.signedOut(library, true)
      tab.set(library)
    },
    moveToAccount(id: string, cloudId: string) {
      const target = library.projects.find((item) => item.id === id)!
      pass(1_000)
      rememberRemoval(target, cloudId)
      tab.set({ activeProjectId: cloudId, projects: library.projects.map((item) => item === target ? { ...item, id: cloudId, owner: { id: account!, fullName: 'Test Student' } } : item) })
    },
  }
  tab.set(library)
  return tab
}

beforeEach(() => localStorage.clear())
afterEach(() => vi.restoreAllMocks())

describe('two signed-out tabs', () => {
  test.each([['A saves last', true], ['B saves last', false]])('keep both new projects when %s', (_name, aLast) => {
    store(list(project('start')))
    const [a, b] = [openTab('a'), openTab('b')]
    const [first, second] = aLast ? [b, a] : [a, b]
    first.add(project('one'))
    second.add(project('two'))
    expect(texts(stored())).toEqual(['one', 'start', 'two'])
    first.hear()
    expect(texts(first.library)).toEqual(['one', 'start', 'two'])
    expect(first.library.activeProjectId).toBe('one')
  })

  test('pass the same project back and forth without a copy', () => {
    store(list(project('p')))
    const [a, b] = [openTab('a'), openTab('b')]
    a.type('p', 'one'); b.hear(); b.type('p', 'one two'); a.hear(); a.type('p', 'one two three'); b.hear()
    expect(texts(a.library)).toEqual(['one two three'])
    expect(texts(b.library)).toEqual(['one two three'])
    expect(a.copies + b.copies).toBe(0)
  })

  test('keep both texts, once, when both typed before hearing of the other', () => {
    store(list(project('p')))
    const [a, b] = [openTab('a'), openTab('b')]
    a.type('p', 'typed in a')
    b.type('p', 'typed in b')
    const before = a.writes + b.writes
    for (let round = 0; round < 5; round += 1) { a.hear(); b.hear() }
    expect(texts(stored())).toEqual(['typed in a', 'typed in b'])
    expect(texts(a.library)).toEqual(texts(stored()))
    expect(texts(b.library)).toEqual(texts(stored()))
    expect(a.copies + b.copies).toBe(1)
    expect(a.writes + b.writes - before).toBe(0)
  })

  test('keep both texts, once, when one overwrote the other because its look at storage was too old', () => {
    store(list(project('p')))
    const [a, b] = [openTab('a'), openTab('b')]
    const early = localStorage.getItem(KEY)!
    a.type('p', 'typed in a')
    // Browsers pass a save on to other tabs a moment later, so B can still see the old list.
    localStorage.setItem(KEY, early)
    b.type('p', 'typed in b')
    for (let round = 0; round < 5; round += 1) { a.hear(); b.hear() }
    expect(texts(stored())).toEqual(['typed in a', 'typed in b'])
    expect(texts(b.library)).toEqual(texts(a.library))
    expect(a.copies + b.copies).toBe(1)
    const { writes } = a
    for (let round = 0; round < 5; round += 1) { a.hear(); b.hear() }
    expect(a.writes).toBe(writes)
  })

  test('keep a deleted project deleted, also after a reload', () => {
    store(list(project('stays'), project('goes')))
    const [a, b] = [openTab('a'), openTab('b')]
    a.remove('goes')
    b.type('stays', 'still here')
    expect(b.removed).toEqual(['goes'])
    expect(texts(b.library)).toEqual(['still here'])
    expect(texts(loadProjectLibrary())).toEqual(['still here'])
  })

  test('keep a project that was edited where the deletion had not arrived', () => {
    store(list(project('stays'), project('edited')))
    const [a, b] = [openTab('a'), openTab('b')]
    a.remove('edited')
    b.type('edited', 'typed after')
    a.hear()
    expect(texts(a.library)).toEqual(['stays', 'typed after'])
    expect(readRemovals()).toEqual({})
  })

  test('let go of the only project when it went into an account, and do not bring it back', () => {
    store(list(project('mine')))
    const other = openTab('b')
    moveProjects(null, 91, new Set(['mine']))
    expect(localStorage.getItem(KEY)).toBeNull()
    other.hear()
    expect(other.removed).toEqual(['mine'])
    other.set(edit(other.library, other.library.activeProjectId, 'typed on'))
    expect(texts(stored())).toEqual(['typed on'])
    expect(stored().projects.some(({ id }) => id === 'mine')).toBe(false)
  })

  test('give a tab a starter when its only project was deleted elsewhere and nothing else may be shown', () => {
    store(list(project('goes'), cloud('7', 1)))
    const a = openTab('a')
    store({ ...list(project('new, from an old tab')), tabs: undefined })
    rememberRemoval(a.library.projects[0])
    a.hear()
    expect(a.library.projects).toHaveLength(1)
    expect(a.library.projects[0].title).toBe('Python Playground')
  })

  test('merge before trying a failed save again', () => {
    store(list(project('p')))
    const [a, b] = [openTab('a'), openTab('b')]
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
    expect(a.type('p', 'a, not saved')).toBe(false)
    full.mockRestore()
    b.type('p', 'b')
    a.type('p', 'a, not saved, more')
    expect(texts(stored())).toEqual(['a, not saved, more', 'b'])
  })

  test('make no copy of a version taken from storage that could not be written back', () => {
    store(list(project('p')))
    const [a, b] = [openTab('a'), openTab('b')]
    b.type('p', 'b')
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
    a.add(project('not saved'))
    full.mockRestore()
    b.type('p', 'b again')
    a.hear()
    expect(a.copies).toBe(0)
    expect(texts(a.library)).toEqual(['b again', 'not saved'])
  })

  test('take a change made after the clock was set back', () => {
    store(list(project('p')))
    const [a, b] = [openTab('a'), openTab('b')]
    pass(-3_600_000)
    b.type('p', 'an hour earlier')
    a.hear()
    pass(3_600_000)
    expect(texts(a.library)).toEqual(['an hour earlier'])
  })

  test.each([['stays open', true], ['is closed', false]])('keep text typed in a project that the other deletes before hearing of it, when the tab with the text %s', (_name, open) => {
    store(list(project('p'), project('q')))
    const [a, b] = [openTab('a'), openTab('b')]
    b.type('p', 'typed in b')
    a.remove('p')
    a.hear()
    a.type('q', 'typed in a')
    if (open) b.hear()
    for (const texted of [stored(), a.library, openTab('later').library, ...open ? [b.library] : []]) expect(texts(texted)).toEqual(['typed in a', 'typed in b'])
    // Once it has been seen, deleting it is meant.
    a.remove('p')
    if (open) b.hear()
    expect(texts(stored())).toEqual(['typed in a'])
    expect(texts(b.library)).toEqual(open ? ['typed in a'] : ['q', 'typed in b'])
  })

  test('leave cleared browser data cleared until there is something new to save', () => {
    store(list(project('p')))
    const a = openTab('a')
    localStorage.clear()
    a.hear()
    expect(localStorage.getItem(KEY)).toBeNull()
    a.type('p', 'new')
    expect(texts(stored())).toEqual(['new'])
  })

  test('read the list again only when its text changed', () => {
    store(list(project('p')))
    const a = openTab('a')
    const parse = vi.spyOn(JSON, 'parse')
    for (let letter = 0; letter < 20; letter += 1) a.type('p', `letter ${letter}`)
    expect(parse).not.toHaveBeenCalled()
  })
})

test.each([['nobody signed in', false], ['sign-in still being checked in some of them', true]])('any mix of typing, adding, deleting and restoring in three tabs settles, and loses no text, %s', (_name, checking) => {
  let seed = 7
  const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below
  for (let game = 0; game < 300; game += 1) {
    localStorage.clear()
    // The last one was left here after sign-out.
    store(list(project('p0'), project('p1'), cloud('73', 1)))
    const tabs = [openTab('a'), openTab('b', undefined, checking), openTab('c', undefined, checking)]
    const backups = [tabs[0].library]
    const lastTyped = new Set<string>()
    const deleted = new Set<string>()
    /** Text typed in the cloud project, and the tabs that may show it. */
    const cloudText = new Map<string, Set<unknown>>()
    /** What each tab has shown in each project, to type again. */
    const shownBefore = new Map<unknown, Map<string, string[]>>(tabs.map((tab) => [tab, new Map()]))
    const removedVersions = new Set<string>()
    const versionOf = ({ id, updatedAt }: SavedProject) => `${id} at ${updatedAt}`
    const hiddenOnce = new Set(['73'])
    let made = 2
    for (let step = 0; step < 25; step += 1) {
      const place = random(3)
      const tab = tabs[place]
      const target = tab.library.projects[random(tab.library.projects.length)]
      const act = random(16)
      if (act < 5 || act === 13 || act === 14) {
        const earlier = shownBefore.get(tab)!.get(target.id) ?? []
        const again = act > 12 && earlier.length > 0
        const text = again ? earlier[random(earlier.length)] : `game ${game} step ${step}`
        if (target.id === '73' && !again) cloudText.set(text, new Set([tab]))
        cloudText.get(text)?.add(tab)
        // In a local project it is local text, which other tabs may show.
        if (target.id !== '73') cloudText.delete(text)
        tab.type(target.id, text)
        // The text it already had, or the one the cloud project came with, is not new work.
        if (text !== target.files[0].content) {
          lastTyped.delete(target.files[0].content)
          if (text !== 'cloud 73') lastTyped.add(text)
          deleted.delete(text)
        }
      } else if (act === 5) tab.add(project(`p${made++}`))
      else if (act === 6 && tab.library.projects.length > 1) { deleted.add(target.files[0].content); removedVersions.add(versionOf(target)); tab.remove(target.id) }
      else if (act === 10) backups.push(tab.library)
      else if (act === 11) {
        tab.hear()
        const backup = backups[random(backups.length)]
        // What the backup replaces is gone on purpose, and what it holds may show here. It replaces no cloud project.
        const before = stored().projects.filter(({ id }) => id !== '73' && backup.projects.some((project) => project.id === id)).map(({ files }) => files[0].content)
        tab.restore(backup)
        before.filter((text) => !texts(tab.library).includes(text)).forEach((text) => deleted.add(text))
        // A cloud project it brings back can still leave the list, as any that a tab only shows.
        // A Conflict Copy it brings back is a local project like any other, which every tab shows.
        tab.library.projects.forEach((project) => removedVersions.delete(versionOf(project)))
        tab.library.projects.forEach(({ id, files: [{ content }] }) => {
          if (id !== '73') cloudText.delete(content)
          if (!cloudText.has(content)) deleted.delete(content)
          cloudText.get(content)?.add(tab)
        })
      } else if (act === 12 && checking && step > 12) tab.nobodySignedIn()
      else if (act === 15) {
        // A reload: the tab puts back what is missing as it closes, and opens with all that is stored.
        tab.hear()
        const opened = openTab(`tab ${step}`, undefined, checking && place > 0)
        opened.hear()
        // As on main: once the tab that typed in the cloud project is gone, a tab that does not hold it can take it off the list.
        opened.library.projects.forEach(({ id, files: [{ content }] }) => { if (id === '73') lastTyped.delete(content) })
        texts(opened.library).forEach((text) => cloudText.get(text)?.add(opened))
        shownBefore.set(opened, shownBefore.get(tab)!)
        tabs[place] = opened
      } else tab.hear()
      stored().apart?.forEach((id) => hiddenOnce.add(id))
      tabs.forEach((shown) => shown.library.projects.forEach(({ id, files: [{ content }] }) => {
        const all = shownBefore.get(shown)!
        if (!all.get(id)?.includes(content)) all.set(id, [...all.get(id) ?? [], content])
      }))
      tabs.forEach((shown) => texts(shown.library).forEach((text) => expect(cloudText.get(text)?.has(shown) ?? true).toBe(true)))
    }
    for (let round = 0; round < 6; round += 1) tabs.forEach((tab) => tab.hear())
    const writes = tabs.reduce((sum, tab) => sum + tab.writes, 0)
    const settled = localStorage.getItem(KEY)
    for (let round = 0; round < 3; round += 1) tabs.forEach((tab) => tab.hear())
    expect(tabs.reduce((sum, tab) => sum + tab.writes, 0)).toBe(writes)
    expect(localStorage.getItem(KEY)).toBe(settled)
    stored().apart?.forEach((id) => hiddenOnce.add(id))
    // A tab whose last project was deleted shows an empty starter, which is not saved until someone types in it.
    const shared = ({ projects }: ProjectLibrary) => texts({ activeProjectId: '', projects: projects.filter(({ id, files }) => !hiddenOnce.has(id) && files[0].content !== starterText) })
    tabs.forEach((tab) => expect(shared(tab.library)).toEqual(shared(stored())))
    lastTyped.forEach((text) => { if (!deleted.has(text)) expect(texts(stored())).toContain(text) })
    expect(stored().projects.map(versionOf).filter((version) => removedVersions.has(version))).toEqual([])
    expect(new Set(stored().projects.map(({ id }) => id)).size).toBe(stored().projects.length)
  }
})

describe('a cloud project left here after sign-out, shown in two tabs', () => {
  const untouchedCloud = cloud('73', 1)
  const start = (checking: boolean) => {
    store(list(untouchedCloud, project('p')))
    return [openTab('a'), openTab('b', undefined, checking)]
  }

  test.each([['hears of it', true], ['does not', false]])('keeps an edit made in one when the other learns that nobody is signed in and %s', (_name, hears) => {
    const [a, b] = start(true)
    a.type('73', 'typed in a')
    if (hears) b.hear()
    const { writes } = b
    b.nobodySignedIn()
    expect(b.writes).toBe(writes)
    b.type('p', 'typed in b')
    expect(texts(stored())).toEqual(['typed in a', 'typed in b'])
    expect(texts(b.library)).toEqual(['cloud 73', 'typed in b'])
  })

  test.each([['', false], [', also when it typed elsewhere first', true]])('stays deleted when a tab that was checking sign-in learns that nobody is signed in%s', (_name, types) => {
    const [a, b] = start(true)
    a.remove('73')
    b.hear()
    if (types) b.type('p', 'typed in b')
    expect(b.library.projects.map(({ id }) => id)).toEqual(['p'])
    b.nobodySignedIn()
    expect(stored().projects.map(({ id }) => id)).toEqual(['p'])
    expect(b.library.projects.map(({ id }) => id)).toEqual(['p'])
  })

  test.each([['nobody is signed in', false], ['the second still checks sign-in', true]])('keeps an edit whose tab was closed when the other types elsewhere, while %s', (_name, checking) => {
    const [a, b] = start(checking)
    a.type('73', 'typed in a')
    b.type('p', 'typed in b')
    expect(texts(stored())).toEqual(['typed in a', 'typed in b'])
  })

  test.each([
    ['nobody is signed in', false, true], ['nobody is signed in, unheard', false, false],
    ['the second still checks sign-in', true, true], ['the second still checks sign-in, unheard', true, false],
  ])('keeps both texts when both type in it, the second in one Conflict Copy, while %s', (_name, checking, hears) => {
    const [a, b] = start(checking)
    a.type('73', 'typed in a')
    if (hears) b.hear()
    expect(b.type('73', 'typed in b')).toBe(true)
    const copy = b.library.projects.find(({ files }) => files[0].content === 'typed in b')!
    expect(copy.title).toBe('73 Conflict Copy')
    b.type(copy.id, 'typed in b, and on')
    if (checking) b.nobodySignedIn()
    a.hear()
    b.hear()
    expect(b.copies).toBe(1)
    expect(texts(stored())).toEqual(['p', 'typed in a', 'typed in b, and on'])
    // Neither shows the text typed in the other one.
    expect(texts(a.library)).toEqual(['p', 'typed in a'])
    expect(texts(b.library)).toEqual(['cloud 73', 'p', 'typed in b, and on'])
    expect(texts(openTab('later').library)).toEqual(['p', 'typed in a', 'typed in b, and on'])
  })

  test.each([['the same text', 'cloud 73'], ['another text', 'typed in b']])('keeps both and settles when a tab opened later types %s over the first one’s edit', (_name, text) => {
    store(list(cloud('73', 1), project('p')))
    const a = openTab('a')
    a.type('73', 'typed in a')
    const b = openTab('b')
    b.type('73', text)
    for (let round = 0; round < 3; round += 1) { a.hear(); b.hear() }
    const writes = a.writes + b.writes
    for (let round = 0; round < 3; round += 1) { a.hear(); b.hear() }
    expect(a.writes + b.writes).toBe(writes)
    expect(a.copies + b.copies).toBe(1)
    expect(texts(stored())).toEqual(['p', 'typed in a', text].sort())
    expect(stored().projects.find(({ id }) => id === '73')!.files[0].content).toBe(text)
  })

  test.each([['nobody signed in', false], ['sign-in still being checked there', true]])('stays deleted when the version deleted is the one the other tab typed, %s', (_name, checking) => {
    store(list(cloud('73', 1), project('p')))
    const a = openTab('a', undefined, checking)
    a.type('73', 'typed in a')
    const b = openTab('b')
    b.remove('73')
    for (let round = 0; round < 3; round += 1) { a.hear(); b.hear() }
    a.type('p', 'typed elsewhere')
    if (checking) a.nobodySignedIn()
    b.hear()
    for (const library of [a.library, b.library, stored()]) expect(texts(library)).toEqual(['typed elsewhere'])
  })

  test('comes back when the tab that deleted it had not seen the last edit', () => {
    store(list(cloud('73', 1), project('p')))
    const a = openTab('a')
    a.type('73', 'typed in a')
    const b = openTab('b')
    a.type('73', 'typed on')
    b.remove('73')
    a.hear()
    expect(texts(stored())).toEqual(['p', 'typed on'])
  })

  test('stays deleted in a tab that checks sign-in and had not heard of the last save', () => {
    store(list(cloud('73', 1), project('p')))
    const [a, b] = [openTab('a', undefined, true), openTab('b', undefined, true)]
    a.type('73', 'typed in a')
    b.type('p', 'typed in b')
    a.remove('73')
    b.hear()
    expect(texts(stored())).toEqual(['typed in b'])
  })

  test('a copy of its Conflict Copy does not show in other open tabs either', () => {
    const [a, b] = start(false)
    a.type('73', 'typed in a')
    b.type('73', 'typed in b')
    const copy = b.library.projects.find(({ files }) => files[0].content === 'typed in b')!
    const later = openTab('later')
    later.type(copy.id, 'typed later')
    b.type(copy.id, 'typed in b, and on')
    for (const tab of [a, later, b]) tab.hear()
    expect(texts(stored())).toEqual(['p', 'typed in a', 'typed in b, and on', 'typed later'])
    expect(texts(a.library)).toEqual(['p', 'typed in a'])
  })

  test('is still in the list for its owner, who signs in after the version here was deleted', () => {
    const [a, b] = start(false)
    a.remove('73')
    b.hear()
    const owner = openTab('owner', 1)
    // The server sends the very version that was deleted from this browser.
    owner.set({ activeProjectId: '73', projects: [untouchedCloud, ...owner.library.projects] })
    for (let round = 0; round < 3; round += 1) { a.hear(); b.hear() }
    expect(texts(stored())).toEqual(['cloud 73', 'p'])
    expect(texts(openTab('later', 1).library)).toEqual(['cloud 73', 'p'])
  })

  test('settles when one tab deletes it and restores it from a backup, and the other has typed since', () => {
    const [a, b] = start(false)
    a.type('73', 'first')
    const backup = a.library
    b.remove('73')
    a.hear()
    a.type('73', 'second')
    b.hear()
    b.restore(backup)
    for (let round = 0; round < 3; round += 1) { a.hear(); b.hear() }
    const writes = a.writes + b.writes
    for (let round = 0; round < 3; round += 1) { a.hear(); b.hear() }
    expect(a.writes + b.writes).toBe(writes)
    expect(texts(stored())).toContain('second')
  })

  test('puts an edit back that an older version of the site wrote over, or that was deleted unseen', () => {
    const [a, b] = start(false)
    const old = oldTab()
    a.type('73', 'typed in a')
    old.set(edit(old.library, 'p', 'typed in the old tab'))
    a.hear()
    expect(texts(stored())).toEqual(['typed in a', 'typed in the old tab'])
    b.remove('73')
    a.hear()
    expect(texts(stored())).toEqual(['typed in a', 'typed in the old tab'])
    expect(texts(b.library)).not.toContain('typed in a')
  })
})

describe('a backup restored in one of two tabs', () => {
  test.each([['the restoring tab', true], ['the other tab', false]])('wins in both, when %s typed the text it replaces', (_name, own) => {
    store(list(project('p', 'version A')))
    const [a, b] = [openTab('a'), openTab('b')]
    const backup = a.library
    ;(own ? a : b).type('p', 'version B')
    a.hear()
    b.hear()
    a.restore(backup)
    b.hear()
    a.hear()
    const writes = a.writes + b.writes
    for (let round = 0; round < 3; round += 1) { b.hear(); a.hear() }
    expect(a.writes + b.writes).toBe(writes)
    for (const library of [a.library, b.library, stored()]) expect(texts(library)).toEqual(['version A'])
    b.type('p', 'version A, and on')
    expect(texts(openTab('later').library)).toEqual(['version A, and on'])
  })

  test('wins over newer text that is in the list but not shown in the restoring tab, and then settles', () => {
    store(list(project('p'), cloud('73', 1)))
    const [a, b] = [openTab('a'), openTab('b')]
    a.type('73', 'typed in a')
    b.type('73', 'typed in b')
    const copy = b.library.projects.find(({ files }) => files[0].content === 'typed in b')!
    const backup = b.library
    b.type(copy.id, 'typed in b later')
    a.restore(backup)
    for (let round = 0; round < 3; round += 1) { b.hear(); a.hear() }
    const writes = a.writes + b.writes
    for (let round = 0; round < 3; round += 1) { b.hear(); a.hear() }
    expect(a.writes + b.writes).toBe(writes)
    expect(texts(stored())).toEqual(['p', 'typed in a', 'typed in b'])
  })

  test('brings a deleted project back in both', () => {
    store(list(project('p'), project('q')))
    const [a, b] = [openTab('a'), openTab('b')]
    const backup = a.library
    a.type('p', 'typed later')
    b.hear()
    a.remove('p')
    // This one has not heard of the deletion when the backup comes back.
    a.restore(backup)
    b.hear()
    a.hear()
    for (const library of [a.library, b.library, stored()]) expect(texts(library)).toEqual(['p', 'q'])
  })
})

describe('a tab on an older version of the site', () => {
  test('gets back what it overwrote, without a copy and without taking over the open project', () => {
    store(list(project('old')))
    const old = oldTab()
    const a = openTab('a')
    a.add(project('new'))
    old.set(edit(old.library, 'old', 'typed in the old tab'))
    expect(texts(stored())).toEqual(['typed in the old tab'])
    a.hear()
    expect(texts(stored())).toEqual(['new', 'typed in the old tab'])
    expect(stored().activeProjectId).toBe('old')
    expect(a.copies).toBe(0)
    old.set(edit(old.library, 'old', 'typed more'))
    a.hear()
    expect(texts(stored())).toEqual(['new', 'typed more'])
  })

  test('does not bring an older text back', () => {
    store(list(project('p'), project('other')))
    const old = oldTab()
    const a = openTab('a')
    a.type('p', 'newest')
    old.set(edit(old.library, 'other', 'typed there'))
    a.hear()
    expect(texts(stored())).toEqual(['newest', 'typed there'])
    expect(a.copies).toBe(0)
  })

  test('typing in the same project leaves both texts, with one copy however long it goes on', () => {
    store(list(project('p')))
    const old = oldTab()
    const a = openTab('a')
    a.type('p', 'typed here')
    for (const text of ['t', 'th', 'the', 'ther', 'there']) { old.set(edit(old.library, 'p', text)); a.hear() }
    expect(texts(stored())).toEqual(['there', 'typed here'])
    expect(a.copies).toBe(1)
  })

  test('can write a deleted project back, which stays hidden and goes with the next save', () => {
    store(list(project('stays'), project('goes')))
    const old = oldTab()
    const a = openTab('a')
    a.remove('goes')
    old.set(edit(old.library, 'stays', 'typed there'))
    expect(texts(readStoredLibrary())).toEqual(['typed there'])
    a.hear()
    a.type('stays', 'typed here')
    expect(texts(stored())).toEqual(['typed here'])
  })

  test('reads the list this version writes', () => {
    store(list(project('p'), project('q')))
    openTab('a').type('p', 'new')
    const { activeProjectId, projects } = stored()
    expect(projects.map(({ id }) => id)).toEqual(['p', 'q'])
    expect(activeProjectId).toBe('p')
    expect(Object.keys(projects[0]).sort()).toEqual(Object.keys(readStoredLibrary().projects[0]).filter((key) => key !== 'lockVersion').sort())
  })
})

describe('a shared computer', () => {
  const guestThenAccount = () => {
    store(list(project('guest')))
    const guest = openTab('guest')
    const student = openTab('student', 1)
    student.set({ activeProjectId: '11', projects: [cloud('11', 1), ...student.library.projects] })
    student.add(project('not in the cloud yet'))
    return { guest, student }
  }

  test('a signed-out tab never shows what a signed-in tab holds', () => {
    const { guest } = guestThenAccount()
    guest.hear()
    expect(texts(guest.library)).toEqual(['guest'])
    guest.type('guest', 'typed as a guest')
    expect(texts(guest.library)).toEqual(['typed as a guest'])
    // As on main, its save takes the cloud project out of the list. What is nowhere else stays there.
    expect(texts(stored())).toEqual(['not in the cloud yet', 'typed as a guest'])
  })

  test.each([['the open tab saves last', true], ['the tab that signed out saves last', false]])('after signing out, when %s', (_name, guestLast) => {
    const { guest, student } = guestThenAccount()
    guest.hear()
    const typeAsGuest = () => guest.type('guest', 'next student')
    if (guestLast) { student.signOut(); guest.hear(); typeAsGuest() } else { typeAsGuest(); student.signOut(); guest.hear() }
    expect(guest.library.projects.map(({ id }) => id)).toEqual(['guest'])
    expect(stored().projects.some(({ id }) => id === '11')).toBe(false)
    expect(stored().account).toBeUndefined()
    // A tab opened later never hands them to the one that was open either.
    const later = openTab('later')
    later.type('guest', 'later')
    guest.hear()
    expect(guest.library.projects.map(({ id }) => id)).toEqual(['guest'])
  })

  test.each([['before', true], ['after', false]])('a tab still showing the first account drops it when another account saved %s it signed out', (_name, first) => {
    store(list(project('guest')))
    const a = openTab('a', 1)
    a.set({ activeProjectId: '11', projects: [cloud('11', 1), ...a.library.projects] })
    if (!first) a.signOut()
    const b = openTab('b', 2)
    b.set({ activeProjectId: '22', projects: [cloud('22', 2), project('guest')] })
    if (first) a.signOut(); else a.hear()
    expect(a.library.projects.map(({ id }) => id)).toEqual(['guest'])
    a.type('guest', 'typed')
    expect(stored().projects.map(({ id }) => id).sort()).not.toContain('11')
    b.signOut()
    a.hear()
    expect(a.library.projects.map(({ id }) => id)).toEqual(['guest'])
  })

  test('a cloud project this tab was signed out of stays, as on main, until another tab removes it', () => {
    const a = openTab('a', 1)
    a.set(list(cloud('11', 1), project('mine')))
    a.signOut()
    expect(a.library.projects.map(({ id }) => id)).toEqual(['11', 'mine'])
    const next = JSON.parse(localStorage.getItem(KEY)!) as ProjectLibrary
    store({ ...next, activeProjectId: 'mine', projects: next.projects.filter(({ id }) => id !== '11') })
    a.hear()
    a.type('mine', 'typed')
    expect(texts(stored())).toEqual(['typed'])
    expect(a.library.activeProjectId).toBe('mine')
  })

  test('while sign-in is checked, a tab takes in local work, answers no save, and neither shows nor drops a cloud project', () => {
    store(list(project('p'), cloud('11', 1)))
    const a = openTab('a')
    const slow = openTab('slow', undefined, true)
    a.hear()
    const { writes } = slow
    a.type('p', 'typed in a')
    slow.hear()
    expect(slow.writes).toBe(writes)
    expect(texts(slow.library)).toEqual(['cloud 11', 'typed in a'])
    // A signed-in tab saves its account's list, and this one knows neither whose it is nor who is here.
    const student = openTab('student', 1)
    student.set({ activeProjectId: '12', projects: [cloud('12', 1), project('p', 'typed by the student')] })
    slow.hear()
    expect(texts(slow.library)).toEqual(['cloud 11', 'typed by the student'])
    slow.add(project('new'))
    expect(texts(slow.library)).toEqual(['cloud 11', 'new', 'typed by the student'])
    // The student's save took 11 off the list, and this tab, which only shows it, does not put it back.
    expect(texts(stored())).toEqual(['cloud 12', 'new', 'typed by the student'])
  })

  test('a tab that was signed out of a cloud project keeps the text it had when its owner goes on elsewhere', () => {
    const first = openTab('first', 1)
    first.set(list(cloud('73', 1, 'old private text'), project('mine')))
    first.signOut()
    const guest = openTab('guest')
    expect(texts(guest.library)).toEqual(['mine', 'old private text'])
    const owner = openTab('owner', 1)
    owner.set({ ...owner.library, projects: [cloud('73', 1, 'new private text'), ...owner.library.projects.slice(1)] })
    guest.hear()
    expect(texts(guest.library)).toEqual(['mine', 'old private text'])
    guest.type('mine', 'typed')
    expect(texts(guest.library)).toEqual(['old private text', 'typed'])
    expect(guest.copies).toBe(0)
  })

  test.each([['puts back what was written over', false], ['still checks sign-in', true]])('the owner’s newer text stays in the list when a tab with an older copy %s', (_name, checking) => {
    store(list(cloud('73', 1, 'old private text'), project('mine')))
    const tab = openTab('tab', undefined, checking)
    tab.type('mine', 'typed')
    const owner = openTab('owner', 1)
    owner.set({ activeProjectId: '73', projects: [cloud('73', 1, 'new private text'), project('theirs')] })
    tab.hear()
    if (checking) tab.type('mine', 'typed on')
    expect(texts(stored())).toEqual(['new private text', 'theirs', checking ? 'typed on' : 'typed'])
    expect(texts(tab.library)).toEqual(['old private text', checking ? 'typed on' : 'typed'])
    // It was the owner's save, so this tab lets go of the project when the list does.
    if (checking) return
    const other = openTab('other')
    other.set({ activeProjectId: 'theirs', projects: other.library.projects.filter(({ id }) => id !== '73') })
    tab.hear()
    expect(texts(tab.library)).not.toContain('old private text')
  })

  test('a project saved to an account leaves the other tab and does not come back twice', () => {
    store(list(project('p'), project('q')))
    const guest = openTab('guest')
    const student = openTab('student', 1)
    student.moveToAccount('p', '31')
    guest.hear()
    expect(guest.library.projects.map(({ id }) => id)).toEqual(['q'])
    guest.type('q', 'typed')
    expect(stored().projects.map(({ id }) => id).sort()).toEqual(['q'])
  })

  test('text typed in the other tab stays when its project moves to an account', () => {
    store(list(project('p'), project('q')))
    const guest = openTab('guest')
    const student = openTab('student', 1)
    guest.type('p', 'typed as a guest')
    student.moveToAccount('p', '31')
    guest.hear()
    expect(texts(guest.library)).toEqual(['q', 'typed as a guest'])
    expect(texts(stored())).toEqual(['p', 'q', 'typed as a guest'])
  })

  test('a guest edit that a signed-in tab wrote over goes to one copy', () => {
    store(list(project('p')))
    const guest = openTab('guest')
    const student = openTab('student', 1)
    guest.type('p', 'typed as a guest')
    for (const text of ['s', 'st', 'stu']) { student.type('p', text); guest.hear() }
    expect(guest.copies).toBe(1)
    expect(texts(guest.library)).toEqual(['stu', 'typed as a guest'])
  })
})

describe('removed projects', () => {
  test('are remembered for 30 days', () => {
    const goes = project('goes')
    rememberRemoval(goes)
    const removals = JSON.parse(localStorage.getItem(REMOVED_PROJECTS_STORAGE_KEY)!) as Record<string, { at: string }>
    removals.goes.at = new Date(Date.now() - 31 * 86_400_000).toISOString()
    localStorage.setItem(REMOVED_PROJECTS_STORAGE_KEY, JSON.stringify(removals))
    const later = project('later')
    rememberRemoval(later)
    expect(Object.keys(readRemovals())).toEqual(['later'])
    forgetRemoval(later)
    expect(localStorage.getItem(REMOVED_PROJECTS_STORAGE_KEY)).toBeNull()
  })

  test('are remembered for 30 days, also when nothing else is deleted afterwards', () => {
    const goes = project('goes')
    rememberRemoval(goes)
    pass(29 * 86_400_000)
    expect(Object.keys(readRemovals())).toEqual(['goes'])
    pass(2 * 86_400_000)
    expect(Object.keys(readRemovals())).toEqual([])
    localStorage.setItem(REMOVED_PROJECTS_STORAGE_KEY, JSON.stringify({ goes: { at: 'no date', version: goes.updatedAt } }))
    expect(Object.keys(readRemovals())).toEqual([])
  })

  test.each(['constructor', 'toString', '__proto__'])('do not include a project called %s that nobody deleted', (id) => {
    store(list(project(id), project('p')))
    expect(texts(readStoredLibrary())).toEqual([id, 'p'].sort())
    expect(removalOf(project(id), readRemovals())).toBeUndefined()
  })

  test('hide no version of a cloud project from its owner, only name the one that was deleted', () => {
    const seen = cloud('73', 1)
    const edited = { ...seen, updatedAt: now() }
    rememberRemoval(seen)
    expect(removalOf(seen, readRemovals())).toBeTruthy()
    expect(removalOf(edited, readRemovals())).toBeUndefined()
    store(list(seen, project('p')))
    expect(texts(loadProjectLibrary())).toEqual(['cloud 73', 'p'])
    expect(texts(readStoredLibrary())).toEqual(['cloud 73', 'p'])
    forgetRemoval(seen)
    expect(localStorage.getItem(REMOVED_PROJECTS_STORAGE_KEY)).toBeNull()
  })

  test('a broken note removes nothing', () => {
    store(list(project('p')))
    localStorage.setItem(REMOVED_PROJECTS_STORAGE_KEY, '{"p":3,"q":')
    expect(texts(loadProjectLibrary())).toEqual(['p'])
  })
})

test('letters typed while a merge was on its way are kept, also in a project that became a copy', () => {
  const before = list(project('p'), project('q'))
  const copy = { ...before.projects[0], id: 'copy', title: 'p Conflict Copy' }
  const next = { activeProjectId: 'copy', projects: [project('found'), copy, project('p', 'theirs'), before.projects[1]] }
  const current = edit(edit(before, 'p', 'p and a letter'), 'q', 'q and a letter')
  const shown = withTypedSince(next, before, { ...current, projects: [project('new'), ...current.projects] }, new Map([['p', 'copy']]))
  expect(texts(shown)).toEqual(['found', 'new', 'p and a letter', 'q and a letter', 'theirs'])
  expect(shown.projects.find(({ id }) => id === 'copy')?.title).toBe('p Conflict Copy')
  expect(shown.activeProjectId).toBe('copy')
})

test('a starter opens when both projects go in the same moment, each deleted in another tab', () => {
  const before = list(project('p'), project('q'))
  const [p, q] = before.projects
  const shown = withTypedSince({ activeProjectId: 'p', projects: [p] }, before, { activeProjectId: 'q', projects: [q] }, new Map())
  expect(shown.projects).toHaveLength(1)
  expect(shown.projects[0].kind).toBe('python')
  expect(shown.activeProjectId).toBe(shown.projects[0].id)
})
