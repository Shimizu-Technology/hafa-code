import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createAccountLibrary } from './accountLibrary'
import { clearSentWork, fingerprint, moveProjects, readList, settleLateSave, sortBrowserList } from './accountLists'
import { markProjectPendingCloudSync } from './cloudSyncStorage'
import { PROJECT_LIBRARY_STORAGE_KEY, createConflictCopy, createProject, type ProjectLibrary } from './projectStorage'
import type { SavedProject } from './projectTypes'
import { mergeCloudAndLocalProjects } from './workspace'

const FIRST = 91
const SECOND = 92
const LIST = `${PROJECT_LIBRARY_STORAGE_KEY}:${FIRST}`
const minutes = (minute: number) => new Date(Date.UTC(2026, 11, 31, 1, minute)).toISOString()
const type = (project: SavedProject, content: string, updatedAt = new Date().toISOString()): SavedProject => ({ ...project, updatedAt, files: [{ ...project.files[0], content }] })
const cloud = (id: string, text: string, lockVersion = 3, updatedAt = minutes(0)): SavedProject => ({ ...type(createProject('python', `Cloud ${id}`), text, updatedAt), id, lockVersion, owner: { id: FIRST, fullName: 'Someone' } })
const list = (...projects: SavedProject[]): ProjectLibrary => ({ activeProjectId: projects[0].id, projects })
const texts = (library: ProjectLibrary | null) => (library?.projects ?? []).map(({ files }) => files[0].content).sort()

/** Stores the account's list as it is after everything was sent. */
function store(...projects: SavedProject[]) {
  localStorage.setItem(LIST, JSON.stringify({ ...list(...projects), confirmed: Object.fromEntries(projects.map((project) => [project.id, fingerprint(project)])) }))
}

beforeEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); localStorage.clear() })

test('one write holds the text and that it is unsent', () => {
  const project = cloud('1', 'as sent')
  store(project)
  const tab = createAccountLibrary(FIRST)
  const setItem = vi.spyOn(Storage.prototype, 'setItem')
  tab.save(list(type(project, 'typed')), false)
  expect(setItem).toHaveBeenCalledTimes(1)
  // Whatever happens to the page now, the next one knows.
  const next = createAccountLibrary(FIRST)
  expect(next.isUnsent(readList(FIRST)!.projects[0])).toBe(true)
  next.confirm(readList(FIRST)!.projects[0])
  expect(next.isUnsent(readList(FIRST)!.projects[0])).toBe(false)
})

test('text typed before the account’s projects have loaded stays when they arrive', () => {
  const project = cloud('1', 'as sent')
  store(project)
  const tab = createAccountLibrary(FIRST)
  const typed = type(project, 'typed while loading')
  tab.save(list(typed), false)
  const newer = cloud('1', 'from another computer', 4, minutes(5))
  expect(texts(mergeCloudAndLocalProjects([newer], list(typed), null, tab.isUnsent))).toEqual(['typed while loading'])
  // Nothing typed: the account's newer text shows.
  expect(texts(mergeCloudAndLocalProjects([newer], list(project), null, createAccountLibrary(FIRST).isUnsent))).toEqual(['from another computer'])
})

test('says so when there is no room, and has the text once there is', () => {
  const project = cloud('1', 'as sent')
  store(project)
  const tab = createAccountLibrary(FIRST)
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
  expect(tab.save(list(type(project, 'typed')), false).saved).toBe(false)
  full.mockRestore()
  expect(texts(readList(FIRST))).toEqual(['as sent'])
  expect(tab.save(list(type(project, 'typed')), false).saved).toBe(true)
  expect(texts(readList(FIRST))).toEqual(['typed'])
})

