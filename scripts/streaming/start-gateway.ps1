<#
.SYNOPSIS
  Starts the local-development MediaMTX gateway (docker/mediamtx/mediamtx.dev.yml):
  WebRTC/WHEP on 127.0.0.1:8889, Control API on 127.0.0.1:9997, ICE UDP mux on 8189.

.PARAMETER AuthHookUrl
  URL MediaMTX calls for every authorization decision. Defaults to the API's hook
  (http://127.0.0.1:4000/internal/mediamtx/auth?secret=dev-hook-secret). Passed to
  MediaMTX through the MTX_AUTHHTTPADDRESS environment override, so the YAML file is
  never edited. Use -AuthHookUrl http://127.0.0.1:4010/... to point at the stub server.

.PARAMETER Config
  Config file name inside docker/mediamtx (default mediamtx.dev.yml).

.PARAMETER ExtraEnv
  Extra MTX_* overrides, e.g. @{ MTX_LOGLEVEL = 'debug' }.

.EXAMPLE
  .\start-gateway.ps1
  .\start-gateway.ps1 -AuthHookUrl 'http://127.0.0.1:4010/internal/mediamtx/auth?secret=dev-hook-secret'
#>
[CmdletBinding()]
param(
    [string]$AuthHookUrl = '',
    [string]$Config = 'mediamtx.dev.yml',
    [hashtable]$ExtraEnv = @{}
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

Assert-Tool $script:MediaMtxExe 'MediaMTX'
$configPath = Join-Path $script:ConfigDir $Config
if (-not (Test-Path $configPath)) { throw "Config not found: $configPath" }

if ($null -eq (Get-TrackedProcess 'gateway')) {
    foreach ($port in @($script:GatewayWebRtcPort, $script:GatewayControlPort)) {
        if (Test-TcpPort -Port $port) { throw "Port $port is already in use by another process." }
    }
}

$envOverrides = @{}
if ($AuthHookUrl) { $envOverrides['MTX_AUTHHTTPADDRESS'] = $AuthHookUrl }
foreach ($k in $ExtraEnv.Keys) { $envOverrides[$k] = $ExtraEnv[$k] }

Start-TrackedProcess -Name 'gateway' -FilePath $script:MediaMtxExe -ArgumentList @("`"$configPath`"") -Environment $envOverrides | Out-Null

if (-not (Wait-TcpPort -Port $script:GatewayControlPort -TimeoutSeconds 15)) {
    throw "Gateway did not open the Control API port $($script:GatewayControlPort). See $($script:LogDir)\gateway.out.log"
}
if (-not (Wait-TcpPort -Port $script:GatewayWebRtcPort -TimeoutSeconds 15)) {
    throw "Gateway did not open the WebRTC HTTP port $($script:GatewayWebRtcPort). See $($script:LogDir)\gateway.out.log"
}
Write-Host ("Gateway ready. WHEP: http://127.0.0.1:{0}/<path>/whep   Control API: http://127.0.0.1:{1}" -f $script:GatewayWebRtcPort, $script:GatewayControlPort)
