[CmdletBinding()]
param(
    [int]$Port = 0,
    [string]$PairPhone = "",
    [switch]$QR
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$bridgeDir = Join-Path $repoRoot "whatsapp-bridge"
$bridgeExe = Join-Path $bridgeDir "whatsapp-bridge.exe"

if (-not (Test-Path $bridgeExe)) {
    Write-Host "Bridge binary not found — running scripts\install.ps1 first..."
    & (Join-Path $PSScriptRoot "install.ps1")
}

if ($Port -gt 0) {
    $env:WHATSAPP_BRIDGE_PORT = "$Port"
}
if ($PairPhone) {
    $env:PAIR_PHONE = $PairPhone
} elseif ($QR) {
    $env:PAIR_QR = "1"
}

Push-Location $bridgeDir
try {
    & $bridgeExe
} finally {
    Pop-Location
}
