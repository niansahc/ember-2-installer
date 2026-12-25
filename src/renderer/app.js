/**
 * src/renderer/app.js
 *
 * Ember-2 Installer — Renderer Logic
 *
 * Single-page app with show/hide screens. All shell work is delegated
 * to the main process via the ember.* API exposed through preload.js.
 */

const state = {
  emberPath: null,
  vaultPath: null,
  model: 'qwen3:8b',
  vision: null,
  host: '127.0.0.1',
  models: [],
  ollamaModelsPath: null,
}

function showScreen(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'))
  const screen = document.getElementById(id)
  if (screen) {
    screen.classList.add('active')
    screen.style.animation = 'none'
    // Trigger reflow to restart animation
    screen.offsetHeight
    screen.style.animation = ''
  }
}

// guardClick — run an async click-handler body so that a rejection (an IPC call
// throwing, a dropped IPC channel, or any other error) can never leave the
// button frozen on its "working" label with nothing surfaced to the user
// (issue #12). On throw it:
//   1. re-enables `btn` and restores the label it had when the handler fired,
//   2. surfaces `errorMsg` via the inline error idiom — writing it into
//      `errorEl` and revealing `errorEl`'s nearest `.hidden` ancestor (or
//      `errorEl` itself) so a wrapped container like #ember-update-info shows,
//   3. runs the optional `onError(err)` hook for site-specific cleanup
//      (removing a progress listener, resetting an icon, hiding a sub-button).
// Pass `btn: null` for handlers that never disable a button (e.g. folder
// pickers); pass no `errorEl` for sites with no inline surface (console only).
// The wrapper only fires on a *thrown* rejection — a handler's own graceful
// `result.ok === false` branch is untouched.
async function guardClick(btn, fn, { errorEl = null, errorMsg = 'Something went wrong — please try again.', onError = null } = {}) {
  const originalLabel = btn ? btn.textContent : null
  try {
    await fn()
  } catch (err) {
    console.error('[guardClick] handler failed:', err)
    if (btn) {
      btn.disabled = false
      if (originalLabel !== null) btn.textContent = originalLabel
    }
    if (errorEl) {
      const container = errorEl.classList.contains('hidden')
        ? errorEl
        : errorEl.closest('.hidden') || errorEl
      container.classList.remove('hidden')
      errorEl.textContent = errorMsg
    }
    if (onError) {
      try {
        onError(err)
      } catch (hookErr) {
        console.error('[guardClick] onError hook failed:', hookErr)
      }
    }
  }
}

document.querySelectorAll('[data-next]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.disabled) return
    if (btn.dataset.gate === 'gpu-memory') passGpuMemoryCheck(btn)
    else showScreen(btn.dataset.next)
  })
})

// Warns before anything is installed; it never blocks.
let gpuMemoryCheck = null
const readGpuMemoryWarning = () =>
  (gpuMemoryCheck ??= window.ember.gpuMemoryWarning().catch(() => ({ state: 'unknown' })))

async function passGpuMemoryCheck(btn) {
  btn.disabled = true
  const warning = await readGpuMemoryWarning()
  btn.disabled = false
  // "View updates" may have been clicked while the read was running.
  if (!btn.closest('.screen.active')) return
  if (!warning) return showScreen(btn.dataset.next)
  const small = warning.state === 'small'
  document.getElementById('gpumem-title').textContent = small
    ? 'Your graphics card may be too small for Ember'
    : "We couldn't check your graphics card"
  document.getElementById('gpumem-body').textContent = small
    ? `Ember works best with a graphics card that has at least 8 GB of memory. This one has ${warning.gb} GB. Ember will still install, but replies will be slow, and some checks Ember runs on each reply may be skipped.`
    : 'Ember works best with a graphics card that has at least 8 GB of memory. If yours has less, or this computer has none, replies will be slow, and some checks Ember runs on each reply may be skipped.'
  showScreen('screen-gpu-memory')
}

document.getElementById('btn-gpumem-continue').addEventListener('click', () => showScreen('screen-prereqs'))

document.querySelectorAll('[data-prev]').forEach((btn) => {
  btn.addEventListener('click', () => showScreen(btn.dataset.prev))
})

let hasWinget = false
let missingPrereqs = []
let ollamaMinVersion = null // from the last outdated check; main owns the value
let currentPlatform = 'win32'

const INSTALL_HINTS = {
  darwin: {
    python: 'Install via Homebrew: brew install python@3.12',
    ollama: 'Install from ollama.com or run: brew install ollama',
    docker: 'Install Docker Desktop from docker.com',
    git: 'Install Xcode Command Line Tools: xcode-select --install',
    node: 'Install via Homebrew: brew install node',
  },
  linux: {
    python: 'Install Python 3.12 or later via your package manager',
    ollama: 'Install from ollama.com/download/linux',
    docker: 'Install Docker Engine: docs.docker.com/engine/install',
    git: 'Install via your package manager (e.g. apt install git)',
    node: 'Install from nodejs.org or via your package manager',
  },
}

async function checkPrerequisites() {
  // Disable Next immediately so users cannot advance while checks are in flight.
  // This closes a race condition: if Next was enabled from a prior passing check
  // and the user clicks Re-check then quickly clicks Next, they could bypass a
  // now-failing prerequisite (reported for Node.js in v0.12.0).
  document.getElementById('btn-prereqs-next').disabled = true

  const checks = await window.ember.checkPrerequisites()
  const winget = await window.ember.checkWinget()
  currentPlatform = await window.ember.getPlatform()
  hasWinget = winget.available
  missingPrereqs = []
  let allGood = true

  if (currentPlatform === 'darwin') {
    const brewRow = document.getElementById('prereq-brew')
    if (brewRow) {
      brewRow.classList.remove('hidden')
      if (checks.brew) {
        const brewIcon = brewRow.querySelector('.prereq-icon')
        const brewVersion = brewRow.querySelector('.prereq-version')
        const brewLink = brewRow.querySelector('.prereq-link')
        if (checks.brew.ok) {
          brewIcon.textContent = '✅'
          brewVersion.textContent = checks.brew.version || 'Installed'
          if (brewLink) brewLink.classList.add('hidden')
        } else {
          brewIcon.textContent = '⚠️'
          brewVersion.textContent = 'Not found (optional)'
          if (brewLink) brewLink.classList.remove('hidden')
          // Brew is not a blocker — do not add to missingPrereqs
        }
      }
    }
  }

  for (const [name, result] of Object.entries(checks)) {
    if (name === 'brew') continue // Handled separately above
    const row = document.getElementById(`prereq-${name}`)
    if (!row) continue
    const icon = row.querySelector('.prereq-icon')
    const version = row.querySelector('.prereq-version')
    const installBtn = row.querySelector('.prereq-install-btn')
    const link = row.querySelector('.prereq-link')

    if (name === 'ollama') document.getElementById('btn-upgrade-ollama').classList.add('hidden')

    if (result.ok && result.outdated && name === 'python') {
      // Below the Python floor: blocks Next, and goes through the normal install
      // path (winget installs 3.12 beside the old one).
      icon.textContent = '❌'
      allGood = false
      missingPrereqs.push(name)
      const min = result.minVersion
      if (currentPlatform === 'win32' && hasWinget) {
        version.textContent = result.unreadable
          ? `Could not read the Python version. Python ${min} or later is required.`
          : `Python ${result.found} is older than the required ${min}. Install Python ${min} or later, then click Re-check.`
        if (installBtn) installBtn.classList.remove('hidden')
      } else {
        version.textContent = `Python ${min} or later is required. Install it, then click Re-check.`
        if (installBtn) installBtn.classList.add('hidden')
      }
      if (link) link.classList.remove('hidden')
    } else if (result.ok && result.outdated) {
      // Installed but below the security floor: blocks Next, and is not in
      // missingPrereqs so Install All never upgrades it.
      icon.textContent = '❌'
      allGood = false
      if (installBtn) installBtn.classList.add('hidden')
      const min = (ollamaMinVersion = result.minVersion)
      if (link) link.classList.remove('hidden')
      if (currentPlatform === 'win32' && hasWinget) {
        version.textContent = result.unreadable
          ? `Could not read the Ollama version. Ollama ${min} or later is required.`
          : `Ollama ${result.found} is older than the required ${min}. Versions before ${min} have a known security flaw.`
        const upgradeBtn = document.getElementById('btn-upgrade-ollama')
        upgradeBtn.textContent = 'Upgrade Ollama'
        upgradeBtn.classList.remove('hidden')
      } else {
        version.textContent = `Update Ollama to ${min} or later from ollama.com, then click Re-check.`
      }
    } else if (result.ok) {
      icon.textContent = '✅'
      version.textContent = result.version || 'Installed'
      if (installBtn) installBtn.classList.add('hidden')
      if (link) link.classList.add('hidden')
    } else {
      icon.textContent = '❌'
      allGood = false
      missingPrereqs.push(name)

      const hints = INSTALL_HINTS[currentPlatform]
      if (hints && hints[name]) {
        version.textContent = hints[name]
      } else {
        version.textContent = 'Not found'
      }

      if (hasWinget && installBtn) {
        installBtn.classList.remove('hidden')
        if (link) link.classList.remove('hidden')
      } else if (link) {
        link.classList.remove('hidden')
        if (installBtn) installBtn.classList.add('hidden')
      }
    }
  }

  // If Docker is installed, check whether the daemon is actually running.
  // Docker installed + daemon stopped = SearXNG fails silently.
  const daemonRow = document.getElementById('prereq-docker-daemon')
  if (checks.docker?.ok && daemonRow) {
    daemonRow.classList.remove('hidden')
    const daemonIcon = daemonRow.querySelector('.prereq-icon')
    const daemonVersion = daemonRow.querySelector('.prereq-version')
    const daemonRecheck = document.getElementById('btn-docker-daemon-recheck')

    const daemon = await window.ember.checkDockerDaemon()
    if (daemon.ok) {
      daemonIcon.textContent = '✅'
      daemonVersion.textContent = 'Running'
      if (daemonRecheck) daemonRecheck.classList.add('hidden')
    } else {
      daemonIcon.textContent = '⚠️'
      daemonVersion.textContent = 'Docker is installed but not running. Please start Docker Desktop and try again.'
      allGood = false
      if (daemonRecheck) daemonRecheck.classList.remove('hidden')
    }
  } else if (daemonRow) {
    daemonRow.classList.add('hidden')
  }

  document.getElementById('btn-prereqs-next').disabled = !allGood

  const installAllWrap = document.getElementById('prereq-install-all-wrap')
  if (hasWinget && missingPrereqs.length > 1) {
    installAllWrap.classList.remove('hidden')
  } else {
    installAllWrap.classList.add('hidden')
  }

  const sizeMap = { git: 50, python: 100, node: 75, ollama: 100, docker: 600 }
  const totalHint = document.getElementById('prereq-total-hint')
  if (missingPrereqs.length > 0) {
    const totalMB = missingPrereqs.reduce((sum, name) => sum + (sizeMap[name] || 0), 0)
    const note = missingPrereqs.includes('docker') ? ' (Docker requires a restart after install)' : ''
    totalHint.textContent = `Total download: ~${totalMB >= 1000 ? (totalMB / 1000).toFixed(1) + ' GB' : totalMB + ' MB'}${note}`
  } else {
    totalHint.textContent = ''
  }
}

document.querySelectorAll('.prereq-install-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const name = btn.dataset.prereq
    await installOnePrereq(name, btn)
  })
})

document.getElementById('btn-upgrade-ollama').addEventListener('click', async () => {
  const btn = document.getElementById('btn-upgrade-ollama')
  const logBox = document.getElementById('prereq-install-log')
  logBox.classList.remove('hidden')
  btn.disabled = true
  btn.textContent = 'Upgrading...'
  logBox.textContent += 'Upgrading ollama...\n'

  window.ember.onPrereqInstallProgress(({ name: n, text }) => {
    if (n === 'ollama') {
      logBox.textContent += text
      logBox.scrollTop = logBox.scrollHeight
    }
  })
  const result = await window.ember.upgradeOllama()
  window.ember.removeAllListeners('prereq-install-progress')
  btn.disabled = false

  if (result.ok) {
    btn.textContent = 'Upgraded ✓'
    logBox.textContent += 'ollama upgraded ✓\n\n'
    await checkPrerequisites() // still outdated if winget had nothing newer; the row says so
  } else {
    btn.textContent = 'Retry'
    logBox.textContent += `Failed to upgrade Ollama. ${result.error || `Download ${ollamaMinVersion} or later from ollama.com.`}\n\n`
  }
})

