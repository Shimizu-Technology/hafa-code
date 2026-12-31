import { isCloudProjectId } from './cloudProjectId'
import type { SavedProject } from './projectTypes'
import { storageKey } from './workspaceAccount'

/**
 * Projects deleted for good in this browser, or saved to an account under a new ID. Without this note
 * another tab that still holds one would bring it back. It is an entry of its own, because a tab on an
 * older version of the site keeps only the fields it knows when it saves the project list.
 *
 * A cloud project taken out of this browser is noted by its version, not its ID. The note stops another tab
 * from putting back that text, and never hides the project from its owner.
 */
export const REMOVED_PROJECTS_STORAGE_KEY = 'hafa-code-removed-projects-v1'
const KEEP_MS = 30 * 24 * 60 * 60_000

interface Removal {
  /** When it was removed. Says only when the note can go. */
  at: string
  /** The version that was removed. A newer one, saved in another tab meanwhile, stays. */
  version: string
  /** The ID it has in the account now. */
  movedTo?: string
}

export type Removals = Record<string, Removal>

const noteFor = ({ id, updatedAt }: SavedProject) => isCloudProjectId(id) ? `${id}@${updatedAt}` : id

/** What is noted about this project, or about this version of a cloud project. */
export function removalOf(project: SavedProject, removals: Removals): Removal | undefined {
  return removals[noteFor(project)]
}

export function readRemovals(key = storageKey(REMOVED_PROJECTS_STORAGE_KEY)): Removals {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return Object.create(null) as Removals
    const oldest = Date.now() - KEEP_MS
    // Without a prototype, so that a project called "constructor" does not look deleted.
    return Object.assign(Object.create(null), Object.fromEntries(Object.entries(parsed as Removals).filter(([, removal]) => Date.parse(removal?.at) > oldest && typeof removal.version === 'string'))) as Removals
  } catch {
    return Object.create(null) as Removals
  }
}

function writeRemovals(removals: Removals, key = storageKey(REMOVED_PROJECTS_STORAGE_KEY)) {
  try {
    if (Object.keys(removals).length === 0) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(removals))
  } catch {
    // Without the note another tab may bring the project back, which loses nothing.
  }
}

export function rememberRemoval(project: SavedProject, movedTo?: string, key?: string) {
  writeRemovals({ ...readRemovals(key), [noteFor(project)]: { at: new Date().toISOString(), version: project.updatedAt, ...(movedTo ? { movedTo } : {}) } }, key)
}

/** The project is wanted again: someone edited or restored it. */
export function forgetRemoval(...projects: SavedProject[]) {
  const removals = readRemovals()
  const notes = projects.map(noteFor)
  if (!notes.some((note) => removals[note])) return
  writeRemovals(Object.fromEntries(Object.entries(removals).filter(([note]) => !notes.includes(note))))
}

/** Whether a stored copy is one that was removed, not one edited since. */
export function isRemoved({ id, updatedAt }: SavedProject, removals: Removals) {
  const removal = removals[id]
  return Boolean(removal) && updatedAt !== undefined && !(Date.parse(updatedAt) > Date.parse(removal.version))
}
