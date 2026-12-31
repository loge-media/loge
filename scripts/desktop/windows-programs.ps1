# Compiles Loge.exe and loge-helper.exe on this Windows, for `node scripts/desktop/build.ts --target windows-x64
# --windows-programs DIR` on Linux. CI's Windows job runs it; on a Windows of your own it does the same:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\desktop\windows-programs.ps1 -Out C:\somewhere
#
# WebView2's SDK comes from NuGet, checked against the SHA-256 in components.json. Nothing is installed.
# -Libraries puts what Loge.exe needs next to it there, too: to run it as it is (window-smoke.ts).
param([Parameter(Mandatory = $true)][string]$Out, [switch]$Libraries)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$wv = (Get-Content -Raw (Join-Path $root "scripts\desktop\components.json") | ConvertFrom-Json).'windows-x64'.webview2
$work = Join-Path ([IO.Path]::GetTempPath()) ("loge-programs-" + [guid]::NewGuid())
New-Item -ItemType Directory $work | Out-Null
try {
  Copy-Item (Join-Path $root "scripts\desktop\files\windows\*") $work
  $pkg = Join-Path $work "webview2.zip"
  Invoke-WebRequest -UseBasicParsing -Uri $wv.url -OutFile $pkg
  $got = (Get-FileHash -Algorithm SHA256 $pkg).Hash.ToLower()
  if ($got -ne $wv.sha256) { throw "$($wv.url): SHA-256 is $got, pinned is $($wv.sha256)" }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead($pkg)
  try {
    foreach ($name in @("lib/net462/Microsoft.Web.WebView2.Core.dll", "lib/net462/Microsoft.Web.WebView2.WinForms.dll", "runtimes/win-x64/native/WebView2Loader.dll")) {
      $entry = $zip.GetEntry($name)
      if (-not $entry) { throw "${name}: not in $($wv.url)" }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $work (Split-Path -Leaf $name)), $true)
    }
  } finally { $zip.Dispose() }
  Push-Location $work
  try {
    $result = & (Join-Path $work "compile.ps1")
    if ($LASTEXITCODE -or -not ($result -contains "compiled")) { throw "csc failed: $result" }
  } finally { Pop-Location }
  New-Item -ItemType Directory -Force $Out | Out-Null
  $files = @("Loge.exe", "loge-helper.exe")
  if ($Libraries) { $files += @("Loge.exe.config", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll") }
  foreach ($f in $files) { Copy-Item (Join-Path $work $f) (Join-Path $Out $f) }
  Get-ChildItem $Out | ForEach-Object { "$($_.Name) $((Get-FileHash -Algorithm SHA256 $_.FullName).Hash.ToLower())" }
} finally {
  Remove-Item -Recurse -Force $work
}