describe('a copy left by an older version of the site, which nobody can say was sent', () => {
  const old = cloud('1', 'the copy here', 3, minutes(10))
  beforeEach(() => {
    localStorage.setItem(PROJECT_LIBRARY_STORAGE_KEY, JSON.stringify(list(old)))
    sortBrowserList()
  })

  test.each([
    ['stays when the account has saved nothing since', cloud('1', 'in the account', 3, minutes(9)), 'the copy here'],
    ['stays when it was changed after the account’s newest save', cloud('1', 'in the account', 5, minutes(9)), 'the copy here'],
    ['gives way to a newer save of the account', cloud('1', 'in the account', 5, minutes(20)), 'in the account'],
  ])('%s', (_name, inAccount, expected) => {
    const tab = createAccountLibrary(FIRST)
    expect(texts(mergeCloudAndLocalProjects([inAccount], readList(FIRST)!, null, tab.isUnsent))).toEqual([expected])
  })

  test('is unsent for certain once something is typed over it', () => {
    createAccountLibrary(FIRST).save(list(type(old, 'typed over it', minutes(11))), false)
    const tab = createAccountLibrary(FIRST)
    expect(texts(mergeCloudAndLocalProjects([cloud('1', 'in the account', 5, minutes(20))], readList(FIRST)!, null, tab.isUnsent))).toEqual(['typed over it'])
  })
})

describe('two tabs of one account, online', () => {
  const one = cloud('1', 'one')
  beforeEach(() => store(one))

  test('typing in both within seconds makes no extra copy: each tab sends its own', () => {
    const [a, b] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    a.save(list(type(one, 'typed in a')), true)
    expect(b.save(list(type(one, 'typed in b')), true).copies).toEqual([])
    // Text that has waited longer is not being sent by anyone.
    a.save(list(type(one, 'left in a', new Date(Date.now() - 60_000).toISOString())), false)
    expect(b.save(list(type(one, 'typed on in b')), true).copies.map(({ files }) => files[0].content)).toEqual(['left in a'])
  })

  test('a tab that goes away before it could send puts its text back, unless it was sent or never touched', () => {
    const [a, b] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    const typed = list(type(one, 'typed in a'))
    a.save(typed, true)
    b.save(list(type(one, 'typed in b')), true)
    b.confirm(readList(FIRST)!.projects[0])
    b.save(list(type(one, 'typed in b')), true)
    // The other tab signs out first, and takes what was sent with it.
    clearSentWork(null, FIRST)
    a.leave(list(...typed.projects, createProject('python')))
    expect(texts(readList(FIRST))).toEqual(['typed in a'])
    a.leave(typed)
    expect(texts(readList(FIRST))).toEqual(['typed in a'])
  })

  test('an old copy in the browser’s list does not take the place of text that was typed since', () => {
    const [a, b] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    a.save(list(type(one, 'typed in a')), true)
    b.save(list(type(one, 'typed in b')), true)
    // An older version of the site, still open in another tab, saves its whole list again.
    localStorage.setItem(PROJECT_LIBRARY_STORAGE_KEY, JSON.stringify(list(one)))
    a.leave(list(type(one, 'typed in a')))
    expect(texts(readList(FIRST))).toEqual(['typed in a', 'typed in b'])
  })
})

test('text that was typed over stays as a copy, also when a visitor has a project of the same number, unless that one just went back to them', () => {
  const restored = createProject('python', 'From a backup')
  localStorage.setItem(PROJECT_LIBRARY_STORAGE_KEY, JSON.stringify(list(type(restored, 'the visitor’s'))))
  const left = (handedBack?: ReadonlySet<string>) => {
    store(restored)
    const [a, b] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    a.save(list(type(restored, 'typed in a')), true)
    b.save(list(type(restored, 'typed in b')), true)
    a.leave(list(type(restored, 'typed in a')), handedBack)
    return texts(readList(FIRST))
  }
  expect(left()).toEqual(['typed in a', 'typed in b'])
  expect(left(new Set([restored.id]))).toEqual(['typed in b'])
})

