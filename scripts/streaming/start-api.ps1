<#
.SYNOPSIS
  Starts cctv-api as a tracked background process wired to the LOCAL streaming lab
  (gateway from start-gateway.ps1, fake camera from start-fake-camera.ps1).

  The process is `node --import tsx src/server.ts` in the repository root. Secrets and keys
  (AUTH_*, ENCRYPTION_KEY_*) come from the repository's .env exactly as for `npm run dev`;
  this script only overrides the port, the database and the streaming settings through the
  environment - .env itself is never edited, so another API can keep running on its own port.

.PARAMETER Port
  HTTP port (default 4100, or STREAMING_E2E_API_PORT).

.PARAMETER DatabaseUrl
  PostgreSQL URL (default postgresql://app:app@localhost:5433/cctv_crm_cam_e2e, or
  STREAMING_E2E_DATABASE_URL). Migrate/seed it first (start-stack.ps1 does).

.PARAMETER AppOrigin
  Allowed browser origin(s) for CORS/CSRF (default http://localhost:5174).

.PARAMETER SessionTtlSeconds
  STREAM_SESSION_TTL_SECONDS (30-3600, default 300).

.PARAMETER HealthIntervalSeconds
  CAMERA_HEALTH_INTERVAL_SECONDS (default 15 so status changes show up quickly in the lab).

.PARAMETER AllowedCidrs
  CAMERA_ALLOWED_CIDRS (default 127.0.0.1/32 - the fake camera is on loopback).

.PARAMETER LogLevel
  LOG_LEVEL (default debug). Output: %LOCALAPPDATA%\cctv-crm-dev\streaming-run\logs\api.out.log

.EXAMPLE
  .\start-api.ps1
  .\start-api.ps1 -SessionTtlSeconds 30
#>
[CmdletBinding()]
param(
    [int]$Port = 0,
    [string]$DatabaseUrl = '',
    [string]$AppOrigin = '',
    [ValidateRange(30, 3600)] [int]$SessionTtlSeconds = 300,
    [ValidateRange(10, 86400)] [int]$HealthIntervalSeconds = 15,
    [string]$AllowedCidrs = '127.0.0.1/32',
    [string]$LogLevel = 'debug',
    [hashtable]$ExtraEnv = @{}
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

if ($Port -eq 0) { $Port = $script:StackApiPort }
if (-not $DatabaseUrl) { $DatabaseUrl = $script:StackDatabase }
if (-not $AppOrigin) { $AppOrigin = $script:StackWebOrigin }

if (-not (Test-Path (Join-Path $script:RepoRoot '.env'))) {
    throw "cctv-api\.env not found. Copy .env.example to .env first (the API takes its secrets and encryption keys from it)."
}
$node = (Get-Command node.exe).Source

if ($null -eq (Get-TrackedProcess 'api')) {
    if (Test-TcpPort -Port $Port) { throw "Port $Port is already in use by another process." }
}

$apiEnv = @{
    NODE_ENV                       = 'development'
    PORT                           = "$Port"
    DATABASE_URL                   = $DatabaseUrl
    APP_ORIGIN                     = $AppOrigin
    LOG_LEVEL                      = $LogLevel
    REDIS_URL                      = ''
    STREAMING_ENABLED              = 'true'
    MEDIAMTX_CONTROL_URL           = ("http://127.0.0.1:{0}" -f $script:GatewayControlPort)
    MEDIAMTX_WEBRTC_PUBLIC_URL     = ("http://localhost:{0}" -f $script:GatewayWebRtcPort)
    MEDIAMTX_AUTH_SHARED_SECRET    = $script:DevHookSecret
    STREAM_SESSION_TTL_SECONDS     = "$SessionTtlSeconds"
    CAMERA_ALLOWED_CIDRS           = $AllowedCidrs
    CAMERA_HEALTH_INTERVAL_SECONDS = "$HealthIntervalSeconds"
    WEBRTC_ICE_SERVERS             = '[]'
    # The lab signs in far more often than a person does (every e2e test starts with a login).
    RATE_LIMIT_LOGIN_MAX           = '1000'
    # Never inherit a test runner's settings (this script is also started from Vitest).
    NODE_OPTIONS                   = ''
    VITEST                         = ''
    TEST_DATABASE_URL              = ''
}
foreach ($k in $ExtraEnv.Keys) { $apiEnv[$k] = $ExtraEnv[$k] }

Start-TrackedProcess -Name 'api' -FilePath $node -ArgumentList @('--import', 'tsx', 'src/server.ts') `
    -Environment $apiEnv -WorkingDirectory $script:RepoRoot | Out-Null

if (-not (Wait-TcpPort -Port $Port -TimeoutSeconds 60)) {
    throw "The API did not open port $Port. See $($script:LogDir)\api.out.log and api.err.log"
}
Write-Host ("API ready on http://localhost:{0} (database {1}, origin {2}, stream TTL {3}s)" -f $Port, ($DatabaseUrl -replace '^.*/', ''), $AppOrigin, $SessionTtlSeconds)
