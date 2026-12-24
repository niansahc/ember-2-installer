// Reads the graphics memory size and adapter name. Windows reads the 64-bit registry value, for
// any vendor; WMI's AdapterRAM is 32-bit and stops at 4 GB.

const { largestAdapterMib, adapterName, unifiedGraphicsMib } = require('../lib/gpu-memory')
const { TIMEOUTS } = require('./limits')

const DISPLAY_CLASS = '{4d36e968-e325-11ce-bfc1-08002be10318}'

const WINDOWS_SCRIPT = [
  `$ErrorActionPreference='Stop'`,
  `$present=@(Get-PnpDevice -Class Display -PresentOnly | ForEach-Object { (Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\' + $_.InstanceId)).Driver })`,
  `$adapters=@(Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\${DISPLAY_CLASS}' -ErrorAction SilentlyContinue | Where-Object PSChildName -match '^\\d{4}$' | ForEach-Object { @{key='${DISPLAY_CLASS}\\' + $_.PSChildName; bytes=(Get-ItemProperty $_.PSPath).'HardwareInformation.qwMemorySize'; name=(Get-ItemProperty $_.PSPath).DriverDesc} })`,
  `@{present=$present; adapters=$adapters} | ConvertTo-Json -Compress -Depth 3`,
].join('; ')

const UNREAD = Object.freeze({ mib: null, name: null })

async function readWindows(run) {
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], {
    shell: false, timeout: TIMEOUTS.gpuMemory,
  })
  if (!r.ok) return UNREAD
  try {
    const reading = JSON.parse(r.stdout)
    return { mib: largestAdapterMib(reading), name: adapterName(reading) }
  } catch {
    return UNREAD
  }
}

// { mib, name }, each null when it could not be read. Linux and Intel Macs have
// no reader, and only Windows reads a name.
async function readGpu({ platform, arch, totalMemBytes, run }) {
  if (platform === 'win32') return readWindows(run)
  if (platform === 'darwin' && arch === 'arm64') return { mib: unifiedGraphicsMib(totalMemBytes), name: null }
  return UNREAD
}

// One read per launch, shared by the warning and the model recommendation.
function createGpuReader(machine) {
  let pending
  return () => (pending ??= readGpu(machine))
}

module.exports = { readGpu, createGpuReader }
