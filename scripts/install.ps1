[CmdletBinding()]
param(
    [switch]$FromSource,
    [switch]$NoRegister,
    [string]$Name = $(if ($env:WHATSAPP_MCP_NAME) { $env:WHATSAPP_MCP_NAME } else { "whatsapp-whatsmeow" }),
    [string]$Version = $(if ($env:WHATSAPP_MCP_VERSION) { $env:WHATSAPP_MCP_VERSION } else { "latest" }),
    [string]$InstallDir = $(if ($env:WHATSAPP_MCP_DIR) { $env:WHATSAPP_MCP_DIR } else { Join-Path $env:USERPROFILE "whatsapp-mcp-whatsmeow" }),
    [string]$RepoSlug = $(if ($env:WHATSAPP_MCP_REPO) { $env:WHATSAPP_MCP_REPO } else { "srsergi0/whatsapp-mcp-whatsmeow" })
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
if ($env:WHATSAPP_BUILD_FROM_SOURCE -eq "1") { $FromSource = $true }
if ($env:WHATSAPP_NO_REGISTER -eq "1") { $NoRegister = $true }

function Test-BunVersion {
    param([string]$BunExe)
    if (-not $BunExe -or -not (Test-Path $BunExe)) { return $false }
    try {
        $ver = (& $BunExe --version 2>$null).Trim()
        if ($ver -match '^(\d+)\.(\d+)\.(\d+)') {
            $maj = [int]$Matches[1]; $min = [int]$Matches[2]; $pat = [int]$Matches[3]
            return ($maj -gt 1) -or ($maj -eq 1 -and ($min -gt 4 -or ($min -eq 4 -and $pat -ge 4)))
        }
    } catch {}
    return $false
}

function Resolve-RepoRoot {
    # 1. Running as local script inside the repo
    if ($PSScriptRoot) {
        $candidate = Split-Path -Parent $PSScriptRoot
        if (Test-Path (Join-Path $candidate "whatsapp-mcp-bun\package.json")) {
            return (Resolve-Path $candidate).Path
        }
    }
    # 2. Running from repo working directory
    if ((Test-Path (Join-Path (Get-Location).Path "whatsapp-mcp-bun\package.json")) -and
        (Test-Path (Join-Path (Get-Location).Path "whatsapp-bridge\go.mod"))) {
        return (Get-Location).Path
    }
    # 3. Remote one-liner (irm ... | iex): reuse or download into $InstallDir
    if (Test-Path (Join-Path $InstallDir "whatsapp-mcp-bun\package.json")) {
        Write-Host "Reusing existing directory at $InstallDir (preserving whatsapp-bridge\store\)..."
        return (Resolve-Path $InstallDir).Path
    }

    $parentDir = Split-Path -Parent $InstallDir
    if ($parentDir -and -not (Test-Path $parentDir)) {
        New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
    }

    if (Get-Command git.exe -ErrorAction SilentlyContinue) {
        Write-Host "Cloning $RepoSlug into $InstallDir..."
        git clone --branch main --depth 1 "https://github.com/$RepoSlug.git" $InstallDir
        if ($LASTEXITCODE -ne 0) { throw "git clone failed with exit code $LASTEXITCODE" }
        return (Resolve-Path $InstallDir).Path
    }

    Write-Host "Git not found; downloading $RepoSlug (main) archive..."
    $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("wa-mcp-src-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null
    try {
        $zipPath = Join-Path $tmpRoot "repo.zip"
        Invoke-WebRequest -Uri "https://github.com/$RepoSlug/archive/refs/heads/main.zip" -OutFile $zipPath -UseBasicParsing
        Expand-Archive -Path $zipPath -DestinationPath $tmpRoot -Force
        $extracted = Get-ChildItem -Path $tmpRoot -Directory | Select-Object -First 1
        if (-not $extracted) { throw "Failed to extract repository archive." }
        Move-Item -Path $extracted.FullName -Destination $InstallDir
        return (Resolve-Path $InstallDir).Path
    } finally {
        Remove-Item -Path $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Install-PrecompiledBridge {
    param([string]$RepoRoot)

    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    $arch = "$arch".ToLowerInvariant()
    if ($arch -ne "amd64" -and $arch -ne "x64") {
        Write-Warning "No precompiled Windows binary for architecture '$arch'."
        return $false
    }

    $archiveName = "whatsapp-mcp-bridge-windows-amd64.zip"
    $resolvedTag = $Version
    if ($Version -eq "latest") {
        try {
            $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$RepoSlug/releases/latest" -Headers @{ "User-Agent" = "whatsapp-mcp-whatsmeow-installer" } -UseBasicParsing
            if ($rel.tag_name) { $resolvedTag = $rel.tag_name }
        } catch {}
        $baseUrl = "https://github.com/$RepoSlug/releases/latest/download"
    } else {
        $baseUrl = "https://github.com/$RepoSlug/releases/download/$Version"
    }

    $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("wa-mcp-bin-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
    try {
        $zipPath = Join-Path $tmpDir $archiveName
        Write-Host "Downloading precompiled Windows bridge ($Version)..."
        Invoke-WebRequest -Uri "$baseUrl/$archiveName" -OutFile $zipPath -UseBasicParsing

        $checksumPath = Join-Path $tmpDir "checksums.txt"
        try {
            Invoke-WebRequest -Uri "$baseUrl/checksums.txt" -OutFile $checksumPath -UseBasicParsing
            $line = Get-Content $checksumPath | Where-Object { $_ -match "\s$([regex]::Escape($archiveName))$" } | Select-Object -First 1
            if ($line) {
                $expected = ($line -split '\s+')[0].ToLowerInvariant()
                $actual = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($actual -ne $expected) {
                    throw "SHA-256 mismatch for $archiveName (expected $expected, got $actual)"
                }
                Write-Host "SHA-256 verified."
            }
        } catch {
            if ($_.Exception.Message -match "SHA-256 mismatch") { throw }
            Write-Warning "Could not verify checksums.txt: $($_.Exception.Message)"
        }

        $bridgeDir = Join-Path $RepoRoot "whatsapp-bridge"
        Expand-Archive -Path $zipPath -DestinationPath $bridgeDir -Force
        foreach ($bin in @("whatsapp-bridge.exe", "whatsapp-mcp-proxy.exe")) {
            $binPath = Join-Path $bridgeDir $bin
            if (Test-Path $binPath) {
                Unblock-File -Path $binPath -ErrorAction SilentlyContinue
            }
        }
        if ($resolvedTag -and $resolvedTag -ne "latest") {
            $storePath = Join-Path $bridgeDir "store"
            New-Item -ItemType Directory -Force -Path $storePath | Out-Null
            Set-Content -Path (Join-Path $storePath "installed-version") -Value $resolvedTag -Encoding ascii
        }
        return (Test-Path (Join-Path $bridgeDir "whatsapp-bridge.exe"))
    } catch {
        Write-Warning "Precompiled download failed: $($_.Exception.Message)"
        return $false
    } finally {
        Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Build-BridgeFromSource {
    param([string]$RepoRoot)

    Write-Host "Building bridge from source (requires Go 1.26+ and GCC)..."
    if (-not (Get-Command go.exe -ErrorAction SilentlyContinue)) {
        throw "Go 1.26+ is required to build from source (https://go.dev/dl/)."
    }

    if (-not (Get-Command gcc.exe -ErrorAction SilentlyContinue)) {
        $gccCandidates = @(
            "C:\msys64\ucrt64\bin",
            "C:\msys64\mingw64\bin",
            (Join-Path $env:USERPROFILE "scoop\apps\gcc\current\bin")
        )
        foreach ($dir in $gccCandidates) {
            if (Test-Path (Join-Path $dir "gcc.exe")) {
                $env:Path = "$dir;$env:Path"
                break
            }
        }
    }
    if (-not (Get-Command gcc.exe -ErrorAction SilentlyContinue)) {
        throw "GCC is required to build SQLite (CGO) from source. Install MSYS2 UCRT64 GCC or run 'scoop install gcc'."
    }

    Push-Location (Join-Path $RepoRoot "whatsapp-bridge")
    try {
        $env:CC = "gcc"
        $env:CGO_ENABLED = "1"
        go build -mod=readonly -trimpath -ldflags="-s -w" -o whatsapp-bridge.exe .
        if ($LASTEXITCODE -ne 0) { throw "go build whatsapp-bridge.exe failed" }

        $env:CGO_ENABLED = "0"
        go build -mod=readonly -trimpath -ldflags="-s -w" -o whatsapp-mcp-proxy.exe ./cmd/mcp-proxy
        if ($LASTEXITCODE -ne 0) { throw "go build whatsapp-mcp-proxy.exe failed" }
    } finally {
        Pop-Location
    }
}

# 1. Resolve repository directory
$repoRoot = Resolve-RepoRoot
Write-Host "Repository: $repoRoot"

# 2. Ensure Bun >= 1.4.4
$bunExe = (Get-Command bun.exe -ErrorAction SilentlyContinue).Source
$userBun = Join-Path $env:USERPROFILE ".bun\bin\bun.exe"

if (-not (Test-BunVersion $bunExe)) {
    if (Test-BunVersion $userBun) {
        $bunExe = $userBun
    } elseif (Test-Path $userBun) {
        Write-Host "Upgrading Bun to >= 1.4.4..."
        & $userBun upgrade
        $bunExe = $userBun
    } elseif ($bunExe) {
        Write-Host "Upgrading Bun to >= 1.4.4..."
        & $bunExe upgrade
    } else {
        Write-Host "Installing Bun..."
        Invoke-Expression (Invoke-RestMethod "https://bun.com/install.ps1")
        $bunExe = $userBun
    }
}

if (-not (Test-BunVersion $bunExe)) {
    Write-Host "Re-running official Bun installer to ensure >= 1.4.4..."
    Invoke-Expression (Invoke-RestMethod "https://bun.com/install.ps1")
    $bunExe = $userBun
}
if (-not (Test-BunVersion $bunExe)) {
    throw "Bun >= 1.4.4 is required. Found: $(if ($bunExe) { & $bunExe --version } else { 'none' })"
}
Write-Host "Bun $(& $bunExe --version): $bunExe"

# 3. Download precompiled bridge & proxy (or compile from source)
if ($FromSource) {
    Build-BridgeFromSource -RepoRoot $repoRoot
} else {
    $ok = Install-PrecompiledBridge -RepoRoot $repoRoot
    if (-not $ok) {
        Write-Host "Falling back to building from source..."
        Build-BridgeFromSource -RepoRoot $repoRoot
    }
}

# 4. Install Bun dependencies
Write-Host "Installing Bun MCP server dependencies..."
Push-Location (Join-Path $repoRoot "whatsapp-mcp-bun")
try {
    & $bunExe install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw "bun install failed" }
} finally {
    Pop-Location
}

# 5. Auto-register MCP in detected AI agents
$entry = Join-Path $repoRoot "whatsapp-mcp-bun\index.ts"
$registerScript = Join-Path $repoRoot "scripts\register-mcp.ts"
if (-not $NoRegister -and (Test-Path $registerScript)) {
    Write-Host ""
    & $bunExe $registerScript --name $Name --bun $bunExe --entry $entry
}

Write-Host ""
Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "  Repo:   $repoRoot"
Write-Host "  Bun:    $bunExe"
Write-Host "  Bridge: $(Join-Path $repoRoot 'whatsapp-bridge\whatsapp-bridge.exe')"
Write-Host ""
Write-Host "Next step:"
Write-Host "  Open a new chat in your AI agent and call session_pair with your international phone number"
Write-Host "  (e.g. 519XXXXXXXX) to get an 8-digit pairing code."
Write-Host "  The MCP starts the local WhatsApp bridge automatically and chooses a free port."