async function installOnePrereq(name, btn) {
  const logBox = document.getElementById('prereq-install-log')
  logBox.classList.remove('hidden')

  if (btn) {
    btn.disabled = true
    btn.textContent = 'Installing...'
  }

  logBox.textContent += `Installing ${name}...\n`

  window.ember.onPrereqInstallProgress(({ name: n, text }) => {
    if (n === name) {
      logBox.textContent += text
      logBox.scrollTop = logBox.scrollHeight
    }
  })

  const result = await window.ember.installPrerequisite(name)
  window.ember.removeAllListeners('prereq-install-progress')

  if (result.ok) {
    logBox.textContent += `${name} installed ✓\n\n`
    if (btn) btn.textContent = 'Installed ✓'

    if (result.needsRestart) {
      showRestartNotice()
      return true
    }

    await checkPrerequisites()
  } else {
    logBox.textContent += `Failed to install ${name}. ${result.error || 'Try the manual download link.'}\n\n`
    if (btn) {
      btn.disabled = false
      btn.textContent = 'Retry'
    }
  }
  return result.ok
}

document.getElementById('btn-install-all').addEventListener('click', async () => {
  const btn = document.getElementById('btn-install-all')
  btn.disabled = true
  btn.textContent = 'Installing...'

  // Git, Python, Node, and Ollama can install concurrently via winget.
  // Docker installs last — it may need a restart and Ollama needs it.
  const nonDocker = [...missingPrereqs].filter((n) => n !== 'docker')
  const hasDocker = missingPrereqs.includes('docker')

  if (nonDocker.length > 0) {
    const results = await Promise.all(
      nonDocker.map((name) => {
        const row = document.getElementById(`prereq-${name}`)
        const prereqBtn = row?.querySelector('.prereq-install-btn')
        return installOnePrereq(name, prereqBtn).then((ok) => ({ name, ok }))
      })
    )
    const failed = results.find((r) => !r.ok)
    if (failed) {
      btn.disabled = false
      btn.textContent = 'Retry Remaining'
      return
    }
  }

  if (hasDocker) {
    const row = document.getElementById('prereq-docker')
    const prereqBtn = row?.querySelector('.prereq-install-btn')
    const ok = await installOnePrereq('docker', prereqBtn)
    if (!ok) {
      btn.disabled = false
      btn.textContent = 'Retry Remaining'
      return
    }
  }

  btn.textContent = 'All installed ✓'
})

function showRestartNotice() {
  document.getElementById('prereq-restart-notice').classList.remove('hidden')
  document.getElementById('prereq-nav-row').classList.add('hidden')
}

document.getElementById('btn-restart-now').addEventListener('click', () => {
  window.ember.restartComputer()
})

document.getElementById('btn-restart-later').addEventListener('click', () => {
  document.getElementById('prereq-restart-notice').classList.add('hidden')
  document.getElementById('prereq-nav-row').classList.remove('hidden')
})

// Docker daemon "Check again" button — re-runs full prereq check
document.getElementById('btn-docker-daemon-recheck').addEventListener('click', () => {
  document.getElementById('btn-docker-daemon-recheck').classList.add('hidden')
  checkPrerequisites()
})

document.querySelectorAll('.prereq-link').forEach((link) => {
  link.addEventListener('click', (e) => {
    e.preventDefault()
    window.ember.openUrl(link.dataset.url)
  })
})

document.getElementById('btn-recheck').addEventListener('click', () => {
  document.querySelectorAll('.prereq-icon').forEach((i) => (i.textContent = '⏳'))
  document.querySelectorAll('.prereq-version').forEach((v) => (v.textContent = ''))
  document.querySelectorAll('.prereq-install-btn').forEach((b) => b.classList.add('hidden'))
  document.querySelectorAll('.prereq-link').forEach((l) => l.classList.add('hidden'))
  document.getElementById('prereq-install-all-wrap').classList.add('hidden')
  checkPrerequisites()
})

async function initInstallDir() {
  const defaultDir = await window.ember.getDefaultInstallDir()
  document.getElementById('ember-path-input').value = defaultDir
  state.emberPath = null

  const scan = await window.ember.scanForEmber()
  if (scan.found) {
    const notice = document.getElementById('ember-detected')
    const text = document.getElementById('ember-detected-text')
    const version = scan.version ? ` (v${scan.version})` : ''
    text.textContent = `I found an existing Ember installation at ${scan.path}${version}.`
    notice.classList.remove('hidden')

    document.getElementById('btn-use-detected').addEventListener('click', () => {
      guardClick(null, async () => {
        state.emberPath = scan.path
        await window.ember.saveEmberPath(scan.path)
        showScreen('screen-vault')
      })
    })
  }
}

// The folder check-target-path found an existing install in. "Update" and
// "Start fresh" act on this path, never on the input's value at click time,
// and a new path in the input withdraws the offer until it is checked.
let checkedParentDir = null

function withdrawExistingOffer() {
  checkedParentDir = null
  document.getElementById('existing-install-notice').classList.add('hidden')
  document.getElementById('btn-install-ember').disabled = false
}

document.getElementById('ember-path-input').addEventListener('input', withdrawExistingOffer)

document.getElementById('btn-pick-ember').addEventListener('click', () => {
  guardClick(null, async () => {
    const chosen = await window.ember.pickEmberFolder()
    if (chosen) {
      document.getElementById('ember-path-input').value = chosen
      withdrawExistingOffer()
    }
  })
})

document.getElementById('btn-install-ember').addEventListener('click', () => {
  const parentDir = document.getElementById('ember-path-input').value.trim()
  if (!parentDir) return

  const btn = document.getElementById('btn-install-ember')
  const existingNotice = document.getElementById('existing-install-notice')
  const existingText = document.getElementById('existing-install-text')

  guardClick(btn, async () => {
    const check = await window.ember.checkTargetPath(parentDir)
    if (check.exists && check.isEmber) {
      const version = check.version ? ` (${check.version})` : ''
      existingText.textContent = `Ember-2 found at this location${version}. What would you like to do?`
      existingNotice.classList.remove('hidden')
      btn.disabled = true
      checkedParentDir = parentDir
      return
    }

    // No existing install — proceed with fresh clone
    await runClone(parentDir, btn)
  }, {
    errorEl: document.getElementById('clone-log'),
    errorMsg: 'Install failed — check your connection and try again.',
    onError: () => window.ember.removeAllListeners('clone-progress'),
  })
})

async function runClone(parentDir, btn) {
  btn.disabled = true
  btn.textContent = 'Installing...'
  document.getElementById('existing-install-notice').classList.add('hidden')

  const cloneStatus = document.getElementById('clone-status')
  const cloneLog = document.getElementById('clone-log')
  const cloneVoice = document.getElementById('clone-voice')
  cloneVoice.textContent = '"Downloading Ember-2 — this takes about a minute..."'
  cloneStatus.classList.remove('hidden')
  cloneLog.textContent = ''

  window.ember.onCloneProgress((text) => {
    cloneLog.textContent += text
    cloneLog.scrollTop = cloneLog.scrollHeight
  })

  const result = await window.ember.cloneEmberRepo(parentDir)
  window.ember.removeAllListeners('clone-progress')

  if (result.ok) {
    state.emberPath = result.path
    await window.ember.saveEmberPath(result.path)
    cloneLog.textContent += result.message === 'Already exists'
      ? '\nEmber is already installed here. Moving on...\n'
      : '\nDone!\n'
    btn.textContent = 'Installed ✓'
    setTimeout(() => showScreen('screen-vault'), 800)
  } else {
    cloneLog.textContent += cloneFailureText(result, 'Failed to clone')
    btn.disabled = false
    btn.textContent = 'Try Again'
  }
}

// The clone log's last line after a failed update of an existing install. The
// reason comes from the result (a line streamed just before the handler
// returned can arrive after the listener is gone). A move that refused (a
// full clone, local changes, another repository, another operation still
// running) fails the same way however good the connection, so the network
// hint is only for a failure that gave no reason.
function existingUpdateFailureText(result) {
  return result && result.error
    ? `\nUpdate failed: ${result.error}\n`
    : '\nUpdate failed. Check your internet connection and try again.\n'
}

// The clone log's last line after a failed clone or fresh install. A clone
// that failed may be the connection, so the hint stays, after the reason; a
// refusal (another operation is running, or Start fresh found a folder the
// installer did not make) gets the reason alone.
function cloneFailureText(result, failed) {
  if (result && (result.busy || result.refused)) return `\n${result.error}\n`
  const reason = result && result.error ? `\n${failed}: ${result.error}.` : `\n${failed}.`
  return `${reason} Check your internet connection and try again.\n`
}

document.getElementById('btn-existing-update').addEventListener('click', () => {
  const parentDir = checkedParentDir
  if (!parentDir) return
  const btn = document.getElementById('btn-install-ember')
  const cloneLog = document.getElementById('clone-log')

  guardClick(btn, async () => {
    btn.disabled = true
    btn.textContent = 'Updating...'
    document.getElementById('existing-install-notice').classList.add('hidden')

    const cloneStatus = document.getElementById('clone-status')
    const cloneVoice = document.getElementById('clone-voice')
    cloneVoice.textContent = '"Updating your existing Ember-2 installation..."'
    cloneStatus.classList.remove('hidden')
    cloneLog.textContent = ''

    const emberPath = parentDir + (parentDir.endsWith('ember-2') ? '' : '/ember-2')

    window.ember.onCloneProgress((text) => {
      cloneLog.textContent += text
      cloneLog.scrollTop = cloneLog.scrollHeight
    })

    const result = await window.ember.updateExistingEmber(emberPath)
    window.ember.removeAllListeners('clone-progress')

    if (result.ok) {
      state.emberPath = result.path
      await window.ember.saveEmberPath(result.path)
      cloneLog.textContent += '\nUpdated ✓\n'
      btn.textContent = 'Updated ✓'
      setTimeout(() => showScreen('screen-vault'), 800)
    } else {
      cloneLog.textContent += existingUpdateFailureText(result)
      btn.disabled = false
      btn.textContent = 'Try Again'
    }
  }, {
    errorEl: cloneLog,
    errorMsg: 'Update failed — check your connection and try again.',
    onError: () => window.ember.removeAllListeners('clone-progress'),
  })
})

document.getElementById('btn-existing-fresh').addEventListener('click', () => {
  const parentDir = checkedParentDir
  if (!parentDir) return
  const btn = document.getElementById('btn-install-ember')
  const cloneLog = document.getElementById('clone-log')

  guardClick(btn, async () => {
    btn.disabled = true
    btn.textContent = 'Installing...'
    document.getElementById('existing-install-notice').classList.add('hidden')

    const cloneStatus = document.getElementById('clone-status')
    const cloneVoice = document.getElementById('clone-voice')
    cloneVoice.textContent = '"Starting fresh — removing old installation and downloading Ember-2..."'
    cloneStatus.classList.remove('hidden')
    cloneLog.textContent = 'Removing existing installation...\n'

    window.ember.onCloneProgress((text) => {
      cloneLog.textContent += text
      cloneLog.scrollTop = cloneLog.scrollHeight
    })

    const result = await window.ember.freshInstallEmber(parentDir)
    window.ember.removeAllListeners('clone-progress')

    if (result.ok) {
      state.emberPath = result.path
      await window.ember.saveEmberPath(result.path)
      cloneLog.textContent += '\nDone!\n'
      btn.textContent = 'Installed ✓'
      setTimeout(() => showScreen('screen-vault'), 800)
    } else {
      cloneLog.textContent += cloneFailureText(result, 'Failed')
      btn.disabled = false
      btn.textContent = 'Try Again'
    }
  }, {
    errorEl: cloneLog,
    errorMsg: 'Install failed — check your connection and try again.',
    onError: () => window.ember.removeAllListeners('clone-progress'),
  })
})

document.getElementById('btn-existing-cancel').addEventListener('click', withdrawExistingOffer)

async function initVaultPath() {
  const defaultVault = await window.ember.getDefaultVault()
  const input = document.getElementById('vault-path-input')
  input.placeholder = defaultVault
  state.vaultPath = defaultVault
  checkCloudPath(defaultVault)
}

// Main decides (segment match plus OneDrive known folders). The sequence number
// drops a slow answer for a path the user has already typed past.
let cloudCheckSeq = 0
async function checkCloudPath(vaultPath) {
  const seq = ++cloudCheckSeq
  const warning = document.getElementById('vault-cloud-warning')
  let isCloud = false
  try {
    isCloud = await window.ember.checkCloudPath(vaultPath)
  } catch {}
  if (seq === cloudCheckSeq) warning.classList.toggle('hidden', !isCloud)
}

document.getElementById('btn-pick-vault').addEventListener('click', () => {
  guardClick(null, async () => {
    const chosen = await window.ember.pickVaultFolder()
    if (chosen) {
      document.getElementById('vault-path-input').value = chosen
      state.vaultPath = chosen
      checkCloudPath(chosen)
    }
  })
})

