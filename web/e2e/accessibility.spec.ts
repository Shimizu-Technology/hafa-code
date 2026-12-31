import { tabToNextControl } from './keyboard'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'

const CLASSROOM_ID = '92001'

async function openPersona(page: Page, persona: 'student' | 'teacher') {
  const session = page.waitForResponse((response) => response.url().endsWith('/api/v1/sessions') && response.request().method() === 'POST')
  await page.goto(`/?e2e_user=${persona}`)
  expect((await session).status()).toBe(200)
}

async function openSettings(page: Page) {
  const panel = page.getByRole('group', { name: 'Workspace and display settings' })
  if (!await panel.isVisible()) await page.getByRole('button', { name: 'Workspace and display settings' }).click()
  return panel
}

async function closeSettings(page: Page) {
  if (await page.getByRole('group', { name: 'Workspace and display settings' }).isVisible()) await page.keyboard.press('Escape')
}

/** Theme and color-safe live in the app bar settings popover. */
async function setDisplay(page: Page, theme: 'Light' | 'Dark', toggleColorSafe = true) {
  const settings = await openSettings(page)
  await settings.getByRole('button', { name: theme, exact: true }).click()
  if (toggleColorSafe) await settings.getByRole('button', { name: 'Color-safe', exact: true }).click()
}

async function switchToClassroom(page: Page) {
  const settings = await openSettings(page)
  await settings.getByLabel('Switch workspace').selectOption(CLASSROOM_ID)
  await closeSettings(page)
  const navigation = page.getByRole('navigation', { name: 'Workspace sections' })
  if (await navigation.isVisible()) await navigation.getByRole('button', { name: 'Projects' }).click()
  await expect(page.getByRole('heading', { name: 'FDMS Web Development', exact: true })).toBeVisible()
}

async function expectNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
  }))
  expect(dimensions.documentWidth).toBeLessThanOrEqual(dimensions.viewportWidth)
}

function usefulViolations(violations: Awaited<ReturnType<AxeBuilder['analyze']>>['violations']) {
  return violations.map(({ id, impact, nodes }) => ({
    id,
    impact,
    nodes: nodes.map((node) => ({
      target: node.target.join(' '),
      summary: node.failureSummary,
    })),
  }))
}

async function expectNoWcagViolations(page: Page) {
  // Measure settled colors, not a sheet or dialog that is still fading in.
  await page.waitForTimeout(300)
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  expect(usefulViolations(results.violations)).toEqual([])
}

async function expectColorSafePalette(page: Page, theme: 'Light' | 'Dark') {
  // Run is the one primary action; color-safe turns it blue in both themes.
  await expect(page.locator('[data-hafa-run-button]:visible').first())
    .toHaveCSS('background-color', theme === 'Dark' ? 'rgb(86, 180, 233)' : 'rgb(0, 114, 178)')
}

test('the personal workspace passes automated WCAG checks in both themes', async ({ page }) => {
  await openPersona(page, 'student')
  await expectNoWcagViolations(page)

  await setDisplay(page, 'Dark')
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-theme', 'dark')
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-color-mode', 'colorblind')
  await expect(page.getByRole('button', { name: 'Dark', exact: true })).toHaveCSS('text-decoration-line', /underline/)
  await expectNoWcagViolations(page)
  await closeSettings(page)
  await expectColorSafePalette(page, 'Dark')
  await expectNoWcagViolations(page)

  await setDisplay(page, 'Light')
  await closeSettings(page)
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-theme', 'light')
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-color-mode', 'default')
})

test('a student’s classroom passes automated WCAG checks in both themes', async ({ page }) => {
  await openPersona(page, 'student')
  await switchToClassroom(page)
  await expectNoWcagViolations(page)

  await setDisplay(page, 'Dark')
  await closeSettings(page)
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-theme', 'dark')
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-color-mode', 'colorblind')
  await expectColorSafePalette(page, 'Dark')
  await expectNoWcagViolations(page)
})

test('a teacher’s classroom panels pass automated WCAG checks', async ({ page }) => {
  await openPersona(page, 'teacher')
  await switchToClassroom(page)
  await setDisplay(page, 'Light', false)
  await closeSettings(page)
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-theme', 'light')
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-color-mode', 'default')
  await page.getByRole('button', { name: 'Classroom' }).click()

  for (const panelName of ['Review work', 'People', 'Invitations', 'Settings']) {
    await page.getByRole('tab', { name: panelName }).click()
    await expect(page.getByRole('tabpanel', { name: panelName })).toBeVisible()
    await expectNoWcagViolations(page)
  }
})

