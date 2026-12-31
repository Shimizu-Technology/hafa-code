import { expect, test, type Page } from '@playwright/test'

async function openStudent(page: Page) {
  const session = page.waitForResponse((response) => response.url().endsWith('/api/v1/sessions') && response.request().method() === 'POST')
  await page.goto('/?e2e_user=student')
  expect((await session).status()).toBe(200)
}

test('TypeScript runs a typed multi-file project and explains compiler errors', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'EditContext', { configurable: true, value: undefined })
  })
  await openStudent(page)
  await page.locator('.sidebar-content').getByRole('button', { name: 'TS', exact: true }).click()

  await expect(page.getByLabel('Project name')).toHaveValue(/^TypeScript Playground/)
  await expect(page.getByRole('button', { name: 'main.ts' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'greeting.ts' })).toBeVisible()
  await page.getByRole('button', { name: 'Run TypeScript' }).click()
  await expect(page.locator('.terminal')).toContainText('Hafa adai, Lina! Lessons: 3', { timeout: 15_000 })
  await expect(page.locator('.output-panel')).toHaveAttribute('data-run-status', 'success')

  const editor = page.getByRole('textbox', { name: 'Editor content' })
  await page.locator('.monaco-editor .view-lines').click()
  await expect(editor).toBeFocused()
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue([
    'import { greeting } from "./greeting"',
    '',
    'const lessons: number = 3',
    'const message: number = greeting("Lina", lessons)',
    'console.log(message)',
  ].join('\n')))).toBe(true)
  await expect.poll(() => page.evaluate(() => window.__HAFA_E2E_EDITOR__?.getMarkers()
    .some((marker) => marker.code === '2322' && marker.path.endsWith('/main.ts')))).toBe(true)
  await page.getByRole('button', { name: 'Run again' }).click()

  await expect(page.locator('.terminal')).toContainText('error TS2322')
  await expect(page.locator('.terminal')).toContainText('main.ts:4:7')
  // Below 1600px the Coach waits behind "Fix this error" so the editor keeps its width.
  await page.getByRole('button', { name: 'Fix this error' }).click()
  await expect(page.locator('.learning-sidecar').getByText('This value does not match the TypeScript type')).toBeVisible()
})

test('TypeScript stays usable without horizontal overflow on a phone viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openStudent(page)
  await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Projects' }).click()
  await page.getByRole('button', { name: 'TS', exact: true }).click()
  await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Output' }).click()
  await page.getByRole('button', { name: 'Run TypeScript' }).click()

  await expect(page.locator('.terminal')).toContainText('Hafa adai, Lina! Lessons: 3', { timeout: 15_000 })
  await expect(page.locator('.output-panel')).toHaveAttribute('data-run-status', 'success')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
})

test('Python survives a slow first runtime download and runs again from the warm workspace', async ({ page }) => {
  test.setTimeout(120_000)
  await openStudent(page)
  await page.locator('.sidebar-content').getByRole('button', { name: 'Python', exact: true }).click()
  await expect(page.getByLabel('Project name')).toHaveValue(/^Python Playground/)

  let delayedRuntime = false
  await page.route('**/assets/pyodide/*/pyodide.asm.wasm', async (route) => {
    delayedRuntime = true
    await new Promise((resolve) => setTimeout(resolve, 31_000))
    await route.continue()
  })

  await page.getByRole('button', { name: 'Run Python' }).click()
  await expect(page.getByText('Loading runtime')).toBeVisible()
  await expect(page.getByText(/first Python run downloads a larger browser runtime/i)).toBeVisible()
  await expect(page.locator('.terminal')).toContainText('Hafa adai, Python!', { timeout: 90_000 })
  expect(delayedRuntime).toBe(true)
  await expect(page.locator('.output-panel')).toHaveAttribute('data-run-status', 'success')

  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('print("Warm Python run")'))).toBe(true)
  await page.getByRole('button', { name: 'Run again' }).click()
  await expect(page.locator('.terminal')).toContainText('Warm Python run', { timeout: 15_000 })
  await expect(page.locator('.output-panel')).toHaveAttribute('data-run-status', 'success')
})

