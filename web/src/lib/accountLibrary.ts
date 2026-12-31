import { fingerprint, isLater, isUnused, readList, type AccountList } from './accountLists'
import { isCloudProjectId } from './cloudProjectId'
import { PROJECT_LIBRARY_STORAGE_KEY, createConflictCopy, type ProjectLibrary } from './projectStorage'
import type { SavedProject } from './projectTypes'
import { storageKey } from './workspaceAccount'

const textOf = ({ files }: SavedProject) => JSON.stringify(files.map(({ path, content }) => [path, content]))

/** How long another open tab gets to send its own letters before this one takes care of them. */
const OTHER_TAB_SENDS_MS = 10_000
/** In place of a confirmed text: this one is unsent, and the tab that typed it is gone. */
const LEFT_BEHIND = 'left behind'

/** This tab's side of one account's list, which other tabs of that account write too. */
export function createAccountLibrary(account: number) {
  const key = storageKey(PROJECT_LIBRARY_STORAGE_KEY, account)
  const start = readList(account)
  // What a closed tab left behind is this tab's to send now.
  let confirmed: Record<string, string> = Object.fromEntries(Object.entries(start?.confirmed ?? {}).map(([id, text]) => [id, text === LEFT_BEHIND ? '' : text]))
  /** The text of each project that this tab last read from storage or wrote there. */
  const seen = new Map(start?.projects.map((project) => [project.id, fingerprint(project)]))
  /** Text from an older version of the site that nobody can say was sent, as this tab found it. */
  const uncertain = new Map(start?.projects.filter(({ id }) => isCloudProjectId(id) && confirmed[id] === undefined).map((project) => [project.id, fingerprint(project)]))
  let raw: string | null = null
  let stored: AccountList | null = null

  /** What is stored now. Parsed again only when another tab has written. */
  const read = () => {
    const now = localStorage.getItem(key)
    if (now !== raw) {
      raw = now
      stored = readList(account)
    }
    return stored
  }

  /** Text typed over an uncertain one is unsent for certain, and stays so after a reload. */
  const sentText = (project: SavedProject): string | undefined => {
    if (confirmed[project.id] === undefined && uncertain.has(project.id) && uncertain.get(project.id) !== fingerprint(project)) confirmed = { ...confirmed, [project.id]: '' }
    return confirmed[project.id]
  }

  /**
   * Whether the text here is not in the account yet. A project moved here from an older version of the site
   * is taken for unsent while the account's own copy (`cloud`) has not been saved since, or when the text here
   * was changed after that save. An older one may have been sent, so it gives way.
   */
  const isUnsent = (project: SavedProject, cloud?: SavedProject) => {
    const text = fingerprint(project)
    if (cloud && fingerprint(cloud) === text) return false
    const sent = sentText(project)
    if (sent !== undefined || !isCloudProjectId(project.id)) return sent !== text
    return Boolean(cloud) && (cloud!.lockVersion === project.lockVersion || isLater(project, cloud!))
  }

  return {
    /** The account has exactly this text. */
    confirm(project: SavedProject) {
      confirmed = { ...confirmed, [project.id]: fingerprint(project) }
    },

    /** A save of this project is on its way. Until its answer is in, nobody can say which text the account has. */
    sending({ id }: SavedProject) {
      confirmed = { ...confirmed, [id]: '' }
    },

    isUnsent,

    /**
     * Saves this tab's list with its unsent marks, in one step. What another tab saved since stays: its
     * new projects, its text of a project that this tab did not change, and, as a Conflict Copy, unsent text
     * of one that both changed. `sending` means this browser is online and signed in, so an open tab sends its
     * own a moment after they are typed, and a copy would double them. A closed tab sends nothing.
     */
    save(library: ProjectLibrary, sending: boolean): { saved: boolean; copies: SavedProject[] } {
      const copies: SavedProject[] = []
      try {
        const now = read()
        const theirs = new Map(now?.projects.map((project) => [project.id, project]))
        const marks: Record<string, string> = {}
        const mark = (id: string, from: Record<string, string>) => { if (from[id] !== undefined) marks[id] = from[id] }
        const written = new Map<string, string>()
        const projects = library.projects.flatMap((shown) => {
          let mine = shown
          const other = theirs.get(mine.id)
          theirs.delete(mine.id)
          const text = fingerprint(mine)
          const last = seen.get(mine.id)
          const changedHere = text !== last
          // Another tab deleted it, or the account gave it a number there.
          if (now && !other && !changedHere) return []
          const otherText = other && fingerprint(other)
          // The account gave this text a newer version number there.
          if (other && otherText === text && (other.lockVersion ?? 0) > (mine.lockVersion ?? 0)) mine = other
          if (other && otherText !== last && otherText !== text) {
            if (!changedHere) {
              mark(mine.id, now!.confirmed)
              return [other]
            }
            const unsent = now!.confirmed[mine.id] !== otherText
            if (unsent && !(sending && now!.confirmed[mine.id] !== LEFT_BEHIND && Date.now() - Date.parse(other.updatedAt) < OTHER_TAB_SENDS_MS)) copies.push(createConflictCopy(other))
          }
          sentText(mine)
          mark(mine.id, otherText === text && now!.confirmed[mine.id] === text ? now!.confirmed : confirmed)
          written.set(mine.id, text)
          return [mine]
        })
        // Made in another tab, or changed there after this tab let go of it.
        const others = [...theirs.values()].filter((project) => seen.get(project.id) !== fingerprint(project))
        others.forEach(({ id }) => mark(id, now!.confirmed))
        const list: AccountList = { activeProjectId: library.activeProjectId, projects: [...copies, ...projects, ...others], confirmed: marks }
        const next = JSON.stringify(list)
        if (next !== raw) localStorage.setItem(key, next)
        raw = next
        stored = list
        written.forEach((text, id) => seen.set(id, text))
        copies.forEach((copy) => seen.set(copy.id, fingerprint(copy)))
        return { saved: true, copies }
      } catch {
        return { saved: false, copies: [] }
      }
    },

    /**
     * This tab goes away, or its account does. Its unsent text is marked as left behind. What another tab wrote
     * over goes back, as a Conflict Copy. A project that moved to the browser's list is a visitor's. No copy of it
     * stays here, whatever was typed since.
     */
    leave(library: ProjectLibrary) {
      try {
        const now = read()
        const here = new Set(now?.projects.map(textOf))
        const visitors = new Set(readList(null)?.projects.map(({ id }) => id).filter((id) => !isCloudProjectId(id)))
        const unsent = library.projects.filter((project) => isUnsent(project) && !isUnused(project, account))
        const copies = unsent.filter((project) => !here.has(textOf(project)) && !visitors.has(project.id)).map((project) => createConflictCopy(project))
        const projects = [...copies, ...(now?.projects ?? [])]
        const left = projects.filter((project) => copies.includes(project) || unsent.some((mine) => mine.id === project.id && fingerprint(mine) === fingerprint(project)))
        if (left.length === 0) return
        localStorage.setItem(key, JSON.stringify({ activeProjectId: projects[0].id, ...now, projects, confirmed: { ...now?.confirmed, ...Object.fromEntries(left.map(({ id }) => [id, LEFT_BEHIND])) } }))
      } catch {
        // The browser refuses, and nothing more can be done from here.
      }
    },
  }
}

export type AccountLibrary = ReturnType<typeof createAccountLibrary>
