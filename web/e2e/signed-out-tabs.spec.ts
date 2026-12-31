import { expect, test, type Page } from '@playwright/test'

/** One browser, nobody signed in, two tabs. All projects are in one entry in storage, and either tab writes all of it. */
const editor = (page: Page) => page.locator('.editor-panel .monaco-editor .view-lines')
const text = (page: Page) => page.evaluate(() => window.__HAFA_E2E_EDITOR__?.getValue())
const titles = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('hafa-code-projects-v2')!) as { projects: Array<{ title: string }> }).projects.map(({ title }) => title).sort())
const contents = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('hafa-code-projects-v2')!) as { projects: Array<{ files: Array<{ content: string }> }> }).projects.map(({ files }) => files[0].content).sort())
const sidebar = (page: Page) => page.locator('.sidebar-content')

async function open(page: Page, address = '/?lang=python') {
  await page.goto(address)
  await editor(page).waitFor()
}

async function replaceText(page: Page, value: string) {
  await page.bringToFront()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.type(value)
  await expect.poll(() => text(page)).toBe(value)
}

async function add(page: Page, language: string, name: string, value: string) {
  await page.bringToFront()
  await sidebar(page).getByRole('button', { name: language, exact: true }).click()
  await page.getByLabel('Project name').fill(name)
  await replaceText(page, value)
}

for (const aLast of [true, false]) {
  test(`two tabs keep each other's new projects, ${aLast ? 'older' : 'newer'} tab saving last`, async ({ page: a, context }) => {
    await open(a)
    const b = await context.newPage()
    await open(b)
    const [first, last] = aLast ? [b, a] : [a, b]
    await add(first, 'JS', 'Made first', '// first')
    await add(last, 'Ruby', 'Made last', '# last')
    const both = ['Made first', 'Made last', 'Python Playground']
    await expect.poll(() => titles(a)).toEqual(both)
    // Each shows the other's without a reload, and keeps its own project open.
    await expect(sidebar(first)).toContainText('Made last')
    await expect(sidebar(last)).toContainText('Made first')
    await expect(first.getByLabel('Project name')).toHaveValue('Made first')
    await a.reload()
    await expect(sidebar(a)).toContainText('Made first')
    await expect(sidebar(a)).toContainText('Made last')
  })
}

test('typing in the same project in turns keeps one project and every letter, and then nothing more is saved', async ({ page: a, context }) => {
  await open(a)
  const b = await context.newPage()
  await open(b)
  await replaceText(a, '# from a')
  await expect.poll(() => text(b)).toBe('# from a')
  await b.bringToFront()
  await editor(b).click()
  await b.keyboard.press('ControlOrMeta+End')
  await b.keyboard.type(' and b')
  await expect.poll(() => text(a)).toBe('# from a and b')
  expect(await contents(a)).toEqual(['# from a and b'])

  // Neither tab answers the other's save with one of its own.
  const settled = await a.evaluate(() => localStorage.getItem('hafa-code-projects-v2'))
  const heard = await b.evaluate(() => new Promise<string[]>((resolve) => {
    const saves: string[] = []
    // Other notes, such as "Python has been downloaded", may arrive at any time.
    window.addEventListener('storage', ({ key, oldValue, newValue }) => {
      if (key?.includes('projects')) saves.push(`${key}: ${oldValue} → ${newValue}`)
    })
    window.setTimeout(() => resolve(saves), 2_500)
  }))
  expect(heard).toEqual([])
  expect(await a.evaluate(() => localStorage.getItem('hafa-code-projects-v2'))).toBe(settled)
})

test('a deleted project stays deleted when the other tab saves, and after a reload', async ({ page: a, context }) => {
  await open(a)
  await add(a, 'JS', 'Goes away', '// goes')
  const b = await context.newPage()
  await open(b, '/')
  await expect(b.getByLabel('Project name')).toHaveValue('Goes away')
  await a.bringToFront()
  await a.getByRole('button', { name: 'More project actions' }).click()
  await a.getByRole('button', { name: 'Delete' }).click()
  await a.getByRole('alertdialog').getByRole('button', { name: 'Delete project' }).click()
  await expect(b.getByLabel('Project name')).toHaveValue('Python Playground')
  await expect(b.getByText('“Goes away” was deleted in another tab.')).toBeVisible()
  await replaceText(b, '# still here')
  expect(await titles(b)).toEqual(['Python Playground'])
  await a.reload()
  await expect(sidebar(a)).toContainText('Python Playground')
  await expect(sidebar(a)).not.toContainText('Goes away')
})

