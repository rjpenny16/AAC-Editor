param(
    [Parameter(Mandatory = $true)]
    [string]$Installer,
    [Parameter(Mandatory = $true)]
    [string]$ExpectedVersion,
    [switch]$AllowInstall
)

$ErrorActionPreference = "Stop"
if (-not $AllowInstall -and $env:CI -ne "true") {
    throw "This check installs and uninstalls AAC Editor. Pass -AllowInstall explicitly."
}

$installerPath = (Resolve-Path -LiteralPath $Installer).Path

$appDir = Join-Path ([Environment]::GetFolderPath("ProgramFiles")) "AAC Editor"
$exe = Join-Path $appDir "AAC Editor.exe"
$uninstaller = Join-Path $appDir "unins000.exe"
if (Test-Path -LiteralPath $appDir) {
    throw "Refusing to replace an existing AAC Editor install: $appDir"
}

$install = Start-Process -FilePath $installerPath -WindowStyle Hidden -Wait -PassThru -ArgumentList @(
    "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-"
)
if ($install.ExitCode -ne 0) { throw "Installer exited with code $($install.ExitCode)." }

# The smallest model that runs the real engine. It is what CI uses elsewhere
# (tests/conftest.py); people are offered larger ones.
$env:TDSNAP_MODEL_FILE = "qwen2.5-0.5b-instruct-q4_k_m.gguf"
$env:TDSNAP_MODEL_URL = "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/$env:TDSNAP_MODEL_FILE"

$appProcess = $null
try {
    if (-not (Test-Path -LiteralPath $exe)) { throw "Installed executable not found: $exe" }
    & "$PSScriptRoot\verify_manifest.ps1" -Executable $exe

    $port = 8876
    $base = "http://127.0.0.1:$port"
    $appProcess = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru -ArgumentList @(
        "--port", $port, "--replace-instance"
    )
    $health = $null
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        if ($appProcess.HasExited) {
            throw "Packaged app exited before its health endpoint became ready."
        }
        try {
            $health = Invoke-RestMethod "$base/api/health" -TimeoutSec 1
            break
        } catch {
            Start-Sleep -Milliseconds 500
        }
    }
    if (-not $health -or -not $health.ok) { throw "Packaged app health check timed out." }
    if ($health.version -ne $ExpectedVersion) {
        throw "Packaged version $($health.version) did not match $ExpectedVersion."
    }

    $config = Invoke-RestMethod "$base/api/config" -TimeoutSec 2
    $headers = @{ "X-TDSnap-Token" = $config.token }

    # One real suggestion from the installed app. Starting the app says nothing
    # about the engine, which is native code loaded on the first request.
    # The download is retried because the model comes from another site; the
    # suggestion itself is asked for once.
    $download = $null
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        Invoke-RestMethod "$base/api/ai/download" -Method Post -Headers $headers `
            -ContentType "application/json" -Body "{}" -TimeoutSec 60 | Out-Null
        do {
            Start-Sleep -Seconds 2
            $download = (Invoke-RestMethod "$base/api/ai/download" -Headers $headers -TimeoutSec 10).download
        } while ($download.status -eq "downloading")
        if ($download.status -eq "ready") { break }
        Start-Sleep -Seconds 10
    }
    if ($download.status -ne "ready") {
        throw "The test model could not be downloaded: $($download.error) $($download.detail)"
    }
    $body = @{ category = "Snacks"; count = 6 } | ConvertTo-Json
    $answer = Invoke-RestMethod "$base/api/ai/words" -Method Post -Headers $headers `
        -ContentType "application/json" -Body $body -TimeoutSec 150 -SkipHttpErrorCheck
    if (-not $answer.ok -or $answer.words.Count -lt 1) {
        throw "The installed app gave no suggestions: $($answer.error)"
    }
    Write-Output "Suggestions from the installed app: $($answer.words -join ', ')"
    $status = Invoke-RestMethod "$base/api/ai/status" -Headers $headers -TimeoutSec 60
    if ($status.local.engine_problem) {
        throw "The installed suggestion engine reported: $($status.local.engine_problem)"
    }

    Invoke-RestMethod "$base/api/quit" -Method Post -TimeoutSec 5 -Headers $headers | Out-Null
    $appProcess.WaitForExit(10000) | Out-Null
} finally {
    if ($appProcess -and -not $appProcess.HasExited) {
        Stop-Process -Id $appProcess.Id -Force
    }
    if (Test-Path -LiteralPath $uninstaller) {
        $uninstall = Start-Process -FilePath $uninstaller -WindowStyle Hidden -Wait -PassThru -ArgumentList @(
            "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"
        )
        if ($uninstall.ExitCode -ne 0) {
            throw "Uninstaller exited with code $($uninstall.ExitCode)."
        }
    }
}

Write-Output "Verified install, startup, health endpoint, and uninstall: $installerPath"
