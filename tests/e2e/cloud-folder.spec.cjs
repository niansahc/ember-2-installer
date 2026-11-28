// Vault cloud-folder warning: matches path segments, not substrings (demo mode).
const { test, expect } = require('@playwright/test')
const { launchApp, closeApp } = require('./helpers.cjs')

test.describe('Vault cloud-folder warning', () => {
  let app, window

  test.beforeEach(async () => {
    const launched = await launchApp()
    app = launched.app
    window = launched.window
    await window.locator('button[data-next="screen-prereqs"]').click()
    await window.locator('#btn-prereqs-next').click({ timeout: 5000 })
    await window.locator('#btn-install-ember').click()
    await expect(window.locator('.screen.active')).toHaveAttribute('id', 'screen-vault', { timeout: 10000 })
  })

  test.afterEach(async () => {
    const closing = app
    app = undefined
    await closeApp(closing)
  })

  async function typePath(p) {
    await window.locator('#vault-path-input').fill(p)
    await window.locator('#vault-path-input').dispatchEvent('input')
  }

  // The Box step is the positive control: the warning shows for it, then hides for
  // Sandbox, so the hidden state is a change the check made.
  test('a folder named Box warns; Sandbox does not', async () => {
    const warning = window.locator('#vault-cloud-warning')
    await typePath('C:\\Users\\test\\Box\\Vault')
    await expect(warning).toBeVisible()
    await typePath('C:\\Sandbox\\Vault')
    await expect(warning).toBeHidden()
  })

  test('OneDrive - <org> folder warns', async () => {
    await typePath('C:\\Users\\test\\OneDrive - Contoso\\Vault')
    await expect(window.locator('#vault-cloud-warning')).toBeVisible()
  })
})
