const { app, BrowserWindow, ipcMain, dialog, shell, screen } = require('electron')
const path = require('path')
const fs = require('fs')
const { spawn, execSync } = require('child_process')
const https = require('https')
const http = require('http')
const os = require('os')
const { isNewer, displayVersion, vPrefixed } = require('./lib/version')
const { intersectsDisplay } = require('./lib/park')
const { releaseSummary } = require('./lib/notes')
const { buildEnvFile, envValue } = require('./lib/env')
const { uiSourceDir, uiTargetDir, uiIndexFile, venvPython } = require('./lib/paths')
const { cloneRepo, DEFAULT_BACKEND_REPO_URL } = require('./exec/clone')
const { run } = require('./exec/run')
const { readApiKey, uiBuildEnvWithKey } = require('./exec/api-key')
const { redactSecrets } = require('./lib/redact')
const { isAllowedExternalUrl, parseServeStatus, parseTailscaleDns, tailnetHostFromDnsName } = require('./lib/external-url')
const { EventEmitter } = require('events')
const { downloadInstallerUpdate, isManualPlatform, manualResult } = require('./lib/installer-update')
const { API_PKILL_PATTERN, apiSpawnSpec } = require('./lib/api-launch')
const { releaseTag, rowInstalled } = require('./lib/release-pin')
const { releaseFromResponse } = require('./lib/github-release')
const { OLLAMA_MIN_VERSION, meetsOllamaFloor, parseOllamaVersion, ollamaFloorRefusal, pullBehindFloor } = require('./lib/ollama-version')
const { PYTHON_MIN_VERSION, withPythonFloor } = require('./lib/python-version')
const { isCloudSyncedPath } = require('./lib/cloud-folder')
const { moveToTag } = require('./exec/move-to-tag')
const { freshInstall } = require('./exec/fresh-install')
const { uiUpdateAction, backendUpdateAction, logStays } = require('./exec/pin-action')
const { installedBackendVersion, installedUiVersion, recordBackendSetup } = require('./exec/installed')
const { runBackendSetup } = require('./exec/backend-setup')
const { uiToPin, uiNeedsBuild, uiBuildIsPin } = require('./exec/ui-to-pin')
const { buildAndServeUi } = require('./exec/ui-build')
const { createExclusive } = require('./lib/exclusive')
const { TIMEOUTS } = require('./exec/limits')
const { createOllamaTuning, createSystemIo } = require('./exec/ollama-tuning')
const { checkGpuMemory } = require('./exec/gpu-memory')
const { gpuWarning } = require('./lib/gpu-memory')

// The ember-2 / ember-2-ui release tag this installer clones and updates to,
// and its version as the update rows show it.
const EMBER_TAG = releaseTag(require('../package.json'))
const EMBER_VERSION = displayVersion(EMBER_TAG)

// One clone, move, build or update at a time (src/lib/exclusive.js). A
// handler wrapped in locked() refuses while another runs and resolves
// { ok: false, busy: true, error }; the renderer shows the error. Every
// command run under the lock has a time limit (src/exec/limits.js), so one
// that hangs cannot hold it until the app restarts.
const exclusive = createExclusive()
const locked = (label, handler) => (...args) => exclusive(label, () => handler(...args))

// A launch failure is logged, not left as an unhandled rejection in main.
const openExternalSafe = (url) => shell.openExternal(url).catch((e) => {
  console.warn(`[open-external] Could not open ${url}: ${e.message}`)
})
// Asked of Tailscale at click time, so a Serve reset or logged out since setup
// is not opened, and one already up after an installer restart is. Replaced in
// demo mode.
let probeServeHost = async () => parseServeStatus(await run('tailscale', ['serve', 'status', '--json']))
const emberUrl = async () => {
  const host = await probeServeHost()
  return host ? `https://${host}` : 'http://localhost:8000'
}

// Backend actions (backendUpdateAction in src/exec/pin-action.js) that an
// update acts on: 'update' moves the clone and then runs the setup, 'finish'
// runs a setup that never completed.
const backendNeedsSetup = (action) => action === 'update' || action === 'finish'

// Move the backend clone to the pin when it needs it. version.json is reset:
// older installers rewrote it. Resolves { ok: true, action } or moveToTag's
// { ok: false, error }; the caller runs setUpBackend when backendNeedsSetup.
async function moveBackendToPin(emberPath, log) {
  const action = await backendUpdateAction({ emberPath, tag: EMBER_TAG })
  logStays('ember-2', action, installedBackendVersion(emberPath), EMBER_TAG, log)
  if (action !== 'update') return { ok: true, action }
  const r = await moveToTag({
    cwd: emberPath, tag: EMBER_TAG, url: DEFAULT_BACKEND_REPO_URL, onData: log, resetFiles: ['version.json'],
  })
  return r.ok ? { ok: true, action } : r
}

// The running API's /api/health answer, or null when it does not answer.
function apiHealth(host) {
  return new Promise((resolve) => {
    const req = http.get(`http://${host || '127.0.0.1'}:8000/api/health`, { timeout: 3000 }, (res) => {
      let data = ''
      res.on('data', (d) => (data += d))
      res.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { resolve(null) }
      })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { req.destroy(); resolve(null) })
  })
}

// The real commands for runBackendSetup (src/exec/backend-setup.js), each
// resolving true on success. The old API is stopped before the docker restart
// so a lingering uvicorn cannot win the port-8000 bind race, and the restart
// succeeds only when the new API answers with the version on disk.
function backendSetupSteps(emberPath, host, log) {
  const isWin = process.platform === 'win32'
  return {
    pip: async () => {
      log('Installing Python dependencies...\n')
      return (await run(shellVenvPython(emberPath), ['-m', 'pip', 'install', '-r', 'requirements.txt'], {
        cwd: emberPath, onData: log, timeout: TIMEOUTS.pip,
      })).ok
    },
    docker: async () => {
      log('Stopping old API process...\n')
      if (isWin) {
        await run('taskkill', ['/F', '/FI', 'WINDOWTITLE eq start_api*'], { timeout: TIMEOUTS.kill })
        await run('cmd', ['/c', 'for /f "tokens=5" %a in (\'netstat -aon ^| findstr :8000 ^| findstr LISTENING\') do taskkill /F /PID %a'], {
          timeout: TIMEOUTS.kill,
        })
      } else {
        await run('pkill', ['-f', API_PKILL_PATTERN], { timeout: TIMEOUTS.kill })
      }
      await new Promise((r) => setTimeout(r, 2000))
      log('Restarting Docker services...\n')
      return (await run('docker', ['compose', 'up', '-d', '--build'], { cwd: emberPath, onData: log, timeout: TIMEOUTS.docker })).ok
    },
    restart: async () => {
      log('Starting updated API...\n')
      const logFd = openApiStartupLogFd()
      const stdio = logFd === 'ignore' ? 'ignore' : ['ignore', logFd, logFd]
      const spec = apiSpawnSpec(emberPath, process.platform)
      spawn(spec.command, spec.args, { cwd: emberPath, shell: spec.shell, detached: true, stdio }).unref()
      if (typeof logFd === 'number') { try { fs.closeSync(logFd) } catch {} }

      log('Waiting for API to start...\n')
      const expected = installedBackendVersion(emberPath)
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 3000))
        const health = await apiHealth(host)
        if (health) {
          const running = health.version || 'unknown'
          log(`API running: ${running}\n`)
          if (expected && running !== expected && running !== `v${expected}`) {
            log(`Warning: expected ${expected} but API reports ${running}\n`)
            return false
          }
          return true
        }
        log(`Waiting... (${(i + 1) * 3}s)\n`)
      }
      log('Warning: API did not start within 60 seconds. You may need to start it manually.\n')
      return false
    },
  }
}

// Run the backend setup after a move ('update') or again ('finish'), and
// record it once every step succeeded. Resolves runBackendSetup's result.
function setUpBackend(emberPath, host, action, log) {
  if (action === 'finish') log(`The ember-2 setup for ${EMBER_TAG} never finished. Running it again.\n`)
  const version = installedBackendVersion(emberPath)
  if (version) log(`Now at version: ${version}\n`)
  return runBackendSetup({ emberPath, tag: EMBER_TAG, steps: backendSetupSteps(emberPath, host, log), log })
}

// The install flow's pip and docker steps, per install. Once both have
// succeeded the backend setup is recorded, so a fresh install is not offered
// it again; the API's first start is the Done screen's, not a restart.
const installBackendSteps = new Map()
function noteInstallStep(emberPath, step, ok) {
  if (step !== 'pip' && step !== 'docker') return
  const done = installBackendSteps.get(emberPath) || new Set()
  if (ok) done.add(step)
  else done.delete(step)
  installBackendSteps.set(emberPath, done)
  if (done.has('pip') && done.has('docker')) {
    try {
      recordBackendSetup(emberPath, EMBER_TAG)
    } catch {}
  }
}

// Bring ember-2-ui to the pin (src/exec/ui-to-pin.js), then build and serve
// it (src/exec/ui-build.js) when that action needs a build. A build that is
// not the pinned release (a clone ahead of it, a developer's clone built as
// it stands) is not recorded. Resolves { ok: true, action, built, warning? }
// or { ok: false, stage, error }.
async function bringUiToPin({ emberPath, pyBin, log, build }) {
  const uiDir = uiSourceDir(emberPath)
  const targetUiDir = uiTargetDir(emberPath)
  const ui = await uiToPin({ uiDir, targetUiDir, tag: EMBER_TAG, url: REPO_UI_URL, log, packaged: IS_PACKAGED })
  if (!ui.ok || !build(ui.action)) return { ...ui, built: false }
  const built = await buildAndServeUi({
    uiDir,
    targetUiDir,
    tag: EMBER_TAG,
    record: uiBuildIsPin(ui.action),
    buildEnv: () => uiBuildEnvWithKey({ pyBin, emberPath, log }),
    log,
  })
  return built.ok ? { ...ui, built: true } : built
}

const IS_PACKAGED = app.isPackaged
const HAS_REAL_FLAG = process.argv.includes('--real')
const DEMO_MODE = !IS_PACKAGED && !HAS_REAL_FLAG
// Opt-in: demo mode pretends updates exist so the update screen can be inspected.
const HAS_DEMO_UPDATES_FLAG = process.argv.includes('--demo-updates')
// Opt-in with --demo-updates: Update All also downloads the installer update.
// --demo-installer-update=manual makes the download return a manual result;
// =stall makes it stop reporting progress, so the stall limit gives up on it.
const DEMO_INSTALLER_UPDATE = process.argv.includes('--demo-installer-update=manual') ? 'manual'
  : process.argv.includes('--demo-installer-update=stall') ? 'stall'
  : process.argv.includes('--demo-installer-update') ? 'download'
  : null
