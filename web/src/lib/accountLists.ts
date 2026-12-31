import { isCloudProjectId } from './cloudProjectId'
import { pendingCloudProjectIds } from './cloudSyncStorage'
import { isUntouchedStarter } from './frontPage'
import { LESSON_LINKS_STORAGE_KEY, lessonLinksForProjects, mergeLessonLinks, normalizeLessonLinks, replaceLessonProjectId } from './lessonLinks'
import { PRACTICE_PROGRESS_STORAGE_KEY, normalizePracticeProgress } from './practiceProgress'
import {
  CHECKPOINT_STORAGE_KEY,
  PROJECT_LIBRARY_STORAGE_KEY,
  createConflictCopy,
  mayHaveCheckpoints,
  normalizeCheckpointLibrary,
  normalizeProjectLibrary,
  strandedIds,
  type ProjectLibrary,
} from './projectStorage'
import type { SavedProject } from './projectTypes'
import { REMOVED_PROJECTS_STORAGE_KEY, isRemoved, readRemovals, rememberRemoval } from './removedProjects'
import { storageKey } from './workspaceAccount'
import { mergeCheckpointLibraries, mergePracticeProgress } from './workspaceBackup'

/** An account's list in this browser, or the browser's own (null). */
type Owner = number | null

export interface AccountList extends ProjectLibrary {
  /**
   * For each project, the fingerprint of the text the account last confirmed. It is stored in the same
   * step as the text, so a project whose text has another fingerprint is known to be unsent, whatever
   * happens to the page. A project moved here from an older version of the site has none until its owner's
   * projects have loaded: nobody can say if it was sent.
   */
  confirmed: Record<string, string>
}

const fingerprints = new WeakMap<SavedProject, string>()

/** Tells one text of a project from another, including its title, file names and settings. */
export function fingerprint(project: SavedProject) {
  const known = fingerprints.get(project)
  if (known) return known
  const text = JSON.stringify([project.title, project.kind, project.visibility, project.organizationId ?? null, project.entryPath, Boolean(project.archivedAt), project.files.map(({ path, content }) => [path, content])])
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    a = Math.imul(a ^ code, 2654435761)
    b = Math.imul(b ^ code, 1597334677)
  }
  const made = `${text.length}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`
  fingerprints.set(project, made)
  return made
}

/** Whether two versions differ at most in being archived. */
export const sameText = (one: SavedProject, other: SavedProject) => fingerprint({ ...one, archivedAt: other.archivedAt }) === fingerprint(other)

function readJson(key: string, owner: Owner): unknown {
  try {
    return JSON.parse(localStorage.getItem(storageKey(key, owner)) ?? 'null')
  } catch {
    return null
  }
}

/** Throws when the browser refuses. */
function write(key: string, owner: Owner, value: unknown) {
  localStorage.setItem(storageKey(key, owner), JSON.stringify(value))
}

/** The fields of the browser's own list that this file does not know are kept. */
export function readList(owner: Owner): AccountList | null {
  const stored = readJson(PROJECT_LIBRARY_STORAGE_KEY, owner) as AccountList | null
  const library = normalizeProjectLibrary(stored)
  return library && { ...stored, ...library, confirmed: Object.assign(Object.create(null), stored?.confirmed) as Record<string, string> }
}

function writeList(owner: Owner, list: AccountList) {
  if (list.projects.length === 0) {
    localStorage.removeItem(storageKey(PROJECT_LIBRARY_STORAGE_KEY, owner))
    return
  }
  const activeProjectId = list.projects.some(({ id }) => id === list.activeProjectId) ? list.activeProjectId : list.projects[0].id
  write(PROJECT_LIBRARY_STORAGE_KEY, owner, { ...list, activeProjectId, ...(owner === null ? { confirmed: undefined } : {}) })
}

