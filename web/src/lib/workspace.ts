import {
  FILE_LANGUAGE_DEFINITIONS,
  PROJECT_KINDS,
  inferFileLanguage,
  isProjectKind,
  projectKindDefinition,
  type ProjectFile,
  type ProjectKind,
  type ProjectVisibility,
  type SavedProject,
} from './codeRunner'
import {
  addImportedProject,
  createProject,
  decodeSharedProject,
  importNotice,
  loadProjectLibraryWithStatus,
  sameProjectContent,
  uniqueProjectTitle,
  type ProjectLibrary,
} from './projectStorage'
import { isCloudProjectId } from './cloudProjectId'
import { allowDevReturnOrigins, loadLessonLinks, projectIdForStarter, recordLessonLink, saveLessonLinks } from './lessonLinks'
import { PROJECT_LINK_MAX_LENGTH, parseReturnUrl, parseStarterKey, sanitizeReturnLabel, type LessonReturn } from './starterLinks'

export type FileDialogMode = 'create' | 'rename' | 'duplicate'

export interface FileDialogState {
  mode: FileDialogMode
  path: string
  sourcePath?: string
}

export type ConfirmAction = 'archive' | 'delete' | 'checkpoint' | null
export type MobileTab = 'home' | 'projects' | 'code' | 'output' | 'history'
export type ClassroomTab = 'review' | 'people' | 'invitations' | 'settings'

export const PROJECT_FILE_LIMIT = 50
export const PROJECT_SOURCE_LIMIT_BYTES = 2_000_000
export const PROJECT_SOURCE_WARNING_RATIO = 0.8

export const kindLabels = Object.fromEntries(
  PROJECT_KINDS.map((kind) => [kind, projectKindDefinition(kind).label]),
) as Record<ProjectKind, string>

export const visibilityLabels: Record<ProjectVisibility, string> = {
  private: 'Private',
  organization: 'Class',
  unlisted: 'Unlisted',
  public: 'Public',
}

export const visibilityDescriptions: Record<ProjectVisibility, string> = {
  private: 'Only you can edit it. In a class, instructors and owners can also view it and give feedback.',
  organization: 'Everyone in this class can find, view, and run it. Only you can edit it.',
  unlisted: 'Anyone with the direct link can view and run it, but it is hidden from org lists.',
  public: 'Anyone with access to Hafa Code can view and run it, and org members can find it in lists.',
}

export function invitationUrl(token: string) {
  return `${window.location.origin}${window.location.pathname}#invite=${encodeURIComponent(token)}`
}

