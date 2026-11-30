<#
.SYNOPSIS
  Downloads the pinned streaming development tools into %LOCALAPPDATA%\cctv-crm-dev\tools
  (outside the repository) and verifies them. Nothing is installed system-wide, no service
  is registered, no PATH change is made. Safe to re-run: already-verified tools are kept.

  Tools
    * MediaMTX v1.21.4 (windows/amd64) - official release zip from
      https://github.com/bluenviron/mediamtx/releases, verified against BOTH the SHA-256
      pinned in _common.ps1 and the release's own checksums.sha256.
    * ffmpeg 6.1.1 (static, gyan.dev "essentials" build) through the npm package
      ffmpeg-static@5.3.0 in a scratch npm project; the binary's SHA-256 is verified.
    * playwright-core@1.65.1 in %LOCALAPPDATA%\cctv-crm-dev\streaming-lab (drives the
      INSTALLED Microsoft Edge / Chrome for whep-probe.mjs; no browser download).

.PARAMETER WithChromium
  Also download Playwright's bundled Chromium (headless shell) into the tools directory,
  for `whep-probe.mjs --browser chromium`.

.PARAMETER Force
  Re-download everything.
#>
[CmdletBinding()]
param([switch]$WithChromium, [switch]$Force)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot '_common.ps1')

$FfmpegExeSha256        = '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00'   # ffmpeg.exe from ffmpeg-static 5.3.0 (release b6.1.1, win32-x64)
$PlaywrightCoreVersion  = '1.65.1'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Get-Sha256([string]$Path) { (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Invoke-Npm([string]$Dir, [string[]]$NpmArgs) {
    Push-Location $Dir
    try {
        & npm.cmd @NpmArgs
        if ($LASTEXITCODE -ne 0) { throw "npm $($NpmArgs -join ' ') failed in $Dir (exit $LASTEXITCODE)" }
    } finally { Pop-Location }
}

New-Item -ItemType Directory -Force -Path $script:ToolsRoot | Out-Null

# ---- MediaMTX ----------------------------------------------------------------------------
$ver = $script:MediaMtxVersion
$zipName = "mediamtx_${ver}_windows_amd64.zip"
if ($Force -or -not (Test-Path $script:MediaMtxExe)) {
    $dl = Join-Path $script:ToolsRoot "downloads\mediamtx-$ver"
    New-Item -ItemType Directory -Force -Path $dl | Out-Null
    $base = "https://github.com/bluenviron/mediamtx/releases/download/$ver"
    Write-Host "Downloading MediaMTX $ver ..."
    Invoke-WebRequest -Uri "$base/checksums.sha256" -OutFile (Join-Path $dl 'checksums.sha256') -UseBasicParsing
    Invoke-WebRequest -Uri "$base/$zipName" -OutFile (Join-Path $dl $zipName) -UseBasicParsing

    $actual = Get-Sha256 (Join-Path $dl $zipName)
    $line = Get-Content (Join-Path $dl 'checksums.sha256') | Where-Object { $_ -match [regex]::Escape($zipName) } | Select-Object -First 1
    if (-not $line) { throw "checksums.sha256 of release $ver has no entry for $zipName" }
    $published = ($line -split '\s+')[0].ToLowerInvariant()
    if ($actual -ne $published) { throw "MediaMTX zip does not match the release checksum file (got $actual, published $published)" }
    if ($actual -ne $script:MediaMtxZipSha256) { throw "MediaMTX zip does not match the pinned checksum (got $actual, pinned $($script:MediaMtxZipSha256))" }

    $dest = Split-Path $script:MediaMtxExe -Parent
    if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
    Expand-Archive -Path (Join-Path $dl $zipName) -DestinationPath $dest
}
$reported = (& $script:MediaMtxExe --version).Trim()
if ($reported -ne $ver) { throw "mediamtx.exe reports '$reported', expected '$ver'" }
Write-Host "MediaMTX $reported OK  ($($script:MediaMtxExe))"

# ---- ffmpeg (static) ---------------------------------------------------------------------
$ffDir = Join-Path $script:ToolsRoot 'ffmpeg-static'
if ($Force -or -not (Test-Path $script:FfmpegExe)) {
    New-Item -ItemType Directory -Force -Path $ffDir | Out-Null
    $pkg = '{ "name": "cctv-crm-dev-ffmpeg", "private": true, "version": "0.0.0", "dependencies": { "ffmpeg-static": "' + $script:FfmpegStaticVersion + '" } }'
    Set-Content -Path (Join-Path $ffDir 'package.json') -Value $pkg -Encoding ascii
    Write-Host "Installing ffmpeg-static@$($script:FfmpegStaticVersion) (downloads an ~80 MB binary) ..."
    Invoke-Npm $ffDir @('install', '--no-audit', '--no-fund')
}
$ffHash = Get-Sha256 $script:FfmpegExe
if ($ffHash -ne $FfmpegExeSha256) { throw "ffmpeg.exe does not match the pinned checksum (got $ffHash, pinned $FfmpegExeSha256)" }
$ffVersion = @(& $script:FfmpegExe -hide_banner -version)[0]   # (no "| Select -First 1": it would kill ffmpeg mid-output)
Write-Host "ffmpeg OK  ($ffVersion)"

# ---- playwright-core for the browser probe -----------------------------------------------
$labDir = Join-Path $script:DevRoot 'streaming-lab'
if ($Force -or -not (Test-Path (Join-Path $labDir 'node_modules\playwright-core\package.json'))) {
    New-Item -ItemType Directory -Force -Path $labDir | Out-Null
    $pkg = '{ "name": "cctv-crm-streaming-lab", "private": true, "version": "0.0.0", "type": "module", "dependencies": { "playwright-core": "' + $PlaywrightCoreVersion + '" } }'
    Set-Content -Path (Join-Path $labDir 'package.json') -Value $pkg -Encoding ascii
    Write-Host "Installing playwright-core@$PlaywrightCoreVersion ..."
    Invoke-Npm $labDir @('install', '--no-audit', '--no-fund')
}
Write-Host "playwright-core OK  ($labDir)"

if ($WithChromium) {
    $saved = $env:PLAYWRIGHT_BROWSERS_PATH
    $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $script:ToolsRoot 'ms-playwright'
    try {
        & node.exe (Join-Path $labDir 'node_modules\playwright-core\cli.js') install chromium --only-shell
        if ($LASTEXITCODE -ne 0) { throw "playwright chromium download failed (exit $LASTEXITCODE)" }
    } finally { $env:PLAYWRIGHT_BROWSERS_PATH = $saved }
    Write-Host "Playwright Chromium OK  ($(Join-Path $script:ToolsRoot 'ms-playwright'))"
}

Write-Host 'All streaming tools are installed and verified.'
exit 0
