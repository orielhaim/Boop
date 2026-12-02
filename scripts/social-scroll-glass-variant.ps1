param(
  [Parameter(Mandatory)][ValidateSet('OptimizedOptical', 'Translucent', 'WithoutBackdrop', 'WithoutBackdropBlur')][string]$Variant,
  [Parameter(Mandatory)][string]$OutputDirectory,
  [ValidateSet('x86_64', 'arm64-v8a')][string]$Abi = 'x86_64',
  [string[]]$GradleArguments = @()
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path -Parent $PSScriptRoot
$android = Join-Path $root 'android'
$apk = Join-Path $android 'app/build/outputs/apk/release/app-release.apk'
$sourcePath = Join-Path $root 'src/components/glassyui/glass-renderer.tsx'
$output = New-Item -ItemType Directory -Force -Path $OutputDirectory
$originalBytes = [IO.File]::ReadAllBytes($sourcePath)
$source = [IO.File]::ReadAllText($sourcePath)
$diagnosticSource = $source
switch ($Variant) {
  'OptimizedOptical' {
    $from = 'mode={overSocial && Platform.OS === "android" ? "translucent" : "optical"}'
    $to = 'mode="optical"'
  }
  'WithoutBackdrop' {
    $from = 'enabled={enabled && !preferences.reduceTransparency}'
    $to = 'enabled={false}'
  }
  'WithoutBackdropBlur' {
    $from = 'backdropBlurRadius={lens ? undefined : 8}'
    $to = 'backdropBlurRadius={undefined}'
  }
}
if ($Variant -ne 'Translucent') {
  if ([regex]::Matches($source, [regex]::Escape($from)).Count -ne 1) {
    throw 'Expected one renderer prop to replace. Inspect the current renderer before tracing.'
  }
  $diagnosticSource = $source.Replace($from, $to)
}

$previousApk = $null
if (Test-Path -LiteralPath $apk) {
  $previousApk = Join-Path $output.FullName "original-$([guid]::NewGuid().ToString('N')).apk"
  Copy-Item -LiteralPath $apk -Destination $previousApk
}
$buildLog = Join-Path $output.FullName "$Variant-build.log"
Push-Location $android
try {
  if ($diagnosticSource -cne $source) {
    [IO.File]::WriteAllText($sourcePath, $diagnosticSource)
  }
  & .\gradlew.bat :app:assembleRelease "-PreactNativeArchitectures=$Abi" @GradleArguments *> $buildLog
  Copy-Item -LiteralPath $apk -Destination (Join-Path $output.FullName "$Variant.apk")
} finally {
  Pop-Location
  if ([IO.File]::ReadAllText($sourcePath) -ceq $diagnosticSource) {
    [IO.File]::WriteAllBytes($sourcePath, $originalBytes)
  } else {
    Write-Warning "The renderer changed during the build. Inspect $sourcePath before the next build."
  }
  if ($previousApk) {
    Move-Item -LiteralPath $previousApk -Destination $apk -Force
  } elseif (Test-Path -LiteralPath $apk) {
    Remove-Item -LiteralPath $apk
  }
}