test('Python stops an output flood and points errors at the learner file without squeezing the editor', async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1280, height: 800 })
  await openStudent(page)
  await page.locator('.sidebar-content').getByRole('button', { name: 'Python', exact: true }).click()
  await page.locator('.monaco-editor .view-lines').click()

  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('i = 0\nwhile True:\n    print(i)\n    i += 1\n'))).toBe(true)
  await page.getByRole('button', { name: 'Run Python' }).click()
  await expect(page.locator('.terminal')).toContainText('Output limit reached', { timeout: 90_000 })
  await expect(page.locator('.run-error-headline')).toContainText('Output limit reached — check your loop')
  await expect(page.locator('.terminal-trimmed-note')).toBeVisible()
  await page.getByLabel('Project name').click()

  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('total = 5\nprint(totl)\n'))).toBe(true)
  await page.getByRole('button', { name: 'Run again' }).click()
  const headline = page.locator('.run-error-headline')
  await expect(headline).toContainText("NameError: name 'totl' is not defined. Did you mean: 'total'?", { timeout: 60_000 })
  await expect(headline).toContainText('main.py · line 2')
  await expect(page.locator('.terminal')).toContainText('File "main.py", line 2')
  await expect(page.locator('.terminal-line.stderr')).not.toContainText('_pyodide')
  await expect(page.locator('.terminal-full-traceback summary')).toBeVisible()
  await expect(page.locator('.learning-sidecar')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Fix this error' })).toBeVisible()
  const editorBox = await page.locator('.editor-panel').boundingBox()
  expect(editorBox?.width ?? 0).toBeGreaterThanOrEqual(480)
})

test('Python runtime download failure explains startup recovery and can retry', async ({ page }) => {
  test.setTimeout(60_000)
  await page.clock.install()
  // Before the page opens: the student's newest project may be a Python one, which starts Python at once.
  let abortedRuntime = false
  await page.route('**/assets/pyodide/*/pyodide.asm.wasm', async (route) => {
    abortedRuntime = true
    await route.abort('failed')
  })
  await openStudent(page)
  await page.locator('.sidebar-content').getByRole('button', { name: 'Python', exact: true }).click()
  await page.getByRole('button', { name: 'Run Python' }).click()
  await expect.poll(() => abortedRuntime).toBe(true)
  // Pyodide can stay initializing after this fetch fails. Exercise the real
  // startup watchdog without spending 90 wall-clock seconds on the fault.
  await page.clock.fastForward(90_001)
  await page.getByRole('button', { name: 'Fix this error' }).click({ timeout: 20_000 })
  await expect(page.locator('.learning-sidecar').getByText('The browser runtime could not start')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('Check your connection, then try running once more.')).toBeVisible()
  await expect(page.getByText('The program kept running too long')).not.toBeVisible()
  for (const viewport of [
    { width: 390, height: 844 }, { width: 768, height: 1024 },
    { width: 1280, height: 720 }, { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(viewport)
    await expect(page.locator('.learning-sidecar').getByText('The browser runtime could not start')).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), { message: `No horizontal overflow at ${viewport.width}×${viewport.height}` }).toBe(true)
    const review = page.getByRole('button', { name: 'Review Output and comments' })
    // Crossing the overlay breakpoint remounts the sidecar. Wait for the
    // current control rather than measuring the outgoing layout.
    await expect.poll(async () => {
      const box = await review.boundingBox()
      return Boolean(box && box.width >= 44 && box.height >= 44)
    }, { message: `Visible 44px review target at ${viewport.width}×${viewport.height}` }).toBe(true)
  }

  await page.unroute('**/assets/pyodide/*/pyodide.asm.wasm')
  await page.getByRole('button', { name: 'Run again' }).click()
  await expect(page.locator('.terminal')).toContainText('Hafa adai, Python!', { timeout: 30_000 })
  await expect(page.locator('.output-panel')).toHaveAttribute('data-run-status', 'success')
})

