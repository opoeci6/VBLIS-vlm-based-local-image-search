<#
Smoke-tests the backend as the Windows app starts it: the bundled Python runs runtime_boot.py with the
runtime packs from the environment. It waits for an authorized GET /models to return 200 with a model
list, then checks that a request without the token gets 401. It fails when the run added, removed or
changed a file under the python folder, the api folder or a pack folder (everything is read-only at
run time). On failure it prints the backend's output and exits 1. Runs in Windows PowerShell 5.1 and 7,
so it can be run locally too. A local example (after tools/runtime stage_app.py, build_pack.py and
validate_pack.py extracted the packs into .cache\runtime-validate\runtime):
  powershell -NoProfile -ExecutionPolicy Bypass -File .github\scripts\smoke-test-backend.ps1 `
    -Python .cache\app-stage\python\python.exe -Script .cache\app-stage\api\runtime_boot.py `
    -RuntimeDir .cache\runtime-validate\runtime -Packs "base-<id>;torch-cpu-<id>" -Variant cpu -Engine torch

The backend runs with CUDA_VISIBLE_DEVICES=-1 and USE_GPU=False (no GPU is used, DirectML included), HF_HUB_OFFLINE=1 and a data folder in
the temp folder.
#>
param(
    # The bundled python.exe (resources\python\python.exe)
    [Parameter(Mandatory)][string]$Python,
    # runtime_boot.py in the api folder (resources\api\runtime_boot.py)
    [Parameter(Mandatory)][string]$Script,
    # The runtime folder: <data dir>\runtime, with one folder per pack
    [Parameter(Mandatory)][string]$RuntimeDir,
    # The pack folder names, base first, separated by ";": "base-<id>;torch-cpu-<id>"
    [Parameter(Mandatory)][string]$Packs,
    [Parameter(Mandatory)][ValidateSet("cuda", "cpu", "dml")][string]$Variant,
    [Parameter(Mandatory)][ValidateSet("torch", "onnx")][string]$Engine,
    # The cold start imports torch and transformers
    [int]$TimeoutSec = 240
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"  # Invoke-WebRequest's progress bar is very slow in 5.1

foreach ($file in $Python, $Script) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        Write-Output "::error::$file does not exist"
        exit 1
    }
}
$pythonExe = (Resolve-Path -LiteralPath $Python).Path
$bootScript = (Resolve-Path -LiteralPath $Script).Path
if (-not (Test-Path -LiteralPath $RuntimeDir -PathType Container)) {
    Write-Output "::error::The runtime folder $RuntimeDir does not exist"
    exit 1
}
$runtimeDir = (Resolve-Path -LiteralPath $RuntimeDir).Path
$packDirs = @()
foreach ($name in $Packs.Split(";")) {
    $dir = Join-Path $runtimeDir $name
    if (-not $name -or -not (Test-Path -LiteralPath $dir -PathType Container)) {
        Write-Output "::error::The pack folder '$name' is not in $runtimeDir"
        exit 1
    }
    $packDirs += $dir
}
# What must stay untouched: the python folder, the api folder and every pack
$watched = @((Split-Path $pythonExe), (Split-Path $bootScript)) + $packDirs

