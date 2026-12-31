import type { ProjectCheckpoint, ProjectFile, ProjectKind, ProjectSnapshot, ProjectVisibility, SavedProject } from './codeRunner'
import { sameText, settleLateSave } from './accountLists'
import { isCloudProjectId } from './cloudProjectId'
import { normalizeProject } from './projectStorage'
import { openWorkspace, readLastAccount } from './workspaceAccount'

const API_BASE_URL = import.meta.env.VITE_API_URL || ''
let getAuthToken: (() => Promise<string | null | undefined>) | null = null

export interface CloudUser {
  id: number
  email: string
  first_name: string | null
  last_name: string | null
  full_name: string
  role: string
}

export interface CloudOrganization {
  id: number
  name: string
  slug: string
  role: 'student' | 'instructor' | 'owner' | 'admin'
  school_year?: string | null
  archived_at?: string | null
}

export interface CloudOrgMember extends CloudUser {
  membership_id: number
  organization_role: 'student' | 'instructor' | 'owner'
  joined_at: string
}

export interface CloudOrgInvitation {
  id?: number
  token: string
  email?: string
  role: 'student' | 'instructor'
  invitation_url?: string
  /** `unknown`: no clear answer came from the email service, so the email may or may not have gone out. */
  delivery_status?: 'pending' | 'queued' | 'sent' | 'failed' | 'unknown'
  delivery_error?: string
  last_sent_at?: string
  send_attempts?: number
  accepted_at?: string | null
  expires_at: string
  created_at?: string
  organization?: {
    id: number
    name: string
    slug: string
  }
}

export interface CloudProjectComment {
  id: number
  body: string
  file_path: string | null
  line_number: number | null
  resolved_at: string | null
  edited_at: string | null
  created_at: string
  updated_at: string
  author: {
    id: number
    full_name: string
    role: 'student' | 'instructor' | 'owner' | 'admin'
  }
  resolved_by: {
    id: number
    full_name: string
  } | null
}

export interface CloudAuditEvent {
  id: number
  action: string
  actor: { id: number; full_name: string } | null
  target_type: string | null
  target_id: number | null
  metadata: Record<string, unknown>
  created_at: string
}

export interface CloudProjectSummary {
  id: string
  title: string
  kind: ProjectKind
  entryPath: string | null
  visibility: ProjectVisibility
  organizationId: string | null
  owner: { id: number; fullName: string } | null
  organization: { id: number; name: string; slug: string } | null
  archivedAt: string | null
  createdAt: string
  updatedAt: string
  fileCount: number
  unresolvedFeedbackCount: number
}

interface ApiProjectFile {
  path: string
  language: ProjectFile['language']
  content: string
  position?: number
}

type ApiProjectSnapshot = Omit<ProjectSnapshot, 'entryPath'> & {
  entryPath?: string
  entry_path?: string
}

interface ApiProject {
  id: number
  title: string
  kind: ProjectKind
  entry_path: string | null
  visibility: ProjectVisibility
  organization_id: number | null
  owner?: { id: number; full_name: string } | null
  organization?: { id: number; name: string; slug: string } | null
  archived_at: string | null
  created_at: string
  updated_at: string
  lock_version: number
  files: ApiProjectFile[]
}

interface ApiProjectSummary {
  id: number
  title: string
  kind: ProjectKind
  entry_path: string | null
  visibility: ProjectVisibility
  organization_id: number | null
  owner?: { id: number; full_name: string } | null
  organization?: { id: number; name: string; slug: string } | null
  archived_at: string | null
  created_at: string
  updated_at: string
  file_count: number
  unresolved_feedback_count: number
}

interface ApiResponse<T> {
  data: T | null
  error: string | null
  status: number
  code?: string | null
  errorData?: Record<string, unknown> | null
}

interface ApiCheckpoint {
  id: number
  title: string
  created_at: string
  snapshot?: ApiProjectSnapshot
}

interface ApiShare {
  token: string
  title: string
  kind: ProjectKind
  created_at: string
  snapshot: ApiProjectSnapshot
}