test('Java says plainly when it cannot load, keeps the code, and works on Try again', async ({ page }) => {
  // CheerpJ comes from its maker's server. This stand-in keeps the test off the network; the
  // compiler is the real file from this site. scripts/check-java.mjs runs real Java.
  const cheerpJ = 'self.cheerpjInit = async () => {}; self.cheerpOSAddStringFile = () => {}; self.cheerpjRunMain = async () => 0'
  let cheerpJUp = false
  await page.route('https://cjrtnc.leaningtech.com/**', (route) => cheerpJUp
    ? route.fulfill({ contentType: 'text/javascript', body: cheerpJ })
    : route.abort('failed'))
  await openStudent(page)
  await page.locator('.sidebar-content').getByRole('button', { name: 'Java', exact: true }).click()
  const output = page.locator('.output-panel')
  const expectPlainFailure = async () => {
    await expect(output.locator('.run-status')).toContainText('Java did not load', { timeout: 15_000 })
    await expect(page.locator('.terminal')).toContainText('Java couldn’t load. Your code is safe.')
    await expect(page.locator('.terminal')).not.toContainText('Failed to fetch')
    await expect(page.locator('.monaco-editor .view-lines')).toContainText(/public\sclass\sMain/)
  }

  await page.getByRole('button', { name: 'Run Java' }).click()
  await expectPlainFailure()

  // CheerpJ is back, but the compiler address answers with a web page.
  cheerpJUp = true
  await page.route(/tools[^/]*\.jar/, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await output.getByRole('button', { name: 'Try again' }).click()
  await expectPlainFailure()

  await page.unroute(/tools[^/]*\.jar/)
  await output.getByRole('button', { name: 'Try again' }).click()
  await expect(output).toHaveAttribute('data-run-status', 'success', { timeout: 15_000 })
  await expect(output.getByRole('button', { name: 'Run again' })).toBeVisible()
})

test('TypeScript and SQL expose complete guides and three-tier practice catalogs', async ({ page }) => {
  await openStudent(page)

  for (const language of [
    { shortLabel: 'TS', guideLabel: 'TypeScript guide' },
    { shortLabel: 'SQL', guideLabel: 'SQL guide' },
  ]) {
    await page.locator('.sidebar-content').getByRole('button', { name: language.shortLabel, exact: true }).click()
    await page.locator('.guide-toolbar-button').click()
    await expect(page.getByRole('tabpanel', { name: language.guideLabel })).toBeVisible()
    await expect(page.getByText('8 of 8 topics')).toBeVisible()

    await page.getByRole('tab', { name: 'Practice' }).click()
    await expect(page.getByText('0 of 15 complete')).toBeVisible()
    for (const tier of ['Starter', 'Builder', 'Stretch']) {
      await expect(page.getByRole('progressbar', { name: `0 of 5 ${tier} challenges complete` })).toBeVisible()
    }

    await expect(page.locator('.practice-language-tabs').getByRole('button', { name: language.shortLabel, exact: true })).toHaveAttribute('aria-current', 'page')
    await page.getByRole('button', { name: 'Close learning sidecar' }).click()
  }
})

test('SQL runs seeded queries, preserves deliberate changes, resets, and explains errors', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'EditContext', { configurable: true, value: undefined })
  })
  await openStudent(page)
  await page.locator('.sidebar-content').getByRole('button', { name: 'SQL', exact: true }).click()

  await expect(page.getByLabel('Project name')).toHaveValue(/^SQL Data Playground/)
  await expect(page.getByRole('button', { name: 'schema.sql' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'seed.sql' })).toBeVisible()
  await page.getByRole('button', { name: 'View schema' }).click()
  await expect(page.locator('.file-tab-list').getByRole('button', { name: 'schema.sql' })).toHaveClass(/active/)
  await page.getByRole('button', { name: 'View starter rows' }).click()
  await expect(page.locator('.file-tab-list').getByRole('button', { name: 'seed.sql' })).toHaveClass(/active/)
  await page.locator('.file-tab-list').getByRole('button', { name: 'main.sql' }).click()
  let reloaded = false
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) reloaded = true })
  await page.getByRole('button', { name: 'Run SQL' }).click()
  const initialResult = page.getByRole('region', { name: 'Query result, 3 rows' })
  await expect(initialResult.getByRole('columnheader')).toHaveText(['name', 'village', 'completed_lessons'])
  await expect(initialResult.getByRole('row').nth(1)).toContainText('Lina')
  expect(reloaded, 'The first SQLite run must not reload the workspace').toBe(false)

  const editor = page.getByRole('textbox', { name: 'Editor content' })
  await page.locator('.monaco-editor .view-lines').click()
  await expect(editor).toBeFocused()
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue("UPDATE learners SET completed_lessons = completed_lessons + 1 WHERE name = 'Kai';"))).toBe(true)
  await page.getByRole('button', { name: 'Run SQL' }).click()
  await expect(page.getByText('1 row changed across 1 statement.')).toBeVisible()

  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue("SELECT completed_lessons FROM learners WHERE name = 'Kai';"))).toBe(true)
  await page.getByRole('button', { name: 'Run SQL' }).click()
  await expect(page.getByRole('region', { name: 'Query result, 1 row' })).toContainText('3')

  await page.getByRole('button', { name: 'Reset database' }).click()
  await expect(page.getByText(/Database reset from schema\.sql and seed\.sql/)).toBeVisible()
  await page.getByRole('button', { name: 'Run SQL' }).click()
  await expect(page.getByRole('region', { name: 'Query result, 1 row' })).toContainText('2')

  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__?.setValue('SELECT * FROM missing_table;'))).toBe(true)
  await page.getByRole('button', { name: 'Run SQL' }).click()
  await expect(page.locator('.sql-message.error')).toContainText('no such table')
  await page.getByRole('button', { name: 'Fix this error' }).click()
  await expect(page.locator('.learning-sidecar').getByText('SQLite cannot find that table')).toBeVisible()
})

