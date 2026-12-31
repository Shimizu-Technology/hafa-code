import { tabToNextControl } from './keyboard'
import { expect, test, type Page } from '@playwright/test'

async function openPython(page: Page) {
  const session = page.waitForResponse((response) => response.url().endsWith('/api/v1/sessions') && response.request().method() === 'POST')
  await page.goto('/?e2e_user=student&lang=python')
  expect((await session).status()).toBe(200)
  await expect(page.getByLabel('Project name')).toHaveValue(/^Python Playground/)
  await page.locator('.monaco-editor').first().waitFor()
}

/**
 * A signed-in student's new project saves to the cloud about a second after it opens, and
 * the Teacher feedback panel appears above the code then. Layout checks wait for that, so
 * they measure what the student keeps seeing rather than the moment before it arrives.
 */
async function openPythonAfterCloudSave(page: Page) {
  const feedbackLoaded = page.waitForResponse((response) => (
    response.request().method() === 'GET' && /^\/api\/v1\/projects\/\d+\/comments$/.test(new URL(response.url()).pathname)
  ))
  await openPython(page)
  expect((await feedbackLoaded).status()).toBe(200)
  const feedback = page.locator('.project-feedback')
  await expect(feedback).toBeVisible()
  // The thread has replaced "Loading feedback…" (it sits inside the folded panel on phones).
  await expect(feedback.locator('.empty-project-list')).toHaveCount(1)
  return feedback
}

test('the editor starts high and Run is the only visible primary action', async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport)
    // Anonymous on purpose: once a signed-in project finishes its first cloud save, the
    // Teacher feedback panel appears above the editor. Whether that happened before the
    // measurement was a race (it lost more often once the editor began loading lazily).
    await page.goto('/?lang=python')
    await expect(page.getByLabel('Project name')).toHaveValue(/^Python Playground/)
    await page.locator('.monaco-editor').first().waitFor()
    const editor = await page.locator('.editor-panel .monaco-editor').boundingBox()
    expect(editor!.y, `editor top at ${viewport.width}`).toBeLessThanOrEqual(200)
    const primaries = page.locator('button.primary:visible')
    await expect(primaries).toHaveCount(1)
    await expect(primaries.first()).toHaveAttribute('data-hafa-run-button')
    await expect(page.locator('.welcome-hero')).toHaveCount(0)
  }
})

test('a first visit gets the front page, which leads to a Python project and then stays out of the way', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  // An anonymous first visit: no saved projects, no sign-in, no project or language link.
  await page.goto('/')
  const welcome = page.locator('.welcome-hero')
  await expect(welcome).toBeVisible()
  await welcome.getByRole('button', { name: 'New Python project' }).click()
  await expect(welcome).toHaveCount(0)
  await expect(page.getByLabel('Project name')).toHaveValue(/^Python Playground/)
  // From now on the bare address opens the saved work.
  await page.goto('/')
  await expect(page.getByLabel('Project name')).toHaveValue(/^Python Playground/)
  await expect(welcome).toHaveCount(0)
})

test('the front page runs the code, sails the boat, and hands the program to the editor', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 })
  await page.goto('/')
  const boat = page.locator('.guam-chart svg > g').last()
  const start = await boat.getAttribute('transform')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page.getByText('Aground near Hågat.')).toBeVisible()
  expect(await boat.getAttribute('transform')).not.toBe(start)
  await page.getByRole('button', { name: 'Change 8 to 15' }).click()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page.getByText('You made it to Malesso’.')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  await page.getByRole('button', { name: 'Keep going in the editor' }).click()
  await expect(page.locator('.monaco-editor .view-lines').first()).toContainText('15')
})

test('a front page left open in a second tab keeps what the first tab saved', async ({ page: first, context }) => {
  await first.setViewportSize({ width: 1280, height: 800 })
  await first.goto('/')
  const second = await context.newPage()
  await second.goto('/')
  await expect(second.locator('.front-door')).toBeVisible()

  await first.bringToFront()
  await first.getByRole('button', { name: 'New Python project', exact: true }).click()
  await first.locator('.monaco-editor .view-lines').click()
  await first.keyboard.press('ControlOrMeta+a')
  await first.keyboard.press('Backspace')
  await first.keyboard.type('# work in the first tab')
  const saved = () => first.evaluate(() => localStorage.getItem('hafa-code-projects-v2'))
  await expect.poll(saved).toContain('# work in the first tab')

  await second.bringToFront()
  await second.getByRole('button', { name: 'Fix this one yourself' }).click()
  await expect(second.getByLabel('Project name')).toHaveValue('Fix the miles')
  await expect.poll(saved).toContain('Fix the miles')
  expect(await saved()).toContain('# work in the first tab')
})

