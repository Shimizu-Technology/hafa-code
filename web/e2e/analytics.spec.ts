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

/** Turns analytics on for this page and keeps what it would have sent. Nothing leaves the computer. */
async function collectAnalytics(page: Page) {
  const sent: unknown[] = []
  await page.route('**/src/lib/analytics.ts*', async (route) => {
    const response = await route.fetch()
    const code = await response.text()
    const withKey = code.replace('import.meta.env = {', 'import.meta.env = {"VITE_PUBLIC_POSTHOG_KEY":"phc_e2e","VITE_ENABLE_ANALYTICS_IN_DEV":"true",')
    expect(withKey).not.toBe(code)
    await route.fulfill({ response, body: withKey })
  })
  await page.route('https://*.posthog.com/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    const script = /^\/static\/(?:[\d.]+\/)?([\w-]+\.js)$/.exec(url.pathname)?.[1]
    if (script) return route.fulfill({ headers, contentType: 'text/javascript', body: readFileSync(`node_modules/posthog-js/dist/${script}`) })
    if (url.pathname.startsWith('/array/')) {
      const sessionRecording = { endpoint: '/s/', recorderVersion: 'v2', consoleLogRecordingEnabled: true, scriptConfig: { script: 'posthog-recorder' } }
      const config = { supportedCompression: ['gzip-js'], autocapture_opt_out: false, capturePerformance: { network_timing: true }, hasFeatureFlags: false, sessionRecording }
      if (url.pathname.endsWith('.js')) return route.fulfill({ status: 404, headers, body: '' })
      return route.fulfill({ headers, json: config })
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

/**
 * Adds a mark to the page and waits until it has been sent, so everything before it was recorded as well.
 * Then looks for each text in all of it.
 */
async function expectNoneSent(page: Page, sent: unknown[], texts: string[]) {
  await page.evaluate(() => { document.body.append(Object.assign(document.createElement('i'), { className: 'end-of-test' })) })
  await expect.poll(() => JSON.stringify(sent).includes('"class":"end-of-test"'), { timeout: 20_000 }).toBe(true)
  await expect.poll(() => JSON.stringify(sent).includes('"$autocapture"'), { timeout: 20_000 }).toBe(true)
  const all = JSON.stringify(sent)
  for (const text of [...texts, '$el_text', '"attr__aria-label"', '"attr__title"']) expect.soft(all.includes(text), text).toBe(false)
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
