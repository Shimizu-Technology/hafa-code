import { expect, test, type BrowserContext, type Page } from '@playwright/test'

/**
 * A stand-in for Clerk in the production build. It hands out Rails' test-only tokens and, like Clerk, tells
 * other open tabs about a change. With its server out of reach it says what Clerk was seen to say then:
 * nobody is signed in, status `degraded`, although the session is alive.
 */
const CLERK_HOST = 'hafa-e2e.clerk.accounts.dev'
export const FIRST = '91002'
export const SECOND = '91003'

const STUB_CLERK_SCRIPT = `(() => {
  const KEY = 'e2e-stub-clerk-persona'
  const listeners = new Set()
  const statusHandlers = new Set()
  const cutOff = () => Boolean(localStorage.getItem('e2e-stub-clerk-cut-off'))
  const resources = () => {
    const persona = cutOff() ? null : localStorage.getItem(KEY)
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
    async load() {
      this.loaded = true
      this.status = cutOff() ? 'degraded' : 'ready'
      if (cutOff()) document.cookie = '__client_uat=0; path=/'
      statusHandlers.forEach((handler) => handler(this.status))
    },
    on(event, handler, options) {
      if (event !== 'status') return
      statusHandlers.add(handler)
      if (options && options.notify) handler(this.status)
    },
    off(event, handler) { statusHandlers.delete(handler) },
    addListener(listener) {
      listeners.add(listener)
      listener(resources())
      return () => listeners.delete(listener)
    },
    openSignIn() { become(localStorage.getItem('e2e-stub-clerk-next') || '${FIRST}') },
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

/** `script`: Clerk's own script can't load. `server`: it loads and gets no answer. */
export type ClerkOutage = 'script' | 'server'

/** Serves the stand-in. The returned switch cuts sign-in off, or brings it back with null. */
export async function serveClerk(context: BrowserContext) {
  let outage: ClerkOutage | null = null
  await context.route(`https://${CLERK_HOST}/**`, (route) => outage === 'script'
    ? route.abort()
    : route.fulfill(route.request().url().includes('/npm/@clerk/clerk-js@')
      ? { status: 200, contentType: 'application/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body: STUB_CLERK_SCRIPT }
      : { status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' }))
  return async (page: Page, next: ClerkOutage | null) => {
    outage = next
    await page.evaluate((cut) => {
      if (cut) localStorage.setItem('e2e-stub-clerk-cut-off', '1')
      else localStorage.removeItem('e2e-stub-clerk-cut-off')
    }, next === 'server')
  }
}

/** This browser has a session of this student. */
export async function haveSession(context: BrowserContext, page: Page, persona = FIRST) {
  await context.addCookies([{ name: '__client_uat', value: String(Math.floor(Date.now() / 1000)), url: test.info().project.use.baseURL! }])
  await page.addInitScript((who) => {
    if (!sessionStorage.getItem('signed-in-once')) localStorage.setItem('e2e-stub-clerk-persona', who)
    sessionStorage.setItem('signed-in-once', '1')
  }, persona)
}

/** Who signs in when Sign in is pressed. */
export const nextToSignIn = (page: Page, persona: string) => page.evaluate((who) => localStorage.setItem('e2e-stub-clerk-next', who), persona)

export const editor = (page: Page) => page.locator('.editor-panel .monaco-editor .view-lines')
export const projects = (page: Page) => page.locator('.sidebar-content')
export const account = (page: Page, name: string) => page.locator('.app-bar').getByRole('button', { name, exact: true })

export async function open(page: Page, address = '/?lang=python') {
  await page.goto(address)
  await editor(page).waitFor()
}

export async function type(page: Page, value: string) {
  await page.bringToFront()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.type(value)
  await expect(editor(page)).toContainText(value)
}

export const openProject = (page: Page, title: string) => projects(page).getByRole('button', { name: new RegExp(`${title}(?! Conflict)`) }).click()

const API = `http://127.0.0.1:${process.env.E2E_API_PORT || '3014'}/api/v1`

/** The projects of this title that an account holds on the server, by title and text. */
export async function inAccount(page: Page, persona: string, title: string) {
  const headers = { Authorization: `Bearer test_token_${persona}` }
  const list = await (await page.request.get(`${API}/projects`, { headers })).json() as { projects: Array<{ title: string; files: Array<{ content: string }> }> }
  return list.projects.filter((project) => project.title.startsWith(title)).map((project) => `${project.title}: ${project.files[0].content}`).sort()
}
