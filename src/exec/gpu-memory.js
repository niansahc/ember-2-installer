// Reads the graphics memory size. Windows reads the 64-bit registry value, for
// any vendor; WMI's AdapterRAM is 32-bit and stops at 4 GB.

const { largestAdapterMib, unifiedGraphicsMib, gpuWarning } = require('../lib/gpu-memory')
const { TIMEOUTS } = require('./limits')

const DISPLAY_CLASS = '{4d36e968-e325-11ce-bfc1-08002be10318}'

const WINDOWS_SCRIPT = [
  `$ErrorActionPreference='Stop'`,
  `$present=@(Get-PnpDevice -Class Display -PresentOnly | ForEach-Object { (Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\' + $_.InstanceId)).Driver })`,
  `$adapters=@(Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\${DISPLAY_CLASS}' -ErrorAction SilentlyContinue | Where-Object PSChildName -match '^\\d{4}$' | ForEach-Object { @{key='${DISPLAY_CLASS}\\' + $_.PSChildName; bytes=(Get-ItemProperty $_.PSPath).'HardwareInformation.qwMemorySize'} })`,
  `@{present=$present; adapters=$adapters} | ConvertTo-Json -Compress -Depth 3`,
].join('; ')

async function windowsMib(run) {
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], {
    shell: false, timeout: TIMEOUTS.gpuMemory,
  })
  if (!r.ok) return null
  try {
    return largestAdapterMib(JSON.parse(r.stdout))
  } catch {
    return null
  }
}

// The size in MiB, or null when it could not be read. Linux and Intel Macs
// have no reader.
async function readGpuMib({ platform, arch, totalMemBytes, run }) {
  if (platform === 'win32') return windowsMib(run)
  if (platform === 'darwin' && arch === 'arm64') return unifiedGraphicsMib(totalMemBytes)
  return null
}

const checkGpuMemory = async (machine) => gpuWarning(await readGpuMib(machine))

module.exports = { readGpuMib, checkGpuMemory }
