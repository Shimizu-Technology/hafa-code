import { beforeEach, describe, expect, test, vi } from 'vitest'
import { clearSentWork, fingerprint, moveProjects, projectsToOffer, readList, rememberOffer, settleLateSave, sortBrowserList } from './accountLists'
import { markProjectPendingCloudSync } from './cloudSyncStorage'
import { LESSON_LINKS_STORAGE_KEY } from './lessonLinks'
import { PRACTICE_PROGRESS_STORAGE_KEY } from './practiceProgress'
import { CHECKPOINT_STORAGE_KEY, PROJECT_LIBRARY_STORAGE_KEY, createLocalCheckpoint, createProject, loadProjectLibrary } from './projectStorage'
import { createTabLibrary } from './tabLibrary'
import type { SavedProject } from './projectTypes'

const FIRST = 91
const SECOND = 92
const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 1, minute)).toISOString()

const withText = (project: SavedProject, content: string, minute = 0): SavedProject => ({ ...project, updatedAt: at(minute), files: [{ ...project.files[0], content }] })
const local = (title: string, text = `text of ${title}`) => withText(createProject('python', title), text)
const cloud = (id: string, owner: number | null, text = `text of ${id}`, lockVersion = 3, minute = 0): SavedProject => ({
  ...withText(createProject('python', `Cloud ${id}`), text, minute), id, lockVersion, ...(owner === null ? {} : { owner: { id: owner, fullName: 'Someone' } }),
})

function store(owner: number | null, projects: SavedProject[], confirmed: SavedProject[] = [], more = {}) {
  localStorage.setItem(owner === null ? PROJECT_LIBRARY_STORAGE_KEY : `${PROJECT_LIBRARY_STORAGE_KEY}:${owner}`, JSON.stringify({
    activeProjectId: projects[0].id, projects, ...(owner === null ? {} : { confirmed: Object.fromEntries(confirmed.map((project) => [project.id, fingerprint(project)])) }), ...more,
  }))
}
const texts = (owner: number | null) => (readList(owner)?.projects ?? []).map(({ files }) => files[0].content).sort()
const everything = () => Object.fromEntries(Object.entries({ ...localStorage }))

/** The browser refuses the writes that `refuse` picks. */
function fullFor(refuse: (key: string, value: string) => boolean) {
  const setItem = Storage.prototype.setItem
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (refuse(key, value)) throw new DOMException('Full', 'QuotaExceededError')
    setItem.call(this, key, value)
  })
}

beforeEach(() => { vi.restoreAllMocks(); localStorage.clear() })

