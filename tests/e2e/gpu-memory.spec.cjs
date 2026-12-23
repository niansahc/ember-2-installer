// The graphics memory warning between Welcome and the prerequisites — demo mode.

const { test, expect } = require('@playwright/test')
const { launchApp, closeApp } = require('./helpers.cjs')

test.describe('graphics memory warning', () => {
  let app, window

  test.afterEach(async () => {
    const closing = app
    app = undefined
    await closeApp(closing)
  })

  async function launch(...extraArgs) {
    ;({ app, window } = await launchApp({ extraArgs }))
  }

  const next = () => window.locator('#screen-welcome button[data-next="screen-prereqs"]')
  const active = () => expect(window.locator('.screen.active'))
  const title = () => window.locator('#gpumem-title')

  test('under 8 GB: the approved copy; Continue goes on', async () => {
    await launch('--demo-gpu-mib=6144')
    await next().click()
    await active().toHaveAttribute('id', 'screen-gpu-memory')
    await expect(title()).toHaveText('Your graphics card may be too small for Ember')
    await expect(window.locator('#gpumem-body')).toHaveText(
      'Ember works best with a graphics card that has at least 8 GB of memory. This one has 6 GB. Ember will still install, but replies will be slow, and some checks Ember runs on each reply may be skipped.'
    )
    await expect(window.locator('#screen-gpu-memory button')).toHaveText(['Cancel', 'Continue'])
    await window.locator('#btn-gpumem-continue').click()
    await active().toHaveAttribute('id', 'screen-prereqs')
  })

  test('could not check: the approved copy', async () => {
    await launch('--demo-gpu-mib=none')
    await next().click()
    await expect(title()).toHaveText("We couldn't check your graphics card")
    await expect(window.locator('#gpumem-body')).toHaveText(
      'Ember works best with a graphics card that has at least 8 GB of memory. If yours has less, or this computer has none, replies will be slow, and some checks Ember runs on each reply may be skipped.'
    )
    await expect(window.locator('#screen-gpu-memory button')).toHaveText(['Cancel', 'Continue'])
  })

  test('a rejected read is "could not check"', async () => {
    await launch('--demo-fail=gpu-memory-warning')
    await next().click()
    await expect(title()).toHaveText("We couldn't check your graphics card")
  })

  test('8 GB: straight to the prerequisites', async () => {
    await launch('--demo-gpu-mib=8192')
    await next().click()
    await active().toHaveAttribute('id', 'screen-prereqs')
  })

  test('Cancel returns to Welcome, and Next warns again', async () => {
    await launch('--demo-gpu-mib=6144')
    await next().click()
    await window.locator('#btn-gpumem-cancel').click()
    await active().toHaveAttribute('id', 'screen-welcome')
    await expect(next()).toBeEnabled()
    await next().click()
    await active().toHaveAttribute('id', 'screen-gpu-memory')
  })

  test('Next is disabled while the read is running', async () => {
    await launch('--demo-gpu-mib=6144', '--demo-gpu-delay=3000')
    await next().click()
    await expect(next()).toBeDisabled()
    await active().toHaveAttribute('id', 'screen-welcome')
    await active().toHaveAttribute('id', 'screen-gpu-memory', { timeout: 10000 })
  })
})
