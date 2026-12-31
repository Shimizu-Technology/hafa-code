import { expect, test, type BrowserContext, type Page } from '@playwright/test'

// Runs against the production build, signed out. Playwright turns off the browser's memory of
// earlier pages; with it on, Back usually brings a page back as it was, not freshly loaded. The
// browser may drop that page whenever it likes, so these tests hold either way. App.test.tsx plays
// the page coming back from memory every time.
test.use({ launchOptions: { ignoreDefaultArgs: ['--disable-back-forward-cache'] } })

const editor = (page: Page) => page.locator('.editor-panel .monaco-editor .view-lines')
const saved = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('hafa-code-projects-v2')!) as { projects: Array<{ title: string; files: Array<{ content: string }> }> }).projects.map(({ title, files }) => [title, files[0].content]))

async function open(page: Page, address: string) {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => window.addEventListener('pageshow', (event) => { document.documentElement.dataset.fromMemory = String(event.persisted) }))
  await page.goto(address)
  await editor(page).waitFor()
  // Gone if Back loads the page anew.
  await page.evaluate(() => { (window as unknown as { samePage?: boolean }).samePage = true })
}

async function replaceText(page: Page, text: string) {
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.type(text)
  await expect(editor(page)).toHaveText(text.replaceAll(' ', '\u00a0'))
}

async function inAnotherTab(context: BrowserContext, address: string, text: string) {
  const other = await context.newPage()
  await open(other, address)
  await replaceText(other, text)
  await expect.poll(async () => (await saved(other)).map(([, content]) => content)).toContain(text)
  await other.close()
}

/** Says whether the page came back as it was, from the browser's memory. */
async function goBack(page: Page) {
  // page.goBack() waits for a "load" that a page back from memory never sends.
  await page.evaluate(() => history.back())
  await editor(page).waitFor()
  const fromMemory = await page.evaluate(() => Boolean((window as unknown as { samePage?: boolean }).samePage))
  await expect(page.locator('html')).toHaveAttribute('data-from-memory', String(fromMemory))
  test.info().annotations.push({ type: 'back', description: fromMemory ? 'from memory' : 'loaded anew' })
  return fromMemory
}

test('Back from About keeps a project that another tab made meanwhile', async ({ context, page }) => {
  await open(page, '/?lang=python')
  await page.getByRole('link', { name: 'About Hafa Code' }).click()
  await expect(page.locator('.front-door')).toBeVisible()
  await inAnotherTab(context, '/?lang=javascript', '// made meanwhile')
  await goBack(page)
  await page.getByLabel('Project name').fill('Renamed')
  await expect.poll(async () => (await saved(page)).map(([title]) => title)).toContain('Renamed')
  expect((await saved(page)).map(([, content]) => content)).toContain('// made meanwhile')
})

test('a checkpoint question never comes back over another project', async ({ page }) => {
  await open(page, '/?lang=python')
  await replaceText(page, '# the checkpoint')
  await page.getByRole('link', { name: 'About Hafa Code' }).click()
  await expect(page.locator('.front-door')).toBeVisible()
  await goBack(page)
  await page.locator('.checkpoint-menu summary').click()
  await page.locator('.checkpoint-popover-header button').click()
  await page.locator('.checkpoint-card').first().click()
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.evaluate(() => history.forward())
  await page.getByRole('button', { name: 'Open a new Ruby project' }).click()
  await expect(page.getByLabel('Project name')).toHaveValue(/^Ruby/)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect((await saved(page)).filter(([, content]) => content === '# the checkpoint')).toHaveLength(1)
})

test('text that never reached storage survives a second tab changing the same project', async ({ context, page }) => {
  await open(page, '/?lang=python')
  await page.evaluate(() => {
    const real = Storage.prototype.setItem
    const state = window as unknown as { full: boolean }
    state.full = true
    Storage.prototype.setItem = function setItem(key, value) {
      if (state.full && key === 'hafa-code-projects-v2') throw new DOMException('Full', 'QuotaExceededError')
      real.call(this, key, value)
    }
  })
  await replaceText(page, '# never saved')
  await page.goto('/licenses/java/')
  await inAnotherTab(context, '/?lang=python', '# saved by the other tab')
  if (!await goBack(page)) {
    // The browser dropped the page, and with it the text that was nowhere else. What was saved is still there.
    await expect(editor(page)).toHaveText('#\u00a0saved\u00a0by\u00a0the\u00a0other\u00a0tab')
    await page.getByLabel('Project name').fill('Renamed')
    await expect.poll(() => saved(page)).toEqual([['Renamed', '# saved by the other tab']])
    return
  }
  await page.evaluate(() => { (window as unknown as { full: boolean }).full = false })
  await expect(page.getByLabel('Project name')).toHaveValue('Python Playground Conflict Copy')
  await page.getByLabel('Project name').fill('Mine')
  await expect.poll(() => saved(page)).toEqual(expect.arrayContaining([['Mine', '# never saved'], ['Python Playground', '# saved by the other tab']]))
})