// Test seam (issue #12): --demo-fail=<channel>[,<channel>] forces the named IPC
// channels to reject, so the renderer's IPC-failure handling can be exercised.
const DEMO_FAIL_CHANNELS = (process.argv.find((a) => a.startsWith('--demo-fail=')) || '')
  .replace('--demo-fail=', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
// Test seam: --demo-raw-log turns off log redaction in sendLog, so the e2e
// redaction test has a control that shows the demo key would otherwise render.
const DEMO_RAW_LOG = DEMO_MODE && process.argv.includes('--demo-raw-log')
// Test seams for the renderer's handling of what real mode can return:
//   --demo-unreachable: check-all-updates reports GitHub unreachable (the rows
//     are unchanged, so with --demo-updates updates are still found).
//   --demo-existing-update=refused|failed: the install-location screen finds
//     an existing install, and updating it is refused with a reason or fails
//     with none.
//   --demo-ui-rebuild=refused|npm|busy|warning: the Done screen finds no
//     served UI, and its rebuild is refused with a reason, fails at npm ci, is
//     refused because another operation is running, or succeeds with a
//     warning. refused-once: only the first visit finds no UI.
//   --demo-update-all=setup-unfinished|failed|failed-no-reason|busy (with
//     --demo-updates): Update All succeeds but its backend setup did not
//     finish, fails with a reason or with only a stage, or is refused because
//     another operation is running.
const demoArg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').slice(name.length + 3) || null
const DEMO_UNREACHABLE = process.argv.includes('--demo-unreachable')
const DEMO_EXISTING_UPDATE = demoArg('demo-existing-update')
const DEMO_UI_REBUILD = demoArg('demo-ui-rebuild')
const DEMO_UPDATE_ALL = demoArg('demo-update-all')
// --demo-ollama-version=<text>: the Ollama version line the demo prerequisite
// check reports (default: at the floor). A bare flag reports an empty line.
let demoOllamaVersion = process.argv.some((a) => a.startsWith('--demo-ollama-version='))
  ? demoArg('demo-ollama-version') || ''
  : `ollama version is ${OLLAMA_MIN_VERSION} (demo)`

// --demo-python-version=<text>: the Python version line the demo prerequisite
// check reports (default: at the floor). Installing Python in the demo resets it.
const DEMO_PYTHON_AT_FLOOR = `Python ${PYTHON_MIN_VERSION}.0 (demo)`
let demoPythonVersion = process.argv.some((a) => a.startsWith('--demo-python-version='))
  ? demoArg('demo-python-version') || ''
  : DEMO_PYTHON_AT_FLOOR

// Log channels that carry child-process or status text to the renderer.
const LOG_CHANNELS = new Set([
  'install-log', 'update-all-log',
  'prereq-install-progress', 'clone-progress', 'ollama-pull-progress',
])

// The only way text reaches a log channel. Payloads are a string or an object
// with a `text` field; either is redacted before it leaves the main process.
function sendLog(channel, payload) {
  if (!LOG_CHANNELS.has(channel)) throw new Error(`sendLog: not a log channel: ${channel}`)
  let out = payload
  if (!DEMO_RAW_LOG) {
    out = typeof payload === 'string'
      ? redactSecrets(payload)
      : { ...payload, text: redactSecrets(payload.text) }
  }
  mainWindow?.webContents.send(channel, out)
}

// The venv Python for run(), which goes through a shell: quoted on Windows,
// where install paths can contain spaces.
function shellVenvPython(emberPath) {
  const bin = venvPython(emberPath, process.platform)
  return process.platform === 'win32' ? `"${bin}"` : bin
}

// Deferred until app is ready — getPath() is not available at require time.
let USER_DATA
let INSTALL_PATH_FILE

function initPaths() {
  USER_DATA = app.getPath('userData')
  INSTALL_PATH_FILE = path.join(USER_DATA, 'ember-install-path.txt')
}

function apiStartupLogPath() {
  return path.join(USER_DATA, 'api-startup.log')
}

// Open (and truncate) the startup log file. Returns a numeric FD suitable for
// passing to spawn's stdio so the child's stdout/stderr land in the file.
// Caller must fs.closeSync(fd) after spawn — the child has already inherited it.
function openApiStartupLogFd() {
  try {
    return fs.openSync(apiStartupLogPath(), 'w')
  } catch {
    return 'ignore'
  }
}

const REPO_BACKEND_SLUG = 'niansahc/ember-2'
const REPO_UI_SLUG = 'niansahc/ember-2-ui'
const REPO_INSTALLER_SLUG = 'niansahc/ember-2-installer'
// Backend clone URL now lives in src/exec/clone.js as cloneRepo's default.
const REPO_UI_URL = `https://github.com/${REPO_UI_SLUG}.git`

// In dev, ember-2 is a sibling folder two levels up from src/
const DEV_EMBER_PATH = path.resolve(__dirname, '..', '..', 'ember-2')

function getEmberPath() {
  if (fs.existsSync(INSTALL_PATH_FILE)) {
    return fs.readFileSync(INSTALL_PATH_FILE, 'utf-8').trim()
  }
  if (fs.existsSync(DEV_EMBER_PATH)) {
    return DEV_EMBER_PATH
  }
  return null
}

function saveEmberPath(p) {
  fs.mkdirSync(USER_DATA, { recursive: true })
  fs.writeFileSync(INSTALL_PATH_FILE, p, 'utf-8')
}

let mainWindow

// Same value as --bg in renderer/styles.css and the inline html rule in index.html.
const WINDOW_BACKGROUND = '#1a0a2e'
// Test-only: the e2e helpers set this so no window appears on screen. The window
// is shown (a hidden page stalls requestAnimationFrame, which Playwright's
// actionability checks wait on) but parked far offscreen, inactive, off the
// taskbar. Ignored in a packaged app, so a stray variable cannot move a
// production window.
const PARK_X = -32000
const PARK_Y = -32000
const PARK_WINDOWS = !app.isPackaged && process.env.EMBER_E2E_PARK_WINDOWS === '1'

// Under the park flag a window stays outside every display for its whole life,
// not only at first reveal. A window found on a display is moved back; one that
// cannot be moved back ends the process. Fullscreen is refused first because a
// fullscreen window ignores setBounds; leave-full-screen re-checks it.
function parkedOffscreen(win) {
  if (win.isDestroyed()) return true
  if (win.isFullScreen()) {
    win.setFullScreen(false)
    return true
  }
  if (win.isMaximized()) win.unmaximize()
  const bounds = win.getBounds()
  if (!intersectsDisplay(bounds, screen.getAllDisplays())) return true
  win.setBounds({ x: PARK_X, y: PARK_Y, width: bounds.width, height: bounds.height })
  return !intersectsDisplay(win.getBounds(), screen.getAllDisplays())
}

if (PARK_WINDOWS) {
  // Covers every window, so a second window or a later move is held too.
  app.on('browser-window-created', (_e, win) => {
    const enforce = () => {
      if (parkedOffscreen(win)) return
      console.error('[park] a window is on a display and could not be moved back')
      app.exit(1)
    }
    for (const ev of ['show', 'move', 'resize', 'maximize', 'unmaximize', 'restore', 'focus', 'enter-full-screen', 'leave-full-screen']) win.on(ev, enforce)
    win.webContents.on('devtools-opened', () => win.webContents.closeDevTools())
  })
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 820,
    height: 800,
    resizable: true,
    ...(PARK_WINDOWS ? { x: PARK_X, y: PARK_Y, skipTaskbar: true } : { center: true }),
    title: 'Ember-2 Setup',
    backgroundColor: WINDOW_BACKGROUND,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // An offscreen window can count as occluded and throttle timers and frames.
      backgroundThrottling: !PARK_WINDOWS,
    },
  })

  // Shown only once the first frame can paint, so the window never opens blank.
  // A failed load shows it too, so it is never left invisible.
  // Fail closed: a parked window that overlaps a display is never shown. The
  // process exits (a thrown error in the main process opens an error dialog,
  // which is itself a window) and the bounds are in the log.
  const reveal = () => {
    if (!PARK_WINDOWS) return mainWindow.show()
    const bounds = mainWindow.getBounds()
    console.log(`[park] window bounds ${JSON.stringify(bounds)}`)
    if (intersectsDisplay(bounds, screen.getAllDisplays())) {
      console.error(`[park] window not shown: bounds ${JSON.stringify(bounds)} overlap a display`)
      app.exit(1)
      return
    }
    mainWindow.showInactive()
  }
  mainWindow.once('ready-to-show', reveal)
  mainWindow.webContents.once('did-fail-load', reveal)

  // No in-app windows: a target="_blank" link or window.open goes to the default
  // browser when the URL is allowed and is dropped otherwise.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  // The app is one local page. Any navigation away from it is cancelled, with
  // allowed URLs handed to the default browser instead.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url === mainWindow.webContents.getURL()) return
    event.preventDefault()
    if (isAllowedExternalUrl(url)) shell.openExternal(url)
  })

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'))
  mainWindow.setMenuBarVisibility(false)
}

let autoUpdater = null

