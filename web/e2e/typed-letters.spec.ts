import { expect, test, type Page, type Route } from '@playwright/test'
import { buildStarterLink } from '../src/lib/starterLinks'
import { openWorkspaceFromFrontPage } from './workspace'

/**
 * Many learners are on slow laptops. There the page can fall behind the keyboard, and the editor
 * must still keep every letter: the text in the editor, the saved text and the program that runs
 * have to be what was typed. These tests type at a steady pace without waiting for the page.
 */
const LETTER_GAP = 40
/** A slowed page may still be working through the last keys. */
const SETTLES = { timeout: 20_000 }

declare global {
  interface Window {
    __HAFA_RUST_LAB__?: { setSource: (source: string) => void; editor: () => { getText: () => string } | null }
  }
}

test.describe.configure({ timeout: 120_000 })

/** Slows the processor down. Only Chromium can do this; other engines type at full speed. */
async function slowDown(page: Page, rate: number) {
  if (test.info().project.name.startsWith('webkit')) return
  const session = await page.context().newCDPSession(page)
  await session.send('Emulation.setCPUThrottlingRate', { rate })
}

/** Sends every key on time, whether or not the page has dealt with the one before. */
async function atPace(page: Page, keys: Array<() => Promise<void>>, gap = LETTER_GAP) {
  const sent: Array<Promise<void>> = []
  for (const key of keys) {
    sent.push(key())
    await new Promise((resolve) => setTimeout(resolve, gap))
  }
  await Promise.all(sent)
}

const typeFast = (page: Page, text: string) => atPace(page, [...text].map((letter) => () => page.keyboard.type(letter)))

/** Holds the shortcut keys down and taps the letter, as a hand does. Overlapping shortcuts would let go too early. */
async function shortcutFast(page: Page, held: string[], key: string, times: number) {
  for (const modifier of held) await page.keyboard.down(modifier)
  await atPace(page, Array.from({ length: times }, () => () => page.keyboard.press(key)))
  for (const modifier of held) await page.keyboard.up(modifier)
}

const editorText = (page: Page) => page.evaluate(() => window.__HAFA_E2E_EDITOR__?.getValue())

function savedProject(page: Page) {
  return page.evaluate(() => {
    const library = JSON.parse(localStorage.getItem('hafa-code-projects-v2')!) as { activeProjectId: string; projects: Array<{ id: string; files: Array<{ path: string; content: string }> }> }
    return library.projects.find(({ id }) => id === library.activeProjectId)!
  })
}

async function savedText(page: Page) {
  const path = (await page.locator('.file-tabs .active').innerText()).split(/\s/)[0]
  return (await savedProject(page)).files.find((file) => file.path === path)?.content
}

/** The editor and the saved copy both hold exactly this text. */
async function expectText(page: Page, text: string) {
  await expect.poll(() => editorText(page), SETTLES).toBe(text)
  await expect.poll(() => savedText(page), SETTLES).toBe(text)
}

async function openEditor(page: Page) {
  await expect(page.getByRole('textbox', { name: /^Editor content/ })).toBeVisible()
  await page.locator('.monaco-editor .view-lines').click()
  await expect(page.getByRole('textbox', { name: /^Editor content/ })).toBeFocused()
}

async function emptyEditor(page: Page) {
  await openEditor(page)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await expectText(page, '')
}

async function newProject(page: Page, label = 'JS') {
  const before = (await savedProject(page)).id
  await page.locator('.sidebar-content').getByRole('button', { name: label, exact: true }).click()
  await expect.poll(async () => (await savedProject(page)).id).not.toBe(before)
}

async function signIn(page: Page) {
  const session = page.waitForResponse((response) => response.url().endsWith('/api/v1/sessions') && response.request().method() === 'POST')
  const projects = page.waitForResponse((response) => response.url().includes('/api/v1/projects?') && response.request().method() === 'GET')
  await page.goto('/?e2e_user=student')
  expect((await session).status()).toBe(200)
  await projects
}

for (const rate of [4, 6]) {
  test(`fast typing keeps every letter, and Run uses the last one, at 1/${rate} speed`, async ({ page }) => {
    await openWorkspaceFromFrontPage(page)
    await newProject(page)
    await emptyEditor(page)
    await slowDown(page, rate)
    const program = 'console.log("every letter counts: abcdefghijklmnopqrstuvwxyz")'
    // Run comes straight after the last letter, before the page can catch up.
    await atPace(page, [...[...program].map((letter) => () => page.keyboard.type(letter)), () => page.keyboard.press('ControlOrMeta+Enter')])
    await expect(page.locator('.terminal')).toContainText('every letter counts: abcdefghijklmnopqrstuvwxyz')
    await expectText(page, program)
  })
}

