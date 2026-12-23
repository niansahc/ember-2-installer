const test = require('node:test')
const assert = require('node:assert')
const { largestAdapterMib, unifiedGraphicsMib, gpuWarning } = require('../../src/lib/gpu-memory')

const GIB = 1024 ** 3
const adapter = (n, bytes) => ({ key: `{class}\\000${n}`, bytes })
const keys = (...ns) => ns.map((n) => `{class}\\000${n}`)

test('under 8 GB warns with the size; 8 GB does not', () => {
  assert.deepStrictEqual(gpuWarning(6144), { state: 'small', gb: '6' })
  assert.deepStrictEqual(gpuWarning(7599), { state: 'small', gb: '7' })
  assert.strictEqual(gpuWarning(7600), null)
  assert.strictEqual(gpuWarning(8192), null)
})

test('under 1 GB shows one decimal', () => {
  assert.deepStrictEqual(gpuWarning(512), { state: 'small', gb: '0.5' })
  assert.deepStrictEqual(gpuWarning(1024), { state: 'small', gb: '1' })
})

test('no size is "unknown"; a size is not', () => {
  assert.deepStrictEqual(gpuWarning(null), { state: 'unknown' })
  assert.deepStrictEqual(gpuWarning(0), { state: 'unknown' })
  assert.strictEqual(gpuWarning(4096).state, 'small')
})

test('the largest present adapter counts, above the 32-bit limit', () => {
  const adapters = [adapter(0, 2 * GIB), adapter(1, 16 * GIB)]
  assert.strictEqual(largestAdapterMib({ present: keys(0, 1), adapters }), 16384)
  assert.strictEqual(largestAdapterMib({ present: keys(0), adapters }), 2048)
})

test('a removed adapter is ignored; present, it counts', () => {
  const adapters = [adapter(0, 4 * GIB), adapter(1, 12 * GIB)]
  assert.strictEqual(largestAdapterMib({ present: keys(0), adapters }), 4096)
  assert.strictEqual(largestAdapterMib({ present: keys(0, 1), adapters }), 12288)
})

test('adapters with no 64-bit size give no result', () => {
  const none = [adapter(0, null), adapter(1, [0, 240, 255, 127])]
  assert.strictEqual(largestAdapterMib({ present: keys(0, 1), adapters: none }), null)
  assert.strictEqual(largestAdapterMib({ present: keys(0, 1), adapters: [...none, adapter(1, GIB)] }), 1024)
})

test('Apple Silicon counts two thirds of memory', () => {
  assert.deepStrictEqual(gpuWarning(unifiedGraphicsMib(8 * GIB)), { state: 'small', gb: '5' })
  assert.strictEqual(gpuWarning(unifiedGraphicsMib(16 * GIB)), null)
})