/** The getter answers `undefined` when someone else than the open workspace's account is signed in by now. */
export function setAuthTokenGetter(getter: () => Promise<string | null | undefined>) {
  getAuthToken = getter
}

type RequestOptions = RequestInit & {
  /** Asks as this person, whichever workspace is open. */
  token?: string | null
  /** Takes an answer that came after the workspace it was asked from had closed. */
  late?: (data: unknown) => void
}

/** The workspace that asked is gone, and so is everyone who waits for this. */
const nobodyWaits = () => new Promise<never>(() => {})

/**
 * A request belongs to the workspace it was made in. It never goes out under another account, and once
 * another workspace is open its answer reaches nobody but `late`.
 */
async function fetchApi<T>(endpoint: string, { token: givenToken, late, ...options }: RequestOptions = {}): Promise<ApiResponse<T>> {
  const workspace = openWorkspace()
  const isLate = () => givenToken === undefined && openWorkspace() !== workspace
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  }

  let sent = false
  try {
    const token = givenToken !== undefined ? givenToken : getAuthToken ? await getAuthToken() : null
    if (isLate()) return nobodyWaits()
    if (token === undefined) return { data: null, error: 'Still checking who is signed in. Try again in a moment.', status: 0 }
    if (token) headers.Authorization = `Bearer ${token}`

    sent = true
    const response = await fetch(`${API_BASE_URL}${endpoint}`, { ...options, headers })
    if (isLate()) {
      if (late && response.ok) late(await response.json())
      return nobodyWaits()
    }
    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}))
      if (isLate()) return nobodyWaits()
      // Something between here and the server gave up waiting. The server itself says what is wrong.
      const isFromTheWay = [502, 503, 504].includes(response.status) && !errorBody.error && !errorBody.errors
      return {
        data: null,
        error: errorBody.error || (Array.isArray(errorBody.errors) ? errorBody.errors.join(', ') : null) || `Request failed with status ${response.status}`,
        status: response.status,
        code: typeof errorBody.code === 'string' ? errorBody.code : isFromTheWay ? 'no_answer' : null,
        errorData: errorBody,
      }
    }
    if (response.status === 204) return { data: null, error: null, status: response.status }
    const data = await response.json().catch(() => null) as T | null
    if (isLate()) {
      if (data) late?.(data)
      return nobodyWaits()
    }
    if (!data) return { data: null, error: 'The answer could not be read', status: 0, code: 'no_answer' }
    return { data, error: null, status: response.status }
  } catch (error) {
    if (isLate()) return nobodyWaits()
    // Once it has gone out, the server may have done what was asked.
    return { data: null, error: error instanceof Error ? error.message : 'Network error', status: 0, code: sent ? 'no_answer' : null }
  }
}

function apiProjectToSavedProject(project: ApiProject): SavedProject {
  const files = project.files
    .slice()
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((file) => ({ path: file.path, language: file.language, content: file.content }))
  const normalized = normalizeProject({
    id: String(project.id),
    title: project.title,
    kind: project.kind,
    visibility: project.visibility,
    organizationId: project.organization_id ? String(project.organization_id) : null,
    owner: project.owner ? { id: project.owner.id, fullName: project.owner.full_name } : null,
    organization: project.organization ?? null,
    entryPath: project.entry_path ?? undefined,
    files,
    createdAt: project.created_at,
    updatedAt: project.updated_at,
    archivedAt: project.archived_at,
    lockVersion: project.lock_version,
  })

  if (!normalized) throw new Error('Cloud project was not valid.')
  return normalized
}

/** Longer than a sleeping server needs to wake. */
const ANSWER_LIMIT_MS = 60_000
const NO_ANSWER = { data: null, error: "No answer came back, so we can't tell if this went through", status: 0, code: 'no_answer', conflictProject: null }

/**
 * Asks for a change to a project, and always answers: whoever waits holds back every other save of it.
 * No answer, or one that cannot be read, says nothing about what the server did.
 */