app.whenReady().then(() => {
  initPaths()
  createWindow()

  // Load electron-updater lazily — it crashes at require time in dev mode
  try {
    autoUpdater = require('electron-updater').autoUpdater
  } catch {}

  // Set up installer self-updates (only when packaged + updater available)
  // Update detection is handled by checkAllUpdates() in the renderer's init().
  // electron-updater is only used for the download/install mechanism, NOT for
  // startup checks — those caused unprompted OS-level popups and error dialogs.
  if (autoUpdater) {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false

    // A listener stops electron-updater showing its own error dialog. The
    // renderer gets a manual result from download-installer-update instead.
    autoUpdater.on('error', (err) => console.error('[autoUpdater]', err && err.message))

    autoUpdater.on('update-available', (info) => {
      if (mainWindow) {
        mainWindow.webContents.send('installer-update-available', {
          version: info.version,
          releaseNotes: info.releaseNotes || '',
        })
      }
    })

    autoUpdater.on('download-progress', (progress) => {
      if (mainWindow) {
        mainWindow.webContents.send('installer-download-progress', {
          percent: Math.round(progress.percent),
        })
      }
    })

    autoUpdater.on('update-downloaded', () => {
      if (mainWindow) {
        mainWindow.webContents.send('installer-update-downloaded')
      }
    })
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// Linux and macOS get a manual result, and so does any updater error (logged
// here, never sent to the renderer); see src/lib/installer-update.js.
ipcMain.handle('download-installer-update', () => downloadInstallerUpdate(autoUpdater, process.platform))

ipcMain.handle('install-installer-update', () => {
  // No-op where the update is manual — see download-installer-update.
  if (isManualPlatform(process.platform)) return
  if (autoUpdater) autoUpdater.quitAndInstall()
})

ipcMain.handle('check-ember-update', async () => {
  const emberPath = getEmberPath()
  if (!emberPath) return { hasUpdate: false, error: 'No ember-2 path configured' }

  // The Done screen shows the installed version; git describe stands in when
  // version.json has none. The target is the pin, decided as in every check
  // (backendUpdateAction), so nothing here needs GitHub.
  let installed = vPrefixed(installedBackendVersion(emberPath))
  if (!installed) {
    const describe = await run('git', ['describe', '--tags', '--abbrev=0'], { cwd: emberPath })
    installed = describe.ok ? describe.stdout.trim() : null
  }
  const action = await backendUpdateAction({ emberPath, tag: EMBER_TAG })
  return { hasUpdate: backendNeedsSetup(action), installed: installed || 'unknown', latest: EMBER_VERSION }
})

ipcMain.handle('check-prerequisites', async () => {
  const isWin = process.platform === 'win32'

  // On Mac/Linux, prefer python3; fall back to python
  let python
  if (isWin) {
    python = await probe(['python', '--version'])
  } else {
    python = await probe(['python3', '--version'])
    if (!python.ok) python = await probe(['python', '--version'])
  }

  const checks = {
    docker: await probe(['docker', '--version']),
    python: withPythonFloor(python),
    ollama: withOllamaFloor(await probe(['ollama', '--version'])),
    git: await probe(['git', '--version']),
    node: await probe(['node', '--version']),
  }

  // On Mac, check for Homebrew (soft check — not a blocker)
  if (process.platform === 'darwin') {
    checks.brew = await probe(['brew', '--version'])
  }

  return checks
})

// An installed Ollama below the floor stays ok:true (so the row shows its
// version) and is marked outdated; the renderer blocks on that.
function withOllamaFloor(result) {
  if (!result.ok || meetsOllamaFloor(result.version)) return result
  const parsed = parseOllamaVersion(result.version)
  return { ...result, outdated: true, unreadable: parsed === null, found: parsed && parsed.core.join('.'), minVersion: OLLAMA_MIN_VERSION }
}

function probe(cmd) {
  const [bin, ...args] = cmd
  // onData rebuilds the merged stdout+stderr buffer in arrival order, matching
  // the original (some tools print --version to stderr). version is taken from
  // whatever was printed on any exit; only a spawn error yields null.
  let out = ''
  return run(bin, args, { onData: (chunk) => (out += chunk) }).then((r) => ({
    ok: r.ok,
    version: r.error === null ? out.trim().split('\n')[0] : null,
  }))
}

const WINGET_PACKAGES = {
  git: 'Git.Git',
  python: 'Python.Python.3.12',
  node: 'OpenJS.NodeJS.LTS',
  ollama: 'Ollama.Ollama',
  docker: 'Docker.DockerDesktop',
}

ipcMain.handle('install-prerequisite', async (_e, { name }) => {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Auto-install is only available on Windows. Please install manually.' }
  }

  const packageId = WINGET_PACKAGES[name]
  if (!packageId) return { ok: false, error: `Unknown: ${name}` }

  // winget returns 0 on success, -1978335189 if the package is already installed.
  const r = await run('winget', ['install', '--id', packageId, '--silent', '--accept-package-agreements', '--accept-source-agreements'], {
    okCodes: [0, -1978335189],
    onData: (chunk) => sendLog('prereq-install-progress', { name, text: chunk }),
  })
  if (r.error !== null) return { ok: false, error: r.error }
  return { ok: r.ok, needsRestart: name === 'docker' }
})

// Runs only when the user clicks "Upgrade Ollama". install-prerequisite cannot
// do this: winget install reports an installed package as success.
ipcMain.handle('upgrade-ollama', async () => {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Auto-upgrade is only available on Windows. Please update manually.' }
  }
  const r = await run('winget', ['upgrade', '--id', WINGET_PACKAGES.ollama, '--silent', '--accept-package-agreements', '--accept-source-agreements'], {
    // 0 success; -1978335189 no applicable upgrade. The renderer re-checks the version either way.
    okCodes: [0, -1978335189],
    onData: (chunk) => sendLog('prereq-install-progress', { name: 'ollama', text: chunk }),
  })
  if (r.error !== null) return { ok: false, error: r.error }
  return { ok: r.ok }
})

ipcMain.handle('check-winget', async () => {
  if (process.platform !== 'win32') return { available: false }
  const result = await probe(['winget', '--version'])
  return { available: result.ok }
})

ipcMain.handle('get-ember-path', () => getEmberPath())

ipcMain.handle('save-ember-path', (_e, p) => {
  saveEmberPath(p)
  return true
})

ipcMain.handle('pick-ember-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select the ember-2 folder',
    defaultPath: app.getPath('home'),
    properties: ['openDirectory'],
  })
  return result.canceled ? null : result.filePaths[0]
})

ipcMain.handle('clone-ember-repo', locked('Downloading Ember-2', async (_e, { parentDir }) => {
  const targetDir = path.join(parentDir, 'ember-2')
  if (fs.existsSync(targetDir)) {
    return { ok: true, path: targetDir, message: 'Already exists' }
  }
  // cloneRepo creates parentDir.
  const result = await cloneRepo({
    targetDir,
    tag: EMBER_TAG,
    onData: (text) => sendLog('clone-progress', text),
  })
  if (result.ok) {
    saveEmberPath(targetDir)
    return { ok: true, path: targetDir }
  }
  return { ok: false, error: result.error }
}))

ipcMain.handle('check-target-path', (_e, { parentDir }) => {
  const targetDir = path.join(parentDir, 'ember-2')
  if (!fs.existsSync(targetDir)) return { exists: false }
  // version.json marks an ember-2 install; its version is read as the update
  // checks read it (installedBackendVersion), null when it has none.
  if (!fs.existsSync(path.join(targetDir, 'version.json'))) return { exists: true, isEmber: false }
  return { exists: true, isEmber: true, version: installedBackendVersion(targetDir), path: targetDir }
})

ipcMain.handle('update-existing-ember', locked('An update', async (_e, { emberPath }) => {
  const log = (chunk) => sendLog('clone-progress', chunk)
  const r = await moveBackendToPin(emberPath, log)
  // The renderer shows the error from the result: a log line sent just before
  // returning can arrive after its listener is removed. It saves the path on
  // success (save-ember-path), so a refused or failed move never replaces the
  // saved install.
  if (!r.ok) return { ok: false, error: r.error, path: emberPath }
  return { ok: true, path: emberPath }
}))

// Only an installer clone is replaced, and it is set aside, not deleted, until
// the new clone is in place: a failed clone puts it back
// (src/exec/fresh-install.js).
ipcMain.handle('fresh-install-ember', locked('A fresh install', async (_e, { parentDir }) => {
  const targetDir = path.join(parentDir, 'ember-2')
  const log = (text) => sendLog('clone-progress', text)
  const result = await freshInstall({ dir: targetDir, url: DEFAULT_BACKEND_REPO_URL, tag: EMBER_TAG, onData: log })
  if (result.aside) log(`The previous installation could not be removed and is at ${result.aside}.\n`)
  if (result.ok) {
    saveEmberPath(targetDir)
    return { ok: true, path: targetDir }
  }
  return { ok: false, refused: result.refused, error: result.error }
}))

ipcMain.handle('get-default-install-dir', () => {
  return process.platform === 'win32' ? 'C:\\Ember-2' : path.join(os.homedir(), 'Ember-2')
})

ipcMain.handle('scan-for-ember', () => {
  const candidates = []
  const home = os.homedir()

  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Ember-2\\ember-2',
      'D:\\Ember-2\\ember-2',
      path.join(home, 'Desktop', 'Ember-2', 'ember-2'),
      path.join(home, 'Documents', 'Ember-2', 'ember-2'),
      path.join(home, 'ember-2'),
      path.join(home, 'Desktop', 'ember-2'),
    )
  } else {
    candidates.push(
      path.join(home, 'Ember-2', 'ember-2'),
      path.join(home, 'ember-2'),
      '/opt/ember-2',
    )
  }

  candidates.push(DEV_EMBER_PATH)

  if (fs.existsSync(INSTALL_PATH_FILE)) {
    const saved = fs.readFileSync(INSTALL_PATH_FILE, 'utf-8').trim()
    if (saved) candidates.push(saved)
  }

  // version.json confirms a real ember-2 install; its version is read as the
  // update checks read it (installedBackendVersion), null when it has none.
  const found = candidates.find((c) => fs.existsSync(path.join(c, 'version.json')))
  return found ? { found: true, path: found, version: installedBackendVersion(found) } : { found: false }
})

ipcMain.handle('detect-hardware', async () => {
  const totalRamGB = Math.round(os.totalmem() / (1024 ** 3))

  let gpu = 'Unknown'
  try {
    if (process.platform === 'win32') {
      const out = execSync('wmic path win32_VideoController get name', { timeout: 3000 }).toString()
      const lines = out.split('\n').map((l) => l.trim()).filter((l) => l && l !== 'Name')
      gpu = lines[0] || 'Unknown'
    } else if (process.platform === 'darwin') {
      const out = execSync('system_profiler SPDisplaysDataType | grep Chipset', { timeout: 3000 }).toString()
      gpu = out.split(':')[1]?.trim() || 'Unknown'
    } else {
      const out = execSync('lspci | grep -i vga', { timeout: 3000 }).toString()
      gpu = out.split(':').pop()?.trim() || 'Unknown'
    }
  } catch {
    gpu = 'Unknown'
  }

  let recommendation
  if (totalRamGB >= 16) {
    recommendation = { model: 'qwen3:14b', reason: `${totalRamGB} GB RAM — higher-capability dense model fits` }
  } else if (totalRamGB >= 8) {
    recommendation = { model: 'qwen3:8b', reason: `${totalRamGB} GB RAM — best overall for Ember` }
  } else {
    recommendation = { model: 'qwen3:4b', reason: `${totalRamGB} GB RAM — low-RAM Qwen 3 variant recommended` }
  }

  return { ram: totalRamGB, gpu, recommendation }
})


ipcMain.handle('get-recommended-models', async () => {
  let installed = []
  try {
    const { stdout, error } = await run('ollama', ['list'])
    const lines = error === null ? stdout.trim().split('\n').slice(1) : []
    installed = lines.map((l) => l.split(/\s+/)[0]).filter(Boolean)
  } catch {}

  const recommended = [
    { id: 'qwen3:4b', name: 'Qwen 3 4B', desc: 'Needs 5 GB RAM. Low-RAM Qwen 3 variant for older or modest hardware. Evaluated on Ember-specific prompts; competitive with qwen3:8b at lower resource requirements.', size: '~2.5 GB' },
    { id: 'qwen3:8b', name: 'Qwen 3 8B', desc: 'Needs 8 GB RAM. Pareto winner across evaluated dimensions for Ember — strongest preference expression and memory grounding at this footprint.', size: '~4.9 GB', recommended: true },
    { id: 'qwen3:14b', name: 'Qwen 3 14B', desc: 'Needs 16 GB RAM. Higher-capability dense Qwen 3 variant. Recommended on architecture and hardware fit; not yet evaluated on Ember-specific prompts.', size: '~9 GB' },
    { id: 'qwen3:30b-a3b', name: 'Qwen 3 30B MoE', desc: 'Needs 24 GB RAM. Faster per-token inference than qwen3:14b at comparable quality because only 3B parameters activate per token. Largest disk footprint. Not yet evaluated on Ember-specific prompts.', size: '~18 GB' },
  ]

  // ember-2 issue #130: llama3.2-vision:11b uses the mllama architecture,
  // which Ollama's engine dropped at v0.30.0 (llama.cpp never supported it
  // upstream). It pulls and appears in `ollama list` but fails at load with
  // "unknown model architecture: 'mllama'", so a wizard that offered it
  // downloaded 6.4 GB for a vision feature that could never work. qwen3-vl
  // is the current-engine equivalent and matches DEFAULT_VISION_MODEL in
  // ember-2 src/llm/vision_service.py.
  const visionModels = [
    { id: 'qwen3-vl:8b', name: 'Qwen3 VL 8B', desc: 'Can analyze images you share', size: '~6 GB', recommended: true },
    { id: 'qwen3-vl:2b', name: 'Qwen3 VL 2B', desc: 'Smaller and faster. Lower accuracy on dense text and charts.', size: '~2 GB' },
  ]

  return {
    recommended: recommended.map((m) => ({ ...m, installed: installed.includes(m.id) })),
    vision: visionModels.map((m) => ({ ...m, installed: installed.includes(m.id) })),
    installed,
  }
})

