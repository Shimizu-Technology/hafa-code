import { expect, test, type Page, type Route } from '@playwright/test'
import { addToAccount, openWorkspaceFromFrontPage, storedHere } from './workspace'

/**
 * A new project gets its cloud ID when it first saves. The learner is usually typing at that
 * moment, so nothing in the editor may move. Each test holds the save and lets it go on cue.
 */
const PROJECTS = '**/api/v1/projects'

/** Holds the first save of the project under test. Other projects, such as the starter, save as usual. */
async function holdFirstSave(page: Page, kind = 'javascript', title = 'JavaScript Playground') {
  let release = () => {}
  let fail = () => {}
  let arrived = () => {}
  const waiting = new Promise<void>((resolve) => { arrived = resolve })
  const answer = new Promise<'save' | 'fail'>((resolve) => {
    release = () => resolve('save')
    fail = () => resolve('fail')
  })
  const titles: string[] = []
  await page.route(PROJECTS, async (route: Route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const project = route.request().postDataJSON() as { kind: string; title: string }
    if (project.kind !== kind || !project.title.startsWith(title)) return route.fallback()
    titles.push(project.title)
    if (titles.length > 1) return route.fallback()
    arrived()
    if (await answer === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Try later"}' })
    return route.fallback()
  })
  return { waiting, release: () => release(), fail: () => fail(), titles }
}

async function signIn(page: Page) {
  const session = page.waitForResponse((response) => response.url().endsWith('/api/v1/sessions') && response.request().method() === 'POST')
  const projects = page.waitForResponse((response) => response.url().includes('/api/v1/projects?') && response.request().method() === 'GET')
  await page.goto('/?e2e_user=student')
  expect((await session).status()).toBe(200)
  await projects
}

/** The active project as this browser saved it. */
async function activeProject(page: Page) {
  const library = JSON.parse(await storedHere(page)) as { activeProjectId: string; projects: Array<{ id: string; files: Array<{ path: string; content: string }> }> }
  const project = library.projects.find(({ id }) => id === library.activeProjectId)!
  return { id: project.id, files: Object.fromEntries(project.files.map(({ path, content }) => [path, content])) as Record<string, string> }
}

async function newProject(page: Page, label = 'JS') {
  await page.locator('.sidebar-content').getByRole('button', { name: label, exact: true }).click()
  await expect(page.getByRole('textbox', { name: /^Editor content/ })).toBeVisible()
}

async function startNewLastLine(page: Page) {
  await page.locator('.monaco-editor .view-lines').click()
  await expect(page.getByRole('textbox', { name: /^Editor content/ })).toBeFocused()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
}

/** Adds text at the cursor and waits until the app has it, so slow machines don't matter here. */
async function write(page: Page, text: string) {
  const path = await page.locator('.file-tabs .active').innerText().then((label) => label.split(/\s/)[0])
  const typed = (content: string) => content.split(text).length
  const before = typed((await activeProject(page)).files[path])
  await page.keyboard.insertText(text)
  await expect.poll(async () => typed((await activeProject(page)).files[path])).toBe(before + 1)
}

async function expectCloudId(page: Page) {
  await expect.poll(async () => (await activeProject(page)).id).toMatch(/^\d+$/)
}

async function undoUntil(page: Page, path: string, wanted: string) {
  const seen = [(await activeProject(page)).files[path]]
  for (let press = 0; press < 40 && seen.at(-1) !== wanted; press += 1) {
    await page.keyboard.press('ControlOrMeta+z')
    await page.waitForTimeout(60)
    seen.push((await activeProject(page)).files[path])
  }
  return seen
}

test('typing goes on in the same place after the first cloud save, and undo covers both halves', async ({ page }) => {
  const save = await holdFirstSave(page)
  await signIn(page)
  await newProject(page)
  const starter = (await activeProject(page)).files['main.js']
  await startNewLastLine(page)
  await write(page, '// first half')
  await save.waiting
  save.release()
  await expectCloudId(page)

  await expect(page.getByRole('textbox', { name: /^Editor content/ })).toBeFocused()
  // Moving the cursor starts a new undo step, as it does for a learner.
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowRight')
  await write(page, ', second half')
  await expect.poll(async () => (await activeProject(page)).files['main.js']).toBe(`${starter}\n// first half, second half`)

  const seen = await undoUntil(page, 'main.js', starter)
  expect(seen.at(-1)).toBe(starter)
  expect(seen).toContain(`${starter}\n// first half`)
})

test('the first cloud save leaves the selection, the scroll position and an open search alone', async ({ page }) => {
  const save = await holdFirstSave(page)
  await signIn(page)
  await newProject(page)
  await page.locator('.monaco-editor .view-lines').click()
  const lines = Array.from({ length: 80 }, (_, line) => `// line ${line}`).join('\n')
  expect(await page.evaluate((text) => window.__HAFA_E2E_EDITOR__?.setValue(text), lines)).toBe(true)
  await page.keyboard.press('ControlOrMeta+End')
  await save.waiting
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.runAction('actions.find'))).toBe(true)
  const find = page.getByRole('dialog', { name: 'Find / Replace' })
  await find.getByRole('textbox', { name: 'Find' }).fill('line 79')
  await page.keyboard.press('Enter')
  await expect(find).toContainText('1 of 1')
  const top = () => page.locator('.monaco-editor .view-lines').evaluate((lines) => lines.getBoundingClientRect().top - lines.closest('.monaco-editor')!.getBoundingClientRect().top)
  const before = await top()
  expect(before).toBeLessThan(0)

  save.release()
  await expectCloudId(page)
  await page.waitForTimeout(300)
  await expect(find).toContainText('1 of 1')
  await expect(find.getByRole('textbox', { name: 'Find' })).toBeFocused()
  expect(await top()).toBeCloseTo(before, 0)

  await page.keyboard.press('Escape')
  await write(page, 'replaced')
  await expect.poll(async () => (await activeProject(page)).files['main.js']).toMatch(/\/\/ line 78\n\/\/ replaced$/)
})

