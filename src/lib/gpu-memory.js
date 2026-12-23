// The graphics memory warning (ember-2 KNOWN_ISSUES B-HW-001). Pure; the
// registry read is in src/exec/gpu-memory.js.

const MIB = 1024 * 1024

// 8 GB cards report a little under or at 8192 MiB.
const EIGHT_GB_MIN_MIB = 7600

// The largest present adapter's memory in MiB, or null when none reports one.
// The registry keeps the keys of removed cards, so only `present` keys count.
function largestAdapterMib({ present, adapters }) {
  const keys = new Set(present.filter(Boolean).map((k) => k.toLowerCase()))
  const sizes = adapters
    .filter((a) => keys.has(a.key.toLowerCase()) && typeof a.bytes === 'number' && a.bytes > 0)
    .map((a) => a.bytes / MIB)
  return sizes.length ? Math.max(...sizes) : null
}

// Apple Silicon shares memory, and by default the GPU can use about two thirds.
const unifiedGraphicsMib = (totalBytes) => (totalBytes * 2) / 3 / MIB

// null for 8 GB or more, { state: 'small', gb } under it, { state: 'unknown' }
// when no size was read.
function gpuWarning(mib) {
  if (!Number.isFinite(mib) || mib <= 0) return { state: 'unknown' }
  if (mib >= EIGHT_GB_MIN_MIB) return null
  const gb = mib / 1024
  return { state: 'small', gb: gb < 1 ? gb.toFixed(1) : String(Math.round(gb)) }
}

module.exports = { EIGHT_GB_MIN_MIB, largestAdapterMib, unifiedGraphicsMib, gpuWarning }