ipcMain.handle('pick-vault-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose your Ember vault location',
    defaultPath: app.getPath('home'),
    properties: ['openDirectory', 'createDirectory'],
  })
  return result.canceled ? null : result.filePaths[0]
})

ipcMain.handle('create-vault', (_e, vaultPath) => {
  try {
    fs.mkdirSync(vaultPath, { recursive: true })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
})

ipcMain.handle('get-ollama-models', async () => {
  const { stdout, error } = await run('ollama', ['list'])
  if (error !== null) return []
  const lines = stdout.trim().split('\n').slice(1)
  return lines.map((l) => l.split(/\s+/)[0]).filter(Boolean)
})

ipcMain.handle('pull-ollama-model', async (_e, model) => {
  // Main-side floor check: the advisory's flaw sits behind the pull, so stale
  // renderer state must not reach it.
  const refusal = ollamaFloorRefusal(await probe(['ollama', '--version']))
  if (refusal) return { ok: false, error: refusal }
  const r = await run('ollama', ['pull', model], {
    onData: (chunk) => sendLog('ollama-pull-progress', chunk),
  })
  if (r.error !== null) return { ok: false, error: r.error }
  return { ok: r.ok }
})

ipcMain.handle('write-env', (_e, { emberPath, vault, model, vision, host }) => {
  try {
    const contents = buildEnvFile({ vault, host, model, vision, platform: process.platform })
    fs.writeFileSync(path.join(emberPath, '.env'), contents, 'utf-8')
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
})

ipcMain.handle('set-fullscreen', (_e, { enabled }) => {
  // Under the park flag fullscreen would put the window on a display.
  if (!mainWindow || PARK_WINDOWS) return
  mainWindow.setFullScreen(enabled)
})

ipcMain.handle('get-release-notes', () => {
  try {
    // Look for release_notes.html in the app root (packaged: resources/app/,
    // dev: project root).
    const candidates = [
      path.join(__dirname, '..', 'release_notes.html'),
      path.join(__dirname, 'release_notes.html'),
    ]
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        return { ok: true, html: fs.readFileSync(p, 'utf-8') }
      }
    }
    return { ok: false, html: '' }
  } catch {
    return { ok: false, html: '' }
  }
})

const VAULT_SUBDIRS = [
  'memory/conversation',
  'memory/journal',
  'memory/reflection',
  'memory/state',
  'memory/ingested',
  'memory/archive',
  'embeddings',
  'imports',
]

ipcMain.handle('setup-dev-mode', (_e, { emberPath, demoVault, testVault }) => {
  try {
    // 1. Create vault directory structures
    for (const vaultRoot of [demoVault, testVault]) {
      for (const sub of VAULT_SUBDIRS) {
        fs.mkdirSync(path.join(vaultRoot, sub), { recursive: true })
      }
    }

    // 2. Append dev mode vars to .env (don't overwrite — append to existing)
    const envPath = path.join(emberPath, '.env')
    const demoFwd = demoVault.replace(/\\/g, '/')
    const testFwd = testVault.replace(/\\/g, '/')
    const devBlock = [
      '\n',
      '# ── Developer Mode ─────────────────────────────────────────────\n',
      'EMBER_DEV_MODE=true\n',
      `VAULT_PATH_DEMO=${demoFwd}\n`,
      `VAULT_PATH_TEST=${testFwd}\n`,
    ].join('')

    fs.appendFileSync(envPath, devBlock, 'utf-8')
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
})


ipcMain.handle('run-install-step', async (_e, { step, emberPath }) => {
  // build-ui is the step that touches ember-2-ui and ui/, which Update All
  // and the Done screen's rebuild also do.
  const result = step === 'build-ui'
    ? await exclusive('The interface build', () => runInstallStep(step, emberPath), (error) => sendLog('install-log', { step, text: `${error}\n` }))
    : await runInstallStep(step, emberPath)
  noteInstallStep(emberPath, step, result.ok)
  return result
})

async function runInstallStep(step, emberPath) {
  const isWin = process.platform === 'win32'
  const pyBin = shellVenvPython(emberPath)

  if (step === 'apikey') {
    // The script prints the key, so its output is never streamed here: only
    // fixed status text reaches the log, and the key stays in the main process.
    const keyResult = await readApiKey({
      pyBin,
      emberPath,
      onLog: (text) => sendLog('install-log', { step, text }),
    })
    let text
    if (!keyResult.ok) text = `Could not set up the API key: ${keyResult.error}\n`
    else if (keyResult.created) text = 'API key generated and stored in the system credential store ✓\n'
    else text = 'API key already configured ✓\n'
    sendLog('install-log', { step, text })
    mainWindow.webContents.send('install-step-done', { step, ok: keyResult.ok })
    return keyResult.ok ? { ok: true } : { ok: false, error: keyResult.error }
  }

  let cmd, args
  if (step === 'venv') {
    cmd = isWin ? 'python' : 'python3'
    args = ['-m', 'venv', '.venv']
  } else if (step === 'pip') {
    cmd = pyBin
    args = ['-m', 'pip', 'install', '-r', 'requirements.txt']
  } else if (step === 'docker') {
    const daemonUp = (await run('docker', ['info'])).ok
    if (!daemonUp) {
      if (isWin) {
        sendLog('install-log', { step, text: 'Docker daemon not running — starting Docker Desktop...\n' })
        spawn('cmd', ['/c', 'start', '', 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe'], { shell: true })
      } else if (process.platform === 'darwin') {
        sendLog('install-log', { step, text: 'Docker daemon not running — starting Docker Desktop...\n' })
        spawn('open', ['-a', 'Docker'], { shell: true })
      } else {
        // Linux: do not auto-start. Docker Engine is a system service requiring
        // root, and Docker Desktop is non-standard here — starting it from a GUI
        // app would silently fail. Guide the user and keep polling so the step
        // recovers if they start Docker during the wait window below.
        sendLog('install-log', { step, text: 'Docker daemon not running. On Linux, start it manually — e.g. "sudo systemctl start docker" — and make sure your user is in the "docker" group. Waiting for Docker...\n' })
      }
      let ready = false
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 3000))
        ready = (await run('docker', ['info'])).ok
        if (ready) break
        sendLog('install-log', { step, text: 'Waiting for Docker daemon...\n' })
      }
      if (!ready) {
        const retryHint = process.platform === 'linux'
          ? 'Docker daemon is not available. Start Docker (e.g. "sudo systemctl start docker"), confirm "docker info" works, then retry.'
          : 'Docker daemon did not start in time. Please start Docker Desktop manually and retry.'
        sendLog('install-log', { step, text: `${retryHint}\n` })
        mainWindow.webContents.send('install-step-done', { step, ok: false })
        return { ok: false }
      }
      sendLog('install-log', { step, text: 'Docker daemon ready ✓\n' })
    }
    const composeResult = await runSpawn('docker', ['compose', 'up', '-d'], emberPath, step)
    if (!composeResult.ok) return composeResult

    sendLog('install-log', { step, text: 'Waiting for search engine to be ready...\n' })
    let healthy = false
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 3000))
      const psResult = await run('docker', ['compose', 'ps', '--status', 'running', '-q'], { cwd: emberPath })
      healthy = psResult.ok && psResult.stdout.trim().length > 0
      if (healthy) break
      sendLog('install-log', { step, text: 'Waiting for search engine container...\n' })
    }
    if (!healthy) {
      sendLog('install-log', { step, text: 'Search engine container did not become ready in time.\n' })
      mainWindow.webContents.send('install-step-done', { step, ok: false })
      return { ok: false }
    }
    sendLog('install-log', { step, text: 'Search engine ready ✓\n' })
    mainWindow.webContents.send('install-step-done', { step, ok: true })
    return { ok: true }
  } else if (step === 'build-ui') {
    const stepLog = (text) => sendLog('install-log', { step, text })
    // Always builds; an ember-2-ui left by an older installer is brought to
    // the pin first. The error or warning goes back to the renderer too: the
    // Done screen's rebuild has no install log to show it in.
    const ui = await bringUiToPin({ emberPath, pyBin, log: stepLog, build: () => true })
    if (ui.ok) stepLog('UI installed ✓\n')
    else stepLog(`${ui.error}\n`)
    mainWindow.webContents.send('install-step-done', { step, ok: ui.ok })
    return ui.ok ? { ok: true, warning: ui.warning } : { ok: false, stage: ui.stage, error: ui.error }
  }

  // venv, pip, docker all set cmd/args above — run via shared helper
  if (!cmd) return { ok: false, error: `Unknown step: ${step}` }
  return runSpawn(cmd, args, emberPath, step)
}

// Thin adapter over run(): streams both stdout and stderr to the install-log
// channel and fires install-step-done on completion. The IPC side-effects live
// here, not in run() — callers at run-install-step rely on those events.
function runSpawn(cmd, args, cwd, step) {
  return run(cmd, args, {
    cwd,
    onData: (chunk) => sendLog('install-log', { step, text: chunk }),
  }).then((r) => {
    mainWindow.webContents.send('install-step-done', { step, ok: r.ok })
    return r.error !== null ? { ok: false, error: r.error } : { ok: r.ok }
  })
}

ipcMain.handle('check-for-update', async () => {
  const emberPath = getEmberPath()
  if (!emberPath) return { hasUpdate: false }

  // The target is the pin, decided from the clone as in every check
  // (backendUpdateAction). The release is only for its notes, so a rate
  // limit, a missing release or no network never hides the update.
  const [action, release] = await Promise.all([
    backendUpdateAction({ emberPath, tag: EMBER_TAG }),
    fetchReleaseWithTimeout(REPO_BACKEND_SLUG, EMBER_TAG),
  ])
  return {
    hasUpdate: backendNeedsSetup(action),
    installedTag: vPrefixed(installedBackendVersion(emberPath)),
    latestTag: EMBER_VERSION,
    changelog: release?.body || '',
    publishedAt: release?.published_at,
  }
})

// A repo's latest GitHub release, or the release for `tag` when given (the
// pinned backend/UI release, whose notes the update rows show). null unless
// GitHub answers 200 (releaseFromResponse).
function fetchRelease(repo = REPO_BACKEND_SLUG, tag = null) {
  return new Promise((resolve) => {
    const options = {
      hostname: 'api.github.com',
      path: `/repos/${repo}/releases/${tag ? `tags/${tag}` : 'latest'}`,
      headers: { 'User-Agent': 'ember-2-installer' },
    }
    https.get(options, (res) => {
      let data = ''
      res.on('data', (d) => (data += d))
      res.on('end', () => resolve(releaseFromResponse(res.statusCode, data)))
    }).on('error', () => resolve(null))
  })
}

function fetchReleaseWithTimeout(repo, tag = null) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 4000)
    fetchRelease(repo, tag).then((result) => {
      clearTimeout(timer)
      resolve(result)
    }).catch(() => {
      clearTimeout(timer)
      resolve(null)
    })
  })
}

