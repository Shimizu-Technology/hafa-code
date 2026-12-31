import { isCloudProjectId } from './cloudProjectId'
import { pendingCloudProjectIds } from './cloudSyncStorage'
import {
  PROJECT_LIBRARY_STORAGE_KEY,
  createConflictCopy,
  createProject,
  isStranded,
  normalizeProjectLibrary,
  sameProjectContent,
  strandedIds,
  type ProjectLibrary,
} from './projectStorage'
import type { SavedProject } from './projectTypes'
import { forgetRemoval, isRemoved, readRemovals, removalOf } from './removedProjects'

/**
 * One browser holds one project list, and every tab writes all of it. Signed out, a tab therefore
 * takes in what other tabs saved before it writes, and whenever one of them saves.
 *
 * The list is stored as it always was. These extra fields say who wrote it. Versions of the site
 * that don't know them ignore them, and leave them out when they save.
 */
interface StoredList extends ProjectLibrary {
  /** How many times each signed-out tab had written when this was saved. Only a tab that merges first sets it. */
  tabs?: Record<string, number>
  /** The account a signed-in tab saved for. Gone once a tab has seen that nobody is signed in. */
  account?: number | true
  /** Projects that signed-out tabs keep in the list but do not show until they are loaded again. */
  apart?: string[]
}

export interface SyncResult {
  library: ProjectLibrary
  /** Which project's text became which Conflict Copy. */
  copies: ReadonlyMap<string, string>
  /** Projects another tab deleted, or took into an account. */
  removed: readonly SavedProject[]
  /** Storage lacks something this tab still holds, because another tab wrote over it. */
  behind: boolean
  /** A save was tried and failed, so the next look at storage has to try again. */
  failed: boolean
  /** Whether storage now holds this library. */
  saved: boolean
}

const MOST_TABS = 20

function read(): { ok: boolean; raw: string | null } {
  try {
    return { ok: true, raw: localStorage.getItem(PROJECT_LIBRARY_STORAGE_KEY) }
  } catch {
    return { ok: false, raw: null }
  }
}

function parse(raw: string | null): StoredList | null {
  try {
    const list = JSON.parse(raw ?? 'null') as StoredList | null
    const library = normalizeProjectLibrary(list)
    if (!library || !list) return null
    return {
      ...library,
      tabs: list.tabs && typeof list.tabs === 'object' ? list.tabs : undefined,
      account: typeof list.account === 'number' || list.account === true ? list.account : undefined,
      apart: Array.isArray(list.apart) ? list.apart : undefined,
    }
  } catch {
    return null
  }
}

const isNewer = (a: SavedProject, b: SavedProject) => Date.parse(a.updatedAt) > Date.parse(b.updatedAt)

/**
 * The merged library with anything typed between the moment it was made and the moment it is shown.
 * `before` is the library that was merged, `current` the one with the newer letters.
 */
export function withTypedSince(next: ProjectLibrary, before: ProjectLibrary, current: ProjectLibrary, copies: ReadonlyMap<string, string>): ProjectLibrary {
  const was = new Map(before.projects.map((project) => [project.id, project]))
  const changed = new Map(current.projects.filter((project) => project !== was.get(project.id)).map((project) => [copies.get(project.id) ?? project.id, project]))
  const gone = new Set(before.projects.filter(({ id }) => !current.projects.some((project) => project.id === id)).map(({ id }) => id))
  const projects = next.projects.filter(({ id }) => !gone.has(id)).map((project) => {
    const typed = changed.get(project.id)
    changed.delete(project.id)
    if (!typed) return project
    return typed.id === project.id ? typed : { ...typed, id: project.id, title: project.title, visibility: project.visibility, owner: project.owner, createdAt: project.createdAt, lockVersion: undefined }
  })
  const active = current.activeProjectId === before.activeProjectId ? next.activeProjectId : copies.get(current.activeProjectId) ?? current.activeProjectId
  const all = [...changed.values(), ...projects]
  // This tab deleted one of two projects just as another tab's deletion of the other arrived.
  if (all.length === 0) all.push(createProject(before.projects[0].kind))
  return { activeProjectId: all.some(({ id }) => id === active) ? active : all[0].id, projects: all }
}

/** This tab's side of the shared list: what it last saw there, and which text is its own. */
/** Only the list may have said whose it is, and a guest's save takes that off. */
const withOwner = (project: SavedProject): SavedProject => strandedIds.has(project.id) && !project.owner ? { ...project, owner: { id: strandedIds.get(project.id)!, fullName: '' } } : project

