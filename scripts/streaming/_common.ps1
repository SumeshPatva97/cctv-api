# Shared helpers for the streaming dev scripts. Dot-source this file; do not run it directly.
# Compatible with Windows PowerShell 5.1 and PowerShell 7+.
#
# Everything these scripts download or write at runtime lives OUTSIDE the repository:
#   %LOCALAPPDATA%\cctv-crm-dev\tools\          pinned binaries (MediaMTX, ffmpeg)
#   %LOCALAPPDATA%\cctv-crm-dev\streaming-run\  pid files and logs
# Nothing is installed system-wide and no Windows service is registered.

Set-StrictMode -Version 2.0

# ---- Pinned versions (keep in sync with docs/STREAMING.md) -------------------------------
$script:MediaMtxVersion   = 'v1.21.4'
$script:MediaMtxZipSha256 = '835645b2700ffce4d2b6cb04bfa0aadce95335da6dfc0d7c2114e6da585734f8'   # mediamtx_v1.21.4_windows_amd64.zip
$script:FfmpegStaticVersion = '5.3.0'                                                             # npm package ffmpeg-static (ffmpeg 6.1.1)

$script:DevRoot   = Join-Path $env:LOCALAPPDATA 'cctv-crm-dev'
$script:ToolsRoot = Join-Path $script:DevRoot 'tools'
$script:RunRoot   = Join-Path $script:DevRoot 'streaming-run'
$script:PidDir    = Join-Path $script:RunRoot 'pids'
$script:LogDir    = Join-Path $script:RunRoot 'logs'
$script:RepoRoot  = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$script:ConfigDir = Join-Path $script:RepoRoot 'docker\mediamtx'

$script:MediaMtxExe = Join-Path $script:ToolsRoot ("mediamtx-{0}\mediamtx.exe" -f $script:MediaMtxVersion)
$script:FfmpegExe   = Join-Path $script:ToolsRoot 'ffmpeg-static\node_modules\ffmpeg-static\ffmpeg.exe'

# ---- Dev defaults (overridable through the environment) ----------------------------------
function Get-EnvOrDefault([string]$Name, [string]$Default) {
    $v = [Environment]::GetEnvironmentVariable($Name)
    if ([string]::IsNullOrEmpty($v)) { return $Default } else { return $v }
}
$script:GatewayWebRtcPort  = [int](Get-EnvOrDefault 'MEDIAMTX_WEBRTC_PORT' '8889')
$script:GatewayControlPort = [int](Get-EnvOrDefault 'MEDIAMTX_CONTROL_PORT' '9997')
$script:GatewayIcePort     = [int](Get-EnvOrDefault 'MEDIAMTX_ICE_PORT' '8189')
$script:FakeCameraRtspPort = 8554
$script:FakeCameraReadUser = 'camuser'
$script:FakeCameraReadPass = 'campass-dev'
$script:FakeCameraPubUser  = 'publisher'
$script:FakeCameraPubPass  = 'publisher-dev'

# ---- The API as a tracked process (start-api.ps1, start-stack.ps1, npm run test:streaming) ----
# Throw-away development value shared by the gateway (URL userinfo of its auth hook) and the API
# (MEDIAMTX_AUTH_SHARED_SECRET). Same value as the hook URL in docker/mediamtx/mediamtx.dev.yml.
$script:DevHookSecret   = 'dev-hook-secret'
$script:StackApiPort    = [int](Get-EnvOrDefault 'STREAMING_E2E_API_PORT' '4100')
$script:StackDatabase   = Get-EnvOrDefault 'STREAMING_E2E_DATABASE_URL' 'postgresql://app:app@localhost:5433/cctv_crm_cam_e2e'
$script:StackWebOrigin  = Get-EnvOrDefault 'STREAMING_E2E_WEB_ORIGIN' 'http://localhost:5174'

function Get-AuthHookUrl([int]$ApiPort) {
    return ("http://mediamtx:{0}@127.0.0.1:{1}/internal/mediamtx/auth" -f $script:DevHookSecret, $ApiPort)
}

function Initialize-RunDirs {
    foreach ($d in @($script:RunRoot, $script:PidDir, $script:LogDir)) {
        if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
    }
}

function Assert-Tool([string]$Path, [string]$What) {
    if (-not (Test-Path $Path)) {
        throw "$What not found at $Path. Run scripts\streaming\install-tools.ps1 first."
    }
}

function Test-TcpPort([int]$Port, [string]$HostName = '127.0.0.1') {
    $c = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $c.BeginConnect($HostName, $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne(400)) { return $false }
        $c.EndConnect($iar); return $true
    } catch { return $false } finally { $c.Close() }
}

function Wait-TcpPort([int]$Port, [int]$TimeoutSeconds = 15, [string]$HostName = '127.0.0.1') {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-TcpPort -Port $Port -HostName $HostName) { return $true }
        Start-Sleep -Milliseconds 250
    }
    return $false
}