ipcMain.handle('check-all-updates', async (_e, { host }) => {
  const emberPath = getEmberPath()
  const uiDir = emberPath ? uiSourceDir(emberPath) : null

  const [installerRelease, backendRelease, uiRelease, healthData] = await Promise.all([
    fetchReleaseWithTimeout(REPO_INSTALLER_SLUG),
    // Backend and UI: the pinned release, for its notes. Their target is the
    // pin, never GitHub's latest: a newer backend or UI release reaches users
    // with the installer release that pins it.
    fetchReleaseWithTimeout(REPO_BACKEND_SLUG, EMBER_TAG),
    fetchReleaseWithTimeout(REPO_UI_SLUG, EMBER_TAG),
    // The running API's version, which the backend row shows.
    apiHealth(host),
  ])

  const installerInstalled = app.getVersion()
  const installerLatest = displayVersion(installerRelease?.tag_name) || null

  // The row shows the running API's version when it answers, else
  // version.json. The decision reads the clone and version.json, as Update All
  // does (backendUpdateAction), so the row and the update agree; with no
  // install there is nothing to read and the pin is the target.
  const backendInstalled = healthData?.version || (emberPath ? vPrefixed(installedBackendVersion(emberPath)) : null)
  const backendApiRunning = !!healthData
  const backendAction = emberPath ? await backendUpdateAction({ emberPath, tag: EMBER_TAG }) : 'update'

  // Without an install there is no clone, so Update All would clone it.
  const uiInstalled = uiDir ? installedUiVersion(uiDir) : null
  const uiAction = uiDir ? await uiUpdateAction({ uiDir, targetUiDir: uiTargetDir(emberPath), tag: EMBER_TAG }) : 'clone'

  // Linux and macOS have no in-app installer self-update (isManualPlatform in
  // src/lib/installer-update.js), so don't offer the installer update there:
  // Update All would mark it done and then hand back a manual result.
  // Backend/UI checks below are unaffected. manual=true lets the renderer
  // optionally surface a "download manually" hint.
  const installerSelfUpdate = !isManualPlatform(process.platform)
  return {
    reachable: !!(installerRelease || backendRelease || uiRelease),
    installer: {
      hasUpdate: installerSelfUpdate && installerLatest && isNewer(installerLatest, installerInstalled),
      manual: !installerSelfUpdate,
      installed: installerInstalled,
      latest: installerLatest,
      notes: releaseSummary(installerRelease?.body),
    },
    backend: {
      hasUpdate: backendNeedsSetup(backendAction),
      installed: rowInstalled({ installed: backendInstalled, action: backendAction, pinned: EMBER_TAG }),
      latest: EMBER_TAG,
      apiRunning: backendApiRunning,
      notes: releaseSummary(backendRelease?.body),
    },
    ui: {
      hasUpdate: uiNeedsBuild(uiAction),
      installed: rowInstalled({ installed: uiInstalled, action: uiAction, pinned: EMBER_TAG }),
      latest: EMBER_VERSION,
      notes: releaseSummary(uiRelease?.body),
    },
  }
})

ipcMain.handle('run-all-updates', locked('An update', async (_e, { updates, host }) => {
  const emberPath = getEmberPath()
  if (!emberPath) return { ok: false, error: 'No ember-2 path configured' }

  const pyBin = shellVenvPython(emberPath)
  const log = (text) => sendLog('update-all-log', text)

  // runBackendSetup's { ok, pipOk, dockerOk, apiOk } when the setup ran, else
  // null. It goes back in the result: the renderer leaves the backend row not
  // done when the setup did not finish.
  let backendSetup = null
  if (updates.backend) {
    log('Updating Ember backend...\n')
    const backend = await moveBackendToPin(emberPath, log)
    // Failures return their reason; the renderer prints it (a log line sent
    // just before returning can arrive after its listener is removed).
    if (!backend.ok) return { ok: false, stage: 'backend-move', error: `Backend update failed: ${backend.error}` }
    // A setup that does not finish is not recorded, so the next check offers
    // it again; the other updates still run.
    if (backendNeedsSetup(backend.action)) {
      backendSetup = await setUpBackend(emberPath, host, backend.action, log)
      if (backendSetup.ok) log('Backend updated ✓\n\n')
    }
  }

  // 1b. Ensure embedding model is installed (required since v0.13.0).
  // Runs unconditionally — not gated on updates.backend — because older
  // installs may be missing nomic-embed-text and retrieval will silently
  // fail without it.
  log('Checking embedding model...\n')
  const ollamaListResult = await run('ollama', ['list'], { timeout: TIMEOUTS.ollamaList })
  const ollamaModels = ollamaListResult.error === null ? ollamaListResult.stdout : ''
  if (!ollamaModels.includes('nomic-embed-text')) {
    log('Pulling embedding model (nomic-embed-text)...\n')
    // Same floor as pull-ollama-model: the pull path is what the advisory covers.
    const pull = await pullBehindFloor(
      () => probe(['ollama', '--version']),
      () => run('ollama', ['pull', 'nomic-embed-text'], { onData: log, timeout: TIMEOUTS.ollamaPull })
    )
    if (pull.refused) log(`Warning: embedding model not pulled. ${pull.refused}\n`)
    const pullOk = !pull.refused && pull.result.ok
    if (pullOk) {
      const verifyResult = await run('ollama', ['list'], { timeout: TIMEOUTS.ollamaList })
      const verify = verifyResult.error === null && verifyResult.stdout.includes('nomic-embed-text')
      log(verify ? 'Embedding model installed ✓\n' : 'Warning: embedding model pull completed but not found.\n')
    } else if (!pull.refused) {
      log('Warning: failed to pull embedding model. Embeddings may not work.\n')
    }
  } else {
    log('Embedding model already installed ✓\n')
  }
  log('\n')

  if (updates.ui) {
    log('Updating Ember UI...\n')
    const ui = await bringUiToPin({ emberPath, pyBin, log, build: uiNeedsBuild })
    if (!ui.ok) return { ok: false, stage: ui.stage, error: ui.error }
    if (ui.built) log('UI updated ✓\n\n')
  }

  // 3. Installer update — handled separately via electron-updater (quit-and-install)
  // The renderer will trigger this after backend/UI updates complete.

  return { ok: true, needsInstallerUpdate: !!updates.installer, backendSetup }
}))

ipcMain.handle('check-ui-built', () => {
  const emberPath = getEmberPath()
  if (!emberPath) return { ok: false }
  const indexPath = uiIndexFile(emberPath)
  return { ok: fs.existsSync(indexPath) }
})

ipcMain.handle('check-docker-daemon', async () => {
  const r = await run('docker', ['info'])
  return { ok: r.ok }
})

ipcMain.handle('check-docker-containers', async (_e, { emberPath }) => {
  // Daemon responding is not enough — search/retrieval containers must actually be running
  // before the API starts, otherwise early requests fail.
  if (!emberPath || !fs.existsSync(emberPath)) return { ok: false, count: 0 }
  const psResult = await run('docker', ['compose', 'ps', '--status', 'running', '-q'], { cwd: emberPath })
  if (psResult.error !== null) return { ok: false, count: 0 }
  const count = psResult.stdout.split('\n').filter((l) => l.trim().length > 0).length
  return { ok: psResult.ok && count > 0, count }
})

ipcMain.handle('start-api', (_e, { emberPath }) => {
  // Capture child stdio to api-startup.log so failures (missing venv, import errors,
  // port collisions) aren't swallowed. Tail is surfaced via get-api-startup-log-tail.
  const logFd = openApiStartupLogFd()
  const stdio = logFd === 'ignore' ? 'ignore' : ['ignore', logFd, logFd]
  const spec = apiSpawnSpec(emberPath, process.platform)
  const proc = spawn(spec.command, spec.args, {
    cwd: emberPath,
    shell: spec.shell,
    detached: true,
    stdio,
  })

  if (typeof logFd === 'number') { try { fs.closeSync(logFd) } catch {} }
  proc.unref()
  return { ok: true }
})

ipcMain.handle('get-api-startup-log-tail', () => {
  try {
    const p = apiStartupLogPath()
    if (!fs.existsSync(p)) return { tail: '' }
    const content = fs.readFileSync(p, 'utf-8')
    const lines = content.split(/\r?\n/)
    const trimmed = lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines
    return { tail: redactSecrets(trimmed.slice(-50).join('\n')) }
  } catch {
    return { tail: '' }
  }
})

ipcMain.handle('check-api-health', async (_e, { host }) => {
  const targetHost = host || '127.0.0.1'
  const probe = (urlPath) => new Promise((resolve) => {
    const req = http.get(`http://${targetHost}:8000${urlPath}`, { timeout: 3000 }, (res) => {
      resolve(res.statusCode === 200)
    })
    req.on('error', () => resolve(false))
    req.on('timeout', () => { req.destroy(); resolve(false) })
  })
  if (await probe('/api/health')) return { ok: true, probe: 'health' }
  // Fallback: server may be accepting TCP but /api/health not yet initialized.
  if (await probe('/')) {
    try {
      fs.appendFileSync(apiStartupLogPath(), `[installer] /api/health not responding; fallback probe to / succeeded\n`)
    } catch {}
    return { ok: true, probe: 'root' }
  }
  return { ok: false }
})

ipcMain.handle('get-vault-storage', (_e, { host }) => {
  const targetHost = host || '127.0.0.1'
  const http = require('http')
  return new Promise((resolve) => {
    const req = http.get(`http://${targetHost}:8000/v1/vault/storage`, { timeout: 5000 }, (res) => {
      let data = ''
      res.on('data', (d) => (data += d))
      res.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { resolve(null) }
      })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { req.destroy(); resolve(null) })
  })
})

ipcMain.handle('check-venv-lock', (_e, { emberPath }) => {
  if (!emberPath) return { locked: false }

  const isWin = process.platform === 'win32'
  const pythonExe = isWin
    ? path.join(emberPath, '.venv', 'Scripts', 'python.exe')
    : path.join(emberPath, '.venv', 'bin', 'python')

  if (!fs.existsSync(pythonExe)) return { locked: false }

  // On Windows, try to rename the file to itself — locked files throw EPERM/EBUSY
  try {
    fs.renameSync(pythonExe, pythonExe)
    return { locked: false }
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EBUSY') {
      return {
        locked: true,
        message: "Ember's API appears to be running. Please stop it before continuing:\n\n" +
          "1. Find the terminal running start_api.bat\n" +
          "2. Press Ctrl+C to stop it\n" +
          "3. Close any other terminals with (.venv) in the prompt\n" +
          "4. Then click Retry",
      }
    }
    // Some other error — don't block, let it fail naturally
    return { locked: false }
  }
})


ipcMain.handle('launch-ember', (_e, { emberPath }) => {
  const isWin = process.platform === 'win32'
  const scriptName = isWin ? 'launch_ember.bat' : 'launch_ember.sh'
  const scriptPath = path.join(emberPath, scriptName)

  if (!fs.existsSync(scriptPath)) {
    return { ok: false, error: `Launcher script not found: ${scriptPath}` }
  }

  let proc
  if (isWin) {
    proc = spawn('cmd', ['/c', 'start', '""', scriptPath], {
      cwd: emberPath,
      shell: true,
      detached: true,
      stdio: 'ignore',
    })
  } else {
    proc = spawn('bash', [scriptPath], {
      cwd: emberPath,
      detached: true,
      stdio: 'ignore',
    })
  }

  proc.unref()
  return { ok: true }
})

