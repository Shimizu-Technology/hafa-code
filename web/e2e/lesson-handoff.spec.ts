import { tabToNextControl } from './keyboard'
import { expect, test, type Page } from '@playwright/test'
import { buildStarterLink } from '../src/lib/starterLinks'
import { addToAccount, storedHere } from './workspace'

const LESSON_URL = 'https://learn.codeschoolofguam.com/lessons/42'
const STARTER = 'items = [12, 8, 15]\nprint("Total:", sum(items))\n'

function lessonPath(extraQuery = '') {
  const url = new URL(buildStarterLink({
    title: 'Expense summary project',
    kind: 'python',
    files: [{ path: 'expense_summary.py', content: STARTER }],
    starterKey: 'csg-python-pilot:project',
    returnUrl: LESSON_URL,
    returnLabel: 'Independent expense-summary project',
  }).url)
  return `/${url.search}${extraQuery}${url.hash}`
}

async function stubLearn(page: Page) {
  await page.route('https://learn.codeschoolofguam.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>CSG Learn lesson</title><h1>Lesson 42</h1>' }))
}

async function openLesson(page: Page, extraQuery = '') {
  await page.goto(lessonPath(extraQuery))
  await expect(page.getByLabel('Project name')).toHaveValue(/^Expense summary project/)
  await page.locator('.monaco-editor').first().waitFor()
}

test('starter link with a return: run, copy for Learn, and go back to the lesson', async ({ page, context, browserName }) => {
  test.setTimeout(120_000)
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  else await page.addInitScript(() => {
    // WebKit cannot grant clipboard permissions in automation. Exercise the
    // successful app transport deterministically; denied-copy has its own test.
    let copied = ''
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text: string) => { copied = text } })
    Object.defineProperty(navigator.clipboard, 'readText', { configurable: true, value: async () => copied })
  })
  await stubLearn(page)
  await page.setViewportSize({ width: 1280, height: 800 })
  await openLesson(page)

  const bar = page.getByRole('region', { name: 'Lesson' })
  await expect(bar).toBeVisible()
  await expect(bar.getByText('Code School of Guam')).toBeVisible()
  await expect(bar.getByText('Independent expense-summary project')).toBeVisible()
  await expect(bar.getByRole('link', { name: /Back to your lesson/ })).toHaveAttribute('href', LESSON_URL)
  expect(new URL(page.url()).hash).toBe('')
  const primaries = page.locator('button.primary:visible')
  await expect(primaries).toHaveCount(1)
  await expect(primaries.first()).toHaveAttribute('data-hafa-run-button')
  const editor = await page.locator('.editor-panel .monaco-editor').boundingBox()
  expect(editor!.y).toBeLessThanOrEqual(260)

  await page.getByRole('button', { name: 'Run Python' }).click()
  await expect(page.locator('.output-panel')).toHaveAttribute('data-run-status', 'success', { timeout: 90_000 })
  await expect(page.locator('.output-panel')).toContainText('Total: 35')

  await bar.getByRole('button', { name: /Copy code for Learn/ }).click()
  await expect(page.getByText('Code copied. Paste it into the lesson’s submission box.')).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(STARTER)

  await bar.getByRole('link', { name: /Back to your lesson/ }).click()
  await expect(page).toHaveURL(LESSON_URL)
  await expect(page.getByRole('heading', { name: 'Lesson 42' })).toBeVisible()
})

test('reopening the lesson link after editing keeps the work and offers Start over', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openLesson(page)
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('print("my own work")\n'))).toBe(true)
  await expect.poll(() => page.evaluate(() => localStorage.getItem('hafa-code-projects-v2') ?? '')).toContain('my own work')

  await openLesson(page)
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('my own work')
  const toast = page.locator('.toast').filter({ hasText: 'Welcome back. Your saved work on “Expense summary project” is open.' })
  await expect(toast).toBeVisible()
  await page.waitForTimeout(4_500)
  await expect(toast).toBeVisible()
  const titles = await page.evaluate(() => JSON.parse(localStorage.getItem('hafa-code-projects-v2') ?? '{}').projects.map((project: { title: string }) => project.title))
  expect(titles).toEqual(['Expense summary project'])

  await toast.getByRole('button', { name: 'Start over' }).click()
  await expect(page.getByLabel('Project name')).toHaveValue('Expense summary project (2)')
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('Total:')
  await expect(page.getByRole('region', { name: 'Lesson' })).toBeVisible()
})

test('a signed-in learner keeps the lesson bar after the project syncs and reloads', async ({ page }) => {
  const keyWarnings: string[] = []
  page.on('console', message => { if (message.text().includes('same key')) keyWarnings.push(message.text()) })
  await page.setViewportSize({ width: 1280, height: 800 })
  const session = page.waitForResponse((response) => response.url().endsWith('/api/v1/sessions') && response.request().method() === 'POST')
  // Not openLesson: with a fast sign-in the lesson's title shows only after the question.
  await page.goto(lessonPath('&e2e_user=student'))
  expect((await session).status()).toBe(200)
  await expect(page.getByText('Classroom test session')).toBeVisible()
  // The lesson was opened before this browser knew any account, so it asks whose it is.
  await addToAccount(page)
  await expect(page.getByLabel('Project name')).toHaveValue('Expense summary project')
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('print("synced work")\n'))).toBe(true)
  await expect(page.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })
  await expect.poll(async () => (JSON.parse(await storedHere(page)) as { activeProjectId: string }).activeProjectId).toMatch(/^\d+$/)
  const { activeProjectId } = JSON.parse(await storedHere(page)) as { activeProjectId: string }
  const links = JSON.parse(await storedHere(page, 'hafa-code-lesson-links-v1')) as { projects: Record<string, unknown> }
  expect(Object.keys(links.projects)).toEqual([activeProjectId])

  await page.goto('/?e2e_user=student')
  await expect(page.getByLabel('Project name')).toHaveValue('Expense summary project')
  await expect(page.getByRole('region', { name: 'Lesson' })).toBeVisible()

  await openLesson(page, '&e2e_user=student')
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('synced work')
  await expect(page.getByText('Welcome back. Your saved work on “Expense summary project” is open.')).toBeVisible()
  expect(keyWarnings).toEqual([])
})