test('SQL results remain usable without page overflow on a phone viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openStudent(page)
  await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Projects' }).click()
  await page.getByRole('button', { name: 'SQL', exact: true }).click()
  await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Output' }).click()
  await page.getByRole('button', { name: 'View schema' }).click()
  await expect(page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Code' })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.file-tab-list').getByRole('button', { name: 'schema.sql' })).toHaveClass(/active/)
  await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Output' }).click()
  await page.getByRole('button', { name: 'Run SQL' }).click()

  await expect(page.getByRole('region', { name: 'Query result, 3 rows' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Reset database' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
})

test('Python input accepts an answer or explains the Safari alternative', async ({ page }) => {
  test.setTimeout(120_000)
  await page.goto('/?lang=python')
  await expect.poll(() => page.evaluate(() => Boolean(window.__HAFA_E2E_EDITOR__))).toBe(true)
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__!.setValue('name = input("Your name: ")\nprint("Hafa adai, " + name)\n'))).toBe(true)
  await page.getByRole('button', { name: 'Run Python' }).click()
  const supportsInput = await page.evaluate(() => typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === 'function')
  if (!supportsInput) {
    await expect(page.locator('.output-panel')).toHaveAttribute('data-run-status', 'error', { timeout: 90_000 })
    await page.getByRole('button', { name: 'Fix this error' }).click()
    await expect(page.locator('.learning-sidecar').getByText('This browser cannot ask for input', { exact: true })).toBeVisible()
    await expect(page.locator('.learning-sidecar').getByText(/This browser can still run Python programs/)).toBeVisible()
    await expect(page.getByText(/replace input\(\) with a sample value/)).toBeVisible()
  } else {
    const answer = page.getByRole('textbox', { name: 'Program input' })
    await expect(answer).toBeVisible({ timeout: 90_000 })
    await answer.fill('Lina')
    await page.getByRole('button', { name: 'Submit program input' }).click()
    await expect(page.locator('.terminal')).toContainText('Hafa adai, Lina')
    await expect(page.locator('.output-panel')).toHaveAttribute('data-run-status', 'success')
  }
})

test('a browser without JSPI explains how to continue the Python lesson', async ({ page }) => {
  test.setTimeout(120_000)
  let legacyWorker = false
  await page.route('**/src/workers/pythonRunner.worker.ts*', async route => {
    legacyWorker = true
    const response = await route.fetch()
    await route.fulfill({ response, body: 'delete WebAssembly.Suspending; delete WebAssembly.promising; delete WebAssembly.Suspender;\n' + await response.text() })
  })
  await page.goto('/?lang=python')
  await expect.poll(() => page.evaluate(() => Boolean(window.__HAFA_E2E_EDITOR__))).toBe(true)
  expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__!.setValue('name = input("Your name: ")\nprint(name)\n'))).toBe(true)
  await page.getByRole('button', { name: 'Run Python' }).click()
  await expect(page.locator('.output-panel')).toHaveAttribute('data-run-status', 'error', { timeout: 90_000 })
  expect(legacyWorker).toBe(true)
  await page.getByRole('button', { name: 'Fix this error' }).click()
  await expect(page.locator('.learning-sidecar').getByText('This browser cannot ask for input', { exact: true })).toBeVisible()
  await expect(page.getByText(/replace input\(\) with a sample value/)).toBeVisible()
})
