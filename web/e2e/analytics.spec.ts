import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { expect, test, type Page } from '@playwright/test'

/** PostHog packs a whole request, and again the larger parts of a recording. Opens all of it. */
function unpack(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('\x1f\x8b')) return unpack(JSON.parse(gunzipSync(Buffer.from(value, 'latin1')).toString()))
  if (Array.isArray(value)) return value.map(unpack)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, unpack(child)]))
  return value
}

/** Every feature that can be switched on from PostHog's side is on, so only our own code can keep it off. */
const EVERYTHING_ON = {
  supportedCompression: ['gzip-js'],
  autocapture_opt_out: false,
  autocaptureExceptions: true,
  captureDeadClicks: true,
  capturePerformance: { network_timing: true, web_vitals: true },
  conversations: { enabled: true, widgetEnabled: true, token: 'e2e' },
  hasFeatureFlags: true,
  heatmaps: true,
  logs: { captureConsoleLogs: true },
  productTours: true,
  sessionRecording: {
    endpoint: '/s/',
    recorderVersion: 'v2',
    consoleLogRecordingEnabled: true,
    canvasRecording: { enabled: true, fps: 4, quality: '0.4' },
    masking: { maskAllInputs: false, maskTextSelector: '.nothing' },
    networkPayloadCapture: { recordBody: true, recordHeaders: true, capturePerformance: { network_timing: true, web_vitals: true } },
    scriptConfig: { script: 'posthog-recorder' },
  },
  surveys: true,
}
/** Page views, clicks and recordings. */
const ALLOWED_EVENTS = ['$autocapture', '$pageleave', '$pageview', '$snapshot']

/** Turns analytics on for this page and keeps all it asks for and would have sent. Nothing leaves the computer. */
async function collectAnalytics(page: Page, recordings: 'as released' | 'on' = 'on') {
  const sent: unknown[] = []
  await page.route('**/src/lib/analytics.ts*', async (route) => {
    const response = await route.fetch()
    const code = await response.text()
    const withKey = code.replace('import.meta.env = {', 'import.meta.env = {"VITE_PUBLIC_POSTHOG_KEY":"phc_e2e","VITE_ENABLE_ANALYTICS_IN_DEV":"true",')
    expect(withKey).not.toBe(code)
    // Recordings are off on the site. Most tests here switch them on, so that they stay safe to switch on.
    const body = recordings === 'on' ? withKey.replace('RECORD_SESSIONS = false', 'RECORD_SESSIONS = true') : withKey
    expect(body).toContain(`RECORD_SESSIONS = ${recordings === 'on'}`)
    await route.fulfill({ response, body })
  })
  await page.route('https://*.posthog.com/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    sent.push(decodeURIComponent(request.url()))
    const script = /^\/static\/(?:[\d.]+\/)?([\w-]+\.js)$/.exec(url.pathname)?.[1]
    if (script) return route.fulfill({ headers, contentType: 'text/javascript', body: readFileSync(`node_modules/posthog-js/dist/${script}`) })
    if (url.pathname.startsWith('/array/')) {
      if (url.pathname.endsWith('.js')) return route.fulfill({ status: 404, headers, body: '' })
      return route.fulfill({ headers, json: EVERYTHING_ON })
    }
    const body = request.postDataBuffer()
    if (body?.length) {
      const text = body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body).toString() : body.toString()
      sent.push(unpack(JSON.parse(text)))
    }
    return route.fulfill({ headers, json: { status: 1 } })
  })
  return sent
}

function expectOnlyAllowed(sent: unknown[], texts: string[], paths: RegExp, allowed = ALLOWED_EVENTS) {
  const all = JSON.stringify(sent)
  const requests = sent.filter((item) => typeof item === 'string').map((url) => new URL(url).pathname)
  expect.soft([...new Set(requests)].filter((path) => !paths.test(path)), 'other requests').toEqual([])
  const events = [...all.matchAll(/"event":"([^"]+)"/g)].map(([, name]) => name)
  expect.soft([...new Set(events)].filter((name) => !allowed.includes(name)), 'other events').toEqual([])
  for (const text of [...texts, '$el_text', 'attr__']) expect.soft(all.includes(text), text).toBe(false)
}

/**
 * Adds a mark to the page and waits until it has been sent, so everything before it was recorded as well.
 * Then looks for each text in all of it.
 */
async function expectNoneSent(page: Page, sent: unknown[], texts: string[]) {
  await page.evaluate(() => { document.body.append(Object.assign(document.createElement('i'), { className: 'end-of-test' })) })
  await expect.poll(() => JSON.stringify(sent).includes('"class":"end-of-test"'), { timeout: 20_000 }).toBe(true)
  await expect.poll(() => JSON.stringify(sent).includes('"$autocapture"'), { timeout: 20_000 }).toBe(true)
  expectOnlyAllowed(sent, texts, /^\/(e|i\/v0\/e|s)\/$|^\/array\/phc_e2e\/config$|\/(logs|posthog-recorder)\.js$/)
}

test.skip(({ browserName }) => browserName !== 'chromium', 'Reads what the analytics library sends, which is the same in every browser.')

test.beforeEach(async ({ page, browser }) => {
  // The library sends nothing for an automated browser.
  const session = await page.context().newCDPSession(page)
  await session.send('Network.setUserAgentOverride', { userAgent: `Mozilla/5.0 Chrome/${browser.version()} Safari/537.36` })
  await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }))
})