const withRecords = (owner: Owner) => ({
  checkpoints: normalizeCheckpointLibrary(readJson(CHECKPOINT_STORAGE_KEY, owner)),
  practice: normalizePracticeProgress(readJson(PRACTICE_PROGRESS_STORAGE_KEY, owner) as Parameters<typeof normalizePracticeProgress>[0]),
  links: normalizeLessonLinks(readJson(LESSON_LINKS_STORAGE_KEY, owner)),
})

function writeRecords(owner: Owner, { checkpoints, practice, links }: ReturnType<typeof withRecords>) {
  write(CHECKPOINT_STORAGE_KEY, owner, checkpoints)
  write(PRACTICE_PROGRESS_STORAGE_KEY, owner, practice)
  write(LESSON_LINKS_STORAGE_KEY, owner, links)
}

const only = <T,>(records: Record<string, T>, keep: (id: string) => boolean) => Object.fromEntries(Object.entries(records).filter(([id]) => keep(id)))

/**
 * The first was changed after the second was saved. Between a copy here and a newer version from the account
 * that can only be typing: what came from the account has the time of its own, older version.
 */
export const isLater = (project: SavedProject, than: SavedProject) => Date.parse(project.updatedAt) > Date.parse(than.updatedAt)

/** Adds a project to a list. `unsent` means the list it comes from says so. Text only this browser has is never replaced. */
function withProject(list: AccountList, project: SavedProject, unsent: boolean): AccountList {
  const { id } = project
  const here = list.projects.find((candidate) => candidate.id === id)
  if (!here) return { ...list, projects: [...list.projects, project], confirmed: unsent && isCloudProjectId(id) ? { ...list.confirmed, [id]: '' } : list.confirmed }
  const text = fingerprint(project)
  if (text === fingerprint(here) || text === list.confirmed[id]) return list
  // An older version of the site, still open in another tab, saves its whole list again. Its other projects are old copies.
  if (!unsent && isCloudProjectId(id) && !isLater(project, here)) return list
  if (list.confirmed[id] === fingerprint(here) && (project.lockVersion ?? 0) >= (here.lockVersion ?? 0)) return { ...list, projects: list.projects.map((candidate) => candidate === here ? project : candidate) }
  return { ...list, projects: [...list.projects, createConflictCopy(project)] }
}

/**
 * Moves projects and what belongs to them from one list to another. The new list is written first, and the
 * old one gives them up only after that. If the page goes away in between, both hold them, and the next
 * visit drops the copy in the browser's list. Returns them as the new list holds them, or null, with everything where it was, when storage refuses.
 */
export function moveProjects(from: Owner, to: Owner, ids: ReadonlySet<string>, unsent: ReadonlySet<string> = new Set()): SavedProject[] | null {
  const source = readList(from)
  const moving = source?.projects.filter(({ id }) => ids.has(id)) ?? []
  if (!source || moving.length === 0) return []
  let moved: SavedProject[]
  const records = withRecords(from)
  const before = [CHECKPOINT_STORAGE_KEY, PRACTICE_PROGRESS_STORAGE_KEY, LESSON_LINKS_STORAGE_KEY].map((key) => storageKey(key, to)).map((key) => [key, localStorage.getItem(key)] as const)
  try {
    let target: AccountList = readList(to) ?? { activeProjectId: '', projects: [], confirmed: {} }
    moved = moving.map((project) => {
      const { projects } = target
      target = withProject(target, project, unsent.has(project.id))
      return target.projects.find((candidate) => !projects.includes(candidate)) ?? projects.find(({ id }) => id === project.id)!
    })
    const there = withRecords(to)
    // What belongs to a project follows it to the number it has there.
    const numbers = new Map(moving.map(({ id }, index) => [id, moved[index].id]))
    const renumbered = <T,>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).filter(([id]) => numbers.has(id)).map(([id, record]) => [numbers.get(id)!, record]))
    const links = [...numbers].reduce((all, [id, number]) => replaceLessonProjectId(all, id, number), lessonLinksForProjects(records.links, ids))
    writeRecords(to, {
      checkpoints: mergeCheckpointLibraries(there.checkpoints, renumbered(records.checkpoints)),
      practice: mergePracticeProgress(there.practice, {
        // Which exercises were done here was never kept by person.
        completedChallengeIds: from === null ? records.practice.completedChallengeIds : [],
        projectChallenges: renumbered(records.practice.projectChallenges),
      }),
      links: mergeLessonLinks(there.links, links, target.projects.map(({ id }) => id)),
    })
    writeList(to, ids.has(source.activeProjectId) ? { ...target, activeProjectId: source.activeProjectId } : target)
  } catch {
    before.forEach(([key, value]) => {
      try {
        if (value === null) localStorage.removeItem(key)
        else localStorage.setItem(key, value)
      } catch {
        // What stays behind belongs to projects that are still in the other list.
      }
    })
    return null
  }
  dropFrom(from, moving, records)
  return moved
}