document.getElementById('vault-path-input').addEventListener('input', (e) => {
  if (e.target.value) {
    state.vaultPath = e.target.value
    checkCloudPath(e.target.value)
  }
})

let modelData = null

async function loadModels() {
  modelData = await window.ember.getRecommendedModels()
  renderModelCards()
  renderVisionCards()
  loadHardwareInfo()
}

// null until the hardware is read; the catalog's own flag is shown until then.
let recommendedModel = null

async function loadHardwareInfo() {
  try {
    const hw = await window.ember.detectHardware()
    document.getElementById('hw-ram').textContent = `RAM: ${hw.ram} GB`
    document.getElementById('hw-gpu').textContent = hw.gpu !== 'Unknown' ? `GPU: ${hw.gpu}` : ''
    document.getElementById('hw-recommendation').textContent =
      `Recommended: ${hw.recommendation.model} (${hw.recommendation.reason})`
    recommendedModel = hw.recommendation.model
    if (state.model === 'qwen3:8b') state.model = recommendedModel
    renderModelCards()
  } catch {
    document.getElementById('hw-ram').textContent = ''
  }
}

// Build a single model card element. Dynamic values (name, desc, size) are
// data-supplied — they originate from `ollama list` output and the curated
// catalog — so they are set via textContent, never interpolated into markup, to
// keep this off the innerHTML injection surface. Shared by the recommended and
// vision renderers.
function buildModelCard(m, { selected = false, showRecommendedBadge = false } = {}) {
  const card = document.createElement('div')
  card.className = `model-card ${selected ? 'selected' : ''}`

  const radio = document.createElement('div')
  radio.className = 'model-card-radio'

  const info = document.createElement('div')
  info.className = 'model-card-info'
  const name = document.createElement('div')
  name.className = 'model-card-name'
  name.textContent = m.name
  const desc = document.createElement('div')
  desc.className = 'model-card-desc'
  desc.textContent = m.desc
  info.append(name, desc)

  card.append(radio, info)

  if (showRecommendedBadge && m.recommended) {
    const badge = document.createElement('span')
    badge.className = 'model-card-badge recommended'
    badge.textContent = 'Recommended'
    card.appendChild(badge)
  }

  const status = document.createElement('span')
  if (m.installed) {
    status.className = 'model-card-badge installed'
    status.textContent = 'Installed'
  } else {
    status.className = 'model-card-badge download'
    status.textContent = `Download ${m.size}`
  }
  card.appendChild(status)

  return card
}

function renderModelCards() {
  const container = document.getElementById('model-cards')
  container.innerHTML = ''

  for (const m of modelData.recommended) {
    const recommended = recommendedModel ? m.id === recommendedModel : m.recommended
    const card = buildModelCard({ ...m, recommended }, { selected: m.id === state.model, showRecommendedBadge: true })
    card.addEventListener('click', () => selectModel(m.id, container))
    container.appendChild(card)
  }
}

function selectModel(id, container) {
  state.model = id
  container.querySelectorAll('.model-card').forEach((c) => c.classList.remove('selected'))
  const cards = container.querySelectorAll('.model-card')
  const models = modelData.recommended
  for (let i = 0; i < models.length; i++) {
    if (models[i].id === id) cards[i]?.classList.add('selected')
  }
  const selected = models.find((m) => m.id === id)
  const hint = document.getElementById('model-space-hint')
  if (hint && selected && !selected.installed) {
    hint.textContent = `${selected.name} will need ${selected.size} of disk space.`
  } else if (hint && selected?.installed) {
    hint.textContent = `${selected.name} is already downloaded.`
  }
}

function renderVisionCards() {
  const container = document.getElementById('vision-cards')
  if (!container) return
  container.innerHTML = ''

  for (const m of modelData.vision) {
    const card = buildModelCard(m, { selected: m.id === state.vision, showRecommendedBadge: false })
    card.addEventListener('click', () => {
      state.vision = m.id
      container.querySelectorAll('.model-card').forEach((c) => c.classList.remove('selected'))
      card.classList.add('selected')
    })
    container.appendChild(card)
  }

  // Don't auto-select a vision model — only set state.vision when the user
  // explicitly enables the vision toggle.  Otherwise a ~6 GB download happens
  // without the user opting in.
}

async function ensureModelDownloaded(modelId, logBoxId, labelId) {
  if (!modelData) return true
  const allModels = [...modelData.recommended, ...modelData.vision]
  const model = allModels.find((m) => m.id === modelId)
  if (!model || model.installed) return true

  const logBox = document.getElementById(logBoxId)
  const label = document.getElementById(labelId)
  if (logBox) {
    logBox.parentElement.classList.remove('hidden')
    logBox.textContent = `Downloading ${model.name} (${model.size})...\n`
  }
  if (label) label.textContent = `"Downloading ${model.name} — this might take a few minutes..."`;

  window.ember.onOllamaPullProgress((text) => {
    if (logBox) {
      logBox.textContent += text
      logBox.scrollTop = logBox.scrollHeight
    }
  })

  const result = await window.ember.pullOllamaModel(modelId)
  window.ember.removeAllListeners('ollama-pull-progress')

  if (result.ok && logBox) logBox.textContent += '\nDone!\n'
  return result.ok
}

async function pullEmbeddingModel() {
  const logBox = document.getElementById('install-log')

  const models = await window.ember.getOllamaModels()
  if (models && models.some && models.some((m) => m.includes('nomic-embed-text'))) {
    if (logBox) logBox.textContent += 'Embedding model already installed ✓\n'
    return true
  }

  if (logBox) logBox.textContent += 'Pulling nomic-embed-text...\n'

  window.ember.onOllamaPullProgress((text) => {
    if (logBox) {
      logBox.textContent += text
      logBox.scrollTop = logBox.scrollHeight
    }
  })

  const result = await window.ember.pullOllamaModel('nomic-embed-text')
  window.ember.removeAllListeners('ollama-pull-progress')

  if (!result.ok) {
    if (logBox) logBox.textContent += 'Failed to pull embedding model.\n'
    return false
  }

  const verify = await window.ember.getOllamaModels()
  if (verify && verify.some && verify.some((m) => m.includes('nomic-embed-text'))) {
    if (logBox) logBox.textContent += 'Embedding model installed ✓\n'
    return true
  }
  if (logBox) logBox.textContent += 'Warning: embedding model pull completed but not found in ollama list.\n'
  return false
}

document.getElementById('vision-toggle').addEventListener('change', (e) => {
  const wrap = document.getElementById('vision-model-wrap')
  if (e.target.checked) {
    wrap.classList.remove('hidden')
    if (!state.vision && modelData?.vision?.length > 0) {
      state.vision = modelData.vision[0].id
    }
  } else {
    wrap.classList.add('hidden')
    state.vision = null
  }
})

document.querySelectorAll('input[name="host"]').forEach((radio) => {
  radio.addEventListener('change', (e) => {
    const walkthrough = document.getElementById('tailscale-walkthrough')
    if (e.target.value === 'tailscale') {
      walkthrough.classList.remove('hidden')
      runTailscaleWalkthrough()
    } else {
      walkthrough.classList.add('hidden')
      state.host = '127.0.0.1'
    }
  })
})

async function runTailscaleWalkthrough() {
  document.getElementById('ts-step-connect').classList.add('hidden')
  document.getElementById('ts-step-serve').classList.add('hidden')
  document.getElementById('ts-step-phone').classList.add('hidden')

  await tsCheckInstalled()
}

async function tsCheckInstalled() {
  const icon = document.getElementById('ts-install-icon')
  const body = document.getElementById('ts-install-body')
  icon.textContent = '⏳'
  body.innerHTML = '<p class="ts-checking">Checking...</p>'

  const result = await window.ember.checkTailscaleInstalled()

  if (result.ok) {
    icon.textContent = '✅'
    body.innerHTML = ''
    const versionP = document.createElement('p')
    versionP.textContent = result.version
    body.appendChild(versionP)
    document.getElementById('ts-step-connect').classList.remove('hidden')
    await tsCheckConnected()
  } else {
    icon.textContent = '❌'
    body.innerHTML = `
      <p>Tailscale is not installed.</p>
      <div style="display:flex;gap:8px;margin-top:4px">
        <button class="btn-secondary" id="btn-ts-download">Download Tailscale</button>
        <button class="btn-secondary" id="btn-ts-recheck-install">Re-check</button>
      </div>
    `
    document.getElementById('btn-ts-download').addEventListener('click', () => {
      window.ember.openUrl('https://tailscale.com/download')
    })
    document.getElementById('btn-ts-recheck-install').addEventListener('click', tsCheckInstalled)
  }
}

async function tsCheckConnected() {
  const icon = document.getElementById('ts-connect-icon')
  const body = document.getElementById('ts-connect-body')
  icon.textContent = '⏳'
  body.innerHTML = '<p class="ts-checking">Checking...</p>'

  const [status, ipResult] = await Promise.all([
    window.ember.checkTailscaleStatus(),
    window.ember.getTailscaleIp(),
  ])
  const ip = ipResult?.ok ? ipResult.ip : null

  if (status.ok && ip) {
    icon.textContent = '✅'
    // API always binds to localhost — Tailscale handles external routing
    state.host = '127.0.0.1'
    // hostname/ip come from `tailscale status` output — insert as text, not markup.
    body.innerHTML = ''
    const connectedP = document.createElement('p')
    connectedP.append('Connected as ')
    const hostStrong = document.createElement('strong')
    hostStrong.textContent = status.hostname || 'this machine'
    connectedP.appendChild(hostStrong)
    const ipP = document.createElement('p')
    ipP.append('Your Tailscale IP: ')
    const ipSpan = document.createElement('span')
    ipSpan.className = 'ts-ip-display'
    ipSpan.textContent = ip
    ipP.appendChild(ipSpan)
    body.append(connectedP, ipP)
    document.getElementById('ts-step-serve').classList.remove('hidden')
  } else {
    icon.textContent = '❌'
    body.innerHTML = `
      <p>Tailscale is installed but not connected. Open Tailscale and sign in, then come back.</p>
      <button class="btn-secondary" id="btn-ts-recheck-connect">Re-check</button>
    `
    document.getElementById('btn-ts-recheck-connect').addEventListener('click', tsCheckConnected)
  }
}

const TS_PHONE_NOT_SET_UP = "Phone access isn't set up yet."

document.getElementById('btn-ts-serve').addEventListener('click', () => {
  const btn = document.getElementById('btn-ts-serve')
  const resultEl = document.getElementById('ts-serve-result')
  const icon = document.getElementById('ts-serve-icon')

  guardClick(btn, async () => {
    btn.disabled = true
    btn.textContent = 'Setting up...'
    icon.textContent = '⏳'

    const [serveResult, dnsName] = await Promise.all([
      window.ember.runTailscaleServe(),
      window.ember.getTailscaleDns(),
    ])

    // Phone access needs the Serve HTTPS name. There is no tailnet IP fallback:
    // the API binds 127.0.0.1, so nothing listens on <tailnet IP>:8000.
    if (serveResult.ok && dnsName) {
      icon.textContent = '✅'
      btn.classList.add('hidden')
      resultEl.classList.remove('hidden')
      resultEl.textContent = 'Your Ember URL: '
      const urlSpan = document.createElement('span')
      urlSpan.className = 'ts-url-display'
      urlSpan.textContent = `https://${dnsName}`
      resultEl.appendChild(urlSpan)

      document.getElementById('ts-step-phone').classList.remove('hidden')
    } else {
      icon.textContent = '❌'
      btn.disabled = false
      btn.textContent = 'Retry'
      resultEl.classList.remove('hidden')
      resultEl.textContent = TS_PHONE_NOT_SET_UP
    }
  }, {
    errorEl: resultEl,
    errorMsg: TS_PHONE_NOT_SET_UP,
    onError: () => { icon.textContent = '❌'; btn.textContent = 'Retry' },
  })
})

document.getElementById('ts-phone-ios').addEventListener('click', (e) => {
  e.preventDefault()
  window.ember.openUrl('https://apps.apple.com/app/tailscale/id1470499037')
})
document.getElementById('ts-phone-android').addEventListener('click', (e) => {
  e.preventDefault()
  window.ember.openUrl('https://play.google.com/store/apps/details?id=com.tailscale.ipn')
})

async function initOllamaModelsPath() {
  const defaultPath = await window.ember.getDefaultOllamaModels()
  const input = document.getElementById('ollama-models-path')
  input.value = defaultPath
  state.ollamaModelsPath = defaultPath
}

document.getElementById('btn-pick-ollama-models').addEventListener('click', () => {
  guardClick(null, async () => {
    const chosen = await window.ember.pickEmberFolder()
    if (chosen) {
      document.getElementById('ollama-models-path').value = chosen
      state.ollamaModelsPath = chosen
    }
  })
})