test('the Run button uses the last letter on a slow computer', async ({ page }) => {
  await openWorkspaceFromFrontPage(page)
  await newProject(page)
  await emptyEditor(page)
  const run = page.getByRole('button', { name: 'Run JS' })
  const box = (await run.boundingBox())!
  await slowDown(page, 6)
  // The mouse is a separate channel in some engines, so the click waits until the last key is delivered.
  await typeFast(page, 'console.log(12345678)')
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(page.locator('.terminal')).toContainText('12345678')
})

test('fast typing keeps every letter while a slow cloud save goes out and comes back', async ({ page }) => {
  let sent = () => {}
  let release = () => {}
  const waiting = new Promise<void>((resolve) => { sent = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/v1/projects', async (route: Route) => {
    // The project open at sign-in may be saved first; hold only the one being typed in.
    if (route.request().method() !== 'POST' || !route.request().postData()?.includes('main.js')) return route.fallback()
    sent()
    await released
    return route.fallback()
  })
  const uploaded: string[] = []
  page.on('request', (request) => {
    if (/\/api\/v1\/projects\/\d+$/.test(request.url()) && request.method() === 'PATCH') uploaded.push(request.postData() ?? '')
  })
  await signIn(page)
  await newProject(page)
  await emptyEditor(page)
  await waiting
  await slowDown(page, 6)
  const [before, during, after] = ['// before the answer ', 'while it arrives and ', 'long after the answer']
  await typeFast(page, before)
  release()
  await typeFast(page, during + after)
  await expectText(page, before + during + after)
  await expect.poll(async () => (await savedProject(page)).id, SETTLES).toMatch(/^\d+$/)
  await expect.poll(() => uploaded.some((body) => body.includes(before + during + after)), { timeout: 20_000 }).toBe(true)
})

test('undo, redo, held delete, paste and automatic brackets keep up on a slow computer', async ({ page }) => {
  await openWorkspaceFromFrontPage(page)
  await newProject(page)
  await emptyEditor(page)
  await slowDown(page, 6)

  await typeFast(page, 'if (ready) { list[0] = "one" }')
  await expectText(page, 'if (ready) { list[0] = "one" }')

  // Holding a key repeats it without letting go.
  await atPace(page, Array.from({ length: 20 }, () => () => page.keyboard.down('Backspace')), 30)
  await page.keyboard.up('Backspace')
  await expectText(page, 'if (ready)')

  await shortcutFast(page, ['ControlOrMeta'], 'z', 12)
  await expectText(page, '')
  await shortcutFast(page, ['ControlOrMeta', 'Shift'], 'z', 12)
  await expectText(page, 'if (ready)')

  // Undo straight after typing must not bring the typed letters back.
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await typeFast(page, 'word')
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('ControlOrMeta+c')
  await page.keyboard.press('ArrowRight')
  let expected = 'word'
  for (let round = 0; round < 6; round += 1) {
    await typeFast(page, ', ')
    await page.keyboard.press('ControlOrMeta+v')
    expected += ', word'
  }
  await typeFast(page, ' more')
  await expectText(page, `${expected} more`)
})

test('Japanese, Korean and accented letters arrive whole on a slow computer', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium can drive an input method from a test.')
  await openWorkspaceFromFrontPage(page)
  await newProject(page)
  await emptyEditor(page)
  await slowDown(page, 6)
  const session = await page.context().newCDPSession(page)
  const compose = (text: string) => async () => { await session.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }) }
  const commit = (text: string) => async () => { await session.send('Input.insertText', { text }) }
  const letters = (text: string) => [...text].map((letter) => () => page.keyboard.type(letter))
  // The input method and the keyboard are separate channels, so each step waits for the one before.
  for (const step of [
    ...letters('// '),
    compose('k'), compose('か'), compose('かn'), compose('かん'), compose('かんj'), compose('かんじ'), compose('漢字'), commit('漢字'),
    ...letters(' ok '),
    compose('ㅎ'), compose('하'), compose('한'), commit('한'), compose('ㄱ'), compose('그'), compose('글'), commit('글'),
    ...letters(' H'),
    compose('˚'), commit('å'),
    ...letters('fa Dam'),
    compose('˜'), commit('ñ'),
    ...letters('a end'),
  ]) await step()
  await expectText(page, '// 漢字 ok 한글 Håfa Damña end')
})

test('every language keeps every letter on a slow computer', async ({ page }) => {
  await openWorkspaceFromFrontPage(page)
  await slowDown(page, 6)
  const files: Array<[label: string, file: string | null]> = [
    ['Ruby', null], ['JS', null], ['TS', null], ['Python', null], ['Java', null], ['Go', null], ['SQL', null],
    ['Web', 'index.html'], ['Web', 'style.css'], ['Web', 'script.js'],
  ]
  let open = ''
  for (const [label, file] of files) {
    await test.step(`${label} ${file ?? ''}`, async () => {
      if (label !== open) await newProject(page, label)
      open = label
      if (file) await page.locator('.file-tab-list').getByRole('button', { name: file }).click()
      await emptyEditor(page)
      await typeFast(page, 'quick brown fox jumps over 123')
      await expectText(page, 'quick brown fox jumps over 123')
    })
  }
})

