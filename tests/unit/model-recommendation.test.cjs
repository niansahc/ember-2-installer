const test = require('node:test')
const assert = require('node:assert')
const { recommendModel } = require('../../src/lib/model-recommendation')

const model = (mib, ramGb = 32) => recommendModel({ mib, ramGb }).model

test('tiers turn at 7600 and 15200 MiB', () => {
  assert.strictEqual(model(7599), 'qwen3:4b')
  assert.strictEqual(model(7600), 'qwen3:8b')
  assert.strictEqual(model(15199), 'qwen3:8b')
  assert.strictEqual(model(15200), 'qwen3:14b')
  assert.strictEqual(model(32768), 'qwen3:14b')
})

test('the reason names the graphics memory', () => {
  assert.strictEqual(recommendModel({ mib: 6144, ramGb: 32 }).reason, '6 GB graphics memory, low-memory Qwen 3 variant recommended')
  assert.strictEqual(recommendModel({ mib: 8192, ramGb: 32 }).reason, '8 GB graphics memory, best overall for Ember')
  assert.strictEqual(recommendModel({ mib: 16376, ramGb: 32 }).reason, '16 GB graphics memory, higher-capability dense model fits')
})

test('a known graphics memory ignores system RAM', () => {
  assert.deepStrictEqual(recommendModel({ mib: 8192, ramGb: 6 }), recommendModel({ mib: 8192, ramGb: 64 }))
})

test('unknown graphics memory: 8b, or 4b under 8 GB of RAM', () => {
  assert.deepStrictEqual(recommendModel({ mib: null, ramGb: 64 }), {
    model: 'qwen3:8b', reason: 'Graphics memory could not be checked, best overall for Ember',
  })
  assert.strictEqual(model(null, 8), 'qwen3:8b')
  assert.deepStrictEqual(recommendModel({ mib: null, ramGb: 6 }), {
    model: 'qwen3:4b', reason: '6 GB RAM, low-RAM Qwen 3 variant recommended',
  })
})