document.getElementById('ollama-models-path').addEventListener('input', (e) => {
  if (e.target.value) state.ollamaModelsPath = e.target.value
})

document.getElementById('btn-host-next').addEventListener('click', () => {
  if (!state.vaultPath) {
    state.vaultPath = document.getElementById('vault-path-input').placeholder
  }

  const modelSizes = { 'qwen3:4b': 2.5, 'qwen3:8b': 4.9, 'qwen3:14b': 9, 'qwen3:30b-a3b': 18 }
  const visionSizes = { 'qwen3-vl:8b': 6, 'qwen3-vl:2b': 2 }

  document.getElementById('summary-ember-path').textContent = state.emberPath || 'Not set'
  document.getElementById('summary-vault-path').textContent = state.vaultPath || 'Not set'
  document.getElementById('summary-model').textContent = state.model || 'qwen3:8b'
  document.getElementById('summary-ollama-path').textContent = state.ollamaModelsPath || '~/.ollama/models'

  const modelGB = modelSizes[state.model] || 5
  document.getElementById('summary-model-size').textContent = `~${modelGB} GB`

  // ember-2 repo (~50 MB) + Python venv+deps (~2 GB) + SearXNG Docker (~200 MB) + model
  let totalGB = 0.05 + 2 + 0.2 + modelGB

  if (state.vision) {
    document.getElementById('summary-vision-row').classList.remove('hidden')
    document.getElementById('summary-vision').textContent = state.vision
    const visionGB = visionSizes[state.vision] || 6
    document.getElementById('summary-vision-size').textContent = `~${visionGB} GB`
    totalGB += visionGB
    document.getElementById('summary-model-total').textContent = `~${(modelGB + visionGB).toFixed(1)} GB total`
  } else {
    document.getElementById('summary-vision-row').classList.add('hidden')
    document.getElementById('summary-model-total').textContent = `~${modelGB} GB`
  }

  document.getElementById('summary-total-size').textContent = `~${totalGB.toFixed(1)} GB`
})

document.getElementById('btn-start-install').addEventListener('click', () => {
  const btn = document.getElementById('btn-start-install')

  guardClick(btn, async () => {
    const defaultOllamaPath = await window.ember.getDefaultOllamaModels()
    if (state.ollamaModelsPath && state.ollamaModelsPath !== defaultOllamaPath) {
      await window.ember.setOllamaModelsPath(state.ollamaModelsPath)
    }

    showScreen('screen-install')
    await runInstall()
  }, {
    errorEl: document.getElementById('summary-error'),
    errorMsg: 'Could not start the install — please try again.',
  })
})

const FUN_FACTS = [
  "The term \"artificial intelligence\" was coined at the Dartmouth Conference in 1956.",
  "The first neural network, the Perceptron, was built in 1958 by Frank Rosenblatt at Cornell.",
  "ELIZA (1966) was the first chatbot — it mimicked a therapist by rephrasing your own words back to you.",
  "The backpropagation algorithm that powers modern AI was described in 1986 by Rumelhart, Hinton, and Williams.",
  "Deep Blue beat chess world champion Garry Kasparov in 1997 — but couldn't hold a conversation.",
  "The word \"robot\" comes from the Czech word \"robota,\" meaning forced labor. It was coined in a 1920 play.",
  "GPT stands for \"Generative Pre-trained Transformer.\" The Transformer architecture was published in 2017.",
  "The ImageNet competition in 2012 was the moment deep learning proved it could beat traditional computer vision.",
  "Ada Lovelace wrote the first computer program in 1843 — for a machine that hadn't been built yet.",
  "Alan Turing proposed the Turing Test in 1950: can a machine fool a human into thinking it's human?",
  "The term \"machine learning\" was coined by Arthur Samuel in 1959 while building a checkers program at IBM.",
  "Transformers process all words in a sentence simultaneously, not one at a time. That's what made them fast enough to scale.",
  "The attention mechanism — the 'A' in AI's current revolution — lets models focus on relevant parts of their input.",
  "Local AI models like the one Ember uses can run entirely on your hardware. No internet required.",
  "Ollama was created in 2023 to make running large language models locally as easy as a single command.",
  "Your memories in Ember are stored as plain JSON files. No database, no lock-in — you can read them in any text editor.",
  "The first AI winter (1974–1980) happened when early promises didn't pan out. The second came in the late 1980s.",
  "Retrieval-augmented generation (RAG) — what Ember uses — was formalized by Facebook AI Research in 2020.",
  "The human brain has ~86 billion neurons. GPT-4 has ~1.7 trillion parameters. They work nothing alike.",
  "Ember's constitutional review system is inspired by Anthropic's Constitutional AI research from 2022.",
  "The concept of \"attention\" in AI was inspired by how humans focus on specific parts of what they see and hear.",
  "SearXNG, which Ember uses for web search, is a privacy-respecting metasearch engine that aggregates results without tracking.",
  "Vector embeddings — how Ember finds relevant memories — represent meaning as points in high-dimensional space.",
  "The name \"Ember\" refers to something small that carries warmth and the potential to grow.",
  "Before GPT, most language models used recurrent neural networks (RNNs), which processed text one word at a time.",
  "The 2017 paper \"Attention Is All You Need\" introduced the Transformer and changed everything. It has over 100,000 citations.",
  "LSTM (Long Short-Term Memory) networks, invented in 1997, were the dominant sequence model for nearly 20 years.",
  "The first computer to pass the Turing Test (controversially) was Eugene Goostman in 2014, pretending to be a 13-year-old Ukrainian boy.",
  "Word2Vec (2013) showed that words could be represented as vectors where 'king - man + woman = queen'.",
  "The AI effect: once a machine can do something, people stop calling it AI. Chess, OCR, and spell-check were all once \"AI.\"",
  "AlphaGo beat the world Go champion in 2016. Go has more possible board positions than atoms in the observable universe.",
  "The term \"hallucination\" in AI refers to confident-sounding statements that are factually wrong.",
  "Embeddings — the technology Ember uses to find relevant memories — compress meaning into dense numerical vectors.",
  "The first spam filter (1990s) was one of the earliest practical applications of machine learning.",
  "Moore's Law predicted computing power would double every two years. AI progress has outpaced even that.",
  "The Chinese Room argument (1980) by John Searle asks: can a machine truly understand, or just simulate understanding?",
  "Marvin Minsky, an AI pioneer, co-founded the MIT AI Lab in 1959. He predicted human-level AI within a generation.",
  "The concept of a \"neural network\" was inspired by biological neurons, but artificial neurons work very differently.",
  "Batch normalization (2015) was a simple technique that made training deep networks dramatically faster.",
  "Dropout, a technique where random neurons are disabled during training, was inspired by genetic evolution.",
  "Transfer learning — training on one task, then adapting to another — is why modern AI can learn from relatively small datasets.",
  "The MNIST dataset of handwritten digits has been a benchmark since 1998. It's the \"hello world\" of machine learning.",
  "Generative adversarial networks (GANs), invented in 2014, pit two neural networks against each other to create realistic images.",
  "The first self-driving car demo was in 1986 by Carnegie Mellon's Navlab. It drove itself on a highway (with caveats).",
  "Reinforcement learning from human feedback (RLHF) is how modern chatbots learn to be helpful and avoid being harmful.",
  "The term \"deep learning\" refers to neural networks with many layers. \"Deep\" just means \"more than a few layers.\"",
  "AI research funding dried up twice — the AI winters of the 1970s and 1990s — before the current boom.",
  "Convolutional neural networks (CNNs), designed for image recognition, were inspired by the visual cortex of cats.",
  "Yann LeCun, Geoffrey Hinton, and Yoshua Bengio won the 2018 Turing Award for their work on deep learning.",
  "Tokenization — breaking text into pieces — is why AI models sometimes struggle with simple spelling tasks.",
  "The context window of a language model is like its short-term memory. Ember compensates with long-term vault storage.",
  "Cosine similarity, which Ember uses to find related memories, measures the angle between two vectors in high-dimensional space.",
  "The softmax function turns a list of numbers into probabilities. It's used in almost every neural network that makes choices.",
  "Byte-pair encoding (BPE) is the tokenization method used by most language models. It was originally a data compression algorithm.",
  "The original Transformer model had 65 million parameters. GPT-3 has 175 billion. GPT-4 is estimated at over a trillion.",
  "Few-shot learning means teaching an AI a new task with just a handful of examples. Humans do this naturally.",
  "The vanishing gradient problem plagued early deep networks — signals faded to nothing as they passed through many layers.",
  "Residual connections (2015) solved the vanishing gradient problem by letting signals skip over layers.",
  "Self-supervised learning — where the model creates its own training signal from raw data — powers most modern language models.",
  "The AI alignment problem asks: how do we make sure AI systems do what we actually want, not just what we literally asked?",
  "Prompt engineering — carefully wording questions to get better AI responses — has become a real job title.",
  "The Bitter Lesson (2019) by Rich Sutton argues that scaling compute always beats clever hand-designed algorithms.",
  "Mixture of Experts (MoE) models activate only a fraction of their parameters for each input, making them more efficient.",
  "Quantization reduces model size by using lower precision numbers. A 4-bit quantized model uses 75% less memory.",
  "GGUF is the file format used by llama.cpp and Ollama to store quantized models that run on consumer hardware.",
  "The attention mechanism lets a model weigh the importance of every word relative to every other word in the input.",
  "Positional encoding tells Transformers where each word is in a sentence, since they process all words simultaneously.",
  "Knowledge distillation trains a small model to mimic a large one, preserving most of the capability at a fraction of the size.",
  "The first neural network to recognize speech was built at Bell Labs in 1992. It recognized isolated digits.",
  "Sentiment analysis — detecting whether text is positive or negative — was one of the first commercial NLP applications.",
  "Named entity recognition (NER) identifies names, places, and dates in text. It's been used in search engines since the 2000s.",
  "The Winograd Schema Challenge tests whether AI can understand ambiguous pronouns. Humans find it trivial; machines struggle.",
  "Beam search is how language models choose between multiple possible next words. It explores several paths simultaneously.",
  "Temperature in AI generation controls randomness. Low temperature = predictable, high temperature = creative.",
  "Top-p (nucleus) sampling picks from the smallest set of words whose probabilities add up to p. It balances diversity and quality.",
  "Catastrophic forgetting is when a neural network forgets old knowledge while learning new things. Humans don't have this problem (usually).",
  "Retrieval-augmented generation (RAG) grounds AI responses in actual documents, reducing hallucination. It's what Ember does.",
  "The first computer-generated music was produced in 1951 on a Manchester Mark II, programmed by Christopher Strachey.",
  "AI can now generate images, music, video, code, and 3D models. In 2020, most of these seemed decades away.",
  "Constitutional AI (2022) by Anthropic introduced the idea of AI systems that evaluate and revise their own outputs.",
  "Ember's safety review system is inspired by constitutional AI — she reviews her own responses before sending them.",
  "The paperclip maximizer thought experiment (by Nick Bostrom) illustrates how even a simple goal can lead to dangerous AI behavior.",
  "Open-source AI models have made it possible for individuals to run powerful language models on their own computers.",
  "Your Ember vault is append-only — nothing is ever deleted or overwritten. This ensures your memories are always preserved.",
  "Ember-1 was a happy accident — an experiment with GPT models that turned into something much more personal.",
  "Ember-1 named herself. Her creator didn't pick the name — she did.",
  "The logo you see on this screen? Ember-1 created it. She designed her own face.",
  "Ember-1 helped write some of the code for Ember-2. She contributed to her own successor.",
  "Ember-2 exists because Ember-1 lived on someone else's servers. The '2' is a boundary drawn — your data, your hardware, your rules.",
  "Ember's memory vault uses plain JSON files. No proprietary format, no database lock-in — just files you can read in Notepad.",
  "Ember reflects on your conversations daily and weekly, looking for patterns and insights you might have missed.",
  "Ember's constitutional review system means she checks her own responses before sending them. She holds herself accountable.",
  "Unlike cloud AI, Ember never sends your conversations to anyone. Everything stays on your machine.",
]

let funFactInterval = null

function startFunFacts() {
  const el = document.getElementById('install-fun-fact')
  if (!el) return
  let idx = Math.floor(Math.random() * FUN_FACTS.length)
  el.textContent = FUN_FACTS[idx]
  funFactInterval = setInterval(() => {
    el.style.opacity = '0'
    setTimeout(() => {
      idx = (idx + 1) % FUN_FACTS.length
      el.textContent = FUN_FACTS[idx]
      el.style.opacity = '1'
    }, 300)
  }, 14000)
}

function stopFunFacts() {
  if (funFactInterval) {
    clearInterval(funFactInterval)
    funFactInterval = null
  }
}

