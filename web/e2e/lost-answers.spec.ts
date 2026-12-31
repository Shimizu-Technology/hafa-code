import { expect, test, type Page, type Route } from '@playwright/test'

/** Rails does what it was asked, and the answer never reaches the page. Asking again must not make a second project. */
const API = `http://127.0.0.1:${process.env.E2E_API_PORT || 3014}/api/v1/projects`
const headers = { Authorization: 'Bearer test_token_91002' }
const editorText = (page: Page) => page.evaluate(() => window.__HAFA_E2E_EDITOR__?.getValue())
const saved = (page: Page) => expect(page.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 20_000 })

async function openWorkspace(page: Page) {
  const projects = page.waitForResponse((response) => response.url().includes('/api/v1/projects?') && response.request().method() === 'GET')
  await page.goto('/?e2e_user=student')
  await projects
}

async function replaceText(page: Page, text: string) {
  await page.locator('.monaco-editor .view-lines').click()
  await expect(page.getByRole('textbox', { name: /^Editor content/ })).toBeFocused()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.type(text)
  await expect.poll(() => editorText(page)).toBe(text)
}

/** Every project in the account whose title starts with this. */
async function inAccount(page: Page, title: string) {
  const { projects } = await (await page.request.get(`${API}?per_page=100`, { headers })).json() as { projects: Array<{ id: number; title: string; files: Array<{ content: string }> }> }
  return projects.filter((project) => project.title.startsWith(title))
}
const texts = async (page: Page, title: string) => (await inAccount(page, title)).map(({ title, files }) => `${title}: ${files[0].content}`)

/** Loses the answer to the next request that matches. Says when Rails has done it. */
async function loseAnswer(page: Page, url: RegExp, method: string, about: string) {
  let done = () => {}
  const isDone = new Promise<void>((resolve) => { done = resolve })
  let lost = false
  await page.route(url, async (route: Route) => {
    if (lost || route.request().method() !== method || !route.request().postData()?.includes(about)) return route.fallback()
    lost = true
    await route.fetch()
    done()
    return route.abort('connectionreset')
  })
  return { isDone }
}

async function newProject(page: Page, title: string) {
  await page.locator('.sidebar-content').getByRole('button', { name: 'JS', exact: true }).click()
  await page.getByLabel('Project name').fill(title)
}

for (const next of ['goes on typing', 'reloads the page'] as const) {
  test(`a new project whose first answer is lost is made once when the student ${next}`, async ({ page }) => {
    const title = `Lost answer ${Date.now()}`
    await openWorkspace(page)
    const lost = await loseAnswer(page, /\/api\/v1\/projects$/, 'POST', title)
    await newProject(page, title)
    await lost.isDone
    await replaceText(page, '// typed since')
    if (next === 'reloads the page') await openWorkspace(page)
    await expect.poll(() => texts(page, title), { timeout: 20_000 }).toEqual([`${title}: // typed since`])
    await saved(page)
    await expect(page.locator('.sidebar-content').getByText(title)).toHaveCount(1)
    expect(await editorText(page)).toBe('// typed since')
    await expect(page.getByText(/Conflict Copy/)).toHaveCount(0)
  })
}

test('a save whose answer is lost makes no Conflict Copy of what the student types next', async ({ page }) => {
  const title = `Lost save ${Date.now()}`
  await openWorkspace(page)
  await newProject(page, title)
  await saved(page)
  const lost = await loseAnswer(page, /\/api\/v1\/projects\/\d+$/, 'PATCH', 'typed first')
  await replaceText(page, '// typed first')
  await lost.isDone
  await replaceText(page, '// typed since')
  await expect.poll(() => texts(page, title), { timeout: 20_000 }).toEqual([`${title}: // typed since`])
  await saved(page)
  await expect(page.getByText(/Conflict Copy/)).toHaveCount(0)
})