test('a teacher’s review sends no names, titles, code or feedback to analytics', async ({ page }) => {
  const sent = await collectAnalytics(page)
  await page.goto('/?e2e_user=teacher&email=private-address@example.test')
  await expect.poll(() => JSON.stringify(sent).includes('$snapshot'), { timeout: 20_000 }).toBe(true)

  await page.getByRole('button', { name: 'Workspace and display settings' }).click()
  await page.getByLabel('Switch workspace').selectOption('92001')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Classroom' }).click()
  await page.getByPlaceholder('Project or student').fill('Student Private Lab')
  await page.getByRole('button', { name: 'Open review' }).click()
  await expect(page.getByLabel('Project name')).toHaveValue('Student Private Lab')
  await page.getByLabel('Add feedback or reply').fill('Typed feedback stays private.')
  await page.getByRole('button', { name: 'Post' }).click()
  await expect(page.locator('.feedback-comment').filter({ hasText: 'Typed feedback stays private.' }).first()).toBeVisible()

  await expectNoneSent(page, sent, ['Private Lab', 'private-address', 'FDMS Web', 'Typed feedback', 'const greeting', 'main.js', 'Tala', 'Saina', 'Classmate'])
})

test('a visitor’s own program and preview stay out of analytics', async ({ page }) => {
  const sent = await collectAnalytics(page)
  await page.goto('/')
  await expect.poll(() => JSON.stringify(sent).includes('$pageview'), { timeout: 20_000 }).toBe(true)
  await page.getByLabel('Your first program').fill('sail("west", 2) // my-own-words')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page.getByText('Still at sea.')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Open editor' }).click()
  await page.getByLabel('Project name').fill('My private boat')
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('my-own-words')
  await expect(page.locator('iframe[title="Web preview"]')).toHaveCount(1)
  await expectNoneSent(page, sent, ['my-own-words', 'private boat'])
})

/** The library holds some events for a few seconds and sends the rest when the page goes away. */
async function openPage(page: Page, sent: unknown[], address: string) {
  const before = sent.length
  await page.goto(address)
  await expect.poll(() => JSON.stringify(sent.slice(before)).includes('"$pageview"'), { timeout: 20_000 }).toBe(true)
}

test('a download and a class export keep their file names out of analytics', async ({ page }) => {
  const sent = await collectAnalytics(page)
  await openPage(page, sent, '/?e2e_user=teacher')
  await page.getByLabel('Project name').fill('Harbor of Secrets')
  await page.getByRole('button', { name: 'More project actions' }).click()
  let download = page.waitForEvent('download')
  await page.getByRole('group', { name: 'Project actions' }).getByRole('button', { name: /^(Download|Export)/ }).click()
  expect((await download).suggestedFilename()).toContain('harbor-of-secrets')

  await page.getByRole('button', { name: 'Workspace and display settings' }).click()
  await page.getByLabel('Switch workspace').selectOption('92001')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Classroom' }).click()
  await page.getByRole('tab', { name: 'Settings' }).click()
  download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export classroom' }).click()
  expect((await download).suggestedFilename()).toContain('fdms-web')

  await expectNoneSent(page, sent, ['arbor', 'ecrets', 'fdms', 'FDMS', '-export.json', 'download="'])
})

test('the codes in invitation, share and project links stay out of analytics', async ({ page }) => {
  test.slow()
  const sent = await collectAnalytics(page)
  for (const address of ['/#invite=private-code-1', '/?invite=private-code-2', '/#share=private-code-3', '/?share=private-code-4&lang=ruby', '/#project=private-code-5', '/?project=private-code-6', '/?email=private-code-7@example.test&anything=private-code-8']) {
    await openPage(page, sent, address)
    await page.evaluate(() => { document.querySelector('button')!.click(); console.warn('private-code in the console') })
  }
  // Console lines wait three seconds before they go.
  await page.waitForTimeout(4_000)
  await expectNoneSent(page, sent, ['private-code'])
})

test('no recording starts: only page views and clicks are sent, and no settings are fetched', async ({ page }) => {
  const sent = await collectAnalytics(page, 'as released')
  await openPage(page, sent, '/?e2e_user=teacher#invite=private-code')
  await page.getByRole('button', { name: 'Workspace and display settings' }).click()
  await expect.poll(() => JSON.stringify(sent).includes('"$autocapture"'), { timeout: 20_000 }).toBe(true)
  expectOnlyAllowed(sent, ['private-code', 'e2e_user', 'settings'], /^\/(e|i\/v0\/e)\/$/, ['$autocapture', '$pageleave', '$pageview'])
})

test('a browser that was recorded before is not recorded again', async ({ page }) => {
  test.slow()
  // The library keeps PostHog's "record this site" answer in the browser, and could act on it without asking again.
  const before = await collectAnalytics(page)
  await openPage(page, before, '/')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect.poll(() => JSON.stringify(before).includes('$snapshot'), { timeout: 20_000 }).toBe(true)
  expect(await page.evaluate(() => Object.values(localStorage).some((value) => value.includes('$session_recording')))).toBe(true)
  // This page has no analytics, so the first visit is over and all of it is in `before`.
  await page.goto('/privacy/index.html')
  await expect(page.getByRole('heading', { name: 'How we count visits' })).toBeVisible()

  const sent = await collectAnalytics(page, 'as released')
  await openPage(page, sent, '/')
  await page.getByLabel('Your first program').fill('sail("west", 2)')
  await page.getByRole('button', { name: 'Open editor' }).click()
  await expect.poll(() => JSON.stringify(sent).includes('"$autocapture"'), { timeout: 20_000 }).toBe(true)
  expectOnlyAllowed(sent, ['sail('], /^\/(e|i\/v0\/e)\/$/, ['$autocapture', '$pageleave', '$pageview'])
})