describe('two tabs of one account, one of them gone', () => {
  const one = cloud('1', 'one')
  beforeEach(() => store(one))

  test('text that a closed tab could not send gets its copy at once: nobody sends it any more', () => {
    const [a, b] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    const typed = list(type(one, 'typed in a'))
    a.save(typed, true)
    a.leave(typed)
    expect(b.save(list(type(one, 'typed in b')), true).copies.map(({ files }) => files[0].content)).toEqual(['typed in a'])
    expect(texts(readList(FIRST))).toEqual(['typed in a', 'typed in b'])
  })

  test('a tab that opens on that text sends it like its own', () => {
    const a = createAccountLibrary(FIRST)
    const typed = list(type(one, 'typed in a'))
    a.save(typed, true)
    a.leave(typed)
    const [next, other] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    expect(next.isUnsent(readList(FIRST)!.projects[0])).toBe(true)
    next.save(list(type(one, 'typed on')), true)
    expect(other.save(list(type(one, 'typed on there')), true).copies).toEqual([])
  })
})

test('text taken back while a save is on its way is unsent until the answer is in, also after a sign-out', () => {
  const [before, sent] = [cloud('1', 'as before'), type(cloud('1', ''), 'sent')]
  store(before)
  const tab = createAccountLibrary(FIRST)
  tab.save(list(sent), true)
  tab.sending(sent)
  const back = type(before, 'as before')
  tab.save(list(back), true)
  expect(tab.isUnsent(back)).toBe(true)
  clearSentWork(null, FIRST)
  expect(texts(readList(FIRST))).toEqual(['as before'])
  settleLateSave(FIRST, sent, { ...sent, lockVersion: 4 }, null)
  expect(texts(readList(FIRST))).toEqual(['as before'])
  expect(createAccountLibrary(FIRST).isUnsent(readList(FIRST)!.projects[0])).toBe(true)
  expect(readList(FIRST)!.projects[0].lockVersion).toBe(4)
})

describe('two tabs of one account, offline', () => {
  const [one, two] = [cloud('1', 'one'), cloud('2', 'two')]
  beforeEach(() => store(one, two))

  test('typing in different projects keeps both', () => {
    const [a, b] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    a.save(list(type(one, 'typed in a'), two), false)
    expect(b.save(list(one, type(two, 'typed in b')), false).copies).toEqual([])
    expect(texts(readList(FIRST))).toEqual(['typed in a', 'typed in b'])
    expect(readList(FIRST)!.projects.every((project) => createAccountLibrary(FIRST).isUnsent(project))).toBe(true)
  })

  test('typing in the same project keeps both, one as a Conflict Copy, and only one', () => {
    const [a, b] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    a.save(list(type(one, 'typed in a'), two), false)
    const { copies } = b.save(list(type(one, 'typed in b'), two), false)
    expect(copies.map(({ title }) => title)).toEqual(['Cloud 1 Conflict Copy'])
    expect(b.save(list(...copies, type(one, 'typed in b, and on'), two), false).copies).toEqual([])
    expect(texts(readList(FIRST))).toEqual(['two', 'typed in a', 'typed in b, and on'])
  })

  test('what one tab sent stays sent when the other saves', () => {
    const [a, b] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    const made = cloud('3', 'made and sent in a')
    a.confirm(made)
    a.save(list(one, two, made), false)
    b.save(list(type(one, 'typed in b'), two), false)
    const next = createAccountLibrary(FIRST)
    expect(readList(FIRST)!.projects.filter((project) => next.isUnsent(project)).map(({ id }) => id)).toEqual(['1'])
    expect(clearSentWork(null, FIRST)).toBe(1)
    expect(texts(readList(FIRST))).toEqual(['typed in b'])
  })

  test('a project made in one stays when the other saves, and one deleted there does not come back', () => {
    const [a, b] = [createAccountLibrary(FIRST), createAccountLibrary(FIRST)]
    a.save(list(one, type(createProject('ruby'), 'made in a')), false)
    b.save(list(type(one, 'typed in b'), two), false)
    expect(texts(readList(FIRST))).toEqual(['made in a', 'typed in b'])
  })
})

/**
 * Random games of two students in up to three tabs of one browser, with a server that answers late or not
 * at all. A tab hears of a sign-in or sign-out only some time after it happened, as with Clerk.
 */
