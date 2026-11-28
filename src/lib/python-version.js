// ember-2 needs Python 3.12 or later. Single source of truth for the floor.
const PYTHON_MIN_VERSION = '3.12'

const [FLOOR_MAJOR, FLOOR_MINOR] = PYTHON_MIN_VERSION.split('.').map(Number)
const VERSION_RE = /(\d+)\.(\d+)/

// [major, minor] from the first x.y in the line, e.g. "Python 3.12.0". null when absent.
function parsePythonVersion(line) {
  if (typeof line !== 'string') return null
  const m = VERSION_RE.exec(line)
  return m ? [Number(m[1]), Number(m[2])] : null
}

function atOrAboveFloor([major, minor]) {
  return major > FLOOR_MAJOR || (major === FLOOR_MAJOR && minor >= FLOOR_MINOR)
}

// Missing or unparseable counts as below the floor.
function meetsPythonFloor(line) {
  const v = parsePythonVersion(line)
  return v !== null && atOrAboveFloor(v)
}

// An installed Python below the floor stays ok:true (so the row shows its
// version) and is marked outdated; the renderer blocks on that.
function withPythonFloor(result) {
  if (!result.ok) return result
  const v = parsePythonVersion(result.version)
  if (v && atOrAboveFloor(v)) return result
  return { ...result, outdated: true, unreadable: v === null, found: v && v.join('.'), minVersion: PYTHON_MIN_VERSION }
}

module.exports = { PYTHON_MIN_VERSION, meetsPythonFloor, withPythonFloor }