test('project, file, history, sharing, and classroom controls work from the keyboard', async ({ page }) => {
  await openPersona(page, 'student')

  const shareButton = page.locator('.app-bar').getByRole('button', { name: 'Share' })
  await shareButton.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Share a copy of this project?' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Close share dialog' })).toBeFocused()
  await tabToNextControl(page)
  await tabToNextControl(page)
  await expect(page.getByRole('button', { name: 'Create share link' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Copy project link' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Copy link|Copied/ })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Copy project link' })).toHaveCount(0)
  await expect(shareButton).toBeFocused()

  await switchToClassroom(page)
  const classProject = page.locator('.sidebar-content').getByRole('button', { name: /Class Gallery/ })
  await classProject.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByLabel('Project name')).toHaveValue('Class Gallery')

  const fileBrowser = page.locator('.file-browser')
  await fileBrowser.locator('summary').focus()
  await page.keyboard.press('Enter')
  await expect(fileBrowser).toHaveAttribute('open', '')

  const history = page.locator('.checkpoint-menu')
  await history.locator('summary').focus()
  await page.keyboard.press('Enter')
  await expect(history.locator('.checkpoint-popover')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(history).not.toHaveAttribute('open', '')
  await expect(history.locator('summary')).toBeFocused()

  await openPersona(page, 'teacher')
  await switchToClassroom(page)
  const classroomButton = page.getByRole('button', { name: 'Classroom' })
  await classroomButton.focus()
  await page.keyboard.press('Enter')
  const reviewTab = page.getByRole('tab', { name: 'Review work' })
  await reviewTab.focus()
  await expect(reviewTab).toHaveAttribute('aria-controls', 'classroom-review-panel')
  await expect(page.getByRole('tabpanel', { name: 'Review work' })).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'People' })).toBeFocused()
  await expect(page.getByRole('tab', { name: 'People' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel', { name: 'People' })).toBeVisible()
  await page.keyboard.press('End')
  await expect(page.getByRole('tab', { name: 'Settings' })).toBeFocused()
  await expect(page.getByRole('tabpanel', { name: 'Settings' })).toBeVisible()
  await expect(page.getByLabel('School year or term')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(reviewTab).toBeFocused()
  await expect(reviewTab).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel', { name: 'Review work' })).toBeVisible()
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByRole('tab', { name: 'Settings' })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(reviewTab).toBeFocused()
  await expect(reviewTab).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel', { name: 'Review work' })).toBeVisible()
})

test('the selective Monaco build keeps core editing commands', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'EditContext', { configurable: true, value: undefined })
  })
  await openPersona(page, 'student')
  await page.locator('.sidebar-content').getByRole('button', { name: 'JS', exact: true }).click()

  const editor = page.getByRole('textbox', { name: 'Editor content' })
  const editorSurface = page.locator('.monaco-editor .view-lines')
  await editorSurface.click()
  await expect(editor).toBeFocused()
  await page.keyboard.insertText('function clipboardProof() {\n  console.log("copy-me")\n}')

  await editorSurface.click({ button: 'right' })
  const contextMenu = page.locator('.context-view.monaco-menu-container')
  await expect(contextMenu).toContainText('Copy')
  await expect(contextMenu).toContainText('Paste')
  await page.keyboard.press('Escape')

  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.runAction('actions.find'))).toBe(true)
  const findDialog = page.getByRole('dialog', { name: 'Find / Replace' })
  const findInput = findDialog.getByRole('textbox', { name: 'Find' })
  await expect(findInput).toBeVisible()
  await findInput.fill('copy-me')
  await expect(findDialog).toContainText('1 of 1')
  await page.keyboard.press('Escape')

  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.runAction('editor.action.quickCommand'))).toBe(true)
  const commandPalette = page.locator('.quick-input-widget')
  await expect(commandPalette).toBeVisible()
  await expect(commandPalette.locator('.monaco-list-row').first()).toBeVisible()
  await page.keyboard.press('Escape')

  await editorSurface.click()
  // Wait for the click to settle focus in the editor; otherwise the go-to-line box can open and lose focus.
  await expect(editor).toBeFocused()
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.runAction('editor.action.gotoLine'))).toBe(true)
  await expect(page.getByRole('textbox', { name: /Type a line number to go to/ })).toBeVisible()
  await page.keyboard.press('Escape')

  await editorSurface.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.insertText('\nconsole.')
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.runAction('editor.action.triggerSuggest'))).toBe(true)
  await expect(page.locator('.suggest-widget.visible')).toBeVisible()
  await page.keyboard.press('Escape')

  const foldControl = page.locator('.margin-view-overlays .codicon-folding-expanded').first()
  await expect(foldControl).toBeVisible()
  await foldControl.click()
  await expect(page.locator('.margin-view-overlays .codicon-folding-collapsed').first()).toBeVisible()
})

