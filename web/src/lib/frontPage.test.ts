import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { forgetFrontPage, frontPageOnArrival } from './frontPage'
import { createLocalCheckpoint, createProject, encodeProjectForShare, loadProjectLibrary, saveProjectLibrary } from './projectStorage'
import { loadInitialLibraryWithSharedProject } from './workspace'

function arrive(path: string) {
  window.history.replaceState(null, '', path)
  return frontPageOnArrival(loadInitialLibraryWithSharedProject())
}

describe('who sees the front page', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => window.history.replaceState(null, '', '/'))

  test('a browser with no work sees it at the bare address, and again after a reload', () => {
    expect(arrive('/')).toBe(true)
    expect(arrive('/')).toBe(true)
  })

  test('someone who already has a project goes straight to it, even an untouched starter', () => {
    const project = createProject('python')
    saveProjectLibrary({ activeProjectId: project.id, projects: [project] })
    expect(arrive('/')).toBe(false)
    expect(loadProjectLibrary().projects).toMatchObject([project])
  })

  test('going into the editor ends it for good', () => {
    expect(arrive('/')).toBe(true)
    forgetFrontPage()
    expect(arrive('/')).toBe(false)
  })

  test('work saved since the first visit opens the workspace', () => {
    expect(arrive('/')).toBe(true)
    const library = loadProjectLibrary()
    const [starter] = library.projects
    saveProjectLibrary({ ...library, projects: [{ ...starter, files: [{ ...starter.files[0], content: 'puts "mine"\n' }] }] })
    expect(arrive('/')).toBe(false)
  })

  test('so does a starter that was only renamed, or edited and put back', () => {
    expect(arrive('/')).toBe(true)
    const library = loadProjectLibrary()
    const [starter] = library.projects
    saveProjectLibrary({ ...library, projects: [{ ...starter, title: 'My first one' }] })
    expect(arrive('/')).toBe(false)

    localStorage.clear()
    expect(arrive('/')).toBe(true)
    const [again] = loadProjectLibrary().projects
    createLocalCheckpoint(again)
    expect(arrive('/')).toBe(false)

    localStorage.clear()
    expect(arrive('/')).toBe(true)
    const [restored] = loadProjectLibrary().projects
    saveProjectLibrary({ activeProjectId: restored.id, projects: [{ ...restored, updatedAt: new Date(Date.now() + 1_000).toISOString() }] })
    expect(arrive('/')).toBe(false)
  })

  const lesson = `return=${encodeURIComponent('https://learn.codeschoolofguam.com/lessons/1')}&starter=lesson-1`
  test.each([
    ['a project link', () => `/#project=${encodeProjectForShare(createProject('python'))}`],
    ['a broken project link', () => '/#project=cut-off'],
    ['a share link', () => '/#share=abc123'],
    ['a class invitation', () => '/#invite=token'],
    ['a language link', () => '/?lang=java'],
    ['an unknown language link', () => '/?lang=cobol'],
    ['a lesson link', () => `/#project=${encodeProjectForShare(createProject('python'))}&${lesson}`],
    ['a lesson link without a project', () => `/?${lesson}`],
  ])('%s opens the workspace on a first visit and after having seen the front page', (_name, path) => {
    expect(arrive(path())).toBe(false)
    localStorage.clear()
    expect(arrive('/')).toBe(true)
    expect(arrive(path())).toBe(false)
  })
})
