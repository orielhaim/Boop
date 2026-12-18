param(
  [Parameter(Mandatory)][string]$AgentDevice,
  [Parameter(Mandatory)][string]$Serial,
  [Parameter(Mandatory)][string]$OutputDirectory,
  [ValidatePattern('^com\.orielhaim\.boop(?:\.[a-z][a-z0-9_]*)*$')][string]$ApplicationId = 'com.orielhaim.boop',
  [ValidateRange(1, 500)][int]$Flings = 12,
  [int]$X = 520,
  [int]$StartY = 1710,
  [int]$EndY = 880,
  [ValidateSet('GfxInfo', 'Timeline', 'Detailed', 'NativeHeap')][string]$Capture = 'Timeline',
  [ValidateSet('ping-pong', 'one-way')][string]$Pattern = 'ping-pong'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$package = $ApplicationId
$adb = (Get-Command adb -CommandType Application).Source
$output = New-Item -ItemType Directory -Force -Path $OutputDirectory
$remoteTrace = "/data/misc/perfetto-traces/boop-$([guid]::NewGuid().ToString('N')).pftrace"
$duration = 10000 + $Flings * 800
$graphicsCategory = if ($Capture -eq 'Detailed') { 'atrace_categories: "gfx"' } else { '' }
$fileWriting = if ($Flings -gt 24) { 'write_into_file: true file_write_period_ms: 1000' } else { '' }
$heapSource = if ($Capture -eq 'NativeHeap') {
  @"
data_sources {
  config {
    name: "android.heapprofd"
    heapprofd_config {
      process_cmdline: "$package"
      sampling_interval_bytes: 131072
      shmem_size_bytes: 16777216
      continuous_dump_config { dump_interval_ms: 2000 }
    }
  }
}
"@
} else { '' }
$config = @"
buffers { size_kb: 65536 fill_policy: RING_BUFFER }
duration_ms: $duration
$fileWriting
$heapSource
data_sources {
  config {
    name: "linux.ftrace"
    ftrace_config {
      ftrace_events: "sched/sched_switch"
      ftrace_events: "sched/sched_wakeup"
      ftrace_events: "power/cpu_frequency"
      $graphicsCategory
      atrace_categories: "view"
      atrace_categories: "input"
      atrace_categories: "dalvik"
      atrace_categories: "binder_driver"
      atrace_apps: "$package"
    }
  }
}
data_sources { config { name: "android.surfaceflinger.frametimeline" } }
data_sources { config { name: "android.gpu.memory" } }
data_sources {
  config {
    name: "linux.process_stats"
    process_stats_config { scan_all_processes_on_start: true proc_stats_poll_ms: 250 }
  }
}
"@

function Save-AdbOutput($name, [string[]]$adbArgs) {
  & $adb -s $Serial @adbArgs | Set-Content -Encoding utf8 (Join-Path $output.FullName $name)
}

$processId = (& $adb -s $Serial shell pidof $package).Trim()
if (!$processId) { throw 'Open a populated Social feed before capturing.' }
$renderer = (& $adb -s $Serial shell dumpsys SurfaceFlinger | Select-String '^GLES:' | Select-Object -First 1).Line
@{
  applicationId = $ApplicationId
  processId = [int]$processId
  device = $Serial
  build = & $adb -s $Serial shell getprop ro.build.fingerprint
  renderer = $renderer
  mode = $Capture
  flings = $Flings
  pattern = $Pattern
  start = @($X, $StartY)
  end = @($X, $EndY)
  pauseMs = 350
} | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $output.FullName 'workload.json')
Save-AdbOutput 'memory-before.txt' @('shell', 'dumpsys', 'meminfo', $package)
$tracePid = $null
try {
  if ($Capture -ne 'GfxInfo') {
    $tracePid = ($config | & $adb -s $Serial shell perfetto --txt -c - --background-wait -o $remoteTrace).Trim()
    if ($tracePid -notmatch '^\d+$') { throw "Unexpected Perfetto process ID $tracePid" }
  }
  & $adb -s $Serial shell dumpsys gfxinfo $package reset | Out-Null
  & $AgentDevice swipe $X $StartY $X $EndY --pattern $Pattern --count $Flings --pause-ms 350 --no-post-gesture-stabilization
  Save-AdbOutput 'frames.txt' @('shell', 'dumpsys', 'gfxinfo', $package, 'framestats')
  Save-AdbOutput 'memory-after.txt' @('shell', 'dumpsys', 'meminfo', $package)
  $endProcessId = (& $adb -s $Serial shell pidof $package).Trim()
  if ($processId -ne $endProcessId) { throw 'Boop restarted during the workload.' }
  if (!$tracePid) { return }
  & $adb -s $Serial shell kill -INT $tracePid
  $traceClock = [Diagnostics.Stopwatch]::StartNew()
  do {
    $active = & $adb -s $Serial shell "if [ -d /proc/$tracePid ]; then echo active; fi"
    if (!$active) { break }
    Start-Sleep -Milliseconds 250
  } while ($traceClock.Elapsed.TotalSeconds -lt 10)
  if ($active) { throw 'Perfetto did not finish writing the trace.' }
  & $adb -s $Serial pull $remoteTrace (Join-Path $output.FullName 'scroll.pftrace')
} finally {
  if ($tracePid -match '^\d+$') {
    & $adb -s $Serial shell rm -f $remoteTrace
  }
}
