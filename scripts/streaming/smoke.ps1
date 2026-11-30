<#
.SYNOPSIS
  End-to-end smoke test of the live-view path on this machine:

      ffmpeg test pattern -> fake RTSP camera (credentials required) -> MediaMTX gateway
        -> WHEP (bearer token, authorized through the HTTP auth hook) -> real browser

  It starts everything it needs (unless already running), runs the checks below with a
  STUB auth server standing in for the API, prints PASS/FAIL per check and stops every
  process it started. Exit code 0 only if all checks pass.

    1  path added through the Control API, browser plays it (connected, framesDecoded > 0, videoWidth > 0)
    2  no token / unknown token / token for another path  -> WHEP 401
    3  publish (WHIP) with a valid read token              -> 401
    4  kicking the WebRTC session stops playback in the browser
    5  camera credentials are not readable back through the Control API
    6  deleting the path -> config 404, new WHEP 400 "not configured"
    7  wrong camera password is reported by the Control API as a 401 source error

.PARAMETER Browser
  msedge (default), chrome or chromium (the latter needs install-tools.ps1 -WithChromium).

.PARAMETER KeepRunning
  Leave gateway / fake camera / stub running afterwards (stop them with stop-all.ps1).

.PARAMETER AuthPort
  Port of the stub auth server (default 4010, so it never collides with the API on 4000).
