import { expect, test, type BrowserContext, type Page } from '@playwright/test'

/**
 * One classroom computer, two students, two tabs. Runs against the production build with a stand-in for
 * Clerk that hands out Rails' test-only tokens and, like Clerk, tells other open tabs about a change.
 */
const CLERK_HOST = 'hafa-e2e.clerk.accounts.dev'
const FIRST = '91002'
const SECOND = '91003'

const STUB_CLERK_SCRIPT = `(() => {
  const KEY = 'e2e-stub-clerk-persona'
  const listeners = new Set()
  const resources = () => {
    const persona = localStorage.getItem(KEY)
    const user = persona ? { id: 'user_e2e_' + persona, firstName: 'Test', lastName: 'Student', fullName: 'Test Student', primaryEmailAddress: { emailAddress: persona + '@example.test' }, emailAddresses: [] } : null
    const session = persona ? { id: 'sess_e2e_' + persona, status: 'active', user, lastActiveToken: { jwt: { claims: { sub: 'user_e2e_' + persona, sid: 'sess_e2e_' + persona } } }, getToken: async () => 'test_token_' + persona } : null
    const sessions = session ? [session] : []
    return { client: { sessions, signedInSessions: sessions, activeSessions: sessions, lastActiveSessionId: session ? session.id : null }, session, user, organization: null }
  }
  const update = () => {
    const next = resources()
    Object.assign(window.Clerk, next)
    listeners.forEach((listener) => listener(next))
  }
  const become = (persona) => {
    if (persona) localStorage.setItem(KEY, persona)
    else localStorage.removeItem(KEY)
    document.cookie = '__client_uat=' + (persona ? Math.floor(Date.now() / 1000) : 0) + '; path=/'
    update()
  }
  window.addEventListener('storage', (event) => { if (event.key === KEY) update() })
  window.Clerk = {
    loaded: false,
    status: 'loading',
    version: '5.0.0-hafa-e2e-stub',
    ...resources(),
    async load() { this.loaded = true; this.status = 'ready' },
    on(event, handler, options) { if (event === 'status' && options && options.notify) handler(this.status) },
    off() {},
    addListener(listener) {
      listeners.add(listener)
      listener(resources())
      return () => listeners.delete(listener)
    },
    openSignIn() { become('${FIRST}') },
    openSignUp() {},
    mountUserButton(node) {
      node.innerHTML = '<button type="button">Sign out</button><button type="button">Switch student</button>'
      node.children[0].onclick = () => become(null)
      node.children[1].onclick = () => become('${SECOND}')
    },
    unmountUserButton(node) { node.innerHTML = '' },
    __unstable__updateProps() {},
  }
})()`

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })
test.setTimeout(60_000)

const editor = (page: Page) => page.locator('.editor-panel .monaco-editor .view-lines')
const projects = (page: Page) => page.locator('.sidebar-content')
const account = (page: Page, name: string) => page.locator('.app-bar').getByRole('button', { name, exact: true })
const stored = (page: Page) => page.evaluate(() => localStorage.getItem('hafa-code-projects-v2') ?? '')

