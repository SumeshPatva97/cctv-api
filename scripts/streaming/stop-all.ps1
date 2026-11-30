<#
.SYNOPSIS
  Stops EVERYTHING the streaming scripts started: gateway, fake camera, ffmpeg publishers,
  stub auth server - then sweeps for orphans (any process running from the pinned tools
  directory) and reports whether the streaming ports are free.

.PARAMETER Quiet
  Only print problems.
#>
[CmdletBinding()]
param([switch]$Quiet)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

# Publishers first (they exit by themselves once the fake camera is gone), then the servers.
$names = @(Get-TrackedNames)
foreach ($n in @($names | Where-Object { $_ -like 'ffmpeg-*' })) { Stop-TrackedProcess $n | Out-Null }
foreach ($n in @($names | Where-Object { $_ -notlike 'ffmpeg-*' })) { Stop-TrackedProcess $n | Out-Null }

# Safety net: MediaMTX / ffmpeg processes started from our tools directory but not tracked.
foreach ($p in (Get-OrphanToolProcesses)) {
    Write-Warning "Stopping untracked tool process $($p.ProcessName) (pid $($p.Id))"
    Stop-ProcessTree $p.Id
}

Start-Sleep -Milliseconds 500
$busy = @()
foreach ($port in @($script:FakeCameraRtspPort, $script:GatewayWebRtcPort, $script:GatewayControlPort, 9996)) {
    if (Test-TcpPort -Port $port) { $busy += $port }
}
if ($busy.Count -gt 0) {
    Write-Warning ("Ports still in use (by a process these scripts did not start): {0}" -f ($busy -join ', '))
    exit 1
}
if (-not $Quiet) { Write-Host 'All streaming processes stopped; ports 8554, 8889, 9997, 9996 are free.' }
