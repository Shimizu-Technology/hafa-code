import { describe, expect, test, vi } from 'vitest'
import type { SavedProject } from './codeRunner'
import { createConflictCopy, duplicateProject, type ProjectLibrary } from './projectStorage'
import {
  PROJECT_SOURCE_LIMIT_BYTES,
  canViewProjectFeedback,
  formatSourceBytes,
  mergeCloudAndLocalProjects,
  projectSourceBytes,
  projectSourceUsage,
  writeClipboardText,
} from './workspace'

function project(id: string, updatedAt: string, organizationId: string | null = '10'): SavedProject {
  return {
    id,
    title: `Project ${id}`,
    kind: 'ruby',
    visibility: 'private',
    organizationId,
    organization: organizationId ? { id: Number(organizationId), name: 'FDMS', slug: 'fdms' } : null,
    owner: { id: 1, fullName: 'Student One' },
    entryPath: 'main.rb',
    files: [{ path: 'main.rb', language: 'ruby', content: `puts ${JSON.stringify(updatedAt)}` }],
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt,
    archivedAt: null,
    lockVersion: 2,
  }
}

describe('classroom project reconciliation', () => {
  test('keeps an unsynced class draft and projects from other workspaces', () => {
    const draft = project('draft-uuid', '2026-07-25T01:00:00.000Z')
    const personal = project('personal-uuid', '2026-07-25T02:00:00.000Z', null)
    const library: ProjectLibrary = { activeProjectId: draft.id, projects: [draft, personal] }

    const merged = mergeCloudAndLocalProjects([], library, '10', () => false)

    expect(merged.projects.map((candidate) => candidate.id)).toEqual([draft.id, personal.id])
    expect(merged.activeProjectId).toBe(draft.id)
  })

  test('prefers a pending local revision over an older cloud response', () => {
    const local = project('42', '2026-07-25T02:00:00.000Z')
    const cloud = project('42', '2026-07-25T01:00:00.000Z')

    const merged = mergeCloudAndLocalProjects(
      [cloud],
      { activeProjectId: local.id, projects: [local] },
      '10',
      () => true,
    )

    expect(merged.projects[0].updatedAt).toBe(local.updatedAt)
    expect(merged.projects[0].files[0].content).toContain(local.updatedAt)
  })

  test('uses the cloud revision when the local copy is fully synced', () => {
    const local = project('42', '2026-07-25T01:00:00.000Z')
    const cloud = project('42', '2026-07-25T02:00:00.000Z')

    const merged = mergeCloudAndLocalProjects(
      [cloud],
      { activeProjectId: local.id, projects: [local] },
      '10',
      () => false,
    )

    expect(merged.projects[0].updatedAt).toBe(cloud.updatedAt)
  })
})