function Get-TrackedProcess([string]$Name) {
    # Returns the live process recorded in <PidDir>\<Name>.pid, or $null (stale pid files are removed).
    $pidFile = Join-Path $script:PidDir "$Name.pid"
    if (-not (Test-Path $pidFile)) { return $null }
    $rec = $null
    try { $rec = Get-Content $pidFile -Raw | ConvertFrom-Json } catch { }
    if ($null -ne $rec) {
        $p = Get-Process -Id ([int]$rec.pid) -ErrorAction SilentlyContinue
        # Guard against PID reuse: the executable path must still match what we started.
        if ($null -ne $p) {
            $path = $null; try { $path = $p.Path } catch { }
            if ($path -and ($path -ieq $rec.exe)) { return $p }
        }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    return $null
}

function Start-TrackedProcess {
    param(
        [Parameter(Mandatory)] [string]$Name,
        [Parameter(Mandatory)] [string]$FilePath,
        [string[]]$ArgumentList = @(),
        [hashtable]$Environment = @{},
        [string]$WorkingDirectory = $script:RunRoot
    )
    Initialize-RunDirs
    $existing = Get-TrackedProcess $Name
    if ($null -ne $existing) { Write-Host "[$Name] already running (pid $($existing.Id))"; return $existing }

    $out = Join-Path $script:LogDir "$Name.out.log"
    $err = Join-Path $script:LogDir "$Name.err.log"
    # Child processes inherit this shell's environment: set, start, restore.
    $saved = @{}
    foreach ($k in $Environment.Keys) {
        $saved[$k] = [Environment]::GetEnvironmentVariable($k)
        [Environment]::SetEnvironmentVariable($k, [string]$Environment[$k])
    }
    try {
        $sp = @{ FilePath = $FilePath; WorkingDirectory = $WorkingDirectory; WindowStyle = 'Hidden'; PassThru = $true
                 RedirectStandardOutput = $out; RedirectStandardError = $err }
        if ($ArgumentList.Count -gt 0) { $sp.ArgumentList = $ArgumentList }
        $p = Start-Process @sp
    } finally {
        foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) }
    }
    $rec = @{ name = $Name; pid = $p.Id; exe = (Resolve-Path $FilePath).Path; startedAt = (Get-Date).ToString('o') }
    ($rec | ConvertTo-Json -Compress) | Set-Content -Path (Join-Path $script:PidDir "$Name.pid") -Encoding ascii
    Write-Host "[$Name] started pid $($p.Id); logs: $out"
    return $p
}

function Stop-ProcessTree([int]$ProcessId) {
    # /T also ends children (e.g. anything MediaMTX spawned through runOn* hooks). Run through
    # cmd.exe so taskkill's stderr chatter ("child process ... could not be terminated" for a
    # child that already exited) never becomes a PowerShell error under ErrorActionPreference=Stop.
    $null = & cmd.exe /c "taskkill /PID $ProcessId /T /F >nul 2>&1"
    $still = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($null -ne $still) { try { Stop-Process -Id $ProcessId -Force -ErrorAction Stop } catch { } }
}

function Stop-TrackedProcess([string]$Name) {
    $p = Get-TrackedProcess $Name
    if ($null -eq $p) { return $false }
    Stop-ProcessTree $p.Id
    try { $p.WaitForExit(5000) | Out-Null } catch { }
    Remove-Item (Join-Path $script:PidDir "$Name.pid") -Force -ErrorAction SilentlyContinue
    Write-Host "[$Name] stopped (pid $($p.Id))"
    return $true
}

function Get-TrackedNames {
    if (-not (Test-Path $script:PidDir)) { return @() }
    return @(Get-ChildItem $script:PidDir -Filter '*.pid' | ForEach-Object { $_.BaseName })
}

function Get-OrphanToolProcesses {
    # Safety net: any process whose executable lives under our tools directory.
    $root = $script:ToolsRoot.TrimEnd('\') + '\'
    return @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $path = $null; try { $path = $_.Path } catch { }
        $path -and $path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)
    })
}

function Invoke-ControlApi {
    # Thin wrapper over the MediaMTX Control API (loopback only).
    param([Parameter(Mandatory)][string]$Method, [Parameter(Mandatory)][string]$Path, $Body = $null,
          [string]$BaseUrl = ("http://127.0.0.1:{0}" -f $script:GatewayControlPort))
    $p = @{ Method = $Method; Uri = "$BaseUrl$Path"; UseBasicParsing = $true; TimeoutSec = 10 }
    $user = [Environment]::GetEnvironmentVariable('MEDIAMTX_CONTROL_USER')
    $pass = [Environment]::GetEnvironmentVariable('MEDIAMTX_CONTROL_PASS')
    if ($user) {
        $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${user}:${pass}"))
        $p.Headers = @{ Authorization = "Basic $b64" }
    }
    if ($null -ne $Body) { $p.Body = ($Body | ConvertTo-Json -Depth 8 -Compress); $p.ContentType = 'application/json' }
    return Invoke-RestMethod @p
}