export function readHashParam(name: string) {
  return new URLSearchParams(window.location.hash.replace(/^#/, '')).get(name)
}

export function clearHashParam(name: string) {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  params.delete(name)
  const nextHash = params.toString()
  window.history.replaceState(null, '', `${window.location.pathname}${nextHash ? `#${nextHash}` : ''}`)
}

export function projectOwnerLabel(project: SavedProject, currentUserId?: number) {
  if (!project.owner) return ''
  if (project.owner.id === currentUserId) return 'You'
  return project.owner.fullName
}

export function languageForFile(file: ProjectFile) {
  return FILE_LANGUAGE_DEFINITIONS[file.language].monacoLanguage
}

export function formatFileLanguage(file: ProjectFile) {
  return FILE_LANGUAGE_DEFINITIONS[file.language].label
}

export function normalizeWorkspacePath(path: string) {
  return path.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/')
}

export function validateWorkspacePath(path: string, project: SavedProject, currentPath?: string) {
  const normalized = normalizeWorkspacePath(path)
  if (!normalized) return 'Enter a file path.'
  if (normalized.length > 160) return 'File paths must be 160 characters or fewer.'
  if (normalized.endsWith('/')) return 'File paths cannot end with a slash.'
  const segments = normalized.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return 'File paths cannot include empty, current, or parent directory segments.'
  }
  if (segments.some((segment) => segment.startsWith('.'))) {
    return 'Hidden files and folders are not supported yet.'
  }
  if (project.files.some((file) => file.path === normalized && file.path !== currentPath)) {
    return 'A file already exists at that path.'
  }
  return ''
}

export function canAddWorkspaceFile(project: SavedProject) {
  return project.files.length < PROJECT_FILE_LIMIT
}

export function nextAvailableCopyPath(path: string, project: SavedProject) {
  const dotIndex = path.lastIndexOf('.')
  const slashIndex = path.lastIndexOf('/')
  const hasExtension = dotIndex > slashIndex
  const base = hasExtension ? path.slice(0, dotIndex) : path
  const extension = hasExtension ? path.slice(dotIndex) : ''

  for (let index = 1; index < 100; index += 1) {
    const candidate = `${base}${index === 1 ? ' copy' : ` copy ${index}`}${extension}`
    if (!project.files.some((file) => file.path === candidate)) return candidate
  }

  return `${base} copy ${crypto.randomUUID().slice(0, 8)}${extension}`
}

export function starterContentForPath(path: string, kind: ProjectKind) {
  const language = inferFileLanguage(path, kind)
  return FILE_LANGUAGE_DEFINITIONS[language].starterContent
}

export function starterPathForProject(kind: ProjectKind, files: ProjectFile[]) {
  const definition = projectKindDefinition(kind)
  return definition.newFileCandidates.find((path) => !files.some((file) => file.path === path))
    ?? `new-file-${files.length + 1}.${definition.defaultExtension}`
}

export function formatUpdatedAt(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'just now'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

export function formatCheckpointTime(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'just now'
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date)
}

export function projectSourceBytes(project: Pick<SavedProject, 'files'>) {
  const encoder = new TextEncoder()
  return project.files.reduce((total, file) => total + encoder.encode(file.content).byteLength, 0)
}

export function formatSourceBytes(bytes: number) {
  if (bytes < 1_000) return `${bytes} B`
  if (bytes < 1_000_000) return `${Math.ceil(bytes / 1_000)} KB`
  return `${(bytes / 1_000_000).toFixed(2)} MB`
}

export function projectSourceUsage(project: Pick<SavedProject, 'files'>) {
  const bytes = projectSourceBytes(project)
  const ratio = bytes / PROJECT_SOURCE_LIMIT_BYTES
  return {
    bytes,
    ratio,
    state: ratio >= 1 ? 'full' : ratio >= PROJECT_SOURCE_WARNING_RATIO ? 'warning' : 'comfortable',
  } as const
}

export interface InitialWorkspace {
  library: ProjectLibrary
  notice: string
  /** True when the visitor arrived for a specific project or language and should land on the code. */
  openCode: boolean
  /** True for a visitor with no saved projects who did not follow a link into the workspace. */
  firstVisit: boolean
  /** A project, share, invitation, language, or lesson link brought them, whether or not it worked. */
  arrivedByLink: boolean
  /** The starter made because the list was empty, as it was made. Any edit makes it another object. */
  spare: SavedProject | null
  /** Set when a lesson link reopened a copy the learner had already changed, so they can start over. */
  lessonReopen?: { projectId: string; starter: SavedProject } | null
}

export interface LessonLaunch {
  returnTarget: LessonReturn | null
  starterKey: string | null
  /** `helper=1`: CSG Learn allows Get a hint for this lesson block. Only kept with a return target. */
  hintHelper: boolean
}

/** Everything a link into the workspace can carry, in its query or its hash. */
const LINK_PARAMS = ['project', 'share', 'invite', 'lang', 'return', 'returnLabel', 'starter', 'helper']

function launchParam(location: Pick<Location, 'search' | 'hash'>, name: string) {
  return new URLSearchParams(location.hash.replace(/^#/, '')).get(name)
    ?? new URLSearchParams(location.search).get(name)
}

/**
 * Reads `return`, `returnLabel`, `starter`, and `helper` from a lesson link (hash or query).
 * A return URL outside the CSG Learn allowlist is dropped silently, and `helper` with it.
 */
export function readLessonLaunch(location: Pick<Location, 'search' | 'hash'> = window.location, allowDevOrigins = allowDevReturnOrigins): LessonLaunch {
  const url = parseReturnUrl(launchParam(location, 'return'), { allowDevOrigins })
  return {
    returnTarget: url ? { url, label: sanitizeReturnLabel(launchParam(location, 'returnLabel')) } : null,
    starterKey: parseStarterKey(launchParam(location, 'starter')),
    hintHelper: Boolean(url) && launchParam(location, 'helper') === '1',
  }
}

/** Reads `?lang=python` or `#lang=python` from a Learn or class link. */
export function requestedStarterKind(location: Pick<Location, 'search' | 'hash'> = window.location): ProjectKind | null {
  const value = new URLSearchParams(location.search).get('lang')
    ?? new URLSearchParams(location.hash.replace(/^#/, '')).get('lang')
  const kind = value?.trim().toLowerCase()
  return kind && isProjectKind(kind) ? kind : null
}

function cleanLaunchParams() {
  const query = new URLSearchParams(window.location.search)
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  for (const name of ['lang', 'return', 'returnLabel', 'starter', 'helper']) {
    query.delete(name)
    hash.delete(name)
  }
  hash.delete('project')
  const search = query.toString()
  const nextHash = hash.toString()
  window.history.replaceState(null, '', `${window.location.pathname}${search ? `?${search}` : ''}${nextHash ? `#${nextHash}` : ''}`)
}

export function openRequestedKind(library: ProjectLibrary, kind: ProjectKind): { library: ProjectLibrary; notice: string } {
  const active = library.projects.find((candidate) => candidate.id === library.activeProjectId)
  if (active?.kind === kind && !active.archivedAt && !active.organizationId) return { library, notice: '' }
  const label = projectKindDefinition(kind).label
  const recent = library.projects
    .filter((candidate) => candidate.kind === kind && !candidate.archivedAt && !candidate.organizationId)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0]
  if (recent) return { library: { ...library, activeProjectId: recent.id }, notice: `Opened your ${label} project “${recent.title}”.` }
  const starter = createProject(kind)
  const project = { ...starter, title: uniqueProjectTitle(starter.title, library.projects) }
  return { library: { activeProjectId: project.id, projects: [project, ...library.projects] }, notice: `${project.title} created.` }
}

export const PROJECT_LINK_TOO_LARGE_NOTICE = 'This project link is too large to open. Ask your instructor for the starter file, then use More → Import.'
export const PROJECT_LINK_BROKEN_NOTICE = 'Could not import the shared project link. It may have been cut off when it was copied; go back and open the full link again.'

export function loadInitialLibraryWithSharedProject(): InitialWorkspace {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const sharedProject = params.get('project')
  const requestedKind = requestedStarterKind()
  const launch = readLessonLaunch()
  const { library, isNew } = loadProjectLibraryWithStatus(requestedKind ?? undefined)
  // Only a brand-new visitor at the bare address sees the front page. Every kind of link, even a broken one, opens the workspace.
  const query = new URLSearchParams(window.location.search)
  const arrivedByLink = LINK_PARAMS.some((name) => params.has(name) || query.has(name))
  const withVisit = (workspace: Omit<InitialWorkspace, 'firstVisit' | 'arrivedByLink' | 'spare'>): InitialWorkspace => ({ ...workspace, arrivedByLink, spare: isNew && !workspace.openCode ? workspace.library.projects[0] : null, firstVisit: isNew && !workspace.openCode && !arrivedByLink })
  const rememberLesson = (projectId: string) => {
    if (launch.returnTarget || launch.starterKey) saveLessonLinks(recordLessonLink(loadLessonLinks(), projectId, launch))
  }

  if (sharedProject) {
    let imported: SavedProject | null = null
    let failure = PROJECT_LINK_BROKEN_NOTICE
    if (sharedProject.length > PROJECT_LINK_MAX_LENGTH) {
      failure = PROJECT_LINK_TOO_LARGE_NOTICE
    } else {
      try {
        imported = decodeSharedProject(sharedProject)
      } catch {
        imported = null
      }
    }
    cleanLaunchParams()

    if (imported) {
      // The same lesson link brings back the learner's own copy, edited or not, instead of overwriting it or adding another.
      const mappedId = launch.starterKey ? projectIdForStarter(loadLessonLinks(), launch.starterKey) : null
      const existing = mappedId && !isNew ? library.projects.find((candidate) => candidate.id === mappedId) : undefined
      if (existing) {
        rememberLesson(existing.id)
        const edited = !sameProjectContent(existing, imported)
        return withVisit({
          library: { ...library, activeProjectId: existing.id },
          notice: edited ? `Welcome back. Your saved work on “${existing.title}” is open.` : `Opened “${existing.title}” from your lesson.`,
          openCode: true,
          lessonReopen: edited ? { projectId: existing.id, starter: imported } : null,
        })
      }

      // A first-time visitor arriving with a project only needs that project, not an extra starter.
      if (isNew) {
        rememberLesson(imported.id)
        return withVisit({ library: { activeProjectId: imported.id, projects: [imported] }, notice: 'Shared project imported locally.', openCode: true })
      }
      const result = addImportedProject(library, imported)
      rememberLesson(result.project.id)
      return withVisit({ library: result.library, notice: importNotice(result, imported, 'link'), openCode: true })
    }

    // Clear the broken link so a reload does not repeat the error, then honor ?lang= if present.
    if (!requestedKind) return withVisit({ library, notice: failure, openCode: false })
    if (isNew) return withVisit({ library, notice: failure, openCode: true })
    return withVisit({ library: openRequestedKind(library, requestedKind).library, notice: failure, openCode: true })
  }

  if (requestedKind) {
    cleanLaunchParams()
    if (isNew) return withVisit({ library, notice: '', openCode: true })
    return withVisit({ ...openRequestedKind(library, requestedKind), openCode: true })
  }

  if (launch.returnTarget || launch.starterKey) cleanLaunchParams()
  return withVisit({ library, notice: '', openCode: false })
}

export { isCloudProjectId }

export function isArchived(project: SavedProject) {
  return Boolean(project.archivedAt)
}

/** A blank (or whitespace-only) entry file has nothing to run. */
export function entryFileIsEmpty(file: Pick<ProjectFile, 'content'>) {
  return !file.content.trim()
}

/** Why Run is unavailable for a blank entry file. */
export function emptyEntryHint(path: string) {
  return `${path} is empty. Type some code in it, then press Run.`
}

/** False when the browser refuses, and when it never answers: some do neither. */
export async function writeClipboardText(text: string) {
  let timer: number | undefined
  try {
    await Promise.race([
      navigator.clipboard.writeText(text),
      new Promise((_, reject) => { timer = window.setTimeout(reject, 3000) }),
    ])
    return true
  } catch {
    return false
  } finally {
    window.clearTimeout(timer)
  }
}

/**
 * The account's projects, with the text from here where it is unsent. `spare` is the untouched starter that
 * this page made only because the list was empty; it goes when the account has projects.
 */
export function mergeCloudAndLocalProjects(
  cloudProjects: SavedProject[],
  localLibrary: ProjectLibrary,
  organizationId: string | null,
  isUnsent: (project: SavedProject, cloud?: SavedProject) => boolean,
  spare: SavedProject | null = null,
): ProjectLibrary {
  const localContextProjects = localLibrary.projects.filter((candidate) => projectContextMatches(candidate, organizationId))
  const localById = new Map(localContextProjects.map((candidate) => [candidate.id, candidate]))
  const mergedCloudProjects = cloudProjects.map((cloudProject) => {
    const localProject = localById.get(cloudProject.id)
    return localProject && isUnsent(localProject, cloudProject) ? localProject : cloudProject
  })
  const cloudIds = new Set(cloudProjects.map((candidate) => candidate.id))
  const unsyncedContextProjects = localContextProjects.filter((candidate) => !cloudIds.has(candidate.id) && (!isCloudProjectId(candidate.id) || isUnsent(candidate)) && !(cloudProjects.length > 0 && candidate === spare))
  const otherContextProjects = localLibrary.projects.filter((candidate) => !projectContextMatches(candidate, organizationId))
  const projects = [...mergedCloudProjects, ...unsyncedContextProjects, ...otherContextProjects]
  if (projects.length === 0) return localLibrary
  const activeProjectId = projects.some((candidate) => candidate.id === localLibrary.activeProjectId)
    ? localLibrary.activeProjectId
    : (mergedCloudProjects[0] ?? unsyncedContextProjects[0] ?? projects[0]).id

  return { activeProjectId, projects }
}

export function projectContextMatches(project: SavedProject, organizationId: string | null) {
  return organizationId ? project.organizationId === organizationId : !project.organizationId
}

export function canViewProjectFeedback(
  project: SavedProject,
  isSignedIn: boolean,
  currentUserId: number | undefined,
  canUseInstructorPanel: boolean,
) {
  if (!isSignedIn || !isCloudProjectId(project.id)) return false

  const ownsProject = !project.owner || project.owner.id === currentUserId
  return ownsProject || Boolean(project.organizationId && canUseInstructorPanel)
}

export function availableVisibilityOptions(organizationId: string | null): ProjectVisibility[] {
  return organizationId ? ['private', 'organization'] : ['private', 'unlisted', 'public']
}