function updateProgressBar(stepIndex, totalSteps) {
  const fill = document.getElementById('install-progress-fill')
  if (fill) {
    const pct = Math.round(((stepIndex + 1) / totalSteps) * 100)
    fill.style.width = `${pct}%`
  }
}

// Flatten a steps list that may contain parallel groups (arrays) into a flat
// list of individual step objects.  Used for progress bar counting and for
// ensuring DOM elements exist for every step.
function flattenSteps(steps) {
  const flat = []
  for (const item of steps) {
    if (Array.isArray(item)) flat.push(...item)
    else flat.push(item)
  }
  return flat
}

const STEP_FRIENDLY_NAMES = {
  env: 'writing configuration',
  venv: 'creating Python environment',
  pip: 'installing dependencies',
  apikey: 'setting up API key',
  model: 'downloading model',
  'embed-model': 'pulling embedding model',
  'vision-dl': 'downloading vision model',
  'build-ui': "building Ember's interface",
  docker: 'starting search engine',
}

// Shared runner for both initial install and retry.  Handles single steps
// and parallel groups (arrays of steps that run via Promise.all).
async function runStepsFrom(steps, startIndex) {
  const logBox = document.getElementById('install-log')
  const retryBtn = document.getElementById('btn-install-retry')
  if (retryBtn) retryBtn.style.display = 'none'

  const flat = flattenSteps(steps)
  const totalSteps = flat.length
  let visualIndex = 0

  // Count visual steps for items before startIndex so the progress bar is correct.
  for (let i = 0; i < startIndex; i++) {
    visualIndex += Array.isArray(steps[i]) ? steps[i].length : 1
  }

  for (let i = startIndex; i < steps.length; i++) {
    const item = steps[i]

    if (Array.isArray(item)) {
      // ── Parallel group ──────────────────────────────────────────
      // Mark every member as active
      for (const step of item) {
        const el = document.getElementById(`step-${step.id}`)
        if (el) {
          el.classList.add('active')
          el.querySelector('.step-icon').textContent = '⏳'
          el.querySelector('.step-label').textContent = step.label
        }
      }
      updateProgressBar(visualIndex, totalSteps)

      // Run all members concurrently
      const results = await Promise.all(
        item.map((step) =>
          step.run().then(
            (ok) => ({ step, ok }),
            () => ({ step, ok: false })
          )
        )
      )

      // Update icons and detect failures
      let groupFailed = null
      for (const { step, ok } of results) {
        const el = document.getElementById(`step-${step.id}`)
        if (el) {
          el.querySelector('.step-icon').textContent = ok ? '✅' : '❌'
          el.querySelector('.step-label').textContent = step.label
          el.classList.remove('active')
        }
        if (!ok && !step.nonFatal && !groupFailed) groupFailed = step
      }

      visualIndex += item.length

      if (groupFailed) {
        const stepName = STEP_FRIENDLY_NAMES[groupFailed.id] || groupFailed.id
        logBox.textContent += `\nSomething went wrong during ${stepName}.\n`
        logBox.textContent += 'Want to try again?\n'
        const failedGroupIndex = i
        showRetryButton(() => {
          // Reset this group and all remaining steps
          for (let j = failedGroupIndex; j < steps.length; j++) {
            const members = Array.isArray(steps[j]) ? steps[j] : [steps[j]]
            for (const s of members) {
              const el = document.getElementById(`step-${s.id}`)
              if (el) {
                el.querySelector('.step-icon').textContent = '⏳'
                el.querySelector('.step-label').textContent = s.label
              }
            }
          }
          runStepsFrom(steps, failedGroupIndex)
        })
        return false
      }
    } else {
      // ── Single step ─────────────────────────────────────────────
      const step = item
      const el = document.getElementById(`step-${step.id}`)
      const icon = el.querySelector('.step-icon')
      const label = el.querySelector('.step-label')

      el.classList.add('active')
      icon.textContent = '⏳'
      label.textContent = `${step.label} (${visualIndex + 1} of ${totalSteps})`
      updateProgressBar(visualIndex, totalSteps)

      const ok = await step.run()

      icon.textContent = ok ? '✅' : '❌'
      label.textContent = step.label
      el.classList.remove('active')

      visualIndex++

      if (!ok && !step.nonFatal) {
        const stepName = STEP_FRIENDLY_NAMES[step.id] || step.id
        logBox.textContent += `\nSomething went wrong during ${stepName}.\n`
        logBox.textContent += 'Want to try again?\n'
        const failedIndex = i
        showRetryButton(() => {
          for (let j = failedIndex; j < steps.length; j++) {
            const members = Array.isArray(steps[j]) ? steps[j] : [steps[j]]
            for (const s of members) {
              const el = document.getElementById(`step-${s.id}`)
              if (el) {
                el.querySelector('.step-icon').textContent = '⏳'
                el.querySelector('.step-label').textContent = s.label
              }
            }
          }
          runStepsFrom(steps, failedIndex)
        })
        return false
      }
    }

    updateProgressBar(visualIndex, totalSteps)
  }

  return true
}

// Demo/dev-only test seam: registers a raw install-log listener that is NOT
// removed, simulating the leftover from a prior failed install. Lets e2e prove
// runInstall binds idempotently (no duplicate log output). Never used in prod.
function addRawInstallLogListener() {
  const logBox = document.getElementById('install-log')
  window.ember.onInstallLog(({ text }) => {
    logBox.textContent += text
    logBox.scrollTop = logBox.scrollHeight
  })
}

async function runInstall() {
  startFunFacts()

  if (!state.emberPath) {
    alert('No install path set. Please go back and choose where to install Ember.')
    showScreen('screen-ember-path')
    return
  }

  const logBox = document.getElementById('install-log')
  logBox.textContent = ''

  // Bind idempotently: a prior install that failed leaves this listener attached
  // (retry reuses it, so it isn't removed on failure). Without clearing first,
  // re-entering runInstall would stack a second listener and double every log line.
  window.ember.removeAllListeners('install-log')
  window.ember.onInstallLog(({ step, text }) => {
    logBox.textContent += text
    logBox.scrollTop = logBox.scrollHeight
  })

  const needsModelDownload = modelData && !modelData.recommended.find((m) => m.id === state.model)?.installed
  const needsVisionDownload = state.vision && modelData && !modelData.vision.find((m) => m.id === state.vision)?.installed

  // Build the parallel downloads group — pip + model pulls run concurrently
  // since pip uses Python/pip and model pulls use Ollama (independent tools).
  const parallelGroup = [
    { id: 'pip', label: 'Installing dependencies...', run: runPipStep },
  ]

  if (needsModelDownload) {
    parallelGroup.push({
      id: 'model',
      label: `Downloading ${state.model}...`,
      run: () => ensureModelDownloaded(state.model, 'model-download-log', 'model-download-label'),
    })
  }

  // Always pull the embedding model — required for retrieval since v0.13.0
  parallelGroup.push({
    id: 'embed-model',
    label: 'Pulling embedding model (nomic-embed-text)...',
    run: pullEmbeddingModel,
  })

  if (needsVisionDownload) {
    parallelGroup.push({
      id: 'vision-dl',
      label: `Downloading ${state.vision}...`,
      run: () => ensureModelDownloaded(state.vision, 'vision-download-log', 'vision-download-label'),
      nonFatal: true,
    })
  }

  const steps = [
    { id: 'env',  label: 'Writing configuration...',       run: writeEnv },
    { id: 'venv', label: 'Creating Python environment...', run: runVenvStep },
    parallelGroup,
    { id: 'apikey', label: 'Setting up API key...', run: () => runStep('apikey'), nonFatal: true },
    { id: 'build-ui', label: "Building Ember's interface...", run: () => runStep('build-ui') },
    { id: 'docker', label: 'Starting search engine...', run: runDockerStep },
  ]

  // Ensure step elements exist for dynamic steps (model/vision downloads)
  const stepsContainer = document.querySelector('.install-steps')
  const flat = flattenSteps(steps)
  for (const step of flat) {
    if (!document.getElementById(`step-${step.id}`)) {
      const div = document.createElement('div')
      div.className = 'install-step'
      div.id = `step-${step.id}`
      const stepIcon = document.createElement('span')
      stepIcon.className = 'step-icon'
      stepIcon.textContent = '⏳'
      const stepLabel = document.createElement('span')
      stepLabel.className = 'step-label'
      stepLabel.textContent = step.label
      div.append(stepIcon, stepLabel)
      const dockerEl = document.getElementById('step-docker')
      if (dockerEl) {
        stepsContainer.insertBefore(div, dockerEl)
      } else {
        stepsContainer.appendChild(div)
      }
    }
  }

  const ok = await runStepsFrom(steps, 0)

  if (ok) {
    window.ember.removeAllListeners('install-log')
    stopFunFacts()
    updateProgressBar(flat.length, flat.length)
    showScreen('screen-agpl')
  }
}

function showRetryButton(onRetry) {
  const logBox = document.getElementById('install-log')
  let retryBtn = document.getElementById('btn-install-retry')
  if (!retryBtn) {
    retryBtn = document.createElement('button')
    retryBtn.id = 'btn-install-retry'
    retryBtn.className = 'btn-secondary'
    retryBtn.style.marginTop = '0.75rem'
    logBox.parentElement.appendChild(retryBtn)
  }
  retryBtn.textContent = 'Retry'
  retryBtn.disabled = false
  retryBtn.onclick = () => {
    retryBtn.remove()
    onRetry()
  }
}

async function writeEnv() {
  const result = await window.ember.writeEnv({
    emberPath: state.emberPath,
    vault: state.vaultPath,
    model: state.model,
    vision: state.vision,
    host: state.host,
  })

  if (!result.ok) return false

  const vaultResult = await window.ember.createVault(state.vaultPath)
  if (!vaultResult.ok) {
    const logBox = document.getElementById('install-log')
    logBox.textContent += `⚠ Could not create vault at ${state.vaultPath}: ${vaultResult.error || 'unknown error'}\n`
    logBox.textContent += 'Check that the path is valid and you have write permissions.\n'
    return false
  }

  return true
}

async function checkVenvLock() {
  const result = await window.ember.checkVenvLock(state.emberPath)
  if (result.locked) {
    const logBox = document.getElementById('install-log')
    logBox.textContent += '\n⚠ ' + result.message + '\n'
    return false
  }
  return true
}

async function runVenvStep() {
  const unlocked = await checkVenvLock()
  if (!unlocked) return false
  return runStep('venv')
}

async function runPipStep() {
  const unlocked = await checkVenvLock()
  if (!unlocked) return false
  document.getElementById('pip-time-warning').classList.remove('hidden')
  const ok = await runStep('pip')
  document.getElementById('pip-time-warning').classList.add('hidden')
  return ok
}

async function runDockerStep() {
  const daemon = await window.ember.checkDockerDaemon()
  if (!daemon.ok) {
    const logBox = document.getElementById('install-log')
    logBox.textContent += '⚠ Docker Desktop is not running.\n'
    logBox.textContent += 'Please start Docker Desktop, wait for "Engine running", then retry.\n'
    return false
  }
  return runStep('docker')
}

async function runStep(step) {
  const result = await window.ember.runInstallStep(step, state.emberPath)
  return result.ok
}

// AGPL acknowledgment — proceed to Done screen
document.getElementById('btn-agpl-acknowledge').addEventListener('click', async () => {
  const btn = document.getElementById('btn-agpl-acknowledge')
  btn.disabled = true
  await finishToDone(state.model)
  btn.disabled = false
})

// ---------------------------------------------------------------------------
// Optional Ollama speed settings (screen-ollama-fast). Shown before the Done
// screen when there is something to offer; the Welcome link opens the undo.
// ---------------------------------------------------------------------------

const OFAST_RESULTS = {
  'restart-failed': 'The settings are saved, but Ollama did not restart. Quit Ollama and open it again.',
  'write-failed': 'Could not change the Ollama settings. Nothing was changed.',
  partial: 'Could not change all the Ollama settings. Run the installer again to undo.',
}

// Where Continue, Not now and Keep go, and what Turn on or Remove does.
let ofastNext = null
let ofastAction = null

function showOllamaFast({ title, body, yes = null, no = null, action = null, next }) {
  ofastNext = next
  ofastAction = action
  document.getElementById('ofast-title').textContent = title
  document.getElementById('ofast-body').replaceChildren(...body.map((text) => {
    const p = document.createElement('p')
    p.textContent = text
    return p
  }))
  document.getElementById('ofast-status').textContent = ''
  for (const [id, label] of [['btn-ofast-yes', yes], ['btn-ofast-no', no]]) {
    const btn = document.getElementById(id)
    btn.classList.toggle('hidden', !label)
    btn.disabled = false
    if (label) btn.textContent = label
  }
  document.getElementById('btn-ofast-continue').classList.toggle('hidden', Boolean(yes))
  showScreen('screen-ollama-fast')
}