test('About opens in a new tab while storage cannot keep the work', async ({ page, context }) => {
  await page.addInitScript(() => {
    const blocked = () => { throw new DOMException('Storage access denied', 'SecurityError') }
    Object.assign(Storage.prototype, { getItem: blocked, setItem: blocked, removeItem: blocked })
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/?lang=python')
  const code = page.locator('.monaco-editor .view-lines')
  await code.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.type('# only in this page')

  const opened = context.waitForEvent('page')
  await page.getByRole('link', { name: 'About Hafa Code' }).click()
  await expect((await opened).locator('.front-door')).toBeVisible()
  await (await opened).close()
  await expect(page.locator('.front-door')).toHaveCount(0)
  await expect(code).toHaveText(/^#\sonly\sin\sthis\spage$/)
})

test('the numbers to tap sit on the numbers in the code, tabs and all', async ({ page }) => {
  await page.goto('/?about')
  await page.getByLabel('Your first program').fill('if (true) {\n\tsail("west", 10)\n\t\tsail("south", 8)\n}')
  for (const [index, name] of ['Change 10 miles west', 'Change 8 miles south'].entries()) {
    const target = await page.getByRole('button', { name }).boundingBox()
    const drawn = await page.locator('.code-field pre .tint-number').nth(index).boundingBox()
    expect(Math.abs(target!.x - drawn!.x), name).toBeLessThan(1)
  }
})

test('the error on the front page is what Python and the coach really say', async ({ page }) => {
  test.setTimeout(120_000)
  await page.goto('/')
  const shown = await page.locator('.door-error').innerText()
  const advice = await page.locator('.door-advice h3').innerText()
  const line = Number(await page.locator('.door-bug [data-bug] i').innerText())
  await page.getByRole('button', { name: 'Fix this one yourself' }).click()
  await page.getByRole('button', { name: 'Run Python' }).first().click()
  await expect(page.locator('.run-error-headline strong')).toHaveText(shown, { timeout: 90_000 })
  await expect(page.locator('.run-error-headline span')).toHaveText(`main.py · line ${line}`)
  await expect(page.locator('.run-error-help b')).toHaveText(`${advice}.`)
})

test('"Start again" can be taken back with Undo and with the keyboard', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/')
  const code = page.getByLabel('Your first program')
  await code.fill('sail("west", 10)\nsail("south"')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByRole('button', { name: 'Start again' }).click()
  await expect(code).toHaveValue(/Sail to Malesso/)
  // Playwright's WebKit runs several undo steps for one key press, on a bare page as well.
  if (browserName === 'chromium') {
    await page.keyboard.press('ControlOrMeta+z')
    await expect(code).toHaveValue('sail("west", 10)\nsail("south"')
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    await page.getByRole('button', { name: 'Start again' }).click()
  }
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(code).toHaveValue('sail("west", 10)\nsail("south"')
})

test('an edited route waits for a later visit, and "Open editor" opens it', async ({ page: first, context }) => {
  await first.goto('/')
  await first.getByLabel('Your first program').fill('sail("west", 3)')
  await first.close()
  const page = await context.newPage()
  await page.goto('/')
  await expect(page.getByLabel('Your first program')).toHaveValue('sail("west", 3)')
  await page.getByRole('button', { name: 'Open editor' }).click()
  await expect(page.getByLabel('Project name')).toHaveValue('Sail Guam')
  await expect(page.locator('.sidebar-content .project-card')).toHaveCount(1)
})

test('a trip round the island stays clear of the headline and the buttons', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  for (const [width, height] of [[320, 568], [390, 844], [768, 1024], [1280, 720]]) {
    await page.setViewportSize({ width, height })
    await page.getByLabel('Your first program').fill('sail("west", 12)\nsail("south", 18.7)\nsail("east", 27)\nsail("north", 32)\nsail("west", 13)\nsail("south", 12)')
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    await expect(page.locator('.door-run[aria-busy]')).toHaveCount(0)
    const hidden = await page.evaluate(() => {
      const wake = document.querySelector<SVGPolylineElement>('.chart-wake')!
      const toPage = wake.getScreenCTM()!
      const words = [...document.querySelectorAll('[data-over-chart]')].map((element) => element.getBoundingClientRect())
      const hero = document.querySelector('.welcome-hero')!.getBoundingClientRect()
      const length = wake.getTotalLength()
      return length < 100 ? ['no trip'] : Array.from({ length: 200 }, (_, step) => wake.getPointAtLength((length * step) / 199).matrixTransform(toPage))
        .filter(({ x, y }) => x < 0 || x > innerWidth || y > hero.bottom || words.some((box) => x > box.left && x < box.right && y > box.top && y < box.bottom))
        .map(({ x, y }) => `${Math.round(x)},${Math.round(y)}`)
    })
    expect(hidden, `${width}x${height}`).toEqual([])
  }
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('numbers and code buttons are big enough to tap, and an error stays with its code', async ({ page }) => {
    test.setTimeout(120_000)
    await page.goto('/')
    // The highest and lowest points a finger can use on each number, stacked as they are.
    const reach = await page.locator('.code-field-numbers button').evaluateAll((buttons) => buttons.map((button) => {
      const { left, top, width, height } = button.getBoundingClientRect()
      const hits = (y: number) => button.contains(document.elementFromPoint(left + width / 2, y))
      let up = top + height / 2
      let down = up
      while (hits(up - 1)) up -= 1
      while (hits(down + 1)) down += 1
      return Math.round(down - up) + 1
    }))
    expect(reach).toHaveLength(3)
    for (const height of reach) expect(height).toBeGreaterThanOrEqual(43)

    await page.getByRole('button', { name: 'Fix this one yourself' }).click()
    for (const name of ['Create file', 'Copy code']) {
      const box = (await page.getByRole('button', { name }).boundingBox())!
      expect(box.width, name).toBeGreaterThanOrEqual(44)
      expect(box.height, name).toBeGreaterThanOrEqual(44)
    }
    expect(await page.getByLabel('Project name').evaluate((field) => field.scrollWidth <= field.clientWidth)).toBe(true)
    await page.getByRole('button', { name: 'Run Python' }).click()
    const fix = page.getByRole('button', { name: 'Fix this error' })
    await expect(fix).toBeVisible({ timeout: 90_000 })
    await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Home' }).click()
    await expect(fix).toBeHidden()
    await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Output' }).click()
    await fix.click()
    await expect(page.getByText('Stays beside your code')).toHaveCount(0)
    await page.getByRole('button', { name: 'Back to code' }).click()
    await expect(page.locator('.learning-sidecar')).toHaveCount(0)

    // From the coach over Output, and from Practice over Home: to the code, on the line that failed.
    const sections = page.getByRole('navigation', { name: 'Workspace sections' })
    const onTheLine = async () => {
      await expect(sections.getByRole('button', { name: 'Code' })).toHaveAttribute('aria-current', 'page')
      await expect(page.locator('.monaco-editor .active-line-number')).toHaveText('3')
      await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('.monaco-editor')))).toBe(true)
    }
    await onTheLine()
    await sections.getByRole('button', { name: 'Home' }).click()
    await page.getByRole('button', { name: /Practice/ }).first().click()
    await page.getByRole('button', { name: 'Back to code' }).click()
    await onTheLine()
  })
})