test('the Rust Lab editor keeps every letter on a slow computer', async ({ page }) => {
  await page.goto('/labs/rust/')
  const text = () => page.evaluate(() => window.__HAFA_RUST_LAB__?.editor()?.getText())
  await expect.poll(text).toBeTruthy()
  await page.evaluate(() => window.__HAFA_RUST_LAB__!.setSource(''))
  await expect.poll(text).toBe('')
  await page.locator('.monaco-editor .view-lines').click()
  await slowDown(page, 6)
  const program = 'fn main() { println!("every letter of a long line, typed without a pause, still arrives"); }'
  await typeFast(page, program)
  await expect.poll(text, SETTLES).toBe(program)
})

test('the other text boxes keep every letter on a slow computer', async ({ page }) => {
  await page.goto('/?lang=python')
  await expect(page.getByRole('textbox', { name: /^Editor content/ })).toBeVisible()
  const asksForInput = await page.evaluate(() => typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === 'function')
  if (asksForInput) {
    await openEditor(page)
    expect(await page.evaluate(() => window.__HAFA_E2E_EDITOR__!.setValue('print("Hafa adai, " + input("Name: "))'))).toBe(true)
    await page.getByRole('button', { name: 'Run Python' }).click()
    const answer = page.getByRole('textbox', { name: 'Program input' })
    await expect(answer).toBeVisible({ timeout: 90_000 })
    await slowDown(page, 6)
    await answer.focus()
    await atPace(page, [...[...'Lina of the long name'].map((letter) => () => page.keyboard.type(letter)), () => page.keyboard.press('Enter')])
    await expect(page.locator('.terminal')).toContainText('Hafa adai, Lina of the long name')
  }
  await slowDown(page, 6)
  const title = page.getByLabel('Project name')
  await title.fill('')
  await title.focus()
  await typeFast(page, 'A name typed quickly')
  await expect(title).toHaveValue('A name typed quickly')
})