async function serveClerk(context: BrowserContext) {
  await context.route(`https://${CLERK_HOST}/**`, (route) => route.fulfill(route.request().url().includes('/npm/@clerk/clerk-js@')
    ? { status: 200, contentType: 'application/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body: STUB_CLERK_SCRIPT }
    : { status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' }))
}

async function open(page: Page, address = '/?lang=python') {
  await page.goto(address)
  await editor(page).waitFor()
}

async function type(page: Page, value: string) {
  await page.bringToFront()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.type(value)
  await expect(editor(page)).toContainText(value)
}

/** The first student signs in on a new page and makes one project of their own, saved to their account. */
async function firstStudent(context: BrowserContext, title: string) {
  const page = await context.newPage()
  await context.addCookies([{ name: '__client_uat', value: String(Math.floor(Date.now() / 1000)), url: test.info().project.use.baseURL! }])
  await page.addInitScript((persona) => {
    if (!sessionStorage.getItem('signed-in-once')) localStorage.setItem('e2e-stub-clerk-persona', persona)
    sessionStorage.setItem('signed-in-once', '1')
  }, FIRST)
  await open(page, '/')
  await expect(account(page, 'Sign out')).toBeVisible()
  await projects(page).getByRole('button', { name: 'JS', exact: true }).click()
  await page.getByLabel('Project name').fill(title)
  await type(page, '// private to the first student')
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
    const student = await firstStudent(context, title)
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

    await student.bringToFront()
    await account(student, 'Sign out').click()
    await expect(account(student, 'Sign in')).toBeVisible()
    await student.close()
    await expectNoTrace(guest, title)
    await type(guest, '# the next student')
    await expectNoTrace(guest, title)
    // As before this change: the open tab's save leaves nothing of the first student's cloud work here.
    expect(await stored(guest)).not.toContain('private to the first student')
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
    expect(await stored(guest)).not.toContain('private to the first student')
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
  await first.bringToFront()
  await account(first, 'Sign out').click()
  await expect(account(second, 'Sign in')).toBeVisible()
  // The next person types in the tab that never signed in. Both others let the project go.
  await type(guest, '# the next student')
  await expectNoTrace(first, title)
  await expectNoTrace(second, title)
  await projects(second).getByRole('button', { name: 'Ruby', exact: true }).click()
  await type(second, '# typed in the second tab')
  await expect(projects(guest)).toContainText('Ruby')
  for (const page of [guest, first, second]) await expectNoTrace(page, title)
  expect(await stored(guest)).not.toContain('private to the first student')
})

test('when a student comes back in another tab, one they left signed out does not take their newer text', async ({ context, page: guest }) => {
  const title = `First student ${Date.now()}`
  await serveClerk(context)
  const student = await firstStudent(context, title)
  await account(student, 'Sign out').click()
  await expect(account(student, 'Sign in')).toBeVisible()
  // As before this change, signing out leaves the project here, and a tab opened now shows it as it was.
  await open(guest, '/')
  await projects(guest).getByRole('button', { name: new RegExp(title) }).click()
  await expect(editor(guest)).toContainText('private to the first student')

  await student.bringToFront()
  await account(student, 'Sign in').click()
  await expect(account(student, 'Sign out')).toBeVisible()
  await expect(projects(student)).toContainText(title)
  await projects(student).getByRole('button', { name: new RegExp(title) }).click()
  await type(student, '// newer private text')
  await expect.poll(() => stored(guest)).toContain('newer private text')
  await guest.bringToFront()
  await guest.waitForTimeout(500)
  await expect(editor(guest)).not.toContainText('newer private text')
  await projects(guest).getByRole('button', { name: 'Ruby', exact: true }).click()
  await type(guest, '# typed by a guest')
  await projects(guest).getByRole('button', { name: new RegExp(title) }).click()
  await expect(editor(guest)).toContainText('private to the first student')
  await expect(editor(guest)).not.toContainText('newer private text')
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

for (const both of [false, true]) {
  test(`a project left after sign-out keeps ${both ? 'both texts when both tabs type in it' : 'an edit from another tab'} while sign-in is checked, which then fails`, async ({ context, page: a }) => {
    const title = `First student ${Date.now()}`
    await serveClerk(context)
    const student = await firstStudent(context, title)
    await account(student, 'Sign out').click()
    await expect(account(student, 'Sign in')).toBeVisible()
    await student.close()
    await open(a, '/')
    await projects(a).getByRole('button', { name: new RegExp(title) }).click()

    // This browser was signed in before, and the sign-in code takes a while.
    await context.addCookies([{ name: '__client_uat', value: String(Math.floor(Date.now() / 1000)), url: test.info().project.use.baseURL! }])
    let fail = () => {}
    const failed = new Promise<void>((resolve) => { fail = resolve })
    await context.route('**/assets/ClerkBridge-*.js', async (route) => { await failed; await route.abort() })
    const b = await context.newPage()
    await b.goto('/', { waitUntil: 'commit' })
    await editor(b).waitFor()
    await projects(b).getByRole('button', { name: new RegExp(title) }).click()
    await expect(b.getByText('Checking your account').first()).toBeVisible()
    await type(a, '// typed in the first tab')
    if (both) {
      await type(b, '// typed in the second tab')
      await expect(b.getByText('Autosaved locally').first()).toBeVisible()
      expect(await stored(b)).toContain('typed in the second tab')
      await expect(b.getByLabel('Project name')).toHaveValue(`${title} Conflict Copy`)
    }
    await b.waitForTimeout(500)
    const settled = await stored(a)
    fail()
    await expect(b.getByText('Checking your account')).toHaveCount(0)
    await b.waitForTimeout(1_500)
    expect(await stored(a)).toBe(settled)
    expect(settled).toContain('typed in the first tab')
    // Neither shows what was typed in the other one.
    await expect(editor(b)).not.toContainText('typed in the first tab')
    // Other tests leave Conflict Copies in the same account.
    await expect(projects(a)).not.toContainText(`${title} Conflict Copy`)
    await b.close()
    await a.reload()
    await projects(a).getByRole('button', { name: new RegExp(`${title}(?! Conflict)`) }).click()
    await expect(editor(a)).toContainText('typed in the first tab')
    if (!both) return
    await projects(a).getByRole('button', { name: new RegExp(`${title} Conflict Copy`) }).click()
    await expect(editor(a)).toContainText('typed in the second tab')
  })
}

/** The first student signs out in their tab, and the project stays there. A second signed-out tab shows it too. */
async function leftAfterSignOut(context: BrowserContext, title: string, edit: (page: Page) => Promise<void>) {
  await serveClerk(context)
  const a = await firstStudent(context, title)
  await projects(a).getByRole('button', { name: 'Ruby', exact: true }).click()
  await type(a, '# another project')
  await account(a, 'Sign out').click()
  await expect(account(a, 'Sign in')).toBeVisible()
  await projects(a).getByRole('button', { name: new RegExp(title) }).click()
  await editor(a).click()
  await a.keyboard.press('ControlOrMeta+End')
  await edit(a)
  const b = await context.newPage()
  await open(b, '/')
  await projects(b).getByRole('button', { name: new RegExp(title) }).click()
  return { a, b }
}

test('a letter deleted in one signed-out tab and typed again in another stays, and then nothing more is saved', async ({ context }) => {
  const title = `First student ${Date.now()}`
  const { a, b } = await leftAfterSignOut(context, title, (page) => page.keyboard.press('Backspace'))
  await expect(editor(b)).toHaveText('// private to the first studen')
  await editor(b).click()
  await b.keyboard.press('ControlOrMeta+End')
  await b.keyboard.type('t')
  await b.waitForTimeout(1_500)
  const settled = await stored(b)
  await b.waitForTimeout(3_000)
  expect(await stored(b)).toBe(settled)
  // The account also holds projects from the other tests in this run.
  const saved = (JSON.parse(settled) as { projects: Array<{ title: string; files: Array<{ content: string }> }> }).projects.filter((project) => project.title.startsWith(title))
  expect(saved.map(({ files }) => files[0].content).sort()).toEqual(['// private to the first studen', '// private to the first student'])
  await b.close()
  await a.waitForTimeout(1_500)
  expect(await stored(a)).toBe(settled)
})

test('a left-over project deleted in one signed-out tab stays deleted, and its owner still has it', async ({ context }) => {
  const title = `First student ${Date.now()}`
  const { a, b } = await leftAfterSignOut(context, title, (page) => page.keyboard.type(' and more'))
  await expect(editor(b)).toContainText('and more')
  await b.getByRole('button', { name: 'More project actions' }).click()
  await b.getByRole('button', { name: 'Delete' }).click()
  await b.getByRole('alertdialog').getByRole('button', { name: 'Delete project' }).click()
  await expect(projects(a)).not.toContainText(title)
  await b.waitForTimeout(2_500)
  expect(await stored(b)).not.toContain(title)
  await b.reload()
  await expect(account(b, 'Sign in')).toBeVisible()
  await expect(projects(b)).not.toContainText(title)

  await account(b, 'Sign in').click()
  await expect(account(b, 'Sign out')).toBeVisible()
  await projects(b).getByRole('button', { name: new RegExp(title) }).click()
  await expect(editor(b)).toContainText('private to the first student')
  await expect.poll(() => stored(b)).toContain(title)
  await b.reload()
  await expect(projects(b)).toContainText(title)
})