describe('moving projects into an account', () => {
  const [picked, left] = [local('Picked'), local('Left')]
  const checkpoint = createLocalCheckpoint(picked, 'Before lunch')
  beforeEach(() => {
    store(null, [picked, left])
    localStorage.setItem(CHECKPOINT_STORAGE_KEY, JSON.stringify({ [picked.id]: [checkpoint] }))
  })

  test('takes the picked ones and their checkpoints, and leaves the rest', () => {
    store(FIRST, [cloud('7', FIRST)])
    expect(moveProjects(null, FIRST, new Set([picked.id]))?.map(({ title }) => title)).toEqual(['Picked'])
    expect(texts(FIRST)).toEqual(['text of 7', 'text of Picked'])
    expect(texts(null)).toEqual(['text of Left'])
    expect(JSON.parse(localStorage.getItem(`${CHECKPOINT_STORAGE_KEY}:${FIRST}`)!)[picked.id][0].title).toBe('Before lunch')
    expect(localStorage.getItem(CHECKPOINT_STORAGE_KEY)).not.toContain('Before lunch')
  })

  test('tells what the account’s list holds now, when that had other unsent text under the same number', () => {
    store(FIRST, [{ ...picked, files: [{ ...picked.files[0], content: 'typed in the account' }] }])
    localStorage.setItem(PRACTICE_PROGRESS_STORAGE_KEY, JSON.stringify({ completedChallengeIds: [], projectChallenges: { [picked.id]: 'python-variables' } }))
    const lesson = { returnUrl: null, returnLabel: null, starterKey: 'lesson-1', updatedAt: at(0) }
    localStorage.setItem(LESSON_LINKS_STORAGE_KEY, JSON.stringify({ projects: { [picked.id]: lesson }, starters: { 'lesson-1': picked.id } }))
    const moved = moveProjects(null, FIRST, new Set([picked.id]))!
    expect(moved.map(({ title, files }) => [title, files[0].content])).toEqual([['Picked Conflict Copy', 'text of Picked']])
    // What belongs to it goes along under its new number, and the account's own project gets none of it.
    const stored = (key: string) => JSON.parse(localStorage.getItem(`${key}:${FIRST}`)!)
    expect(stored(CHECKPOINT_STORAGE_KEY)).toEqual({ [moved[0].id]: [expect.objectContaining({ title: 'Before lunch' })] })
    expect(stored(PRACTICE_PROGRESS_STORAGE_KEY).projectChallenges).toEqual({ [moved[0].id]: 'python-variables' })
    expect(stored(LESSON_LINKS_STORAGE_KEY)).toEqual({ projects: { [moved[0].id]: lesson }, starters: { 'lesson-1': moved[0].id } })
    expect(readList(FIRST)!.projects.find(({ id }) => id === moved[0].id)).toEqual(moved[0])
    expect(texts(FIRST)).toEqual(['text of Picked', 'typed in the account'])
  })

  test('writes the account’s list before it takes anything out of the browser’s', () => {
    const order: string[] = []
    fullFor((key) => { if (key.startsWith(PROJECT_LIBRARY_STORAGE_KEY)) order.push(key); return false })
    moveProjects(null, FIRST, new Set([picked.id]))
    expect(order).toEqual([`${PROJECT_LIBRARY_STORAGE_KEY}:${FIRST}`, PROJECT_LIBRARY_STORAGE_KEY])
  })

  test.each([['the project list', PROJECT_LIBRARY_STORAGE_KEY], ['the checkpoints', CHECKPOINT_STORAGE_KEY]])('changes nothing when there is no room for %s', (_name, refused) => {
    store(FIRST, [cloud('7', FIRST)])
    const before = everything()
    const full = fullFor((key) => key === `${refused}:${FIRST}`)
    expect(moveProjects(null, FIRST, new Set([picked.id]))).toBeNull()
    full.mockRestore()
    expect(everything()).toEqual(before)
  })

  test('cut short after the first write leaves two equal copies, and the next visit drops the browser’s', () => {
    // As when the page is gone: nothing at all is written to the browser's own keys any more.
    const cut = fullFor((key) => !key.endsWith(`:${FIRST}`))
    moveProjects(null, FIRST, new Set([picked.id]))
    cut.mockRestore()
    expect(texts(FIRST)).toEqual(['text of Picked'])
    expect(texts(null)).toEqual(['text of Left', 'text of Picked'])
    // Whoever sits here now is not asked about it. It is in an account.
    sortBrowserList()
    expect(texts(FIRST)).toEqual(['text of Picked'])
    expect(readList(null)!.projects.map(({ title }) => title)).toEqual(['Left'])
  })

  test('cut short, and changed since, keeps both texts', () => {
    const cut = fullFor((key) => key === PROJECT_LIBRARY_STORAGE_KEY)
    moveProjects(null, FIRST, new Set([picked.id]))
    cut.mockRestore()
    store(null, [withText(picked, 'typed since', 5), left])
    sortBrowserList()
    expect([...texts(FIRST), ...texts(null)].sort()).toEqual(['text of Left', 'text of Picked', 'typed since'])
  })
})

