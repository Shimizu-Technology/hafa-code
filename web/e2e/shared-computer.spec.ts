import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { FIRST, SECOND, account, editor, haveSession, inAccount, nextToSignIn, open, openProject, projects, serveClerk, type } from './clerk-stub'

/** One classroom computer, two students, two tabs. Runs against the production build with a stand-in for Clerk. */
test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })
test.setTimeout(60_000)

const PRIVATE = '// private to the first student'
const stored = (page: Page) => page.evaluate(() => localStorage.getItem('hafa-code-projects-v2') ?? '')
/** Every list and note in this browser. */
const anywhere = (page: Page) => page.evaluate(() => Object.values({ ...localStorage }).join())
const question = (page: Page) => page.getByRole('dialog', { name: /^(Is this project|Are these projects) yours\?$/ })

/** The first student signs in on a new page and makes one project of their own, saved to their account. */
async function firstStudent(context: BrowserContext, title: string, { asked = false } = {}) {
  const page = await context.newPage()
  await haveSession(context, page)
  await open(page, '/')
  await expect(account(page, 'Sign out')).toBeVisible()
  if (asked) await question(page).getByRole('button', { name: 'Leave it here' }).click()
  await expect(question(page)).toHaveCount(0)
  await projects(page).getByRole('button', { name: 'JS', exact: true }).click()
  await page.getByLabel('Project name').fill(title)
  await type(page, PRIVATE)
  await expect.poll(() => inAccount(page, FIRST, title), { timeout: 15_000 }).toEqual([`${title}: ${PRIVATE}`])
  await expect(page.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })
  return page
}

/** Nothing of the first student's shows in this tab. */
async function expectNoTrace(page: Page, title: string) {
  await expect(projects(page)).not.toContainText(title)
  await expect(editor(page)).not.toContainText('private to the first student')
}

for (const guestLast of [true, false]) {
  test(`a signed-out tab never shows a signed-in student's work, ${guestLast ? 'signed-out' : 'signed-in'} tab saving last`, async ({ context, page: guest }) => {
    const title = `First student ${Date.now()}`
    await serveClerk(context)
    await open(guest)
    await type(guest, '# nobody signed in')
    const student = await firstStudent(context, title, { asked: true })
    await expectNoTrace(guest, title)

    if (guestLast) {
      await type(student, '// private to the first student, last')
      await type(guest, '# typed after')
    } else {
      await type(guest, '# typed before')
      await type(student, '// private to the first student, last')
      await expect(student.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })
    }
    await expectNoTrace(guest, title)

    // Everything has been sent when they leave.
    await expect.poll(() => inAccount(student, FIRST, title), { timeout: 15_000 }).toEqual([`${title}: ${PRIVATE}, last`])
    await student.bringToFront()
    await expect(student.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })
    await account(student, 'Sign out').click()
    await expect(account(student, 'Sign in')).toBeVisible()
    await student.close()
    await expectNoTrace(guest, title)
    await type(guest, '# the next student')
    await expectNoTrace(guest, title)
    expect(await anywhere(guest)).not.toContain('private to the first student')
    const next = await context.newPage()
    await open(next, '/')
    await expectNoTrace(next, title)
  })

  test(`when another student takes over in one tab, ${guestLast ? 'the other' : 'that'} tab saving last, neither shows the first one's work`, async ({ context, page: guest }) => {
    const title = `First student ${Date.now()}`
    await serveClerk(context)
    await open(guest)
    const student = await firstStudent(context, title)
    const classmates = student.waitForResponse((response) => response.url().includes('/api/v1/projects?') && response.request().method() === 'GET')
    await account(student, 'Switch student').click()
    await classmates
    await expect(projects(student)).not.toContainText(title)

    const own = () => type(student, '# second student')
    const other = () => type(guest, '# nobody signed in')
    await projects(student).getByRole('button', { name: 'Python', exact: true }).click()
    if (guestLast) { await own(); await other() } else { await other(); await own() }
    await expectNoTrace(guest, title)
    await expectNoTrace(student, title)
    expect(await anywhere(guest)).not.toContain('private to the first student')
    await student.reload()
    await expect(account(student, 'Sign out')).toBeVisible()
    await expectNoTrace(student, title)
  })
}

