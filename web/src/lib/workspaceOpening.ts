import { isCloudProjectId } from './cloudProjectId'
import { clearSentWork, moveProjects, projectsToOffer, readList, sortBrowserList } from './accountLists'
import { resetLessonLinksCache } from './lessonLinks'
import { resetPracticeProgressCache } from './practiceProgress'
import type { SavedProject } from './projectTypes'
import { requestedStarterKind } from './workspace'
import { setOpenWorkspace, type WorkspaceAccount } from './workspaceAccount'

/** The account whose workspace this page has just closed, and why. */
interface Departure {
  left: number
  /** Who is signed in now, as far as that is known. */
  signedIn: number | null
  /** The page had opened that account's list before anyone could say who was signed in, and it was someone else. */
  mistaken: boolean
}

const SIGN_OUT_NOTE_KEY = 'hafa-code-signed-out-note'
/** The sign-in service may load the page again after a sign-out, and the message has to survive that. */
const SIGN_OUT_NOTE_MS = 10_000

let departure: Departure | null = null
/** The address and the account's projects when this page first opened. */
let arrival: { account: number; address: string; ids: Set<string> } | null = null
/** The projects on this page's screen. Other tabs may have stored more. */
let shown: readonly SavedProject[] = []

export function noteShown(projects: readonly SavedProject[]) {
  shown = projects
}

/** A copy of what this page found on arrival belongs to the same person, though it was made here. */
export function noteCopy({ id }: SavedProject, of?: SavedProject) {
  if (!of || arrival?.ids.has(of.id)) arrival?.ids.add(id)
}

/** The address this page was opened with, when it asks for a language (`?lang=python`). */
let languageLink: string | null = null

/** Test-only: the next workspace is the first of its page. */
export function resetArrivalForTests() {
  arrival = null
  languageLink = null
}

export function noteDeparture(next: Departure) {
  departure = next
}

/** Before a workspace reads any of its lists: sorts what is stored, and settles the workspace that closed. */
export function openWorkspaceFor(account: WorkspaceAccount | null) {
  setOpenWorkspace(account)
  if (departure && !departure.mistaken) languageLink = ''
  const first = languageLink === null
  const { href } = window.location
  languageLink ??= /[?#&]lang=/.test(href) && !href.includes('project=') ? href : ''
  if (account && (first || projectsToOffer(account.id).length === 0)) {
    // The page may have followed it for nobody before it learned who is here. The first account uses it up.
    // With work to ask about, it waits for the answer: that work may be what the link was opened for.
    if (languageLink) window.history.replaceState(null, '', languageLink)
    languageLink = ''
  }
  resetPracticeProgressCache()
  resetLessonLinksCache()
  sortBrowserList()
  if (account) arrival ??= { account: account.id, address: window.location.href, ids: new Set(readList(account.id)?.projects.map(({ id }) => id)) }
  if (!departure) return
  const { left, signedIn, mistaken } = departure
  departure = null
  if (mistaken) handBackArrival(left)
  const waiting = clearSentWork(signedIn, left)
  if (signedIn !== null || mistaken) return
  try {
    sessionStorage.setItem(SIGN_OUT_NOTE_KEY, JSON.stringify({ waiting, at: Date.now() }))
  } catch {
    // The message is only a courtesy.
  }
}

/** The language that a link asked for and the question held back. */
export function takeLanguageLink() {
  const kind = languageLink ? requestedStarterKind(new URL(languageLink)) : null
  languageLink = ''
  return kind
}

/** What this visitor opened by a link, or made, in the few seconds that the page showed someone else's list. */
function handBackArrival(left: number) {
  if (arrival?.account !== left) return
  const { address, ids } = arrival
  const made = new Set(shown.filter(({ id }) => !ids.has(id) && !isCloudProjectId(id)).map(({ id }) => id))
  const moved = moveProjects(left, null, made)
  // The link opened something of the other person's, so it is followed again.
  if (!moved?.length) window.history.replaceState(null, '', address)
}

/** What to say on the first page after a sign-out. It names no project and no person. */
export function signOutNotice() {
  try {
    const note = JSON.parse(sessionStorage.getItem(SIGN_OUT_NOTE_KEY) ?? 'null') as { waiting: number; at: number } | null
    if (!note || Date.now() - note.at > SIGN_OUT_NOTE_MS) return ''
    if (!note.waiting) return "You're signed out. Your projects are in your account."
    return `You're signed out. ${note.waiting === 1 ? '1 project has changes that are' : `${note.waiting} projects have changes that are`} only on this computer. Sign in here to send ${note.waiting === 1 ? 'it' : 'them'} to your account.`
  } catch {
    return ''
  }
}
