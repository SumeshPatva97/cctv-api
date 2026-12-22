<#
.SYNOPSIS
  Stops the API process started by start-api.ps1 (only that one - an API started with
  `npm run dev` is not touched).
#>
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')
if (-not (Stop-TrackedProcess 'api')) { Write-Host '[api] not running' }
