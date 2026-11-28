// Python version floor on the prerequisites screen (demo mode).
const { test, expect } = require('@playwright/test')
const { launchApp, closeApp } = require('./helpers.cjs')

// The Install button (winget) exists only on Windows; elsewhere the row tells the
// user to install Python themselves. Both branches block Next.
const WIN = process.platform === 'win32'
const MANUAL = 'Python 3.12 or later is required. Install it, then click Re-check.'

async function openPrereqs(extraArgs) {
  const launched = await launchApp({ extraArgs })
  await launched.window.locator('button[data-next="screen-prereqs"]').click()
  return launched
}

test.describe('Python version floor', () => {
  let app

  test.afterEach(async () => {
    const closing = app
    app = undefined
    await closeApp(closing)
  })

  test('at the floor: Next enabled', async () => {
    let window
    ;({ app, window } = await openPrereqs([]))
    await expect(window.locator('#btn-prereqs-next')).toBeEnabled({ timeout: 5000 })
    await expect(window.locator('#prereq-python .prereq-install-btn')).toBeHidden()
  })

  test('above the floor: Next enabled', async () => {
    let window
    ;({ app, window } = await openPrereqs(['--demo-python-version=Python 3.13.1']))
    await expect(window.locator('#btn-prereqs-next')).toBeEnabled({ timeout: 5000 })
  })

  test('below the floor: Next disabled, message shown', async () => {
    let window
    ;({ app, window } = await openPrereqs(['--demo-python-version=Python 3.11.9']))
    const version = window.locator('#prereq-python .prereq-version')
    await expect(version).not.toHaveText('', { timeout: 5000 })
    await expect(window.locator('#btn-prereqs-next')).toBeDisabled()
    await expect(version).toHaveText(
      WIN
        ? 'Python 3.11 is older than the required 3.12. Install Python 3.12 or later, then click Re-check.'
        : MANUAL
    )
  })

  test('unparseable version: blocked with the unreadable message', async () => {
    let window
    ;({ app, window } = await openPrereqs(['--demo-python-version=garbage']))
    const version = window.locator('#prereq-python .prereq-version')
    await expect(version).not.toHaveText('', { timeout: 5000 })
    await expect(window.locator('#btn-prereqs-next')).toBeDisabled()
    await expect(version).toHaveText(
      WIN ? 'Could not read the Python version. Python 3.12 or later is required.' : MANUAL
    )
  })

  test('install click installs 3.12, re-checks and enables Next', async () => {
    test.skip(!WIN, 'the install button is Windows only')
    let window
    ;({ app, window } = await openPrereqs(['--demo-python-version=Python 3.11.9']))
    await window.locator('#prereq-python .prereq-install-btn').click()
    await expect(window.locator('#btn-prereqs-next')).toBeEnabled({ timeout: 8000 })
  })
})
