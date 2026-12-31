import { createProject, mayHaveCheckpoints, readStoredLibrary, sameProjectContent, type ProjectLibrary } from './projectStorage'
import type { SavedProject } from './projectTypes'
import type { InitialWorkspace } from './workspace'

const FRONT_PAGE_KEY = 'hafa-code-front-page'

/**
 * Whether the bare address opens on the front page. Only a browser that has never held a project
 * starts there. Loading the page saves an untouched starter project, so a small note in storage
 * keeps the front page there for that same visitor until they go into the editor. Browsers that
 * already have work never have the note, and any project, lesson, share, language or invitation
 * link opens the workspace.
 */
export function frontPageOnArrival(initial: InitialWorkspace): boolean {
  try {
    if (initial.firstVisit) {
      localStorage.setItem(FRONT_PAGE_KEY, '1')
      return true
    }
    const waiting = localStorage.getItem(FRONT_PAGE_KEY) !== null
    if (waiting && !initial.arrivedByLink && initial.library.projects.length === 1 && isUntouchedStarter(initial.library.projects[0])) return true
    if (waiting) localStorage.removeItem(FRONT_PAGE_KEY)
  } catch {
    // Storage is blocked: the visit itself decides.
    return initial.firstVisit
  }
  return false
}

export function forgetFrontPage() {
  try {
    localStorage.removeItem(FRONT_PAGE_KEY)
  } catch {
    // Nothing was stored.
  }
}

/** Whether the address asks for the front page itself. */
const addressIsAbout = () => new URLSearchParams(window.location.search).has('about')

/** `/?about` opens the front page for anyone, but a link to work wins, now and after a reload. */
export function aboutOnArrival({ arrivedByLink }: InitialWorkspace): boolean {
  if (arrivedByLink) clearAboutAddress()
  return addressIsAbout()
}

export function clearAboutAddress() {
  if (!addressIsAbout()) return
  const url = new URL(window.location.href)
  url.searchParams.delete('about')
  window.history.replaceState(null, '', url)
}

/** A starter project nobody has used, as loading the page makes it. Text that was changed and put back has a history. */
export function isUntouchedStarter(project: SavedProject, hasCheckpoints = mayHaveCheckpoints) {
  const starter = createProject(project.kind)
  return !project.archivedAt && project.title === starter.title && project.updatedAt === project.createdAt
    && sameProjectContent(project, starter) && !hasCheckpoints(project.id)
}

/**
 * Whether a project is still only the starter this page began with, here and in storage, so that
 * leaving the front page may drop it. Any difference, or any doubt, means someone may be using it.
 */
export function isUnclaimedStarter(project: SavedProject, arrival: ProjectLibrary) {
  if (!frontPageIsWaiting() || !isUntouchedStarter(project)) return false
  return [arrival, readStoredLibrary()].every(({ projects }) => {
    const same = projects.find(({ id }) => id === project.id)
    return same?.title === project.title && same.updatedAt === project.updatedAt && sameProjectContent(same, project)
  })
}

/** No other tab has gone into the workspace since this browser first saw the front page. */
function frontPageIsWaiting() {
  try {
    return localStorage.getItem(FRONT_PAGE_KEY) !== null
  } catch {
    return false
  }
}