test('text typed in one tab stays when the other deletes the project before hearing of it', async ({ page: a, context }) => {
  // As in a tab that was asleep: the news of the other tab's save has not come yet.
  await a.addInitScript(() => window.addEventListener('storage', (event) => {
    if ((window as unknown as { asleep?: boolean }).asleep) event.stopImmediatePropagation()
  }, true))
  await open(a)
  await add(a, 'JS', 'Shared', '// first')
  const b = await context.newPage()
  await open(b, '/')
  await expect(b.getByLabel('Project name')).toHaveValue('Shared')
  await a.evaluate(() => { (window as unknown as { asleep: boolean }).asleep = true })
  await replaceText(b, '// typed later')
  await expect.poll(() => contents(b)).toContain('// typed later')
  await a.bringToFront()
  await expect.poll(() => text(a)).toBe('// first')
  await a.getByRole('button', { name: 'More project actions' }).click()
  await a.getByRole('button', { name: 'Delete' }).click()
  await a.getByRole('alertdialog').getByRole('button', { name: 'Delete project' }).click()
  await a.evaluate(() => { (window as unknown as { asleep: boolean }).asleep = false })
  // Longer than either tab waits before it answers the other.
  await a.waitForTimeout(2_000)
  expect(await contents(a)).toContain('// typed later')
  expect(await text(b)).toBe('// typed later')
  await b.close()
  await a.reload()
  await editor(a).waitFor()
  await expect(sidebar(a)).toContainText('Shared')
  expect(await contents(a)).toContain('// typed later')

  // Deleted by someone who has seen that text, it goes.
  await sidebar(a).getByRole('button', { name: /Shared/ }).first().click()
  await expect.poll(() => text(a)).toBe('// typed later')
  await a.getByRole('button', { name: 'More project actions' }).click()
  await a.getByRole('button', { name: 'Delete' }).click()
  await a.getByRole('alertdialog').getByRole('button', { name: 'Delete project' }).click()
  await expect.poll(() => titles(a)).toEqual(['Python Playground'])
  await a.reload()
  await expect(sidebar(a)).not.toContainText('Shared')
})

test('a clash in one project ends in one Conflict Copy, the same in both tabs, and then nothing more is saved', async ({ page: a, context }) => {
  // The first tab cannot save for a while, so neither tab hears of the other's text in time.
  await a.addInitScript(() => {
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if ((window as unknown as { full?: boolean }).full && key === 'hafa-code-projects-v2') throw new DOMException('Full', 'QuotaExceededError')
      set.call(this, key, value)
    }
  })
  await open(a)
  const b = await context.newPage()
  await open(b)
  await a.evaluate(() => { (window as unknown as { full: boolean }).full = true })
  await replaceText(a, '# from a')
  await replaceText(b, '# from b')
  await a.evaluate(() => { (window as unknown as { full: boolean }).full = false })
  await a.bringToFront()
  await editor(a).click()
  await a.keyboard.press('ControlOrMeta+End')
  await a.keyboard.type(' and on')
  const both = ['# from a and on', '# from b']
  await expect.poll(() => contents(a)).toEqual(both)
  await expect(a.getByLabel('Project name')).toHaveValue('Python Playground Conflict Copy')
  await expect(sidebar(b)).toContainText('Conflict Copy')
  await expect.poll(() => text(b)).toBe('# from b')
  // Typing goes on in both, and both keep listening.
  await replaceText(b, '# from b again')
  await replaceText(a, '# from a again')
  await expect.poll(() => contents(b)).toEqual(['# from a again', '# from b again'])
  const settled = await a.evaluate(() => localStorage.getItem('hafa-code-projects-v2'))
  await a.waitForTimeout(2_500)
  expect(await b.evaluate(() => localStorage.getItem('hafa-code-projects-v2'))).toBe(settled)
})

