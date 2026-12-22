// The optional Ollama speed settings screen — demo mode, in-memory settings.

const { test, expect } = require('@playwright/test')
const { launchApp, closeApp, walkToHostScreen } = require('./helpers.cjs')

const SET = ['OLLAMA_KV_CACHE_TYPE=q8_0', 'OLLAMA_FLASH_ATTENTION=1', 'restart']
const OWNED = ['--demo-ollama-env=OLLAMA_KV_CACHE_TYPE=q8_0,OLLAMA_FLASH_ATTENTION=1', '--demo-ollama-owned=OLLAMA_KV_CACHE_TYPE,OLLAMA_FLASH_ATTENTION']

test.describe('Ollama speed settings', () => {
  let app, window

  test.afterEach(async () => {
    const closing = app
    app = undefined
    await closeApp(closing)
  })

  async function launch(...extraArgs) {
    ;({ app, window } = await launchApp({ extraArgs }))
  }

  const calls = () => app.evaluate(() => globalThis.__ollamaCalls)
  const active = () => expect(window.locator('.screen.active'))

  async function installToAgpl() {
    await walkToHostScreen(window)
    await window.locator('#btn-host-next').click()
    await window.locator('#btn-start-install').click()
    await active().toHaveAttribute('id', 'screen-agpl', { timeout: 30000 })
    await window.locator('#btn-agpl-acknowledge').click()
  }

  test('set: the approved copy, then Turn on sets both and restarts', async () => {
    test.slow()
    await launch('--demo-vram=8192')
    await installToAgpl()
    await active().toHaveAttribute('id', 'screen-ollama-fast')
    await expect(window.locator('#ofast-title')).toHaveText('Make Ember faster on your graphics card')
    await expect(window.locator('#ofast-body p')).toHaveText([
      'Ember can run much faster if Ollama stores conversation memory in a compressed format. On graphics cards with 8 GB of memory, this lets the model fit entirely on the card.',
      'What changes: two Ollama settings on this computer. They affect every app that uses Ollama here, not only Ember. Ollama will restart.',
      "The trade-off: answers can differ very slightly. Most people won't notice.",
      'You can undo this anytime by running the installer again.',
    ])
    await expect(window.locator('#btn-ofast-yes')).toHaveText('Turn on (recommended)')
    await expect(window.locator('#btn-ofast-no')).toHaveText('Not now')
    expect(await calls()).toEqual([])
    await window.locator('#btn-ofast-yes').click()
    await expect(window.locator('#ofast-status')).toHaveText('Done. Ollama restarted with the new settings.')
    expect(await calls()).toEqual(SET)
    await window.locator('#btn-ofast-continue').click()
    await active().toHaveAttribute('id', 'screen-done')
  })

  test('skip: Not now changes nothing', async () => {
    test.slow()
    await launch('--demo-vram=8192')
    await installToAgpl()
    await window.locator('#btn-ofast-no').click()
    await active().toHaveAttribute('id', 'screen-done')
    expect(await calls()).toEqual([])
  })

  test('existing value: shown, with no Turn on and nothing changed', async () => {
    test.slow()
    await launch('--demo-vram=8192', '--demo-ollama-env=OLLAMA_KV_CACHE_TYPE=f16')
    await installToAgpl()
    await expect(window.locator('#ofast-title')).toHaveText('Ollama settings left as they are')
    await expect(window.locator('#ofast-body')).toHaveText(
      'This computer already has its own value, so Ember did not change it: OLLAMA_KV_CACHE_TYPE=f16'
    )
    await expect(window.locator('#btn-ofast-yes')).toBeHidden()
    await window.locator('#btn-ofast-continue').click()
    await active().toHaveAttribute('id', 'screen-done')
    expect(await calls()).toEqual([])
  })

  test('another card goes straight to Done', async () => {
    test.slow()
    await launch('--demo-vram=24576')
    await installToAgpl()
    await active().toHaveAttribute('id', 'screen-done')
    expect(await calls()).toEqual([])
  })

  async function updateAll(...args) {
    await launch('--demo-updates', ...args)
    await window.locator('#btn-view-updates').click()
    await window.locator('#btn-run-update-all').click()
  }

  test('update path: offered from the model in .env', async () => {
    test.slow()
    await updateAll('--demo-vram=8192')
    await active().toHaveAttribute('id', 'screen-ollama-fast', { timeout: 30000 })
  })

  test('update path: another model in .env is not offered', async () => {
    test.slow()
    await updateAll('--demo-vram=8192', '--demo-env-model=qwen3:14b')
    await active().toHaveAttribute('id', 'screen-done', { timeout: 30000 })
  })

  async function openUndo(...args) {
    await launch(...args)
    await window.locator('#btn-ollama-fast-undo').click()
    await expect(window.locator('#ofast-title')).toHaveText('Undo the Ollama speed settings')
  }

  test('undo: Remove takes both out, restarts, and the link goes away', async () => {
    await openUndo(...OWNED)
    await window.locator('#btn-ofast-yes').click()
    await expect(window.locator('#ofast-status')).toHaveText('Settings removed. Ollama restarted.')
    expect(await calls()).toEqual(['OLLAMA_KV_CACHE_TYPE=null', 'OLLAMA_FLASH_ATTENTION=null', 'restart'])
    await window.locator('#btn-ofast-continue').click()
    await active().toHaveAttribute('id', 'screen-welcome')
    await expect(window.locator('#btn-ollama-fast-undo')).toBeHidden()
  })

  test('undo: Keep changes nothing and the link stays', async () => {
    await openUndo(...OWNED)
    await window.locator('#btn-ofast-no').click()
    await active().toHaveAttribute('id', 'screen-welcome')
    await expect(window.locator('#btn-ollama-fast-undo')).toBeVisible()
    expect(await calls()).toEqual([])
  })

  test('values set by hand get no undo link', async () => {
    await launch(OWNED[0])
    await expect(window.locator('#btn-prereqs-next')).toBeEnabled()
    await expect(window.locator('#btn-ollama-fast-undo')).toBeHidden()
  })

  for (const [fail, message] of [
    ['write', 'Could not change the Ollama settings. Nothing was changed.'],
    ['partial', 'Could not change all the Ollama settings. Run the installer again to undo.'],
    ['restart', 'The settings are saved, but Ollama did not restart. Quit Ollama and open it again.'],
  ]) {
    test(`failure: ${fail} is reported`, async () => {
      await openUndo(...OWNED, `--demo-ollama-fail=${fail}`)
      await window.locator('#btn-ofast-yes').click()
      await expect(window.locator('#ofast-status')).toHaveText(message)
      await expect(window.locator('#btn-ofast-continue')).toBeVisible()
    })
  }
})