test('two tabs signed in as one student both leave the account, and neither brings its work back', async ({ context, page: guest }) => {
  const title = `First student ${Date.now()}`
  await serveClerk(context)
  await open(guest)
  const first = await firstStudent(context, title)
  const second = await context.newPage()
  await open(second, '/')
  await expect(account(second, 'Sign out')).toBeVisible()
  await expect(projects(second)).toContainText(title)
  // A prompt about the project is open in the other tab.
  await openProject(second, title)
  await second.getByRole('button', { name: 'More project actions' }).click()
  await second.getByRole('button', { name: 'Delete' }).click()
  await expect(second.getByRole('alertdialog')).toBeVisible()
  await first.bringToFront()
  await account(first, 'Sign out').click()
  await expect(account(second, 'Sign in')).toBeVisible()
  await expect(second.getByRole('alertdialog')).toHaveCount(0)
  // The next person types in the tab that never signed in. Both others let the project go.
  await type(guest, '# the next student')
  await expectNoTrace(first, title)
  await expectNoTrace(second, title)
  await projects(second).getByRole('button', { name: 'Ruby', exact: true }).click()
  await type(second, '# typed in the second tab')
  await expect(projects(guest)).toContainText('Ruby')
  for (const page of [guest, first, second]) await expectNoTrace(page, title)
  expect(await anywhere(guest)).not.toContain('private to the first student')
})

test('two students one after the other: unsent work waits for its owner, and nobody else sees or changes it', async ({ context }) => {
  const title = `First student ${Date.now()}`
  await serveClerk(context)
  const page = await firstStudent(context, title)
  // The network drops just before the first student leaves.
  await context.route(/\/api\/v1\/projects/, (route) => route.abort())
  await type(page, '// typed just before leaving')
  await account(page, 'Sign out').click()
  await expect(page.getByText("You're signed out. 1 project has changes that are only on this computer. Sign in here to send it to your account.")).toBeVisible()
  await expectNoTrace(page, title)
  await expect(editor(page)).not.toContainText('typed just before leaving')
  await context.unroute(/\/api\/v1\/projects/)

  await nextToSignIn(page, SECOND)
  await account(page, 'Sign in').click()
  await expect(account(page, 'Sign out')).toBeVisible()
  await expect(question(page)).toHaveCount(0)
  await expectNoTrace(page, title)
  await projects(page).getByRole('button', { name: 'JS', exact: true }).click()
  await page.getByLabel('Project name').fill(`${title}, the second one's`)
  await type(page, '// by the second student')
  await expect.poll(() => inAccount(page, SECOND, title), { timeout: 15_000 }).toEqual([`${title}, the second one's: // by the second student`])
  // The server has it a moment before the page hears so.
  await expect(page.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })
  await account(page, 'Sign out').click()
  await expect(page.getByText("You're signed out. Your projects are in your account.")).toBeVisible()
  // Someone types without signing in, too.
  await type(page, '# by nobody')

  await nextToSignIn(page, FIRST)
  await account(page, 'Sign in').click()
  await question(page).getByRole('button', { name: 'Leave it here' }).click()
  await expect(projects(page)).not.toContainText("the second one's")
  await openProject(page, title)
  await expect(editor(page)).toContainText('typed just before leaving')
  await expect.poll(() => inAccount(page, FIRST, title), { timeout: 15_000 }).toEqual([`${title}: // typed just before leaving`])
  expect(await inAccount(page, SECOND, title)).toEqual([`${title}, the second one's: // by the second student`])
})

for (const late of ['GET', 'PATCH']) test(`${late === 'GET' ? 'a list' : 'a save'} answered after another student took over reaches neither their screen nor their account`, async ({ context }) => {
  const title = `First student ${Date.now()}`
  await serveClerk(context)
  const page = await firstStudent(context, title)
  // It is on its way when the second student takes over.
  let release = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  const asked: string[] = []
  await context.route(/\/api\/v1\/projects/, async (route) => {
    const request = route.request()
    if (!request.headers().authorization?.endsWith(FIRST)) return route.continue()
    asked.push(request.method())
    const response = await route.fetch()
    await released
    return route.fulfill({ response })
  })
  if (late === 'GET') {
    await page.reload()
    await editor(page).waitFor()
  } else await type(page, `${PRIVATE}, and on`)
  await expect.poll(() => asked, { timeout: 15_000 }).toContain(late)
  await account(page, 'Switch student').click()
  await expect(projects(page)).not.toContainText(title)
  // Until their own list is here, nobody is signed in, and a project made then is not theirs yet.
  await expect(page.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })
  await projects(page).getByRole('button', { name: 'Python', exact: true }).click()
  await page.getByLabel('Project name').fill(`${title}, the second one's`)
  await type(page, '# by the second student')
  release()
  await expect.poll(() => inAccount(page, SECOND, title), { timeout: 15_000 }).toEqual([`${title}, the second one's: # by the second student`])
  await page.waitForTimeout(1_000)
  await expect(projects(page).getByRole('button', { name: new RegExp(`${title}(?!, the second)`) })).toHaveCount(0)
  expect(await inAccount(page, FIRST, title)).toEqual([`${title}: ${PRIVATE}${late === 'GET' ? '' : ', and on'}`])
  // The account has all of it, so nothing of the first student's stays on this computer.
  await expect.poll(() => page.evaluate(() => JSON.stringify(localStorage))).not.toContain('private to the first student')
})

