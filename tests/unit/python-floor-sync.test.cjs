// The Python floor is stated in places that cannot import PYTHON_MIN_VERSION:
// the winget id (a literal, which tests/netgate/declared-drift.test.cjs scans
// for), the renderer's install hints (a browser script), and the declared
// network destinations (JSON). This ties each to the constant.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { PYTHON_MIN_VERSION } = require('../../src/lib/python-version')

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8')
const MAIN = read('src', 'main.js')
const APP = read('src', 'renderer', 'app.js')
const DEST = JSON.parse(read('docs', 'network-destinations.json'))

// Every place the floor is written, as [where, version found]. Throws when a
// place cannot be found, so a reworded line cannot make the check vacuous.
function floorsIn({ main, app, dest }) {
  const found = (where, m) => {
    assert.ok(m, `${where} not found`)
    return [where, m[1]]
  }
  const python = dest.destinations.find((d) => (d.wingetPackages || []).some((id) => id.startsWith('Python.Python.')))
  assert.ok(python, 'python entry in network-destinations.json not found')
  return [
    found('winget id in main.js', main.match(/python: 'Python\.Python\.(\d+\.\d+)'/)),
    found('mac hint in app.js', app.match(/brew install python@(\d+\.\d+)'/)),
    found('linux hint in app.js', app.match(/Install Python (\d+\.\d+) or later via your package manager/)),
    found('winget id in network-destinations.json', python.wingetPackages[0].match(/^Python\.Python\.(\d+\.\d+)$/)),
    found('purpose in network-destinations.json', python.purpose.match(/^Python (\d+\.\d+) installer$/)),
  ]
}

test('every statement of the Python floor equals PYTHON_MIN_VERSION', () => {
  const places = floorsIn({ main: MAIN, app: APP, dest: DEST })
  assert.equal(places.length, 5)
  for (const [where, version] of places) assert.equal(version, PYTHON_MIN_VERSION, where)
})

test('control: a hint left on another version is reported', () => {
  const stale = APP.replace('brew install python@' + PYTHON_MIN_VERSION, 'brew install python@3.11')
  const places = floorsIn({ main: MAIN, app: stale, dest: DEST })
  assert.deepEqual(places.filter(([, v]) => v !== PYTHON_MIN_VERSION).map(([w]) => w), ['mac hint in app.js'])
})

test('control: a reworded line is an error, not a pass', () => {
  assert.throws(() => floorsIn({ main: MAIN, app: APP.replace('brew install python@', 'brew install py@'), dest: DEST }), /mac hint in app.js not found/)
})
