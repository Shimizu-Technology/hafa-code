import {
  COLOR_MODE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  type ColorModePreference,
  type ThemePreference,
} from '../hooks/usePreferences'
import { isCloudProjectId } from './cloudProjectId'
import {
  CHECKPOINT_STORAGE_KEY,
  loadCheckpointLibrary,
  normalizeCheckpointLibrary,
  normalizeProjectLibrary,
  PROJECT_LIBRARY_STORAGE_KEY,
  sameProjectContent,
  type CheckpointLibrary,
  type ProjectLibrary,
} from './projectStorage'
import type { SavedProject } from './projectTypes'
import type { Removals } from './removedProjects'
import { storageKey } from './workspaceAccount'
import {
  LESSON_LINKS_STORAGE_KEY,
  emptyLessonLinks,
  lessonLinksForProjects,
  loadLessonLinks,
  normalizeLessonLinks,
  replaceLessonProjectId,
  resetLessonLinksCache,
  type LessonLinks,
} from './lessonLinks'
import {
  loadPracticeProgress,
  normalizePracticeProgress,
  PRACTICE_PROGRESS_STORAGE_KEY,
  resetPracticeProgressCache,
  type PracticeProgress,
} from './practiceProgress'

const BACKUP_FORMAT = 'hafa-code-workspace'
const BACKUP_VERSION = 1

export interface WorkspaceBackup {
  format: typeof BACKUP_FORMAT
  version: typeof BACKUP_VERSION
  exportedAt: string
  data: {
    library: ProjectLibrary
    checkpoints: CheckpointLibrary
    practiceProgress: PracticeProgress
    /**
     * Which lesson each project came from ("Back to your lesson" and reopen-by-link).
     * Backups made before this field existed have none. Never part of a project, so it
     * stays out of Share links, server snapshots, and cloud saves.
     */
    lessonLinks: LessonLinks
    preferences: {
      theme: ThemePreference
      colorMode: ColorModePreference
    }
  }
}

type WorkspaceBackupInput = {
  library: ProjectLibrary
  /** Whose workspace is open; null when nobody is signed in. */
  account?: number | null
  theme: ThemePreference
  colorMode: ColorModePreference
}

function normalizeTheme(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system'
}

function normalizeColorMode(value: unknown): ColorModePreference {
  return value === 'colorblind' ? 'colorblind' : 'default'
}

/**
 * An open class puts classmates' projects in the list, and older backups took them along. Only a person's own belong in
 * a backup. With nobody signed in, those are the projects without an owner: whose the others are would be a guess.
 * Names stay out. The owner's and the class's numbers stay: they put a project back into its account and its class.
 */
function ownProjects(library: ProjectLibrary, account: number | null) {
  const projects = library.projects
    .filter(({ owner }) => !owner || owner.id === account)
    .map((project) => ({ ...project, owner: project.owner && { id: project.owner.id, fullName: '' }, organization: null }))
  return { library: normalizeProjectLibrary({ ...library, projects }), leftOut: library.projects.length - projects.length }
}

export function createWorkspaceBackup({ library, account = null, theme, colorMode }: WorkspaceBackupInput): WorkspaceBackup {
  const normalizedLibrary = ownProjects(library, account).library
  if (!normalizedLibrary) throw new Error('There are no projects of yours to back up.')

  // Only what belongs to the projects on screen. Storage can hold checkpoints of other ones.
  const ids = new Set(normalizedLibrary.projects.map((project) => project.id))
  const ofThese = <T,>(records: Record<string, T>) => Object.fromEntries(Object.entries(records).filter(([id]) => ids.has(id)))
  const progress = loadPracticeProgress()
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    data: {
      library: normalizedLibrary,
      checkpoints: ofThese(loadCheckpointLibrary()),
      practiceProgress: { ...progress, projectChallenges: ofThese(progress.projectChallenges) },
      lessonLinks: lessonLinksForProjects(loadLessonLinks(), ids),
      preferences: { theme, colorMode },
    },
  }
}

export function serializeWorkspaceBackup(backup: WorkspaceBackup) {
  return JSON.stringify(backup, null, 2)
}