test('zoom-equivalent and mobile layouts keep content and primary targets usable', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 450 })
  await openPersona(page, 'student')
  await switchToClassroom(page)
  await expectNoHorizontalOverflow(page)
  // A sideways phone keeps the app bar on Projects, so check project size there before opening the code.
  await page.getByRole('button', { name: 'More project actions' }).click()
  await expect(page.getByLabel(/Project source uses/)).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Code', exact: true }).click()
  await expectNoHorizontalOverflow(page)

  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page)
  const primaryTargets = page.locator('.mobile-bottom-nav button:visible, .mobile-code-runbar button:visible, .app-bar button:visible')
  const targetCount = await primaryTargets.count()
  expect(targetCount).toBeGreaterThan(0)
  for (let index = 0; index < targetCount; index += 1) {
    const box = await primaryTargets.nth(index).boundingBox()
    expect(box, `target ${index + 1} should have a box`).not.toBeNull()
    expect(box!.width, `target ${index + 1} should be at least 44 px wide`).toBeGreaterThanOrEqual(44)
    expect(box!.height, `target ${index + 1} should be at least 44 px high`).toBeGreaterThanOrEqual(44)
  }

  await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'History' }).click()
  const mobileHistory = page.getByRole('region', { name: 'History' })
  await expect(mobileHistory).toBeVisible()
  await expect(mobileHistory.getByRole('button', { name: 'Save' })).toBeVisible()
  await expect(page.locator('.editor-panel')).toBeHidden()
})

for (const theme of ['Light', 'Dark'] as const) {
  test(`the ${theme.toLowerCase()} theme keeps every mobile workspace destination readable`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await openPersona(page, 'student')

    const navigation = page.getByRole('navigation', { name: 'Workspace sections' })
    await navigation.getByRole('button', { name: 'Projects' }).click()
    await setDisplay(page, theme, false)
    await closeSettings(page)
    await expect(page.locator('main.app-shell')).toHaveAttribute('data-theme', theme.toLowerCase())
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme.toLowerCase())
    await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute('content', theme === 'Dark' ? '#080c18' : '#f6f1e7')
    await expect(navigation.getByRole('button', { name: 'Home' })).toHaveCSS('color', 'rgb(230, 235, 247)')

    // Selection is a neutral lift inside the track, not a dark fill.
    const selectedProjectView = page.locator('.project-view-toggle button.active:visible')
    await expect(selectedProjectView).toHaveCSS('background-color', theme === 'Dark' ? 'rgb(26, 34, 57)' : 'rgb(255, 253, 248)')
    await expect(selectedProjectView).toHaveCSS('color', theme === 'Dark' ? 'rgb(242, 245, 252)' : 'rgb(19, 26, 46)')

    for (const destination of ['Home', 'Projects', 'Code', 'Output', 'History'] as const) {
      await navigation.getByRole('button', { name: destination }).click()
      await expect(navigation.getByRole('button', { name: destination })).toHaveAttribute('aria-current', 'page')
      await expectNoWcagViolations(page)
    }

    await navigation.getByRole('button', { name: 'Home' }).click()
    // The student's newest project is open, in whatever language the tests before this one left it.
    await page.getByRole('button', { name: / guide$/ }).first().click()
    await expect(page.getByRole('dialog', { name: / learning$/ })).toBeVisible()
    await expectNoWcagViolations(page)
    await page.getByRole('tab', { name: 'Practice' }).click()
    await expectNoWcagViolations(page)
    await page.getByRole('button', { name: 'Back to code' }).click()

    await navigation.getByRole('button', { name: 'Projects' }).click()
    await (await openSettings(page)).getByRole('button', { name: 'Color-safe', exact: true }).click()
    await expect(page.locator('main.app-shell')).toHaveAttribute('data-color-mode', 'colorblind')
    await closeSettings(page)
    await expectNoWcagViolations(page)
    await (await openSettings(page)).getByRole('button', { name: 'Color-safe', exact: true }).click()
    await expect(page.locator('main.app-shell')).toHaveAttribute('data-color-mode', 'default')
    await closeSettings(page)
  })
}

test('a hovered project card keeps its date readable in both themes', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await openPersona(page, 'student')
  // A second project, so one card in the list is not the active one.
  await page.locator('.sidebar-content').getByRole('button', { name: 'Python', exact: true }).click()
  await expect(page.getByLabel('Project name')).toHaveValue(/^Python Playground/)
  const inactive = page.locator('.sidebar-content .project-card:not(.active)').first()
  for (const theme of ['Light', 'Dark'] as const) {
    await setDisplay(page, theme, false)
    await closeSettings(page)
    await inactive.hover()
    // Wait for the hover background to finish its transition before measuring contrast.
    await expect(inactive).toHaveCSS('background-color', theme === 'Dark' ? 'rgb(26, 34, 57)' : 'rgb(238, 232, 219)')
    const results = await new AxeBuilder({ page }).include('.sidebar-content .project-card:not(.active)').withTags(['wcag2aa']).analyze()
    expect(usefulViolations(results.violations)).toEqual([])
  }
})