test('Duplicate pressed again after a lost answer gives the same copy, which outlives the original', async ({ page }) => {
  const title = `Lost copy ${Date.now()}`
  await openWorkspace(page)
  await newProject(page, title)
  await replaceText(page, '// original')
  await saved(page)
  const lost = await loseAnswer(page, /\/duplicate$/, 'POST', '')
  await page.getByRole('button', { name: 'More project actions' }).click()
  await page.getByRole('group', { name: 'Project actions' }).getByRole('button', { name: 'Duplicate' }).click()
  await page.getByRole('button', { name: 'Duplicate here' }).click()
  await lost.isDone
  await expect(page.getByText(/^No answer came back/).first()).toBeVisible()
  await page.getByRole('button', { name: 'Duplicate here' }).click()
  await expect(page.getByLabel('Project name')).toHaveValue(`${title} Copy`)
  expect((await texts(page, title)).sort()).toEqual([`${title} Copy: // original`, `${title}: // original`])

  // The original goes while the copy is open and has an edit that is not saved yet.
  await page.route(/\/api\/v1\/projects\/\d+$/, (route) => route.request().method() === 'PATCH' ? route.abort() : route.fallback())
  await replaceText(page, '// mine now')
  const original = (await inAccount(page, title)).find((project) => project.title === title)!
  expect((await page.request.delete(`${API}/${original.id}`, { headers })).status()).toBe(204)
  await page.unrouteAll({ behavior: 'wait' })
  await expect.poll(() => texts(page, title), { timeout: 20_000 }).toEqual([`${title} Copy: // mine now`])
  await saved(page)
  await expect(page.getByText(/Conflict Copy/)).toHaveCount(0)
})

test('Duplicate pressed again opens the copy that arrived, also when the original has gone since', async ({ page }) => {
  const title = `Gone original ${Date.now()}`
  await openWorkspace(page)
  await newProject(page, title)
  await replaceText(page, '// original')
  await saved(page)
  const lost = await loseAnswer(page, /\/duplicate$/, 'POST', '')
  await page.getByRole('button', { name: 'More project actions' }).click()
  await page.getByRole('group', { name: 'Project actions' }).getByRole('button', { name: 'Duplicate' }).click()
  await page.getByRole('button', { name: 'Duplicate here' }).click()
  await lost.isDone
  await expect(page.getByText(/^No answer came back/).first()).toBeVisible()
  const original = (await inAccount(page, title)).find((project) => project.title === title)!
  expect((await page.request.delete(`${API}/${original.id}`, { headers })).status()).toBe(204)
  await page.getByRole('button', { name: 'Duplicate here' }).click()
  await expect(page.getByLabel('Project name')).toHaveValue(`${title} Copy`)
  await replaceText(page, '// goes on')
  await expect.poll(async () => (await texts(page, title)).filter((text) => text.includes('Copy'))).toEqual([`${title} Copy: // goes on`])
})

test('Save checkpoint does not say it is in the cloud when the reply has no checkpoint in it', async ({ page }) => {
  await openWorkspace(page)
  await newProject(page, `No checkpoint ${Date.now()}`)
  await saved(page)
  await page.route(/\/checkpoints$/, (route) => route.request().method() === 'POST' ? route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*' } }) : route.fallback())
  await page.locator('.checkpoint-menu summary').click()
  await page.locator('.checkpoint-popover-header button').click()
  await expect(page.getByText(/^No answer came back/).first()).toBeVisible()
})

test('the front page says where work goes only once it knows who is signed in', async ({ page }) => {
  let answer = () => {}
  const held = new Promise<void>((resolve) => { answer = resolve })
  await page.route(/\/api\/v1\/sessions$/, async (route) => { await held; await route.fallback() })
  await page.goto('/?about&e2e_user=student')
  const line = page.locator('.door-footer p')
  await expect(line).toBeAttached()
  await page.waitForTimeout(500)
  await expect(line).toHaveText('')
  answer()
  await expect(line).toHaveText('New work is saved to your account.')
})
