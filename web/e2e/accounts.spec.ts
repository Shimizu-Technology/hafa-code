import { expect, test, type BrowserContext } from '@playwright/test'
import { FIRST, account, editor, haveSession, inAccount, open, openProject, projects, serveClerk, type, type ClerkOutage } from './clerk-stub'

/** One student's work on their own computer while sign-in can't be reached. Runs against the production build. */
test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })
test.setTimeout(60_000)

async function signedInWithProject(context: BrowserContext, title: string, text: string) {
  const page = await context.newPage()
  await haveSession(context, page)
  await open(page, '/')
  await expect(account(page, 'Sign out')).toBeVisible()
  await projects(page).getByRole('button', { name: 'JS', exact: true }).click()
  await page.getByLabel('Project name').fill(title)
  await type(page, text)
  await expect.poll(() => inAccount(page, FIRST, title), { timeout: 15_000 }).toEqual([`${title}: ${text}`])
  await expect(page.getByText('Saved to cloud + local backup')).toBeVisible()
  return page
}

for (const outage of ['script', 'server'] as ClerkOutage[]) {
  test(`what a student types while the sign-in ${outage} can't be reached goes into their account the next time`, async ({ context }) => {
    const title = `Cut off ${Date.now()}`
    const setOutage = await serveClerk(context)
    const page = await signedInWithProject(context, title, '// before')

    await setOutage(page, outage)
    await open(page, '/')
    await openProject(page, title)
    await type(page, '// typed while cut off')
    const signIn = page.locator('.app-bar').getByRole('button', { name: /^(Reload to sign|Sign) in$/ })
    await expect(signIn).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('Autosaved locally').first()).toBeVisible()
    await expect(page.getByText("We can't check who's signed in. This is the work of the last person signed in here.")).toBeVisible()

    await setOutage(page, null)
    await signIn.click()
    await expect(account(page, 'Sign out')).toBeVisible()
    await editor(page).waitFor()
    await openProject(page, title)
    await expect(editor(page)).toContainText('typed while cut off')
    await expect.poll(() => inAccount(page, FIRST, title), { timeout: 15_000 }).toEqual([`${title}: // typed while cut off`])
  })
}
