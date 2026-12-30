import { expect, test, type BrowserContext, type Page } from '@playwright/test'

/** An endless loop in a web page freezes the whole tab in some browsers. A student gets out by closing it. */
// Recording waits for every frame to answer, and a frozen one never does.
test.use({ trace: 'off', video: 'off', screenshot: 'off' })

const editor = (page: Page) => page.locator('.editor-panel .monaco-editor .view-lines')
const waiting = (page: Page) => page.getByText('Check your loops, then press Run.')
const preview = (page: Page) => page.locator('iframe[title="Web preview"]')
const shown = (page: Page) => preview(page).contentFrame().locator('#preview').contentFrame()

async function edit(page: Page, file: string, value: string) {
  await page.getByRole('button', { name: file, exact: true }).first().click()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.insertText(value)
}

async function comeBack(context: BrowserContext, address = '/') {
  const page = await context.newPage()
  await page.goto(address)
  await editor(page).waitFor({ timeout: 20_000 })
  return page
}

test('a frozen tab can be closed, and the project then opens for fixing', async ({ context, page }) => {
  await page.goto('/?lang=web')
  await expect(preview(page)).toHaveCount(1)
  await edit(page, 'script.js', 'while (true) {}')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('hafa-code-projects-v2'))).toContain('while (true)')
  await page.getByRole('button', { name: 'Refresh' }).click({ noWaitAfter: true, timeout: 5_000 }).catch(() => {})
  await new Promise((resolve) => { setTimeout(resolve, 1_000) })
  // A frozen tab goes away without another line of its code being run, and Playwright may wait for it forever.
  void page.close().catch(() => {})

  let again = await comeBack(context)
  await expect(waiting(again)).toBeVisible()
  await expect(preview(again)).toHaveCount(0)
  // It waits as long as it takes.
  await again.reload()
  await editor(again).waitFor()
  await expect(waiting(again)).toBeVisible()

  await edit(again, 'script.js', 'document.body.append("fixed")')
  await again.getByRole('button', { name: 'Run', exact: true }).first().click()
  await expect(shown(again).getByText('fixed')).toBeVisible()
  await expect.poll(() => again.evaluate(() => localStorage.getItem('hafa-code-unfinished-previews-v1'))).toBeNull()
  await again.close()
  again = await comeBack(context)
  await expect(shown(again).getByText('fixed')).toBeVisible()
})

test('ordinary web projects open by themselves, whatever their text says', async ({ page }) => {
  await page.goto('/?lang=web')
  await expect(preview(page)).toHaveCount(1)
  await edit(page, 'script.js', 'window.sail = 1; document.body.append("shown")')
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(shown(page).getByText('shown')).toBeVisible()
  await page.reload()
  await expect(shown(page).getByText('shown')).toBeVisible()
  // A picture that never arrives does not count as a page that never ends.
  await page.route('**/slow.png', () => {})
  await edit(page, 'script.js', 'document.body.append("with a picture", Object.assign(new Image(), { src: "http://127.0.0.1:9/slow.png" }))')
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(shown(page).getByText('with a picture')).toBeVisible()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('hafa-code-unfinished-previews-v1')), { timeout: 8_000 }).toBeNull()
})

test('a stopped front page program still waits after its helper file is deleted', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Your first program').fill('const start = Date.now(); while (Date.now() - start < 4300) {}')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page.getByText('The code stopped.')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Open editor' }).click()
  await editor(page).waitFor()
  await expect(waiting(page)).toBeVisible()
  await page.evaluate(() => {
    const key = 'hafa-code-projects-v2'
    const list = JSON.parse(localStorage.getItem(key)!) as { projects: Array<{ files: Array<{ path: string }> }> }
    for (const project of list.projects) project.files = project.files.filter(({ path }) => path !== 'boat.js')
    localStorage.setItem(key, JSON.stringify(list))
  })
  await page.reload()
  await editor(page).waitFor()
  await expect(waiting(page)).toBeVisible()
  await expect(preview(page)).toHaveCount(0)
})