#>
[CmdletBinding()]
param(
    [ValidateSet('msedge', 'chrome', 'chromium')] [string]$Browser = 'msedge',
    [switch]$KeepRunning,
    [int]$AuthPort = 4010
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

$HookSecret  = 'dev-hook-secret'
$ControlUser = 'cctv-api'
$ControlPass = 'control-dev-pass'
$env:MEDIAMTX_CONTROL_USER = $ControlUser      # used by Invoke-ControlApi
$env:MEDIAMTX_CONTROL_PASS = $ControlPass
$stubUrl   = "http://127.0.0.1:$AuthPort"
$whepBase  = "http://127.0.0.1:$($script:GatewayWebRtcPort)"
$probe     = Join-Path $PSScriptRoot 'whep-probe.mjs'
$node      = (Get-Command node.exe).Source
$runId     = [Guid]::NewGuid().ToString('N')
$pathA     = "cam_$runId"
$pathB     = 'cam_' + [Guid]::NewGuid().ToString('N')
$tokenA    = 'smoke_' + [Guid]::NewGuid().ToString('N')
$camUrl    = "rtsp://$($script:FakeCameraReadUser):$($script:FakeCameraReadPass)@127.0.0.1:$($script:FakeCameraRtspPort)/h264"
$outDir    = Join-Path $script:RunRoot 'smoke'
$results   = New-Object System.Collections.Generic.List[object]

function Add-Result([string]$Name, [bool]$Ok, [string]$Detail) {
    $results.Add([pscustomobject]@{ Check = $Name; Result = $(if ($Ok) { 'PASS' } else { 'FAIL' }); Detail = $Detail })
    Write-Host ("[{0}] {1} - {2}" -f $(if ($Ok) { 'PASS' } else { 'FAIL' }), $Name, $Detail)
}
function Invoke-Stub([string]$Method, [string]$Path, $Body = $null) {
    $p = @{ Method = $Method; Uri = "$stubUrl$Path"; UseBasicParsing = $true; TimeoutSec = 10 }
    if ($null -ne $Body) { $p.Body = ($Body | ConvertTo-Json -Compress); $p.ContentType = 'application/json' }
    Invoke-RestMethod @p
}
function Get-HttpStatus([string]$Method, [string]$Uri, [hashtable]$Headers = @{}, [string]$Body = $null) {
    # Returns @{ Status; Body } without throwing on 4xx/5xx (works on Windows PowerShell 5.1 and 7).
    $req = [System.Net.HttpWebRequest]::Create($Uri)
    $req.Method = $Method; $req.Timeout = 20000
    foreach ($k in $Headers.Keys) { if ($k -ieq 'Content-Type') { $req.ContentType = $Headers[$k] } else { $req.Headers[$k] = $Headers[$k] } }
    if ($Body) { $bytes = [Text.Encoding]::UTF8.GetBytes($Body); $req.ContentLength = $bytes.Length; $s = $req.GetRequestStream(); $s.Write($bytes, 0, $bytes.Length); $s.Close() }
    try { $resp = $req.GetResponse() } catch [System.Net.WebException] { $resp = $_.Exception.Response; if ($null -eq $resp) { throw } }
    $text = (New-Object IO.StreamReader($resp.GetResponseStream())).ReadToEnd()
    $r = @{ Status = [int]$resp.StatusCode; Body = $text }; $resp.Close(); return $r
}
function Invoke-Probe([string[]]$ProbeArgs, [string]$OutName) {
    # Runs the browser probe to completion; returns the parsed JSON result.
    $out = Join-Path $outDir $OutName
    if (Test-Path $out) { Remove-Item $out -Force }
    $all = @("`"$probe`"") + $ProbeArgs + @('--browser', $Browser, '--quiet', '--out', "`"$out`"")
    $p = Start-Process -FilePath $node -ArgumentList $all -WindowStyle Hidden -PassThru -Wait `
        -RedirectStandardOutput (Join-Path $outDir "$OutName.stdout.log") -RedirectStandardError (Join-Path $outDir "$OutName.stderr.log")
    if (-not (Test-Path $out)) { throw "whep-probe produced no result (exit $($p.ExitCode)); see $outDir\$OutName.stderr.log" }
    return (Get-Content $out -Raw | ConvertFrom-Json)
}

$exitCode = 1
try {
    Assert-Tool $script:MediaMtxExe 'MediaMTX'
    Assert-Tool $script:FfmpegExe 'ffmpeg'
    Initialize-RunDirs
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null

    # ---- bring the lab up ---------------------------------------------------------------
    Start-TrackedProcess -Name 'stub-auth' -FilePath $node -ArgumentList @(
        "`"$(Join-Path $PSScriptRoot 'stub-auth-server.mjs')`"", '--port', "$AuthPort", '--secret', $HookSecret,
        '--control-user', $ControlUser, '--control-pass', $ControlPass) | Out-Null
    if (-not (Wait-TcpPort -Port $AuthPort -TimeoutSeconds 10)) { throw 'stub auth server did not start' }
    & (Join-Path $PSScriptRoot 'start-fake-camera.ps1') -Streams h264 | Out-Null
    & (Join-Path $PSScriptRoot 'start-gateway.ps1') -AuthHookUrl "http://mediamtx:$HookSecret@127.0.0.1:$AuthPort/internal/mediamtx/auth" | Out-Null

    # ---- 1. provision + play --------------------------------------------------------------
    $body = @{ source = $camUrl; sourceOnDemand = $true; rtspTransport = 'tcp' }
    Invoke-ControlApi -Method POST -Path "/v3/config/paths/replace/$pathA" -Body $body | Out-Null
    Invoke-ControlApi -Method POST -Path "/v3/config/paths/replace/$pathB" -Body $body | Out-Null
    Invoke-Stub POST '/_lab/tokens' @{ token = $tokenA; path = $pathA; ttlMs = 300000 } | Out-Null

    $r = Invoke-Probe @('--whep-url', "$whepBase/$pathA/whep", '--token', $tokenA, '--hold-seconds', '2') 'play.json'
    if ($r.outcome -eq 'live') {
        $v = $r.atLive.stats.video
        $ok = ($r.atLive.connectionState -eq 'connected') -and ($v.framesDecoded -gt 0) -and ($r.atLive.videoWidth -gt 0)
        Add-Result '1 browser plays the stream over WHEP with a bearer token' $ok ("{0} {1}: http={2} connectionState={3} codec={4} framesDecoded={5} video={6}x{7}" -f `
            $r.browser, $r.browserVersion, $r.http.status, $r.atLive.connectionState, $v.codec, $v.framesDecoded, $r.atLive.videoWidth, $r.atLive.videoHeight)
    } else {
        Add-Result '1 browser plays the stream over WHEP with a bearer token' $false ("outcome={0} error={1} (see {2}\play.json)" -f $r.outcome, $r.error, $outDir)
    }

    # ---- 2. rejections -------------------------------------------------------------------
    $sdp = @{ 'Content-Type' = 'application/sdp' }
    $none  = Get-HttpStatus POST "$whepBase/$pathA/whep" $sdp "v=0`r`n"
    $bad   = Get-HttpStatus POST "$whepBase/$pathA/whep" ($sdp + @{ Authorization = 'Bearer not-a-real-token' }) "v=0`r`n"
    $cross = Get-HttpStatus POST "$whepBase/$pathB/whep" ($sdp + @{ Authorization = "Bearer $tokenA" }) "v=0`r`n"
    Add-Result '2 missing / unknown / wrong-path token is rejected' (($none.Status -eq 401) -and ($bad.Status -eq 401) -and ($cross.Status -eq 401)) `
        ("no token={0}, unknown token={1}, token of path A on path B={2}" -f $none.Status, $bad.Status, $cross.Status)

    # ---- 3. publish denied ---------------------------------------------------------------
    $pub = Get-HttpStatus POST "$whepBase/$pathA/whip" ($sdp + @{ Authorization = "Bearer $tokenA" }) "v=0`r`n"
    Add-Result '3 publish (WHIP) with a read token is rejected' ($pub.Status -eq 401) ("WHIP POST={0}" -f $pub.Status)

    # ---- 4. kick -------------------------------------------------------------------------
    $kickOut = Join-Path $outDir 'kick.json'
    if (Test-Path $kickOut) { Remove-Item $kickOut -Force }
    $bg = Start-Process -FilePath $node -WindowStyle Hidden -PassThru -ArgumentList @("`"$probe`"", '--whep-url', "$whepBase/$pathA/whep", '--token', $tokenA,
        '--browser', $Browser, '--hold-seconds', '14', '--no-teardown', '--quiet', '--out', "`"$kickOut`"") `
        -RedirectStandardOutput (Join-Path $outDir 'kick.stdout.log') -RedirectStandardError (Join-Path $outDir 'kick.stderr.log')
    $sessionId = $null; $deadline = (Get-Date).AddSeconds(30)
    while (-not $sessionId -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $s = @((Invoke-ControlApi -Method GET -Path '/v3/webrtc/sessions/list').items | Where-Object { $_.path -eq $pathA -and $_.peerConnectionEstablished -and $_.outboundBytes -gt 0 })
        if ($s.Count -gt 0) { $sessionId = $s[0].id }
    }
    if (-not $sessionId) { throw 'no established WebRTC session appeared in /v3/webrtc/sessions/list' }
    Start-Sleep -Seconds 2
    Invoke-ControlApi -Method POST -Path "/v3/webrtc/sessions/kick/$sessionId" | Out-Null
    $left = @((Invoke-ControlApi -Method GET -Path '/v3/webrtc/sessions/list').items | Where-Object { $_.id -eq $sessionId }).Count
    if (-not $bg.WaitForExit(60000)) { try { $bg.Kill() } catch { }; throw 'probe did not finish after the kick' }
    $k = Get-Content $kickOut -Raw | ConvertFrom-Json
    if ($k.outcome -eq 'live' -and @($k.holdSamples).Count -ge 4) {
        $samples = @($k.holdSamples); $last = $samples[$samples.Count - 1]; $prev = $samples[$samples.Count - 4]
        $stalled = ($last.framesDecoded -eq $prev.framesDecoded)
        $ok = ($left -eq 0) -and $stalled -and ($last.connectionState -ne 'connected')
        Add-Result '4 kicking the session stops playback' $ok ("session gone from gateway={0}; browser afterwards: connectionState={1}, frames stalled={2} (framesDecoded {3})" -f `
            ($left -eq 0), $last.connectionState, $stalled, $last.framesDecoded)
    } else {
        Add-Result '4 kicking the session stops playback' $false ("probe outcome={0} (see {1})" -f $k.outcome, $kickOut)
    }

    # ---- 5. credentials not readable -------------------------------------------------------
    $cfgText  = (Invoke-ControlApi -Method GET -Path "/v3/config/paths/get/$pathA" | ConvertTo-Json -Depth 6)
    $listText = (Invoke-ControlApi -Method GET -Path '/v3/config/paths/list' | ConvertTo-Json -Depth 8)
    $leak = ($cfgText + $listText) -match [regex]::Escape($script:FakeCameraReadPass)
    Add-Result '5 camera password is not returned by the Control API' (-not $leak) ("source as reported: {0}" -f ((Invoke-ControlApi -Method GET -Path "/v3/config/paths/get/$pathA").source))

    # ---- 6. delete -----------------------------------------------------------------------
    Invoke-ControlApi -Method DELETE -Path "/v3/config/paths/delete/$pathA" | Out-Null
    $cfg = Get-HttpStatus GET "http://127.0.0.1:$($script:GatewayControlPort)/v3/config/paths/get/$pathA" @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${ControlUser}:${ControlPass}")) }
    $after = Get-HttpStatus POST "$whepBase/$pathA/whep" ($sdp + @{ Authorization = "Bearer $tokenA" }) "v=0`r`n"
    Add-Result '6 deleting the path removes it from the gateway' (($cfg.Status -eq 404) -and ($after.Status -eq 400) -and ($after.Body -match 'not configured')) `
        ("config get={0}; new WHEP={1} {2}" -f $cfg.Status, $after.Status, $after.Body)

    # ---- 7. wrong camera credentials are visible as a source error ---------------------------
    $probePath = 'test_' + [Guid]::NewGuid().ToString('N')
    $wrong = "rtsp://$($script:FakeCameraReadUser):wrong-password@127.0.0.1:$($script:FakeCameraRtspPort)/h264"
    Invoke-ControlApi -Method POST -Path "/v3/config/paths/replace/$probePath" -Body @{ source = $wrong; sourceOnDemand = $false; rtspTransport = 'tcp' } | Out-Null
    $state = $null; $deadline = (Get-Date).AddSeconds(12)
    do {
        Start-Sleep -Milliseconds 400
        $state = Invoke-ControlApi -Method GET -Path "/v3/paths/static-sources/get/$probePath"
    } while ($state.state -ne 'error' -and (Get-Date) -lt $deadline)
    Invoke-ControlApi -Method DELETE -Path "/v3/config/paths/delete/$probePath" | Out-Null
    Add-Result '7 wrong camera password surfaces as a source error' (($state.state -eq 'error') -and ($state.lastError -match '401')) ("state={0} lastError='{1}'" -f $state.state, $state.lastError)

    Invoke-ControlApi -Method DELETE -Path "/v3/config/paths/delete/$pathB" | Out-Null
    $failed = @($results | Where-Object { $_.Result -ne 'PASS' }).Count
    Write-Host ''
    Write-Host ("SMOKE {0}: {1}/{2} checks passed" -f $(if ($failed -eq 0) { 'PASSED' } else { 'FAILED' }), ($results.Count - $failed), $results.Count)
    if ($failed -eq 0) { $exitCode = 0 }
}
catch {
    Write-Host "SMOKE ERROR: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Logs: $($script:LogDir)   Probe output: $outDir"
}
finally {
    if (-not $KeepRunning) { & (Join-Path $PSScriptRoot 'stop-all.ps1') -Quiet }
}
exit $exitCode
