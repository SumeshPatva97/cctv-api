<#
.SYNOPSIS
  One command for the REAL-API end-to-end check of the live-view path:

      ffmpeg -> fake RTSP camera -> MediaMTX gateway <-> cctv-api (real auth hook, real
      Control API client, reconciler, health job) -> WHEP -> real browser (Edge)

  Runs `npm run test:streaming` (tests/streaming/real-gateway.e2e.ts), which starts the whole
  stack itself (start-stack.ps1, lab database cctv_crm_cam_e2e) and removes the cameras and
  users it created, and afterwards stops every process (stop-all.ps1). Exit code 0 only if
  every test passed.

  smoke.ps1 is the older, API-less variant (a stub answers the auth hook).

.PARAMETER KeepRunning
  Leave gateway / fake camera / API running afterwards (stop them with stop-all.ps1).
#>
[CmdletBinding()]
param([switch]$KeepRunning)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

$exitCode = 1
try {
    Assert-Tool $script:MediaMtxExe 'MediaMTX'
    Assert-Tool $script:FfmpegExe 'ffmpeg'
    if ($KeepRunning) { $env:STREAMING_E2E_KEEP = '1' }
    Push-Location $script:RepoRoot
    try {
        & npm.cmd run test:streaming
        $exitCode = $LASTEXITCODE
    } finally { Pop-Location }
    Write-Host ''
    Write-Host ("SMOKE-API {0}" -f $(if ($exitCode -eq 0) { 'PASSED' } else { "FAILED (exit $exitCode)" }))
    Write-Host ("Logs: {0}" -f $script:LogDir)
}
catch {
    Write-Host "SMOKE-API ERROR: $($_.Exception.Message)" -ForegroundColor Red
}
finally {
    if (-not $KeepRunning) { & (Join-Path $PSScriptRoot 'stop-all.ps1') -Quiet }
}
exit $exitCode
