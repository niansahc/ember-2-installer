// The Ollama speed settings against fake commands: nothing here reads or writes
// the real environment or touches a process. The record file is a temp file.

const { test, expect } = require('@playwright/test')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createOllamaTuning, createSystemIo } = require('../../src/exec/ollama-tuning')

const BOTH = ['OLLAMA_KV_CACHE_TYPE', 'OLLAMA_FLASH_ATTENTION']

test.describe('Ollama speed settings', () => {
  let tmp
  test.beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-ollama-'))
  })
  test.afterEach(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })

  // A machine with a user environment, an NVIDIA card and an Ollama tray app.
  function machine({ user = {}, machineEnv = {}, vram = '8192', fail = () => false, tray = true, answers = true } = {}) {
    const vars = { ...user }
    const env = { LOCALAPPDATA: tmp }
    const calls = []
    const started = []
    const run = async (command, args) => {
      const script = args[args.length - 1]
      const call = command === 'powershell.exe' ? script.replace(/^\$ErrorActionPreference='Stop'; /, '') : `${command} ${args.join(' ')}`
      calls.push(call)
      if (fail(call)) return { ok: false, stdout: '' }
      if (command === 'nvidia-smi') return { ok: true, stdout: `${vram}\n` }
      const set = call.match(/SetEnvironmentVariable\('(\w+)',(\$null|'([^']*)'),'User'\)/)
      if (set) {
        if (set[2] === '$null') delete vars[set[1]]
        else vars[set[1]] = set[3]
      }
      if (call.includes('ConvertTo-Json')) {
        const current = Object.fromEntries(BOTH.map((n) => [n, { user: vars[n] ?? null, machine: machineEnv[n] ?? null }]))
        return { ok: true, stdout: JSON.stringify(current) }
      }
      return { ok: true, stdout: '' }
    }
    const io = createSystemIo({
      run,
      env,
      recordFile: path.join(tmp, 'ollama-tuning.json'),
      exists: () => tray,
      start: (exe, childEnv) => started.push({ exe, env: { ...childEnv } }),
      answers: async () => answers,
      sleep: async () => {},
    })
    return {
      tuning: createOllamaTuning({ platform: 'win32', io }),
      vars, env, calls, started, io,
      writes: () => calls.filter((c) => c.includes('SetEnvironmentVariable')),
      kills: () => calls.filter((c) => c.startsWith('taskkill')),
    }
  }

  test('set: Turn on writes both, records them and restarts with the new values', async () => {
    const m = machine()
    expect(await m.tuning.apply('qwen3:8b')).toEqual({ status: 'done' })
    expect(m.vars).toEqual({ OLLAMA_KV_CACHE_TYPE: 'q8_0', OLLAMA_FLASH_ATTENTION: '1' })
    expect(m.io.readRecord()).toEqual(BOTH)
    expect(m.kills()).toEqual(['taskkill /F /T /IM ollama app.exe', 'taskkill /F /T /IM ollama.exe'])
    expect(m.started).toHaveLength(1)
    expect(m.started[0].exe).toBe(path.join(tmp, 'Programs', 'Ollama', 'ollama app.exe'))
    expect(m.started[0].env).toMatchObject({ OLLAMA_KV_CACHE_TYPE: 'q8_0', OLLAMA_FLASH_ATTENTION: '1' })
  })

  test('skip: asking what to offer writes, records and restarts nothing', async () => {
    const m = machine()
    expect((await m.tuning.offer('qwen3:8b')).action).toBe('offer')
    expect(m.writes()).toEqual([])
    expect(m.kills()).toEqual([])
    expect(m.started).toEqual([])
    expect(fs.existsSync(path.join(tmp, 'ollama-tuning.json'))).toBe(false)
  })

  test('existing value: a different value is shown and nothing is written', async () => {
    const m = machine({ user: { OLLAMA_KV_CACHE_TYPE: 'f16' } })
    expect(await m.tuning.offer('qwen3:8b')).toEqual({
      action: 'conflict', conflicts: [{ name: 'OLLAMA_KV_CACHE_TYPE', value: 'f16' }],
    })
    expect(await m.tuning.apply('qwen3:8b')).toEqual({ status: 'unavailable' })
    expect(m.writes()).toEqual([])
    expect(m.vars).toEqual({ OLLAMA_KV_CACHE_TYPE: 'f16' })
  })

  test('another card is not offered and the environment is not read', async () => {
    const m = machine({ vram: '24576' })
    expect(await m.tuning.apply('qwen3:8b')).toEqual({ status: 'unavailable' })
    expect(m.calls.filter((c) => !c.startsWith('nvidia-smi'))).toEqual([])
  })

  test('undo: removes both, clears the record and restarts without them', async () => {
    const m = machine()
    await m.tuning.apply('qwen3:8b')
    expect(await m.tuning.undo()).toEqual({ status: 'done', conflicts: [] })
    expect(m.vars).toEqual({})
    expect(m.io.readRecord()).toEqual([])
    expect(m.started).toHaveLength(2)
    expect(m.started[1].env).not.toHaveProperty('OLLAMA_KV_CACHE_TYPE')
    expect(m.started[1].env).not.toHaveProperty('OLLAMA_FLASH_ATTENTION')
  })

  test('undo: values set by hand have no record and stay', async () => {
    const m = machine({ user: { OLLAMA_KV_CACHE_TYPE: 'q8_0', OLLAMA_FLASH_ATTENTION: '1' } })
    expect((await m.tuning.undoStatus()).available).toBe(false)
    expect((await m.tuning.undo()).status).toBe('unavailable')
    expect(m.writes()).toEqual([])
    expect(m.kills()).toEqual([])
  })

  test('a failed first write changes nothing and leaves no record', async () => {
    const m = machine({ fail: (c) => c.includes('SetEnvironmentVariable') })
    expect(await m.tuning.apply('qwen3:8b')).toEqual({ status: 'write-failed' })
    expect(m.vars).toEqual({})
    expect(m.io.readRecord()).toEqual([])
    expect(m.kills()).toEqual([])
  })

  test('a failed second write is partial, and undo removes the first', async () => {
    let broken = true
    const m = machine({ fail: (c) => broken && c.includes("SetEnvironmentVariable('OLLAMA_FLASH_ATTENTION'") })
    expect(await m.tuning.apply('qwen3:8b')).toEqual({ status: 'partial' })
    broken = false
    expect((await m.tuning.undo()).status).toBe('done')
    expect(m.vars).toEqual({})
  })

  test('no tray app: saved, nothing is killed', async () => {
    const m = machine({ tray: false })
    expect(await m.tuning.apply('qwen3:8b')).toEqual({ status: 'restart-failed' })
    expect(m.vars.OLLAMA_KV_CACHE_TYPE).toBe('q8_0')
    expect(m.kills()).toEqual([])
    expect(m.started).toEqual([])
  })

  test('a kill that fails or an Ollama that never answers is not reported as restarted', async () => {
    const stuck = machine({ fail: (c) => c.startsWith('taskkill') })
    expect((await stuck.tuning.apply('qwen3:8b')).status).toBe('restart-failed')
    expect(stuck.started).toEqual([])
    const silent = machine({ answers: false })
    expect((await silent.tuning.apply('qwen3:8b')).status).toBe('restart-failed')
    expect(silent.started).toHaveLength(1)
  })

  test('only the two settings and their values can be written', async () => {
    const m = machine()
    expect(await m.io.writeEnv('PATH', null)).toBe(false)
    expect(await m.io.writeEnv('OLLAMA_KV_CACHE_TYPE', "x'; whoami; '")).toBe(false)
    expect(m.writes()).toEqual([])
    expect(await m.io.writeEnv('OLLAMA_KV_CACHE_TYPE', 'q8_0')).toBe(true)
    expect(m.writes()).toHaveLength(1)
  })

  test('a query that fails offers nothing', async () => {
    const m = machine({ fail: (c) => c.includes('ConvertTo-Json') })
    expect(await m.tuning.offer('qwen3:8b')).toEqual({ action: 'none' })
  })
})
