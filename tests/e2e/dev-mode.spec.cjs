// Developer mode tests — verifies the dev mode toggle, Matrix easter egg
// animation, expandable panel, and Apply button on the Done screen.
// Runs in demo mode.

const { test, expect } = require('@playwright/test')
const { launchApp, closeApp, windowPlacement } = require('./helpers.cjs')

test.describe('Developer Mode', () => {
  let app, window

  test.beforeEach(async () => {
    const launched = await launchApp()
    app = launched.app
    window = launched.window
    // Navigate full flow to Done screen
    await window.locator('button[data-next="screen-prereqs"]').click()
    await window.locator('#btn-prereqs-next').click({ timeout: 5000 })
    await window.locator('#btn-install-ember').click()
    await expect(window.locator('.screen.active')).toHaveAttribute('id', 'screen-vault', { timeout: 10000 })
    await window.locator('button[data-next="screen-model"]').click()
    await window.locator('#btn-model-next').click()
    await window.locator('button[data-next="screen-host"]').click()
    await window.locator('#btn-host-next').click()
    await window.locator('#btn-start-install').click()
    await expect(window.locator('.screen.active')).toHaveAttribute('id', 'screen-agpl', { timeout: 30000 })
    await window.locator('#btn-agpl-acknowledge').click()
    await expect(window.locator('.screen.active')).toHaveAttribute('id', 'screen-done', { timeout: 5000 })
  })

  test.afterEach(async () => {
    const closing = app
    app = undefined
    await closeApp(closing)
  })

  test('dev mode toggle is visible and unchecked by default', async () => {
    const toggle = window.locator('#dev-mode-toggle')
    await expect(toggle).toBeVisible()
    await expect(toggle).not.toBeChecked()
  })

  test('dev mode panel is hidden by default', async () => {
    await expect(window.locator('#dev-mode-panel')).toHaveClass(/hidden/)
  })

  test('checking dev mode toggle triggers Matrix animation then reveals vault fields', async () => {
    test.slow() // animation takes ~14s + setup time

    await window.locator('#dev-mode-toggle').check()

    // Matrix overlay should appear
    await expect(window.locator('#matrix-overlay')).not.toHaveClass(/hidden/, { timeout: 3000 })

    // Typed text should appear during the animation (rain tapers at ~4s, typing starts ~5s)
    await expect(window.locator('#matrix-text')).toContainText('hacker', { timeout: 15000 })

    // After animation completes (~14s), overlay hides and panel appears
    await expect(window.locator('#matrix-overlay')).toHaveClass(/hidden/, { timeout: 25000 })
    await expect(window.locator('#dev-mode-panel')).not.toHaveClass(/hidden/, { timeout: 3000 })
    await expect(window.locator('#dev-vault-demo')).toBeVisible()
    await expect(window.locator('#dev-vault-test')).toBeVisible()
  })

  test('second toggle does not replay the Matrix animation', async () => {
    test.slow() // first toggle plays animation

    // First toggle — plays animation
    await window.locator('#dev-mode-toggle').check()
    await expect(window.locator('#matrix-overlay')).toHaveClass(/hidden/, { timeout: 25000 })

    // Uncheck
    await window.locator('#dev-mode-toggle').uncheck()
    await expect(window.locator('#dev-mode-panel')).toHaveClass(/hidden/)

    // Re-check — should NOT replay (matrixPlayed flag)
    await window.locator('#dev-mode-toggle').check()
    // Panel should appear immediately without the overlay
    await expect(window.locator('#dev-mode-panel')).not.toHaveClass(/hidden/, { timeout: 2000 })
    // Overlay should stay hidden
    await expect(window.locator('#matrix-overlay')).toHaveClass(/hidden/)
  })

  test('path fields are pre-populated with default dev vault paths', async () => {
    test.slow()
    await window.locator('#dev-mode-toggle').check()
    await expect(window.locator('#matrix-overlay')).toHaveClass(/hidden/, { timeout: 25000 })

    const demoVal = await window.locator('#dev-vault-demo').inputValue()
    const testVal = await window.locator('#dev-vault-test').inputValue()
    expect(demoVal).toContain('DEVEmberVault')
    expect(demoVal).toContain('demo_vault')
    expect(testVal).toContain('DEVEmberVault')
    expect(testVal).toContain('test_vault')
  })

  test('Apply button calls setup and shows confirmation', async () => {
    test.slow()
    await window.locator('#dev-mode-toggle').check()
    await expect(window.locator('#matrix-overlay')).toHaveClass(/hidden/, { timeout: 25000 })

    await window.locator('#btn-apply-dev-mode').click()

    // In demo mode, setup-dev-mode returns ok after ~300ms
    await expect(window.locator('#dev-mode-status')).toContainText(
      'Developer mode enabled',
      { timeout: 3000 }
    )
    await expect(window.locator('#btn-apply-dev-mode')).toHaveText('Applied')
  })

  // The Matrix animation asks the main process for fullscreen. Under the park
  // flag that request is refused and the window stays outside every display, during
  // the animation and after it.
  test('dev mode keeps the window outside every display', async () => {
    test.slow()
    await window.locator('#dev-mode-toggle').check()
    await expect(window.locator('#matrix-overlay')).not.toHaveClass(/hidden/, { timeout: 3000 })
    const during = await windowPlacement(app)
    console.log('[park-test] bounds during animation', JSON.stringify(during.map((w) => w.bounds)))
    expect(during.length).toBeGreaterThan(0)
    for (const w of during) expect(w.onScreen).toBe(false)

    await expect(window.locator('#matrix-overlay')).toHaveClass(/hidden/, { timeout: 25000 })
    const after = await windowPlacement(app)
    console.log('[park-test] bounds after animation', JSON.stringify(after.map((w) => w.bounds)))
    expect(after.length).toBe(during.length)
    for (const w of after) expect(w.onScreen).toBe(false)
  })

  test('pixel ember logo is visible during Matrix animation', async () => {
    await window.locator('#dev-mode-toggle').check()
    await expect(window.locator('#matrix-overlay')).not.toHaveClass(/hidden/, { timeout: 3000 })
    await expect(window.locator('#matrix-logo')).toBeVisible()
  })
})

// Control for 'dev mode keeps the window outside every display': an unparked
// launch goes fullscreen onto a display, so the same assertion can fail. CI only
// (xvfb): it shows a real window.
test.describe('Developer Mode control', () => {
  test('control: without the park flag dev mode puts the window on a display', async () => {
    test.skip(process.env.CI !== 'true', 'shows a real window; CI (xvfb) only')
    test.slow()
    const launched = await launchApp({ visible: true })
    try {
      await launched.window.evaluate(() => window.ember.setFullscreen(true))
      await expect
        .poll(async () => (await windowPlacement(launched.app)).every((w) => w.onScreen), { timeout: 10000 })
        .toBe(true)
    } finally {
      await closeApp(launched.app)
    }
  })
})
