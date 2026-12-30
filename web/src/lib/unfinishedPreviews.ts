/**
 * Web projects whose page started in the preview and has not finished loading. The preview has no time
 * limit, and in some browsers, Safari among them, an endless loop there freezes the whole tab. The only
 * way out is to close or reload it, when no code of ours runs any more. So the note is made before the
 * page starts and taken away once the page has loaded: a note still there means the project waits for Run.
 */
const UNFINISHED_KEY = 'hafa-code-unfinished-previews-v1'
const MOST_NOTES = 50
/** When storage is blocked, the notes last as long as this page. */
let notesHere: string[] = []

function read(): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(UNFINISHED_KEY) ?? '[]') as unknown
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []
  } catch {
    return notesHere
  }
}

function write(ids: string[]) {
  notesHere = ids
  try {
    if (ids.length === 0) localStorage.removeItem(UNFINISHED_KEY)
    else localStorage.setItem(UNFINISHED_KEY, JSON.stringify(ids))
  } catch {
    // Storage is blocked or full: a reload forgets the note.
  }
}

export function previewIsUnfinished(projectId: string) {
  return read().includes(projectId)
}

export function notePreviewUnfinished(projectId: string) {
  write([...read().filter((id) => id !== projectId), projectId].slice(-MOST_NOTES))
}

export function notePreviewFinished(projectId: string) {
  const ids = read()
  if (ids.includes(projectId)) write(ids.filter((id) => id !== projectId))
}

/** A Conflict Copy holds the same page, and so does a project that got a new ID in the cloud. */
export function copyPreviewNote(fromId: string, toId: string) {
  if (previewIsUnfinished(fromId)) notePreviewUnfinished(toId)
}
