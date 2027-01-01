import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { flushSync } from 'react-dom'
import {
  Bug,
  Copy,
  DatabaseBackup,
  Download,
  Link as LinkIcon,
  Loader2,
  Search,
  RotateCcw,
  Send,
  ShieldCheck,
  Trash2,
  UserPlus,
} from 'lucide-react'
import './App.css'
import {
  RUNNER_STARTUP_TIMEOUT_MS,
  RUNNER_TIMEOUT_MS,
  defaultEntryPath,
  inferFileLanguage,
  projectKindDefinition,
  type ProjectFile,
  type ProjectCheckpoint,
  type ProjectKind,
  type ProjectVisibility,
  type SavedProject,
} from './lib/codeRunner'
import {
  createLocalCheckpoint,
  createConflictCopy,
  createProject,
  duplicateProject,
  addImportedProject,
  encodeProjectForShare,
  exportProject,
  importNotice,
  normalizeProjectTitle,
  projectExportFormat,
  projectExportLabel,
  sameProjectContent,
  uniqueProjectTitle,
  PROJECT_LIBRARY_STORAGE_KEY,
  loadLocalCheckpoints,
  loadCheckpointLibrary,
  mayHaveCheckpoints,
  newestCheckpoints,
  replaceCheckpointProjectId,
  parseImportedProject,
  snapshotToProject,
  type ProjectLibrary,
  readStoredLibrary,
} from './lib/projectStorage'
import { useAuthContext } from './contexts/AuthContext'
import { api, type CloudAuditEvent, type CloudOrgInvitation, type CloudOrgMember } from './lib/api'
import { hasClerkPublishableKey } from './lib/clerk'
import { AuthControls, SignInButton, SignOutButton } from './components/AuthControls'
import { ClassroomReviewPanel } from './components/ClassroomReviewPanel'
import { ProjectFeedback } from './components/ProjectFeedback'
import { COACH_WAITS_QUERY } from './hooks/useOverlaySidecar'
import type { LearningTab } from './lib/learningTabs'
import { LazyLearningSidecar } from './components/LazyLearningSidecar'
import { PracticeSessionPanel } from './components/PracticeSessionPanel'
import { EditorWorkspace } from './components/EditorWorkspace'
import { MobileWorkspaceNav } from './components/MobileWorkspaceNav'
import { FloatingDock } from './components/FloatingDock'
import { ManualCodeCopyDialog } from './components/ManualCodeCopyDialog'
import { LessonBar } from './components/LessonBar'
import { ProjectSidebar } from './components/ProjectSidebar'
import { AppBar } from './components/AppBar'
import { CheckpointMenu, CheckpointPage } from './components/CheckpointMenu'
import { ProjectMenu } from './components/ProjectMenu'
import { ProjectStatusBanner } from './components/ProjectStatusBanner'
import { MobileHome } from './components/MobileHome'
import { Toast } from './components/Toast'
import { FrontDoor, type DoorProject } from './components/FrontDoor'
import { WorkspaceSettings } from './components/WorkspaceSettings'
import { editorThemeFor } from './lib/monacoThemes'
import { WorkspaceDialogs, type ProjectCopyDestination, type ShareDialogState } from './components/WorkspaceDialogs'
import { WorkspaceTransferDialog } from './components/WorkspaceTransferDialog'
import type { LanguageGuideTopic } from './lib/languageGuides'
import type { PracticeChallenge, PracticeCheckResult } from './lib/practiceLab'
import { practiceLabModule } from './lib/practiceRuntime'
import {
  completePracticeChallenge,
  completedPracticeChallengeIds,
  linkPracticeProject,
  loadPracticeProgress,
  practiceChallengeIdForProject,
  pendingPracticeCheckMatches,
  preservePracticeConflictLinks,
  remapPendingPracticeCheck,
  replacePracticeProjectId,
  type PendingPracticeCheck,
} from './lib/practiceProgress'
import type { RunnerOutcome } from './lib/runnerOutcome'
import { projectInstanceKey, remapRunnerInstanceKey } from './lib/runnerIdentity'
import { errorPlace, type ErrorCoachContext, type ErrorPlace } from './lib/errorCoach'
import { forgetRemoval, readRemovals, rememberRemoval, removalOf } from './lib/removedProjects'
import { copyPreviewNote, notePreviewStarted } from './lib/unfinishedPreviews'
import { createTabLibrary, withTypedSince, type SyncResult } from './lib/tabLibrary'
import { createAccountLibrary } from './lib/accountLibrary'
import { forgetSent, noteSent, showsAccountText, wasSent } from './lib/sentTexts'
import { WORK_IN_ACCOUNT, WORK_NOT_KEPT, WORK_STAYS_HERE, WORK_WAITS_HERE } from './lib/whereWorkIs'
import { fingerprint, moveProjects, projectsToOffer, readList, rememberOffer, sameText } from './lib/accountLists'
import { accountLeft, openWorkspace, setOpenWorkspace, storageKey, type WorkspaceAccount } from './lib/workspaceAccount'
import { handedBackIds, noteCopy, noteShown, openWorkspaceFor, signOutNotice, takeLanguageLink } from './lib/workspaceOpening'
import { BrowserProjectsDialog } from './components/BrowserProjectsDialog'
import {
  COLOR_MODE_STORAGE_KEY,
  FRONT_PAGE_THEME_COLOR,
  THEME_COLORS,
  THEME_STORAGE_KEY,
  loadColorModePreference,
  loadThemePreference,
  useResponsiveEditorFontSize,
  useSystemDarkMode,
  type ColorModePreference,
  type ThemePreference,
} from './hooks/usePreferences'
import { useModalFocus } from './hooks/useModalFocus'
import {
  PROJECT_FILE_LIMIT,
  canViewProjectFeedback,
  canAddWorkspaceFile,
  clearHashParam,
  formatCheckpointTime,
  formatUpdatedAt,
  invitationUrl,
  isArchived,
  isCloudProjectId,
  loadInitialLibraryWithSharedProject,
  openRequestedKind,
  mergeCloudAndLocalProjects,
  nextAvailableCopyPath,
  normalizeWorkspacePath,
  projectContextMatches,
  projectOwnerLabel,
  readHashParam,
  starterContentForPath,
  starterPathForProject,
  validateWorkspacePath,
  visibilityLabels,
  writeClipboardText,
  type ClassroomTab,
  type ConfirmAction,
  type FileDialogState,
  type MobileTab,
} from './lib/workspace'
import { aboutOnArrival, clearAboutAddress, forgetFrontPage, frontPageOnArrival, isUnclaimedStarter } from './lib/frontPage'
import { isLegacySiteHost, PUBLIC_SITE_URL } from './lib/siteConfig'
import { LESSON_LINKS_STORAGE_KEY, allowDevReturnOrigins, lessonAllowsHint, lessonReturnForProject, loadLessonLinks, mergeLessonLinks, recordLessonLink, replaceLessonProjectId, saveLessonLinks, type LessonLinks } from './lib/lessonLinks'
import { deliveryLabel, invitationNotice } from './lib/invitations'
import { projectKindCanRun } from './lib/languageRegistry'
import { buildHintHandoffUrl, hintFilesSignature, openHintHandoff, parseHintTarget, type HintRunRecord } from './lib/hintHandoff'
import { e2eAuthEnabled } from './lib/e2eAuth'
import {
  createWorkspaceBackup,
  downloadWorkspaceBackup,
  mergeCheckpointLibraries,
  mergePracticeProgress,
  mergeWorkspaceLibraries,
  withAccountNumbers,
  parseWorkspaceBackup,
  persistWorkspaceRestore,
} from './lib/workspaceBackup'

type CloudSaveStatus = 'pending' | 'saving' | 'saved' | 'offline' | 'unconfirmed' | 'failed' | 'conflict'

/** Long enough for a tab that is being typed in to go quiet, so putting work back never crosses a letter there. */
const PUT_BACK_DELAY_MS = 1_000

const versionKey = (project: SavedProject) => `${project.id}@${project.lockVersion}`
const CLOUD_SAVE_RETRY_DELAYS = [1_500, 3_000, 6_000]
/** A change that nobody confirmed is not called a failure: the server may have made it. */
const problem = (failure: string, { error, code }: { error: string | null; code?: string | null }) => code === 'no_answer' ? error : `${failure}: ${error || 'unknown error'}`
/** The browser refused, or it never answered. Then nobody can say whether the link was copied. */
const COPY_LINK_YOURSELF = 'The link may not have been copied. Paste to check, or select it and copy it yourself.'
const UNCHECKED_NOTICE = "We can't check who's signed in. This is the work of the last person signed in here."

/** Another account's workspace starts afresh: nothing of the last one stays in dialogs, output or memory. */
export default function App() {
  const { account } = useAuthContext()
  return <Workspace key={account?.id ?? 'browser'} account={account} />
}