export function downloadWorkspaceBackup(backup: WorkspaceBackup) {
  const date = backup.exportedAt.slice(0, 10)
  const blob = new Blob([serializeWorkspaceBackup(backup)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `hafa-code-workspace-${date}.json`
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

/** `leftOut` counts the projects in the file that belong to another account, or to any account while nobody is signed in. */
export function parseWorkspaceBackup(raw: string, account: number | null = null): WorkspaceBackup & { leftOut: number } {
  let candidate: unknown
  try {
    candidate = JSON.parse(raw)
  } catch {
    throw new Error('That file is not valid JSON.')
  }

  if (!candidate || typeof candidate !== 'object') {
    throw new Error('That file is not a Håfa Code workspace backup.')
  }

  const value = candidate as Record<string, unknown>
  if (value.format !== BACKUP_FORMAT || value.version !== BACKUP_VERSION) {
    throw new Error('That file is not a supported Håfa Code workspace backup.')
  }

  const data = value.data as Record<string, unknown> | undefined
  const everything = normalizeProjectLibrary((data?.library ?? null) as ProjectLibrary | null)
  if (!everything) throw new Error('That backup does not contain any valid projects.')
  const { library, leftOut } = ownProjects(everything, account)
  if (!library) throw new Error(account === null ? 'Sign in first, then restore this file.' : 'Could not restore that backup: its projects belong to another account.')
  const ids = new Set(library.projects.map(({ id }) => id))
  const ofThese = <T,>(records: Record<string, T>) => Object.fromEntries(Object.entries(records).filter(([id]) => ids.has(id)))
  const progress = normalizePracticeProgress(data?.practiceProgress as Partial<PracticeProgress> | null)

  const preferences = (data?.preferences ?? {}) as Record<string, unknown>
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    leftOut,
    exportedAt: typeof value.exportedAt === 'string' ? value.exportedAt : new Date().toISOString(),
    data: {
      library,
      checkpoints: ofThese(normalizeCheckpointLibrary(data?.checkpoints)),
      practiceProgress: { ...progress, projectChallenges: ofThese(progress.projectChallenges) },
      // The same allowlist as links and storage: a hand-edited backup cannot add a bad return link.
      lessonLinks: data?.lessonLinks === undefined
        ? emptyLessonLinks()
        : lessonLinksForProjects(normalizeLessonLinks(data.lessonLinks), ids),
      preferences: {
        theme: normalizeTheme(preferences.theme),
        colorMode: normalizeColorMode(preferences.colorMode),
      },
    },
  }
}

/**
 * Work that was saved to the account since the backup has a number there now. A project with the same text takes that
 * number, with its checkpoints, exercise and lesson, so that it comes back only once.
 */
export function withAccountNumbers(data: WorkspaceBackup['data'], current: ProjectLibrary, removals: Removals): WorkspaceBackup['data'] {
  const here = new Map(current.projects.map((project) => [project.id, project]))
  const saved = new Map(data.library.projects.flatMap((project) => {
    const inAccount = here.has(project.id) ? undefined : here.get(removals[project.id]?.movedTo ?? '')
    return inAccount && inAccount.title === project.title && sameProjectContent(inAccount, project) ? [[project.id, inAccount]] : []
  }))
  const idNow = (id: string) => saved.get(id)?.id ?? id
  return {
    ...data,
    library: normalizeProjectLibrary({ activeProjectId: idNow(data.library.activeProjectId), projects: data.library.projects.map((project) => saved.get(project.id) ?? project) })!,
    checkpoints: Object.entries(data.checkpoints).reduce<CheckpointLibrary>((all, [id, checkpoints]) => mergeCheckpointLibraries(all, { [idNow(id)]: checkpoints }), {}),
    practiceProgress: { ...data.practiceProgress, projectChallenges: Object.fromEntries(Object.entries(data.practiceProgress.projectChallenges).map(([id, challenge]) => [idNow(id), challenge])) },
    lessonLinks: [...saved].reduce((links, [id, project]) => replaceLessonProjectId(links, id, project.id), data.lessonLinks),
  }
}

/**
 * Projects from a backup replace the ones that are here. A project that differs from what is here now, was
 * deleted, or is in storage without being shown (`stored`) gets a new time of change: other tabs know the old
 * version and would not take it for news.
 */
export function mergeWorkspaceLibraries(current: ProjectLibrary, imported: ProjectLibrary, removals: Removals = {}, stored: ProjectLibrary = current): ProjectLibrary {
  const restore = (project: SavedProject): SavedProject => {
    const here = currentById.get(project.id)
    if (isCloudProjectId(project.id)) return here ?? project
    if (here && sameProjectContent(here, project) && here.title === project.title && here.archivedAt === project.archivedAt && here.visibility === project.visibility) return here
    const before = [(here ?? storedById.get(project.id))?.updatedAt, removals[project.id]?.version].map((at) => Date.parse(at ?? '')).filter(Number.isFinite)
    return before.length === 0 ? project : { ...project, updatedAt: new Date(Math.max(Date.now(), ...before.map((at) => at + 1))).toISOString() }
  }
  const currentById = new Map(current.projects.map((project) => [project.id, project]))
  const storedById = new Map(stored.projects.map((project) => [project.id, project]))
  const importedIds = new Set(imported.projects.map((project) => project.id))
  return {
    activeProjectId: imported.activeProjectId,
    projects: [
      ...imported.projects.map(restore),
      ...current.projects.filter((project) => !importedIds.has(project.id)),
    ],
  }
}

export function mergeCheckpointLibraries(current: CheckpointLibrary, imported: CheckpointLibrary): CheckpointLibrary {
  const result: CheckpointLibrary = { ...current }
  for (const [projectId, checkpoints] of Object.entries(imported)) {
    const existing = result[projectId] ?? []
    const importedIds = new Set(checkpoints.map((checkpoint) => checkpoint.id))
    result[projectId] = [...checkpoints, ...existing.filter((checkpoint) => !importedIds.has(checkpoint.id))]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, 30)
  }
  return result
}

export function mergePracticeProgress(current: PracticeProgress, imported: PracticeProgress): PracticeProgress {
  return {
    completedChallengeIds: [...new Set([...imported.completedChallengeIds, ...current.completedChallengeIds])],
    projectChallenges: { ...current.projectChallenges, ...imported.projectChallenges },
  }
}

export type WorkspaceRestoreState = {
  library: ProjectLibrary
  checkpoints: CheckpointLibrary
  practiceProgress: PracticeProgress
  lessonLinks: LessonLinks
  theme: ThemePreference
  colorMode: ColorModePreference
}

/** Writes a restore as one recoverable transaction before React state changes. */
export function persistWorkspaceRestore(state: WorkspaceRestoreState, storage: Storage = localStorage) {
  const entries = [
    [storageKey(PROJECT_LIBRARY_STORAGE_KEY), JSON.stringify(state.library)],
    [storageKey(CHECKPOINT_STORAGE_KEY), JSON.stringify(state.checkpoints)],
    [storageKey(PRACTICE_PROGRESS_STORAGE_KEY), JSON.stringify(state.practiceProgress)],
    [storageKey(LESSON_LINKS_STORAGE_KEY), JSON.stringify(state.lessonLinks)],
    [THEME_STORAGE_KEY, state.theme],
    [COLOR_MODE_STORAGE_KEY, state.colorMode],
  ] as const
  const previous = new Map(entries.map(([key]) => [key, storage.getItem(key)]))

  try {
    entries.forEach(([key, value]) => storage.setItem(key, value))
  } catch (error) {
    for (const [key] of [...entries].reverse()) {
      try {
        const previousValue = previous.get(key)
        if (previousValue === null || previousValue === undefined) storage.removeItem(key)
        else storage.setItem(key, previousValue)
      } catch {
        // Continue rolling back the remaining keys even if the storage provider fails again.
      }
    }
    resetPracticeProgressCache()
    throw new Error('This browser could not finish the restore. Your existing workspace was kept.', { cause: error })
  }

  resetPracticeProgressCache()
  resetLessonLinksCache()
  return true
}
