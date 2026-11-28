// ember-2 needs Python 3.12 or later. Single source of truth for the floor.
const PYTHON_MIN_VERSION = '3.12'

const VERSION_RE = /(\d+)\.(\d+)(?:\.(\d+))?/

// First x.y[.z] in the line, e.g. "Python 3.12.0". null when absent.
function parsePythonVersion(line) {
  if (typeof line !== 'string') return null
  const m = VERSION_RE.exec(line)
  if (!m) return null
  return { core: [Number(m[1]), Number(m[2])] }
}

// Compares major.minor only. Missing or unparseable counts as below the floor.
function meetsPythonFloor(line) {
  const v = parsePythonVersion(line)
  if (!v) return false
  const floor = parsePythonVersion(PYTHON_MIN_VERSION).core
  for (let i = 0; i < 2; i++) {
    if (v.core[i] !== floor[i]) return v.core[i] > floor[i]
  }
  return true
}

// An installed Python below the floor stays ok:true (so the row shows its
// version) and is marked outdated; the renderer blocks on that.
function withPythonFloor(result) {
  if (!result.ok || meetsPythonFloor(result.version)) return result
  const parsed = parsePythonVersion(result.version)
  return { ...result, outdated: true, unreadable: parsed === null, found: parsed && parsed.core.join('.'), minVersion: PYTHON_MIN_VERSION }
}

module.exports = { PYTHON_MIN_VERSION, parsePythonVersion, meetsPythonFloor, withPythonFloor }