$url = "http://127.0.0.1:8000/models"
$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$work = Join-Path $tempRoot ("vblis-smoke-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$outLog = Join-Path $work "stdout.log"
$errLog = Join-Path $work "stderr.log"
New-Item -ItemType Directory -Path $work | Out-Null

if (Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue) {
    Write-Output "::error::Port 8000 is already in use; close VBLIS or the dev backend first"
    exit 1
}

$token = [guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")
if ($env:GITHUB_ACTIONS) { Write-Output "::add-mask::$token" }

# Inherited by the backend. runtime_boot.py reads the packs from VBLIS_RUNTIME_DIR and VBLIS_PACKS.
# VBLIS_DATA_DIR is essential: it keeps the data out of the install folders.
$env:VBLIS_RUNTIME_DIR = $runtimeDir
$env:VBLIS_PACKS = $Packs
$env:VBLIS_ENGINE = $Engine
$env:VBLIS_RUNTIME_VARIANT = $Variant
$env:VBLIS_DATA_DIR = Join-Path $work "data"
$env:VBLIS_API_TOKEN = $token
$env:HF_HUB_OFFLINE = "1"
$env:CUDA_VISIBLE_DEVICES = "-1"  # never touch a GPU in a smoke test
# DirectML ignores CUDA_VISIBLE_DEVICES: with the GPU turned off neither engine uses one (the ONNX engine then
# skips its DirectML self-test too). Read by both engines; the temp data folder has no .env to override it.
$env:USE_GPU = "False"
# When set, parent_watch.py exits the backend as soon as its stdin is at EOF
Remove-Item Env:VBLIS_EXIT_WITH_PARENT -ErrorAction SilentlyContinue

function Invoke-Models([hashtable]$Headers) {
    try {
        $r = Invoke-WebRequest -Uri $url -Headers $Headers -UseBasicParsing -TimeoutSec 10
        return @{ Status = [int]$r.StatusCode; Body = [string]$r.Content }
    } catch {
        # An HTTP error carries a response; "not listening yet" doesn't (status 0)
        $response = $_.Exception.Response
        $status = if ($response) { [int]$response.StatusCode } else { 0 }
        return @{ Status = $status; Body = $_.Exception.Message }
    }
}

# path|size|mtime of every file below the folders, as a set (enumerating is much faster than Get-ChildItem)
function Get-Snapshot([string[]]$Folders) {
    $set = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($folder in $Folders) {
        foreach ($file in ([IO.DirectoryInfo]$folder).EnumerateFiles("*", [IO.SearchOption]::AllDirectories)) {
            [void]$set.Add("$($file.FullName)|$($file.Length)|$($file.LastWriteTimeUtc.Ticks)")
        }
    }
    return , $set
}

$before = Get-Snapshot $watched
Write-Output "Watching $($before.Count) files in $($watched.Count) folders"
$argLine = '-I -B -u "' + $bootScript + '"'
$startArgs = @{
    FilePath = $pythonExe; ArgumentList = $argLine; WorkingDirectory = $work; NoNewWindow = $true; PassThru = $true
    RedirectStandardOutput = $outLog; RedirectStandardError = $errLog
}
$proc = Start-Process @startArgs
$null = $proc.Handle  # without it, ExitCode reads empty once the process has exited
$clock = [Diagnostics.Stopwatch]::StartNew()
$failure = $null
Write-Output "Started the backend (PID $($proc.Id), variant $Variant, packs $Packs); waiting up to $TimeoutSec s for $url"

try {
    while ($true) {
        if ($proc.HasExited) { $failure = "the backend exited with code $($proc.ExitCode) before it answered"; break }
        $authorized = Invoke-Models @{ "X-VBLIS-Token" = $token }
        if ($authorized.Status -eq 200) { break }
        if ($authorized.Status -ne 0) { $failure = "GET /models with the token returned $($authorized.Status)"; break }
        if ($clock.Elapsed.TotalSeconds -ge $TimeoutSec) { $failure = "no answer within $TimeoutSec s"; break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $failure) {
        Write-Output ("GET /models with the token: 200 after {0:N1} s" -f $clock.Elapsed.TotalSeconds)
        if (-not ($authorized.Body | ConvertFrom-Json).models) { $failure = "GET /models listed no models" }
    }
    if (-not $failure) {
        $anonymous = Invoke-Models @{}
        if ($anonymous.Status -eq 401) { Write-Output "GET /models without the token: 401" }
        else { $failure = "GET /models without the token returned $($anonymous.Status), expected 401" }
    }
} finally {
    # Always: a backend that outlives the step keeps the step from finishing (inherited handles)
    if (-not $proc.HasExited) {
        taskkill.exe /PID $proc.Id /T /F | Out-Null
        $null = $proc.WaitForExit(30000)
    }
}

# The run must not change what gets packaged or installed
$after = Get-Snapshot $watched
$added = New-Object 'System.Collections.Generic.HashSet[string]' (, $after)
$added.ExceptWith($before)
$gone = New-Object 'System.Collections.Generic.HashSet[string]' (, $before)
$gone.ExceptWith($after)
if ($added.Count -gt 0 -or $gone.Count -gt 0) {
    if (-not $failure) { $failure = "the run added, removed or changed files ($($added.Count) new or changed, $($gone.Count) gone or changed)" }
    $added | Select-Object -First 10 | ForEach-Object { Write-Output "+ $_" }
    $gone | Select-Object -First 10 | ForEach-Object { Write-Output "- $_" }
} elseif (-not $failure) {
    Write-Output "No file under the python, api or pack folders changed"
}

Write-Output $(if ($failure) { "Backend output:" } else { "::group::Backend output" })
foreach ($log in $outLog, $errLog) {
    Write-Output "----- $(Split-Path $log -Leaf) -----"
    if (Test-Path $log) {
        if ($failure) { Get-Content $log -Encoding UTF8 -Tail 80 } else { Get-Content $log -Encoding UTF8 }
    }
}
if (-not $failure) { Write-Output "::endgroup::" }

if ($failure) {
    Write-Output "::error::Backend smoke test failed: $failure"
    exit 1
}
Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
Write-Output "Backend smoke test passed"
exit 0