// Windows: Task Scheduler (schtasks ONLOGON)
// macOS:   LaunchAgent plist (~/Library/LaunchAgents/)
// Linux:   systemd user service (~/.config/systemd/user/)
const STARTUP_TASK_NAME = 'EmberStartup'
const LAUNCHAGENT_LABEL = 'com.ember2.api'
const LAUNCHAGENT_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHAGENT_LABEL}.plist`)
const SYSTEMD_UNIT_DIR = path.join(os.homedir(), '.config', 'systemd', 'user')
const SYSTEMD_UNIT_PATH = path.join(SYSTEMD_UNIT_DIR, 'ember-2.service')

ipcMain.handle('set-startup-task', async (_e, { emberPath, enabled }) => {
  const plat = process.platform

  if (plat === 'win32') {
    if (!enabled) {
      // exit 1 = task didn't exist; treat as success (unchanged from before)
      const r = await run('schtasks', ['/Delete', '/TN', STARTUP_TASK_NAME, '/F'], { okCodes: [0, 1] })
      return { ok: r.ok }
    }
    // Use watchdog.py via venv Python — handles API lifecycle, crash recovery,
    // and signal-based restart/stop. Falls back to launch_ember.bat if watchdog
    // or venv is missing (pre-v0.16.0 installs).
    const venvPython = path.join(emberPath, '.venv', 'Scripts', 'python.exe')
    const watchdog = path.join(emberPath, 'scripts', 'watchdog.py')
    let taskCommand
    if (fs.existsSync(venvPython) && fs.existsSync(watchdog)) {
      taskCommand = `"${venvPython}" "${watchdog}"`
    } else {
      const fallback = path.join(emberPath, 'launch_ember.bat')
      if (!fs.existsSync(fallback)) {
        return { ok: false, error: 'Neither watchdog.py nor launch_ember.bat found' }
      }
      taskCommand = `"${fallback}"`
    }
    const r = await run('schtasks', [
      '/Create', '/TN', STARTUP_TASK_NAME, '/TR', taskCommand,
      '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F',
    ])
    return { ok: r.ok }
  }

  if (plat === 'darwin') {
    if (!enabled) {
      await run('launchctl', ['unload', LAUNCHAGENT_PATH])
      try { fs.unlinkSync(LAUNCHAGENT_PATH) } catch {}
      return { ok: true }
    }
    const venvPython = path.join(emberPath, '.venv', 'bin', 'python')
    const watchdog = path.join(emberPath, 'scripts', 'watchdog.py')
    const useWatchdog = fs.existsSync(venvPython) && fs.existsSync(watchdog)
    const scriptPath = path.join(emberPath, 'launch_ember.sh')
    if (!useWatchdog && !fs.existsSync(scriptPath)) {
      return { ok: false, error: 'Neither watchdog.py nor launch_ember.sh found' }
    }
    const progArgs = useWatchdog
      ? `<string>${venvPython}</string>\n    <string>${watchdog}</string>`
      : `<string>/bin/bash</string>\n    <string>${scriptPath}</string>`
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHAGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    ${progArgs}
  </array>
  <key>WorkingDirectory</key>
  <string>${emberPath}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${path.join(emberPath, 'ember-launch.log')}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(emberPath, 'ember-launch.log')}</string>
</dict>
</plist>`
    try {
      fs.mkdirSync(path.dirname(LAUNCHAGENT_PATH), { recursive: true })
      fs.writeFileSync(LAUNCHAGENT_PATH, plist, 'utf-8')
    } catch (err) {
      return { ok: false, error: `Failed to write plist: ${err.message}` }
    }
    const r = await run('launchctl', ['load', LAUNCHAGENT_PATH])
    return { ok: r.ok }
  }

  if (plat === 'linux') {
    if (!enabled) {
      await run('systemctl', ['--user', 'disable', 'ember-2.service'])
      try { fs.unlinkSync(SYSTEMD_UNIT_PATH) } catch {}
      return { ok: true }
    }
    const venvPython = path.join(emberPath, '.venv', 'bin', 'python')
    const watchdog = path.join(emberPath, 'scripts', 'watchdog.py')
    const useWatchdog = fs.existsSync(venvPython) && fs.existsSync(watchdog)
    const scriptPath = path.join(emberPath, 'launch_ember.sh')
    if (!useWatchdog && !fs.existsSync(scriptPath)) {
      return { ok: false, error: 'Neither watchdog.py nor launch_ember.sh found' }
    }
    const execStart = useWatchdog
      ? `${venvPython} ${watchdog}`
      : `/bin/bash ${scriptPath}`
    // After=network.target only — do not hard-order on docker.service. On many
    // Linux setups Docker runs as a system unit (or isn't present as a user-
    // visible unit at all), so coupling the user service to docker.service can
    // delay or confuse startup. The API tolerates Docker not being up yet.
    const unit = `[Unit]
Description=Ember-2 API
After=network.target

[Service]
Type=simple
ExecStart=${execStart}
WorkingDirectory=${emberPath}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`
    try {
      fs.mkdirSync(SYSTEMD_UNIT_DIR, { recursive: true })
      fs.writeFileSync(SYSTEMD_UNIT_PATH, unit, 'utf-8')
    } catch (err) {
      return { ok: false, error: `Failed to write unit file: ${err.message}` }
    }
    await run('systemctl', ['--user', 'daemon-reload'])
    const r = await run('systemctl', ['--user', 'enable', 'ember-2.service'])
    return { ok: r.ok }
  }

  return { ok: false, error: `Unsupported platform: ${plat}` }
})

ipcMain.handle('get-startup-task', async () => {
  const plat = process.platform

  if (plat === 'win32') {
    const r = await run('schtasks', ['/Query', '/TN', STARTUP_TASK_NAME])
    return { enabled: r.ok }
  }

  if (plat === 'darwin') {
    return { enabled: fs.existsSync(LAUNCHAGENT_PATH) }
  }

  if (plat === 'linux') {
    const r = await run('systemctl', ['--user', 'is-enabled', 'ember-2.service'])
    return { enabled: r.ok }
  }

  return { enabled: false }
})

ipcMain.handle('open-url', (_e, url) => {
  if (!isAllowedExternalUrl(url)) {
    console.warn(`[open-url] Blocked URL not on the external allowlist: ${url}`)
    return
  }
  return openExternalSafe(url)
})

// The Done screen's Open Ember button. Takes no argument: main picks the
// destination, the Serve HTTPS name if Serve is up, otherwise the local API.
ipcMain.handle('open-ember', async () => openExternalSafe(await emberUrl()))

// The OneDrive roots and the OS's Documents/Desktop/Pictures (Electron resolves
// these through the known-folder API, so a OneDrive redirect shows here).
function cloudContext() {
  const knownFolders = []
  for (const name of ['documents', 'desktop', 'pictures']) {
    try {
      knownFolders.push(app.getPath(name))
    } catch {}
  }
  const oneDriveRoots = [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial].filter(Boolean)
  return { oneDriveRoots, knownFolders }
}

// Neither the env nor the known folders change while the app runs.
let cloudCtx = null
ipcMain.handle('check-cloud-path', (_e, { vaultPath }) => isCloudSyncedPath(vaultPath, (cloudCtx ??= cloudContext())))

ipcMain.handle('get-default-vault', () => {
  return process.platform === 'win32'
    ? 'C:\\EmberVault'
    : path.join(os.homedir(), 'EmberVault')
})

ipcMain.handle('get-default-ollama-models', () => {
  // Ollama uses ~/.ollama/models on all platforms
  const envPath = process.env.OLLAMA_MODELS
  if (envPath) return envPath
  return path.join(os.homedir(), '.ollama', 'models')
})

ipcMain.handle('set-ollama-models-path', async (_e, modelsPath) => {
  if (process.platform === 'win32') {
    const r = await run('setx', ['OLLAMA_MODELS', modelsPath])
    return { ok: r.ok }
  }

  const profilePath = process.platform === 'darwin'
    ? path.join(os.homedir(), '.zprofile')
    : path.join(os.homedir(), '.profile')
  const exportLine = `export OLLAMA_MODELS="${modelsPath}"`

  try {
    const existing = fs.existsSync(profilePath) ? fs.readFileSync(profilePath, 'utf-8') : ''
    if (existing.includes('OLLAMA_MODELS=')) {
      const updated = existing.replace(/^export OLLAMA_MODELS=.*$/m, exportLine)
      fs.writeFileSync(profilePath, updated, 'utf-8')
    } else {
      fs.appendFileSync(profilePath, `\n${exportLine}\n`, 'utf-8')
    }
    return Promise.resolve({ ok: true })
  } catch (err) {
    return Promise.resolve({ ok: false, error: err.message })
  }
})

// Graphics memory warning (src/exec/gpu-memory.js). Demo mode replaces the read.
let gpuMemoryWarning = () => checkGpuMemory({
  platform: process.platform, arch: process.arch, totalMemBytes: os.totalmem(), run,
})
ipcMain.handle('gpu-memory-warning', () => gpuMemoryWarning())

// Optional Ollama speed settings (src/exec/ollama-tuning.js). Demo mode
// replaces ollamaTuning and installedModel with fakes.
let ollamaTuning = null
const getOllamaTuning = () => (ollamaTuning ??= createOllamaTuning({
  platform: process.platform,
  io: createSystemIo({ run, recordFile: path.join(USER_DATA, 'ollama-tuning.json') }),
}))
let installedModel = (emberPath) => {
  try {
    return envValue(fs.readFileSync(path.join(emberPath, '.env'), 'utf-8'), 'EMBER_MODEL')
  } catch {
    return null
  }
}
// The update path has no model selection, so it sends none and .env is read.
const chosenModel = ({ model, emberPath } = {}) => model || installedModel(emberPath)

ipcMain.handle('ollama-fast-offer', (_e, args) => getOllamaTuning().offer(chosenModel(args)))
ipcMain.handle('ollama-fast-apply', (_e, args) => getOllamaTuning().apply(chosenModel(args)))
ipcMain.handle('ollama-fast-undo-status', () => getOllamaTuning().undoStatus())
ipcMain.handle('ollama-fast-undo', () => getOllamaTuning().undo())

ipcMain.handle('get-platform', () => process.platform)

ipcMain.handle('restart-computer', () => {
  if (process.platform === 'win32') {
    spawn('shutdown', ['/r', '/t', '30', '/c', 'Restarting for Docker Desktop setup. Run Ember Setup again after restart.'], { shell: true })
  } else if (process.platform === 'linux') {
    // A GUI app can't run "sudo shutdown" (no terminal for the password prompt),
    // and a reboot/re-login is what actually applies docker-group membership.
    // Ask the user to do it themselves rather than firing a command that fails.
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Reboot needed',
      message: 'Please reboot, or log out and back in, to finish Docker setup.',
      detail: 'Adding your user to the "docker" group only takes effect after a new login session. Once you have logged back in, run Ember Setup again.',
      buttons: ['OK'],
    })
  } else {
    spawn('sudo', ['shutdown', '-r', '+1', 'Restarting for Docker setup. Run Ember Setup again after restart.'], { shell: true })
  }
})

ipcMain.handle('get-demo-mode', () => DEMO_MODE)

ipcMain.handle('check-tailscale-installed', async () => {
  return probe(['tailscale', '--version'])
})

ipcMain.handle('check-tailscale-status', async () => {
  let out = ''
  const r = await run('tailscale', ['status', '--json'], { onData: (chunk) => (out += chunk) })
  if (!r.ok) return { ok: false }
  try {
    const status = JSON.parse(out)
    return { ok: true, hostname: status.Self?.HostName || null }
  } catch {
    return { ok: true, hostname: null }
  }
})

ipcMain.handle('get-tailscale-ip', async () => {
  const r = await run('tailscale', ['ip', '-4'])
  const ip = r.stdout.trim()
  return r.ok && ip ? { ok: true, ip } : { ok: false }
})