test('a tab that cannot reach sign-in closes the work of a student who signs out in another', async ({ context }) => {
  const title = `First student ${Date.now()}`
  const setOutage = await serveClerk(context)
  const page = await firstStudent(context, title)
  await setOutage(page, 'script')
  const cutOff = await context.newPage()
  await open(cutOff, '/')
  await openProject(cutOff, title)
  await expect(editor(cutOff)).toContainText('private to the first student')
  await account(page, 'Sign out').click()
  await expectNoTrace(cutOff, title)
  await type(cutOff, '# by the next one here')
  await expect.poll(() => stored(cutOff)).toContain('by the next one here')
  expect(await cutOff.evaluate(() => Object.entries(localStorage).filter(([key]) => /:\d+$/.test(key)).join())).not.toContain('by the next one here')
})

test('what a closed tab could not send is kept when the student goes on in another', async ({ context }) => {
  const title = `First student ${Date.now()}`
  await serveClerk(context)
  const page = await firstStudent(context, title)
  const other = await context.newPage()
  await open(other, '/')
  await openProject(other, title)
  await expect(other.getByText('Saved to cloud + local backup')).toBeVisible({ timeout: 15_000 })
  await page.route(/\/api\/v1\/projects/, (route) => route.request().method() === 'GET' ? route.continue() : route.abort())
  await type(page, '// typed in the closed tab')
  await page.close({ runBeforeUnload: false })
  await type(other, '// typed in the other tab')
  // The browser may still have sent the first text when the tab closed. Then that one is there twice.
  const kept = async () => (await inAccount(other, FIRST, title)).join()
  await expect.poll(kept, { timeout: 20_000 }).toContain('typed in the other tab')
  await expect.poll(kept, { timeout: 20_000 }).toContain('typed in the closed tab')
})

test('work made without signing in goes into an account only after a yes, and only what was picked', async ({ context, page }) => {
  const stamp = Date.now()
  await serveClerk(context)
  await open(page)
  for (const name of ['Mine', 'Not mine']) {
    await projects(page).getByRole('button', { name: 'Python', exact: true }).click()
    await page.getByLabel('Project name').fill(`${name} ${stamp}`)
    await type(page, `# ${name}`)
  }
  await account(page, 'Sign in').click()
  await expect(question(page)).toBeVisible()
  await expect(question(page).getByRole('button', { name: 'Add to my account' })).toBeDisabled()
  await question(page).getByRole('checkbox', { name: new RegExp(`^Mine ${stamp}`) }).check()
  await question(page).getByRole('button', { name: 'Add to my account' }).click()
  await expect(page.getByLabel('Project name')).toHaveValue(`Mine ${stamp}`)
  await expect.poll(() => inAccount(page, FIRST, `Mine ${stamp}`), { timeout: 15_000 }).toEqual([`Mine ${stamp}: # Mine`])
  expect(await inAccount(page, FIRST, `Not mine ${stamp}`)).toEqual([])

  await page.reload()
  await expect(account(page, 'Sign out')).toBeVisible()
  await expect(projects(page)).toContainText(`Mine ${stamp}`)
  await expect(question(page)).toHaveCount(0)
  await account(page, 'Sign out').click()
  await expect(projects(page)).toContainText(`Not mine ${stamp}`)
  await expect(projects(page).getByRole('button', { name: new RegExp(`^Mine ${stamp}`) })).toHaveCount(0)
  await nextToSignIn(page, SECOND)
  await account(page, 'Sign in').click()
  await expect(question(page)).toContainText(`Not mine ${stamp}`)
  // Closing it is a no.
  await page.keyboard.press('Escape')
  await expect(question(page)).toHaveCount(0)
  expect(await stored(page)).toContain(`Not mine ${stamp}`)
  expect(await inAccount(page, SECOND, `Not mine ${stamp}`)).toEqual([])
})