test('small phones show Run with its answer, and Output starts with the explanation', async ({ page }) => {
  test.setTimeout(120_000)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const bottom = async (selector: string) => {
    const box = (await page.locator(selector).boundingBox())!
    return box.y + box.height
  }
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/')
  await expect(page.locator('.door-report p')).toContainText('Press Run.')
  expect(await bottom('.door-report p')).toBeLessThanOrEqual(568)

  await page.setViewportSize({ width: 390, height: 664 })
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page.locator('.door-fix')).toHaveText('Change 8 to 15')
  await page.evaluate(() => scrollTo(0, 0))
  expect(await bottom('.door-fix')).toBeLessThanOrEqual(664)

  await page.getByRole('button', { name: 'Fix this one yourself' }).click()
  await page.getByRole('button', { name: 'Run Python' }).click()
  const help = page.locator('.run-error-help')
  await expect(help).toBeVisible({ timeout: 90_000 })
  expect((await help.boundingBox())!.y).toBeGreaterThanOrEqual(await bottom('.run-error-headline'))
})

test('a route that never ended waits for Run in the editor, also after a reload', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 })
  await page.goto('/')
  await page.getByLabel('Your first program').fill('while (true) {}')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page.getByText('The code stopped.')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Open editor' }).click()
  for (const reload of [true, false]) {
    await expect(page.locator('.monaco-editor .view-lines')).toHaveText(/while/)
    await page.getByRole('button', { name: 'Open preview' }).click()
    await expect(page.getByText('Check your loops, then press Run.')).toBeVisible()
    await expect(page.locator('iframe[title="Web preview"]')).toHaveCount(0)
    if (reload) {
      await page.reload()
      await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Code' }).click()
    }
  }
  for (const button of await page.getByRole('button', { name: 'Create file' }).all()) {
    if (await button.isVisible()) expect((await button.boundingBox())!.width).toBeGreaterThanOrEqual(44)
  }

  // One that ended starts by itself, as every other web project does. On a later visit nobody knows that it ended.
  for (const laterVisit of [false, true]) {
    await page.evaluate(() => { localStorage.removeItem('hafa-code-projects-v2') })
    await page.goto('/?about')
    await page.getByLabel('Your first program').fill('sail("west", 2)')
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    await expect(page.getByText('Still at sea.')).toBeVisible({ timeout: 20_000 })
    if (laterVisit) await page.goto('/')
    await page.getByRole('button', { name: 'Open editor' }).click()
    await page.getByRole('button', { name: 'Open preview' }).click()
    await expect(page.locator('iframe[title="Web preview"]')).toHaveCount(laterVisit ? 0 : 1)
    await expect(page.getByText('Check your loops, then press Run.')).toHaveCount(laterVisit ? 1 : 0)
  }
})

