<#
.SYNOPSIS
  Stops the local-development MediaMTX gateway started by start-gateway.ps1.
#>
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')
if (-not (Stop-TrackedProcess 'gateway')) { Write-Host '[gateway] not running' }