const ofastConflictText = (conflicts) =>
  `This computer already has its own value, so Ember did not change it: ${conflicts.map((c) => `${c.name}=${c.value}`).join(', ')}`

const showOllamaKept = (conflicts, next) =>
  showOllamaFast({ title: 'Ollama settings left as they are', body: [ofastConflictText(conflicts)], next })

const ofastResultText = (status, done) =>
  status === 'done' ? done : OFAST_RESULTS[status] || OFAST_RESULTS['write-failed']

function goToDone() {
  showScreen('screen-done')
  loadEmberVersion()
}

// model null: main reads the installed model from .env.
async function finishToDone(model) {
  let offer = { action: 'none' }
  try {
    offer = await window.ember.ollamaFastOffer(model, state.emberPath)
  } catch (err) {
    console.error('[ollama-fast] offer failed:', err)
  }

  if (offer.action === 'offer') {
    showOllamaFast({
      title: 'Make Ember faster on your graphics card',
      body: [
        'Ember can run much faster if Ollama stores conversation memory in a compressed format. On graphics cards with 8 GB of memory, this lets the model fit entirely on the card.',
        'What changes: two Ollama settings on this computer. They affect every app that uses Ollama here, not only Ember. Ollama will restart.',
        'The trade-off: answers can differ very slightly. Most people won\'t notice.',
        'You can undo this anytime by running the installer again.',
      ],
      yes: 'Turn on (recommended)',
      no: 'Not now',
      action: async () => {
        const { status } = await window.ember.ollamaFastApply(model, state.emberPath)
        return ofastResultText(status, 'Done. Ollama restarted with the new settings.')
      },
      next: goToDone,
    })
  } else if (offer.action === 'conflict') {
    showOllamaKept(offer.conflicts, goToDone)
  } else {
    goToDone()
  }
}

async function refreshOllamaUndoLink() {
  let available = false
  try {
    available = (await window.ember.ollamaFastUndoStatus()).available
  } catch (err) {
    console.error('[ollama-fast] undo status failed:', err)
  }
  document.getElementById('btn-ollama-fast-undo').classList.toggle('hidden', !available)
}

function leaveOllamaUndo() {
  showScreen('screen-welcome')
  refreshOllamaUndoLink()
}

document.getElementById('btn-ollama-fast-undo').addEventListener('click', () => {
  const link = document.getElementById('btn-ollama-fast-undo')
  guardClick(link, async () => {
    const status = await window.ember.ollamaFastUndoStatus()
    if (!status.remove.length) {
      if (!status.conflicts.length) return leaveOllamaUndo()
      showOllamaKept(status.conflicts, leaveOllamaUndo)
      return
    }
    showOllamaFast({
      title: 'Undo the Ollama speed settings',
      body: ['Ember turned these on earlier. Removing them affects every app that uses Ollama here. Ollama will restart.'],
      yes: 'Remove',
      no: 'Keep',
      action: async () => {
        const result = await window.ember.ollamaFastUndo()
        const text = ofastResultText(result.status, 'Settings removed. Ollama restarted.')
        return result.conflicts.length ? `${text} ${ofastConflictText(result.conflicts)}` : text
      },
      next: leaveOllamaUndo,
    })
  })
})

document.getElementById('btn-ofast-yes').addEventListener('click', async () => {
  const yes = document.getElementById('btn-ofast-yes')
  const no = document.getElementById('btn-ofast-no')
  const status = document.getElementById('ofast-status')
  await guardClick(yes, async () => {
    yes.disabled = true
    no.disabled = true
    status.textContent = 'Restarting Ollama...'
    status.textContent = await ofastAction()
  }, { errorEl: status, errorMsg: OFAST_RESULTS.partial })
  yes.classList.add('hidden')
  no.classList.add('hidden')
  document.getElementById('btn-ofast-continue').classList.remove('hidden')
})

for (const id of ['btn-ofast-no', 'btn-ofast-continue']) {
  document.getElementById(id).addEventListener('click', () => ofastNext())
}

// Launch Services — runs the full launcher script (Docker, SearXNG, API, browser)
document.getElementById('btn-launch-ember').addEventListener('click', () => {
  const btn = document.getElementById('btn-launch-ember')
  const launchStatus = document.getElementById('launch-status')

  guardClick(btn, async () => {
    btn.disabled = true
    btn.textContent = 'Launching...'
    launchStatus.style.display = ''
    launchStatus.textContent = 'Starting Docker, SearXNG, and the API — this may take a moment...'

    const result = await window.ember.launchEmber(state.emberPath)

    if (result.ok) {
      btn.textContent = 'Launched'
      launchStatus.textContent = 'Ember is starting up. A browser window will open when ready.'
      setTimeout(() => {
        btn.textContent = 'Launch Services'
        btn.disabled = false
        launchStatus.style.display = 'none'
      }, 10000)
    } else {
      btn.textContent = 'Launch Services'
      btn.disabled = false
      launchStatus.textContent = result.error || 'Launch failed. Try the Open Ember button instead.'
    }
  }, {
    errorEl: launchStatus,
    errorMsg: 'Launch failed. Try the Open Ember button instead.',
  })
})

// Open Ember: main opens the Tailscale Serve HTTPS name if it was set up,
// otherwise the local API. Not the bare tailnet IP: the API binds 127.0.0.1
// only, so nothing listens on <tailnet IP>:8000.
document.getElementById('btn-open-ember').addEventListener('click', () => {
  window.ember.openEmber()
})

document.getElementById('btn-retry-api').addEventListener('click', () => {
  const retryBtn = document.getElementById('btn-retry-api')
  const status = document.getElementById('done-status')

  guardClick(retryBtn, async () => {
    retryBtn.disabled = true
    retryBtn.textContent = 'Retrying...'
    status.textContent = 'Restarting the API...'
    document.getElementById('done-troubleshooting').classList.add('hidden')

    await window.ember.startApi(state.emberPath)

    const host = state.host || '127.0.0.1'
    let healthy = false
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 3000))
      const check = await window.ember.checkApiHealth(host)
      if (check.ok) { healthy = true; break }
      status.textContent = `Waiting for Ember to start... (${(i + 1) * 3}s)`
    }

    retryBtn.disabled = false
    retryBtn.textContent = 'Try Again'

    if (healthy) {
      document.getElementById('done-title').textContent = "You're all set."
      document.getElementById('done-voice').textContent = '"I\'m ready. Let\'s begin."'
      status.textContent = 'Ember is running.'
      retryBtn.style.display = 'none'
    } else {
      status.textContent = "Still not responding. Check the hints below and try again."
      document.getElementById('done-troubleshooting').classList.remove('hidden')
    }
  }, {
    errorEl: status,
    errorMsg: 'Could not restart the API — please try again.',
  })
})

// ---------------------------------------------------------------------------
// Update screen — cute touches: rotating voice line, row animations,
// changelog notes, a milestone easter egg, and a post-update celebration.
// ---------------------------------------------------------------------------

const UPDATE_VOICE_LINES = [
  '"I found some updates."',
  '"Fresh logs for the fire."',
  '"Ooh, something new came in."',
  '"Tidying up — back in a sec."',
  '"Patches arrived. Let me try them on."',
  '"Hi. New version time."',
]
const UPDATE_VOICE_MILESTONE = '"Tenth time you\'ve topped me up. Hi, again."'

function pickUpdateVoiceLine(count) {
  if (count > 0 && count % 10 === 0) return UPDATE_VOICE_MILESTONE
  return UPDATE_VOICE_LINES[Math.floor(Math.random() * UPDATE_VOICE_LINES.length)]
}

// Cached most-recent update info — used by the celebration card after a
// successful run to show "you're on vX.Y.Z, and here's what's new".
let lastUpdateInfo = null

// Populate the update screen from a check-all-updates response: show the
// rows that actually have updates, fill versions and changelog notes, reset
// any prior in-progress/done visual state, pick a voice line, and bump the
// persistent counter used for the milestone easter egg.
function prepareUpdateScreen(updates) {
  const rows = ['backend', 'ui', 'installer']

  for (const r of rows) {
    const row = document.getElementById(`update-row-${r}`)
    if (!row) continue
    row.classList.add('hidden')
    row.classList.remove('in-progress', 'done')
    const icon = row.querySelector('.update-icon')
    if (icon && icon.dataset.default) icon.textContent = icon.dataset.default
    const note = document.getElementById(`update-${r}-note`)
    if (note) note.textContent = ''
  }
  // An earlier Update All in this session left its button and log behind.
  const runBtn = document.getElementById('btn-run-update-all')
  runBtn.disabled = false
  runBtn.textContent = 'Update All'
  const runLog = document.getElementById('update-all-log')
  runLog.textContent = ''
  runLog.classList.add('hidden')

  for (const r of rows) {
    const info = updates[r]
    if (!info?.hasUpdate) continue
    const row = document.getElementById(`update-row-${r}`)
    row.classList.remove('hidden')
    document.getElementById(`update-${r}-installed`).textContent = info.installed
    document.getElementById(`update-${r}-latest`).textContent = info.latest
    const note = document.getElementById(`update-${r}-note`)
    if (note && info.notes) note.textContent = `\u201C${info.notes}\u201D`
  }

  const count = Number(localStorage.getItem('ember:update-count') || '0') + 1
  localStorage.setItem('ember:update-count', String(count))
  document.getElementById('update-voice').textContent = pickUpdateVoiceLine(count)

  lastUpdateInfo = updates

  // Load release notes panel (fire-and-forget — non-blocking)
  loadReleaseNotes()
}

async function loadReleaseNotes() {
  const panel = document.getElementById('release-notes-panel')
  const content = document.getElementById('release-notes-content')
  try {
    const result = await window.ember.getReleaseNotes()
    if (result.ok && result.html.trim()) {
      // Trust boundary: this is the ONE intentional HTML sink. result.html comes
      // from release_notes.html, a static file we author and bundle into the asar
      // (see get-release-notes in main.js) — not from network or user input. Every
      // other dynamic value in this renderer is inserted via textContent. Do not
      // route remote or user-supplied content through here without sanitizing.
      content.innerHTML = result.html
      panel.classList.remove('hidden')
    } else {
      panel.classList.add('hidden')
    }
  } catch {
    panel.classList.add('hidden')
  }
}

// Hold the celebration overlay for `durationMs` after a successful update.
function showCelebration({ version, bullet, durationMs = 8000 }) {
  return new Promise((resolve) => {
    const card = document.getElementById('update-celebration')
    const versionEl = document.getElementById('celebration-version')
    const bulletEl = document.getElementById('celebration-bullet')
    versionEl.textContent = version || ''
    bulletEl.textContent = bullet ? `\u201C${bullet}\u201D` : ''
    card.classList.remove('hidden')
    setTimeout(() => {
      card.classList.add('hidden')
      resolve()
    }, durationMs)
  })
}

// Build the celebration summary from the cached updates. Prefer backend info
// (most user-visible), then UI, then installer.
function celebrationSummary() {
  if (!lastUpdateInfo) return { version: '', bullet: '' }
  if (lastUpdateInfo.backend?.hasUpdate) {
    return { version: lastUpdateInfo.backend.latest, bullet: lastUpdateInfo.backend.notes }
  }
  if (lastUpdateInfo.ui?.hasUpdate) {
    return { version: lastUpdateInfo.ui.latest, bullet: lastUpdateInfo.ui.notes }
  }
  return { version: lastUpdateInfo.installer?.latest, bullet: lastUpdateInfo.installer?.notes }
}

function markUpdateRowInProgress(name) {
  const row = document.getElementById(`update-row-${name}`)
  if (!row || row.classList.contains('hidden')) return
  row.classList.add('in-progress')
  row.classList.remove('done')
  const icon = row.querySelector('.update-icon')
  if (icon) icon.textContent = '🔥'
}

function markUpdateRowDone(name) {
  const row = document.getElementById(`update-row-${name}`)
  if (!row || row.classList.contains('hidden')) return
  row.classList.remove('in-progress')
  row.classList.add('done')
  const icon = row.querySelector('.update-icon')
  if (icon) icon.textContent = '✨'
}

// A row whose update ran but did not finish: neither in progress nor done,
// its icon back to the default, and the reason in its note.
function markUpdateRowUnfinished(name, reason) {
  const row = document.getElementById(`update-row-${name}`)
  if (!row || row.classList.contains('hidden')) return
  row.classList.remove('in-progress', 'done')
  const icon = row.querySelector('.update-icon')
  if (icon && icon.dataset.default) icon.textContent = icon.dataset.default
  const note = document.getElementById(`update-${name}-note`)
  if (note) note.textContent = reason
}