describe('class starter duplication', () => {
  test('keeps the copy in its class and makes it teacher-only', () => {
    vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001')
    const source = {
      ...project('42', '2026-07-25T01:00:00.000Z'),
      title: 'A'.repeat(120),
      visibility: 'organization' as const,
    }

    const copy = duplicateProject(source)

    expect(copy.id).not.toBe(source.id)
    expect(copy.organizationId).toBe(source.organizationId)
    expect(copy.organization).toEqual(source.organization)
    expect(copy.visibility).toBe('private')
    expect(copy.owner).toBeNull()
    expect(copy.lockVersion).toBeUndefined()
    expect(copy.files).not.toBe(source.files)
  })

  test('uses the learner-selected destination without carrying stale class metadata', () => {
    vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000003')
    const source = {
      ...project('42', '2026-07-25T01:00:00.000Z'),
      title: 'A'.repeat(120),
      visibility: 'organization' as const,
    }

    const personalCopy = duplicateProject(source, { organizationId: null, organization: null })
    expect(personalCopy.organizationId).toBeNull()
    expect(personalCopy.organization).toBeNull()

    const otherClassCopy = duplicateProject(source, {
      organizationId: '20',
      organization: { id: 20, name: 'Robotics', slug: 'robotics' },
    })
    expect(otherClassCopy.organizationId).toBe('20')
    expect(otherClassCopy.organization).toEqual({ id: 20, name: 'Robotics', slug: 'robotics' })
    expect(otherClassCopy.visibility).toBe('private')
    expect(otherClassCopy.title).toHaveLength(120)
    expect(otherClassCopy.title).toMatch(/ Copy$/)
  })

  test('keeps astral Unicode titles on valid code-point boundaries', () => {
    const source = {
      ...project('42', '2026-07-25T01:00:00.000Z'),
      title: '😀'.repeat(120),
    }

    const copy = duplicateProject(source)

    expect(Array.from(copy.title)).toHaveLength(120)
    expect(copy.title).toMatch(/ Copy$/)
    expect(copy.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })
})

describe('save conflict recovery', () => {
  test('preserves the local work as a private unsynced class copy', () => {
    vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000002')
    const source = {
      ...project('42', '2026-07-25T01:00:00.000Z'),
      title: 'A'.repeat(120),
      visibility: 'organization' as const,
    }

    const copy = createConflictCopy(source)

    expect(copy.id).not.toBe(source.id)
    expect(copy.title).toHaveLength(120)
    expect(copy.title).toMatch(/ Conflict Copy$/)
    expect(copy.visibility).toBe('private')
    expect(copy.organizationId).toBe(source.organizationId)
    expect(copy.lockVersion).toBeUndefined()
    expect(copy.files[0].content).toBe(source.files[0].content)
  })

  test('keeps astral Unicode conflict titles on valid code-point boundaries', () => {
    const copy = createConflictCopy({
      ...project('42', '2026-07-25T01:00:00.000Z'),
      title: '🚀'.repeat(120),
    })

    expect(Array.from(copy.title)).toHaveLength(120)
    expect(copy.title).toMatch(/ Conflict Copy$/)
    expect(copy.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })
})

describe('archived classroom feedback access', () => {
  test('keeps feedback visible to the project owner independently of editability', () => {
    const archived = {
      ...project('42', '2026-07-25T01:00:00.000Z'),
      archivedAt: '2026-07-25T03:00:00.000Z',
    }

    expect(canViewProjectFeedback(archived, true, archived.owner?.id, false)).toBe(true)
    expect(canViewProjectFeedback(archived, true, 999, false)).toBe(false)
    expect(canViewProjectFeedback(archived, true, 999, true)).toBe(true)
  })
})

describe('project source usage', () => {
  test('counts UTF-8 bytes instead of JavaScript code units', () => {
    const candidate = project('42', '2026-07-25T01:00:00.000Z')
    candidate.files = [
      { path: 'main.rb', language: 'ruby', content: 'Håfa' },
      { path: 'helper.rb', language: 'ruby', content: '🌺' },
    ]

    expect(projectSourceBytes(candidate)).toBe(9)
  })

  test('warns before the server source limit and marks the limit as full', () => {
    const candidate = project('42', '2026-07-25T01:00:00.000Z')
    candidate.files[0].content = 'a'.repeat((PROJECT_SOURCE_LIMIT_BYTES * 0.8) - 1)
    expect(projectSourceUsage(candidate).state).toBe('comfortable')

    candidate.files[0].content = 'a'.repeat(PROJECT_SOURCE_LIMIT_BYTES * 0.8)
    expect(projectSourceUsage(candidate).state).toBe('warning')

    candidate.files[0].content += 'a'.repeat(PROJECT_SOURCE_LIMIT_BYTES * 0.2)
    expect(projectSourceUsage(candidate).state).toBe('full')
  })

  test('formats source sizes for quick scanning', () => {
    expect(formatSourceBytes(999)).toBe('999 B')
    expect(formatSourceBytes(1_000)).toBe('1 KB')
    expect(formatSourceBytes(1_001)).toBe('2 KB')
    expect(formatSourceBytes(1_000_000)).toBe('1.00 MB')
    expect(formatSourceBytes(PROJECT_SOURCE_LIMIT_BYTES)).toBe('2.00 MB')
  })
})

describe('copying', () => {
  test.each([['worked', () => Promise.resolve(), true], ['was refused', () => Promise.reject(new Error('denied')), false]])('leaves no timer behind when it %s', async (_name, writeText, copied) => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      await expect(writeClipboardText('puts 1')).resolves.toBe(copied)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  test('counts as not copied when the browser never answers', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', { clipboard: { writeText: () => new Promise(() => {}) } })
    try {
      const copied = writeClipboardText('puts 1')
      await vi.advanceTimersByTimeAsync(3000)
      await expect(Promise.race([copied, Promise.resolve('no answer yet')])).resolves.toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