test('a checkpoint prompt closes when its project is deleted in the other tab, and overwrites nothing', async ({ page: a, context }) => {
  await open(a)
  await replaceText(a, '# keep me')
  await add(a, 'JS', 'Goes away', '// goes')
  await a.getByText('History', { exact: true }).first().click()
  await a.locator('.checkpoint-popover-header button').click()
  await a.locator('.checkpoint-card').first().click()
  await expect(a.getByRole('alertdialog')).toBeVisible()

  const b = await context.newPage()
  await open(b, '/')
  await expect(b.getByLabel('Project name')).toHaveValue('Goes away')
  await b.getByRole('button', { name: 'More project actions' }).click()
  await b.getByRole('button', { name: 'Delete' }).click()
  await b.getByRole('alertdialog').getByRole('button', { name: 'Delete project' }).click()
  await a.bringToFront()
  await expect(a.getByLabel('Project name')).toHaveValue('Python Playground')
  await expect(a.getByRole('alertdialog')).toHaveCount(0)
  await expect(a.getByText('“Goes away” is no longer open here, so nothing was changed.')).toBeVisible()
  expect(await contents(a)).toEqual(['# keep me'])
})

test('a share link that fails after its project was deleted in the other tab does not ask about the next one', async ({ page: a, context }) => {
  await open(a)
  await replaceText(a, '# keep me')
  await add(a, 'JS', 'Goes away', '// goes')
  const shared: string[] = []
  let fail = () => {}
  const failed = new Promise<void>((resolve) => { fail = resolve })
  await a.route('**/api/v1/shares', async (route) => {
    shared.push(route.request().postData() ?? '')
    await failed
    await route.abort()
  })
  await a.getByRole('button', { name: 'Share', exact: true }).click()
  await a.getByRole('button', { name: 'Create share link' }).click()
  await expect.poll(() => shared.length).toBe(1)

  const b = await context.newPage()
  await open(b, '/')
  await b.getByRole('button', { name: 'More project actions' }).click()
  await b.getByRole('button', { name: 'Delete' }).click()
  await b.getByRole('alertdialog').getByRole('button', { name: 'Delete project' }).click()
  await a.bringToFront()
  await expect(a.getByText('“Goes away” is no longer open here, so nothing was changed.')).toBeVisible()
  fail()
  await a.waitForTimeout(500)
  await expect(a.getByRole('dialog')).toHaveCount(0)
  await a.getByRole('button', { name: 'Share', exact: true }).click()
  await expect(a.getByRole('button', { name: 'Create share link' })).toBeEnabled()
  expect(shared).toHaveLength(1)
})

test('a restored backup wins in both tabs, stays after the restoring tab is closed, and then nothing more is saved', async ({ page: a, context }) => {
  await open(a)
  await replaceText(a, '# version A')
  const transfer = async () => {
    await a.bringToFront()
    await a.getByRole('button', { name: 'More project actions' }).click()
    await a.getByRole('button', { name: 'Workspace backup' }).click()
  }
  await transfer()
  const download = a.waitForEvent('download')
  await a.getByRole('button', { name: 'Download complete backup' }).click()
  const backup = await (await download).path()
  await a.keyboard.press('Escape')

  const b = await context.newPage()
  await open(b, '/')
  await replaceText(b, '# version B')
  await expect.poll(() => text(a)).toBe('# version B')
  await transfer()
  await a.locator('.workspace-transfer-sheet input[type="file"]').setInputFiles(backup)
  await expect(a.getByText(/Workspace restored/)).toBeVisible()
  await expect.poll(() => text(b)).toBe('# version A')
  await a.waitForTimeout(1_200)
  const settled = await a.evaluate(() => localStorage.getItem('hafa-code-projects-v2'))
  await a.waitForTimeout(2_500)
  expect(await b.evaluate(() => localStorage.getItem('hafa-code-projects-v2'))).toBe(settled)
  await a.close()
  await b.waitForTimeout(500)
  await b.reload()
  await editor(b).waitFor()
  expect(await text(b)).toBe('# version A')
  expect(await titles(b)).toEqual(['Python Playground'])
})