test('a backup restored before signing in and again after it adds the account\'s projects, and nothing twice', async ({ context, page }) => {
  const stamp = Date.now()
  await serveClerk(context)
  const student = await firstStudent(context, `In account ${stamp}`)
  const [mine] = await student.evaluate((id) => JSON.parse(localStorage.getItem(`hafa-code-projects-v2:${id}`)!).projects.filter((project: { title: string }) => project.title.startsWith('In account')), FIRST)
  await account(student, 'Sign out').click()
  await expect(account(student, 'Sign in')).toBeVisible()
  await student.close()

  // Written by an older version of the site: the student's own work, a classmate's, and work without an account.
  const local = { ...mine, id: crypto.randomUUID(), title: `Local ${stamp}`, owner: null, lockVersion: null }
  const mate = { ...mine, id: '999999', title: `Classmate ${stamp}`, organizationId: '92001', visibility: 'organization', owner: { id: Number(SECOND), fullName: 'Someone' } }
  const checkpoints = { [local.id]: [{ id: 'kept', title: 'Before lunch', createdAt: '2026-12-01T00:00:00.000Z', snapshot: { title: local.title, kind: local.kind, entryPath: local.entryPath, files: local.files } }] }
  const buffer = Buffer.from(JSON.stringify({ format: 'hafa-code-workspace', version: 1, data: { library: { activeProjectId: mine.id, projects: [mine, mate, local] }, checkpoints, practiceProgress: { completedChallengeIds: ['ruby-loops'], projectChallenges: {} } } }))
  const restore = async () => {
    await page.getByRole('button', { name: 'More project actions' }).click()
    await page.getByRole('button', { name: 'Workspace backup', exact: true }).click()
    await page.getByRole('dialog', { name: 'Move or protect your work' }).locator('input[type=file]').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer })
  }
  await open(page)
  await restore()
  await expect(page.getByText('2 projects belong to an account. Sign in and restore this file again to add them.')).toBeVisible()
  await expect(projects(page)).toContainText(`Local ${stamp}`)
  await expect(projects(page)).not.toContainText(/In account|Classmate/)

  await account(page, 'Sign in').click()
  await question(page).getByRole('checkbox', { name: new RegExp(`^Local ${stamp}`) }).check()
  await question(page).getByRole('button', { name: 'Add to my account' }).click()
  await expect.poll(() => inAccount(page, FIRST, `Local ${stamp}`), { timeout: 15_000 }).toHaveLength(1)
  await restore()
  await expect(page.getByText('1 belonged to someone else and stayed out.')).toBeVisible()
  await expect(projects(page)).toContainText(`In account ${stamp}`)
  await expect(projects(page).getByRole('button', { name: new RegExp(`^Local ${stamp}`) })).toHaveCount(1, { timeout: 15_000 })
  await page.waitForTimeout(3_000)
  await expect(projects(page).getByRole('button', { name: new RegExp(`^Local ${stamp}`) })).toHaveCount(1)
  await expect(projects(page)).not.toContainText('Classmate')
  expect(await inAccount(page, FIRST, `Local ${stamp}`)).toHaveLength(1)
  expect(await inAccount(page, FIRST, `In account ${stamp}`)).toHaveLength(1)
  const kept = await anywhere(page)
  expect(kept.split('"id":"kept"').length - 1).toBeGreaterThan(0)
  expect(kept).toContain('ruby-loops')
})
for (const closes of [true, false]) {
  test(`a tab that is still checking sign-in keeps what is typed in another one, which ${closes ? 'closes at once' : 'stays open'}`, async ({ context, page: a }) => {
    await serveClerk(context)
    await open(a)
    await type(a, '# before')
    // This browser was signed in before, and the sign-in code never arrives.
    await context.addCookies([{ name: '__client_uat', value: String(Math.floor(Date.now() / 1000)), url: test.info().project.use.baseURL! }])
    await context.route('**/assets/ClerkBridge-*.js', () => {})
    const b = await context.newPage()
    await open(b, '/')
    await expect(b.getByText('Checking your account').first()).toBeVisible()
    await type(a, '# typed while the other tab checks')
    if (closes) {
      await a.waitForTimeout(800)
      await a.close({ runBeforeUnload: false })
      await b.waitForTimeout(1_500)
    } else {
      await a.waitForTimeout(300)
      const settled = await stored(a)
      const saves = await b.evaluate(() => new Promise<number>((resolve) => {
        let count = 0
        window.addEventListener('storage', ({ key }) => { if (key === 'hafa-code-projects-v2') count += 1 })
        window.setTimeout(() => resolve(count), 4_000)
      }))
      expect(saves).toBe(0)
      expect(await stored(a)).toBe(settled)
    }
    await expect(b.getByText('Checking your account').first()).toBeVisible()
    expect(await stored(b)).toContain('# typed while the other tab checks')
    await expect(editor(b)).toContainText('# typed while the other tab checks')
    await b.reload()
    await expect(editor(b)).toContainText('# typed while the other tab checks')
  })
}