async function changeProject(endpoint: string, options: RequestOptions) {
  const workspace = openWorkspace()
  const request = new AbortController()
  let timer = 0
  const limit = new Promise<typeof NO_ANSWER>((resolve) => {
    timer = window.setTimeout(() => {
      // Nobody waits any more, and a late answer still settles that account's stored copy.
      if (openWorkspace() !== workspace) return
      resolve(NO_ANSWER)
      request.abort()
    }, ANSWER_LIMIT_MS)
  })
  const answer = async () => {
    const res = await fetchApi<{ project: ApiProject }>(endpoint, { ...options, signal: request.signal })
    const { error, status, code = null } = res
    try {
      if (code === 'no_answer') return NO_ANSWER
      if (error) return { data: null, error, status, code, conflictProject: code === 'project_conflict' && res.errorData?.project ? apiProjectToSavedProject(res.errorData.project as ApiProject) : null }
      return res.data ? { data: apiProjectToSavedProject(res.data.project), error: null, status, code: null, conflictProject: null } : NO_ANSWER
    } catch {
      return NO_ANSWER
    }
  }
  try {
    return await Promise.race([answer(), limit])
  } finally {
    window.clearTimeout(timer)
  }
}

/** For a save that is answered when its account's workspace has closed. */
function settlesLate(sent: SavedProject) {
  const { account } = openWorkspace()
  return (data: unknown) => {
    const saved = apiProjectToSavedProject((data as { project: ApiProject }).project)
    // An earlier text of a new project: the newer one stays unsent, and goes out when its account is open again.
    if (account && (isCloudProjectId(sent.id) || sameText(saved, sent))) settleLateSave(account.id, sent, saved, readLastAccount()?.id ?? null)
  }
}

function apiProjectToSummary(project: ApiProjectSummary): CloudProjectSummary {
  return {
    id: String(project.id),
    title: project.title,
    kind: project.kind,
    entryPath: project.entry_path,
    visibility: project.visibility,
    organizationId: project.organization_id ? String(project.organization_id) : null,
    owner: project.owner ? { id: project.owner.id, fullName: project.owner.full_name } : null,
    organization: project.organization ?? null,
    archivedAt: project.archived_at,
    createdAt: project.created_at,
    updatedAt: project.updated_at,
    fileCount: project.file_count,
    unresolvedFeedbackCount: project.unresolved_feedback_count,
  }
}

function savedProjectPayload(project: SavedProject) {
  return {
    title: project.title,
    kind: project.kind,
    entry_path: project.entryPath,
    visibility: project.visibility,
    organization_id: project.organizationId,
    lock_version: project.lockVersion,
    files: project.files.map((file, index) => ({ ...file, position: index })),
  }
}

function apiCheckpointToProjectCheckpoint(checkpoint: ApiCheckpoint): ProjectCheckpoint {
  return {
    id: String(checkpoint.id),
    title: checkpoint.title,
    createdAt: checkpoint.created_at,
    snapshot: checkpoint.snapshot
      ? {
          title: checkpoint.snapshot.title,
          kind: checkpoint.snapshot.kind,
          entryPath: checkpoint.snapshot.entryPath ?? checkpoint.snapshot.entry_path ?? '',
          files: checkpoint.snapshot.files,
        }
      : undefined,
  }
}

function shareSnapshotToSavedProject(share: ApiShare): SavedProject {
  const now = new Date().toISOString()
  const normalized = normalizeProject({
    id: crypto.randomUUID(),
    title: share.snapshot.title || share.title,
    kind: share.snapshot.kind || share.kind,
    visibility: 'private',
    organizationId: null,
    entryPath: share.snapshot.entryPath ?? share.snapshot.entry_path ?? undefined,
    files: share.snapshot.files.map((file) => ({ path: file.path, language: file.language, content: file.content })),
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  })

  if (!normalized) throw new Error('Shared project was not valid.')
  return normalized
}

