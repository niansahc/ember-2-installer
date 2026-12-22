// The optional Ollama speed settings: what to offer (src/lib/ollama-tuning.js),
// setting and removing them, and restarting Ollama. All I/O goes through `io`,
// so demo mode and tests never touch the real environment or processes.

const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn } = require('child_process')
const { OLLAMA_SETTINGS, parseVramMib, modelQualifies, planOffer, planUndo } = require('../lib/ollama-tuning')
const { TIMEOUTS } = require('./limits')

const NAMES = Object.keys(OLLAMA_SETTINGS)
const TRAY_PROCESS = 'ollama app.exe'
const SERVER_PROCESS = 'ollama.exe'

// status of apply/undo: 'done', 'restart-failed' (saved, Ollama not restarted),
// 'write-failed' (nothing changed), 'partial' (some changed), 'unavailable'.
function createOllamaTuning({ platform, io }) {
  async function offer(model) {
    // nvidia-smi and the environment are only queried when they can matter.
    if (platform !== 'win32') return { action: 'none' }
    const vramMib = await io.vramMib()
    if (!modelQualifies(platform, vramMib, model)) return { action: 'none' }
    return planOffer({ platform, vramMib, model, current: await io.readEnv() })
  }

  async function undoStatus() {
    const recorded = io.readRecord()
    if (platform !== 'win32' || !recorded.length) return { available: false, remove: [], conflicts: [] }
    return planUndo({ platform, recorded, current: await io.readEnv() })
  }

  async function change(names, value) {
    let changed = 0
    for (const name of names) {
      if (!(await io.writeEnv(name, value(name)))) return changed ? 'partial' : 'write-failed'
      changed++
    }
    return (await io.restart()) ? 'done' : 'restart-failed'
  }

  async function apply(model) {
    const plan = await offer(model)
    if (plan.action !== 'offer') return { status: 'unavailable' }
    const before = io.readRecord()
    // Recorded before writing, so whatever does get written can be undone.
    try {
      io.writeRecord([...new Set([...before, ...plan.names])])
    } catch {
      return { status: 'write-failed' }
    }
    const status = await change(plan.names, (name) => OLLAMA_SETTINGS[name])
    if (status === 'write-failed') io.writeRecord(before)
    return { status }
  }

  async function undo() {
    const plan = await undoStatus()
    if (!plan.remove.length) return { status: 'unavailable', conflicts: plan.conflicts }
    const status = await change(plan.remove, () => null)
    if (status === 'done' || status === 'restart-failed') io.writeRecord([])
    return { status, conflicts: plan.conflicts }
  }

  return { offer, undoStatus, apply, undo }
}

function ollamaAnswers() {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:11434/api/version', { timeout: 1000 }, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('error', () => resolve(false))
    req.on('timeout', () => { req.destroy(); resolve(false) })
  })
}

function startDetached(exe, env) {
  const child = spawn(exe, [], { detached: true, stdio: 'ignore', env })
  child.on('error', () => {})
  child.unref()
}

// The real Windows commands. `env` is this process's environment: a restarted
// Ollama inherits it, so every change is mirrored into it.
function createSystemIo({
  run, recordFile, env = process.env, exists = fs.existsSync, start = startDetached,
  answers = ollamaAnswers, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const powershell = (script) =>
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${script}`], {
      shell: false, timeout: TIMEOUTS.ollamaSettings,
    })
  // Machine values, kept so that removing a user value restores what a new
  // process would see.
  let machine = {}

  return {
    async vramMib() {
      const r = await run('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], {
        shell: false, timeout: TIMEOUTS.ollamaSettings,
      })
      return r.ok ? parseVramMib(r.stdout) : null
    },

    async readEnv() {
      const list = NAMES.map((n) => `'${n}'`).join(',')
      const r = await powershell(
        `$o=@{}; foreach($n in ${list}){$o[$n]=@{user=[Environment]::GetEnvironmentVariable($n,'User');` +
        `machine=[Environment]::GetEnvironmentVariable($n,'Machine')}}; $o | ConvertTo-Json -Compress`
      )
      if (!r.ok) return null
      try {
        const current = JSON.parse(r.stdout)
        machine = Object.fromEntries(NAMES.map((n) => [n, current[n].machine]))
        return current
      } catch {
        return null
      }
    },

    // value null removes the variable.
    async writeEnv(name, value) {
      if (!NAMES.includes(name) || (value !== null && value !== OLLAMA_SETTINGS[name])) return false
      const literal = value === null ? '$null' : `'${value}'`
      const r = await powershell(`[Environment]::SetEnvironmentVariable('${name}',${literal},'User')`)
      if (!r.ok) return false
      const next = value ?? machine[name]
      if (next) env[name] = next
      else delete env[name]
      return true
    },

    // false when Ollama was not restarted. Nothing is stopped unless there is
    // a tray app to start again.
    async restart() {
      const exe = env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Ollama', TRAY_PROCESS)
      if (!exe || !exists(exe)) return false
      // The tray app first, or it starts the server again. 128: not running.
      for (const image of [TRAY_PROCESS, SERVER_PROCESS]) {
        const r = await run('taskkill', ['/F', '/T', '/IM', image], { shell: false, okCodes: [0, 128], timeout: TIMEOUTS.kill })
        if (!r.ok) return false
      }
      await sleep(1000)
      start(exe, env)
      for (let i = 0; i < 30; i++) {
        await sleep(1000)
        if (await answers()) return true
      }
      return false
    },

    readRecord() {
      try {
        const { set } = JSON.parse(fs.readFileSync(recordFile, 'utf-8'))
        return Array.isArray(set) ? set.filter((n) => NAMES.includes(n)) : []
      } catch {
        return []
      }
    },

    writeRecord(names) {
      fs.mkdirSync(path.dirname(recordFile), { recursive: true })
      fs.writeFileSync(recordFile, JSON.stringify({ set: names }), 'utf-8')
    },
  }
}

module.exports = { createOllamaTuning, createSystemIo }