function dropFrom(owner: Owner, projects: readonly SavedProject[], records = withRecords(owner)) {
  const ids = new Set(projects.map(({ id }) => id))
  const left = (id: string) => !ids.has(id)
  const list = readList(owner)
  if (!list) return
  projects.forEach((project) => rememberRemoval(project, project.id, storageKey(REMOVED_PROJECTS_STORAGE_KEY, owner)))
  try {
    writeList(owner, { ...list, projects: list.projects.filter(({ id }) => left(id)) })
    writeRecords(owner, {
      checkpoints: only(records.checkpoints, left),
      practice: { ...records.practice, projectChallenges: only(records.practice.projectChallenges, left) },
      links: { projects: only(records.links.projects, left), starters: Object.fromEntries(Object.entries(records.links.starters).filter(([, id]) => left(id))) },
    })
  } catch {
    // The next visit tries again.
  }
}

function accountsHere() {
  const prefix = `${PROJECT_LIBRARY_STORAGE_KEY}:`
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(prefix)).map((key) => Number(key.slice(prefix.length))).filter(Number.isInteger)
  } catch {
    return []
  }
}

/**
 * Takes out of the browser's own list what belongs to an account. Older versions of the site kept everything
 * in that one list, and a tab that still runs one goes on doing so, so this runs on every visit.
 */
export function sortBrowserList() {
  const found = readList(null)
  if (!found) return
  const removals = readRemovals(REMOVED_PROJECTS_STORAGE_KEY)
  const list = { ...found, projects: found.projects.filter((project) => !isRemoved(project, removals)) }
  if (list.projects.length < found.projects.length) {
    try {
      writeList(null, list)
    } catch {
      // No page shows them, and the next visit tries again.
    }
  }
  const account = (list as { account?: unknown }).account
  const unsent = pendingCloudProjectIds()
  const byOwner = new Map<number, Set<string>>()
  list.projects.filter(({ id }) => isCloudProjectId(id)).forEach(({ id, owner }) => {
    const whose = owner?.id ?? (typeof account === 'number' ? account : null)
    if (whose !== null) byOwner.set(whose, (byOwner.get(whose) ?? new Set()).add(id))
  })
  strandedIds.clear()
  byOwner.forEach((ids, owner) => { if (!moveProjects(null, owner, ids, unsent)) ids.forEach((id) => strandedIds.set(id, owner)) })
  // A move that was cut short left two equal copies.
  accountsHere().forEach((owner) => {
    const there = new Map(readList(owner)?.projects.map((project) => [project.id, fingerprint(project)]))
    const twice = readList(null)?.projects.filter((project) => there.get(project.id) === fingerprint(project)) ?? []
    if (twice.length > 0) dropFrom(null, twice)
  })
}

/** The one account an older version of the site was used with here, if that is certain enough to open its list while sign-in is checked. */
export function accountOfOlderList(): number | null {
  const list = readList(null)
  const account = (list as { account?: unknown } | null)?.account
  if (typeof account === 'number') return account
  const owners = new Set(list?.projects.filter(({ id, owner }) => isCloudProjectId(id) && owner).map(({ owner }) => owner!.id))
  return owners.size === 1 ? [...owners][0] : null
}

