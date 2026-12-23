const { test } = require('node:test')
const assert = require('node:assert/strict')
const { parseVramMib, planOffer, planUndo } = require('../../src/lib/ollama-tuning')

const unset = () => ({
  OLLAMA_KV_CACHE_TYPE: { user: null, machine: null },
  OLLAMA_FLASH_ATTENTION: { user: null, machine: null },
})
const ours = () => ({
  OLLAMA_KV_CACHE_TYPE: { user: 'q8_0', machine: null },
  OLLAMA_FLASH_ATTENTION: { user: '1', machine: null },
})
const BOTH = ['OLLAMA_KV_CACHE_TYPE', 'OLLAMA_FLASH_ATTENTION']
const eligible = (over = {}) => ({ platform: 'win32', vramMib: 8192, model: 'qwen3:8b', current: unset(), ...over })

test('vram is the largest listed card, null when none is listed', () => {
  assert.equal(parseVramMib('8192\r\n'), 8192)
  assert.equal(parseVramMib('8188\n24576\n'), 24576)
  assert.equal(parseVramMib('NVIDIA-SMI has failed'), null)
  assert.equal(parseVramMib(''), null)
})

test('8 GB card with qwen3:8b and nothing set is offered both (control for the hidden cases)', () => {
  assert.deepEqual(planOffer(eligible()), { action: 'offer', names: BOTH })
  assert.equal(planOffer(eligible({ vramMib: 8188 })).action, 'offer')
})

test('no offer off Windows, on other cards, for other models or with no reading', () => {
  for (const over of [
    { platform: 'linux' }, { platform: 'darwin' },
    { vramMib: null }, { vramMib: 6144 }, { vramMib: 12288 }, { vramMib: 24576 },
    { model: 'qwen3:14b' }, { model: 'qwen3:4b' }, { model: null },
    { current: null },
  ]) {
    assert.deepEqual(planOffer(eligible(over)), { action: 'none' }, JSON.stringify(over))
  }
})

test('a different value in either scope is a conflict and nothing is to be set', () => {
  const user = unset()
  user.OLLAMA_KV_CACHE_TYPE.user = 'f16'
  assert.deepEqual(planOffer(eligible({ current: user })), {
    action: 'conflict', conflicts: [{ name: 'OLLAMA_KV_CACHE_TYPE', value: 'f16' }],
  })
  const machine = unset()
  machine.OLLAMA_FLASH_ATTENTION.machine = '0'
  assert.equal(planOffer(eligible({ current: machine })).action, 'conflict')
})

test('a matching value is not set again', () => {
  const one = unset()
  one.OLLAMA_FLASH_ATTENTION.user = '1'
  assert.deepEqual(planOffer(eligible({ current: one })), { action: 'offer', names: ['OLLAMA_KV_CACHE_TYPE'] })
  assert.deepEqual(planOffer(eligible({ current: ours() })), { action: 'none' })
})

test('undo removes what the installer set', () => {
  assert.deepEqual(planUndo({ platform: 'win32', recorded: BOTH, current: ours() }), {
    available: true, remove: BOTH, conflicts: [],
  })
})

test('undo leaves hand-set values: nothing recorded, nothing removed', () => {
  assert.deepEqual(planUndo({ platform: 'win32', recorded: [], current: ours() }), {
    available: false, remove: [], conflicts: [],
  })
})

test('undo leaves a value changed since and reports it', () => {
  const current = ours()
  current.OLLAMA_KV_CACHE_TYPE.user = 'q4_0'
  assert.deepEqual(planUndo({ platform: 'win32', recorded: BOTH, current }), {
    available: true,
    remove: ['OLLAMA_FLASH_ATTENTION'],
    conflicts: [{ name: 'OLLAMA_KV_CACHE_TYPE', value: 'q4_0' }],
  })
})

test('undo is unavailable once the values are gone', () => {
  assert.equal(planUndo({ platform: 'win32', recorded: BOTH, current: unset() }).available, false)
})
