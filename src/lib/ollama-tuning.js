// Decisions for the optional Ollama speed settings. Pure; the commands are in
// src/exec/ollama-tuning.js.

const OLLAMA_SETTINGS = Object.freeze({
  OLLAMA_KV_CACHE_TYPE: 'q8_0',
  OLLAMA_FLASH_ATTENTION: '1',
})

const NAMES = Object.keys(OLLAMA_SETTINGS)

// ember-2 ADR-051 measured the gain for this model on an 8 GB card only. 8 GB
// cards report a little under or at 8192 MiB.
const OFFER_MODEL = 'qwen3:8b'
const VRAM_MIN_MIB = 7600
const VRAM_MAX_MIB = 8600

// The largest card's total memory from `nvidia-smi --query-gpu=memory.total
// --format=csv,noheader,nounits`, or null when it lists none.
function parseVramMib(stdout) {
  const values = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number)
  return values.length ? Math.max(...values) : null
}

const isEightGb = (mib) => Number.isFinite(mib) && mib >= VRAM_MIN_MIB && mib <= VRAM_MAX_MIB

const modelQualifies = (platform, vramMib, model) =>
  platform === 'win32' && isEightGb(vramMib) && model === OFFER_MODEL

// current is { NAME: { user, machine } }, null when it could not be read. A
// user value overrides a machine value.
const effective = (current, name) => current[name]?.user || current[name]?.machine || null

// { action: 'none' }, { action: 'offer', names } for the variables still to be
// set, or { action: 'conflict', conflicts } when either has another value.
function planOffer({ platform, vramMib, model, current }) {
  if (!current || !modelQualifies(platform, vramMib, model)) return { action: 'none' }
  const conflicts = NAMES
    .map((name) => ({ name, value: effective(current, name) }))
    .filter((c) => c.value !== null && c.value !== OLLAMA_SETTINGS[c.name])
  if (conflicts.length) return { action: 'conflict', conflicts }
  const names = NAMES.filter((name) => effective(current, name) === null)
  return names.length ? { action: 'offer', names } : { action: 'none' }
}

// recorded is the variables the installer set. Only those still holding its
// value are removed; one changed since is reported and left alone.
function planUndo({ platform, recorded, current }) {
  const none = { available: false, remove: [], conflicts: [] }
  if (platform !== 'win32' || !current) return none
  const set = NAMES.filter((name) => recorded.includes(name) && current[name]?.user)
  const remove = set.filter((name) => current[name].user === OLLAMA_SETTINGS[name])
  const conflicts = set.filter((name) => !remove.includes(name)).map((name) => ({ name, value: current[name].user }))
  return { available: set.length > 0, remove, conflicts }
}

module.exports = { OLLAMA_SETTINGS, OFFER_MODEL, parseVramMib, isEightGb, modelQualifies, planOffer, planUndo }