test('a disallowed return URL is ignored without a message', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const path = lessonPath().replace(/&return=[^&]+/, `&return=${encodeURIComponent('https://learn.codeschoolofguam.com.evil.com/phish')}`)
  await page.goto(path)
  await expect(page.getByLabel('Project name')).toHaveValue('Expense summary project')
  await expect(page.getByRole('region', { name: 'Lesson' })).toHaveCount(0)
  await expect(page.locator('a[href*="evil"]')).toHaveCount(0)
})

for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
  test(`the lesson bar fits a phone at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await openLesson(page)
    const bar = page.getByRole('region', { name: 'Lesson' })
    await expect(bar).toBeVisible()
    const back = bar.getByRole('link', { name: /lesson/i })
    const copy = bar.getByRole('button', { name: /Copy (code )?for Learn/ })
    for (const control of [back, copy]) {
      await expect(control).toBeVisible()
      const box = await control.boundingBox()
      expect(box!.height).toBeGreaterThanOrEqual(44)
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
    await expect(page.getByRole('button', { name: 'Run Python' }).first()).toBeVisible()
    await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Output' }).click()
    await expect(bar).toBeVisible()
  })
}

test('keyboard only: reach Copy code for Learn and Back to your lesson', async ({ page, context, browserName }) => {
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  else await page.addInitScript(() => {
    // WebKit cannot grant clipboard permissions in automation. Exercise the
    // successful app transport deterministically; denied-copy has its own test.
    let copied = ''
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text: string) => { copied = text } })
    Object.defineProperty(navigator.clipboard, 'readText', { configurable: true, value: async () => copied })
  })
  await stubLearn(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await openLesson(page)
  const bar = page.getByRole('region', { name: 'Lesson' })
  const back = bar.getByRole('link', { name: /Back to your lesson/ })
  const copy = bar.getByRole('button', { name: /Copy code for Learn/ })

  await page.getByLabel('Project name').focus()
  let reachedBack = false
  for (let index = 0; index < 40 && !reachedBack; index += 1) {
    await tabToNextControl(page)
    reachedBack = await back.evaluate((element) => element === document.activeElement)
  }
  expect(reachedBack).toBe(true)
  await expect(back).toHaveCSS('outline-style', 'solid')
  await tabToNextControl(page)
  await expect(copy).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByText('Code copied. Paste it into the lesson’s submission box.')).toBeVisible()
  await back.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(LESSON_URL)
})

test('denied clipboard gives complete selectable code and keeps keyboard focus', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async () => { throw new Error('QA clipboard denied') } }))
  await page.setViewportSize({ width: 390, height: 844 })
  await openLesson(page)
  const copy = page.getByRole('region', { name: 'Lesson' }).getByRole('button', { name: /Copy (code )?for Learn/ })
  await copy.click()
  const dialog = page.getByRole('dialog', { name: 'Copy your code' })
  await expect(dialog.getByLabel('Code to copy')).toHaveValue(STARTER)
  await dialog.getByRole('button', { name: 'Select all code' }).click()
  expect(await dialog.getByLabel('Code to copy').evaluate((el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart)).toBe(STARTER.length)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(copy).toBeFocused()
})

for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
  test(`delayed clipboard denial returns to its Copy button at ${viewport.width}px`, async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: () => new Promise<void>((_resolve, reject) => {
          (window as Window & { __HAFA_QA_REJECT_COPY__?: () => void }).__HAFA_QA_REJECT_COPY__ = () => reject(new Error('QA delayed denial'))
        }),
      })
    })
    await page.setViewportSize(viewport)
    await openLesson(page)
    const copy = page.getByRole('region', { name: 'Lesson' }).getByRole('button', { name: /Copy (code )?for Learn/ })
    for (const closeWith of ['Escape', 'Done']) {
      await page.evaluate(() => { delete (window as Window & { __HAFA_QA_REJECT_COPY__?: () => void }).__HAFA_QA_REJECT_COPY__ })
      await copy.click()
      await expect.poll(() => page.evaluate(() => typeof (window as Window & { __HAFA_QA_REJECT_COPY__?: () => void }).__HAFA_QA_REJECT_COPY__)).toBe('function')
      const editor = page.getByRole('textbox', { name: /^Editor content/ }).first()
      await editor.focus()
      await expect(editor).toBeFocused()
      await page.evaluate(() => (window as Window & { __HAFA_QA_REJECT_COPY__?: () => void }).__HAFA_QA_REJECT_COPY__!())
      const dialog = page.getByRole('dialog', { name: 'Copy your code' })
      await expect(dialog.getByLabel('Code to copy')).toHaveValue(STARTER)
      await expect(dialog.getByRole('button', { name: 'Select all code' })).toBeFocused()
      if (closeWith === 'Escape') await page.keyboard.press('Escape')
      else await dialog.getByRole('button', { name: 'Done', exact: true }).click()
      await expect(dialog).toBeHidden()
      await expect(copy).toBeFocused()
    }
  })
}
