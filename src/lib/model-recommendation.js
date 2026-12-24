// The model the installer recommends, by graphics memory. ember-2 ADR-051
// measured qwen3:8b on an 8 GB card; the other tiers are estimates.

const { EIGHT_GB_MIN_MIB, sizeInGb } = require('./gpu-memory')

const SIXTEEN_GB_MIN_MIB = 2 * EIGHT_GB_MIN_MIB

const SMALL = 'qwen3:4b'
const DEFAULT = 'qwen3:8b'
const LARGE = 'qwen3:14b'

// mib is null when the graphics memory could not be read; only then does
// system RAM decide.
function recommendModel({ mib, ramGb }) {
  if (!Number.isFinite(mib) || mib <= 0) {
    return ramGb < 8
      ? { model: SMALL, reason: `${ramGb} GB RAM, low-RAM Qwen 3 variant recommended` }
      : { model: DEFAULT, reason: 'Graphics memory could not be checked, best overall for Ember' }
  }
  const memory = `${sizeInGb(mib)} GB graphics memory`
  if (mib >= SIXTEEN_GB_MIN_MIB) return { model: LARGE, reason: `${memory}, higher-capability dense model fits` }
  if (mib >= EIGHT_GB_MIN_MIB) return { model: DEFAULT, reason: `${memory}, best overall for Ember` }
  return { model: SMALL, reason: `${memory}, low-memory Qwen 3 variant recommended` }
}

module.exports = { recommendModel }