export function createTabLibrary(tab: string = crypto.randomUUID()) {
  const start = read()
  const loaded = parse(start.raw)
  // Reading the list again costs time with every letter, so it is read only when its text has changed.
  let seen = start.raw
  let writes = 0
  let tabs = loaded?.tabs ?? {}
  let account = loaded?.account
  const apart = new Set(loaded?.apart)
  /** In storage, but not shown here. */
  let hidden: SavedProject[] = loaded?.projects.filter(isStranded) ?? []
  /** Cloud projects as this tab got them, before anything was typed in them here. */
  const untouched = new Map(loaded?.projects.filter(({ id }) => isCloudProjectId(id)).map((project) => [project.id, project]))
  /** Cloud projects this tab holds and did not change, as another tab has saved them since. Null when it took one off the list. */
  const savedSince = new Map<string, SavedProject | null>()
  /** Storage lacks something this tab holds. */
  let behind = false
  /** This tab has just seen that nobody is signed in, which the list may not say yet. */
  let sawSignOut = false
  /** Sign-in is still being checked, so nobody can say yet whose the cloud projects are. */
  let checking = false
  /** What the list says has to be judged again, though its text is the same. */
  let lookAgain = false
  const versions = () => new Map(loaded?.projects.map(({ id, updatedAt }) => [id, updatedAt]))
  /** The version of each project this tab got from storage. Any other version was typed here. */
  const taken = versions()
  /** The version of each project that storage last held. */
  const stored = versions()
  /** Every version this tab has seen, so that an old one coming back is not taken for news. Of a cloud project, only those it has shown. */
  const known = new Map(loaded?.projects.map(({ id, updatedAt }) => [id, new Set([updatedAt])]))

  const typedInCloud = ({ id, updatedAt }: SavedProject) => untouched.has(id) && untouched.get(id)!.updatedAt !== updatedAt

  const know = ({ id, updatedAt }: SavedProject, shown = false) => {
    stored.set(id, updatedAt)
    if (isCloudProjectId(id) && !shown) return
    const seenVersions = known.get(id)
    if (seenVersions) seenVersions.add(updatedAt)
    else known.set(id, new Set([updatedAt]))
  }

  const write = (list: StoredList, shown: ProjectLibrary) => {
    const raw = JSON.stringify(list)
    try {
      localStorage.setItem(PROJECT_LIBRARY_STORAGE_KEY, raw)
    } catch {
      return false
    }
    seen = raw
    behind = false
    const own = new Set(shown.projects)
    list.projects.forEach((project) => know(project, own.has(project)))
    return true
  }

  const writeAsGuest = (library: ProjectLibrary, extra: readonly SavedProject[]) => {
    const held = new Set(library.projects.map(({ id }) => id))
    const projects = [...library.projects.flatMap((project) => savedSince.has(project.id) ? savedSince.get(project.id) ?? [] : project), ...extra.filter(({ id }) => !held.has(id)).map(withOwner)]
    const others = Object.entries(tabs).filter(([name]) => name !== tab)
    const nextTabs = Object.fromEntries([...others.slice(1 - MOST_TABS), [tab, writes + 1]])
    const kept = projects.filter(({ id }) => apart.has(id)).map(({ id }) => id)
    const saved = write({
      activeProjectId: library.activeProjectId,
      projects,
      tabs: nextTabs,
      ...(account === undefined ? {} : { account }),
      ...(kept.length > 0 ? { apart: kept } : {}),
    }, library)
    if (saved) {
      sawSignOut = false
      writes += 1
      tabs = nextTabs
    }
    return saved
  }

  /** This tab's library plus what other tabs have done to the list. Changes nothing in storage but the deletion list. */
  const merge = (library: ProjectLibrary): Omit<SyncResult, 'saved' | 'failed'> => {
    const same = { library, copies: new Map<string, string>(), removed: [] }
    const now = read()
    const typedOnTop = savedSince.size > 0 && library.projects.some((project) => savedSince.has(project.id) && typedInCloud(project))
    if (!now.ok || (now.raw === seen && !lookAgain && !typedOnTop)) return { ...same, behind }
    lookAgain = false
    const removals = readRemovals()
    // With no list left, a project named in the deletion list still went into an account or was deleted.
    const list: StoredList | null = parse(now.raw) ?? (library.projects.some(({ id }) => removals[id]) ? { activeProjectId: '', projects: [] } : null)
    seen = now.raw
    // Someone cleared the browser's data. It stays cleared until this tab has something new to save.
    if (!list) {
      hidden = []
      behind = false
      return { ...same, behind }
    }

    // Did whoever saved this look at this tab's last save first?
    const merges = Boolean(list.tabs)
    const follows = merges && (list.tabs?.[tab] ?? 0) >= writes
    tabs = { ...tabs, ...list.tabs, ...(writes > 0 ? { [tab]: writes } : {}) }
    account = sawSignOut ? undefined : list.account
    list.apart?.forEach((id) => apart.add(id))
    const pending = pendingCloudProjectIds()
    const others = new Map(list.projects.filter((project) => !isRemoved(project, removals)).map((project) => [project.id, project]))
    const copies = new Map<string, string>()
    const removed: SavedProject[] = []
    savedSince.clear()
    behind = false

    const keep = (project: SavedProject) => {
      if (!isCloudProjectId(project.id)) behind = true
      return [project]
    }
    const take = (project: SavedProject) => {
      taken.set(project.id, project.updatedAt)
      return [project]
    }
    const projects = library.projects.flatMap((mine) => {
      const other = others.get(mine.id)
      others.delete(mine.id)
      const unsaved = stored.get(mine.id) !== mine.updatedAt
      const typedHere = unsaved || taken.get(mine.id) !== mine.updatedAt
      // Text typed in a cloud project is this tab's to keep, until someone who sees that very version deletes it.
      const deleted = Boolean(removalOf(mine, removals))
      const typed = typedInCloud(mine) && !deleted

      if (!other) {
        if (isCloudProjectId(mine.id)) {
          const someoneElses = typeof list.account === 'number' && mine.owner && mine.owner.id !== list.account
          if (typed && !someoneElses) {
            behind = true
            return [mine]
          }
          if (!someoneElses && !deleted && (!stored.has(mine.id) || !untouched.has(mine.id) || pending.has(mine.id))) return [mine]
          if (checking && !deleted) {
            if (!typed) savedSince.set(mine.id, null)
            return [mine]
          }
          untouched.delete(mine.id)
          removed.push(mine)
          return []
        }
        const removal = removals[mine.id]
        if (!removal) return keep(mine)
        // Text the tab that removed it had not seen stays.
        if (unsaved || (typedHere && !follows && mine.updatedAt !== removal.version)) {
          forgetRemoval(mine)
          return keep(mine)
        }
        removed.push(mine)
        return []
      }

      // As they always have, a signed-out tab's cloud projects stay as they were when it opened or signed out.
      if (isCloudProjectId(mine.id)) {
        const before = untouched.get(mine.id)
        if (other.updatedAt === mine.updatedAt || !before) return [mine]
        if (!typed) {
          savedSince.set(mine.id, other)
          return [before]
        }
        if (other.title === mine.title && sameProjectContent(other, mine)) {
          know(other, true)
          return [other]
        }
        if (known.get(mine.id)?.has(other.updatedAt)) {
          behind = true
          return [mine]
        }
        // Both changed it. The text from here gets a project of its own, which other open tabs do not show.
        const copy = createConflictCopy(mine)
        copies.set(mine.id, copy.id)
        apart.add(copy.id)
        savedSince.set(mine.id, other)
        behind = true
        return [copy, before]
      }
      if (other.updatedAt === mine.updatedAt) return [mine]
      if (known.get(mine.id)?.has(other.updatedAt)) return keep(mine)
      if (other.title === mine.title && sameProjectContent(other, mine)) return take(other)
      if (!merges && !isNewer(other, mine)) return keep(mine)
      if (unsaved || (typedHere && !follows)) {
        const copy = createConflictCopy(mine)
        copies.set(mine.id, copy.id)
        if (apart.has(mine.id)) apart.add(copy.id)
        behind = true
        return [copy, ...take(other)]
      }
      return follows || isNewer(other, mine) ? take(other) : keep(mine)
    })

    // What this tab has never shown. A signed-in tab's projects stay out of a signed-out one.
    const found: SavedProject[] = []
    hidden = []
    others.forEach((project) => {
      if (merges && !isCloudProjectId(project.id) && !apart.has(project.id)) found.push(...take(project))
      else {
        hidden.push(project)
        if (!isCloudProjectId(project.id)) apart.add(project.id)
      }
    })
    list.projects.forEach((project) => know(project))

    const changed = found.length > 0 || projects.length !== library.projects.length || projects.some((project, index) => project !== library.projects[index])
    if (!changed) return { ...same, behind }
    const all = [...found, ...projects]
    if (all.length === 0) all.push(createProject(removed[0].kind))
    const wanted = copies.get(library.activeProjectId) ?? library.activeProjectId
    const active = all.find(({ id }) => id === wanted) ?? all.find(({ archivedAt }) => !archivedAt) ?? all[0]
    return { library: { activeProjectId: active.id, projects: all }, copies, removed, behind }
  }

  return {
    merge,

    /**
     * Signed out, or `signInUnknown` while that is still being checked: takes in other tabs' work and, when
     * this tab has something new, saves everything.
     */
    sync(library: ProjectLibrary, hasNews: boolean, signInUnknown = false): SyncResult {
      checking = signInUnknown
      const result = merge(library)
      // The version this tab has just deleted leaves the list, also when another tab has saved it again meanwhile.
      const removals = hasNews && hidden.some(({ id }) => untouched.has(id)) ? readRemovals() : {}
      hidden = hidden.filter((project) => !untouched.has(project.id) || !removalOf(project, removals))
      // One that this tab lets go of starts afresh if a backup brings it back.
      if (hasNews) untouched.forEach((_, id) => { if (!result.library.projects.some((project) => project.id === id)) untouched.delete(id) })
      if (!hasNews && result.copies.size === 0) return { ...result, saved: !result.behind, failed: false }
      // Cloud projects this tab does not hold leave the list, as they always have: a tab opened next must not show
      // them. Only someone's own change here does that, not an answer to another tab.
      const extra = checking || !hasNews ? hidden : hidden.filter((project) => !isCloudProjectId(project.id) || isStranded(project))
      // An account keeps its own newer text. What a guest typed is nowhere else.
      if (hasNews && !checking && account !== undefined) savedSince.clear()
      const saved = writeAsGuest(result.library, extra)
      if (saved) hidden = extra
      return { ...result, saved, behind: !saved, failed: !saved }
    },

    /**
     * Puts back what a tab that does not merge has overwritten. It leaves the open project alone, takes
     * no cloud project out of the list, and adds or changes only one that was typed in here.
     */
    putBack(library: ProjectLibrary): SyncResult {
      const current = parse(read().raw)
      if (!current) return { library, copies: new Map(), removed: [], behind: false, saved: false, failed: false }
      const result = merge(library)
      const inStorage = new Map(current.projects.map(({ id, updatedAt }) => [id, updatedAt]))
      const projects = result.library.projects.filter((project) => !isCloudProjectId(project.id) || inStorage.has(project.id) || typedInCloud(project))
      if (projects.every(({ id, updatedAt }) => savedSince.has(id) || inStorage.get(id) === updatedAt)) return { ...result, behind: false, saved: true, failed: false }
      const saved = writeAsGuest({ activeProjectId: current.activeProjectId, projects }, hidden)
      return { ...result, saved, behind: !saved, failed: !saved }
    },

    /** Signed in: the cloud settles what tabs do, so the list is written as it is. */
    saveForAccount(library: ProjectLibrary, user: number | true) {
      account = user
      savedSince.clear()
      library.projects.forEach(({ id }) => { if (!isCloudProjectId(id)) apart.add(id) })
      const kept = library.projects.filter(({ id }) => apart.has(id)).map(({ id }) => id)
      return write({ ...library, account, ...(kept.length > 0 ? { apart: kept } : {}) }, library)
    },

    /** Nobody is signed in. If someone was, nothing this tab shows was typed in it as a guest. */
    signedOut(library: ProjectLibrary, wasSignedIn: boolean) {
      account = undefined
      sawSignOut = true
      checking = false
      lookAgain = true
      if (!wasSignedIn) return
      library.projects.forEach((project) => {
        taken.set(project.id, project.updatedAt)
        if (isCloudProjectId(project.id)) untouched.set(project.id, project)
      })
    },

    /** Something else in this tab wrote the list. */
    wroteElsewhere(library: ProjectLibrary) {
      seen = read().raw
      library.projects.forEach((project) => {
        know(project, true)
        if (isCloudProjectId(project.id) && !untouched.has(project.id)) untouched.set(project.id, project)
      })
    },
  }
}

export type TabLibrary = ReturnType<typeof createTabLibrary>
