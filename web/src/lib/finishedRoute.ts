import type { ProjectFile } from './projectTypes'

const FINISHED_KEY = 'hafa-code-front-page-finished'
let finishedHere: string | null = null

/** Notes the front page's program as one that ran to its end by itself, so it is safe to start on opening. */
export function rememberFinishedRoute(source: string) {
  finishedHere = source.trimEnd()
  try {
    localStorage.setItem(FINISHED_KEY, finishedHere)
  } catch {
    // Storage is blocked: the note lasts as long as the page.
  }
}

function finishedRoute() {
  try {
    return localStorage.getItem(FINISHED_KEY) ?? finishedHere
  } catch {
    return finishedHere
  }
}

/**
 * Whether a project's preview should wait for Run. The preview has no time limit, and in some
 * browsers an endless loop there holds up the whole page. So a route from the front page starts by
 * itself only when that exact text has already run to the end.
 */
export function routeWaitsForRun(files: readonly ProjectFile[]) {
  const route = files.find(({ path }) => path === 'route.js')
  const boat = files.some(({ path, content }) => (route && path === 'boat.js') || content.includes('window.sail = '))
  return boat && (!route || route.content.trimEnd() !== finishedRoute())
}
