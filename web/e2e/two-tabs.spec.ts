import { expect, test, type Page, type Route } from '@playwright/test'

/** One student, the same project open in two tabs. Whichever tab saves second is refused, and must not lose a letter. */
const editorText = (page: Page) => page.evaluate(() => window.__HAFA_E2E_EDITOR__?.getValue())
const saved = (page: Page) => expect(page.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })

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

test('letters typed while a second tab wins the save stay in the Conflict Copy', async ({ page: first, context }) => {
  test.setTimeout(90_000)
  await openWorkspace(first)
  await first.locator('.sidebar-content').getByRole('button', { name: 'JS', exact: true }).click()
  const title = `Two tabs ${Date.now()}`
  await first.getByLabel('Project name').fill(title)
  await replaceText(first, '// shared')
  await saved(first)

  const second = await context.newPage()
  await openWorkspace(second)
  await expect(second.getByLabel('Project name')).toHaveValue(title)
  await expect.poll(() => editorText(second)).toBe('// shared')
  const winner = second.waitForResponse((response) => response.request().method() === 'PATCH' && Boolean(response.request().postData()?.includes('// second tab')))
  await replaceText(second, '// second tab')
  expect((await winner).status()).toBe(200)

  // The first tab's save is refused, and the answer takes a while.
  let release = () => {}
  let sent = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  const waiting = new Promise<void>((resolve) => { sent = resolve })
  await first.route('**/api/v1/projects/*', async (route: Route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    const response = await route.fetch()
    sent()
    await released
    return route.fulfill({ response })
  })
  const uploads: Array<{ title: string; files: Array<{ content: string }> }> = []
  first.on('request', (sentRequest) => {
    if (/\/api\/v1\/projects(\/\d+)?$/.test(sentRequest.url()) && ['POST', 'PATCH'].includes(sentRequest.method())) uploads.push(sentRequest.postDataJSON())
  })
  await first.bringToFront()
  await replaceText(first, '// first tab')
  await waiting
  await first.keyboard.type(' keeps typing')
  release()
  await first.keyboard.type(' and typing')
  await expect(first.getByText(/Another tab saved first/)).toBeVisible()
  await first.keyboard.type(' to the end')

  const everything = '// first tab keeps typing and typing to the end'
  await expect.poll(() => editorText(first)).toBe(everything)
  await expect(first.getByLabel('Project name')).toHaveValue(`${title} Conflict Copy`)
  await expect.poll(() => uploads.at(-1)?.files[0].content, { timeout: 15_000 }).toBe(everything)
  await saved(first)
  // The second tab's version is still there, once, and was not saved again from this tab.
  expect(uploads.filter((upload) => upload.files[0].content === '// second tab')).toEqual([])
  await replaceText(second, '// second tab goes on')
  await saved(second)
  await expect(second.getByLabel('Project name')).toHaveValue(title)
})
