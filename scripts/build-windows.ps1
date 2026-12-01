<#
Builds the Windows app locally: the runtime packs, the bundled Python and api source, the runtime
manifest, the web UI and the installer + portable 7z. Everything goes under .cache\ (gitignored);
the installer and the 7z end up in .cache\dist-built. Runs in Windows PowerShell 5.1 and 7:

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-windows.ps1 [options]

Steps (tools/runtime/README.md describes the tools):
  1. the build Python (.cache\runtime-build\python) with tools\runtime\get_python.py
  2. make_locks.py --check-pins (the locks must match api\constraints.txt)
  3. build_pack.py for every pack the variants need (a pack that is already built is skipped)
  4. stage_app.py: .cache\app-stage\{python,api}
  5. make_manifest.py + check_manifest.mjs: .cache\runtime-build\manifest.json
  6. with -Validate: validate_pack.py for each variant (extract, imports, pip check, smoke test)
  7. npm run build with VBLIS_RUNTIME_MANIFEST (the manifest is embedded in the app)
  8. electron-builder --win into .cache\dist-built (never publishes)

Options:
  -Variants cuda,cpu     the variants the app offers (dml needs the ONNX engine; add it once that exists)
  -Wheels DIR            a folder with the pinned wheels (offline); default: pip downloads them
  -PythonArchive FILE    the python-build-standalone archive named in runtime\python.json;
                         default: get_python.py downloads it into .cache\runtime-build\download
  -VcRuntimeDir DIR      the six VC++ runtime DLLs of one version; default: Visual Studio's redist
                         folder, else System32 (see stage_app.py)
  -BaseUrl URL           where the app downloads the packs (the manifest's base_url); default: the
                         GitHub release "runtime-packs". For a local test use http://127.0.0.1:<port>/
  -BootstrapPython EXE   any Python 3.11 to run get_python.py (default: api\.venv, else "python")
  -Validate              run validate_pack.py for each variant (needs port 8000 free; CPU only)
  -SkipApp               stop after step 6 (packs, stage and manifest only)
#>
# Named parameters only: "-Variants cuda cpu" (a space instead of a comma) must not bind "cpu" to -Wheels
[CmdletBinding(PositionalBinding = $false)]
param(
    [string[]]$Variants = @("cuda", "cpu"),
    [string]$Wheels = "",
    [string]$PythonArchive = "",
    [string]$VcRuntimeDir = "",
    [string]$BaseUrl = "",
    [string]$BootstrapPython = "",
    [switch]$Validate,
    [switch]$SkipApp
)

$ErrorActionPreference = "Stop"
$Repo = Split-Path -Parent $PSScriptRoot
$Cache = Join-Path $Repo ".cache"
$BuildDir = Join-Path $Cache "runtime-build"
$Manifest = Join-Path $BuildDir "manifest.json"
$Tools = Join-Path $Repo "tools\runtime"
$AppDir = Join-Path $Repo "app"
$Output = Join-Path $Cache "dist-built"

$EngineKind = @{ cuda = "torch-cuda"; cpu = "torch-cpu"; dml = "ort-dml" }
# One parameter can arrive as "cuda,cpu" (powershell -File passes it as a single string)
$Variants = @($Variants | ForEach-Object { $_ -split "," } | ForEach-Object { $_.Trim().ToLowerInvariant() } |
    Where-Object { $_ } | Select-Object -Unique)
foreach ($variant in $Variants) {
    if (-not $EngineKind.ContainsKey($variant)) { throw "Unknown variant '$variant' (cuda, cpu or dml)" }
}
if ($Variants.Count -eq 0) { throw "No variant given" }

function Step([string]$Text) { Write-Host "`n=== $Text ===" -ForegroundColor Cyan }

# Runs a native command and stops the script when it fails (Windows PowerShell 5.1 has no
# $PSNativeCommandUseErrorActionPreference)
function Invoke-Checked([string]$Exe, [string[]]$Arguments) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$(Split-Path -Leaf $Exe) failed with exit code $LASTEXITCODE" }
}

Push-Location $Repo
try {
    Step "1. The build Python"
    $BuildPython = Join-Path $BuildDir "python\python\python.exe"
    if (-not $BootstrapPython) {
        $venv = Join-Path $Repo "api\.venv\Scripts\python.exe"
        $BootstrapPython = if (Test-Path $venv) { $venv } else { "python" }
    }
    $getPython = @((Join-Path $Tools "get_python.py"))
    if ($PythonArchive) { $getPython += @("--archive", $PythonArchive) }
    Invoke-Checked $BootstrapPython $getPython

    Step "2. Locks against api\constraints.txt"
    Invoke-Checked $BuildPython @("-I", (Join-Path $Tools "make_locks.py"), "--check-pins")

    Step "3. Runtime packs"
    $kinds = @("base") + @($Variants | ForEach-Object { $EngineKind[$_] })
    $buildArgs = @("-I", (Join-Path $Tools "build_pack.py"), "--kind") + $kinds
    if ($Wheels) { $buildArgs += @("--wheels", $Wheels) }
    Invoke-Checked $BuildPython $buildArgs

    Step "4. The bundled Python and the api source"
    $stageArgs = @("-I", (Join-Path $Tools "stage_app.py"))
    if ($PythonArchive) { $stageArgs += @("--archive", $PythonArchive) }
    if ($VcRuntimeDir) { $stageArgs += @("--vcruntime-dir", $VcRuntimeDir) }
    Invoke-Checked $BuildPython $stageArgs

    Step "5. The runtime manifest"
    $idsJson = & $BuildPython -I (Join-Path $Tools "pack_id.py") --all
    if ($LASTEXITCODE -ne 0) { throw "pack_id.py failed with exit code $LASTEXITCODE" }
    $ids = ($idsJson -join "`n") | ConvertFrom-Json
    $manifestArgs = @("-I", (Join-Path $Tools "make_manifest.py"), "--out", $Manifest)
    foreach ($kind in $kinds) {
        $manifestArgs += @("--pack", (Join-Path $BuildDir "packs\$kind-$($ids.$kind)"))
    }
    if ($BaseUrl) { $manifestArgs += @("--base-url", $BaseUrl) }
    Invoke-Checked $BuildPython $manifestArgs
    Invoke-Checked "node" @((Join-Path $Tools "check_manifest.mjs"), $Manifest)

    if ($Validate) {
        Step "6. Validate the variants"
        foreach ($variant in $Variants) {
            Invoke-Checked $BuildPython @("-I", (Join-Path $Tools "validate_pack.py"), "--manifest", $Manifest, "--variant", $variant)
        }
    }

    if ($SkipApp) {
        Write-Host "`nStopped before the app (-SkipApp). Manifest: $Manifest"
        return
    }

    Step "7. The web UI and the Electron bundle (with the manifest)"
    $env:VBLIS_RUNTIME_MANIFEST = $Manifest
    Push-Location $AppDir
    try {
        Invoke-Checked "npm.cmd" @("run", "build")

        Step "8. electron-builder into $Output"
        Invoke-Checked "npx.cmd" @("electron-builder", "--win", "--publish", "never", "--config.directories.output=$Output")
    } finally {
        Pop-Location
    }

    Step "Done"
    Get-ChildItem $Output -File | Where-Object { $_.Extension -in ".exe", ".7z" } | ForEach-Object {
        "{0}  {1:N1} MiB" -f $_.Name, ($_.Length / 1MB)
    }
} finally {
    Pop-Location
}