ipcMain.handle('run-tailscale-serve', async () => {
  // Always proxy to localhost — Tailscale handles external routing itself.
  // The API binds to 127.0.0.1 and Tailscale serve forwards traffic to it.
  let out = ''
  const r = await run('tailscale', ['serve', '--bg', '--https=443', 'http://127.0.0.1:8000'], {
    onData: (chunk) => (out += chunk),
  })
  if (r.error !== null) return { ok: false, output: r.error }
  return { ok: r.ok, output: out.trim() }
})

ipcMain.handle('get-tailscale-dns', async () => {
  // The validated host, so the renderer shows a name only when open-ember would
  // open it (a DNSName outside <machine>.<tailnet>.ts.net reads as not set up).
  return tailnetHostFromDnsName(parseTailscaleDns(await run('tailscale', ['status', '--json'])))
})

// Demo mode: every IPC handler that touches real infrastructure is replaced
// with a fake that returns realistic data after a short delay, so the full
// UI can be exercised in e2e tests and during development.

if (DEMO_MODE) {
  console.log('[DEMO MODE] Running with simulated install steps')

  // With --demo-ui-rebuild=refused-once, only the first check finds no UI.
  let demoUiChecks = 0
  ipcMain.removeHandler('check-ui-built')
  ipcMain.handle('check-ui-built', async () => {
    demoUiChecks++
    return { ok: !DEMO_UI_REBUILD || (DEMO_UI_REBUILD === 'refused-once' && demoUiChecks > 1) }
  })

  ipcMain.removeHandler('detect-hardware')
  ipcMain.handle('detect-hardware', async () => ({
    ram: 32,
    gpu: 'NVIDIA RTX 4090 (demo)',
    recommendation: { model: 'qwen3:8b', reason: '32 GB RAM — best overall for Ember (demo)' },
  }))

  //   --demo-gpu-mib=<MiB>|none: graphics memory (default: 8192).
  //   --demo-gpu-delay=<ms>: how long the read takes.
  gpuMemoryWarning = async () => {
    await sleep(Number(demoArg('demo-gpu-delay')) || 0)
    const mib = demoArg('demo-gpu-mib') || '8192'
    return gpuWarning(mib === 'none' ? null : Number(mib))
  }

  // Override prerequisites — all pass
  ipcMain.removeHandler('check-prerequisites')
  ipcMain.handle('check-prerequisites', async () => ({
    docker: { ok: true, version: 'Docker version 27.5.1 (demo)' },
    python: withPythonFloor({ ok: true, version: demoPythonVersion }),
    ollama: withOllamaFloor({ ok: true, version: demoOllamaVersion }),
    git: { ok: true, version: 'git version 2.47.0 (demo)' },
    node: { ok: true, version: 'v24.14.0 (demo)' },
  }))

  ipcMain.removeHandler('check-winget')
  ipcMain.handle('check-winget', async () => ({ available: true }))

  ipcMain.removeHandler('upgrade-ollama')
  ipcMain.handle('upgrade-ollama', async () => {
    await sleep(1500)
    sendLog('prereq-install-progress', { name: 'ollama', text: 'Upgrading ollama... done (demo)\n' })
    demoOllamaVersion = `ollama version is ${OLLAMA_MIN_VERSION} (demo)`
    return { ok: true }
  })

  ipcMain.removeHandler('install-prerequisite')
  ipcMain.handle('install-prerequisite', async (_e, { name }) => {
    await sleep(1500)
    sendLog('prereq-install-progress', { name, text: `Installing ${name}... done (demo)\n` })
    if (name === 'python') demoPythonVersion = DEMO_PYTHON_AT_FLOOR
    return { ok: true, needsRestart: name === 'docker' }
  })

  // Override ollama models — return fake list
  ipcMain.removeHandler('get-ollama-models')
  ipcMain.handle('get-ollama-models', async () => [
    'qwen2.5:14b',
    'llama3.2:3b',
    'qwen3-vl:8b',
    'mistral:7b',
    'nomic-embed-text:latest',
  ])

  // Override pull — simulate progress
  ipcMain.removeHandler('pull-ollama-model')
  ipcMain.handle('pull-ollama-model', async (_e, model) => {
    const msgs = [
      `pulling manifest for ${model}\n`,
      'pulling abc123... 100%\n',
      'verifying sha256 digest\n',
      `success\n`,
    ]
    for (const msg of msgs) {
      sendLog('ollama-pull-progress', msg)
      await sleep(400)
    }
    return { ok: true }
  })

  // Override write-env — just pretend
  ipcMain.removeHandler('write-env')
  ipcMain.handle('write-env', async () => {
    await sleep(300)
    return { ok: true }
  })

  // Override create-vault — just pretend
  ipcMain.removeHandler('create-vault')
  ipcMain.handle('create-vault', async () => {
    await sleep(200)
    return { ok: true }
  })

  // Override install steps — simulate with delays and fake log output
  ipcMain.removeHandler('run-install-step')
  ipcMain.handle('run-install-step', async (_e, { step }) => {
    const simulations = {
      venv: {
        delay: 1500,
        logs: ['Creating virtual environment...\n', 'Done.\n'],
      },
      pip: {
        delay: 4000,
        logs: [
          'Collecting fastapi\n',
          '  Downloading fastapi-0.115.0.tar.gz\n',
          'Collecting sentence-transformers\n',
          '  Downloading sentence_transformers-3.4.1.tar.gz (200 kB)\n',
          'Collecting torch\n',
          '  Downloading torch-2.6.0 (demo, skipping real download)\n',
          'Installing collected packages: ...\n',
          'Successfully installed 42 packages\n',
        ],
      },
      apikey: {
        delay: 1000,
        logs: [
          'Generating API key...\n',
          'API key stored in Credential Manager.\n',
          'Key: ember_demo_xxxxxxxxxxxx\n',
        ],
      },
      'build-ui': {
        delay: 3000,
        logs: [
          'Cloning ember-2-ui...\n',
          'Installing UI dependencies...\n',
          'Building Ember UI...\n',
          'vite v6.4.1 building for production...\n',
          '✓ 306 modules transformed.\n',
          'UI installed ✓\n',
        ],
      },
      docker: {
        delay: 2500,
        logs: [
          'Creating ember-searxng ... done\n',
          'Waiting for search engine to be ready...\n',
          'Search engine ready ✓\n',
        ],
      },
    }

    if (step === 'build-ui' && (DEMO_UI_REBUILD === 'refused' || DEMO_UI_REBUILD === 'refused-once')) {
      return { ok: false, stage: 'ui-move', error: 'UI update failed: C:\\demo\\ember-2-ui has local changes (demo)' }
    }
    if (step === 'build-ui' && DEMO_UI_REBUILD === 'npm') {
      return { ok: false, stage: 'ui-npm', error: 'npm ci failed: spawn npm ENOENT (demo).' }
    }
    if (step === 'build-ui' && DEMO_UI_REBUILD === 'busy') {
      return { ok: false, busy: true, error: 'An update is still running. Wait for it to finish, then try again.' }
    }
    if (step === 'build-ui' && DEMO_UI_REBUILD === 'warning') {
      return { ok: true, warning: 'C:\\demo\\ember-2-ui is a full git clone, built as it stands (demo)' }
    }
    const sim = simulations[step]
    if (!sim) return { ok: false }

    const perLog = sim.delay / sim.logs.length
    for (const text of sim.logs) {
      sendLog('install-log', { step, text })
      await sleep(perLog)
    }
    mainWindow.webContents.send('install-step-done', { step, ok: true })
    return { ok: true }
  })

  // Override update check — no update in demo
  ipcMain.removeHandler('check-for-update')
  ipcMain.handle('check-for-update', async () => ({ hasUpdate: false }))

  // When --demo-updates is set, pretend an install exists so init() enters
  // the update-check branch and shows the update screen on boot. Without
  // this the demo boots to Welcome instead.
  if (HAS_DEMO_UPDATES_FLAG) {
    ipcMain.removeHandler('get-ember-path')
    ipcMain.handle('get-ember-path', () => 'C:/demo/ember-2')
  }

  // Override unified update checker — no updates in demo, OR fake updates
  // for all three repos when --demo-updates is set (for demoing the screen).
  ipcMain.removeHandler('check-all-updates')
  ipcMain.handle('check-all-updates', async () => {
    if (HAS_DEMO_UPDATES_FLAG) {
      return {
        reachable: !DEMO_UNREACHABLE,
        installer: {
          hasUpdate: true,
          installed: app.getVersion(),
          latest: '0.7.0',
          notes: 'Update screen learned to glow when it works.',
        },
        // Backend and UI target the pin, as in real mode.
        backend: {
          hasUpdate: true,
          installed: 'v0.17.0',
          latest: EMBER_TAG,
          apiRunning: true,
          notes: 'Faster retrieval and a steadier conversation memory.',
        },
        ui: {
          hasUpdate: true,
          installed: '0.17.0',
          latest: EMBER_VERSION,
          notes: 'Citation popovers and a calmer empty state.',
        },
      }
    }
    return {
      reachable: !DEMO_UNREACHABLE,
      installer: { hasUpdate: false, installed: app.getVersion(), latest: app.getVersion() },
      backend: { hasUpdate: false, installed: `${EMBER_TAG} (demo)`, latest: EMBER_TAG, apiRunning: true },
      ui: { hasUpdate: false, installed: `${EMBER_VERSION} (demo)`, latest: EMBER_VERSION },
    }
  })

  ipcMain.removeHandler('run-all-updates')
  ipcMain.handle('run-all-updates', async (_e, payload) => {
    if (HAS_DEMO_UPDATES_FLAG) {
      const updates = payload?.updates || { backend: true, ui: true, installer: true }
      const log = (text) => sendLog('update-all-log', text)
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))

      if (DEMO_UPDATE_ALL === 'busy') {
        return { ok: false, busy: true, error: 'A fresh install is still running. Wait for it to finish, then try again.' }
      }
      if (DEMO_UPDATE_ALL === 'failed' || DEMO_UPDATE_ALL === 'failed-no-reason') {
        log('Updating Ember UI...\n')
        await wait(500)
        const error = DEMO_UPDATE_ALL === 'failed' ? 'The UI build exited with code 1: Could not resolve "./App" (demo).' : undefined
        return { ok: false, stage: 'ui-build', error }
      }

      let backendSetup = null
      if (updates.backend) {
        log('Updating Ember backend...\n')
        await wait(1500)
        log(`  moved to ${EMBER_TAG}\n`)
        await wait(900)
        backendSetup = DEMO_UPDATE_ALL === 'setup-unfinished'
          ? { ok: false, pipOk: true, dockerOk: false, apiOk: false }
          : { ok: true, pipOk: true, dockerOk: true, apiOk: true }
      }
      if (updates.ui) {
        log('Updating Ember UI...\n')
        await wait(1500)
        log('  built dist/\n')
        await wait(900)
      }
      // With --demo-installer-update the renderer downloads it afterwards, as in real mode.
      if (updates.installer && !DEMO_INSTALLER_UPDATE) {
        log('Downloading installer update...\n')
        await wait(1600)
        log('  installer ready\n')
        await wait(700)
      }
      // The installer download runs only with --demo-installer-update; the
      // other update-screen tests end on the Done screen.
      return { ok: true, needsInstallerUpdate: !!(DEMO_INSTALLER_UPDATE && updates.installer), backendSetup }
    }
    return { ok: true, needsInstallerUpdate: false }
  })

  // Installer self-update: progress events, then update-downloaded, as
  // electron-updater emits them. Installing is a no-op so demo never quits.
  ipcMain.removeHandler('download-installer-update')
  ipcMain.handle('download-installer-update', async () => {
    if (DEMO_INSTALLER_UPDATE === 'manual') {
      return manualResult('On this platform, download the latest installer from the GitHub Releases page. (demo)')
    }
    if (DEMO_INSTALLER_UPDATE === 'stall') {
      // The real stall logic against an updater that reports 10% and goes quiet.
      const updater = new EventEmitter()
      updater.checkForUpdates = async () => ({ isUpdateAvailable: true })
      updater.downloadUpdate = () => {
        updater.emit('download-progress', { percent: 10 })
        mainWindow?.webContents.send('installer-download-progress', { percent: 10 })
        return new Promise(() => {})
      }
      return downloadInstallerUpdate(updater, 'win32', { stallMs: 1500 })
    }
    for (const percent of [10, 45, 80, 100]) {
      mainWindow?.webContents.send('installer-download-progress', { percent })
      await sleep(300)
    }
    mainWindow?.webContents.send('installer-update-downloaded')
    return { ok: true }
  })
  ipcMain.removeHandler('install-installer-update')
  ipcMain.handle('install-installer-update', () => {})

  // Override Tailscale checks — simulate installed + connected
  ipcMain.removeHandler('check-tailscale-installed')
  ipcMain.handle('check-tailscale-installed', async () => ({
    ok: true, version: 'tailscale v1.78.1 (demo)',
  }))

  ipcMain.removeHandler('check-tailscale-status')
  ipcMain.handle('check-tailscale-status', async () => {
    await sleep(500)
    return { ok: true, hostname: 'ember-desktop' }
  })

  ipcMain.removeHandler('get-tailscale-ip')
  ipcMain.handle('get-tailscale-ip', async () => {
    await sleep(300)
    return { ok: true, ip: '100.72.128.44' }
  })

  // Test seam: --demo-tailnet-dns=<name> sets the DNSName the demo Tailscale reports.
  const DEMO_TAILNET_HOST = demoArg('demo-tailnet-dns') || 'ember.example.ts.net'

  // Test seams: --demo-serve-up starts with Serve already up (an installer
  // restart); a test sets globalThis.__emberDemoServe.up = false to reset Serve.
  const demoServe = () => (globalThis.__emberDemoServe ||= { up: process.argv.includes('--demo-serve-up') })
  probeServeHost = async () => (demoServe().up ? tailnetHostFromDnsName(DEMO_TAILNET_HOST) : null)

  ipcMain.removeHandler('run-tailscale-serve')
  ipcMain.handle('run-tailscale-serve', async () => {
    await sleep(1000)
    demoServe().up = true
    return { ok: true, output: `Available at https://${DEMO_TAILNET_HOST}` }
  })

  ipcMain.removeHandler('get-tailscale-dns')
  ipcMain.handle('get-tailscale-dns', async () => {
    await sleep(300)
    return tailnetHostFromDnsName(DEMO_TAILNET_HOST)
  })

  ipcMain.removeHandler('check-ember-update')
  ipcMain.handle('check-ember-update', async () => {
    await sleep(600)
    return { hasUpdate: false, installed: EMBER_TAG, latest: EMBER_VERSION }
  })

  ipcMain.removeHandler('check-docker-daemon')
  ipcMain.handle('check-docker-daemon', async () => ({ ok: true }))

  ipcMain.removeHandler('check-docker-containers')
  ipcMain.handle('check-docker-containers', async () => ({ ok: true, count: 2 }))

  ipcMain.removeHandler('check-venv-lock')
  ipcMain.handle('check-venv-lock', async () => ({ locked: false }))

  ipcMain.removeHandler('start-api')
  ipcMain.handle('start-api', async () => ({ ok: true }))
  ipcMain.removeHandler('check-api-health')
  ipcMain.handle('check-api-health', async () => {
    await sleep(2000)
    return { ok: true, probe: 'health' }
  })
  ipcMain.removeHandler('get-api-startup-log-tail')
  ipcMain.handle('get-api-startup-log-tail', async () => ({ tail: '' }))

  ipcMain.removeHandler('get-vault-storage')
  ipcMain.handle('get-vault-storage', async () => {
    await sleep(300)
    return {
      current_bytes: 15728640,
      current_human: '15.0 MB',
      growth_rate_bytes_per_day: 524288,
      projected_30d_bytes: 31457280,
      projected_30d_human: '30.0 MB',
      sampled_days: 14,
    }
  })

  ipcMain.removeHandler('set-startup-task')
  ipcMain.handle('set-startup-task', async () => ({ ok: true }))
  ipcMain.removeHandler('get-startup-task')
  ipcMain.handle('get-startup-task', async () => ({ enabled: false }))

  // Override clone — simulate progress
  ipcMain.removeHandler('clone-ember-repo')
  ipcMain.handle('clone-ember-repo', async (_e, { parentDir }) => {
    const msgs = [
      'Cloning into ember-2...\n',
      'Receiving objects: 100%\n',
      'Resolving deltas: 100%\n',
      'done.\n',
    ]
    for (const msg of msgs) {
      sendLog('clone-progress', msg)
      await sleep(600)
    }
    return { ok: true, path: parentDir + '/ember-2' }
  })

  ipcMain.removeHandler('get-default-install-dir')
  ipcMain.handle('get-default-install-dir', () => {
    return process.platform === 'win32' ? 'C:\\Ember-2' : path.join(os.homedir(), 'Ember-2')
  })

  // Override dev mode — just pretend
  ipcMain.removeHandler('setup-dev-mode')
  ipcMain.handle('setup-dev-mode', async () => {
    await sleep(300)
    return { ok: true }
  })

  ipcMain.removeHandler('scan-for-ember')
  ipcMain.handle('scan-for-ember', () => ({ found: false }))

  // Override target path check — no existing install in demo mode
  ipcMain.removeHandler('check-target-path')
  ipcMain.handle('check-target-path', (_e, { parentDir }) => (DEMO_EXISTING_UPDATE
    ? { exists: true, isEmber: true, version: '0.17.0', path: `${parentDir}/ember-2` }
    : { exists: false }))

  // Override update/fresh install — simulate
  ipcMain.removeHandler('update-existing-ember')
  ipcMain.handle('update-existing-ember', async (_e, { emberPath }) => {
    if (DEMO_EXISTING_UPDATE === 'refused') {
      const error = `${emberPath} is a full git clone, not an installer install; update it with git yourself (demo)`
      return { ok: false, error, path: emberPath }
    }
    if (DEMO_EXISTING_UPDATE === 'failed') return { ok: false, path: emberPath }
    const msgs = [`ember-2 is already at ${EMBER_TAG}, the release this installer pins.\n`]
    for (const msg of msgs) {
      sendLog('clone-progress', msg)
      await sleep(600)
    }
    return { ok: true, path: emberPath }
  })

  ipcMain.removeHandler('fresh-install-ember')
  ipcMain.handle('fresh-install-ember', async (_e, { parentDir }) => {
    const msgs = [`Cloning into ${parentDir}/ember-2...\n`, 'Receiving objects: 100%\n', 'done.\n']
    for (const msg of msgs) {
      sendLog('clone-progress', msg)
      await sleep(600)
    }
    return { ok: true, path: parentDir + '/ember-2' }
  })

  ipcMain.removeHandler('get-recommended-models')
  ipcMain.handle('get-recommended-models', async () => ({
    recommended: [
      { id: 'qwen3:4b', name: 'Qwen 3 4B', desc: 'Needs 5 GB RAM. Low-RAM Qwen 3 variant for older or modest hardware. Evaluated on Ember-specific prompts; competitive with qwen3:8b at lower resource requirements.', size: '~2.5 GB', installed: false },
      { id: 'qwen3:8b', name: 'Qwen 3 8B', desc: 'Needs 8 GB RAM. Pareto winner across evaluated dimensions for Ember — strongest preference expression and memory grounding at this footprint.', size: '~4.9 GB', recommended: true, installed: true },
      { id: 'qwen3:14b', name: 'Qwen 3 14B', desc: 'Needs 16 GB RAM. Higher-capability dense Qwen 3 variant. Recommended on architecture and hardware fit; not yet evaluated on Ember-specific prompts.', size: '~9 GB', installed: true },
      { id: 'qwen3:30b-a3b', name: 'Qwen 3 30B MoE', desc: 'Needs 24 GB RAM. Faster per-token inference than qwen3:14b at comparable quality because only 3B parameters activate per token. Largest disk footprint. Not yet evaluated on Ember-specific prompts.', size: '~18 GB', installed: false },
    ],
    vision: [
      { id: 'qwen3-vl:8b', name: 'Qwen3 VL 8B', desc: 'Can analyze images you share', size: '~6 GB', recommended: true, installed: true },
      { id: 'qwen3-vl:2b', name: 'Qwen3 VL 2B', desc: 'Smaller and faster. Lower accuracy on dense text and charts.', size: '~2 GB', installed: false },
    ],
    installed: ['qwen3:8b', 'qwen3:14b', 'qwen3-vl:8b'],
  }))

  // Ollama speed settings, held in memory. Calls that would change the machine
  // are recorded in globalThis.__ollamaCalls for e2e.
  //   --demo-vram=<MiB>: the NVIDIA card's memory (default: no card).
  //   --demo-env-model=<id>: the model .env names (default: qwen3:8b).
  //   --demo-ollama-env=NAME=value,...: user variables already set.
  //   --demo-ollama-owned=NAME,...: variables an earlier run set.
  //   --demo-ollama-fail=write|partial|restart
  const demoList = (name) => (demoArg(name) || '').split(',').filter(Boolean)
  const demoEnv = Object.fromEntries(demoList('demo-ollama-env').map((pair) => pair.split('=')))
  const demoOllamaFail = demoArg('demo-ollama-fail')
  let demoRecord = demoList('demo-ollama-owned')
  let demoWrites = 0
  globalThis.__ollamaCalls = []
  installedModel = () => demoArg('demo-env-model') || 'qwen3:8b'
  ollamaTuning = createOllamaTuning({
    platform: 'win32',
    io: {
      vramMib: async () => Number(demoArg('demo-vram')) || null,
      readEnv: async () => Object.fromEntries(
        Object.entries(demoEnv).map(([name, user]) => [name, { user, machine: null }])
      ),
      writeEnv: async (name, value) => {
        await sleep(100)
        if (demoOllamaFail === 'write' || (demoOllamaFail === 'partial' && demoWrites++ > 0)) return false
        globalThis.__ollamaCalls.push(`${name}=${value}`)
        if (value === null) delete demoEnv[name]
        else demoEnv[name] = value
        return true
      },
      restart: async () => {
        await sleep(300)
        globalThis.__ollamaCalls.push('restart')
        return demoOllamaFail !== 'restart'
      },
      readRecord: () => demoRecord,
      writeRecord: (names) => { demoRecord = names },
    },
  })

  // Test seam (issue #12): make selected channels reject on purpose. Registered
  // last so it overrides any demo handler for the same channel.
  for (const channel of DEMO_FAIL_CHANNELS) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async () => {
      throw new Error(`[demo-fail] ${channel} rejected on purpose`)
    })
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
