<#
.SYNOPSIS
  Stops the fake camera and/or its ffmpeg publishers.

.PARAMETER PublishersOnly
  Stop only the ffmpeg publishers (the RTSP server stays up: "camera reachable, stream gone").

.PARAMETER Streams
  With -PublishersOnly: which publishers to stop (default: all).
#>
[CmdletBinding()]
param(
    [switch]$PublishersOnly,
    [string[]]$Streams = @()
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

$names = @(Get-TrackedNames | Where-Object { $_ -like 'ffmpeg-*' })
if ($Streams.Count -gt 0) { $names = @($names | Where-Object { $Streams -contains ($_ -replace '^ffmpeg-', '') }) }
foreach ($n in $names) { Stop-TrackedProcess $n | Out-Null }
if (-not $PublishersOnly) { Stop-TrackedProcess 'fake-camera' | Out-Null }