describe('random games on a shared computer', () => {
  interface Text { by: number | null; over: string | null }
  interface Tab { person: number | null; library: ProjectLibrary; mine: ReturnType<typeof createAccountLibrary> | null; token: object; sending: Set<string>; loaded: 'no' | 'asked' | 'yes' }

  function play(seed: number) {
    let state = seed * 2654435761 % 2147483647 || 1
    const random = (below: number) => { state = state * 48271 % 2147483647; return state % below }
    const chance = (percent: number) => random(100) < percent
    let now = Date.UTC(2026, 11, 31)
    vi.setSystemTime(now)

    const typed = new Map<string, Text>()
    /** Texts that nobody has to keep: something was typed over them. */
    const replaced = new Set<string>()
    const server = new Map<number, Map<string, SavedProject>>([[FIRST, new Map()], [SECOND, new Map()]])
    const log: string[] = []
    let online = true
    let signedIn: number | null = null
    let nextId = 100
    let nextText = 0
    const answers: Array<() => void> = []
    const who = (person: number | null) => person === FIRST ? 'first' : person === SECOND ? 'second' : 'nobody'

    const openFor = (person: number | null): Tab => {
      sortBrowserList()
      const mine = person === null ? null : createAccountLibrary(person)
      const stored = readList(person)
      const library = stored?.projects.length ? { activeProjectId: stored.activeProjectId, projects: stored.projects } : list(createProject('python'))
      return { person, library, mine, token: {}, sending: new Set(), loaded: 'no' }
    }
    const save = (tab: Tab) => {
      if (tab.mine) {
        const { copies } = tab.mine.save(tab.library, online && signedIn === tab.person)
        tab.library = { ...tab.library, projects: [...copies, ...tab.library.projects] }
        return
      }
      // The browser's own list has rules and games of its own in tabLibrary.test.ts. One tab at a time writes it here.
      localStorage.setItem(PROJECT_LIBRARY_STORAGE_KEY, JSON.stringify(tab.library))
    }
    const tabs: Tab[] = [openFor(null)]
    save(tabs[0])

    /** What the page does when the sign-in service says who is there. */
    const hear = (index: number) => {
      const tab = tabs[index]
      if (tab.person === signedIn) return
      if (signedIn === null && tabs.some(({ person }) => person === null)) { tabs.splice(index, 1); if (tab.person !== null) clearSentWork(signedIn, tab.person); tab.mine?.leave(tab.library); return }
      const left = tab.person
      sortBrowserList()
      if (left !== null) clearSentWork(signedIn, left)
      tabs[index] = openFor(signedIn)
      // React closes the old workspace after it has opened the new one.
      tab.mine?.leave(tab.library)
      save(tabs[index])
    }
    const load = (tab: Tab) => {
      if (tab.person === null || !online || signedIn !== tab.person || tab.loaded !== 'no') return
      tab.loaded = 'asked'
      const [asked, token] = [tab.person, tab.token]
      const answer = [...server.get(asked)!.values()].map((project) => ({ ...project }))
      answers.push(() => {
        if (tab.token !== token || !tabs.includes(tab)) return
        tab.loaded = 'yes'
        tab.library = mergeCloudAndLocalProjects(answer, tab.library, null, tab.mine!.isUnsent)
        answer.forEach(tab.mine!.confirm)
        if (tab.library.projects.length === 0) tab.library = list(createProject('python'))
        save(tab)
      })
    }
    const send = (tab: Tab, sent: SavedProject) => {
      if (tab.person === null || !online || signedIn !== tab.person || tab.loaded !== 'yes' || !tab.mine!.isUnsent(sent) || !sent.files[0].content.startsWith('t') || tab.sending.has(sent.id)) return
      const [person, projects] = [tab.person, server.get(tab.person)!]
      const there = projects.get(sent.id)
      const owner = { id: person, fullName: who(person) }
      let saved: SavedProject | null = null
      let conflict: SavedProject | null = null
      if (!there) {
        const id = String(nextId += 1)
        saved = { ...sent, id, owner, lockVersion: 0, updatedAt: new Date().toISOString() }
        projects.set(id, saved)
      } else if (there.lockVersion !== sent.lockVersion) {
        if (fingerprint(there) === fingerprint(sent)) saved = there
        else conflict = there
      } else {
        saved = { ...sent, lockVersion: there.lockVersion! + 1, updatedAt: new Date().toISOString() }
        projects.set(sent.id, saved)
      }
      tab.mine!.sending(sent)
      // The network goes away before the answer arrives.
      if (chance(10)) return
      tab.sending.add(sent.id)
      answers.push(() => {
        tab.sending.delete(sent.id)
        if (!tabs.includes(tab) || tab.person !== person) {
          if (saved) settleLateSave(person, sent, saved, signedIn)
          return
        }
        const here = tab.library.projects.find(({ id }) => id === sent.id)
        if (!here) return
        const same = fingerprint(here) === fingerprint(sent)
        if (saved) {
          tab.mine!.confirm(saved)
          tab.library = { activeProjectId: tab.library.activeProjectId === sent.id ? saved.id : tab.library.activeProjectId, projects: tab.library.projects.map((project) => project === here ? same ? saved! : { ...here, id: saved!.id, owner, lockVersion: saved!.lockVersion } : project) }
        } else {
          tab.mine!.confirm(conflict!)
          tab.library = { ...tab.library, projects: [createConflictCopy(here), ...tab.library.projects.map((project) => project === here ? conflict! : project)] }
        }
        save(tab)
      })
    }

    const checkScreens = () => tabs.forEach((tab) => tab.library.projects.forEach(({ files }) => {
      const text = typed.get(files[0].content)
      if (text && text.by !== null && text.by !== tab.person) throw new Error(`${who(tab.person)} sees ${files[0].content} of ${who(text.by)}`)
    }))

    for (let step = 0; step < 60; step += 1) {
      now += 1_000 * (1 + random(20))
      vi.setSystemTime(now)
      const index = random(tabs.length)
      const tab = tabs[index]
      const what = random(14)
      if (what <= 3) {
        // Whoever sits here types in what the tab shows. A tab that has not heard yet still belongs to the one before.
        const project = tab.library.projects[random(tab.library.projects.length)]
        const text = `t${nextText += 1}`
        log.push(`${who(tab.person)} types ${text} over ${project.files[0].content.slice(0, 6)}`)
        typed.set(text, { by: tab.person, over: project.files[0].content })
        replaced.add(project.files[0].content)
        tab.library = { ...tab.library, projects: tab.library.projects.map((candidate) => candidate === project ? type(project, text) : candidate) }
        save(tab)
      } else if (what === 4) {
        signedIn = [null, FIRST, SECOND][random(3)]
        log.push(`${who(signedIn)} signs in`)
        if (tab.person !== null || signedIn !== null) hear(index)
      } else if (what === 5) hear(index)
      else if (what === 6) { online = !online; log.push(online ? 'online' : 'offline') }
      else if (what === 7) load(tab)
      else if (what === 8) tab.library.projects.forEach((project) => send(tab, project))
      else if (what === 9 && answers.length > 0) answers.splice(random(answers.length), 1)[0]()
      else if (what === 10) {
        // A reload, or another tab. It opens with the last person until it hears.
        const another = tabs.length < 3 && chance(50)
        if (!another) tab.mine?.leave(tab.library)
        const next = openFor(tab.person !== null && tab.person !== signedIn ? signedIn : tab.person)
        if (next.person === null && tabs.some(({ person }) => person === null)) { if (tab.person === null) { tabs[index] = next; save(next) } } else if (another) { tabs.push(next); save(next) } else { tabs[index] = next; save(next) }
        log.push(`${who(next.person)} opens a tab`)
      } else if (what === 11 && tab.person !== null && tab.person === signedIn) {
        const ids = new Set((readList(null)?.projects ?? []).filter(({ files }) => files[0].content.startsWith('t')).slice(0, 1).map(({ id }) => id))
        const guest = tabs.findIndex(({ person }) => person === null)
        if (guest >= 0) tabs.splice(guest, 1)
        const moved = moveProjects(null, tab.person, ids) ?? []
        moved.forEach(({ files }) => { typed.get(files[0].content)!.by = tab.person })
        // Its earlier texts went with it.
        tab.library = { ...tab.library, projects: [...moved, ...tab.library.projects.filter(({ id }) => !ids.has(id))] }
        save(tab)
        log.push(`${who(tab.person)} adds ${moved.length}`)
        if (!tabs.length) throw new Error('no tab')
      }
      else if (what === 12 && tabs.length > 1) {
        log.push(`${who(tab.person)} closes a tab`)
        tabs.splice(index, 1)
        tab.mine?.leave(tab.library)
      } else if (what === 13) {
        const project = tab.library.projects[random(tab.library.projects.length)]
        const text = project.files[0].content
        const over = typed.get(text)?.over
        if (over && typed.get(over)?.by === tab.person && typed.get(text)!.by === tab.person) {
          log.push(`${who(tab.person)} goes back from ${text} to ${over}`)
          replaced.add(text)
          // Back to what the account has right now is no edit, and a later one elsewhere may replace it.
          if (tab.person === null || server.get(tab.person)!.get(project.id)?.files[0].content !== over) replaced.delete(over)
          tab.library = { ...tab.library, projects: tab.library.projects.map((candidate) => candidate === project ? type(project, over) : candidate) }
          save(tab)
        }
      }
      checkScreens()
    }

    // Everybody has heard, everything is answered, and each student signs in once more.
    online = true
    while (answers.length) answers.shift()!()
    for (const person of [FIRST, SECOND, null]) {
      signedIn = person
      for (let index = tabs.length - 1; index >= 0; index -= 1) hear(index)
      tabs.forEach((tab) => tab.mine?.leave(tab.library))
      tabs.splice(0, tabs.length, openFor(person))
      save(tabs[0])
      for (let round = 0; round < 6; round += 1) {
        tabs.forEach(load)
        while (answers.length) answers.shift()!()
        tabs.forEach((tab) => tab.library.projects.forEach((project) => send(tab, project)))
        while (answers.length) answers.shift()!()
      }
      checkScreens()
    }

    const inAccount = (person: number) => [...server.get(person)!.values()].map(({ files }) => files[0].content)
    const kept = new Map<number | null, string[]>([[null, texts(readList(null))], [FIRST, inAccount(FIRST)], [SECOND, inAccount(SECOND)]])
    const story = () => `game ${seed}: ${log.join('; ')}`
    typed.forEach(({ by }, text) => {
      if (!replaced.has(text) && !kept.get(by)!.includes(text)) throw new Error(`${text} of ${who(by)} is lost. ${story()}`)
    })
    kept.forEach((held, person) => held.forEach((text) => {
      if (typed.has(text) && typed.get(text)!.by !== person) throw new Error(`${text} of ${who(typed.get(text)!.by)} is with ${who(person)}. ${story()}`)
    }))
    // Signed out, with everything sent, nothing of an account is left on this computer.
    for (const person of [FIRST, SECOND]) if (texts(readList(person)).some((text) => typed.has(text))) throw new Error(`${texts(readList(person))} left behind. ${story()}`)
    return typed.size
  }

  test('lose no text, show none to another person, and send none to another account', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let played = 0
    for (let seed = 1; seed <= 400; seed += 1) {
      localStorage.clear()
      played += play(seed)
    }
    expect(played).toBeGreaterThan(4_000)
  })
})

test('an older version’s mark that something is unsent survives the move', () => {
  const marked = cloud('1', 'marked', 3)
  localStorage.setItem(PROJECT_LIBRARY_STORAGE_KEY, JSON.stringify(list(marked)))
  markProjectPendingCloudSync('1', marked.updatedAt)
  sortBrowserList()
  expect(createAccountLibrary(FIRST).isUnsent(readList(FIRST)!.projects[0], cloud('1', 'in the account', 9, minutes(50)))).toBe(true)
})
