import { createProject } from './projectStorage'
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

/** A starter project nobody has changed, as loading the page makes it. */
export function isUntouchedStarter(project: SavedProject) {
  const starter = createProject(project.kind)
  return !project.archivedAt && project.files.length === starter.files.length
    && project.files.every((file, index) => file.path === starter.files[index].path && file.content === starter.files[index].content)
}