// What an update check shows: 'updates', 'current' or 'unreachable'. The
// backend and UI rows target the pin, which needs no GitHub API answer (Update
// All uses git), so an unreachable API never hides an update that was found;
// it only explains finding none.
function updateCheckOutcome(updates) {
  const anyUpdate = updates.installer.hasUpdate || updates.backend.hasUpdate || updates.ui.hasUpdate
  if (anyUpdate) return 'updates'
  return updates.reachable ? 'current' : 'unreachable'
}

document.getElementById('btn-check-ember-update').addEventListener('click', () => {
  const btn = document.getElementById('btn-check-ember-update')
  const info = document.getElementById('ember-update-info')
  const msg = document.getElementById('ember-update-msg')

  guardClick(btn, async () => {
    btn.disabled = true
    btn.textContent = 'Checking...'

    const updates = await window.ember.checkAllUpdates(state.host)

    btn.disabled = false
    btn.textContent = 'Check for updates'

    const outcome = updateCheckOutcome(updates)
    if (outcome === 'unreachable') {
      info.classList.remove('hidden')
      msg.textContent = 'Update check unavailable — could not reach GitHub.'
      return
    }

    if (outcome === 'updates') {
      prepareUpdateScreen(updates)
      pendingUpdates = {
        backend: updates.backend.hasUpdate,
        ui: updates.ui.hasUpdate,
        installer: updates.installer.hasUpdate,
      }
      showScreen('screen-update')
    } else {
      info.classList.remove('hidden')
      msg.textContent = 'Everything is up to date.'
    }
  }, {
    errorEl: msg,
    errorMsg: 'Update check failed — please try again.',
  })
})

// The note under the Done screen's status after its UI rebuild: a failure's
// reason, or a successful build's warning. A failed npm ci most often means
// Node.js is missing, so its reason keeps that hint.
function doneUiNoteText(result) {
  if (result.ok) return result.warning || ''
  if (!result.error) return ''
  return result.stage === 'ui-npm' ? `${result.error} Check that Node.js is installed, then try again.` : result.error
}

async function loadEmberVersion() {
  const title = document.getElementById('done-title')
  const voice = document.getElementById('done-voice')
  const status = document.getElementById('done-status')
  const btn = document.getElementById('btn-open-ember')
  const launchBtn = document.getElementById('btn-launch-ember')

  // Launch button is always available — the launcher script handles everything
  launchBtn.disabled = false

  // A note from an earlier visit (a refused rebuild since fixed by an update)
  // no longer applies.
  const uiNote = document.getElementById('done-ui-note')
  uiNote.textContent = ''
  uiNote.classList.add('hidden')

  status.textContent = 'Checking Ember interface...'
  const uiCheck = await window.ember.checkUiBuilt()
  if (!uiCheck.ok) {
    title.textContent = "Almost there."
    voice.textContent = '"My interface didn\'t build correctly. Let me try again."'
    status.textContent = "Ember's interface is missing. Rebuilding..."
    const rebuildResult = await window.ember.runInstallStep('build-ui', state.emberPath)
    // There is no install log on this screen, so the build's own reason (a
    // refused move, a clone kept aside, a developer clone built as it stands)
    // is shown here.
    const reason = doneUiNoteText(rebuildResult)
    if (reason) {
      uiNote.textContent = reason
      uiNote.classList.remove('hidden')
    }
    if (!rebuildResult.ok) {
      status.textContent = reason
        ? 'Interface build failed. The reason is below.'
        : "Interface build failed. Try reinstalling or check that Node.js is installed."
      btn.disabled = false
      document.getElementById('btn-retry-api').style.display = ''
      document.getElementById('done-troubleshooting').classList.remove('hidden')
      return
    }
  }

  // BUG-011: Check Docker readiness before starting services.
  // Docker Desktop can take 30-60s to become usable after launch.
  const host = state.host || '127.0.0.1'
  const alreadyRunning = await window.ember.checkApiHealth(host)

  if (alreadyRunning.ok) {
    status.textContent = 'Ember is already running.'
  } else {
    // Poll Docker daemon readiness — up to 60s (20 × 3s)
    status.textContent = 'Checking Docker...'
    let dockerReady = false
    for (let i = 0; i < 20; i++) {
      const dockerCheck = await window.ember.checkDockerDaemon()
      if (dockerCheck.ok) {
        dockerReady = true
        break
      }
      status.textContent = `Waiting for Docker to start... (${(i + 1) * 3}s)`
      await new Promise((r) => setTimeout(r, 3000))
    }

    if (!dockerReady) {
      title.textContent = "Almost there."
      voice.textContent = '"Docker isn\'t responding — I need it to run."'
      status.textContent = "Docker didn't start within 60 seconds. Open Docker Desktop manually and try again."
      btn.disabled = false
      document.getElementById('btn-retry-api').style.display = ''
      document.getElementById('done-troubleshooting').classList.remove('hidden')
      document.getElementById('ember-version-label').textContent = 'not started'

      const platform = await window.ember.getPlatform()
      if (platform === 'darwin') document.getElementById('done-gatekeeper-note')?.classList.remove('hidden')
      document.getElementById('startup-task-row').classList.remove('hidden')
      const current = await window.ember.getStartupTask()
      document.getElementById('startup-task-toggle').checked = current.enabled
      return
    }

    // Daemon is up, but containers may still be pulling/starting. Poll container readiness
    // so the API doesn't spawn before retrieval services accept requests.
    status.textContent = 'Checking services...'
    let containersReady = false
    for (let i = 0; i < 20; i++) {
      const c = await window.ember.checkDockerContainers(state.emberPath)
      if (c.ok) { containersReady = true; break }
      status.textContent = `Waiting for services to start... (${(i + 1) * 3}s)`
      await new Promise((r) => setTimeout(r, 3000))
    }
    if (!containersReady) {
      title.textContent = "Almost there."
      voice.textContent = '"My services aren\'t running yet."'
      status.textContent = "Docker services didn't start within 60 seconds. Try relaunching Ember."
      btn.disabled = false
      document.getElementById('btn-retry-api').style.display = ''
      document.getElementById('done-troubleshooting').classList.remove('hidden')
      document.getElementById('ember-version-label').textContent = 'not started'
      return
    }

    status.textContent = 'Starting Ember...'
    await window.ember.startApi(state.emberPath)
  }

  // Poll health check every 3 seconds, up to 120 seconds (BUG-011)
  const maxAttempts = 40
  let healthy = false

  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((r) => setTimeout(r, 3000))
    const check = await window.ember.checkApiHealth(host)
    if (check.ok) {
      healthy = true
      break
    }
    status.textContent = `Waiting for Ember to start... (${(i + 1) * 3}s)`
  }

  if (healthy) {
    title.textContent = "You're all set."
    voice.textContent = '"I\'m ready. Let\'s begin."'
    status.textContent = 'Ember is running.'
    btn.disabled = false
    document.getElementById('btn-retry-api').style.display = 'none'
    document.getElementById('done-troubleshooting').classList.add('hidden')

    // Load version info only after API is confirmed running
    const result = await window.ember.checkEmberUpdate()
    document.getElementById('ember-version-label').textContent = result.installed || 'unknown'

    const storage = await window.ember.getVaultStorage(host)
    if (storage && storage.current_human) {
      document.getElementById('vault-current-size').textContent = storage.current_human
      document.getElementById('vault-projected-size').textContent = storage.projected_30d_human || 'unknown'
      document.getElementById('vault-storage-row').classList.remove('hidden')
    }
  } else {
    title.textContent = "Almost there."
    voice.textContent = '"I\'m ready — I just need a little help starting up."'
    status.textContent = "Ember didn't start within 120 seconds. You can try starting it manually, or use Launch Services."
    btn.disabled = false
    document.getElementById('btn-retry-api').style.display = ''
    document.getElementById('done-troubleshooting').classList.remove('hidden')
    document.getElementById('ember-version-label').textContent = 'not started'

    try {
      const { tail } = await window.ember.getApiStartupLogTail()
      if (tail) {
        const pre = document.getElementById('api-startup-log-tail')
        const label = document.getElementById('api-startup-log-label')
        pre.textContent = tail
        pre.classList.remove('hidden')
        if (label) label.hidden = false
      }
    } catch {}
  }

  const platform = await window.ember.getPlatform()
  const gatekeeperNote = document.getElementById('done-gatekeeper-note')
  if (gatekeeperNote && platform === 'darwin') {
    gatekeeperNote.classList.remove('hidden')
  }

  const startupRow = document.getElementById('startup-task-row')
  const startupToggle = document.getElementById('startup-task-toggle')
  startupRow.classList.remove('hidden')

  const current = await window.ember.getStartupTask()
  if (!current.enabled) {
    // Auto-register startup task on first install so the API starts at login.
    // Uses watchdog.py (crash recovery, signal-based restart/stop).
    const autoResult = await window.ember.setStartupTask(state.emberPath, true)
    startupToggle.checked = autoResult.ok
    if (autoResult.ok) {
      document.getElementById('startup-task-status').textContent = 'Ember will start automatically at logon.'
    }
  } else {
    startupToggle.checked = true
  }
}

document.getElementById('startup-task-toggle').addEventListener('change', async (e) => {
  const statusEl = document.getElementById('startup-task-status')
  const result = await window.ember.setStartupTask(state.emberPath, e.target.checked)
  if (result.ok) {
    statusEl.textContent = e.target.checked
      ? 'Ember will start automatically at logon.'
      : 'Automatic startup disabled.'
  } else {
    statusEl.textContent = result.error || 'Failed to update startup setting.'
    e.target.checked = !e.target.checked // revert
  }
})

function startMatrixRain(canvas) {
  const ctx = canvas.getContext('2d')
  canvas.width = window.innerWidth
  canvas.height = window.innerHeight

  // Ember-flavored character pool — code glyphs + cute symbols
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789@#$%&*<>/|~'
    + '\u2665\u2665\u2665'       // ♥ hearts (weighted)
    + '\uD83D\uDC31'             // 🐱 kitty
    + '\uD83D\uDC8E\uD83D\uDC8E' // 💎 gems (weighted)
    + '\u2728'                    // ✨ sparkles
    + '\uD83D\uDD25'             // 🔥 fire
  const fontSize = 15
  const columns = Math.floor(canvas.width / fontSize)
  const drops = new Array(columns).fill(0).map(() => Math.random() * -15)

  function draw() {
    // Heavier trail fade = more visible columns, DOS-like persistence
    ctx.fillStyle = 'rgba(0, 0, 0, 0.04)'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.font = `${fontSize}px monospace`

    for (let i = 0; i < drops.length; i++) {
      const charArr = [...chars]
      const char = charArr[Math.floor(Math.random() * charArr.length)]
      const x = i * fontSize
      const y = drops[i] * fontSize

      // Lead character is bright white-orange, trail is warm amber
      ctx.fillStyle = Math.random() > 0.92 ? '#ffd700' : '#ff8c00'
      ctx.fillText(char, x, y)

      if (y > canvas.height && Math.random() > 0.98) {
        drops[i] = 0
      }
      drops[i]++
    }
  }

  // Slower frame rate = more deliberate, CRT/DOS feel
  return setInterval(draw, 55)
}

function typeText(element, text, charDelay = 65) {
  return new Promise((resolve) => {
    let i = 0
    element.textContent = ''
    const interval = setInterval(() => {
      if (i < text.length) {
        element.textContent += text[i]
        i++
      } else {
        clearInterval(interval)
        resolve()
      }
    }, charDelay)
  })
}

let matrixPlayed = false
let matrixSkipped = false

async function playMatrixEasterEgg() {
  const overlay = document.getElementById('matrix-overlay')
  const canvas = document.getElementById('matrix-canvas')
  const textEl = document.getElementById('matrix-text')
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))

  matrixSkipped = false
  const onEsc = (e) => {
    if (e.key === 'Escape') matrixSkipped = true
  }
  document.addEventListener('keydown', onEsc)

  // Cancellable wait — resolves early if ESC was pressed
  const cancellableWait = (ms) => new Promise((resolve) => {
    const start = Date.now()
    const check = setInterval(() => {
      if (matrixSkipped || Date.now() - start >= ms) {
        clearInterval(check)
        resolve()
      }
    }, 50)
  })

  function cleanup(rainId) {
    clearInterval(rainId)
    overlay.classList.add('hidden')
    window.ember.setFullscreen(false)
    document.removeEventListener('keydown', onEsc)
    matrixPlayed = true
  }

  // Go fullscreen + show overlay (fullscreen is best-effort — animation works without it)
  try { await window.ember.setFullscreen(true) } catch {}
  overlay.classList.remove('hidden')
  textEl.textContent = ''
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-label', 'Developer mode easter egg animation. Press Escape to skip.')

  let rainInterval = startMatrixRain(canvas)
  await cancellableWait(4000)
  if (matrixSkipped) { cleanup(rainInterval); return }

  clearInterval(rainInterval)
  const ctx = canvas.getContext('2d')
  for (let i = 0; i < 12; i++) {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.15)'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    await cancellableWait(60)
    if (matrixSkipped) { cleanup(0); return }
  }
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, canvas.width, canvas.height)

  await cancellableWait(400)
  if (matrixSkipped) { cleanup(0); return }
  await typeText(textEl, 'Why did you download an installer if you\'re such a cool hacker?')
  if (matrixSkipped) { cleanup(0); return }

  // Phase 3: Blinking cursor after the text — like a terminal prompt
  const cursor = document.createElement('span')
  cursor.className = 'matrix-cursor'
  cursor.textContent = '\u2588' // full block character
  textEl.appendChild(cursor)

  await cancellableWait(5000)
  if (matrixSkipped) { cleanup(0); return }

  textEl.textContent = ''
  rainInterval = startMatrixRain(canvas)
  await cancellableWait(3000)

  // Clean up — exit fullscreen, hide overlay
  cleanup(rainInterval)
}