test('a tablet has Run above the code and Output in view below it', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 })
  // Signed out, so no feedback panel arrives above the code while this measures.
  await page.goto('/?lang=python')
  await page.locator('.monaco-editor').first().waitFor()
  const run = (await page.locator('.editor-panel').getByRole('button', { name: 'Run Python' }).boundingBox())!
  const code = (await page.locator('.monaco-editor').first().boundingBox())!
  expect(run.y + run.height).toBeLessThanOrEqual(code.y)
  expect((await page.locator('.output-panel .terminal').boundingBox())!.y).toBeLessThan(1024 - 60)
})

test('keyboard focus is visible with the focus-ring token', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openPython(page)
  const share = page.locator('.app-bar').getByRole('button', { name: 'Share' })
  await share.focus()
  await tabToNextControl(page, true)
  await tabToNextControl(page)
  await expect(share).toBeFocused()
  await expect(share).toHaveCSS('outline-style', 'solid')
  await expect(share).toHaveCSS('outline-width', '2px')
  await expect(share).toHaveCSS('outline-color', 'rgb(19, 111, 99)')
})

test('a menu action that opens a dialog returns focus to the menu button', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openPython(page)
  const more = page.getByRole('button', { name: 'More project actions' })
  await more.focus()
  await page.keyboard.press('Enter')
  const duplicate = page.getByRole('group', { name: 'Project actions' }).getByRole('button', { name: 'Duplicate' })
  await duplicate.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Where should the copy live?' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Where should the copy live?' })).toHaveCount(0)
  await expect(more).toBeFocused()
})

test('Python indents with four spaces', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openPython(page)
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('for i in range(2):'))).toBe(true)
  await page.locator('.monaco-editor .view-lines').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('42')
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('\u00a0\u00a0\u00a0\u00a042')
})

test('runs show success timing, then an error headline, then "Fixed"', async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  await openPython(page)
  const panel = page.locator('.output-panel')
  await page.getByRole('button', { name: 'Run Python' }).click()
  await expect(panel).toHaveAttribute('data-run-status', 'success', { timeout: 90_000 })
  await expect(page.locator('.run-status')).toContainText(/Ran in \d+ ms/)

  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('total = 5\nprint(totl)\n'))).toBe(true)
  await page.getByRole('button', { name: 'Run again' }).click()
  await expect(panel).toHaveAttribute('data-run-status', 'error')
  await expect(page.locator('.run-error-headline')).toContainText("Did you mean: 'total'?")

  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('total = 5\nprint(total)\n'))).toBe(true)
  await page.getByRole('button', { name: 'Run again' }).click()
  await expect(page.locator('.run-status')).toContainText('Fixed. It runs now.')
})

