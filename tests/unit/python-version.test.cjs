const { test } = require('node:test')
const assert = require('node:assert/strict')
const { PYTHON_MIN_VERSION, meetsPythonFloor, withPythonFloor } = require('../../src/lib/python-version')

test('the floor is 3.12', () => {
  assert.equal(PYTHON_MIN_VERSION, '3.12')
})

// Each blocked case has a passing control in the allowed tests below.
test('3.11 and older are blocked', () => {
  for (const v of ['Python 3.11.9', 'Python 3.11.0', 'Python 3.10.12', 'Python 3.9.0', 'Python 2.7.18']) {
    assert.equal(meetsPythonFloor(v), false, v)
  }
})

test('3.12.0 is allowed', () => {
  for (const v of ['Python 3.12.0', 'Python 3.12.0 (demo)', 'Python 3.12.7']) {
    assert.equal(meetsPythonFloor(v), true, v)
  }
})

test('3.13 and later are allowed', () => {
  for (const v of ['Python 3.13.0', 'Python 3.13', 'Python 3.14.1', 'Python 4.0.0']) {
    assert.equal(meetsPythonFloor(v), true, v)
  }
})

test('unreadable or missing is blocked', () => {
  for (const v of ['', 'garbage', 'Python', 'Python 3', null, undefined, 3.12, {}]) {
    assert.equal(meetsPythonFloor(v), false, String(v))
  }
})

test('withPythonFloor marks below-floor and unreadable results, passes the rest through', () => {
  assert.deepEqual(withPythonFloor({ ok: true, version: 'Python 3.12.0' }), { ok: true, version: 'Python 3.12.0' })
  assert.deepEqual(withPythonFloor({ ok: false, version: null }), { ok: false, version: null })
  const old = withPythonFloor({ ok: true, version: 'Python 3.11.9' })
  assert.equal(old.outdated, true)
  assert.equal(old.unreadable, false)
  assert.equal(old.found, '3.11')
  assert.equal(old.minVersion, '3.12')
  const bad = withPythonFloor({ ok: true, version: 'garbage' })
  assert.equal(bad.outdated, true)
  assert.equal(bad.unreadable, true)
})
