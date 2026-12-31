import type { ProjectFile } from './projectTypes'
import { storageKey } from './workspaceAccount'

export const PRACTICE_PROGRESS_STORAGE_KEY = 'hafa-code-practice-progress-v1'
let memoryFallback: PracticeProgress | null = null

export interface PracticeProgress {
  completedChallengeIds: string[]
  projectChallenges: Record<string, string>
}

export interface PendingPracticeCheck {
  token: string
  projectId: string
  challengeId: string
  files: ProjectFile[]
}

const emptyProgress = (): PracticeProgress => ({ completedChallengeIds: [], projectChallenges: {} })

/** Clears session-only progress, primarily when browser storage is reset. */
export function resetPracticeProgressCache() {
  memoryFallback = null
}

function loadProgress(): PracticeProgress {
  if (memoryFallback) {
    return {
      completedChallengeIds: [...memoryFallback.completedChallengeIds],
      projectChallenges: { ...memoryFallback.projectChallenges },
    }
  }
  try {
    const candidate = JSON.parse(localStorage.getItem(storageKey(PRACTICE_PROGRESS_STORAGE_KEY)) ?? 'null') as Partial<PracticeProgress> | null
    if (!candidate) return emptyProgress()
    return {
      completedChallengeIds: Array.isArray(candidate.completedChallengeIds)
        ? candidate.completedChallengeIds.filter((id): id is string => typeof id === 'string')
        : [],
      projectChallenges: candidate.projectChallenges && typeof candidate.projectChallenges === 'object'
        ? Object.fromEntries(Object.entries(candidate.projectChallenges).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        : {},
    }
  } catch {
    return emptyProgress()
  }
}

/** Returns a validated copy suitable for a complete workspace backup. */
export function loadPracticeProgress(): PracticeProgress {
  return loadProgress()
}

/** Validates practice progress from a backup without trusting arbitrary storage fields. */
export function normalizePracticeProgress(candidate: Partial<PracticeProgress> | null | undefined): PracticeProgress {
  if (!candidate) return emptyProgress()
  return {
    completedChallengeIds: Array.isArray(candidate.completedChallengeIds)
      ? [...new Set(candidate.completedChallengeIds.filter((id): id is string => typeof id === 'string'))]
      : [],
    projectChallenges: candidate.projectChallenges && typeof candidate.projectChallenges === 'object'
      ? Object.fromEntries(Object.entries(candidate.projectChallenges).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {},
  }
}

function saveProgress(progress: PracticeProgress) {
  try {
    localStorage.setItem(storageKey(PRACTICE_PROGRESS_STORAGE_KEY), JSON.stringify(progress))
    memoryFallback = null
    return true
  } catch {
    memoryFallback = {
      completedChallengeIds: [...progress.completedChallengeIds],
      projectChallenges: { ...progress.projectChallenges },
    }
    return false
  }
}

/** Saves already-normalized progress restored from a workspace backup. */
export function savePracticeProgress(progress: PracticeProgress) {
  return saveProgress(normalizePracticeProgress(progress))
}

/** Lists stable challenge ids that this browser has completed. */
export function completedPracticeChallengeIds() {
  return loadProgress().completedChallengeIds
}

/** Returns the challenge associated with a private practice project. */
export function practiceChallengeIdForProject(projectId: string) {
  return loadProgress().projectChallenges[projectId] ?? null
}

/** Associates a newly created project with its originating challenge. */
export function linkPracticeProject(projectId: string, challengeId: string) {
  const progress = loadProgress()
  progress.projectChallenges[projectId] = challengeId
  return saveProgress(progress)
}

/** Preserves a practice session when cloud sync replaces a local UUID with a server id. */
export function replacePracticeProjectId(previousId: string, nextId: string) {
  if (previousId === nextId) return true
  const progress = loadProgress()
  const challengeId = progress.projectChallenges[previousId]
  if (!challengeId) return true
  delete progress.projectChallenges[previousId]
  progress.projectChallenges[nextId] = challengeId
  return saveProgress(progress)
}

/** Updates an in-flight check when cloud sync assigns its project a new id. */
export function remapPendingPracticeCheck(pending: PendingPracticeCheck | null, previousId: string, nextId: string) {
  return pending?.projectId === previousId ? { ...pending, projectId: nextId } : pending
}

/** Identifies the same check even when cloud sync changes its project id. */
export function pendingPracticeCheckMatches(pending: PendingPracticeCheck | null, token: string) {
  return pending?.token === token
}

/** Keeps both sides of a cloud conflict connected to the original practice challenge. */
export function preservePracticeConflictLinks(sourceProjectId: string, conflictCopyId: string, restoredProjectId: string) {
  const progress = loadProgress()
  const challengeId = progress.projectChallenges[sourceProjectId]
  if (!challengeId) return true
  progress.projectChallenges[conflictCopyId] = challengeId
  if (sourceProjectId !== restoredProjectId) {
    delete progress.projectChallenges[sourceProjectId]
    progress.projectChallenges[restoredProjectId] = challengeId
  }
  return saveProgress(progress)
}

/** Records a completed challenge once while keeping attempts unlimited. */
export function completePracticeChallenge(challengeId: string) {
  const progress = loadProgress()
  if (!progress.completedChallengeIds.includes(challengeId)) {
    progress.completedChallengeIds.push(challengeId)
    return saveProgress(progress)
  }
  return true
}