test('the runner keeps a usable width beside the editor and sidecar', async ({ page }) => {
  for (const width of [1180, 1280, 1440, 1600, 1920]) {
    await page.setViewportSize({ width, height: 900 })
    await openPython(page)
    await page.locator('.app-bar').getByRole('button', { name: 'Python guide' }).click()
    const runner = await page.locator('.output-panel').boundingBox()
    const editor = await page.locator('.editor-panel').boundingBox()
    // The code is free: a click puts the caret in it, and the Guide stays open.
    await page.locator('.editor-panel .view-lines').click()
    await page.keyboard.type('x')
    await expect(page.locator('.editor-panel .view-lines')).toContainText('x')
    await expect(page.getByText('Stays beside your code')).toBeVisible()
    expect(runner!.width, `runner at ${width}`).toBeGreaterThanOrEqual(380)
    expect(editor!.width, `editor at ${width}`).toBeGreaterThanOrEqual(480)
    await page.getByRole('button', { name: 'Close learning sidecar' }).click()
  }
})

test('toasts sit bottom-right without covering controls and leave on their own', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openPython(page)
  await page.locator('.sidebar-content').getByRole('button', { name: 'JS', exact: true }).click()
  const toast = page.locator('.floating-dock .toast')
  await expect(toast).toHaveAttribute('data-tone', 'success')
  // Visibility precedes the dock's collision-avoidance transition. Measure its
  // settled placement, rather than whichever animation frame this engine sees.
  // Poll current animations: a new placement cancels/replaces the old transition
  // (whose finished promise rejects), so a captured promise list can race it.
  await expect.poll(() => toast.evaluate((node) => node.parentElement!
    .getAnimations({ subtree: true })
    .filter((animation) => animation.playState === 'running' || animation.pending).length)).toBe(0)
  const box = (await toast.boundingBox())!
  expect(box.x + box.width).toBeGreaterThan(1440 - 40)
  // Bottom-right, lifted only as far as needed to clear the output footer and page footer.
  expect(box.y + box.height).toBeLessThanOrEqual(900)
  expect(box.y).toBeGreaterThan(900 / 2)
  const covered = await page.evaluate(() => {
    const toastNode = document.querySelector('.floating-dock .toast')!
    const t = toastNode.getBoundingClientRect()
    return [...document.querySelectorAll<HTMLElement>('button, summary, input, a, select')]
      .filter((element) => !toastNode.contains(element) && element.getClientRects().length > 0)
      .filter((element) => {
        const r = element.getBoundingClientRect()
        return r.width > 0 && r.left < t.right && t.left < r.right && r.top < t.bottom && t.top < r.bottom
      })
      .map((element) => element.textContent?.trim() || element.getAttribute('aria-label') || element.tagName)
  })
  expect(covered).toEqual([])
  await expect(toast).toHaveCount(0, { timeout: 6_000 })
})

test('a phone turned sideways keeps the navigation rail and Run reachable', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 })
  const feedback = await openPythonAfterCloudSave(page)
  // With no feedback yet, the panel is one row; the code and Run keep the screen.
  await expect(feedback).not.toHaveAttribute('open')
  const feedbackBox = (await feedback.boundingBox())!
  expect(feedbackBox.height).toBeLessThanOrEqual(56)
  const editor = (await page.locator('.editor-panel .monaco-editor').boundingBox())!
  expect(editor.y + editor.height, 'editor bottom stays on screen').toBeLessThanOrEqual(390)
  expect(editor.height, 'editor height').toBeGreaterThanOrEqual(200)
  const navigation = page.getByRole('navigation', { name: 'Workspace sections' })
  await expect(navigation).toBeVisible()
  const nav = (await navigation.boundingBox())!
  expect(nav.y + nav.height).toBeLessThanOrEqual(390)
  const run = page.locator('[data-hafa-run-button]:visible').first()
  const runBox = (await run.boundingBox())!
  // The rail sits beside the code instead of over it.
  expect(nav.x + nav.width).toBeLessThanOrEqual(runBox.x)
  expect(runBox.y + runBox.height).toBeLessThanOrEqual(390)
  expect(runBox.height).toBeGreaterThanOrEqual(44)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)

  // The composer is one tap away.
  const summary = feedback.locator('summary')
  expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  await summary.click()
  await expect(page.getByLabel('Add feedback or reply')).toBeVisible()
})

