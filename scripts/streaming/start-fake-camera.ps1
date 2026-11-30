<#
.SYNOPSIS
  Starts the fake RTSP camera (a MediaMTX instance on 127.0.0.1:8554 that requires
  credentials to read) and the ffmpeg test-pattern publishers that feed it.

.PARAMETER Streams
  Which test streams to publish. Any of: h264, h265, vp8, h264-audio.

.PARAMETER NoPublishers
  Start only the RTSP server (simulates "camera reachable but no video").

.EXAMPLE
  .\start-fake-camera.ps1
  .\start-fake-camera.ps1 -Streams h264

.NOTES
  Reader URL (what you register as a camera):
    rtsp://camuser:campass-dev@127.0.0.1:8554/<h264|h265|vp8|h264-audio>
  Stop with stop-fake-camera.ps1 (or stop-all.ps1). PIDs are tracked in
  %LOCALAPPDATA%\cctv-crm-dev\streaming-run\pids.
#>
[CmdletBinding()]
param(
    [ValidateSet('h264', 'h265', 'vp8', 'h264-audio')]
    [string[]]$Streams = @('h264', 'h265', 'vp8', 'h264-audio'),
    [switch]$NoPublishers,
    # Extra MTX_* overrides for the fake camera, e.g. @{ MTX_RTSPAUTHMETHODS = 'digest' }
    [hashtable]$ExtraEnv = @{}
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

Assert-Tool $script:MediaMtxExe 'MediaMTX'
$config = Join-Path $script:ConfigDir 'fake-camera.yml'

if ($null -eq (Get-TrackedProcess 'fake-camera')) {
    if (Test-TcpPort -Port $script:FakeCameraRtspPort) { throw "Port $($script:FakeCameraRtspPort) is already in use by another process." }
}
Start-TrackedProcess -Name 'fake-camera' -FilePath $script:MediaMtxExe -ArgumentList @("`"$config`"") -Environment $ExtraEnv | Out-Null
if (-not (Wait-TcpPort -Port $script:FakeCameraRtspPort -TimeoutSeconds 15)) {
    throw "Fake camera did not open RTSP port $($script:FakeCameraRtspPort). See $($script:LogDir)\fake-camera.out.log"
}

if ($NoPublishers) { Write-Host 'Fake camera RTSP server is up (no publishers).'; return }

Assert-Tool $script:FfmpegExe 'ffmpeg'
$pubBase = "rtsp://$($script:FakeCameraPubUser):$($script:FakeCameraPubPass)@127.0.0.1:$($script:FakeCameraRtspPort)"
$common  = @('-hide_banner', '-loglevel', 'warning', '-nostdin', '-re')
$video   = @('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15')
$out     = @('-f', 'rtsp', '-rtsp_transport', 'tcp')

# Encoder settings mimic what a camera sub-stream sends: low resolution, short GOP, no B-frames.
$encoders = @{
    'h264'       = $common + $video + @('-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
                                        '-tune', 'zerolatency', '-bf', '0', '-g', '30', '-b:v', '600k', '-an') + $out + @("$pubBase/h264")
    'h265'       = $common + $video + @('-c:v', 'libx265', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-tune', 'zerolatency',
                                        '-x265-params', 'keyint=30:min-keyint=30:bframes=0:log-level=warning', '-b:v', '600k', '-an') + $out + @("$pubBase/h265")
    'vp8'        = $common + $video + @('-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuv420p',
                                        '-g', '30', '-b:v', '600k', '-an') + $out + @("$pubBase/vp8")
    'h264-audio' = $common + $video + @('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000') +
                                      @('-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
                                        '-tune', 'zerolatency', '-bf', '0', '-g', '30', '-b:v', '600k',
                                        '-c:a', 'pcm_alaw', '-ar', '8000', '-ac', '1') + $out + @("$pubBase/h264-audio")
}

foreach ($s in $Streams) {
    Start-TrackedProcess -Name "ffmpeg-$s" -FilePath $script:FfmpegExe -ArgumentList $encoders[$s] | Out-Null
}

# Wait until the fake camera reports every requested path as ready.
$deadline = (Get-Date).AddSeconds(30)
$api = 'http://127.0.0.1:9996'
do {
    Start-Sleep -Milliseconds 500
    $ready = @()
    try {
        $list = Invoke-RestMethod -Uri "$api/v3/paths/list" -UseBasicParsing -TimeoutSec 5
        $ready = @($list.items | Where-Object { $_.ready } | ForEach-Object { $_.name })
    } catch { }
    $missing = @($Streams | Where-Object { $ready -notcontains $_ })
} while ($missing.Count -gt 0 -and (Get-Date) -lt $deadline)

if ($missing.Count -gt 0) {
    Write-Warning ("Publishers not ready: {0}. See {1}\ffmpeg-<name>.err.log" -f ($missing -join ', '), $script:LogDir)
    exit 1
}
Write-Host ("Fake camera ready. Streams: {0}" -f ($Streams -join ', '))
Write-Host ("Reader URL: rtsp://{0}:{1}@127.0.0.1:{2}/<stream>" -f $script:FakeCameraReadUser, $script:FakeCameraReadPass, $script:FakeCameraRtspPort)
