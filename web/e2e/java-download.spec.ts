import { expect, test } from '@playwright/test'

// Runs against the production build with its service worker in charge of the page. CheerpJ comes
// from its maker's server, so a stand-in keeps the test off the network; the compiler is the real file.
const CHEERPJ = 'self.cheerpjInit = async () => {}; self.cheerpOSAddStringFile = () => {}; self.cheerpjRunMain = async () => 0'
const JAR = /\/assets\/tools-[^/]*\.jar/

for (const [damage, answer] of [
  ['a web page', { status: 200, contentType: 'text/html', body: '<!doctype html><title>Moved</title>' }],
  ['a cut-off file', { status: 200, contentType: 'application/java-archive', body: Buffer.from('PK\x03\x04cut') }],
] as const) {
  test(`Try again gets a good Java compiler after ${damage}`, async ({ browserName, context, page }) => {
    test.skip(browserName === 'webkit', 'Playwright cannot answer for a service worker in WebKit')
    await context.route('https://*.clerk.accounts.dev/**', (route) => route.abort())
    await context.route('https://cjrtnc.leaningtech.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: CHEERPJ }))
    await context.route(JAR, (route) => route.fulfill(answer))
    await page.goto('/?lang=java')
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
    await page.reload()
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)

    const output = page.locator('.output-panel')
    await page.getByRole('button', { name: 'Run Java' }).click()
    await expect(output.locator('.run-status')).toContainText('Java did not load', { timeout: 20_000 })
    await expect(page.locator('.monaco-editor .view-lines')).toContainText(/public\sclass\sMain/)
    await output.getByRole('button', { name: 'Try again' }).click()
    await expect(output.locator('.run-status')).toContainText('Java did not load', { timeout: 20_000 })

    await context.unroute(JAR)
    await output.getByRole('button', { name: 'Try again' }).click()
    await expect(output).toHaveAttribute('data-run-status', 'success', { timeout: 20_000 })
    const stored = await page.evaluate(async () => {
      const names = await caches.keys()
      const found = await Promise.all(names.map(async (name) => (await (await caches.open(name)).keys()).map(({ url }) => url)))
      return found.flat().filter((url) => url.endsWith('.jar'))
    })
    expect(stored).toEqual([])
  })
}
