import { expect, test, type BrowserContext, type Page } from '@playwright/test'

// Runs against the production build, signed out. Playwright turns off the browser's memory of
// earlier pages; with it on, Back brings a page back as it was, not freshly loaded.
test.use({ launchOptions: { ignoreDefaultArgs: ['--disable-back-forward-cache'] } })

const editor = (page: Page) => page.locator('.editor-panel .monaco-editor .view-lines')
const saved = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('hafa-code-projects-v2')!) as { projects: Array<{ title: string; files: Array<{ content: string }> }> }).projects.map(({ title, files }) => [title, files[0].content]))

async function open(page: Page, address: string) {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => window.addEventListener('pageshow', (event) => { document.documentElement.dataset.fromMemory = String(event.persisted) }))
  await page.goto(address)
  await editor(page).waitFor()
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

async function goBack(page: Page) {
  // page.goBack() waits for a "load" that a page back from memory never sends.
  await page.evaluate(() => history.back())
  await editor(page).waitFor()
  // WebKit keeps no pages in memory under Playwright; there, Back is a new load.
  if (test.info().project.name.startsWith('chromium')) await expect(page.locator('html')).toHaveAttribute('data-from-memory', 'true')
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

test('text that never reached storage survives a second tab changing the same project', async ({ browserName, context, page }) => {
  test.skip(browserName === 'webkit', 'Needs the page back from memory')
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
  await goBack(page)
  await page.evaluate(() => { (window as unknown as { full: boolean }).full = false })
  await expect(page.getByLabel('Project name')).toHaveValue('Python Playground Conflict Copy')
  await page.getByLabel('Project name').fill('Mine')
  await expect.poll(() => saved(page)).toEqual(expect.arrayContaining([['Mine', '# never saved'], ['Python Playground', '# saved by the other tab']]))
})
