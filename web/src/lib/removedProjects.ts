import type { SavedProject } from './projectTypes'

/**
 * Projects deleted for good in this browser, or saved to an account under a new ID. Without this note
 * another tab that still holds one would bring it back. It is an entry of its own, because a tab on an
 * older version of the site keeps only the fields it knows when it saves the project list.
 */
export const REMOVED_PROJECTS_STORAGE_KEY = 'hafa-code-removed-projects-v1'
const KEEP_MS = 30 * 24 * 60 * 60_000

interface Removal {
  at: string
  /** The version that was removed. */
  version: string
  /** The ID it has in the account now. */
  movedTo?: string
}

export type Removals = Record<string, Removal>

export function readRemovals(): Removals {
  try {
    const parsed = JSON.parse(localStorage.getItem(REMOVED_PROJECTS_STORAGE_KEY) ?? '{}') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed as Removals).filter(([, removal]) => typeof removal?.at === 'string' && typeof removal.version === 'string'))
  } catch {
    return {}
  }
}

function writeRemovals(removals: Removals) {
  const oldest = Date.now() - KEEP_MS
  const recent = Object.entries(removals).filter(([, { at }]) => Date.parse(at) > oldest)
  try {
    if (recent.length === 0) localStorage.removeItem(REMOVED_PROJECTS_STORAGE_KEY)
    else localStorage.setItem(REMOVED_PROJECTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(recent)))
  } catch {
    // Without the note another tab may bring the project back, which loses nothing.
  }
}

export function rememberRemoval({ id, updatedAt }: SavedProject, movedTo?: string) {
  // The computer's clock may have been set back since the last edit.
  const at = new Date(Math.max(Date.now(), Date.parse(updatedAt) || 0)).toISOString()
  writeRemovals({ ...readRemovals(), [id]: { at, version: updatedAt, ...(movedTo ? { movedTo } : {}) } })
}

/** The project is wanted again: someone edited or restored it. */
export function forgetRemoval(...ids: string[]) {
  const removals = readRemovals()
  if (!ids.some((id) => removals[id])) return
  writeRemovals(Object.fromEntries(Object.entries(removals).filter(([id]) => !ids.includes(id))))
}

/** Whether a stored copy is one that was removed, not one edited since. */
export function isRemoved({ id, updatedAt }: SavedProject, removals: Removals) {
  const removal = removals[id]
  return Boolean(removal) && updatedAt !== undefined && !(Date.parse(updatedAt) > Date.parse(removal.at))
}