function Workspace({ account }: { account: WorkspaceAccount | null }) {
  const [initial] = useState(() => {
    openWorkspaceFor(account)
    const arrived = loadInitialLibraryWithSharedProject()
    return account ? arrived : { ...arrived, notice: arrived.notice || signOutNotice() }
  })
  useLayoutEffect(() => setOpenWorkspace(account), [account])
  const [library, setLibrary] = useState<ProjectLibrary>(initial.library)
  const initialProject = initial.library.projects.find((candidate) => candidate.id === initial.library.activeProjectId) ?? initial.library.projects[0]
  const [activePath, setActivePath] = useState(initialProject.files[0].path)
  const [notice, setNotice] = useState(initial.notice)
  const [lessonLinks, setLessonLinks] = useState<LessonLinks>(() => loadLessonLinks())
  // "Start over" belongs to the welcome-back notice only; any other notice hides it.
  const [lessonReopen, setLessonReopen] = useState(initial.lessonReopen ?? null)
  const [welcomeVisible, setWelcomeVisible] = useState(() => !account && frontPageOnArrival(initial))
  // The front page can also be opened on purpose, from its link or the footer.
  const [aboutOpen, setAboutOpen] = useState(() => aboutOnArrival(initial))
  const [localBackupAvailable, setLocalBackupAvailable] = useState<boolean | null>(null)
  const [showArchived, setShowArchived] = useState(isArchived(initialProject))
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [editorExpanded, setEditorExpanded] = useState(false)
  const [projectActionsOpen, setProjectActionsOpen] = useState(false)
  const [copyDialogOpen, setCopyDialogOpen] = useState(false)
  const [copyDestinationId, setCopyDestinationId] = useState<string | null>(null)
  const [copySubmitting, setCopySubmitting] = useState(false)
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null)
  const [pendingCheckpoint, setPendingCheckpoint] = useState<ProjectCheckpoint | null>(null)
  const [fileDialog, setFileDialog] = useState<FileDialogState | null>(null)
  const [fileDialogError, setFileDialogError] = useState('')
  const [shareDialog, setShareDialog] = useState<ShareDialogState>(null)
  const [promptProject, setPromptProject] = useState<Pick<SavedProject, 'id' | 'title'> | null>(null)
  const [workspaceTransferOpen, setWorkspaceTransferOpen] = useState(false)
  /** Projects made here with nobody signed in, while this account is asked about them. */
  const [offered, setOffered] = useState<SavedProject[]>([])
  const [activeOrganizationId, setActiveOrganizationId] = useState<string | null>(null)
  const [orgMembers, setOrgMembers] = useState<CloudOrgMember[]>([])
  const [orgMembersLoading, setOrgMembersLoading] = useState(false)
  const [orgMembersError, setOrgMembersError] = useState('')
  const [orgMembersReloadRevision, setOrgMembersReloadRevision] = useState(0)
  const [orgInvitations, setOrgInvitations] = useState<CloudOrgInvitation[]>([])
  /** Whether the server can send email. Null until it says so, and nothing can be sent before that. */
  const [emailAvailable, setEmailAvailable] = useState<boolean | null>(null)
  const [orgInvitationsFailed, setOrgInvitationsFailed] = useState(false)
  const [orgInvitationsReloadRevision, setOrgInvitationsReloadRevision] = useState(0)
  /** The invitation being sent again, or `new` while new ones are sent. A second click would replace the links. */
  const [invitationSending, setInvitationSending] = useState<number | 'new' | null>(null)
  /** The same, known at once: two clicks can come before the page is drawn again. */
  const invitationSendingRef = useRef(false)
  const [auditEvents, setAuditEvents] = useState<CloudAuditEvent[]>([])
  const [inviteEmailDraft, setInviteEmailDraft] = useState('')
  const [inviteRoleDraft, setInviteRoleDraft] = useState<CloudOrgInvitation['role']>('student')
  const [schoolYearDraft, setSchoolYearDraft] = useState('')
  const [lastInviteUrl, setLastInviteUrl] = useState('')
  const [classroomTab, setClassroomTab] = useState<ClassroomTab>('review')
  const [memberSearchDraft, setMemberSearchDraft] = useState('')
  const [pendingInvitationToken, setPendingInvitationToken] = useState(() => readHashParam('invite'))
  const [pendingInvitation, setPendingInvitation] = useState<CloudOrgInvitation | null>(null)
  const [invitationAccepting, setInvitationAccepting] = useState(false)
  /** The server could not confirm the student's email address just now, so they may try again. */
  const [invitationError, setInvitationError] = useState('')
  const [invitationRefused, setInvitationRefused] = useState(false)
  const [instructorPanelOpen, setInstructorPanelOpen] = useState(false)
  const [reviewProject, setReviewProject] = useState<SavedProject | null>(null)
  const [orgCreateOpen, setOrgCreateOpen] = useState(false)
  const [orgNameDraft, setOrgNameDraft] = useState('')
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => loadThemePreference())
  const [colorModePreference, setColorModePreference] = useState<ColorModePreference>(() => loadColorModePreference())
  const [checkpoints, setCheckpoints] = useState<ProjectCheckpoint[]>(() => loadLocalCheckpoints(initialProject.id))
  const [checkpointMenuOpen, setCheckpointMenuOpen] = useState(false)
  const [mobileTab, setMobileTab] = useState<MobileTab>(initial.openCode ? 'code' : 'home')
  const [learningSidecarOpen, setLearningSidecarOpen] = useState(false)
  const [learningTab, setLearningTab] = useState<LearningTab>('guide')
  const [languageGuideKind, setLanguageGuideKind] = useState<ProjectKind>(initialProject.kind)
  const [languageGuideProjectKind, setLanguageGuideProjectKind] = useState<ProjectKind>(initialProject.kind)
  const [languageGuideTopicId, setLanguageGuideTopicId] = useState<string | null>(null)
  const [guideNavigationRevision, setGuideNavigationRevision] = useState(0)
  const [learningCoachContext, setLearningCoachContext] = useState<ErrorCoachContext>(null)
  const [shownPlace, setShownPlace] = useState<ErrorPlace | null>(null)
  const [practiceResult, setPracticeResult] = useState<PracticeCheckResult | null>(null)
  const [practiceChecking, setPracticeChecking] = useState(false)
  const [completedPracticeIds, setCompletedPracticeIds] = useState(() => completedPracticeChallengeIds())
  const [practiceLabFocusChallengeId, setPracticeLabFocusChallengeId] = useState<string | null>(null)
  const [hasImportedServerShare, setHasImportedServerShare] = useState(() => !new URLSearchParams(window.location.hash.replace(/^#/, '')).has('share'))
  const [hasLoadedCloudProjects, setHasLoadedCloudProjects] = useState(false)
  const [cloudSaveStatuses, setCloudSaveStatuses] = useState<Record<string, CloudSaveStatus>>({})
  const [runnerInstanceKeys, setRunnerInstanceKeys] = useState<ReadonlyMap<string, string>>(() => new Map())
  const importInputRef = useRef<HTMLInputElement | null>(null)
  const workspaceRestoreInputRef = useRef<HTMLInputElement | null>(null)
  const skipRestorePersistenceRef = useRef({ library: false, theme: false, colorMode: false })
  const checkpointMenuRef = useRef<HTMLDetailsElement | null>(null)
  const syncTimersRef = useRef<Map<string, number>>(new Map())
  // The save or restore each project is waiting on. One at a time: a save that crosses a restore is
  // refused by the server and would open a conflict copy over the restored text.
  const projectRequestsRef = useRef<Map<string, Promise<unknown>>>(new Map())
  const syncRetryCountsRef = useRef<Map<string, number>>(new Map())
  const syncCloudProjectRef = useRef<(projectId: string) => Promise<void>>(async () => {})
  const replacingCloudIdRef = useRef(false)
  /** Local IDs that a first cloud save replaced, for edits made before the page has caught up. */
  const replacedProjectIdsRef = useRef(new Map<string, string>())
  /** The key of each copy that was asked for and is not here yet. */
  const copyKeysRef = useRef(new Map<string, string>())
  /** Project versions the server refused, and the conflict copy that took over their text. */
  const refusedVersionsRef = useRef(new Map<string, string>())
  const suppressNextCloudLoadNoticeRef = useRef(false)
  const acceptingInvitationTokenRef = useRef<string | null>(null)
  const libraryRef = useRef(library)
  /** The classroom on screen now. An answer that took a while can belong to another one. */
  const openOrganizationRef = useRef(activeOrganizationId)
  /** Counts the times one was opened: coming back to a classroom is a new visit, with answers of its own. */
  const visitRef = useRef(0)
  useEffect(() => {
    openOrganizationRef.current = activeOrganizationId
    visitRef.current += 1
  }, [activeOrganizationId])
  const [tabLibrary] = useState(() => createTabLibrary())
  const [accountLibrary] = useState(() => account && createAccountLibrary(account.id))
  // The library that storage is known to hold, and the one this tab took from other tabs without a change of its own.
  const savedLibraryRef = useRef<ProjectLibrary | null>(null)
  const settledLibraryRef = useRef<ProjectLibrary | null>(null)
  const putBackTimerRef = useRef(0)
  const accountModeRef = useRef<'waiting' | 'guest' | null>(null)
  const conflictCopiesRef = useRef(new Map<string, string>())
  // Goes up when another tab has saved.
  const [storageChanges, setStorageChanges] = useState(0)
  // The last cloud restore, and how many of them the page shows. Letters typed before it was shown are not kept.
  const restoreRef = useRef({ projectId: '', count: 0 })
  const [textRevision, setTextRevision] = useState(0)
  const checkpointRequestIdRef = useRef(0)
  const pendingPracticeCheckRef = useRef<PendingPracticeCheck | null>(null)
  // The last finished run, for Get a hint. Like the output panel, it lives in memory only.
  const lastRunRef = useRef<HintRunRecord | null>(null)
  // The files the running program was given; the learner may edit while it runs.
  const runStartRef = useRef<{ projectId: string; filesSignature: string } | null>(null)
  const practiceCheckWatchdogRef = useRef<number | null>(null)
  const { isSignedIn, isLoading: authLoading, user, organizations, syncSession, unconfirmed, cloudAuth } = useAuthContext()
  // A learner who arrived from a project or lesson link keeps that message (and its Start over) over the cloud-load summary,
  // and so does one who has just joined a class.
  const showCloudLoadNotice = useCallback((message: string) => {
    setNotice((current) => ((initial.notice && current === initial.notice) || current.startsWith('Joined ') ? current : message))
  }, [initial.notice])
  // Start from storage, not state: another tab may have opened a different lesson link since this one loaded.
  const updateLessonLinks = useCallback((update: (current: LessonLinks) => LessonLinks) => {
    const current = loadLessonLinks()
    const next = update(current)
    if (next !== current) saveLessonLinks(next)
    setLessonLinks(next)
  }, [])
  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key === null || event.key === storageKey(LESSON_LINKS_STORAGE_KEY)) setLessonLinks(loadLessonLinks())
      // Theme and Color-safe are shared with the labs, which can change them in another tab.
      if (event.key === null || event.key === THEME_STORAGE_KEY) setThemePreference(loadThemePreference())
      if (event.key === null || event.key === COLOR_MODE_STORAGE_KEY) setColorModePreference(loadColorModePreference())
    }
    window.addEventListener('storage', refresh)
    return () => window.removeEventListener('storage', refresh)
  }, [])
  const cloudEnabled = e2eAuthEnabled || hasClerkPublishableKey(import.meta.env.VITE_CLERK_PUBLISHABLE_KEY)
  const editorFontSize = useResponsiveEditorFontSize()
  const systemDark = useSystemDarkMode()
  const project = reviewProject ?? library.projects.find((candidate) => candidate.id === library.activeProjectId) ?? library.projects[0]
  const instanceKey = projectInstanceKey(runnerInstanceKeys, project.id)
  // Every prompt asks about the project that was open when it opened. When another one takes its place,
  // for instance because another tab deleted it, the prompt goes away with it.
  const promptOpen = Boolean(confirmAction || fileDialog || shareDialog || copyDialogOpen || projectActionsOpen)
  const promptIsSettled = copySubmitting || shareDialog?.stage === 'ready'
  if (!promptOpen && promptProject) setPromptProject(null)
  if (promptOpen && !promptProject) setPromptProject({ id: project.id, title: project.title })
  if (promptOpen && promptProject && promptProject.id !== project.id && !promptIsSettled) {
    setConfirmAction(null)
    setPendingCheckpoint(null)
    setFileDialog(null)
    setFileDialogError('')
    setShareDialog(null)
    setCopyDialogOpen(false)
    setProjectActionsOpen(false)
    setPromptProject(null)
    setNotice(`“${promptProject.title}” is no longer open here, so nothing was changed.`)
  }
  // The guide follows the open project's language; a topic from another language only lasts until the project changes.
  if (languageGuideProjectKind !== project.kind) {
    setLanguageGuideProjectKind(project.kind)
    setLanguageGuideKind(project.kind)
    setLanguageGuideTopicId(null)
  }
  const clearPracticeCheckWatchdog = useCallback(() => {
    if (practiceCheckWatchdogRef.current !== null) window.clearTimeout(practiceCheckWatchdogRef.current)
    practiceCheckWatchdogRef.current = null
  }, [])
  const clearPendingPracticeCheck = useCallback(() => {
    clearPracticeCheckWatchdog()
    pendingPracticeCheckRef.current = null
    setPracticeChecking(false)
    setPracticeResult(null)
  }, [clearPracticeCheckWatchdog])
  const openLanguageGuide = useCallback((topicId: string | null = null, requestedKind: ProjectKind = project.kind) => {
    setLanguageGuideKind(requestedKind)
    setLanguageGuideTopicId(topicId)
    setGuideNavigationRevision((revision) => revision + 1)
    setLearningTab('guide')
    setLearningSidecarOpen(true)
  }, [project.kind])
  const openPracticeLab = useCallback(() => {
    setPracticeLabFocusChallengeId(null)
    setLearningTab('practice')
    setLearningSidecarOpen(true)
  }, [])
  const openPracticeLabAtChallenge = useCallback((challengeId: string) => {
    setPracticeLabFocusChallengeId(challengeId)
    setLearningTab('practice')
    setLearningSidecarOpen(true)
  }, [])
  const handleErrorAdviceChange = useCallback((context: ErrorCoachContext) => {
    setLearningCoachContext(context)
    if (context && typeof window.matchMedia === 'function' && !window.matchMedia(COACH_WAITS_QUERY).matches) {
      setLearningTab('coach')
      setLearningSidecarOpen(true)
    }
  }, [])
  const fileDialogRef = useModalFocus<HTMLElement>(Boolean(fileDialog), () => {
    setFileDialog(null)
    setFileDialogError('')
  })
  // Each time Share opens or closes, however it closes, earlier share requests become stale.
  const shareSessionRef = useRef(0)
  const shareIsOpen = Boolean(shareDialog)
  useLayoutEffect(() => { shareSessionRef.current += 1 }, [shareIsOpen])
  const closeShareDialog = useCallback(() => setShareDialog(null), [])
  const shareDialogRef = useModalFocus<HTMLElement>(Boolean(shareDialog), closeShareDialog)
  const workspaceTransferDialogRef = useModalFocus<HTMLElement>(workspaceTransferOpen, () => setWorkspaceTransferOpen(false))
  const orgDialogRef = useModalFocus<HTMLElement>(orgCreateOpen, () => setOrgCreateOpen(false))
  const projectActionsDialogRef = useModalFocus<HTMLElement>(projectActionsOpen, () => setProjectActionsOpen(false))
  const copyDialogRef = useModalFocus<HTMLElement>(copyDialogOpen, () => {
    if (!copySubmitting) setCopyDialogOpen(false)
  })
  const confirmDialogRef = useModalFocus<HTMLElement>(Boolean(confirmAction), () => {
    setConfirmAction(null)
    setPendingCheckpoint(null)
  })

  const currentPracticeChallengeId = useMemo(() => practiceChallengeIdForProject(project.id), [project.id])
  const { module: practiceLab, state: practiceLabState, retry: retryPracticeLab } = practiceLabModule.useModule(Boolean(currentPracticeChallengeId))
  const currentPracticeChallenge = practiceLab?.practiceChallengeById(currentPracticeChallengeId) ?? null
  const nextPracticeChallenge = practiceLab && currentPracticeChallenge && practiceResult?.passed
    ? practiceLab.nextIncompletePracticeChallenge(currentPracticeChallenge, new Set([...completedPracticeIds, currentPracticeChallenge.id]))
    : null
  const activeFile = project.files.find((file) => file.path === activePath) ?? project.files[0]
  const entryFile = project.files.find((file) => file.path === project.entryPath) ?? project.files[0]
  const activeProjects = library.projects.filter((candidate) => !isArchived(candidate))
  const archivedProjects = library.projects.filter(isArchived)
  const activeContextProjects = activeProjects.filter((candidate) => projectContextMatches(candidate, activeOrganizationId))
  const archivedContextProjects = archivedProjects.filter((candidate) => projectContextMatches(candidate, activeOrganizationId))
  const visibleProjects = showArchived ? archivedContextProjects : activeContextProjects
  const checkpointMenuIsOpen = checkpointMenuOpen
  const changeMobileTab = (nextTab: MobileTab) => {
    setMobileTab(nextTab)
    setCheckpointMenuOpen(nextTab === 'history')
  }
  /** On a phone, from the learning tools: to the code, at the line that failed when they were about that. */
  const backToCode = () => {
    const place = learningTab === 'coach' || mobileTab !== 'code' ? errorPlace(learningCoachContext?.advice.location) : null
    setLearningSidecarOpen(false)
    changeMobileTab('code')
    if (!place || learningCoachContext?.kind !== project.kind || !project.files.some(({ path }) => path === place.path)) return
    setActivePath(place.path)
    setShownPlace(place)
  }
  const openSqlFile = (path: string) => {
    setActivePath(path)
    changeMobileTab('code')
  }
  const optimisticInvitationOrganization = pendingInvitation?.organization && activeOrganizationId === String(pendingInvitation.organization.id)
    ? {
        id: pendingInvitation.organization.id,
        name: pendingInvitation.organization.name,
        slug: pendingInvitation.organization.slug,
        role: pendingInvitation.role,
        school_year: null,
        archived_at: null,
      }
    : null
  const activeOrganization = organizations.find((organization) => String(organization.id) === activeOrganizationId) ?? optimisticInvitationOrganization
  const projectCopyDestinations: ProjectCopyDestination[] = [
    { id: null, label: 'Personal projects', description: 'Only you can access this copy.' },
    ...organizations
      .filter((organization) => !organization.archived_at)
      .map((organization) => ({
        id: String(organization.id),
        label: organization.name,
        description: organization.role === 'student'
          ? 'Private to you and this classroom’s instructors.'
          : 'Private to you inside this classroom workspace.',
      })),
  ]
  const workspaceIsSettling = cloudEnabled && authLoading
  const canUseInstructorPanel = activeOrganization?.role === 'instructor' || activeOrganization?.role === 'owner' || user?.role === 'admin'
  const canInviteOrgMembers = activeOrganization?.role === 'instructor' || activeOrganization?.role === 'owner' || user?.role === 'admin'
  const canManageOrgMembers = activeOrganization?.role === 'owner' || user?.role === 'admin'
  const canCreateOrganization = user?.role === 'admin' || user?.role === 'mentor'
  const workspaceArchived = Boolean(activeOrganization?.archived_at)
  const ownsProject = !account || !project.owner || project.owner.id === account.id
  const canEditProject = ownsProject && !workspaceArchived
  const currentProjectOwnerLabel = projectOwnerLabel(project, account?.id)
  const manyInvited = inviteEmailDraft.split(/[\s,;]+/).filter(Boolean).length > 1
  const inviteButtonLabel = emailAvailable === null
    ? (orgInvitationsFailed ? 'Invite' : 'Loading…')
    : invitationSending === 'new'
      ? (emailAvailable ? 'Sending…' : 'Creating…')
      : `${emailAvailable ? 'Send invite' : 'Create link'}${manyInvited ? 's' : ''}`
  const pendingInvitations = orgInvitations.filter((invitation) => !invitation.accepted_at)
  const memberSearch = memberSearchDraft.trim().toLowerCase()
  const filteredOrgMembers = orgMembers.filter((member) => {
    if (!memberSearch) return true
    return [member.full_name, member.email, member.organization_role]
      .some((value) => value.toLowerCase().includes(memberSearch))
  })
  const inviteRequiresAuth = Boolean(pendingInvitationToken && pendingInvitation && !isSignedIn && !unconfirmed)
  const invitationProblem = isSignedIn ? invitationError : unconfirmed?.message
  const currentCloudSaveStatus = cloudSaveStatuses[project.id]
  const cloudSaveLabel = currentCloudSaveStatus === 'saving'
    ? 'Saving to cloud'
    : currentCloudSaveStatus === 'pending'
      ? 'Waiting to save'
      : currentCloudSaveStatus === 'offline'
        ? 'Offline · local copy safe'
        : currentCloudSaveStatus === 'unconfirmed'
          ? 'Not confirmed · edit or reconnect to try again'
          : currentCloudSaveStatus === 'failed'
            ? 'Cloud save failed · local copy safe'
            : currentCloudSaveStatus === 'conflict'
              ? 'Save conflict · local copy safe'
              : currentCloudSaveStatus === 'saved'
                ? 'Saved to cloud + local backup'
                : 'Checking cloud save'
  const workspaceSaveLabel = reviewProject
    ? 'Cloud project'
    : localBackupAvailable === null
      ? 'Checking local backup…'
      : localBackupAvailable
        ? (isSignedIn ? cloudSaveLabel : 'Autosaved locally')
        : isSignedIn
          ? `${currentCloudSaveStatus === 'saved' ? 'Saved to cloud' : cloudSaveLabel.split(' · ')[0]} · local backup unavailable`
          : 'Local backup unavailable'
  const canAccessProjectFeedback = canViewProjectFeedback(project, isSignedIn, user?.id, canUseInstructorPanel)
  const resolvedTheme = themePreference === 'system'
    ? (systemDark ? 'dark' : 'light')
    : themePreference
  const legacySite = isLegacySiteHost()
  const workspaceDescription = activeOrganization
    ? `${activeOrganization.role} workspace${activeOrganization.school_year ? ` · ${activeOrganization.school_year}` : ''}${workspaceArchived ? ' · archived and read-only' : ''}. Teacher-only projects are visible to instructors.`
    : 'Your own projects, separate from any classroom or organization.'

  const updateCloudSaveStatus = useCallback((projectId: string, status: CloudSaveStatus) => {
    setCloudSaveStatuses((current) => current[projectId] === status ? current : { ...current, [projectId]: status })
  }, [])

  const scheduleCloudSave = useCallback((projectId: string, delay = 900) => {
    const existingTimer = syncTimersRef.current.get(projectId)
    if (existingTimer) window.clearTimeout(existingTimer)

    const timer = window.setTimeout(() => {
      syncTimersRef.current.delete(projectId)
      void syncCloudProjectRef.current(projectId)
    }, delay)
    syncTimersRef.current.set(projectId, timer)
  }, [])

  const syncCloudProject = useCallback(async (projectId: string) => {
    if (!accountLibrary || !isSignedIn || !hasLoadedCloudProjects) return
    if (!navigator.onLine) {
      updateCloudSaveStatus(projectId, 'offline')
      return
    }
    // A pagehide or online flush starts this sync directly; drop the queued debounce for the
    // same project so it does not send a second save afterwards.
    const pendingTimer = syncTimersRef.current.get(projectId)
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer)
      syncTimersRef.current.delete(projectId)
    }
    if (projectRequestsRef.current.has(projectId)) {
      scheduleCloudSave(projectId, 150)
      return
    }

    const projectToSave = libraryRef.current.projects.find((candidate) => candidate.id === projectId)
    if (!projectToSave || (projectToSave.owner && projectToSave.owner.id !== account?.id)) return
    // This page made it only because the list was empty. The answer may put work of the learner's own there.
    if (offered.length > 0 && projectToSave === initial.spare) return
    // The cloud has this version already. Letters typed during a refused save queue another one, and
    // sending the other tab's version back would get that tab refused in turn.
    if (!accountLibrary.isUnsent(projectToSave)) {
      updateCloudSaveStatus(projectId, 'saved')
      return
    }

    updateCloudSaveStatus(projectId, 'saving')

    accountLibrary.sending(projectToSave)
    noteSent(projectToSave)
    const isOurs = (inAccount: SavedProject) => sameText(inAccount, projectToSave) || wasSent(projectId, inAccount)
    const create = async () => {
      const res = await api.createProject(projectToSave)
      const madeBefore = res.status === 200 ? res.data : null
      const here = madeBefore && libraryRef.current.projects.find(({ id }) => id === madeBefore.id)
      if (!madeBefore || (isOurs(madeBefore) && !(here && accountLibrary.isUnsent(here, madeBefore)))) return res
      // Someone went on with that one. This text becomes a project of its own.
      return api.createProject(projectToSave, crypto.randomUUID())
    }
    const request = isCloudProjectId(projectId) ? api.updateProject(projectToSave) : create()
    projectRequestsRef.current.set(projectId, request)
    // Whoever waits for this request goes on only when its answer has been taken in.
    try {
      const res = await request
      // Another tab, or a save whose answer never arrived, may have saved this very text already, or an earlier one of this tab.
      const savedProject = res.data ?? (res.conflictProject && isOurs(res.conflictProject) ? res.conflictProject : null)
      if (showsAccountText(res)) forgetSent(projectId)
      if (!savedProject) {
        if (res.code === 'project_conflict') {
          syncRetryCountsRef.current.delete(projectId)
          const serverProject = res.conflictProject
          if (serverProject) {
            const conflictCopy = createConflictCopy(projectToSave)
            preservePracticeConflictLinks(projectId, conflictCopy.id, serverProject.id)
            copyPreviewNote(projectId, conflictCopy.id)
            if (libraryRef.current.activeProjectId === projectId) clearPendingPracticeCheck()
            // The copy takes the learner's newest text, not the text that was sent, and it takes over the
            // open editor. Letters typed before it is drawn follow it there.
            refusedVersionsRef.current.set(versionKey(projectToSave), conflictCopy.id)
            setRunnerInstanceKeys((current) => remapRunnerInstanceKey(current, projectId, conflictCopy.id))
            const applyConflict = (current: ProjectLibrary): ProjectLibrary => {
              const newest = current.projects.find((candidate) => candidate.id === projectId) ?? projectToSave
              // Its own time of change, so the copy's first save can tell if letters came after it.
              const { updatedAt } = newest
              const { id, createdAt } = conflictCopy
              return {
                activeProjectId: current.activeProjectId === projectId ? conflictCopy.id : current.activeProjectId,
                projects: [
                  { ...createConflictCopy(newest), id, createdAt, updatedAt },
                  ...current.projects.map((candidate) => candidate.id === projectId ? serverProject : candidate),
                ],
              }
            }
            accountLibrary.confirm(serverProject)
            libraryRef.current = applyConflict(libraryRef.current)
            setLibrary(applyConflict)
            setCloudSaveStatuses((current) => {
              const next = { ...current }
              delete next[projectId]
              next[serverProject.id] = 'saved'
              next[conflictCopy.id] = 'pending'
              return next
            })
            scheduleCloudSave(conflictCopy.id, 0)
            setNotice('Another tab saved first. Your version is safe in a new private Conflict Copy, and the latest server version was restored.')
          } else {
            updateCloudSaveStatus(projectId, 'conflict')
            setNotice('Cloud save conflict: your local copy is safe. Export it before reloading.')
          }
          return
        }

        const retryCount = syncRetryCountsRef.current.get(projectId) ?? 0
        const retryDelay = CLOUD_SAVE_RETRY_DELAYS[retryCount]
        // The project has gone from the account, and its newest text is there as another one, such as a copy: nothing to warn about.
        const newest = libraryRef.current.projects.find(({ id }) => id === projectId) ?? projectToSave
        const isSafe = res.status === 404 && libraryRef.current.projects.some((other) => other.id !== projectId && isCloudProjectId(other.id)
          && other.owner?.id === account?.id && !accountLibrary.isUnsent(other) && sameProjectContent(other, newest))
        if (retryDelay) {
          syncRetryCountsRef.current.set(projectId, retryCount + 1)
          updateCloudSaveStatus(projectId, 'pending')
          scheduleCloudSave(projectId, retryDelay)
          if (!isSafe) setNotice(`${problem('Cloud save failed', res)}. Your local copy is safe; retry ${retryCount + 1} of ${CLOUD_SAVE_RETRY_DELAYS.length} is scheduled.`)
        } else {
          updateCloudSaveStatus(projectId, res.code === 'no_answer' ? 'unconfirmed' : 'failed')
          if (!isSafe) setNotice(`${problem(`Cloud save failed after ${CLOUD_SAVE_RETRY_DELAYS.length} retries`, res)}. Your local copy is safe; edit again or reconnect to retry.`)
        }
        return
      }

      syncRetryCountsRef.current.delete(projectId)
      if (savedProject.id !== projectId) {
        replacedProjectIdsRef.current.set(projectId, savedProject.id)
        // Letters typed since it was sent are in the account's project too.
        rememberRemoval(libraryRef.current.projects.find(({ id }) => id === projectId) ?? projectToSave, savedProject.id)
        copyPreviewNote(projectId, savedProject.id)
        setPromptProject((current) => current?.id === projectId ? { ...current, id: savedProject.id } : current)
        setRunnerInstanceKeys((current) => remapRunnerInstanceKey(current, projectId, savedProject.id))
        if (lastRunRef.current?.projectId === projectId) lastRunRef.current = { ...lastRunRef.current, projectId: savedProject.id }
        if (runStartRef.current?.projectId === projectId) runStartRef.current = { ...runStartRef.current, projectId: savedProject.id }
      }
      const latestProject = libraryRef.current.projects.find((candidate) => candidate.id === projectId)
      // Compared by its text: two edits can carry the same time.
      const isEarlierText = (Boolean(res.conflictProject) || !isCloudProjectId(projectId)) && !sameText(savedProject, projectToSave)
      const isAsSent = (latest: SavedProject) => !isEarlierText && fingerprint(latest) === fingerprint(projectToSave)
      const changedWhileSaving = Boolean(latestProject && !isAsSent(latestProject))
      // Newer edits win over the copy that was sent, including a letter typed since the last render.
      const withSavedDetails = (latest: SavedProject): SavedProject => isAsSent(latest)
        ? savedProject
        : {
            ...latest,
            id: savedProject.id,
            owner: savedProject.owner,
            organization: savedProject.organization,
            organizationId: savedProject.organizationId,
            lockVersion: savedProject.lockVersion,
          }
      const projectNeedingAnotherSave = latestProject && changedWhileSaving ? withSavedDetails(latestProject) : null
      // Deleted here meanwhile, there is nothing to replace, and the account's copy stays.
      const applySave = (current: ProjectLibrary): ProjectLibrary => !current.projects.some(({ id }) => id === projectId) ? current : ({
        activeProjectId: current.activeProjectId === projectId ? savedProject.id : current.activeProjectId,
        // After a reload, the list can have the account's copy of a new project beside it.
        projects: current.projects.filter(({ id }) => id !== savedProject.id || id === projectId).map((candidate) => candidate.id === projectId ? withSavedDetails(candidate) : candidate),
      })
      accountLibrary.confirm(savedProject)
      if (savedProject.id !== projectId) replaceCheckpointProjectId(projectId, savedProject.id)
      libraryRef.current = applySave(libraryRef.current)
      setLibrary(applySave)

      if (savedProject.id !== projectId) {
        replacePracticeProjectId(projectId, savedProject.id)
        updateLessonLinks((current) => replaceLessonProjectId(current, projectId, savedProject.id))
        setLessonReopen((current) => current?.projectId === projectId ? { ...current, projectId: savedProject.id } : current)
        pendingPracticeCheckRef.current = remapPendingPracticeCheck(pendingPracticeCheckRef.current, projectId, savedProject.id)
        setCloudSaveStatuses((current) => {
          const next = { ...current }
          delete next[projectId]
          next[savedProject.id] = projectNeedingAnotherSave ? 'pending' : 'saved'
          return next
        })
      }

      if (projectNeedingAnotherSave) {
        updateCloudSaveStatus(projectNeedingAnotherSave.id, 'pending')
        scheduleCloudSave(projectNeedingAnotherSave.id, 0)
      } else {
        updateCloudSaveStatus(savedProject.id, 'saved')
      }
    } finally {
      projectRequestsRef.current.delete(projectId)
    }
  }, [account?.id, accountLibrary, clearPendingPracticeCheck, hasLoadedCloudProjects, initial.spare, isSignedIn, offered.length, scheduleCloudSave, updateCloudSaveStatus, updateLessonLinks])
  useEffect(() => {
    syncCloudProjectRef.current = syncCloudProject
  }, [syncCloudProject])

  const activateProject = (nextProject: SavedProject) => {
    clearPendingPracticeCheck()
    setReviewProject(null)
    setLibrary((current) => ({ ...current, activeProjectId: nextProject.id }))
    setActivePath(nextProject.files[0].path)
    setCheckpointMenuOpen(false)
  }

  const activateFallbackProject = (projects: SavedProject[], archivedView = showArchived) => {
    clearPendingPracticeCheck()
    setReviewProject(null)
    const preferred = projects.find((candidate) => (archivedView ? isArchived(candidate) : !isArchived(candidate))) ?? projects[0]
    if (preferred) {
      setLibrary({ activeProjectId: preferred.id, projects })
      setActivePath(preferred.files[0].path)
      return
    }

    const fallback = createProject(project.kind)
    setLibrary({ activeProjectId: fallback.id, projects: [fallback] })
    setActivePath(fallback.files[0].path)
  }

  /** Shows what a look at storage changed, and says so when it touched this tab's own work. */
  const takeSyncResult = useCallback((before: ProjectLibrary, { library: next, copies, removed, saved, failed }: SyncResult) => {
    settledLibraryRef.current = failed ? null : next
    if (saved) savedLibraryRef.current = next
    if (next === before) return
    libraryRef.current = next
    setLibrary((current) => current === before ? next : withTypedSince(next, before, current, copies))
    if (next.activeProjectId !== before.activeProjectId) clearPendingPracticeCheck()
    copies.forEach((copyId, projectId) => {
      conflictCopiesRef.current.set(projectId, copyId)
      copyPreviewNote(projectId, copyId)
      preservePracticeConflictLinks(projectId, copyId, projectId)
    })
    // The copy takes over the open editor and its running program.
    if (copies.size > 0) setRunnerInstanceKeys((current) => [...copies].reduce((keys, [projectId, copyId]) => remapRunnerInstanceKey(keys, projectId, copyId), current))
    const open = removed.find(({ id }) => id === before.activeProjectId)
    if (copies.size > 0) setNotice('Another tab changed the same project. Your version is safe in a new Conflict Copy.')
    else if (open) {
      const removal = removalOf(open, readRemovals())
      const inAccount = removal ? removal.movedTo : isCloudProjectId(open.id)
      setNotice(inAccount ? `“${open.title}” is in an account now. Sign in to open it.` : `“${open.title}” was deleted in another tab.`)
    }
  }, [clearPendingPracticeCheck])

  const putBackWork = useCallback(() => {
    window.clearTimeout(putBackTimerRef.current)
    putBackTimerRef.current = 0
    const before = libraryRef.current
    const result = tabLibrary.putBack(before)
    takeSyncResult(before, result)
    if (result.saved || result.failed) setLocalBackupAvailable(result.saved)
  }, [tabLibrary, takeSyncResult])

  /** Brings in what other tabs have saved, before the caller changes the list. */
  const takeStoredProjects = useCallback(() => {
    const before = libraryRef.current
    takeSyncResult(before, { ...tabLibrary.merge(before), saved: false, failed: true })
  }, [tabLibrary, takeSyncResult])

  /** Saves the library, and says whether another tab's save still has to be put right. */
  const saveLibrary = useCallback((current: ProjectLibrary) => {
    // An account's list: the cloud settles what its tabs do, and the list keeps what the cloud does not have.
    if (accountLibrary) {
      // Its owner signed out in another tab, and this workspace is about to close. Nothing more goes into it.
      if (!isSignedIn && accountLeft()) {
        window.dispatchEvent(new Event('storage'))
        return false
      }
      const { saved, copies } = accountLibrary.save(current, isSignedIn && navigator.onLine)
      if (saved) savedLibraryRef.current = current
      queueMicrotask(() => setLocalBackupAvailable(saved))
      if (copies.length > 0) {
        copies.forEach((copy) => noteCopy(copy))
        const withCopies = (latest: ProjectLibrary) => ({ ...latest, projects: [...copies, ...latest.projects] })
        libraryRef.current = withCopies(libraryRef.current)
        queueMicrotask(() => {
          setLibrary(withCopies)
          copies.forEach(({ id }) => scheduleCloudSave(id))
          setNotice('Another tab changed the same project. Its version is safe in a new Conflict Copy.')
        })
      }
      return false
    }
    const mode = authLoading ? 'waiting' : 'guest'
    const previousMode = accountModeRef.current
    accountModeRef.current = mode
    if (mode === 'guest' && previousMode !== 'guest') tabLibrary.signedOut(current, false)
    // Learning that nobody is signed in is no reason to save. The first save and one that failed start from null.
    const hasNews = current !== settledLibraryRef.current
    const result = tabLibrary.sync(current, hasNews, mode === 'waiting')
    takeSyncResult(current, result)
    if (hasNews || result.copies.size > 0) setLocalBackupAvailable(result.saved)
    return result.behind
  }, [accountLibrary, authLoading, isSignedIn, scheduleCloudSave, tabLibrary, takeSyncResult])

  useEffect(() => {
    if (!accountLibrary) return undefined
    const leave = () => accountLibrary.leave(libraryRef.current)
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('pagehide', leave)
      accountLibrary.leave(libraryRef.current, handedBackIds())
    }
  }, [accountLibrary])

  // With the drawing. A moment later it would undo a letter typed since, and the next one would not fit.
  useLayoutEffect(() => { libraryRef.current = library }, [library])
  useEffect(() => {
    noteShown(library.projects)
    if (skipRestorePersistenceRef.current.library) {
      skipRestorePersistenceRef.current.library = false
      if (!account) tabLibrary.wroteElsewhere(library)
    }
    if (!saveLibrary(library)) return
    // A tab that does not merge first overwrote this one's work. Put it back once that tab is quiet.
    putBackTimerRef.current = window.setTimeout(putBackWork, PUT_BACK_DELAY_MS)
    return () => window.clearTimeout(putBackTimerRef.current)
  }, [account, library, putBackWork, saveLibrary, storageChanges, tabLibrary])

  // Signed out, this tab looks again when another one has saved, and when browser Back brings it back from memory.
  useEffect(() => {
    if (account) return undefined
    let timer = 0
    const look = () => { timer = 0; setStorageChanges((count) => count + 1) }
    const heard = (event: StorageEvent) => {
      if (event.key === PROJECT_LIBRARY_STORAGE_KEY) timer ||= window.setTimeout(look, 100)
    }
    const shown = (event: PageTransitionEvent) => { if (event.persisted) look() }
    // The last chance to save what another tab has just overwritten.
    const leaving = () => { if (timer || putBackTimerRef.current) putBackWork() }
    window.addEventListener('storage', heard)
    window.addEventListener('pageshow', shown)
    window.addEventListener('pagehide', leaving)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('storage', heard)
      window.removeEventListener('pageshow', shown)
      window.removeEventListener('pagehide', leaving)
    }
  }, [account, putBackWork])

  useEffect(() => () => {
    clearPracticeCheckWatchdog()
    pendingPracticeCheckRef.current = null
  }, [clearPracticeCheckWatchdog])

  useEffect(() => {
    if (skipRestorePersistenceRef.current.theme) {
      skipRestorePersistenceRef.current.theme = false
      return
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themePreference)
    } catch {
      // Preferences can fall back to their defaults without interrupting the workspace.
    }
  }, [themePreference])

  useEffect(() => {
    const root = document.documentElement
    const previousTheme = root.getAttribute('data-theme')
    root.setAttribute('data-theme', resolvedTheme)
    // The browser and status bar follow the page background, including when the learner overrides the system theme.
    document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((meta) => {
      meta.setAttribute('content', THEME_COLORS[resolvedTheme])
    })

    return () => {
      if (previousTheme === null) root.removeAttribute('data-theme')
      else root.setAttribute('data-theme', previousTheme)
    }
  }, [resolvedTheme])

  useEffect(() => {
    if (skipRestorePersistenceRef.current.colorMode) {
      skipRestorePersistenceRef.current.colorMode = false
      return
    }
    try {
      localStorage.setItem(COLOR_MODE_STORAGE_KEY, colorModePreference)
    } catch {
      // Preferences can fall back to their defaults without interrupting the workspace.
    }
  }, [colorModePreference])

  useEffect(() => {
    const requestId = checkpointRequestIdRef.current + 1
    checkpointRequestIdRef.current = requestId
    let cancelled = false
    const isCurrentRequest = () => !cancelled && checkpointRequestIdRef.current === requestId && (reviewProject?.id ?? libraryRef.current.activeProjectId) === project.id

    Promise.resolve().then(() => {
      if (isCurrentRequest()) setCheckpoints(loadLocalCheckpoints(project.id))
    })

    if (isSignedIn && isCloudProjectId(project.id) && !reviewProject?.id) {
      api.getCheckpoints(project.id).then((res) => {
        // With those saved only here, for one made before the project had a number or when the cloud did not answer.
        if (isCurrentRequest() && res.data) setCheckpoints(newestCheckpoints(res.data, loadLocalCheckpoints(project.id)))
      })
    }

    return () => {
      cancelled = true
    }
  }, [isSignedIn, project.id, reviewProject?.id])

  useEffect(() => {
    if (hasImportedServerShare) return

    const shareToken = readHashParam('share')
    if (!shareToken) return

    api.getShare(shareToken).then((res) => {
      if (res.data) {
        const result = addImportedProject(libraryRef.current, res.data)
        clearPendingPracticeCheck()
        setLibrary(result.library)
        setActivePath(result.project.files[0].path)
        setShowArchived(false)
        changeMobileTab('code')
        setNotice(importNotice(result, res.data, 'link'))
        window.history.replaceState(null, '', window.location.pathname)
      } else {
        setNotice(`Could not import share: ${res.error || 'unknown error'}`)
      }
      setHasImportedServerShare(true)
    })
  }, [clearPendingPracticeCheck, hasImportedServerShare])

  useEffect(() => {
    if (!pendingInvitationToken) return

    api.getInvitation(pendingInvitationToken).then((res) => {
      if (res.data) {
        setPendingInvitation(res.data)
      } else {
        setNotice(`Could not load invitation: ${res.error || 'unknown error'}`)
        setPendingInvitationToken(null)
        clearHashParam('invite')
      }
    })
  }, [pendingInvitationToken])

  const acceptInvitation = useCallback((token: string) => {
    if (acceptingInvitationTokenRef.current === token) return

    acceptingInvitationTokenRef.current = token
    queueMicrotask(() => setInvitationAccepting(true))
    api.acceptInvitation(token).then(async (res) => {
      if (res.data) {
        await syncSession()
        setActiveOrganizationId(String(res.data.id))
        setPendingInvitationToken(null)
        setPendingInvitation(null)
        clearHashParam('invite')
        setNotice(`Joined ${res.data.name}.`)
      } else if (res.code === 'email_unconfirmed' && res.error) {
        setInvitationError(res.error)
      } else if (!res.status || res.status >= 500) {
        setInvitationError("We couldn't accept the invitation right now. Try again in a moment.")
      } else if (res.status === 403 && res.error) {
        setInvitationError(res.error)
        setInvitationRefused(true)
      } else {
        setNotice(`Could not accept invitation: ${res.error || 'unknown error'}`)
        setPendingInvitationToken(null)
      }
    }).finally(() => {
      acceptingInvitationTokenRef.current = null
      setInvitationAccepting(false)
    })
  }, [syncSession])

  const closeInvitation = () => {
    setPendingInvitationToken(null)
    clearHashParam('invite')
  }

  const tryInvitationAgain = (token: string) => {
    if (isSignedIn) acceptInvitation(token)
    else if (unconfirmed && !invitationAccepting) {
      setInvitationAccepting(true)
      // Once the account opens, its workspace accepts the invitation.
      void unconfirmed.retry().finally(() => setInvitationAccepting(false))
    }
  }

  useEffect(() => {
    if (pendingInvitationToken && isSignedIn && !invitationAccepting && !invitationError) acceptInvitation(pendingInvitationToken)
  }, [acceptInvitation, invitationAccepting, invitationError, isSignedIn, pendingInvitationToken])

  useEffect(() => {
    queueMicrotask(() => {
      setHasLoadedCloudProjects(false)
      setInstructorPanelOpen(false)
      setReviewProject(null)
      setClassroomTab('review')
      setOrgMembers([])
      setOrgMembersLoading(false)
      setOrgMembersError('')
      setOrgInvitations([])
      setOrgInvitationsFailed(false)
      setLastInviteUrl('')
    })
  }, [activeOrganizationId])

  useEffect(() => {
    if (!checkpointMenuOpen) return undefined

    const handlePointerDown = (event: PointerEvent) => {
      if (checkpointMenuRef.current?.contains(event.target as Node)) return
      setCheckpointMenuOpen(false)
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setCheckpointMenuOpen(false)
    }

    document.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [checkpointMenuOpen])

  useEffect(() => {
    if (!isSignedIn || !activeOrganizationId || !canUseInstructorPanel) return

    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setOrgMembersLoading(true)
      setOrgMembersError('')
    })
    api.getOrgMembers(activeOrganizationId).then((res) => {
      if (cancelled) return
      if (res.data) setOrgMembers(res.data)
      if (res.error) setOrgMembersError(`Could not load organization roster: ${res.error}`)
      setOrgMembersLoading(false)
    })

    return () => {
      cancelled = true
    }
  }, [activeOrganizationId, canUseInstructorPanel, isSignedIn, orgMembersReloadRevision])

  useEffect(() => {
    if (!isSignedIn || !activeOrganizationId || !canInviteOrgMembers) return

    let cancelled = false
    api.getOrgInvitations(activeOrganizationId).then((res) => {
      if (cancelled) return
      setOrgInvitationsFailed(!res.data)
      if (res.data) {
        setOrgInvitations(res.data.invitations)
        setEmailAvailable(res.data.emailAvailable)
      }
      if (res.error) setNotice(`Could not load invitations: ${res.error}`)
    })

    return () => {
      cancelled = true
    }
  }, [activeOrganizationId, canInviteOrgMembers, isSignedIn, orgInvitationsReloadRevision])

  useEffect(() => {
    if (!accountLibrary || !isSignedIn || hasLoadedCloudProjects) return
    const suppressLoadedNotice = suppressNextCloudLoadNoticeRef.current
    suppressNextCloudLoadNoticeRef.current = false
    const visit = visitRef.current

    api.getProjects(activeOrganizationId, { ownedOnly: canUseInstructorPanel }).then((res) => {
      if (visitRef.current !== visit) return
      if (res.error) {
        setNotice(`Cloud sync unavailable: ${res.error}`)
        setHasLoadedCloudProjects(true)
        return
      }
      if (res.data && res.data.length > 0) {
        const merged = mergeCloudAndLocalProjects(res.data, libraryRef.current, activeOrganizationId, accountLibrary.isUnsent, initial.spare && !mayHaveCheckpoints(initial.spare.id) ? initial.spare : null)
        res.data.forEach(accountLibrary.confirm)
        const nextProject = merged.projects.find((candidate) => candidate.id === merged.activeProjectId) ?? merged.projects[0]
        if (libraryRef.current.activeProjectId !== merged.activeProjectId) clearPendingPracticeCheck()
        setLibrary(merged)
        setActivePath(nextProject.files[0].path)
        setShowArchived(isArchived(nextProject))
        if (!suppressLoadedNotice) {
          showCloudLoadNotice(`Loaded ${res.data.length} ${activeOrganization ? `${activeOrganization.name} ` : ''}cloud project${res.data.length === 1 ? '' : 's'}.`)
        }
      } else {
        if (activeOrganizationId) {
          const contextProjects = libraryRef.current.projects.filter((candidate) => projectContextMatches(candidate, activeOrganizationId))
          if (contextProjects.length === 0) {
            const next = createProject('ruby', `${activeOrganization?.name || 'Org'} Ruby Playground`)
            const orgProject = {
              ...next,
              organizationId: activeOrganizationId,
              organization: activeOrganization,
              visibility: 'private' as ProjectVisibility,
            }
            clearPendingPracticeCheck()
            setLibrary((current) => ({ activeProjectId: orgProject.id, projects: [orgProject, ...current.projects] }))
            setActivePath(orgProject.files[0].path)
          }
        } else if (!suppressLoadedNotice) {
          showCloudLoadNotice('Signed in. New work is saved to your account.')
        }
      }
      setHasLoadedCloudProjects(true)
    })
  }, [accountLibrary, activeOrganization, activeOrganizationId, canUseInstructorPanel, clearPendingPracticeCheck, hasLoadedCloudProjects, initial.spare, isSignedIn, showCloudLoadNotice])

  useEffect(() => {
    if (!accountLibrary || !isSignedIn || !hasLoadedCloudProjects || replacingCloudIdRef.current || !canEditProject) return
    const unsent = accountLibrary.isUnsent(project)
    queueMicrotask(() => updateCloudSaveStatus(project.id, unsent ? 'pending' : 'saved'))
    if (!unsent) return

    syncRetryCountsRef.current.delete(project.id)
    scheduleCloudSave(project.id)
  }, [accountLibrary, canEditProject, hasLoadedCloudProjects, isSignedIn, project, scheduleCloudSave, updateCloudSaveStatus])

  /** What is unsent in the open workspace. Another classroom's projects wait until that one is open. */
  const unsentProjects = useCallback(() => libraryRef.current.projects.filter((candidate) => projectContextMatches(candidate, activeOrganizationId) && accountLibrary?.isUnsent(candidate)), [accountLibrary, activeOrganizationId])

  // Work from an earlier visit goes out once the account's projects are here, whichever project is open. A tab in the background leaves it to the one in front.
  useEffect(() => {
    if (!isSignedIn || !hasLoadedCloudProjects || workspaceArchived || document.visibilityState === 'hidden') return
    unsentProjects().forEach(({ id }) => {
      updateCloudSaveStatus(id, 'pending')
      scheduleCloudSave(id)
    })
  }, [hasLoadedCloudProjects, isSignedIn, scheduleCloudSave, unsentProjects, updateCloudSaveStatus, workspaceArchived])

  // Pending saves call the latest syncCloudProject through its ref, so they survive the
  // sync function changing identity (for example when the signed-in user arrives after the
  // project list). Clearing them then would leave the save pending until the next edit.
  useEffect(() => {
    const syncTimers = syncTimersRef.current
    return () => {
      syncTimers.forEach((timer) => window.clearTimeout(timer))
      syncTimers.clear()
    }
  }, [])

  useEffect(() => {
    const flushPendingProjects = () => {
      unsentProjects().forEach(({ id }) => { void syncCloudProject(id) })
    }
    const retryPendingProjects = () => {
      syncRetryCountsRef.current.clear()
      flushPendingProjects()
    }

    window.addEventListener('pagehide', flushPendingProjects)
    window.addEventListener('online', retryPendingProjects)
    return () => {
      window.removeEventListener('pagehide', flushPendingProjects)
      window.removeEventListener('online', retryPendingProjects)
    }
  }, [syncCloudProject, unsentProjects])

  const setActiveProject = (projectId: string) => {
    const nextProject = library.projects.find((candidate) => candidate.id === projectId)
    if (!nextProject) return
    activateProject(nextProject)
    changeMobileTab('code')
  }

  const openClassroomReviewProject = (nextProject: SavedProject) => {
    clearPendingPracticeCheck()
    setReviewProject(nextProject)
    setActivePath(nextProject.files[0].path)
    setShowArchived(isArchived(nextProject))
    changeMobileTab('code')
    setInstructorPanelOpen(false)
    setNotice(`Opened ${nextProject.title} in read-only review mode.`)
  }

  const addProject = (kind: ProjectKind) => {
    if (workspaceArchived) {
      setNotice('This classroom is archived and read-only.')
      return
    }
    const starter = createProject(kind)
    const next = {
      ...starter,
      title: uniqueProjectTitle(starter.title, libraryRef.current.projects.filter((candidate) => projectContextMatches(candidate, activeOrganizationId))),
      organizationId: activeOrganizationId,
      organization: activeOrganization,
      visibility: 'private' as ProjectVisibility,
    }
    clearPendingPracticeCheck()
    setReviewProject(null)
    setLibrary((current) => ({ activeProjectId: next.id, projects: [next, ...current.projects] }))
    setActivePath(next.files[0].path)
    setShowArchived(false)
    setWelcomeVisible(false)
    changeMobileTab('code')
    setNotice(`${next.title} created.`)
  }

  /** A new visitor leaves by opening a project, which the caller adds next, so the untouched starter behind the page goes. */
  const leaveFrontDoor = () => {
    // The page may have been open for a while.
    if (!account) takeStoredProjects()
    if (welcomeVisible && !workspaceArchived) {
      const { activeProjectId, projects } = libraryRef.current
      libraryRef.current = { activeProjectId, projects: projects.filter((candidate) => {
        const unclaimed = isUnclaimedStarter(candidate, initial.library)
        if (unclaimed) rememberRemoval(candidate)
        return !unclaimed
      }) }
      setLibrary(libraryRef.current)
    }
    forgetFrontPage()
    setWelcomeVisible(false)
    setAboutOpen(false)
    clearAboutAddress()
    window.scrollTo(0, 0)
  }

  /** Loading another page here would drop work that storage could not take, so its link opens a new tab then. */
  const keepUnsavedWork = (event: MouseEvent<HTMLAnchorElement>) => {
    event.currentTarget.target = savedLibraryRef.current === libraryRef.current ? '' : '_blank'
  }

  /** Opens a program from the front page as the learner's own project, like a guide example. */
  const openDoorProject = ({ title, kind, files, entryPath, openPath, unfinished }: DoorProject) => {
    leaveFrontDoor()
    const made: SavedProject = { ...createProject(kind, title), visibility: 'private', entryPath, files }
    // Browser Back can bring this page back after the same program was opened once: that copy opens again.
    const { project: next, reused } = addImportedProject(libraryRef.current, made)
    if (unfinished) notePreviewStarted(next.id, 'front page')
    clearPendingPracticeCheck()
    setReviewProject(null)
    setActiveOrganizationId(null)
    setLibrary((current) => ({ activeProjectId: next.id, projects: reused ? current.projects : [next, ...current.projects] }))
    setActivePath(openPath)
    setShowArchived(false)
    changeMobileTab('code')
    setNotice(reused ? `${next.title} is open.` : `${next.title} created.`)
  }

  const tryGuideExample = (topic: LanguageGuideTopic, kind: ProjectKind) => {
    if (workspaceArchived) {
      setNotice('Restore this classroom before creating a practice project.')
      return
    }

    const starter = createProject(kind, topic.practiceProject.title)
    const practiceProject: SavedProject = {
      ...starter,
      organizationId: activeOrganizationId,
      organization: activeOrganization,
      visibility: 'private',
      entryPath: topic.practiceProject.entryPath,
      files: topic.practiceProject.files.map((file) => ({ ...file })),
    }
    clearPendingPracticeCheck()
    setReviewProject(null)
    setLibrary((current) => ({ activeProjectId: practiceProject.id, projects: [practiceProject, ...current.projects] }))
    setActivePath(practiceProject.entryPath)
    setShowArchived(false)
    changeMobileTab('code')
    setLearningSidecarOpen(false)
    setNotice(`${topic.title} opened in a new practice project. Your previous project is unchanged.`)
  }

  const startPracticeChallenge = (challenge: PracticeChallenge) => {
    if (workspaceArchived) {
      setNotice('Restore this classroom before creating a practice project.')
      return
    }

    const starter = createProject(challenge.kind, challenge.project.title)
    const practiceProject: SavedProject = {
      ...starter,
      organizationId: activeOrganizationId,
      organization: activeOrganization,
      visibility: 'private',
      entryPath: challenge.project.entryPath,
      files: challenge.project.files.map((file) => ({ ...file })),
    }
    const progressSaved = linkPracticeProject(practiceProject.id, challenge.id)
    clearPendingPracticeCheck()
    setReviewProject(null)
    setLibrary((current) => ({ activeProjectId: practiceProject.id, projects: [practiceProject, ...current.projects] }))
    setActivePath(practiceProject.entryPath)
    setShowArchived(false)
    changeMobileTab('code')
    setLearningSidecarOpen(false)
    setNotice(progressSaved
      ? `${challenge.title} is ready. Your previous project is unchanged.`
      : `${challenge.title} is ready and your previous project is unchanged. This browser could not save challenge progress.`)
  }

  const recordPracticeResult = (challenge: PracticeChallenge, result: PracticeCheckResult) => {
    setPracticeChecking(false)
    setPracticeResult(result)
    if (result.passed) {
      const progressSaved = completePracticeChallenge(challenge.id)
      setCompletedPracticeIds(completedPracticeChallengeIds())
      setNotice(progressSaved
        ? `${challenge.title} complete. Nice work — you can keep experimenting or choose another challenge.`
        : `${challenge.title} complete. This browser could not save the completion, but you can keep practicing.`)
    }
  }

  const checkPracticeWork = () => {
    if (!practiceLab || !currentPracticeChallenge || practiceChecking) return
    setPracticeResult(null)

    if (currentPracticeChallenge.kind === 'web') {
      recordPracticeResult(currentPracticeChallenge, practiceLab.evaluatePracticeChallenge(currentPracticeChallenge, project.files))
      return
    }

    window.dispatchEvent(new Event('hafa-code-cancel-active-run'))
    const checkToken = crypto.randomUUID()
    pendingPracticeCheckRef.current = {
      token: checkToken,
      projectId: project.id,
      challengeId: currentPracticeChallenge.id,
      files: project.files.map((file) => ({ ...file })),
    }
    const runner = projectKindDefinition(project.kind).runner
    const maximumRunMs = (runner?.startupTimeoutMs ?? RUNNER_STARTUP_TIMEOUT_MS)
      + (runner?.executionTimeoutMs ?? RUNNER_TIMEOUT_MS)
      + 2_000
    clearPracticeCheckWatchdog()
    practiceCheckWatchdogRef.current = window.setTimeout(() => {
      if (!pendingPracticeCheckMatches(pendingPracticeCheckRef.current, checkToken)) return
      pendingPracticeCheckRef.current = null
      practiceCheckWatchdogRef.current = null
      setPracticeChecking(false)
      setPracticeResult(null)
      setNotice('The practice check ended before a result arrived. Your code is safe — try checking again.')
    }, maximumRunMs)
    setPracticeChecking(true)
    changeMobileTab('output')
    window.dispatchEvent(new Event('hafa-code-run-active-project'))
  }

  const handleRunnerStart = (files: readonly ProjectFile[]) => {
    const activeProjectId = libraryRef.current.activeProjectId
    runStartRef.current = activeProjectId ? { projectId: activeProjectId, filesSignature: hintFilesSignature(files) } : null
  }

  const handleRunnerComplete = (outcome: RunnerOutcome) => {
    const active = libraryRef.current.projects.find((candidate) => candidate.id === libraryRef.current.activeProjectId)
    const started = runStartRef.current?.projectId === active?.id ? runStartRef.current : null
    runStartRef.current = null
    if (active && !reviewProject) {
      lastRunRef.current = { projectId: active.id, at: new Date().toISOString(), outcome, filesSignature: started?.filesSignature ?? hintFilesSignature(active.files) }
    }
    handlePracticeRunComplete(outcome)
  }

  const handlePracticeRunComplete = (outcome: RunnerOutcome) => {
    clearPracticeCheckWatchdog()
    const pending = pendingPracticeCheckRef.current
    if (!pending) return
    pendingPracticeCheckRef.current = null
    if (libraryRef.current.activeProjectId !== pending.projectId) {
      setPracticeChecking(false)
      return
    }
    if (outcome.status === 'stopped') {
      setPracticeChecking(false)
      setPracticeResult(null)
      return
    }
    // A practice check only starts once the challenge code is loaded (see checkPracticeWork).
    const lab = practiceLabModule.peek()
    const challenge = lab?.practiceChallengeById(pending.challengeId)
    if (!lab || !challenge) {
      setPracticeChecking(false)
      return
    }
    recordPracticeResult(challenge, lab.evaluatePracticeChallenge(challenge, pending.files, outcome))
  }

  const updateProjectVisibility = (visibility: ProjectVisibility) => {
    updateCurrentProject((currentProject) => ({
      ...currentProject,
      visibility,
      updatedAt: new Date().toISOString(),
    }))
    setNotice(`Visibility set to ${visibilityLabels[visibility]}.`)
  }

  const createOrganization = async () => {
    const name = orgNameDraft.trim()
    if (!name) {
      setNotice('Enter an organization name.')
      return
    }

    const res = await api.createOrganization(name)
    if (res.error || !res.data) {
      setNotice(`Could not create organization: ${res.error || 'unknown error'}`)
      return
    }

    await syncSession()
    setActiveOrganizationId(String(res.data.id))
    setOrgNameDraft('')
    setOrgCreateOpen(false)
    setNotice(`${res.data.name} created.`)
  }

  const saveOrganizationSettings = async () => {
    if (!activeOrganizationId || !activeOrganization) return
    const res = await api.updateOrganization(activeOrganizationId, { school_year: schoolYearDraft.trim() })
    if (res.error) {
      setNotice(`Could not update classroom settings: ${res.error}`)
      return
    }
    await syncSession()
    setNotice('Classroom settings updated.')
  }

  const toggleOrganizationArchive = async () => {
    if (!activeOrganizationId || !activeOrganization) return
    const action = activeOrganization.archived_at ? 'restore' : 'archive'
    if (!window.confirm(`${action === 'archive' ? 'Archive' : 'Restore'} ${activeOrganization.name}? ${action === 'archive' ? 'Students can still view work, but source changes and new invitations will be disabled.' : 'Source editing and invitations will be enabled again.'}`)) return

    const res = activeOrganization.archived_at
      ? await api.unarchiveOrganization(activeOrganizationId)
      : await api.archiveOrganization(activeOrganizationId)
    if (res.error) {
      setNotice(`Could not ${action} classroom: ${res.error}`)
      return
    }
    await syncSession()
    setNotice(`${activeOrganization.name} ${action === 'archive' ? 'archived' : 'restored'}.`)
  }

  const exportOrganization = async () => {
    if (!activeOrganizationId || !activeOrganization) return
    const res = await api.exportOrganization(activeOrganizationId)
    if (res.error || !res.data) {
      setNotice(`Could not export classroom: ${res.error || 'unknown error'}`)
      return
    }

    const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${activeOrganization.slug}-${activeOrganization.school_year || 'classroom'}-export.json`
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    setNotice('Classroom export downloaded.')
  }

  const markInvitationSending = (which: number | 'new' | null) => {
    invitationSendingRef.current = which !== null
    setInvitationSending(which)
  }

  /** Names the classroom when another one was opened since. */
  const forClassLeft = () => openOrganizationRef.current === activeOrganizationId ? '' : ` for ${activeOrganization?.name ?? 'the other classroom'}`

  const invitedElsewhere = () => {
    if (!forClassLeft()) return false
    setNotice(`Your invitations${forClassLeft()} are done. Open that classroom to see them.`)
    return true
  }

  const inviteOrgMember = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!activeOrganizationId || invitationSendingRef.current || emailAvailable === null) return

    const emails = inviteEmailDraft.split(/[\s,;]+/)
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)
      .filter((email, index, values) => values.indexOf(email) === index)
    if (emails.length === 0) {
      setNotice('Enter at least one email address to invite.')
      return
    }

    const role = canManageOrgMembers ? inviteRoleDraft : 'student'
    markInvitationSending('new')
    const res = emails.length === 1
      ? await api.createOrgInvitation(activeOrganizationId, emails[0], role).then((single) => ({
          data: single.data ? { invitations: [single.data], errors: [] } : null,
          error: single.error,
        }))
      : await api.createOrgInvitations(activeOrganizationId, emails, role)
    markInvitationSending(null)
    if (res.error || !res.data || res.data.invitations.length === 0) {
      setNotice(`Could not create invitation${emails.length === 1 ? '' : 's'}${forClassLeft()}: ${res.error || res.data?.errors.map((error) => `${error.email}: ${error.errors.join(', ')}`).join('; ') || 'unknown error'}`)
      return
    }

    setInviteEmailDraft((current) => current === inviteEmailDraft ? '' : current)
    if (invitedElsewhere()) return

    const createdInvitations = res.data.invitations
    const latestInvitation = createdInvitations[0]
    const url = latestInvitation.invitation_url || invitationUrl(latestInvitation.token)
    setOrgInvitations((current) => [
      ...createdInvitations,
      ...current.filter((candidate) => !createdInvitations.some((created) => created.id === candidate.id)),
    ])
    setInviteRoleDraft('student')
    setLastInviteUrl(url)
    setClassroomTab('invitations')
    const copied = await writeClipboardText(url)
    setNotice(invitationNotice(createdInvitations, res.data.errors.length, copied))
  }

  const copyInvitationLink = async (invitation: CloudOrgInvitation) => {
    const url = invitation.invitation_url || invitationUrl(invitation.token)
    setLastInviteUrl(url)
    const copied = await writeClipboardText(url)
    setNotice(copied ? 'Invitation link copied.' : COPY_LINK_YOURSELF)
  }

  const resendInvitation = async (invitation: CloudOrgInvitation) => {
    if (!activeOrganizationId || !invitation.id || invitationSendingRef.current) return

    markInvitationSending(invitation.id)
    const res = await api.resendOrgInvitation(activeOrganizationId, invitation.id)
    markInvitationSending(null)
    if (res.error || !res.data) {
      setNotice(`Could not resend invitation${forClassLeft()}: ${res.error || 'unknown error'}`)
      return
    }
    if (invitedElsewhere()) return

    const url = res.data.invitation_url || invitationUrl(res.data.token)
    setOrgInvitations((current) => current.map((candidate) => candidate.id === res.data!.id ? res.data! : candidate))
    setLastInviteUrl(url)
    setNotice(invitationNotice([res.data], 0, false))
  }

  const revokeInvitation = async (invitation: CloudOrgInvitation) => {
    if (!activeOrganizationId || !invitation.id) return
    if (!window.confirm(`Revoke the invitation for ${invitation.email || 'this account'}? The current link will stop working.`)) return

    const res = await api.deleteOrgInvitation(activeOrganizationId, invitation.id)
    if (res.error) {
      setNotice(`Could not revoke invitation${forClassLeft()}: ${res.error}`)
      return
    }

    setOrgInvitations((current) => current.filter((candidate) => candidate.id !== invitation.id))
    setLastInviteUrl((current) => current.includes(invitation.token) ? '' : current)
    setNotice('Invitation revoked.')
  }

  const updateOrgMemberRole = async (member: CloudOrgMember, role: CloudOrgMember['organization_role']) => {
    if (!activeOrganizationId || role === member.organization_role) return

    const res = await api.updateOrgMember(activeOrganizationId, member.membership_id, role)
    if (res.error || !res.data) {
      setNotice(`Could not update member: ${res.error || 'unknown error'}`)
      return
    }

    setOrgMembers((current) => current.map((candidate) => candidate.membership_id === res.data!.membership_id ? res.data! : candidate))
    setNotice(`${res.data.full_name} is now ${res.data.organization_role}.`)
  }

  const removeOrgMember = async (member: CloudOrgMember) => {
    if (!activeOrganizationId) return
    if (!window.confirm(`Remove ${member.full_name} from ${activeOrganization?.name || 'this organization'}? Their class projects will move to their private Personal workspace so their work is not stranded.`)) return

    const res = await api.deleteOrgMember(activeOrganizationId, member.membership_id)
    if (res.error) {
      setNotice(`Could not remove member: ${res.error}`)
      return
    }

    setOrgMembers((current) => current.filter((candidate) => candidate.membership_id !== member.membership_id))
    setNotice(`${member.full_name} removed from ${activeOrganization?.name || 'organization'}.`)
  }

  const requestArchiveProject = () => {
    if (!canEditProject) {
      setNotice('This project is open for read-only review. Duplicate it to make changes.')
      return
    }
    if (activeContextProjects.length <= 1) {
      setNotice('Keep at least one active project in the library.')
      return
    }
    setProjectActionsOpen(false)
    setConfirmAction('archive')
  }

  const requestDeleteProject = () => {
    if (!canEditProject) {
      setNotice('This project is open for read-only review. Duplicate it to make changes.')
      return
    }
    if (library.projects.length <= 1) {
      setNotice('Keep at least one project in the library.')
      return
    }
    setProjectActionsOpen(false)
    setConfirmAction('delete')
  }

  const removeProject = (projectId: string) => {
    if (!canEditProject) {
      setNotice('This project is open for read-only review. Duplicate it to make changes.')
      return
    }
    if (library.projects.length === 1) {
      setNotice('Keep at least one project in the library.')
      return
    }
    const target = library.projects.find((candidate) => candidate.id === projectId)
    if (target) rememberRemoval(target)
    const remaining = library.projects.filter((candidate) => candidate.id !== projectId)
    if (projectId === library.activeProjectId) {
      activateFallbackProject(remaining)
    } else {
      setLibrary((current) => ({ ...current, projects: remaining }))
    }
    if (isSignedIn && isCloudProjectId(projectId)) {
      api.deleteProject(projectId).then((res) => {
        setNotice(res.error ? `Cloud delete failed: ${res.error}` : 'Project deleted from cloud.')
      })
    } else {
      setNotice('Project deleted locally.')
    }
  }

  /**
   * Asks the account to change a project, after any save on its way. `inAccount` is the text the account already
   * has; without it, `ask` sends the newest. Anything typed after that text stays, and is saved next.
   */
  const changeInCloud = async <Answer extends { data: SavedProject | null }>(projectId: string, ask: (newest: SavedProject) => Promise<Answer>, inAccount?: SavedProject) => {
    while (projectRequestsRef.current.has(projectId)) await projectRequestsRef.current.get(projectId)
    const newest = libraryRef.current.projects.find((candidate) => candidate.id === projectId) ?? project
    const known = inAccount ?? newest
    const request = ask(newest)
    projectRequestsRef.current.set(projectId, request)
    try {
      const res = await request
      const answer = res.data
      if (answer) {
        accountLibrary?.confirm(answer)
        const typedSince = (candidate: SavedProject) => candidate.id === projectId && fingerprint(candidate) !== fingerprint(known)
        const typed = libraryRef.current.projects.some(typedSince)
        // Saved on another computer since: on its old version, the next save is refused and becomes a Conflict Copy.
        const savedElsewhere = inAccount && !sameText(answer, inAccount)
        const keep = (current: ProjectLibrary): ProjectLibrary => ({
          ...current,
          projects: current.projects.map((candidate) => typedSince(candidate)
            ? { ...candidate, lockVersion: savedElsewhere ? candidate.lockVersion : answer.lockVersion, archivedAt: answer.archivedAt }
            : candidate.id === projectId ? answer : candidate),
        })
        libraryRef.current = keep(libraryRef.current)
        setLibrary(keep)
        updateCloudSaveStatus(projectId, typed ? 'pending' : 'saved')
        if (typed) scheduleCloudSave(projectId)
      }
      return res
    } finally {
      projectRequestsRef.current.delete(projectId)
    }
  }

  const flushCloudProject = async (projectToFlush: SavedProject, say: (message: string) => void = setNotice) => {
    if (!isSignedIn || !isCloudProjectId(projectToFlush.id)) return projectToFlush

    const pendingTimer = syncTimersRef.current.get(projectToFlush.id)
    if (pendingTimer) {
      window.clearTimeout(pendingTimer)
      syncTimersRef.current.delete(projectToFlush.id)
    }

    const res = await changeInCloud(projectToFlush.id, async (newest) => {
      accountLibrary?.sending(newest)
      noteSent(newest)
      const saved = await api.updateProject(newest)
      // An earlier save whose answer never arrived. If it had an earlier text, this one goes over it.
      const { conflictProject } = saved
      const answer = conflictProject && sameText(conflictProject, newest) ? { ...saved, data: conflictProject, error: null }
        : conflictProject && wasSent(newest.id, conflictProject) ? await api.updateProject({ ...newest, lockVersion: conflictProject.lockVersion })
        : saved
      if (showsAccountText(answer)) forgetSent(newest.id)
      return answer
    })
    if (res.error || !res.data) {
      updateCloudSaveStatus(projectToFlush.id, res.code === 'project_conflict' ? 'conflict' : 'pending')
      say(res.code === 'project_conflict'
        ? 'Cloud save conflict: this project changed in another tab. Export your local copy before reloading.'
        : `${problem('Cloud save failed', res)}. Your local copy is still safe.`)
      // Refused again, that save keeps this text as a Conflict Copy.
      scheduleCloudSave(projectToFlush.id)
      return null
    }

    return res.data
  }

  const archiveProject = async () => {
    if (!canEditProject) {
      setNotice('This project is open for read-only review. Duplicate it to make changes.')
      return
    }
    if (activeContextProjects.length <= 1) {
      setNotice('Keep at least one active project in the library.')
      return
    }
    const projectToArchive = project
    const flushedProject = await flushCloudProject(projectToArchive)
    if (!flushedProject) return

    if (isSignedIn && isCloudProjectId(flushedProject.id)) {
      const res = await changeInCloud(flushedProject.id, () => api.archiveProject(flushedProject.id), flushedProject)
      if (res.error || !res.data) {
        setNotice(`${problem('Cloud archive failed', res)}.`)
        return
      }

      activateFallbackProject(libraryRef.current.projects, false)
      // For a letter that the editor passes on only as it lets go of the project.
      scheduleCloudSave(flushedProject.id)
      setShowArchived(false)
      setNotice(`${projectToArchive.title || 'Project'} archived.`)
      return
    }

    const archivedAt = new Date().toISOString()
    const projects = libraryRef.current.projects.map((candidate) => candidate.id === flushedProject.id
      ? { ...flushedProject, archivedAt, updatedAt: archivedAt }
      : candidate)
    activateFallbackProject(projects, false)
    setShowArchived(false)
    setNotice(`${projectToArchive.title || 'Project'} archived.`)
  }

  const restoreProject = async () => {
    if (!canEditProject) {
      setNotice('This project is open for read-only review. Duplicate it to make changes.')
      return
    }
    const projectToRestore = project

    if (isSignedIn && isCloudProjectId(projectToRestore.id)) {
      // Edits made while it was archived go first: the answer has the account's text.
      const inAccount = accountLibrary?.isUnsent(projectToRestore) ? await flushCloudProject(projectToRestore) : projectToRestore
      if (!inAccount) return
      const res = await changeInCloud(projectToRestore.id, () => api.unarchiveProject(projectToRestore.id), inAccount)
      if (res.error || !res.data) {
        setNotice(`${problem('Cloud restore failed', res)}.`)
        return
      }

      clearPendingPracticeCheck()
      setLibrary((current) => ({ ...current, activeProjectId: projectToRestore.id }))
      setShowArchived(false)
      setNotice(`${projectToRestore.title || 'Project'} restored.`)
      return
    }

    const restoredAt = new Date().toISOString()
    const projects = library.projects.map((candidate) => candidate.id === projectToRestore.id
      ? { ...candidate, archivedAt: null, updatedAt: restoredAt }
      : candidate)
    clearPendingPracticeCheck()
    setLibrary({ activeProjectId: projectToRestore.id, projects })
    setShowArchived(false)
    setNotice(`${projectToRestore.title || 'Project'} restored.`)
  }

  const requestProjectCopy = () => {
    setProjectActionsOpen(false)
    const sourceOrganizationId = project.organizationId
    const sourceOrganizationIsAvailable = sourceOrganizationId
      ? projectCopyDestinations.some((destination) => destination.id === sourceOrganizationId)
      : false
    setCopyDestinationId(sourceOrganizationIsAvailable ? sourceOrganizationId ?? null : null)
    setCopyDialogOpen(true)
  }

  const confirmProjectCopy = async () => {
    if (copySubmitting) return

    setCopySubmitting(true)
    const destinationOrganization = copyDestinationId
      ? organizations.find((organization) => String(organization.id) === copyDestinationId) ?? null
      : null
    const destinationLabel = destinationOrganization?.name || 'Personal projects'

    try {
      const copyOf = (source: SavedProject) => `${source.id}:${fingerprint(source)}>${copyDestinationId ?? ''}`
      const askedBefore = copyKeysRef.current.has(copyOf(project))
      /** The original can be gone since the try without an answer, and the copy made all the same. */
      const findCopy = async () => {
        const { data } = await api.getProjects(copyDestinationId, { ownedOnly: true })
        return data?.find((candidate) => sameText(candidate, duplicateProject(project, { organizationId: copyDestinationId })))
      }

      let sourceProject = project
      let copy: SavedProject | undefined
      if (canEditProject && isSignedIn && isCloudProjectId(sourceProject.id)) {
        const flushedProject = await flushCloudProject(sourceProject)
        if (!flushedProject && askedBefore) copy = await findCopy()
        if (!flushedProject && !copy) return
        sourceProject = flushedProject ?? sourceProject
      }

      if (copy) {
        accountLibrary?.confirm(copy)
      } else if (isSignedIn && isCloudProjectId(sourceProject.id)) {
        // Asked again before it is here, this is the same copy. After that, or after a change, it is a new one.
        const wanted = copyOf(sourceProject)
        const key = copyKeysRef.current.get(wanted) ?? crypto.randomUUID()
        copyKeysRef.current.set(wanted, key)
        const response = await api.duplicateProject(sourceProject.id, copyDestinationId, key)
        const isGone = response.status === 403 || response.status === 404
        copy = response.data ?? (askedBefore && isGone ? await findCopy() : undefined)
        if (!copy) {
          if (isGone) copyKeysRef.current.delete(wanted)
          setNotice(`${problem('Could not duplicate project', response)}.`)
          return
        }
        accountLibrary?.confirm(copy)
      } else {
        copy = duplicateProject(sourceProject, {
          organizationId: copyDestinationId,
          organization: destinationOrganization
            ? { id: destinationOrganization.id, name: destinationOrganization.name, slug: destinationOrganization.slug }
            : null,
        })
        noteCopy(copy, sourceProject)
      }

      copyKeysRef.current.delete(copyOf(sourceProject))
      clearPendingPracticeCheck()
      if (copyDestinationId !== activeOrganizationId) suppressNextCloudLoadNoticeRef.current = true
      setActiveOrganizationId(copyDestinationId)
      const nextLibrary = {
        activeProjectId: copy.id,
        projects: [copy, ...libraryRef.current.projects.filter((candidate) => candidate.id !== copy.id)],
      }
      // An in-flight autosave can settle before React's library effect runs.
      // Publish this selection immediately so its merge preserves the copy.
      libraryRef.current = nextLibrary
      setLibrary(nextLibrary)
      setReviewProject(null)
      setActivePath(copy.files[0].path)
      setShowArchived(false)
      changeMobileTab('code')
      setCopyDialogOpen(false)
      setNotice(`Project duplicated into ${destinationLabel}.`)
    } finally {
      setCopySubmitting(false)
    }
  }

  const confirmProjectAction = () => {
    if (!canEditProject) {
      setConfirmAction(null)
      setPendingCheckpoint(null)
      setNotice('This project is open for read-only review. Duplicate it to make changes.')
      return
    }
    if (confirmAction === 'archive') archiveProject()
    if (confirmAction === 'delete') removeProject(project.id)
    if (confirmAction === 'checkpoint' && pendingCheckpoint) restoreCheckpoint(pendingCheckpoint)
    setConfirmAction(null)
    setPendingCheckpoint(null)
  }

  const renameProject = (title: string) => {
    if (!canEditProject) return
    setLibrary((current) => ({
      ...current,
      projects: current.projects.map((candidate) => candidate.id === project.id
        ? { ...candidate, title, updatedAt: new Date().toISOString() }
        : candidate),
    }))
  }

  /** Empty or padded names are fixed when the learner leaves the field, not while typing. */
  const finishRenamingProject = () => {
    if (!canEditProject) return
    const normalized = normalizeProjectTitle(project.title, project.kind)
    if (normalized !== project.title) renameProject(normalized)
  }

  const updateActiveFile = (content: string, basedOn: string) => {
    if (!canEditProject) return
    if (restoreRef.current.projectId === project.id && restoreRef.current.count !== textRevision) return
    const updatedAt = new Date().toISOString()
    const typed = (current: ProjectLibrary) => {
      const has = (id: string | undefined) => current.projects.some((candidate) => candidate.id === id)
      const conflictCopyId = refusedVersionsRef.current.get(versionKey(project))
      const projectId = has(conflictCopyId) ? conflictCopyId : has(project.id) ? project.id : replacedProjectIdsRef.current.get(project.id)
      // Text from elsewhere (a restored checkpoint, for one) that the editor had not shown yet wins
      // over a letter typed on the text it replaced.
      const textIn = (id: string | undefined) => current.projects.find((candidate) => candidate.id === id)?.files.find((candidate) => candidate.path === activeFile.path)?.content
      // A letter typed just as this project's text moved to a Conflict Copy follows it there.
      const copyId = conflictCopiesRef.current.get(project.id)
      const targetId = textIn(projectId) !== basedOn && textIn(copyId) === basedOn ? copyId : projectId
      if (textIn(targetId) !== basedOn) return current
      return {
        ...current,
        projects: current.projects.map((candidate) => candidate.id === targetId
          ? {
              ...candidate,
              files: candidate.files.map((file) => file.path === activeFile.path ? { ...file, content } : file),
              updatedAt,
            }
          : candidate),
      }
    }
    // A page that closes, or its account, may leave before this is drawn.
    libraryRef.current = typed(libraryRef.current)
    setLibrary(typed)
  }

  const updateCurrentProject = (updater: (currentProject: SavedProject) => SavedProject) => {
    if (!canEditProject) return
    setLibrary((current) => ({
      ...current,
      projects: current.projects.map((candidate) => candidate.id === project.id ? updater(candidate) : candidate),
    }))
  }

  const openCreateFileDialog = () => {
    if (!canAddWorkspaceFile(project)) {
      setNotice(`Projects can include up to ${PROJECT_FILE_LIMIT} files.`)
      return
    }
    setFileDialogError('')
    setFileDialog({ mode: 'create', path: starterPathForProject(project.kind, project.files) })
  }

  const openRenameFileDialog = (file: ProjectFile) => {
    setFileDialogError('')
    setFileDialog({ mode: 'rename', path: file.path, sourcePath: file.path })
  }

  const openDuplicateFileDialog = (file: ProjectFile) => {
    if (!canAddWorkspaceFile(project)) {
      setNotice(`Projects can include up to ${PROJECT_FILE_LIMIT} files.`)
      return
    }
    setFileDialogError('')
    setFileDialog({ mode: 'duplicate', path: nextAvailableCopyPath(file.path, project), sourcePath: file.path })
  }

  const submitFileDialog = () => {
    if (!fileDialog) return

    if (fileDialog.sourcePath && !project.files.some((file) => file.path === fileDialog.sourcePath)) {
      setFileDialogError(`${fileDialog.sourcePath} is no longer in this project.`)
      return
    }
    const nextPath = normalizeWorkspacePath(fileDialog.path)
    const error = validateWorkspacePath(nextPath, project, fileDialog.mode === 'rename' ? fileDialog.sourcePath : undefined)
    if (error) {
      setFileDialogError(error)
      return
    }

    if (fileDialog.mode === 'create') {
      if (!canAddWorkspaceFile(project)) {
        setFileDialogError(`Projects can include up to ${PROJECT_FILE_LIMIT} files.`)
        return
      }
      const nextFile: ProjectFile = {
        path: nextPath,
        language: inferFileLanguage(nextPath, project.kind),
        content: starterContentForPath(nextPath, project.kind),
      }
      updateCurrentProject((currentProject) => ({
        ...currentProject,
        entryPath: currentProject.entryPath || nextPath,
        files: [...currentProject.files, nextFile],
        updatedAt: new Date().toISOString(),
      }))
      setActivePath(nextPath)
      setNotice(`${nextPath} created.`)
    }

    if (fileDialog.mode === 'rename' && fileDialog.sourcePath) {
      updateCurrentProject((currentProject) => ({
        ...currentProject,
        entryPath: currentProject.entryPath === fileDialog.sourcePath ? nextPath : currentProject.entryPath,
        files: currentProject.files.map((file) => file.path === fileDialog.sourcePath
          ? { ...file, path: nextPath, language: inferFileLanguage(nextPath, currentProject.kind) }
          : file),
        updatedAt: new Date().toISOString(),
      }))
      if (activePath === fileDialog.sourcePath) setActivePath(nextPath)
      setNotice(`${fileDialog.sourcePath} renamed.`)
    }

    if (fileDialog.mode === 'duplicate' && fileDialog.sourcePath) {
      if (!canAddWorkspaceFile(project)) {
        setFileDialogError(`Projects can include up to ${PROJECT_FILE_LIMIT} files.`)
        return
      }
      const sourceFile = project.files.find((file) => file.path === fileDialog.sourcePath)
      if (!sourceFile) return
      const nextFile = {
        ...sourceFile,
        path: nextPath,
        language: inferFileLanguage(nextPath, project.kind),
      }
      updateCurrentProject((currentProject) => ({
        ...currentProject,
        files: [...currentProject.files, nextFile],
        updatedAt: new Date().toISOString(),
      }))
      setActivePath(nextPath)
      setNotice(`${nextPath} duplicated.`)
    }

    setFileDialog(null)
    setFileDialogError('')
  }

  const deleteFile = (file: ProjectFile) => {
    if (project.files.length <= 1) {
      setNotice('Keep at least one file in the project.')
      return
    }

    const remaining = project.files.filter((candidate) => candidate.path !== file.path)
    const nextActivePath = activePath === file.path ? remaining[0].path : activePath
    updateCurrentProject((currentProject) => ({
      ...currentProject,
      entryPath: currentProject.entryPath === file.path ? defaultEntryPath(remaining, currentProject.kind) : currentProject.entryPath,
      files: remaining,
      updatedAt: new Date().toISOString(),
    }))
    if (activePath !== nextActivePath) setActivePath(nextActivePath)
    setNotice(`${file.path} deleted.`)
  }

  const setEntryPath = (file: ProjectFile) => {
    updateCurrentProject((currentProject) => ({
      ...currentProject,
      entryPath: file.path,
      updatedAt: new Date().toISOString(),
    }))
    setNotice(`${file.path} is now the entry file.`)
  }

  const runFromMobileCode = () => {
    changeMobileTab('output')
    if (projectKindCanRun(project.kind)) window.setTimeout(() => window.dispatchEvent(new CustomEvent('hafa-code-run-active-project')), 0)
  }

  const requestRestoreCheckpoint = (checkpoint: ProjectCheckpoint) => {
    if (!canEditProject) return
    setPendingCheckpoint(checkpoint)
    setConfirmAction('checkpoint')
  }

  const saveCheckpoint = async () => {
    if (!canEditProject) return
    const projectToCheckpoint = libraryRef.current.projects.find((candidate) => candidate.id === libraryRef.current.activeProjectId) ?? project
    const checkpointProjectId = projectToCheckpoint.id
    const isCurrentCheckpointProject = () => libraryRef.current.activeProjectId === checkpointProjectId
    const title = `Checkpoint ${formatCheckpointTime(new Date().toISOString())}`
    let cloudProblem = ''
    let checkpointProject = projectToCheckpoint

    if (isSignedIn && isCloudProjectId(projectToCheckpoint.id)) {
      const flushedProject = await flushCloudProject(projectToCheckpoint, (message) => { cloudProblem = message })
      if (flushedProject) checkpointProject = flushedProject
    }

    if (isSignedIn && isCloudProjectId(checkpointProject.id) && !cloudProblem) {
      const res = await api.createCheckpoint(checkpointProject.id, title)
      if (res.data) {
        if (isCurrentCheckpointProject()) {
          setCheckpoints((current) => [res.data!, ...current].slice(0, 30))
          setNotice('Checkpoint saved to cloud.')
        }
        return
      }
      cloudProblem = `${problem('Cloud checkpoint failed', res)}.`
    }

    const checkpoint = createLocalCheckpoint(checkpointProject, title)
    if (!checkpoint) {
      setLocalBackupAvailable(false)
      if (isCurrentCheckpointProject()) {
        setNotice(cloudProblem
          ? `${cloudProblem} The local checkpoint also could not be saved because browser storage is unavailable.`
          : 'Checkpoint could not be saved because browser storage is unavailable. Free space or download a workspace backup.')
      }
      return
    }
    if (isCurrentCheckpointProject()) {
      setLocalBackupAvailable(true)
      setCheckpoints((current) => [checkpoint, ...current].slice(0, 30))
      setNotice(cloudProblem
        ? `${cloudProblem} The checkpoint was saved in this browser only.`
        : 'Checkpoint saved locally.')
    }
  }

  const restoreCheckpoint = async (checkpoint: ProjectCheckpoint) => {
    if (!canEditProject) return
    if (isSignedIn && isCloudProjectId(project.id) && isCloudProjectId(checkpoint.id)) {
      const projectId = project.id
      while (projectRequestsRef.current.has(projectId)) await projectRequestsRef.current.get(projectId)
      const request = api.restoreCheckpoint(projectId, checkpoint.id)
      projectRequestsRef.current.set(projectId, request)
      let res: Awaited<typeof request>
      try {
        res = await request
        if (res.data) {
          const restored = res.data
          clearPendingPracticeCheck()
          restoreRef.current = { projectId: restored.id, count: restoreRef.current.count + 1 }
          // Drawn before the next save may go out; otherwise that save could still send the older text.
          flushSync(() => {
            setTextRevision(restoreRef.current.count)
            setLibrary((current) => ({
              activeProjectId: restored.id,
              projects: current.projects.map((candidate) => candidate.id === restored.id ? restored : candidate),
            }))
            setActivePath(restored.files[0].path)
          })
        }
      } finally {
        projectRequestsRef.current.delete(projectId)
      }
      if (res.data) {
        setShowArchived(isArchived(res.data))
        changeMobileTab('code')
        setNotice(`Restored ${checkpoint.title}.`)
        return
      }
      setNotice(`${problem('Restore failed', res)}.`)
      return
    }

    if (!checkpoint.snapshot) {
      setNotice('This checkpoint can only be restored from cloud.')
      return
    }

    const restored = snapshotToProject(project, checkpoint.snapshot)
    clearPendingPracticeCheck()
    setLibrary((current) => ({
      ...current,
      projects: current.projects.map((candidate) => candidate.id === project.id ? restored : candidate),
    }))
    setActivePath(restored.files[0].path)
    setShowArchived(false)
    changeMobileTab('code')
    setNotice(`Restored ${checkpoint.title}.`)
  }

  const requestShareLink = () => {
    if (project.organizationId) {
      setNotice('External snapshot sharing is disabled for classroom projects. Use Teacher only or Class visibility instead.')
      return
    }
    setShareDialog({ stage: 'confirm', creating: false })
  }

  const copyShareLink = async () => {
    if (project.organizationId) {
      setNotice('External snapshot sharing is disabled for classroom projects. Use Teacher only or Class visibility instead.')
      return
    }

    const session = shareSessionRef.current
    setShareDialog({ stage: 'confirm', creating: true })
    const share = await api.createShare(project)
    // The learner closed or reopened Share while the link was being created.
    if (shareSessionRef.current !== session) return
    if (!share.data) {
      // An offline link has different terms (no expiry, the code lives in the URL), so ask again.
      setShareDialog({ stage: 'failed', error: share.error })
      return
    }
    const url = `${window.location.origin}${window.location.pathname}#share=${share.data.token}`
    const didCopy = await writeClipboardText(url)
    if (shareSessionRef.current !== session) return
    setShareDialog({ stage: 'ready', url, mode: 'server', copied: didCopy, error: null })
    setNotice(didCopy ? 'Share snapshot link copied.' : 'Share snapshot link is ready to copy.')
  }

  const createOfflineShareLink = async () => {
    if (project.organizationId) return
    const session = shareSessionRef.current
    const url = `${window.location.origin}${window.location.pathname}#project=${encodeProjectForShare(project)}`
    const didCopy = await writeClipboardText(url)
    if (shareSessionRef.current !== session) return
    setShareDialog({ stage: 'ready', url, mode: 'offline', copied: didCopy, error: null })
    setNotice(didCopy ? 'Offline share link copied.' : 'Offline share link is ready to copy.')
  }

  // The lesson link stays with this browser's copy of the project; it is never part of Share or cloud saves.
  const lessonReturn = reviewProject ? null : lessonReturnForProject(lessonLinks, project.id)
  const hintTarget = lessonReturn && lessonAllowsHint(lessonLinks, project.id)
    ? parseHintTarget(lessonReturn.url, { allowDevOrigins: allowDevReturnOrigins })
    : null

  // Built at the tap and opened at once, so no link or text on the page ever holds the code.
  const getHint = () => {
    if (!hintTarget) return
    const run = lastRunRef.current?.projectId === project.id ? lastRunRef.current : null
    const { url } = buildHintHandoffUrl({ target: hintTarget, files: project.files, entryPath: project.entryPath, run, allowDevOrigins: allowDevReturnOrigins })
    openHintHandoff(url)
  }

  const [manualCopy, setManualCopy] = useState<{ text: string; opener: HTMLButtonElement } | null>(null)

  const copyCodeForLearn = async (opener: HTMLButtonElement) => {
    const text = project.files.length === 1
      ? project.files[0].content
      : project.files.map((file) => `----- ${file.path} -----\n${file.content}`).join('\n\n')
    const copied = await writeClipboardText(text)
    if (!copied) setManualCopy({ text, opener })
    setNotice(copied
      ? 'Code copied. Paste it into the lesson’s submission box.'
      : 'Your code may not have been copied. It’s ready to select and copy.')
    return copied
  }

  const startLessonOver = () => {
    if (!lessonReopen) return
    const now = new Date().toISOString()
    const starter = lessonReopen.starter
    const fresh: SavedProject = {
      ...starter,
      id: crypto.randomUUID(),
      title: uniqueProjectTitle(starter.title, libraryRef.current.projects),
      files: starter.files.map((file) => ({ ...file })),
      createdAt: now,
      updatedAt: now,
    }
    const reopenedProjectId = lessonReopen.projectId
    clearPendingPracticeCheck()
    setReviewProject(null)
    setLibrary((current) => ({ activeProjectId: fresh.id, projects: [fresh, ...current.projects] }))
    setActivePath(fresh.files[0].path)
    setShowArchived(false)
    updateLessonLinks((current) => {
      const previous = Object.hasOwn(current.projects, reopenedProjectId) ? current.projects[reopenedProjectId] : undefined
      return recordLessonLink(current, fresh.id, {
        returnTarget: previous?.returnUrl ? { url: previous.returnUrl, label: previous.returnLabel } : null,
        starterKey: previous?.starterKey ?? null,
        hintHelper: previous?.hintHelper,
      })
    })
    setLessonReopen(null)
    setNotice(`Started over with a fresh copy, “${fresh.title}”. Your earlier work is still in Projects.`)
  }

  const skipToEditor = () => {
    changeMobileTab('code')
    window.setTimeout(() => {
      const editorInput = document.querySelector<HTMLElement>('.editor-panel .monaco-editor textarea')
      editorInput?.focus()
      editorInput?.closest('.workspace')?.scrollIntoView({ block: 'start' })
    }, 0)
  }

  const exportFormat = projectExportFormat(project)
  const exportLabel = projectExportLabel(exportFormat)

  const downloadCurrentProject = () => {
    const format = exportProject(project)
    setNotice(format.kind === 'source'
      ? `Downloaded ${format.fileName}. Use Workspace backup to keep every project.`
      : `Exported ${format.fileName}. Import it later to restore every file.`)
  }

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return
    try {
      const imported = parseImportedProject(await file.text())
      const result = addImportedProject(libraryRef.current, imported)
      clearPendingPracticeCheck()
      // The copy is personal, whatever classroom or review is open.
      setReviewProject(null)
      if (activeOrganizationId !== null) suppressNextCloudLoadNoticeRef.current = true
      setActiveOrganizationId(null)
      libraryRef.current = result.library
      setLibrary(result.library)
      setActivePath(result.project.files[0].path)
      setShowArchived(false)
      setNotice(importNotice(result, imported, 'file'))
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Import failed.')
    } finally {
      if (importInputRef.current) importInputRef.current.value = ''
    }
  }

  const downloadCompleteWorkspace = () => {
    try {
      downloadWorkspaceBackup(createWorkspaceBackup({
        library: libraryRef.current,
        account: account?.id,
        theme: themePreference,
        colorMode: colorModePreference,
      }))
      setNotice('Complete workspace backup downloaded.')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Workspace backup failed.')
    }
  }

  const restoreCompleteWorkspace = async (file: File | undefined) => {
    if (!file) return
    try {
      const workspace = openWorkspace()
      const backup = parseWorkspaceBackup(await file.text(), account?.id)
      if (openWorkspace() !== workspace) return
      if (!account) takeStoredProjects()
      const data = withAccountNumbers(backup.data, libraryRef.current, readRemovals())
      const merged = mergeWorkspaceLibraries(libraryRef.current, data.library, readRemovals(), readStoredLibrary())
      const nextCheckpoints = mergeCheckpointLibraries(loadCheckpointLibrary(), data.checkpoints)
      const nextPracticeProgress = mergePracticeProgress(loadPracticeProgress(), data.practiceProgress)
      const nextLessonLinks = mergeLessonLinks(loadLessonLinks(), data.lessonLinks, merged.projects.map((candidate) => candidate.id))
      // The backup's open project can be in another workspace than the one on screen.
      const here = merged.projects.filter((candidate) => projectContextMatches(candidate, activeOrganizationId))
      const nextProject = here.find((candidate) => candidate.id === merged.activeProjectId) ?? here.find((candidate) => !isArchived(candidate)) ?? here[0] ?? merged.projects[0]
      const nextLibrary = { ...merged, activeProjectId: nextProject.id }

      const localRestoreAvailable = persistWorkspaceRestore({
        library: nextLibrary,
        checkpoints: nextCheckpoints,
        practiceProgress: nextPracticeProgress,
        lessonLinks: nextLessonLinks,
        theme: backup.data.preferences.theme,
        colorMode: backup.data.preferences.colorMode,
      })
      if (localRestoreAvailable) savedLibraryRef.current = nextLibrary
      forgetRemoval(...nextLibrary.projects)
      setLocalBackupAvailable(localRestoreAvailable)
      skipRestorePersistenceRef.current.library = true
      skipRestorePersistenceRef.current.theme = themePreference !== backup.data.preferences.theme
      skipRestorePersistenceRef.current.colorMode = colorModePreference !== backup.data.preferences.colorMode
      clearPendingPracticeCheck()
      setReviewProject(null)
      libraryRef.current = nextLibrary
      setLibrary(nextLibrary)
      setActivePath(nextProject.files[0].path)
      setCheckpoints(nextCheckpoints[nextProject.id] ?? [])
      setCompletedPracticeIds(nextPracticeProgress.completedChallengeIds)
      setLessonLinks(nextLessonLinks)
      setThemePreference(backup.data.preferences.theme)
      setColorModePreference(backup.data.preferences.colorMode)
      setShowArchived(isArchived(nextProject))
      changeMobileTab('code')
      setWorkspaceTransferOpen(false)
      const one = backup.leftOut === 1
      const leftOut = !backup.leftOut ? '' : account
        ? ` ${backup.leftOut} belonged to someone else and stayed out.`
        : ` ${backup.leftOut} project${one ? ' belongs' : 's belong'} to an account. Sign in and restore this file again to add ${one ? 'it' : 'them'}.`
      setNotice(`Workspace restored: ${backup.data.library.projects.length} project${backup.data.library.projects.length === 1 ? '' : 's'} and your learning progress were added.${leftOut}`)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Workspace restore failed.')
    } finally {
      if (workspaceRestoreInputRef.current) workspaceRestoreInputRef.current.value = ''
    }
  }

  // Projects made with nobody signed in go into an account only after a yes. Each account is asked once.
  useEffect(() => {
    if (account && isSignedIn) queueMicrotask(() => setOffered(projectsToOffer(account.id)))
  }, [account, isSignedIn])

  const answerOffer = (ids: ReadonlySet<string>) => {
    setOffered([])
    if (!account) return
    const openThere = readList(null)?.activeProjectId
    const moved = moveProjects(null, account.id, ids)
    if (!moved) {
      setNotice("This browser's storage is full, so your projects could not be added. They are still here, and you will be asked again.")
      return
    }
    rememberOffer(account.id, offered)
    const kind = takeLanguageLink()
    const others = (current: ProjectLibrary) => current.projects.filter((project) => project !== initial.spare && !moved.some(({ id }) => id === project.id))
    if (moved.length === 0 && !kind) {
      if (initial.spare) scheduleCloudSave(initial.spare.id)
      return
    }
    // The link names a language: added work of that language opens first, then the account's own, then a new project.
    const wanted = kind ? moved.filter((project) => project.kind === kind && !isArchived(project)) : moved
    const first = wanted.find(({ id }) => id === openThere) ?? wanted[0] ?? moved[0]
    const merged = { activeProjectId: first?.id ?? libraryRef.current.activeProjectId, projects: [...moved, ...others(libraryRef.current)] }
    const next = kind ? openRequestedKind(merged, kind).library : merged
    const opened = next.projects.find(({ id }) => id === next.activeProjectId)!
    clearPendingPracticeCheck()
    setReviewProject(null)
    setLibrary(next)
    setActivePath(opened.entryPath)
    setShowArchived(isArchived(opened))
    if (kind) changeMobileTab('code')
    if (moved.length === 0) return
    setLessonLinks(loadLessonLinks())
    setCompletedPracticeIds(completedPracticeChallengeIds())
    moved.forEach(({ id }) => scheduleCloudSave(id))
    setNotice(moved.length === 1 ? '1 project added to your account.' : `${moved.length} projects added to your account.`)
  }

  const unchecked = Boolean(account) && !isSignedIn && !authLoading
  // Nothing while it is being checked: any line could turn out wrong.
  const whereWorkIs = isSignedIn ? WORK_IN_ACCOUNT : authLoading ? '' : localBackupAvailable === false ? WORK_NOT_KEPT : unchecked ? WORK_WAITS_HERE : WORK_STAYS_HERE
  useEffect(() => {
    queueMicrotask(() => setNotice((current) => unchecked ? UNCHECKED_NOTICE : current === UNCHECKED_NOTICE ? '' : current))
  }, [unchecked])

  // Signing in opens the learner's own work, and that browser goes straight there from then on.
  useEffect(() => {
    if (!isSignedIn) return
    forgetFrontPage()
    queueMicrotask(() => setWelcomeVisible(false))
  }, [isSignedIn])

  // A returning signed-in learner sees neither the front page nor sign-in prompts while their session is checked.
  const frontDoorOpen = (aboutOpen || (welcomeVisible && !isSignedIn && !workspaceIsSettling)) && !inviteRequiresAuth
  useEffect(() => {
    if (!frontDoorOpen) return
    const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')]
    metas.forEach((meta) => meta.setAttribute('content', FRONT_PAGE_THEME_COLOR))
    return () => metas.forEach((meta) => meta.setAttribute('content', THEME_COLORS[resolvedTheme]))
  }, [frontDoorOpen, resolvedTheme])

  return (
    <main
      className={`app-shell ${frontDoorOpen ? 'door-open' : ''} ${sidebarCollapsed ? 'sidebar-collapsed' : ''} ${editorExpanded ? 'editor-expanded' : ''} ${inviteRequiresAuth ? 'invite-auth-mode' : ''} mobile-tab-${mobileTab}`}
      data-theme={resolvedTheme}
      data-color-mode={colorModePreference}
    >
      {frontDoorOpen && (
        <FrontDoor
          account={cloudEnabled ? <AuthControls cloudEnabled sessionLoading={authLoading} /> : null}
          note={whereWorkIs}
          returning={!welcomeVisible}
          onLeave={leaveFrontDoor}
          onNewProject={(kind) => {
            leaveFrontDoor()
            addProject(kind)
          }}
          onOpenPractice={() => {
            leaveFrontDoor()
            if (welcomeVisible) addProject('python')
            else changeMobileTab('code')
            openPracticeLab()
          }}
          onOpenProject={openDoorProject}
        />
      )}
      <button className="skip-link" type="button" onClick={skipToEditor}>Skip to code editor</button>
      <AppBar
        canEditProject={canEditProject}
        guideLabel={`${projectKindDefinition(project.kind).shortLabel} guide`}
        projectKey={instanceKey}
        projectTitle={project.title}
        saveLabel={workspaceSaveLabel}
        shareDisabled={Boolean(project.organizationId)}
        shareDisabledReason="External snapshot sharing is disabled for classroom projects"
        account={<AuthControls cloudEnabled={cloudEnabled} sessionLoading={authLoading} />}
        history={(
          <CheckpointMenu
            canEditProject={canEditProject}
            checkpointMenuIsOpen={checkpointMenuIsOpen && mobileTab !== 'history'}
            checkpointMenuRef={checkpointMenuRef}
            checkpoints={checkpoints}
            onCheckpointMenuChange={setCheckpointMenuOpen}
            onRestoreCheckpoint={(checkpoint) => {
              setCheckpointMenuOpen(false)
              requestRestoreCheckpoint(checkpoint)
            }}
            onSaveCheckpoint={saveCheckpoint}
          />
        )}
        settings={(
          <WorkspaceSettings
            activeWorkspaceId={activeOrganizationId}
            canCreateOrganization={Boolean(isSignedIn && canCreateOrganization)}
            colorMode={colorModePreference}
            theme={themePreference}
            workspaceDescription={workspaceDescription}
            workspaceIsSettling={workspaceIsSettling}
            workspaces={[
              { id: 'personal', label: 'Personal projects' },
              ...organizations.map((organization) => ({
                id: String(organization.id),
                label: `${organization.name}${organization.archived_at ? ' (Archived)' : ''}`,
              })),
            ]}
            onColorModeChange={setColorModePreference}
            onCreateOrganization={() => setOrgCreateOpen(true)}
            onThemeChange={setThemePreference}
            onWorkspaceChange={setActiveOrganizationId}
          />
        )}
        menu={(
          <ProjectMenu
            activeOrganizationId={activeOrganizationId}
            canEditProject={canEditProject}
            exportLabel={exportLabel}
            exportTitle={exportFormat.kind === 'source' ? `Download ${exportFormat.fileName}` : 'Export every file as a .json project you can import later'}
            project={project}
            projectCount={activeContextProjects.length}
            phoneExtras={<AuthControls cloudEnabled={cloudEnabled} sessionLoading={authLoading} />}
            onArchive={requestArchiveProject}
            onDelete={requestDeleteProject}
            onDownload={downloadCurrentProject}
            onDuplicate={requestProjectCopy}
            onImport={() => importInputRef.current?.click()}
            onOpenWorkspaceBackup={() => setWorkspaceTransferOpen(true)}
            onRestore={() => { void restoreProject() }}
            onVisibilityChange={updateProjectVisibility}
          />
        )}
        classroom={activeOrganization && canUseInstructorPanel
          ? { open: instructorPanelOpen, onToggle: () => setInstructorPanelOpen((current) => !current) }
          : null}
        onOpenGuide={() => openLanguageGuide()}
        onOpenPractice={openPracticeLab}
        onRename={renameProject}
        onRenameDone={finishRenamingProject}
        onShare={requestShareLink}
      />
      <input ref={importInputRef} hidden type="file" accept="application/json,.json" onChange={(event) => handleImportFile(event.target.files?.[0])} />

      {legacySite && (
        <section className="domain-move-banner" aria-label="Håfa Code has moved">
          <div>
            <strong>Håfa Code has a new home.</strong>
            <span>Save a workspace backup before moving so browser-only projects and Practice Lab progress come with you.</span>
          </div>
          <div className="domain-move-actions">
            <button className="primary" type="button" onClick={() => setWorkspaceTransferOpen(true)}><DatabaseBackup size={16} aria-hidden="true" /> Back up first</button>
            <a href={PUBLIC_SITE_URL}>Open the new site</a>
          </div>
        </section>
      )}

      {pendingInvitationToken && pendingInvitation && (
        <section className={`invite-accept-panel panel${inviteRequiresAuth ? ' invite-accept-panel-focused' : ''}`} aria-label="Organization invitation">
          {inviteRequiresAuth && <img className="invite-map" src="/images/guam-paper-1116.webp" width="1116" height="1185" alt="" />}
          <div>
            <p className="eyebrow">Invitation</p>
            <h2>{pendingInvitation.organization?.name || 'Organization'} invited you as {pendingInvitation.role === 'instructor' ? 'an instructor' : 'a student'}</h2>
            <p className="helper-text" role={invitationProblem ? 'alert' : undefined}>
              {invitationProblem ? `${invitationProblem}${invitationRefused && user ? ` You're signed in as ${user.email}.` : ''}` : (isSignedIn
                ? invitationAccepting ? 'Accepting your invitation...' : `Signed in as ${user?.email || 'your account'}.`
                : 'Sign in or create your account with the invited email, then this invitation will be accepted here.')}
            </p>
          </div>
          {inviteRequiresAuth && (
            <div className="invite-auth-actions">
              <SignInButton className="secondary" />
              <button className="primary" type="button" onClick={cloudAuth.openSignUp}><UserPlus size={16} aria-hidden="true" /> Create account</button>
            </div>
          )}
          {invitationProblem ? (
            <div className="invite-auth-actions">
              {!isSignedIn && unconfirmed && <SignOutButton signOut={unconfirmed.signOut} />}
              {invitationRefused ? <button className="secondary" type="button" onClick={closeInvitation}>Close</button> : (
                <button className="primary" type="button" aria-disabled={invitationAccepting} onClick={() => tryInvitationAgain(pendingInvitationToken)}>
                  {invitationAccepting ? <Loader2 className="spin" size={16} aria-hidden="true" /> : <RotateCcw size={16} aria-hidden="true" />} {!isSignedIn && unconfirmed?.signOutFailed ? 'Retry sign-in' : 'Try again'}
                </button>
              )}
            </div>
          ) : isSignedIn && invitationAccepting && <Loader2 className="spin" size={20} />}
        </section>
      )}

      {!inviteRequiresAuth && (
      <>
      {instructorPanelOpen && activeOrganization && (
        <section className="instructor-panel panel">
          <div className="panel-header">
            <div>
              <p className="eyebrow">Classroom</p>
              <h2><ShieldCheck size={18} /> {activeOrganization.name}</h2>
              <p className="helper-text">{orgMembers.length} member{orgMembers.length === 1 ? '' : 's'} · {pendingInvitations.length} pending invite{pendingInvitations.length === 1 ? '' : 's'}</p>
            </div>
            <button
              className="ghost"
              type="button"
              onClick={() => setInstructorPanelOpen(false)}
            >
              Close
            </button>
          </div>
          <div
            className="classroom-tabs"
            role="tablist"
            aria-label="Classroom tools"
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
              const currentIndex = tabs.indexOf(event.target as HTMLButtonElement)
              if (currentIndex < 0) return
              event.preventDefault()
              const nextIndex = event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? tabs.length - 1
                  : (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
              tabs[nextIndex].focus()
              tabs[nextIndex].click()
            }}
          >
            <button
              id="classroom-review-tab"
              className={classroomTab === 'review' ? 'active' : 'secondary'}
              type="button"
              role="tab"
              aria-controls="classroom-review-panel"
              aria-selected={classroomTab === 'review'}
              tabIndex={classroomTab === 'review' ? 0 : -1}
              onClick={() => setClassroomTab('review')}
            >
              Review work
            </button>
            <button
              id="classroom-people-tab"
              className={classroomTab === 'people' ? 'active' : 'secondary'}
              type="button"
              role="tab"
              aria-controls="classroom-people-panel"
              aria-selected={classroomTab === 'people'}
              tabIndex={classroomTab === 'people' ? 0 : -1}
              onClick={() => setClassroomTab('people')}
            >
              People
            </button>
            <button
              id="classroom-invitations-tab"
              className={classroomTab === 'invitations' ? 'active' : 'secondary'}
              type="button"
              role="tab"
              aria-controls="classroom-invitations-panel"
              aria-selected={classroomTab === 'invitations'}
              tabIndex={classroomTab === 'invitations' ? 0 : -1}
              onClick={() => setClassroomTab('invitations')}
            >
              Invitations
            </button>
            {canManageOrgMembers && (
              <button
                id="classroom-settings-tab"
                className={classroomTab === 'settings' ? 'active' : 'secondary'}
                type="button"
                role="tab"
                aria-controls="classroom-settings-panel"
                aria-selected={classroomTab === 'settings'}
                tabIndex={classroomTab === 'settings' ? 0 : -1}
                onClick={() => {
                  setSchoolYearDraft(activeOrganization.school_year || '')
                  setClassroomTab('settings')
                  api.getOrganizationAuditEvents(String(activeOrganization.id)).then((res) => {
                    if (res.data) setAuditEvents(res.data)
                    if (res.error) setNotice(`Could not load classroom activity: ${res.error}`)
                  })
                }}
              >
                Settings
              </button>
            )}
          </div>
          {workspaceArchived && (
            <p className="helper-text" role="status">
              This classroom is archived. Projects, roster changes, invitations, and settings are read-only until an owner restores it.
            </p>
          )}
          <div
            id="classroom-review-panel"
            role="tabpanel"
            aria-labelledby="classroom-review-tab"
            hidden={classroomTab !== 'review'}
          >
            {classroomTab === 'review' && (
              <ClassroomReviewPanel
                key={activeOrganization.id}
                organizationId={String(activeOrganization.id)}
                members={orgMembers}
                membersError={orgMembersError}
                membersLoading={orgMembersLoading}
                onOpenProject={openClassroomReviewProject}
                onRefreshMembers={() => setOrgMembersReloadRevision((current) => current + 1)}
              />
            )}
          </div>
          {canManageOrgMembers && (
            <div
              id="classroom-settings-panel"
              className="classroom-settings"
              role="tabpanel"
              aria-labelledby="classroom-settings-tab"
              hidden={classroomTab !== 'settings'}
            >
              <label className="file-path-field" htmlFor="school-year">
                <span>School year or term</span>
                <input
                  id="school-year"
                  value={schoolYearDraft}
                  onChange={(event) => setSchoolYearDraft(event.target.value)}
                  placeholder="2026–2027"
                  maxLength={40}
                  disabled={workspaceArchived}
                />
              </label>
              <div className="classroom-settings-actions">
                <button type="button" onClick={saveOrganizationSettings} disabled={workspaceArchived}>Save settings</button>
                <button className="secondary" type="button" onClick={exportOrganization}>
                  <Download size={15} /> Export classroom
                </button>
                <button className={workspaceArchived ? 'secondary' : 'danger-quiet'} type="button" onClick={toggleOrganizationArchive}>
                  {workspaceArchived ? 'Restore classroom' : 'Archive classroom'}
                </button>
              </div>
              <p className="helper-text">Exports include the roster, source files, and feedback. Archived classrooms stay available for review and export, but project source and invitations become read-only.</p>
              <div className="audit-event-list" aria-label="Recent classroom activity">
                <div className="section-row">
                  <strong>Recent activity</strong>
                  <small>{auditEvents.length} event{auditEvents.length === 1 ? '' : 's'}</small>
                </div>
                {auditEvents.slice(0, 12).map((event) => (
                  <div className="audit-event-row" key={event.id}>
                    <span>{event.action.replaceAll('.', ' ')}</span>
                    <small>{event.actor?.full_name || 'System'} · {formatUpdatedAt(event.created_at)}</small>
                  </div>
                ))}
                {auditEvents.length === 0 && <p className="helper-text">No classroom activity has been recorded yet.</p>}
              </div>
            </div>
          )}
          <div
            id="classroom-invitations-panel"
            role="tabpanel"
            aria-labelledby="classroom-invitations-tab"
            hidden={classroomTab !== 'invitations'}
          >
          {classroomTab === 'invitations' && canInviteOrgMembers && (
            <div className="invite-workflow">
              <form className="invite-form" onSubmit={inviteOrgMember}>
                <label className="file-path-field" htmlFor="invite-email">
                  <span>Student emails</span>
                  <textarea
                    id="invite-email"
                    value={inviteEmailDraft}
                    onChange={(event) => setInviteEmailDraft(event.target.value)}
                    placeholder={'student1@example.com\nstudent2@example.com'}
                    rows={4}
                    disabled={workspaceArchived}
                  />
                </label>
                <label className="file-path-field" htmlFor="invite-role">
                  <span>Role</span>
                  <select
                    id="invite-role"
                    value={canManageOrgMembers ? inviteRoleDraft : 'student'}
                    onChange={(event) => setInviteRoleDraft(event.target.value as CloudOrgInvitation['role'])}
                    disabled={workspaceArchived}
                  >
                    <option value="student">Student</option>
                    {canManageOrgMembers && <option value="instructor">Instructor</option>}
                  </select>
                </label>
                <button type="submit" disabled={workspaceArchived || invitationSending !== null || emailAvailable === null}>
                  {emailAvailable === false ? <LinkIcon size={16} /> : <Send size={16} />} {inviteButtonLabel}
                </button>
              </form>
              <p className="helper-text">Paste one email or a whole roster separated by lines, commas, or spaces. {emailAvailable
                ? 'Hafa Code emails each person a link, and keeps the links here too.'
                : emailAvailable === false && 'Hafa Code makes a link for each person. Copy it and send it to them yourself.'}</p>
              {orgInvitationsFailed && (
                <div className="invite-load-error" role="alert">
                  Couldn't load the invitations.
                  <button className="secondary compact" type="button" onClick={() => { setOrgInvitationsFailed(false); setOrgInvitationsReloadRevision((current) => current + 1) }}>
                    <RotateCcw size={14} aria-hidden="true" /> Try again
                  </button>
                </div>
              )}
              {lastInviteUrl && (
                <label className="file-path-field invite-link-field" htmlFor="last-invite-url">
                  <span>Latest invite link</span>
                  <input id="last-invite-url" readOnly value={lastInviteUrl} onFocus={(event) => event.currentTarget.select()} />
                </label>
              )}
            </div>
          )}
          {classroomTab === 'invitations' && canInviteOrgMembers && orgInvitations.length > 0 && (
            <div className="pending-invite-list" aria-label="Pending invitations">
              <div className="section-row">
                <strong>Invitations</strong>
                <small>{pendingInvitations.length} pending</small>
              </div>
              {orgInvitations.map((invitation) => (
                <div key={invitation.id ?? invitation.token} className="invite-row">
                  <div>
                    <strong>{invitation.email || 'Invitation'}</strong>
                    <small>
                      {invitation.role}
                      {invitation.accepted_at ? ' · accepted' : ` · ${deliveryLabel(invitation)}`}
                    </small>
                    {invitation.delivery_error && <small className="invite-delivery-error">{invitation.delivery_error}</small>}
                  </div>
                  {!invitation.accepted_at && (
                    <div className="invite-actions">
                      <button className="secondary compact" type="button" disabled={workspaceArchived} aria-label={`Copy link for ${invitation.email || 'this person'}`} onClick={() => copyInvitationLink(invitation)}>
                        <Copy size={14} /> Copy link
                      </button>
                      {emailAvailable && (
                        <button className="secondary compact" type="button" disabled={workspaceArchived || invitationSending !== null} aria-label={`${invitationSending === invitation.id ? 'Sending…' : 'Resend'} to ${invitation.email || 'this person'}`} onClick={() => resendInvitation(invitation)}>
                          <Send size={14} /> {invitationSending === invitation.id ? 'Sending…' : 'Resend'}
                        </button>
                      )}
                      <button className="danger-quiet compact" type="button" disabled={workspaceArchived} aria-label={`Revoke invitation for ${invitation.email || 'this person'}`} onClick={() => revokeInvitation(invitation)}>
                        <Trash2 size={14} /> Revoke
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          </div>
          <div
            id="classroom-people-panel"
            role="tabpanel"
            aria-labelledby="classroom-people-tab"
            hidden={classroomTab !== 'people'}
          >
          {classroomTab === 'people' && (
          <div className="people-panel">
            <label className="classroom-search" htmlFor="member-search">
              <Search size={16} />
              <input
                id="member-search"
                value={memberSearchDraft}
                onChange={(event) => setMemberSearchDraft(event.target.value)}
                placeholder="Search people by name, email, or role"
              />
            </label>
            <div className="member-list" aria-label="Organization members">
            {filteredOrgMembers.length === 0 && (
              <p className="empty-project-list">{orgMembers.length === 0 ? 'No members in this organization yet.' : 'No people match that search.'}</p>
            )}
            {filteredOrgMembers.map((member) => {
              const isCurrentMember = member.id === user?.id
              return (
                <article key={member.id} className="member-row">
                  <div className="member-main">
                    <strong>{member.full_name}</strong>
                    <small>{member.email}</small>
                    <div className="member-badges">
                      <span>{member.organization_role}</span>
                      {isCurrentMember && <span>You</span>}
                    </div>
                  </div>
                  {canManageOrgMembers && !isCurrentMember ? (
                    <div className="member-actions">
                      <select
                        aria-label={`Role for ${member.full_name}`}
                        className="member-role-select"
                        value={member.organization_role}
                        onChange={(event) => updateOrgMemberRole(member, event.target.value as CloudOrgMember['organization_role'])}
                        disabled={workspaceArchived}
                      >
                        <option value="student">Student</option>
                        <option value="instructor">Instructor</option>
                        <option value="owner">Owner</option>
                      </select>
                      <button className="danger-quiet compact" type="button" disabled={workspaceArchived} onClick={() => removeOrgMember(member)}>
                        <Trash2 size={14} /> Remove
                      </button>
                    </div>
                  ) : (
                    <div className="member-actions member-actions-readonly">
                      <span>{isCurrentMember ? 'Signed in as you' : 'Managed by owner'}</span>
                    </div>
                  )}
                </article>
              )
            })}
            </div>
          </div>
          )}
          </div>
        </section>
      )}
      </>
      )}

      <MobileHome
        account={cloudEnabled && !isSignedIn && cloudAuth.status !== 'checking' && cloudAuth.status !== 'off' ? <AuthControls cloudEnabled sessionLoading={authLoading} /> : null}
        note={whereWorkIs}
        active={mobileTab === 'home'}
        file={activeFile}
        project={project}
        onContinue={() => changeMobileTab('code')}
        onNewProject={addProject}
        onOpenGuide={() => openLanguageGuide()}
        onOpenPractice={openPracticeLab}
        onRun={runFromMobileCode}
      />

      <div className={`coding-stage${learningSidecarOpen ? ' learning-open' : ''}`}>
        <div className="layout-grid">
          <ProjectSidebar
            activeOrganizationId={activeOrganizationId}
            activeProjectCount={activeContextProjects.length}
            archivedProjectCount={archivedContextProjects.length}
            currentProjectId={project.id}
            currentProjectTitle={project.title}
            isSignedIn={isSignedIn}
            mobileProjectsOpen={mobileTab === 'projects'}
            projects={visibleProjects}
            showArchived={showArchived}
            userId={user?.id}
            userName={user?.full_name}
            workspaceName={activeOrganization ? activeOrganization.name : 'Personal projects'}
            workspaceNote={activeOrganization ? workspaceDescription : undefined}
            onAddProject={addProject}
            onCollapse={() => setSidebarCollapsed(true)}
            onExpand={() => setSidebarCollapsed(false)}
            onSelectProject={setActiveProject}
            onShowArchivedChange={setShowArchived}
          />

          <section className="main-workspace">
            <ProjectStatusBanner
              canEditProject={canEditProject}
              localBackupAvailable={localBackupAvailable}
              ownerLabel={activeOrganizationId ? currentProjectOwnerLabel : ''}
              project={project}
              readOnlyReview={Boolean(reviewProject)}
              onRestore={() => { void restoreProject() }}
            />

            {lessonReturn && <LessonBar key={`lesson:${instanceKey}`} lesson={lessonReturn} onCopyForLearn={copyCodeForLearn} onGetHint={hintTarget ? getHint : undefined} />}

            {mobileTab === 'history' && (
              <CheckpointPage
                canEditProject={canEditProject}
                checkpoints={checkpoints}
                onRestoreCheckpoint={requestRestoreCheckpoint}
                onSaveCheckpoint={saveCheckpoint}
              />
            )}

            {canAccessProjectFeedback && (
              <ProjectFeedback key={`feedback:${project.id}`} projectId={project.id} files={project.files} currentUserId={user?.id} />
            )}

            {currentPracticeChallengeId && !currentPracticeChallenge && practiceLabState !== 'ready' && (
              <section className="practice-session practice-session-loading panel" aria-label="Practice challenge">
                {practiceLabState === 'failed' ? (
                  <>
                    <span>The practice challenge could not load. Your code is safe.</span>
                    <button className="secondary compact" type="button" onClick={retryPracticeLab}>Try again</button>
                  </>
                ) : (
                  <span role="status"><Loader2 className="spin" size={16} aria-hidden="true" /> Loading your practice challenge…</span>
                )}
              </section>
            )}

            {currentPracticeChallenge && (
              <PracticeSessionPanel
                key={`${instanceKey}:${currentPracticeChallenge.id}`}
                challenge={currentPracticeChallenge}
                checking={practiceChecking}
                completed={completedPracticeIds.includes(currentPracticeChallenge.id)}
                nextChallenge={nextPracticeChallenge}
                result={practiceResult}
                onCheck={checkPracticeWork}
                onOpenLab={() => openPracticeLabAtChallenge(nextPracticeChallenge?.id ?? currentPracticeChallenge.id)}
                onStartNext={() => {
                  if (nextPracticeChallenge) startPracticeChallenge(nextPracticeChallenge)
                }}
              />
            )}

            <EditorWorkspace
              activeFile={activeFile}
              canEditProject={canEditProject}
              editorExpanded={editorExpanded}
              editorFontSize={editorFontSize}
              editorTheme={editorThemeFor(resolvedTheme)}
              entryFile={entryFile}
              project={project}
              runnerInstanceKey={instanceKey}
              textRevision={textRevision}
              showPlace={shownPlace}
              onCreateFile={openCreateFileDialog}
              onDeleteFile={deleteFile}
              onDuplicateFile={openDuplicateFileDialog}
              onEditorExpandedChange={setEditorExpanded}
              onOpenGuide={() => openLanguageGuide()}
              onOpenSqlFile={openSqlFile}
              onOpenPractice={openPracticeLab}
              onErrorAdviceChange={handleErrorAdviceChange}
              onRenameFile={openRenameFileDialog}
              onRunnerCancel={clearPendingPracticeCheck}
              onRunnerStart={handleRunnerStart}
              onRunnerComplete={handleRunnerComplete}
              onRunFromMobileCode={runFromMobileCode}
              onRunShortcut={() => {
                // Match the Run button: a blank entry file cannot run.
                if (projectKindCanRun(project.kind) && entryFile.content.trim()) window.dispatchEvent(new Event('hafa-code-run-active-project'))
              }}
              onSelectFile={setActivePath}
              onSetEntryPath={setEntryPath}
              onUpdateActiveFile={updateActiveFile}
              onLeavePage={() => { if (libraryRef.current !== library) saveLibrary(libraryRef.current) }}
            />
          </section>
        </div>

        <LazyLearningSidecar
          activeTab={learningTab}
          coachContext={learningCoachContext}
          completedChallengeIds={completedPracticeIds}
          focusChallengeId={practiceLabFocusChallengeId}
          guideKind={languageGuideKind}
          guideNavigationRevision={guideNavigationRevision}
          guideTopicId={languageGuideTopicId}
          kind={project.kind}
          open={learningSidecarOpen}
          onActiveTabChange={setLearningTab}
          onClose={() => setLearningSidecarOpen(false)}
          onBackToCode={backToCode}
          onOpenGuideTopic={openLanguageGuide}
          onStartChallenge={startPracticeChallenge}
          onTryExample={tryGuideExample}
        />
      </div>

      <MobileWorkspaceNav activeTab={mobileTab} projectKind={project.kind} onChange={changeMobileTab} />

      <FloatingDock>
        {notice && (
          <Toast
            key={notice}
            message={notice}
            onDismiss={() => setNotice('')}
            action={lessonReopen && notice === initial.notice ? { label: 'Start over', onAction: startLessonOver } : null}
          />
        )}
        {learningCoachContext && !learningSidecarOpen && (
          <button
            className="learning-coach-launcher"
            type="button"
            onClick={() => {
              setLearningTab('coach')
              setLearningSidecarOpen(true)
            }}
          >
            <Bug size={17} aria-hidden="true" /> Fix this error
          </button>
        )}
      </FloatingDock>

      {workspaceTransferOpen && (
        <WorkspaceTransferDialog
          dialogRef={workspaceTransferDialogRef}
          isLegacyHost={legacySite}
          restoreInputRef={workspaceRestoreInputRef}
          onClose={() => setWorkspaceTransferOpen(false)}
          onDownloadBackup={downloadCompleteWorkspace}
          onRestoreFile={restoreCompleteWorkspace}
        />
      )}

      {offered.length > 0 && !inviteRequiresAuth && <BrowserProjectsDialog projects={offered} onAdd={answerOffer} onLeave={() => answerOffer(new Set())} />}
      {manualCopy !== null && <ManualCodeCopyDialog text={manualCopy.text} returnFocusTo={manualCopy.opener} onClose={() => setManualCopy(null)} />}
      <WorkspaceDialogs
        activeProjectCount={activeContextProjects.length}
        canEditProject={canEditProject}
        confirmAction={confirmAction}
        confirmDialogRef={confirmDialogRef}
        copyDestinationId={copyDestinationId}
        copyDestinations={projectCopyDestinations}
        copyDialogOpen={copyDialogOpen}
        copyDialogRef={copyDialogRef}
        copySubmitting={copySubmitting}
        fileDialog={fileDialog}
        fileDialogError={fileDialogError}
        fileDialogRef={fileDialogRef}
        isSignedIn={isSignedIn}
        orgCreateOpen={orgCreateOpen}
        orgDialogRef={orgDialogRef}
        orgNameDraft={orgNameDraft}
        pendingCheckpoint={pendingCheckpoint}
        project={project}
        projectActionsDialogRef={projectActionsDialogRef}
        projectActionsOpen={projectActionsOpen}
        shareDialog={shareDialog}
        shareDialogRef={shareDialogRef}
        onArchiveProject={requestArchiveProject}
        onCloseConfirm={() => {
          setConfirmAction(null)
          setPendingCheckpoint(null)
        }}
        onCloseFileDialog={() => {
          setFileDialog(null)
          setFileDialogError("")
        }}
        onCloseOrganizationDialog={() => setOrgCreateOpen(false)}
        onCloseProjectActions={() => setProjectActionsOpen(false)}
        onCloseProjectCopy={() => {
          if (!copySubmitting) setCopyDialogOpen(false)
        }}
        onCloseShareDialog={closeShareDialog}
        onConfirmProjectAction={confirmProjectAction}
        onConfirmProjectCopy={() => { void confirmProjectCopy() }}
        onConfirmShare={() => { void copyShareLink() }}
        onCreateOfflineShare={() => { void createOfflineShareLink() }}
        onCopyShareLink={async () => {
          if (shareDialog?.stage !== 'ready') return
          const copied = await writeClipboardText(shareDialog.url)
          setShareDialog((current) => current ? { ...current, copied } : current)
          setNotice(copied ? "Share link copied." : COPY_LINK_YOURSELF)
        }}
        onCreateOrganization={createOrganization}
        onDuplicateProject={requestProjectCopy}
        onProjectCopyDestinationChange={setCopyDestinationId}
        onFilePathChange={(path) => {
          setFileDialog((current) => current ? { ...current, path } : current)
          setFileDialogError("")
        }}
        onOrganizationNameChange={setOrgNameDraft}
        onRequestDeleteProject={requestDeleteProject}
        onRestoreProject={() => {
          setProjectActionsOpen(false)
          void restoreProject()
        }}
        onSubmitFileDialog={submitFileDialog}
      />

      <footer className="oss-footer" aria-label="About and support" data-dock-avoid>
        <a href="/?about" rel="noopener" onClick={keepUnsavedWork}>About Hafa Code</a>
        <span aria-hidden="true">·</span>
        <a href="https://github.com/Shimizu-Technology/hafa-code" target="_blank" rel="noreferrer">
          Code on GitHub
        </a>
        <span aria-hidden="true">·</span>
        <a href="https://cheerpj.com/" target="_blank" rel="noreferrer">
          Java powered by CheerpJ
        </a>
        <span aria-hidden="true">·</span>
        <a href="/licenses/java/" target="_blank" rel="noreferrer">
          Java licenses
        </a>
        <span aria-hidden="true">·</span>
        <a href="/privacy/" target="_blank" rel="noreferrer">Privacy</a>
        <span aria-hidden="true">·</span>
        <a href="mailto:support@shimizu-technology.com">
          Help &amp; Contact: support@shimizu-technology.com
        </a>
      </footer>
    </main>
  )
}