/** Unsent for certain. A project from an older version of the site may have been sent. */
const isUnsent = (list: AccountList, project: SavedProject) => !isCloudProjectId(project.id) || (list.confirmed[project.id] !== undefined && list.confirmed[project.id] !== fingerprint(project))

export const isUnused = (project: SavedProject, owner: Owner) => isUntouchedStarter(project, (id) => mayHaveCheckpoints(id, storageKey(CHECKPOINT_STORAGE_KEY, owner)))

/**
 * Everyone but this account is signed out. What their accounts have confirmed to the letter leaves this
 * browser. The rest waits, unseen, for the same account to sign in here. Returns how many projects of
 * `leaving` wait like that.
 */
export function clearSentWork(signedIn: Owner, leaving: Owner = null): number {
  let waiting = 0
  accountsHere().filter((owner) => owner !== signedIn).forEach((owner) => {
    const list = readList(owner)
    if (!list) return
    const kept = list.projects.filter((project) => list.confirmed[project.id] !== fingerprint(project) && !isUnused(project, owner))
    if (owner === leaving) waiting = kept.filter((project) => isUnsent(list, project)).length
    if (kept.length === list.projects.length) return
    try {
      writeList(owner, { ...list, projects: kept })
    } catch {
      // It stays hidden, and the next visit tries again.
    }
  })
  return waiting
}

/** A save was answered after its account's workspace had closed. Only that account's stored copy learns of it. */
export function settleLateSave(owner: number, sent: SavedProject, saved: SavedProject, signedIn: Owner) {
  const list = readList(owner)
  if (!list || owner === signedIn) return
  // Another tab may have it under its number already. Then what was typed under the old one stays a project of its own.
  const there = saved.id !== sent.id && list.projects.some(({ id }) => id === saved.id)
  if (there && list.projects.some((project) => project.id === sent.id && fingerprint(project) !== fingerprint(sent))) return
  const projects = list.projects.filter(({ id }) => !there || id !== sent.id)
    .map((project) => project.id !== sent.id ? project : fingerprint(project) === fingerprint(sent) ? saved : { ...project, id: saved.id, owner: saved.owner, lockVersion: saved.lockVersion })
  const records = withRecords(owner)
  const { [sent.id]: checkpoints, ...others } = records.checkpoints
  const { [sent.id]: challenge, ...challenges } = records.practice.projectChallenges
  try {
    if (saved.id !== sent.id) {
      writeRecords(owner, {
        checkpoints: checkpoints ? mergeCheckpointLibraries(others, { [saved.id]: checkpoints }) : others,
        practice: { ...records.practice, projectChallenges: challenge ? { ...challenges, [saved.id]: challenge } : challenges },
        links: replaceLessonProjectId(records.links, sent.id, saved.id),
      })
    }
    writeList(owner, { ...list, projects, confirmed: there ? list.confirmed : { ...list.confirmed, [saved.id]: fingerprint(saved) } })
  } catch {
    return
  }
  clearSentWork(signedIn)
}

const ASKED_STORAGE_KEY = 'hafa-code-asked-projects-v1'

/** Projects made here with nobody signed in that this account has not been asked about. */
export function projectsToOffer(account: number): SavedProject[] {
  const asked = readJson(ASKED_STORAGE_KEY, account)
  const known = new Set(Array.isArray(asked) ? asked : [])
  return readList(null)?.projects.filter((project) => !isCloudProjectId(project.id) && !known.has(project.id) && !isUnused(project, null)) ?? []
}

export function rememberOffer(account: number, projects: readonly SavedProject[]) {
  const asked = readJson(ASKED_STORAGE_KEY, account)
  try {
    write(ASKED_STORAGE_KEY, account, [...new Set([...(Array.isArray(asked) ? asked : []), ...projects.map(({ id }) => id)])].slice(-500))
  } catch {
    // They are offered again next time.
  }
}