test('a second open file keeps every letter typed during a slow first save', async ({ page }) => {
  const save = await holdFirstSave(page, 'typescript', 'TypeScript Playground')
  await signIn(page)
  await newProject(page, 'TS')
  await page.getByRole('button', { name: 'Create file', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Create file' })
  await dialog.getByRole('textbox').first().fill('helper.ts')
  await dialog.getByRole('button', { name: 'Create file' }).click()
  await expect(page.locator('.file-tabs .active')).toContainText('helper.ts')
  await expect(dialog).toBeHidden()
  await page.locator('.monaco-editor .view-lines').click()
  await page.keyboard.press('ControlOrMeta+a')
  await write(page, '// one')
  await save.waiting
  for (const word of [' two', ' three', ' four']) await write(page, word)
  save.release()
  for (const word of [' five', ' six', ' seven', ' eight']) await write(page, word)
  await expectCloudId(page)
  await write(page, ' nine')
  expect((await activeProject(page)).files['helper.ts']).toBe('// one two three four five six seven eight nine')
  await expect(page.locator('.file-tabs .active')).toContainText('helper.ts')
})

test('two projects keep their own text and their own undo after a first save', async ({ page }) => {
  const save = await holdFirstSave(page)
  await signIn(page)
  await newProject(page)
  const starter = (await activeProject(page)).files['main.js']
  await startNewLastLine(page)
  await write(page, '// in the first project')
  await save.waiting
  save.release()
  await expectCloudId(page)
  const firstId = (await activeProject(page)).id
  const card = page.locator('.project-list:visible .project-card')
  const firstTitle = await card.and(page.locator('.active')).locator('.project-card-title').innerText()

  await newProject(page)
  await expect.poll(async () => (await activeProject(page)).id).not.toBe(firstId)
  await startNewLastLine(page)
  await write(page, '// in the second project')
  await expectCloudId(page)
  const secondUndo = await undoUntil(page, 'main.js', starter)
  expect(secondUndo.at(-1)).toBe(starter)
  // Nothing is left to undo here, and the other project's text never shows up.
  for (let press = 0; press < 5; press += 1) await page.keyboard.press('ControlOrMeta+z')
  expect((await activeProject(page)).files['main.js']).toBe(starter)
  expect(secondUndo.join()).not.toContain('first project')

  await card.filter({ has: page.getByText(firstTitle, { exact: true }) }).click()
  await expect.poll(async () => (await activeProject(page)).id).toBe(firstId)
  expect((await activeProject(page)).files['main.js']).toBe(`${starter}\n// in the first project`)
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('in the first project')
  await page.locator('.monaco-editor .view-lines').click()
  const firstUndo = await undoUntil(page, 'main.js', starter)
  expect(firstUndo.at(-1)).toBe(starter)
  expect(firstUndo.join()).not.toContain('second project')
})

test('a first save that fails and is retried does not move the cursor', async ({ page }) => {
  const save = await holdFirstSave(page)
  await signIn(page)
  await newProject(page)
  const starter = (await activeProject(page)).files['main.js']
  await startNewLastLine(page)
  await write(page, '// before,')
  await save.waiting
  save.fail()
  await expect(page.getByText(/Cloud save failed/).first()).toBeVisible()
  await write(page, ' between,')
  await expectCloudId(page)
  // The same project was sent again, not another one.
  expect(save.titles).toHaveLength(2)
  expect(save.titles[1]).toBe(save.titles[0])
  await write(page, ' after')
  await expect.poll(async () => (await activeProject(page)).files['main.js']).toBe(`${starter}\n// before, between, after`)
})

test('a project made signed out keeps its place when it is first saved after signing in', async ({ page }) => {
  const save = await holdFirstSave(page)
  await openWorkspaceFromFrontPage(page)
  await newProject(page)
  const starter = (await activeProject(page)).files['main.js']
  await startNewLastLine(page)
  await write(page, '// signed out')
  await expect.poll(async () => (await activeProject(page)).files['main.js']).toBe(`${starter}\n// signed out`)

  await signIn(page)
  await addToAccount(page)
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('signed out')
  await save.waiting
  await startNewLastLine(page)
  await write(page, '// signed in,')
  save.release()
  await expectCloudId(page)
  await write(page, ' still here')
  await expect.poll(async () => (await activeProject(page)).files['main.js']).toBe(`${starter}\n// signed out\n// signed in, still here`)
})

/** Holds the answer of the next request that changes the project, after Rails has dealt with it. */
async function holdNextChange(page: Page, address: RegExp) {
  let release = () => {}
  let sent = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  const waiting = new Promise<void>((resolve) => { sent = resolve })
  let held = false
  await page.route(address, async (route: Route) => {
    if (held || route.request().method() !== 'PATCH') return route.fallback()
    held = true
    const response = await route.fetch()
    sent()
    await released
    return route.fulfill({ response })
  })
  return { waiting, release: () => release() }
}

for (const action of ['checkpoint', 'archive'] as const) {
  test(`letters typed while a ${action} is on its way stay, and reach the cloud`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await signIn(page)
    await newProject(page)
    const title = `Typed during ${action} ${Date.now()}`
    await page.getByLabel('Project name').fill(title)
    await expect(page.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })
    const change = await holdNextChange(page, action === 'archive' ? /\/projects\/\d+\/archive$/ : /\/projects\/\d+$/)
    if (action === 'archive') {
      await page.getByRole('button', { name: 'More project actions' }).click()
      await page.getByRole('button', { name: 'Archive', exact: true }).click()
      await page.getByRole('button', { name: 'Archive project' }).click()
    } else {
      await page.locator('.checkpoint-menu summary').click()
      await page.locator('.checkpoint-popover-header button').click()
    }
    await change.waiting
    await startNewLastLine(page)
    const saved = page.waitForResponse((response) => response.request().method() === 'PATCH' && Boolean(response.request().postData()?.includes('// typed meanwhile')) && response.ok(), { timeout: 15_000 })
    await page.keyboard.type('// typed meanwhile')
    change.release()
    expect((await (await saved).json()).project).toMatchObject({ title })
    const mine = async () => (JSON.parse(await storedHere(page)) as { projects: Array<{ title: string; files: Array<{ content: string }> }> }).projects.filter((project) => project.title.startsWith(title))
    await expect.poll(async () => (await mine()).map(({ files }) => files[0].content.includes('// typed meanwhile'))).toEqual([true])
  })
}