describe('the one list of older versions of the site', () => {
  test('is sorted by owner, and what has none stays with the browser', () => {
    store(null, [cloud('1', FIRST), cloud('2', SECOND), cloud('3', null), local('Nobody’s')])
    sortBrowserList()
    expect(texts(FIRST)).toEqual(['text of 1'])
    expect(texts(SECOND)).toEqual(['text of 2'])
    expect(texts(null)).toEqual(['text of 3', 'text of Nobody’s'])
  })

  test('keeps what it marked as unsent through a sign-out, and cannot say of the rest that it was sent', () => {
    const marked = cloud('1', FIRST, 'marked')
    store(null, [marked, cloud('2', FIRST, 'not marked')])
    markProjectPendingCloudSync('1', marked.updatedAt)
    sortBrowserList()
    // Neither is confirmed, so neither may be deleted. Only the first is unsent for certain.
    expect(clearSentWork(null, FIRST)).toBe(1)
    expect(texts(FIRST)).toEqual(['marked', 'not marked'])
  })

  test('stays when there is no room to sort it', () => {
    store(null, [cloud('1', FIRST), local('Nobody’s')])
    const before = everything()
    const full = fullFor((key) => key.endsWith(`:${FIRST}`))
    sortBrowserList()
    full.mockRestore()
    expect(everything()).toEqual(before)
  })

  test('shows nobody what could not be moved for want of room, and keeps it', () => {
    store(null, [cloud('7', FIRST), local('Nobody’s')])
    const full = fullFor((key) => key.endsWith(`:${FIRST}`))
    sortBrowserList()
    expect(loadProjectLibrary().projects.map(({ title }) => title)).toEqual(['Nobody’s'])
    const tab = createTabLibrary('a')
    const library = loadProjectLibrary()
    tab.sync({ ...library, projects: [withText(library.projects[0], 'typed', 5)] }, true)
    expect(texts(null)).toEqual(['text of 7', 'typed'])
    full.mockRestore()
    sortBrowserList()
    expect([texts(FIRST), texts(null)]).toEqual([['text of 7'], ['typed']])
  })

  test('still knows whose it is after a guest has saved, when only the list said so', () => {
    store(null, [cloud('7', null)], [], { account: FIRST })
    const full = fullFor((key) => key.endsWith(`:${FIRST}`))
    sortBrowserList()
    const library = loadProjectLibrary()
    expect(library.projects.map(({ title }) => title)).toEqual(['Ruby Playground'])
    const tab = createTabLibrary('a')
    tab.signedOut(library, false)
    const typed = { ...library, projects: [withText(library.projects[0], 'by a guest', 5)] }
    tab.sync(typed, true)
    // The next page has no room for it either.
    sortBrowserList()
    expect(loadProjectLibrary().projects.map(({ files }) => files[0].content)).toEqual(['by a guest'])
    createTabLibrary('b').sync({ ...typed, projects: [withText(typed.projects[0], 'by another guest', 6)] }, true)
    full.mockRestore()
    sortBrowserList()
    expect([texts(FIRST), texts(null)]).toEqual([['text of 7'], ['by another guest']])
  })

  test('keeps it also when it is all there is', () => {
    store(null, [cloud('7', FIRST)])
    const full = fullFor((key) => key.endsWith(`:${FIRST}`))
    sortBrowserList()
    const library = loadProjectLibrary()
    expect(library.projects.map(({ title }) => title)).toEqual(['Ruby Playground'])
    createTabLibrary('a').sync(library, true)
    expect(texts(null)).toContain('text of 7')
    full.mockRestore()
  })

  describe('saved again by a tab that still runs one', () => {
    test('brings back no older text', () => {
      store(FIRST, [cloud('1', FIRST, 'newest', 5, 30)], [cloud('1', FIRST, 'newest', 5, 30)])
      store(null, [cloud('1', FIRST, 'older', 3, 10), local('Nobody’s')])
      sortBrowserList()
      expect(texts(FIRST)).toEqual(['newest'])
      expect(texts(null)).toEqual(['text of Nobody’s'])
    })

    test.each([
      ['the version the account has', 5, ['typed there']],
      ['an older version', 3, ['newest', 'typed there']],
    ])('keeps what was typed there over %s', (_name, lockVersion, expected) => {
      store(FIRST, [cloud('1', FIRST, 'newest', 5, 30)], [cloud('1', FIRST, 'newest', 5, 30)])
      store(null, [cloud('1', FIRST, 'typed there', lockVersion, 40)])
      sortBrowserList()
      expect(texts(FIRST)).toEqual(expected)
      expect(texts(null)).toEqual([])
    })

    test('never replaces text that only this browser has', () => {
      store(FIRST, [cloud('1', FIRST, 'unsent here', 5, 30)], [cloud('1', FIRST, 'sent', 5, 20)])
      store(null, [cloud('1', FIRST, 'typed there', 5, 40)])
      sortBrowserList()
      expect(texts(FIRST)).toEqual(['typed there', 'unsent here'])
    })
  })
})