test('text from elsewhere still shows at once, also while the learner is typing', async ({ page }) => {
  // Long typing while signed in renders often enough to reach React's limit on nested updates.
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await signIn(page)
  await newProject(page)
  await emptyEditor(page)
  await typeFast(page, '// checkpoint')
  await expect.poll(async () => (await savedProject(page)).id).toMatch(/^\d+$/)
  await expect(page.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })
  await page.locator('.checkpoint-menu').getByText('History').click()
  await page.locator('.checkpoint-popover').getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Checkpoint saved to cloud.')).toBeVisible()
  const card = page.locator('.checkpoint-card').first()
  await expect(card).toBeVisible()
  await emptyEditor(page)
  await typeFast(page, '// newer work')
  await expect(page.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })

  // The server takes a while, and the learner goes back to typing before it answers.
  let release = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/checkpoints/*/restore', async (route) => { await released; return route.fallback() })
  if (!await card.isVisible()) await page.locator('.checkpoint-menu').getByText('History').click()
  await card.click()
  await page.getByRole('alertdialog', { name: 'Restore this checkpoint?' }).getByRole('button', { name: 'Restore checkpoint' }).click()
  await openEditor(page)
  await page.keyboard.press('ControlOrMeta+End')
  await slowDown(page, 6)
  // No two pieces are alike, so a letter missing anywhere after the restore shows.
  const later = Array.from({ length: 33 }, (_, index) => ` ${index + 101}`).join('')
  const typing = typeFast(page, later)
  release()
  await typing
  await expect.poll(() => editorText(page), SETTLES).toMatch(/^\/\/ checkpoint/)
  const text = (await editorText(page))!
  expect(text).not.toContain('newer work')
  await expectText(page, text)
  // Every letter after the restore is there, in order.
  expect(later.endsWith(text.slice('// checkpoint'.length))).toBe(true)
  expect(text.length).toBeGreaterThan('// checkpoint'.length + 10)
  // And a known ending, typed after the restore for certain, arrives exactly.
  await typeFast(page, ' and done')
  await expectText(page, `${text} and done`)
  await expect(page.getByText('Another tab saved first')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('every way of opening other text shows it in the editor', async ({ page }) => {
  await openWorkspaceFromFrontPage(page)
  const expectShown = async (part: string) => {
    await expect.poll(() => editorText(page)).toContain(part)
    await expectText(page, (await editorText(page))!)
  }
  const files = page.locator('.file-tab-list')
  await newProject(page, 'TS')
  await expectShown('greeting(learner, lessons)')
  await emptyEditor(page)
  await typeFast(page, '// my work')

  await test.step('another file', async () => {
    await files.getByRole('button', { name: 'greeting.ts' }).click()
    await expectShown('export function greeting')
  })
  await test.step('a new file', async () => {
    await page.getByRole('button', { name: 'Create file', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Create file' })
    await dialog.getByRole('textbox').first().fill('extra.ts')
    await dialog.getByRole('button', { name: 'Create file' }).click()
    await expect(files.locator('.active')).toContainText('extra.ts')
    await expectShown('')
    await files.getByRole('button', { name: 'main.ts' }).click()
    await expectShown('// my work')
  })
  await test.step('a checkpoint kept in this browser', async () => {
    await page.locator('.checkpoint-menu').getByText('History').click()
    await page.locator('.checkpoint-popover').getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('.checkpoint-card').first()).toBeVisible()
    await openEditor(page)
    await page.keyboard.press('ControlOrMeta+End')
    await typeFast(page, ' and a mistake')
    await expectText(page, '// my work and a mistake')
    if (!await page.locator('.checkpoint-card').first().isVisible()) await page.locator('.checkpoint-menu').getByText('History').click()
    await page.locator('.checkpoint-card').first().click()
    await page.getByRole('alertdialog', { name: 'Restore this checkpoint?' }).getByRole('button', { name: 'Restore checkpoint' }).click()
    await expectText(page, '// my work')
  })
  await test.step('an imported project', async () => {
    const project = await savedProject(page)
    const imported = { ...project, title: 'Imported', files: project.files.map((file) => ({ ...file, content: `// imported ${file.path}` })) }
    await page.locator('input[type=file][accept="application/json,.json"]').first().setInputFiles({ name: 'project.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(imported)) })
    await expectText(page, '// imported main.ts')
  })
  await test.step('another project', async () => {
    await page.locator('.project-list:visible .project-card').filter({ hasNot: page.getByText('Imported', { exact: true }) }).first().click()
    await expectText(page, '// my work')
  })
  await test.step('a guide example', async () => {
    await page.getByRole('navigation', { name: 'Learning tools' }).getByRole('button', { name: /guide/i }).click()
    await page.getByRole('button', { name: 'Try example' }).first().click()
    await expect.poll(() => editorText(page)).not.toBe('// my work')
    await expectText(page, (await editorText(page))!)
  })
  await test.step('a practice challenge', async () => {
    const before = await editorText(page)
    await page.getByRole('navigation', { name: 'Learning tools' }).getByRole('button', { name: /Practice/ }).click()
    await page.getByRole('button', { name: 'Start challenge' }).first().click()
    await expect.poll(() => editorText(page)).not.toBe(before)
    await expectText(page, (await editorText(page))!)
  })
  await test.step('a lesson link, reopened and started over', async () => {
    const url = new URL(buildStarterLink({ title: 'Lesson', kind: 'python', files: [{ path: 'main.py', content: '# lesson code' }], starterKey: 'qa:typed-letters', returnUrl: 'https://learn.codeschoolofguam.com/lessons/1', returnLabel: 'Lesson' }).url)
    const lesson = `/${url.search}${url.hash}`
    await page.goto(lesson)
    await expectText(page, '# lesson code')
    await emptyEditor(page)
    await typeFast(page, '# my answer')
    await expectText(page, '# my answer')
    await page.goto('/')
    await page.goto(lesson)
    await expectText(page, '# my answer')
    await page.getByRole('button', { name: 'Start over' }).click()
    await expectText(page, '# lesson code')
  })
})

test('the last edit is there again after closing, going back or reloading straight away', async ({ page: first, context }) => {
  let page = first
  await page.goto('/labs/rust/')
  await openWorkspaceFromFrontPage(page)
  await newProject(page)
  const leave = {
    back: async () => { await page.goBack(); await page.goto('/') },
    reload: async () => { await page.reload() },
    close: async () => {
      await page.close({ runBeforeUnload: true })
      page = await context.newPage()
      await page.goto('/')
    },
  }
  for (const [round, way] of (['back', 'reload', 'close', 'back', 'reload', 'close'] as const).entries()) {
    await test.step(`${way} ${round}`, async () => {
      await emptyEditor(page)
      await slowDown(page, 6)
      // The keys arrive together, so the page still has work to do when it is left.
      await atPace(page, [...`// round ${round} abc`].map((letter) => () => page.keyboard.type(letter)), 0)
      await atPace(page, [() => page.keyboard.press('Backspace'), () => page.keyboard.press('Backspace')], 0)
      await leave[way]()
      await expectText(page, `// round ${round} a`)
    })
  }
})
