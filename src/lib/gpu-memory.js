// The graphics memory warning (ember-2 KNOWN_ISSUES B-HW-001). Pure; the
// registry read is in src/exec/gpu-memory.js.

const MIB = 1024 * 1024

// 8 GB cards report a little under or at 8192 MiB.
const EIGHT_GB_MIN_MIB = 7600

const sizeBytes = (a) => (typeof a.bytes === 'number' && a.bytes > 0 ? a.bytes : 0)

// The registry keeps the keys of removed cards, so only `present` keys count.
// Largest first.
function presentAdapters({ present, adapters }) {
  const keys = new Set(present.filter(Boolean).map((k) => k.toLowerCase()))
  return adapters.filter((a) => keys.has(a.key.toLowerCase())).sort((a, b) => sizeBytes(b) - sizeBytes(a))
}

// The largest present adapter's memory in MiB, or null when none reports one.
function largestAdapterMib(reading) {
  const [first] = presentAdapters(reading)
  return first && sizeBytes(first) ? sizeBytes(first) / MIB : null
}

// The largest present adapter's name, or the first one's when none has a size.
const adapterName = (reading) => presentAdapters(reading)[0]?.name || null

// Apple Silicon shares memory, and by default the GPU can use about two thirds.
const unifiedGraphicsMib = (totalBytes) => (totalBytes * 2) / 3 / MIB

const sizeInGb = (mib) => (mib < 1024 ? (mib / 1024).toFixed(1) : String(Math.round(mib / 1024)))

const isUnread = (mib) => !Number.isFinite(mib) || mib <= 0

// null for 8 GB or more, { state: 'small', gb } under it, { state: 'unknown' }
// when no size was read.
function gpuWarning(mib) {
  if (isUnread(mib)) return { state: 'unknown' }
  if (mib >= EIGHT_GB_MIN_MIB) return null
  return { state: 'small', gb: sizeInGb(mib) }
}

module.exports = { EIGHT_GB_MIN_MIB, isUnread, largestAdapterMib, adapterName, sizeInGb, unifiedGraphicsMib, gpuWarning }
