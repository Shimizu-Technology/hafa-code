import { expect, test } from '@playwright/test'

for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 720 }]) {
  test(`a visitor and a signed-in student find the privacy page at ${size.width} pixels`, async ({ page }) => {
    await page.setViewportSize(size)
    for (const address of ['/', '/?e2e_user=student']) {
      await page.goto(address)
      const projects = page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: 'Projects' })
      if (address !== '/') await expect(page.getByLabel('Project name')).toBeVisible()
      if (address !== '/' && size.width < 768) await projects.click()
      const link = page.locator('.door-footer, .oss-footer').getByRole('link', { name: 'Privacy', exact: true })
      await link.scrollIntoViewIfNeeded()
      if (size.width < 768) expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      const opened = page.waitForEvent('popup')
      await link.click()
      await expect(await opened).toHaveURL(/\/privacy\/$/)
    }
  })
}

test('the privacy page fits a phone and asks no other website for anything', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (request) => requests.push(new URL(request.url()).hostname))
  await page.setViewportSize({ width: 320, height: 844 })
  await page.goto('/privacy/index.html')
  await expect(page.getByRole('heading', { name: 'Privacy', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  expect([...new Set(requests)]).toEqual(['127.0.0.1'])
})
