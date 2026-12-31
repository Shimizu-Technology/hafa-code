import { expect, type Page } from '@playwright/test'

/** The bare address on a first visit shows the front page; its "Open editor" is one tap from the workspace. */
export async function openWorkspaceFromFrontPage(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Open editor' }).click()
  await expect(page.locator('.front-door')).toHaveCount(0)
}
