import { expect, type Page } from '@playwright/test'

/** The bare address on a first visit shows the front page; its "Open editor" is one tap from the workspace. */
export async function openWorkspaceFromFrontPage(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Open editor' }).click()
  await expect(page.locator('.front-door')).toHaveCount(0)
}

/** What this browser stores under a key for whoever's workspace is open: an account's own list, or the browser's. */
export function storedHere(page: Page, key = 'hafa-code-projects-v2') {
  return page.evaluate((plain) => {
    const last = JSON.parse(localStorage.getItem('hafa-code-last-account-v1') ?? 'null') as { id?: number } | null
    return localStorage.getItem(last?.id ? `${plain}:${last.id}` : plain) ?? ''
  }, key)
}

/** Answers the question about work that was made without signing in. */
export async function addToAccount(page: Page) {
  await page.getByRole('dialog', { name: /^(Is this project|Are these projects) yours\?$/ }).getByRole('button', { name: 'Add to my account' }).click()
}
