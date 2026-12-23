// The graphics memory read against a fake PowerShell: nothing here touches the
// registry.

const { test, expect } = require('@playwright/test')
const { readGpuMib, checkGpuMemory } = require('../../src/exec/gpu-memory')

const GIB = 1024 ** 3
const KEY = '{4d36e968-e325-11ce-bfc1-08002be10318}\\0000'

function windows(result) {
  const calls = []
  const run = async (command, args, options) => {
    calls.push({ command, script: args[args.length - 1], options })
    return result
  }
  return { calls, machine: { platform: 'win32', arch: 'x64', run } }
}

const reading = (bytes) => ({ ok: true, stdout: JSON.stringify({ present: [KEY], adapters: [{ key: KEY, bytes }] }) })

test.describe('graphics memory read', () => {
  test('Windows reads the 64-bit registry value of present adapters, with a time limit', async () => {
    const { calls, machine } = windows(reading(12 * GIB))
    expect(await readGpuMib(machine)).toBe(12288)
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe('powershell.exe')
    expect(calls[0].script).toContain('HardwareInformation.qwMemorySize')
    expect(calls[0].script).toContain('-PresentOnly')
    expect(calls[0].script).not.toContain('AdapterRAM')
    expect(calls[0].options.timeout).toBeGreaterThan(0)
  })

  for (const [name, result] of [
    ['a failed or timed-out command', { ...reading(12 * GIB), ok: false }],
    ['unreadable output', { ok: true, stdout: 'not json' }],
  ]) {
    test(`${name} is "could not check"`, async () => {
      expect(await checkGpuMemory(windows(result).machine)).toEqual({ state: 'unknown' })
      expect(await checkGpuMemory(windows(reading(12 * GIB)).machine)).toBeNull()
    })
  }

  test('Apple Silicon uses total memory; Linux and Intel Macs have no reader', async () => {
    const run = async () => { throw new Error('no command expected') }
    const totalMemBytes = 8 * GIB
    expect(await checkGpuMemory({ platform: 'darwin', arch: 'arm64', totalMemBytes, run })).toEqual({ state: 'small', gb: '5' })
    expect(await checkGpuMemory({ platform: 'darwin', arch: 'x64', totalMemBytes, run })).toEqual({ state: 'unknown' })
    expect(await checkGpuMemory({ platform: 'linux', arch: 'x64', totalMemBytes, run })).toEqual({ state: 'unknown' })
  })
})
