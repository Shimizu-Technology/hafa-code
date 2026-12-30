/**
 * Web projects whose page started in the preview and has not finished loading. The preview has no time
 * limit, and in some browsers, Safari among them, an endless loop there freezes the whole tab. The only
 * way out is to close or reload it, when no code of ours runs any more. So the note is made before the
 * page starts and taken away once the page has loaded: a note still there means the project waits for Run.
 *
 * Each run has a note of its own, because two tabs can run the same project.
 */
const UNFINISHED_KEY = 'hafa-code-unfinished-previews-v1'
const MOST_NOTES = 50
type Note = [projectId: string, run: string]
/** When storage is blocked, the notes last as long as this page. */
let notesHere: Note[] = []

function read(): Note[] {
  try {
    const notes = JSON.parse(localStorage.getItem(UNFINISHED_KEY) ?? '[]') as unknown
    return Array.isArray(notes) ? notes.filter((note): note is Note => Array.isArray(note) && typeof note[0] === 'string' && typeof note[1] === 'string') : []
  } catch {
    return notesHere
  }
}

function write(notes: Note[]) {
  notesHere = notes.slice(-MOST_NOTES)
  try {
    if (notesHere.length === 0) localStorage.removeItem(UNFINISHED_KEY)
    else localStorage.setItem(UNFINISHED_KEY, JSON.stringify(notesHere))
  } catch {
    // Storage is blocked or full: a reload forgets the note.
  }
}

export function previewIsUnfinished(projectId: string) {
  return read().some(([id]) => id === projectId)
}

/** A page is about to start. `asked` means the project waited and Run was pressed, which settles its earlier runs. */
export function notePreviewStarted(projectId: string, run: string, asked = true) {
  write([...read().filter(([id]) => !asked || id !== projectId), [projectId, run]])
}

/** The page has loaded, or another one took its place. */
export function notePreviewEnded(run: string) {
  const notes = read()
  if (notes.some((note) => note[1] === run)) write(notes.filter((note) => note[1] !== run))
}

/** A Conflict Copy holds the same page, and so does a project that got a new ID in the cloud. */
export function copyPreviewNote(fromId: string, toId: string) {
  const copies = read().filter(([id]) => id === fromId).map(([, run]): Note => [toId, run])
  if (copies.length > 0) write([...read(), ...copies])
}