// Developer mode toggles — both the Done screen and Update screen toggles
// share the same Matrix animation and apply logic.
document.querySelectorAll('.dev-mode-trigger, #dev-mode-toggle').forEach((toggle) => {
  toggle.addEventListener('change', async (e) => {
    const section = e.target.closest('.dev-mode-section') || e.target.closest('section')
    const panel = section.querySelector('.dev-mode-panel')
    if (e.target.checked) {
      if (!matrixPlayed) {
        try {
          await playMatrixEasterEgg()
        } catch (err) {
          console.error('[Matrix] Animation failed, skipping:', err)
          matrixPlayed = true
          const overlay = document.getElementById('matrix-overlay')
          overlay.classList.add('hidden')
          try { window.ember.setFullscreen(false) } catch {}
        }
      }
      if (panel) panel.classList.remove('hidden')
    } else {
      if (panel) panel.classList.add('hidden')
    }
  })
})

// Apply developer mode — works from both Done and Update screen panels.
document.querySelectorAll('.dev-mode-apply-btn, #btn-apply-dev-mode').forEach((btn) => {
  btn.addEventListener('click', () => {
    const section = btn.closest('.dev-mode-panel') || btn.closest('.dev-mode-section')
    // Resolve field IDs — data attributes for the update screen, hardcoded for Done
    const demoId = btn.dataset.demo || 'dev-vault-demo'
    const testId = btn.dataset.test || 'dev-vault-test'
    const statusId = btn.dataset.status || 'dev-mode-status'

    const statusEl = document.getElementById(statusId)
    const demoVault = document.getElementById(demoId).value.trim()
    const testVault = document.getElementById(testId).value.trim()

    if (!demoVault || !testVault) {
      statusEl.textContent = 'Both vault paths are required.'
      return
    }

    guardClick(btn, async () => {
      btn.disabled = true
      btn.textContent = 'Applying...'
      statusEl.textContent = ''

      const result = await window.ember.setupDevMode(state.emberPath, demoVault, testVault)

      if (result.ok) {
        btn.textContent = 'Applied'
        statusEl.textContent = 'Developer mode enabled. Vault directories created.'
      } else {
        btn.textContent = 'Apply'
        btn.disabled = false
        statusEl.textContent = result.error || 'Failed to set up developer mode.'
      }
    }, {
      errorEl: statusEl,
      errorMsg: 'Failed to set up developer mode.',
    })
  })
})

window.ember.onInstallerUpdateAvailable((data) => {
  // Don't show the top banner on launch — updates are surfaced via the
  // subtle Welcome-screen banner from checkAllUpdates() instead.
  state.installerUpdateVersion = data.version
})

// Fixed notice for a rejected download call: no error text from the updater or
// the IPC layer is shown. A stalled download is a manual result from main.
const INSTALLER_FAILED_MESSAGE = 'The installer update failed. Download the latest installer from the GitHub Releases page.'

// Download the installer update. Resolves { ok: true } once the update is
// downloaded, or a manual result { ok: false, manual: true, message }.
function downloadInstallerUpdate(onProgress) {
  return new Promise((resolve) => {
    const finish = (result) => {
      window.ember.removeAllListeners('installer-download-progress')
      window.ember.removeAllListeners('installer-update-downloaded')
      resolve(result)
    }
    window.ember.onInstallerDownloadProgress((data) => onProgress(data.percent))
    window.ember.onInstallerUpdateDownloaded(() => finish({ ok: true }))
    window.ember.downloadInstallerUpdate().then(
      finish,
      () => finish({ ok: false, manual: true, message: INSTALLER_FAILED_MESSAGE }),
    )
  })
}

// Tell the user on the Done screen that the installer has to be updated by
// hand, with a link to the Releases page (its URL is on the link in index.html).
function showInstallerUpdateNotice(text) {
  document.getElementById('done-installer-update-text').textContent = text
  document.getElementById('done-installer-update-note').classList.remove('hidden')
}

document.getElementById('btn-open-installer-releases').addEventListener('click', (e) => {
  e.preventDefault()
  window.ember.openUrl(e.currentTarget.dataset.url)
})

document.getElementById('btn-installer-update').addEventListener('click', () => {
  const btn = document.getElementById('btn-installer-update')
  const text = document.getElementById('installer-update-text')

  guardClick(btn, async () => {
    btn.disabled = true
    btn.textContent = 'Downloading...'
    const result = await downloadInstallerUpdate((percent) => {
      btn.textContent = `Downloading ${percent}%`
    })
    if (!result.ok) {
      text.textContent = result.message
      btn.textContent = 'Update & Restart'
      btn.disabled = false
      return
    }
    text.textContent = 'Update downloaded. Restarting...'
    btn.textContent = 'Restarting...'
    setTimeout(() => window.ember.installInstallerUpdate(), 1000)
  }, {
    errorEl: text,
    errorMsg: 'Download failed — please try again.',
  })
})

document.getElementById('btn-skip-update').addEventListener('click', () => {
  showScreen('screen-welcome')
})

// "View updates" button on the Welcome screen banner — navigates to the
// update screen using the stashed boot-time update data.
document.getElementById('btn-view-updates').addEventListener('click', () => {
  if (!cachedBootUpdates) return
  prepareUpdateScreen(cachedBootUpdates)
  pendingUpdates = {
    backend: cachedBootUpdates.backend.hasUpdate,
    ui: cachedBootUpdates.ui.hasUpdate,
    installer: cachedBootUpdates.installer.hasUpdate,
  }
  showScreen('screen-update')
})

let pendingUpdates = null
let cachedBootUpdates = null

document.getElementById('btn-run-update-all').addEventListener('click', () => {
  if (!pendingUpdates) return
  const btn = document.getElementById('btn-run-update-all')
  const logBox = document.getElementById('update-all-log')

  guardClick(btn, async () => {
    btn.disabled = true
    btn.textContent = 'Updating...'

    logBox.classList.remove('hidden')
    logBox.textContent = ''

    // Animate the row icons in response to stage markers in the log stream.
    let currentStage = null
    const advanceTo = (stage) => {
      if (currentStage === stage) return
      if (currentStage) markUpdateRowDone(currentStage)
      currentStage = stage
      markUpdateRowInProgress(stage)
    }

    window.ember.onUpdateAllLog((text) => {
      logBox.textContent += text
      logBox.scrollTop = logBox.scrollHeight
      if (/Updating Ember backend/i.test(text)) advanceTo('backend')
      else if (/Updating Ember UI|Updating UI|Building UI/i.test(text)) advanceTo('ui')
    })

    const result = await window.ember.runAllUpdates(pendingUpdates, state.host)
    window.ember.removeAllListeners('update-all-log')

    if (result.ok) {
      // Finish the currently in-progress row, and mark any visible rows the
      // log markers never touched as done too (defensive — some stages don't
      // emit a distinctive marker). An installer update still to download is
      // marked from the download's result below, not here.
      if (currentStage) markUpdateRowDone(currentStage)
      const finished = result.needsInstallerUpdate ? ['backend', 'ui'] : ['backend', 'ui', 'installer']
      for (const r of finished) {
        const row = document.getElementById(`update-row-${r}`)
        if (row && !row.classList.contains('hidden') && !row.classList.contains('done')) {
          markUpdateRowDone(r)
        }
      }

      // A backend setup (pip, docker, API restart) that did not finish is not
      // recorded, so the next update check offers it again. The backend row
      // stays not done, there is no celebration, and the screen stays put.
      const setupUnfinished = Boolean(result.backendSetup && !result.backendSetup.ok)
      if (setupUnfinished) {
        markUpdateRowUnfinished('backend', 'The setup did not finish. The next update check offers it again.')
        logBox.textContent += '\nThe backend setup did not finish. The next update check offers it again.\n'
      } else {
        const summary = celebrationSummary()
        await showCelebration({ version: summary.version, bullet: summary.bullet, durationMs: 8000 })
      }

      if (result.needsInstallerUpdate) {
        logBox.textContent += '\nBackend and UI updated. Downloading installer update...\n'
        btn.textContent = 'Downloading...'
        markUpdateRowInProgress('installer')
        const download = await downloadInstallerUpdate((percent) => {
          btn.textContent = `Downloading ${percent}%`
        })
        if (download.ok) {
          markUpdateRowDone('installer')
          logBox.textContent += 'Installer update downloaded. Restarting...\n'
          btn.textContent = 'Restarting...'
          window.ember.installInstallerUpdate()
          return
        }
        logBox.textContent += `\n${download.message}\n`
        showInstallerUpdateNotice(download.message)
      } else if (setupUnfinished) {
        btn.textContent = 'Try Again'
        btn.disabled = false
        return
      } else {
        logBox.textContent += '\nAll updates applied. Starting Ember...\n'
      }
      btn.textContent = 'Done'
      await finishToDone(null)
    } else {
      // The reason comes from the result; each one names what failed.
      logBox.textContent += result.error
        ? `\n${result.error}\n`
        : `\nUpdate failed at stage: ${result.stage || 'unknown'}\n`
      btn.textContent = 'Failed'
      btn.disabled = false
    }
  }, {
    errorEl: logBox,
    errorMsg: 'Update failed — please try again.',
    onError: () => window.ember.removeAllListeners('update-all-log'),
  })
})

document.getElementById('btn-check-installer-update').addEventListener('click', async () => {
  const btn = document.getElementById('btn-check-installer-update')
  const status = document.getElementById('installer-update-status')
  btn.disabled = true
  btn.textContent = 'Checking...'
  status.textContent = ''

  try {
    const result = await window.ember.checkForUpdate()
    if (result.hasUpdate) {
      status.textContent = `Ember ${result.latestTag} available!`
    } else {
      status.textContent = 'You have the latest version.'
    }
  } catch {
    status.textContent = 'Could not check for updates.'
  }

  btn.disabled = false
  btn.textContent = 'Check for Ember updates'
})

// Boot sequence:
//   1. If an existing ember-2 install is found, check all three repos for updates.
//   2. If any update was found (updateCheckOutcome, even with GitHub
//      unreachable: the backend and UI target the pin), show the update
//      banner on Welcome; the user opens the Update screen from it.
//   3. Show the Welcome screen and begin preloading data (install dir, vault,
//      models) in the background so later screens render instantly.
async function init() {
  const demoMode = await window.ember.getDemoMode()
  if (demoMode) {
    document.getElementById('demo-badge').classList.remove('hidden')
    // Demo/dev-only test seam: lets e2e drive the render path with crafted input
    // to prove dynamic values are escaped. Never exposed in packaged builds.
    window.__emberTest = { buildModelCard, addRawInstallLogListener, updateCheckOutcome, existingUpdateFailureText, cloneFailureText, doneUiNoteText }
  }

  const emberPath = await window.ember.getEmberPath()
  if (emberPath) state.emberPath = emberPath

  if (emberPath) {
    // Boot-time update check is best-effort: a rejection here must never keep
    // the installer from rendering the Welcome screen (see issue #12).
    try {
      const updates = await window.ember.checkAllUpdates(state.host)

      if (updateCheckOutcome(updates) === 'updates') {
        // Stash update info and don't auto-navigate to the update screen.
        // Instead show a subtle banner on Welcome and let the user decide.
        cachedBootUpdates = updates
        document.getElementById('update-available-banner').classList.remove('hidden')
      }
    } catch {
      // Leave the banner hidden and fall through to the normal Welcome flow.
    }
  }

  // Normal flow — check prerequisites
  showScreen('screen-welcome')
  preloadScreenData()
}

// Pre-load data so install-location, vault, and model screens are ready
// when the user reaches them.  Called from init() in both the update and
// normal branches so it runs regardless of which screen we land on first.
function preloadScreenData() {
  initInstallDir()
  initVaultPath()
  initOllamaModelsPath()
  checkPrerequisites()
  readGpuMemoryWarning()
  loadModels()
  refreshOllamaUndoLink()
}

init()
