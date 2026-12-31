import { fingerprint } from './accountLists'
import type { SavedProject } from './projectTypes'

/**
 * The texts of a project that this tab sent and heard nothing about. The account may have any of them. When it
 * turns out to have one, that is the learner's own earlier text, not another computer's. Kept for the tab, so a
 * reload does not forget it.
 */
const SENT_STORAGE_KEY = 'hafa-code-sent-v1'
const MOST_TEXTS = 20

const textOf = (project: SavedProject) => fingerprint({ ...project, archivedAt: null })

function read(): Record<string, string[]> {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(SENT_STORAGE_KEY) ?? '{}') as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string[]> : {}
  } catch {
    return {}
  }
}

function write(sent: Record<string, string[]>) {
  try {
    sessionStorage.setItem(SENT_STORAGE_KEY, JSON.stringify(sent))
  } catch {
    // Forgotten, the earlier text is taken for someone else's, and both are kept.
  }
}

export function noteSent(project: SavedProject) {
  const sent = read()
  write({ ...sent, [project.id]: [...new Set([...(sent[project.id] ?? []), textOf(project)])].slice(-MOST_TEXTS) })
}

/** Whether what the account has is what this tab sent for the project earlier. */
export function wasSent(projectId: string, inAccount: SavedProject) {
  return Boolean(read()[projectId]?.includes(textOf(inAccount)))
}

/** Whether an answer says what the account has. A 401, 429 or 500 does not. A 404 says that it has nothing. */
export const showsAccountText = (answer: { data: unknown; conflictProject: unknown; status: number }) =>
  Boolean(answer.data || answer.conflictProject) || answer.status === 404

/** It is known again what the account has. */
export function forgetSent(projectId: string) {
  const { [projectId]: known, ...others } = read()
  if (known) write(others)
}

/** The account leaves this tab. */
export function forgetAllSent() {
  try {
    sessionStorage.removeItem(SENT_STORAGE_KEY)
  } catch {
    // Nothing is kept.
  }
}
