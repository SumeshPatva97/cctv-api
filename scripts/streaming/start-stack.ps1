<#
.SYNOPSIS
  Brings up the complete local live-view stack with the REAL API in the loop:

      ffmpeg test patterns -> fake RTSP camera (8554) -> MediaMTX gateway (8889 / 9997 / 8189)
                                                           ^  auth hook + Control API
                                                 cctv-api on :4100 (database cctv_crm_cam_e2e)

  1. migrates the lab database (`prisma migrate deploy`) and seeds it (idempotent: demo logins
     + the three demo cameras of src/seed/cameras.seed.ts) - existing rows are kept,
  2. starts the fake camera, 3. starts the gateway with its auth hook pointed at this API,
  4. starts the API (start-api.ps1).

  Everything already running is left as it is. Stop with stop-all.ps1.
  Used by `npm run test:streaming` and by the admin panel's camera-real Playwright suite.

.PARAMETER WebOrigins
  Browser origins allowed by the API (CORS/CSRF) and by the gateway (WHEP CORS).
  Default: http://localhost:5174 (plus http://localhost:5173 on the gateway).

.EXAMPLE
  .\start-stack.ps1
  .\start-stack.ps1 -SessionTtlSeconds 30
#>
[CmdletBinding()]
param(
    [switch]$NoSeed,
    # Skip migrate + seed altogether (restarting one piece of an already prepared stack).
    [switch]$SkipDatabase,
    [int]$ApiPort = 0,
    [string]$DatabaseUrl = '',
    [string[]]$WebOrigins = @(),
    [ValidateRange(30, 3600)] [int]$SessionTtlSeconds = 300,
    [ValidateRange(10, 86400)] [int]$HealthIntervalSeconds = 15,
    [string]$AllowedCidrs = '127.0.0.1/32',
    [string]$LogLevel = 'debug'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

if ($ApiPort -eq 0) { $ApiPort = $script:StackApiPort }
if (-not $DatabaseUrl) { $DatabaseUrl = $script:StackDatabase }
if ($WebOrigins.Count -eq 0) { $WebOrigins = @($script:StackWebOrigin) }
$databaseName = ($DatabaseUrl -replace '\?.*$', '') -replace '^.*/', ''

Assert-Tool $script:MediaMtxExe 'MediaMTX'
Assert-Tool $script:FfmpegExe 'ffmpeg'
Initialize-RunDirs

function Invoke-InRepo([string]$What, [string]$Exe, [string[]]$CommandArgs) {
    # Runs an npm/npx command in the repository root against the lab database; prints its
    # output only when it fails.
    $log = Join-Path $script:LogDir 'stack-db.log'
    $saved = $env:DATABASE_URL
    $env:DATABASE_URL = $DatabaseUrl
    Push-Location $script:RepoRoot
    try {
        & cmd.exe /c ("{0} {1} > `"{2}`" 2>&1" -f $Exe, ($CommandArgs -join ' '), $log)
        if ($LASTEXITCODE -ne 0) {
            Get-Content $log | Select-Object -Last 40 | ForEach-Object { Write-Host $_ }
            throw "$What failed for database $databaseName (exit $LASTEXITCODE)"
        }
    } finally {
        Pop-Location
        $env:DATABASE_URL = $saved
    }
}

# ---- 1. database ------------------------------------------------------------------------
if (-not $SkipDatabase) {
    Invoke-InRepo 'prisma migrate deploy' 'npx.cmd' @('prisma', 'migrate', 'deploy')
    if (-not $NoSeed) { Invoke-InRepo 'db:seed' 'npm.cmd' @('run', 'db:seed') }
    Write-Host ("Database {0} is migrated{1}." -f $databaseName, $(if ($NoSeed) { '' } else { ' and seeded' }))
}

# ---- 2. fake camera, 3. gateway, 4. API ---------------------------------------------------
& (Join-Path $PSScriptRoot 'start-fake-camera.ps1')
$gatewayOrigins = @($WebOrigins + 'http://localhost:5173' | Select-Object -Unique) -join ','
& (Join-Path $PSScriptRoot 'start-gateway.ps1') -AuthHookUrl (Get-AuthHookUrl $ApiPort) -ExtraEnv @{ MTX_WEBRTCALLOWORIGINS = $gatewayOrigins }
& (Join-Path $PSScriptRoot 'start-api.ps1') -Port $ApiPort -DatabaseUrl $DatabaseUrl -AppOrigin ($WebOrigins -join ',') `
    -SessionTtlSeconds $SessionTtlSeconds -HealthIntervalSeconds $HealthIntervalSeconds -AllowedCidrs $AllowedCidrs -LogLevel $LogLevel