export const api = {
  /** With a token, asks who that is before their workspace is open. */
  createSession: (token?: string | null) => fetchApi<{ user: CloudUser; organizations: CloudOrganization[] }>('/api/v1/sessions', { method: 'POST', token }),
  getOrganizations: async () => {
    const res = await fetchApi<{ organizations: CloudOrganization[] }>('/api/v1/organizations')
    return res.error ? { data: null, error: res.error } : { data: res.data?.organizations ?? [], error: null }
  },
  createOrganization: async (name: string) => {
    const res = await fetchApi<{ organization: CloudOrganization }>('/api/v1/organizations', {
      method: 'POST',
      body: JSON.stringify({ name }),
    })
    return res.error ? { data: null, error: res.error } : { data: res.data?.organization ?? null, error: null }
  },
  updateOrganization: async (organizationId: string, input: { name?: string; school_year?: string }) => {
    const res = await fetchApi<{ organization: CloudOrganization }>(`/api/v1/organizations/${organizationId}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    })
    return res.error ? { data: null, error: res.error } : { data: res.data?.organization ?? null, error: null }
  },
  archiveOrganization: async (organizationId: string) => {
    const res = await fetchApi<{ organization: CloudOrganization }>(`/api/v1/organizations/${organizationId}/archive`, { method: 'PATCH' })
    return res.error ? { data: null, error: res.error } : { data: res.data?.organization ?? null, error: null }
  },
  unarchiveOrganization: async (organizationId: string) => {
    const res = await fetchApi<{ organization: CloudOrganization }>(`/api/v1/organizations/${organizationId}/unarchive`, { method: 'PATCH' })
    return res.error ? { data: null, error: res.error } : { data: res.data?.organization ?? null, error: null }
  },
  exportOrganization: async (organizationId: string) => {
    const res = await fetchApi<{ export: Record<string, unknown> }>(`/api/v1/organizations/${organizationId}/export`)
    return res.error ? { data: null, error: res.error } : { data: res.data?.export ?? null, error: null }
  },
  getOrganizationAuditEvents: async (organizationId: string) => {
    const res = await fetchApi<{ audit_events: CloudAuditEvent[] }>(`/api/v1/organizations/${organizationId}/audit_events`)
    return res.error ? { data: null, error: res.error } : { data: res.data?.audit_events ?? [], error: null }
  },
  getOrgMembers: async (organizationId: string) => {
    const res = await fetchApi<{ members: CloudOrgMember[] }>(`/api/v1/organizations/${organizationId}/members`)
    return res.error ? { data: null, error: res.error } : { data: res.data?.members ?? [], error: null }
  },
  getOrgInvitations: async (organizationId: string) => {
    const res = await fetchApi<{ email_available?: boolean; invitations: CloudOrgInvitation[] }>(`/api/v1/organizations/${organizationId}/invitations`)
    return res.error ? { data: null, error: res.error } : { data: { emailAvailable: res.data?.email_available === true, invitations: res.data?.invitations ?? [] }, error: null }
  },
  createOrgInvitation: async (organizationId: string, email: string, role: CloudOrgInvitation['role']) => {
    const res = await fetchApi<{ invitation: CloudOrgInvitation }>(`/api/v1/organizations/${organizationId}/invite`, {
      method: 'POST',
      body: JSON.stringify({ email, role }),
    })
    return res.error ? { data: null, error: res.error } : { data: res.data?.invitation ?? null, error: null }
  },
  createOrgInvitations: async (organizationId: string, emails: string[], role: CloudOrgInvitation['role']) => {
    const res = await fetchApi<{ invitations: CloudOrgInvitation[]; errors: Array<{ email: string; errors: string[] }> }>(
      `/api/v1/organizations/${organizationId}/bulk_invite`,
      {
        method: 'POST',
        body: JSON.stringify({ emails, role }),
      },
    )
    if (res.status === 207 && res.errorData) {
      return {
        data: {
          invitations: Array.isArray(res.errorData.invitations) ? res.errorData.invitations as CloudOrgInvitation[] : [],
          errors: Array.isArray(res.errorData.errors) ? res.errorData.errors as Array<{ email: string; errors: string[] }> : [],
        },
        error: null,
      }
    }
    return res.error
      ? { data: null, error: res.error }
      : { data: res.data ?? { invitations: [], errors: [] }, error: null }
  },
  resendOrgInvitation: async (organizationId: string, invitationId: number) => {
    const res = await fetchApi<{ invitation: CloudOrgInvitation }>(`/api/v1/organizations/${organizationId}/invitations/${invitationId}/resend`, { method: 'POST' })
    return res.error ? { data: null, error: res.error } : { data: res.data?.invitation ?? null, error: null }
  },
  deleteOrgInvitation: (organizationId: string, invitationId: number) => fetchApi<null>(`/api/v1/organizations/${organizationId}/invitations/${invitationId}`, { method: 'DELETE' }),
  updateOrgMember: async (organizationId: string, membershipId: number, role: CloudOrgMember['organization_role']) => {
    const res = await fetchApi<{ member: CloudOrgMember }>(`/api/v1/organizations/${organizationId}/members/${membershipId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    })
    return res.error ? { data: null, error: res.error } : { data: res.data?.member ?? null, error: null }
  },
  deleteOrgMember: (organizationId: string, membershipId: number) => fetchApi<null>(`/api/v1/organizations/${organizationId}/members/${membershipId}`, { method: 'DELETE' }),
  getInvitation: async (token: string) => {
    const res = await fetchApi<{ invitation: CloudOrgInvitation }>(`/api/v1/invitations/${encodeURIComponent(token)}`)
    return res.error ? { data: null, error: res.error } : { data: res.data?.invitation ?? null, error: null }
  },
  acceptInvitation: async (token: string): Promise<ApiResponse<CloudOrganization>> => {
    const res = await fetchApi<{ organization: CloudOrganization }>(`/api/v1/invitations/${encodeURIComponent(token)}/accept`, { method: 'POST' })
    return { ...res, data: res.data?.organization ?? null }
  },
  getProjects: async (organizationId?: string | null, options: { ownedOnly?: boolean } = {}) => {
    const projects: SavedProject[] = []
    let page = 1
    while (true) {
      const query = new URLSearchParams({ page: String(page), per_page: '100' })
      if (organizationId) query.set('organization_id', organizationId)
      if (options.ownedOnly) query.set('owned_only', 'true')
      const res = await fetchApi<{
        projects: ApiProject[]
        pagination: { page: number; total_pages: number }
      }>(`/api/v1/projects?${query}`)
      if (res.error) return { data: null, error: res.error }
      projects.push(...(res.data?.projects.map(apiProjectToSavedProject) ?? []))
      const totalPages = res.data?.pagination.total_pages ?? 1
      if (page >= totalPages) break
      page += 1
    }

    return { data: projects, error: null }
  },
  getProject: async (projectId: string) => {
    const res = await fetchApi<{ project: ApiProject }>(`/api/v1/projects/${projectId}`)
    if (res.error) return { data: null, error: res.error }
    try {
      return { data: res.data ? apiProjectToSavedProject(res.data.project) : null, error: null }
    } catch (error) {
      return { data: null, error: error instanceof Error ? error.message : 'Cloud project was not valid.' }
    }
  },
  getOrganizationProjects: async (organizationId: string, options: { studentId?: number } = {}) => {
    const projects: CloudProjectSummary[] = []
    let page = 1
    while (true) {
      const query = new URLSearchParams({ page: String(page), per_page: '100' })
      if (options.studentId) query.set('student_id', String(options.studentId))
      const res = await fetchApi<{
        projects: ApiProjectSummary[]
        pagination: { page: number; total_pages: number }
      }>(`/api/v1/organizations/${organizationId}/projects?${query}`)
      if (res.error) return { data: null, error: res.error }
      projects.push(...(res.data?.projects.map(apiProjectToSummary) ?? []))
      const totalPages = res.data?.pagination.total_pages ?? 1
      if (page >= totalPages) break
      page += 1
    }

    return { data: projects, error: null }
  },
  /** Asked again with the same key, the server answers 200 with the project it made before, whatever its text is now. */
  createProject: (project: SavedProject, key = project.id) => changeProject('/api/v1/projects', {
    method: 'POST',
    body: JSON.stringify({ ...savedProjectPayload(project), client_key: key }),
    late: settlesLate(project),
  }),
  updateProject: (project: SavedProject) => changeProject(`/api/v1/projects/${project.id}`, {
    method: 'PATCH',
    body: JSON.stringify(savedProjectPayload(project)),
    late: settlesLate(project),
  }),
  duplicateProject: (projectId: string, organizationId: string | null, key: string) => changeProject(`/api/v1/projects/${projectId}/duplicate`, {
    method: 'POST',
    body: JSON.stringify({ organization_id: organizationId, client_key: key }),
  }),
  getProjectComments: async (projectId: string) => {
    const res = await fetchApi<{ comments: CloudProjectComment[]; unread_count: number }>(`/api/v1/projects/${projectId}/comments`)
    return res.error
      ? { data: null, error: res.error }
      : { data: res.data ?? { comments: [], unread_count: 0 }, error: null }
  },
  createProjectComment: async (projectId: string, input: { body: string; file_path?: string; line_number?: number }) => {
    const res = await fetchApi<{ comment: CloudProjectComment }>(`/api/v1/projects/${projectId}/comments`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
    return res.error ? { data: null, error: res.error } : { data: res.data?.comment ?? null, error: null }
  },
  resolveProjectComment: async (projectId: string, commentId: number, resolved: boolean) => {
    const res = await fetchApi<{ comment: CloudProjectComment }>(`/api/v1/projects/${projectId}/comments/${commentId}/resolve`, {
      method: 'PATCH',
      body: JSON.stringify({ resolved }),
    })
    return res.error ? { data: null, error: res.error } : { data: res.data?.comment ?? null, error: null }
  },
  markProjectCommentsRead: (projectId: string) => fetchApi<null>(`/api/v1/projects/${projectId}/comments/mark_read`, { method: 'POST' }),
  archiveProject: (id: string) => changeProject(`/api/v1/projects/${id}/archive`, { method: 'PATCH' }),
  deleteProject: (id: string) => fetchApi<null>(`/api/v1/projects/${id}`, { method: 'DELETE' }),
  unarchiveProject: (id: string) => changeProject(`/api/v1/projects/${id}/unarchive`, { method: 'PATCH' }),
  getCheckpoints: async (projectId: string) => {
    const res = await fetchApi<{ checkpoints: ApiCheckpoint[] }>(`/api/v1/projects/${projectId}/checkpoints`)
    return res.error ? { data: null, error: res.error } : { data: res.data?.checkpoints.map(apiCheckpointToProjectCheckpoint) ?? [], error: null }
  },
  createCheckpoint: async (projectId: string, title: string) => {
    const res = await fetchApi<{ checkpoint: ApiCheckpoint }>(`/api/v1/projects/${projectId}/checkpoints`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    })
    if (res.code === 'no_answer' || !res.error && !res.data?.checkpoint) return NO_ANSWER
    return res.data ? { data: apiCheckpointToProjectCheckpoint(res.data.checkpoint), error: null } : { data: null, error: res.error }
  },
  restoreCheckpoint: (projectId: string, checkpointId: string) => changeProject(`/api/v1/projects/${projectId}/checkpoints/${checkpointId}/restore`, { method: 'POST' }),
  createShare: async (project: SavedProject) => {
    const res = await fetchApi<{ share: ApiShare }>('/api/v1/shares', {
      method: 'POST',
      body: JSON.stringify(savedProjectPayload(project)),
    })
    return res.error ? { data: null, error: res.error } : { data: res.data?.share ?? null, error: null }
  },
  getShare: async (token: string) => {
    const res = await fetchApi<{ share: ApiShare }>(`/api/v1/shares/${encodeURIComponent(token)}`)
    if (res.error) return { data: null, error: res.error }

    try {
      return { data: res.data ? shareSnapshotToSavedProject(res.data.share) : null, error: null }
    } catch (error) {
      return { data: null, error: error instanceof Error ? error.message : 'Shared project was not valid.' }
    }
  },
}
