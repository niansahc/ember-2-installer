const { test } = require('node:test')
const assert = require('node:assert/strict')
const { isCloudSyncedPath } = require('../../src/lib/cloud-folder')

test('a folder named exactly Box is flagged; Sandbox and inbox are not', () => {
  assert.equal(isCloudSyncedPath('C:\\Users\\x\\Box\\Vault'), true)
  assert.equal(isCloudSyncedPath('C:\\Sandbox\\Vault'), false)
  assert.equal(isCloudSyncedPath('D:\\inbox'), false)
})

test('known sync folder names are flagged, case-insensitively, on either separator', () => {
  for (const p of [
    'C:\\Users\\x\\Dropbox\\Vault', 'C:\\Users\\x\\OneDrive\\Vault', 'C:\\Users\\x\\OneDrive - Contoso\\Vault',
    'C:\\Users\\x\\iCloudDrive\\Vault', 'G:\\My Drive\\Google Drive\\EmberVault', 'c:/users/x/dropbox/vault',
    '/Users/test/Library/Mobile Documents/iCloud~com~vault',
  ]) assert.equal(isCloudSyncedPath(p), true, p)
})

test('local paths and near-miss names are not flagged', () => {
  for (const p of ['C:\\EmberVault', '/home/x/EmberVault', 'C:\\Users\\x\\Dropbox2\\Vault', 'C:\\Users\\x\\OneDriveBackup', 'C:\\Users\\x\\OneDrive-Contoso', '']) {
    assert.equal(isCloudSyncedPath(p), false, p)
  }
})

test('a path under a relocated OneDrive root is flagged; the same path without the root is not', () => {
  const p = 'D:\\Sync\\Stuff\\Vault'
  assert.equal(isCloudSyncedPath(p, { oneDriveRoots: ['D:\\Sync'] }), true)
  assert.equal(isCloudSyncedPath(p, { oneDriveRoots: [] }), false)
  assert.equal(isCloudSyncedPath('D:\\Syncing\\Vault', { oneDriveRoots: ['D:\\Sync'] }), false)
})

test('Documents, Desktop and Pictures under a OneDrive root are flagged; elsewhere they are not', () => {
  for (const name of ['Documents', 'Desktop', 'Pictures']) {
    const known = `D:\\Sync\\${name}`
    const vault = `${known}\\Vault`
    assert.equal(isCloudSyncedPath(vault, { oneDriveRoots: ['D:\\Sync'], knownFolders: [known] }), true, name)
    assert.equal(isCloudSyncedPath(vault, { oneDriveRoots: [], knownFolders: [known] }), false, `${name} not under a root`)
  }
})

test('a relocated known folder outside any OneDrive root is not flagged', () => {
  assert.equal(isCloudSyncedPath('E:\\Docs\\Vault', { oneDriveRoots: ['D:\\Sync'], knownFolders: ['E:\\Docs'] }), false)
})