test('a signed-in phone keeps the code above an empty feedback composer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const feedback = await openPythonAfterCloudSave(page)
  await expect(feedback).not.toHaveAttribute('open')
  const run = (await page.locator('[data-hafa-run-button]:visible').first().boundingBox())!
  const editor = (await page.locator('.editor-panel .monaco-editor').boundingBox())!
  const nav = (await page.getByRole('navigation', { name: 'Workspace sections' }).boundingBox())!
  expect(run.y + run.height).toBeLessThanOrEqual(editor.y)
  expect(editor.height, 'editor height').toBeGreaterThanOrEqual(400)
  expect(editor.y + editor.height, 'editor ends above the navigation').toBeLessThanOrEqual(nav.y)
})

test('a phone keeps its links clear of the navigation, its file controls big enough, and Output down to the navigation', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?lang=javascript')
  await page.locator('.monaco-editor').first().waitFor()
  const sections = page.getByRole('navigation', { name: 'Workspace sections' })
  await page.locator('.file-browser summary').click()
  for (const control of await page.locator('.editor-header :is(button, summary):visible').all()) {
    const box = (await control.boundingBox())!
    expect(Math.min(box.width, box.height), await control.innerText()).toBeGreaterThanOrEqual(44)
  }

  await sections.getByRole('button', { name: 'Output' }).click()
  const [output, bar] = [(await page.locator('.output-panel').boundingBox())!, (await sections.boundingBox())!]
  expect(bar.y - (output.y + output.height)).toBeGreaterThanOrEqual(0)
  expect(bar.y - (output.y + output.height)).toBeLessThanOrEqual(12)

  await sections.getByRole('button', { name: 'Projects' }).click()
  // Under the navigation there is only the page's own color, wherever the list is.
  const under = () => page.evaluate(() => getComputedStyle(document.querySelector('.app-shell')!, '::after').height)
  expect(parseFloat(await under())).toBeGreaterThanOrEqual(844 - bar.y)
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  const last = (await page.locator('.oss-footer a').last().boundingBox())!
  expect(last.y + last.height).toBeLessThanOrEqual(bar.y)
})

test('on a phone the SQL results keep their name and both buttons in view', async ({ page }) => {
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/?lang=sql')
    await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Output' }).click()
    const panel = page.locator('.sql-output-panel')
    const boxes = await Promise.all(['Results', 'Reset database', 'Run SQL'].map(async (name) => (await panel.getByText(name, { exact: true }).first().boundingBox())!))
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(8)
      expect(box.x + box.width).toBeLessThanOrEqual(width - 8)
    }
    const [title, reset] = boxes
    expect(title.x + title.width <= reset.x || title.y + title.height <= reset.y, `title clear of the buttons at ${width}`).toBe(true)
  }
})

test('a tablet has one Run button, and Stop takes its place in Output', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 })
  await page.goto('/?lang=javascript')
  await page.locator('.monaco-editor').first().waitFor()
  await expect(page.locator('[data-hafa-run-button]:visible')).toHaveCount(1)
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('while (true) {}'))).toBe(true)
  await page.locator('[data-hafa-run-button]:visible').click()
  await expect(page.locator('.output-panel').getByRole('button', { name: 'Stop' })).toBeVisible()
  await expect(page.locator('[data-hafa-run-button]:visible')).toHaveCount(1, { timeout: 10_000 })
})

test('Stop pressed with the keyboard on a tablet keeps the focus on a button that can be seen', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 })
  await page.goto('/?lang=javascript')
  await page.locator('.monaco-editor').first().waitFor()
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('while (true) {}'))).toBe(true)
  await page.locator('[data-hafa-run-button]:visible').press('Enter')
  await page.locator('.output-panel').getByRole('button', { name: 'Stop' }).press('Enter')
  const again = page.locator('.output-panel [data-hafa-run-button]')
  await expect(again).toHaveText(/Run/)
  await expect(again).toBeFocused()
  await expect(again).toBeVisible()
  // It goes once the student has moved on.
  await page.keyboard.press('Shift+Tab')
  await expect(again).toBeHidden()
})

