// The model recommendation by graphics memory — demo mode.

const { test, expect } = require('@playwright/test')
const { launchApp, closeApp, walkToModelScreen } = require('./helpers.cjs')

test.describe('model recommendation', () => {
  let app, window

  test.afterEach(async () => {
    const closing = app
    app = undefined
    await closeApp(closing)
  })

  // Under 8 GB and unreadable stop at the warning screen first.
  async function openModels(extraArgs, { warned = false } = {}) {
    ;({ app, window } = await launchApp({ extraArgs }))
    if (warned) {
      await window.locator('#screen-welcome button[data-next="screen-prereqs"]').click()
      await window.locator('#btn-gpumem-continue').click()
      await window.locator('#btn-prereqs-next').click({ timeout: 5000 })
      await window.locator('#btn-install-ember').click()
      await expect(window.locator('.screen.active')).toHaveAttribute('id', 'screen-vault', { timeout: 10000 })
      await window.locator('button[data-next="screen-model"]').click()
    } else {
      await walkToModelScreen(window)
    }
  }

  const line = () => window.locator('#hw-recommendation')
  const selected = () => window.locator('#model-cards .model-card.selected .model-card-name')
  const badged = () => window.locator('#model-cards .model-card:has(.model-card-badge.recommended) .model-card-name')

  async function recommends(text, name) {
    await expect(line()).toHaveText(text)
    await expect(selected()).toHaveText(name)
    await expect(badged()).toHaveText([name])
  }

  test('6 GB: qwen3:4b, selected and badged', async () => {
    await openModels(['--demo-gpu-mib=6144'], { warned: true })
    await recommends('Recommended: qwen3:4b (6 GB graphics memory, low-memory Qwen 3 variant recommended)', 'Qwen 3 4B')
  })

  test('8 GB: qwen3:8b, selected and badged', async () => {
    await openModels([])
    await recommends('Recommended: qwen3:8b (8 GB graphics memory, best overall for Ember)', 'Qwen 3 8B')
  })

  test('16 GB: qwen3:14b, selected and badged', async () => {
    await openModels(['--demo-gpu-mib=16384'])
    await recommends('Recommended: qwen3:14b (16 GB graphics memory, higher-capability dense model fits)', 'Qwen 3 14B')
  })

  test('could not check: qwen3:8b', async () => {
    await openModels(['--demo-gpu-mib=none'], { warned: true })
    await recommends('Recommended: qwen3:8b (Graphics memory could not be checked, best overall for Ember)', 'Qwen 3 8B')
  })

  test('could not check, little RAM: qwen3:4b', async () => {
    await openModels(['--demo-gpu-mib=none', '--demo-ram-gb=6'], { warned: true })
    await recommends('Recommended: qwen3:4b (6 GB RAM, low-RAM Qwen 3 variant recommended)', 'Qwen 3 4B')
  })

  test('the cards state graphics memory', async () => {
    await openModels([])
    await expect(window.locator('#model-cards .model-card-desc')).toContainText([
      'For graphics cards with less than 8 GB of memory.',
      'Needs 8 GB of graphics memory.',
      'Needs 16 GB of graphics memory.',
      'Needs 24 GB of graphics memory.',
    ])
  })

  test('a card the user picks stays picked, and the badge stays put', async () => {
    await openModels(['--demo-gpu-mib=16384'])
    await window.locator('#model-cards .model-card').nth(1).click()
    await window.locator('button[data-prev="screen-vault"]').click()
    await window.locator('button[data-next="screen-model"]').click()
    await expect(selected()).toHaveText('Qwen 3 8B')
    await expect(badged()).toHaveText(['Qwen 3 14B'])
  })
})
