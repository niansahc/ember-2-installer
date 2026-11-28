// Is a vault path inside a cloud-synced folder? Pure: the caller supplies the
// OneDrive roots and the known-folder paths, so this is testable without Electron.

const SYNC_SEGMENTS = new Set(['box', 'dropbox', 'onedrive', 'iclouddrive', 'google drive', 'mobile documents'])
const ONEDRIVE_ORG = /^onedrive - .+/i

function segmentsOf(p) {
  return String(p).split(/[\\/]+/).filter(Boolean)
}

function isSyncSegment(seg) {
  return SYNC_SEGMENTS.has(seg.toLowerCase()) || ONEDRIVE_ORG.test(seg)
}

function norm(p) {
  return segmentsOf(p).map((s) => s.toLowerCase())
}

function isUnder(child, parent) {
  const c = norm(child)
  const p = norm(parent)
  if (p.length === 0 || p.length > c.length) return false
  return p.every((seg, i) => seg === c[i])
}

// oneDriveRoots: OneDrive, OneDriveConsumer, OneDriveCommercial env values.
// knownFolders: Documents, Desktop, Pictures as the OS reports them.
function isCloudSyncedPath(vaultPath, { oneDriveRoots = [], knownFolders = [] } = {}) {
  if (typeof vaultPath !== 'string' || !vaultPath.trim()) return false
  if (segmentsOf(vaultPath).some(isSyncSegment)) return true
  const roots = oneDriveRoots.filter(Boolean)
  if (roots.some((r) => isUnder(vaultPath, r))) return true
  return knownFolders.filter(Boolean).some((f) => roots.some((r) => isUnder(f, r)) && isUnder(vaultPath, f))
}

module.exports = { isCloudSyncedPath }