test('a tap beside a number on the front page goes to the code', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const number = (await page.getByRole('button', { name: 'Change 10 miles west' }).boundingBox())!
  const under = (x: number) => page.evaluate(([left, top]) => document.elementFromPoint(left, top)!.tagName, [x, number.y + number.height / 2])
  expect(await under(number.x + number.width / 2 + 20)).toBe('BUTTON')
  expect(await under(number.x + number.width / 2 + 30)).toBe('TEXTAREA')
  expect(await under(number.x + number.width / 2 - 30)).toBe('TEXTAREA')
})

test('every practice language is on screen on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?lang=javascript')
  await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Home' }).click()
  await page.locator('.mobile-home-actions').getByRole('button', { name: 'Practice' }).click()
  const languages = page.getByRole('navigation', { name: 'Practice languages' }).getByRole('button')
  await expect(languages.last()).toHaveText(/Web/)
  expect(await languages.count()).toBeGreaterThanOrEqual(8)
  for (const button of await languages.all()) await expect(button).toBeInViewport({ ratio: 1 })
})

test('on a laptop the Guide leaves the code where it was, with Run under it', async ({ page }) => {
  for (const [width, height] of [[1180, 800], [1280, 720], [1536, 864]]) {
    await page.setViewportSize({ width, height })
    await page.goto('/?lang=python')
    await page.locator('.monaco-editor').first().waitFor()
    const before = (await page.locator('.editor-panel .view-lines').boundingBox())!
    await page.locator('.app-bar').getByRole('button', { name: 'Python guide' }).click()
    await expect(page.getByText('Stays beside your code')).toBeVisible()
    const after = (await page.locator('.editor-panel .view-lines').boundingBox())!
    expect([after.x, after.y], `code at ${width}`).toEqual([before.x, before.y])
    await expect(page.locator('.output-panel').getByRole('button', { name: 'Run Python' })).toBeInViewport({ ratio: 1 })
  }
})

test('Expand gives the code more room with the Guide open, and on a tablet', async ({ page }) => {
  for (const [width, height, guide] of [[1280, 800, true], [1536, 864, true], [900, 1000, false], [1024, 768, false]] as const) {
    await page.setViewportSize({ width, height })
    await page.goto('/?lang=javascript')
    const code = page.locator('.editor-panel .monaco-editor').first()
    await code.waitFor()
    if (guide) {
      await page.getByRole('navigation', { name: 'Learning tools' }).getByRole('button', { name: /guide/i }).click()
      await expect(page.getByRole('complementary', { name: / learning$/ })).toBeVisible()
    }
    const before = (await code.boundingBox())!.height
    await page.getByRole('button', { name: 'Expand code editor' }).click()
    await expect.poll(async () => (await code.boundingBox())!.height, { message: `at ${width}` }).toBeGreaterThan(before + 150)
    // The whole editor fits, and so does the Run button, wherever this width has it.
    const bottom = async (selector: string) => { const at = (await page.locator(selector).filter({ visible: true }).first().boundingBox())!; return at.y + at.height }
    expect(await bottom('.editor-panel'), `at ${width}`).toBeLessThanOrEqual(height)
    expect(await bottom('[data-hafa-run-button]'), `at ${width}`).toBeLessThanOrEqual(height)
    await page.getByRole('button', { name: 'Exit editor focus mode' }).click()
    await expect.poll(async () => (await code.boundingBox())!.height).toBe(before)
  }
})

test('Sign in on Home has the whole width on a phone held sideways', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 })
  await page.goto('/?lang=javascript')
  await page.locator('nav').getByRole('button', { name: 'Home' }).click()
  // Sign-in is off in this build, so the row is put there by hand.
  const share = await page.locator('.mobile-home-panel').evaluate((panel) => {
    const row = Object.assign(document.createElement('div'), { className: 'mobile-home-account' })
    row.innerHTML = '<p>Your work stays in this browser until you sign in or share it.</p><button>Sign in</button>'
    panel.append(row)
    return row.getBoundingClientRect().width / panel.querySelector('h2')!.getBoundingClientRect().width
  })
  expect(share).toBe(1)
})