describe('signing out', () => {
  test('deletes only what the account confirmed to the letter', () => {
    const sent = cloud('1', FIRST, 'sent')
    const typed = cloud('2', FIRST, 'typed on')
    // The same version and the same time as the confirmed one. Only the text says that it is unsent.
    store(FIRST, [sent, typed, local('Never sent'), createProject('ruby')], [sent, cloud('2', FIRST, 'as sent')])
    expect(clearSentWork(null, FIRST)).toBe(2)
    expect(texts(FIRST)).toEqual(['text of Never sent', 'typed on'])
  })

  test('leaves the list of whoever is signed in alone', () => {
    const sent = cloud('1', FIRST, 'sent')
    store(FIRST, [sent], [sent])
    expect(clearSentWork(FIRST)).toBe(0)
    expect(texts(FIRST)).toEqual(['sent'])
  })
})

describe('a save that is answered after its workspace closed', () => {
  const sent = local('Loops', 'as sent')
  const saved = { ...sent, id: '42', owner: { id: FIRST, fullName: 'Someone' }, lockVersion: 0 }

  test('takes the stored copy out when it is the text that was sent', () => {
    store(FIRST, [sent])
    settleLateSave(FIRST, sent, saved, SECOND)
    expect(texts(FIRST)).toEqual([])
    expect(readList(SECOND)).toBeNull()
  })

  test('gives a text typed since the account’s number, so it does not become a second project, with its checkpoints', () => {
    store(FIRST, [withText(sent, 'typed since', 2)])
    localStorage.setItem(`${CHECKPOINT_STORAGE_KEY}:${FIRST}`, JSON.stringify({ [sent.id]: [createLocalCheckpoint(sent, 'Before lunch')] }))
    settleLateSave(FIRST, sent, saved, null)
    expect(readList(FIRST)?.projects.map(({ id, files }) => [id, files[0].content])).toEqual([['42', 'typed since']])
    expect(Object.keys(JSON.parse(localStorage.getItem(`${CHECKPOINT_STORAGE_KEY}:${FIRST}`)!))).toEqual(['42'])
  })

  test.each([
    ['typed on', withText(sent, 'typed since', 2), ['typed in the other tab', 'typed since']],
    ['left as sent', sent, ['typed in the other tab']],
  ])('keeps the other tab’s text when that one has it under its number already, and this one is %s', (_name, here, expected) => {
    store(FIRST, [here, withText(saved, 'typed in the other tab', 3)], [saved])
    settleLateSave(FIRST, sent, saved, null)
    expect(texts(FIRST)).toEqual(expected)
  })

  test('changes nothing when the account is open again, whose own workspace takes care of it', () => {
    store(FIRST, [sent])
    const before = everything()
    settleLateSave(FIRST, sent, saved, FIRST)
    expect(everything()).toEqual(before)
  })
})

test('an account is asked once about each project that was made with nobody signed in', () => {
  const [one, two] = [local('One'), local('Two')]
  store(null, [one, createProject('ruby'), cloud('9', null)])
  expect(projectsToOffer(FIRST).map(({ title }) => title)).toEqual(['One'])
  rememberOffer(FIRST, [one])
  store(null, [two, one])
  expect(projectsToOffer(FIRST).map(({ title }) => title)).toEqual(['Two'])
  expect(projectsToOffer(SECOND).map(({ title }) => title)).toEqual(['Two', 'One'])
})
