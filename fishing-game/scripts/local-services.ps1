param(
    [ValidateSet('Start', 'Close', 'Restart')][string]$Action = 'Start',
    [ValidateSet('All', 'Web', 'Dev', 'Linker')][string]$Target = 'All'
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$stateRoot = Join-Path $projectRoot '.local'
Set-Location -LiteralPath $projectRoot
New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null

function Read-TrackedProcess([string]$Name) {
    $recordPath = Join-Path $stateRoot "$Name-process.json"
    if (!(Test-Path -LiteralPath $recordPath)) { return $null }
    $record = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json
    $trackedProcess = Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if ($trackedProcess -and
        $trackedProcess.StartTime.ToUniversalTime().Ticks -eq [long]$record.startedTicks -and
        $trackedProcess.Path -ieq $record.executable) {
        return $trackedProcess
    }
    return $null
}

function Test-LocalPort([int]$Port) {
    $socket = New-Object System.Net.Sockets.TcpClient
    try {
        $pendingConnect = $socket.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (!$pendingConnect.AsyncWaitHandle.WaitOne(500)) { return $false }
        $socket.EndConnect($pendingConnect)
        return $true
    } catch { return $false } finally { $socket.Dispose() }
}

function Start-TrackedProcess([string]$Name, [string]$Executable, [string[]]$Arguments, [string]$Directory) {
    $existing = Read-TrackedProcess $Name
    if ($existing) { Write-Host "$Name already running (PID $($existing.Id))."; return }
    if (!(Test-Path -LiteralPath $Executable)) { throw "Missing $Executable. Build and install the service binaries with scripts/install-service-binaries.ps1 first." }
    $nodeExecutable = 'C:\ServBay\packages\node\current\node.exe'
    $pythonExecutable = 'C:\ServBay\packages\python\current\python.exe'
    if (!(Test-Path -LiteralPath $pythonExecutable)) { throw 'Python is required for maximum-compression log archives.' }
    $runnerScript = Join-Path $PSScriptRoot 'service-log-runner.mjs'
    $runnerState = Join-Path $stateRoot "$Name-$([guid]::NewGuid().ToString('N'))-runner.json"
    $runnerConfig = Join-Path $stateRoot "$Name-runner-config.json"
    @{
        name = $Name
        executable = $Executable
        args = @($Arguments)
        cwd = $Directory
        stateRoot = $stateRoot
        runnerState = $runnerState
        python = $pythonExecutable
        compressor = Join-Path $PSScriptRoot 'compress-log.py'
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $runnerConfig -Encoding utf8
    $processOptions = @{
        FilePath = $nodeExecutable
        ArgumentList = @('"' + $runnerScript + '"', '"' + $runnerConfig + '"')
        WorkingDirectory = $Directory
        WindowStyle = 'Hidden'
        PassThru = $true
    }
    $runnerProcess = Start-Process @processOptions
    $newProcess = $null
    for ($attempt = 0; $attempt -lt 100; $attempt++) {
        if (Test-Path -LiteralPath $runnerState) {
            try {
                $runnerRecord = Get-Content -LiteralPath $runnerState -Raw | ConvertFrom-Json
                if ($runnerRecord.phase -eq 'failed') { throw $runnerRecord.error }
                if ($runnerRecord.phase -eq 'running' -and $runnerRecord.childPid) {
                    $newProcess = Get-Process -Id $runnerRecord.childPid -ErrorAction SilentlyContinue
                    if ($newProcess) { break }
                }
            } catch { if ($runnerRecord.phase -eq 'failed') { throw } }
        }
        $runnerProcess.Refresh()
        if ($runnerProcess.HasExited) { throw "$Name log runner exited. Check $runnerState and .local/$Name.stderr.log." }
        Start-Sleep -Milliseconds 50
    }
    if (!$newProcess) { throw "$Name did not start. Check $runnerState." }
    @{ pid = $newProcess.Id; startedTicks = $newProcess.StartTime.ToUniversalTime().Ticks; executable = $Executable; runnerPid = $runnerProcess.Id; runnerState = $runnerState } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stateRoot "$Name-process.json")
    Write-Host "Started $Name (PID $($newProcess.Id))."
}

function Close-GameServices {
    $names = if ($Target -eq 'Web') { @('web') } elseif ($Target -eq 'Dev') { @('dev-web') } elseif ($Target -eq 'Linker') { @('linker') } else { @('bot', 'linker', 'web', 'dev-web') }
    foreach ($serviceName in $names) {
        $recordPath = Join-Path $stateRoot "$serviceName-process.json"
        $record = if (Test-Path -LiteralPath $recordPath) { Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json } else { $null }
        $trackedProcess = Read-TrackedProcess $serviceName
        if ($trackedProcess) {
            Stop-Process -Id $trackedProcess.Id
            Write-Host "Closed $serviceName."
        }
        # The runner must drain both pipes before a replacement opens the logs.
        # It may remain briefly afterward to finish compressing closed archives.
        if ($record.runnerState) {
            $drained = $false
            for ($attempt = 0; $attempt -lt 100; $attempt++) {
                if (Test-Path -LiteralPath $record.runnerState) {
                    try {
                        $runnerRecord = Get-Content -LiteralPath $record.runnerState -Raw | ConvertFrom-Json
                        if ($runnerRecord.phase -in @('drained', 'failed')) { $drained = $true; break }
                    } catch { }
                }
                if (!(Get-Process -Id $record.runnerPid -ErrorAction SilentlyContinue)) { $drained = $true; break }
                Start-Sleep -Milliseconds 50
            }
            if (!$drained) { throw "$serviceName is still flushing logs. Run Close again before starting a replacement." }
        }
        if (Test-Path -LiteralPath $recordPath) { Remove-Item -LiteralPath $recordPath }
    }
    Write-Host 'ServBay, its shared tunnel, and the local database remain running.'
}

function Wait-ForService([string]$Name, [string]$Url) {
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        if (!(Read-TrackedProcess $Name)) { throw "$Name exited. Check .local/$Name.stderr.log." }
        try {
            $result = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
            if ($result.StatusCode -eq 200) { return }
        } catch { }
        Start-Sleep -Milliseconds 500
    }
    throw "$Name did not become ready. Check .local/$Name.stderr.log."
}

function Read-LocalGameConfig {
    $rootEnv = Join-Path $projectRoot '.env'
    $config = @{}
    if (!(Test-Path -LiteralPath $rootEnv)) { return $config }
    foreach ($line in Get-Content -LiteralPath $rootEnv) {
        if ($line -match '^([A-Z_]+)=(.*)$') { $config[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'") }
    }
    return $config
}

function Confirm-SharedFishbound($config) {
    if ($config.SPACETIMEDB_DATABASE -ne 'fishbound-dev-local') {
        throw 'The shared local server must target fishbound-dev-local.'
    }
    try {
        $metadata = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/v1/database/fishbound-dev-local' -TimeoutSec 5
        if (!$metadata.database_identity.__identity__) { throw 'Missing database identity.' }
    } catch {
        throw 'fishbound-dev-local is not ready on port 3100. Start the shared SpaceTimeDB server first.'
    }
}

function Start-GameServices($config) {
    if (!$config.Count -or !(Test-Path -LiteralPath (Join-Path $projectRoot 'apps/web/.env'))) {
        throw 'Configure the root and website .env files first.'
    }
    if ($config.SPACETIMEDB_URI -eq 'http://127.0.0.1:3100') {
        Confirm-SharedFishbound $config
    } elseif ($config.SPACETIMEDB_URI -eq 'http://127.0.0.1:3127') {
        if (!(Test-LocalPort 3127)) {
            if (!(Test-Path -LiteralPath (Join-Path $stateRoot 'spacetimedb/control-db') -PathType Container)) {
                throw 'The isolated Fishbound data store is missing. Use the shared server or explicitly set up an isolated database first.'
            }
            $databaseExecutable = Join-Path $env:LOCALAPPDATA 'SpacetimeDB/spacetime.exe'
            if (!(Test-Path -LiteralPath $databaseExecutable -PathType Leaf)) {
                throw 'Install the official SpaceTimeDB CLI first.'
            }
            $version = (& $databaseExecutable --version | Out-String)
            if ($LASTEXITCODE -ne 0 -or $version -notmatch 'tool version 2\.18\.0;') {
                throw "Fishbound requires SpaceTimeDB 2.18.0. Select it with 'spacetime version use 2.18.0'."
            }
            Start-TrackedProcess 'database' $databaseExecutable @('start', '--listen-addr', '127.0.0.1:3127', '--data-dir', '.local/spacetimedb', '--non-interactive') $projectRoot
            for ($attempt = 0; $attempt -lt 30 -and !(Test-LocalPort 3127); $attempt++) { Start-Sleep -Milliseconds 500 }
            if (!(Test-LocalPort 3127)) { throw 'Database startup failed. Check .local/database.stderr.log.' }
        }
    } else {
        throw 'These local launchers expect the shared loopback server on port 3100 or an isolated server on port 3127.'
    }
    if ($Target -ne 'Linker') {
        $nodeExecutable = 'C:\ServBay\packages\node\current\node.exe'
        $published = Join-Path $projectRoot '.runtime/published-web/index.js'
        if (!(Test-Path -LiteralPath $published)) { throw 'Run publish-fishbound.cmd first.' }
        if ((Test-LocalPort 5173) -and !(Read-TrackedProcess 'web')) { throw 'Port 5173 belongs to an untracked process; it was left alone.' }
        Start-TrackedProcess 'web' $nodeExecutable @('--env-file=.env', $published) (Split-Path $published -Parent)
        Wait-ForService 'web' 'http://127.0.0.1:5173/'
    }

    if ($Target -eq 'Web') { return }

    if ($config.DISCORD_CLIENT_ID -and $config.DISCORD_CLIENT_SECRET) {
        if ((Test-LocalPort 3001) -and !(Read-TrackedProcess 'linker')) { throw 'Port 3001 belongs to an untracked process; it was left alone.' }
        Start-TrackedProcess 'linker' (Join-Path $projectRoot '.runtime/bin/account-link.exe') @() $projectRoot
        Wait-ForService 'linker' 'http://127.0.0.1:3001/health/ready'
    } else { Write-Host 'Account linker waits for Discord client ID and secret in .env.' }
    if ($Target -eq 'Linker') { return }
    if ($config.LOCAL_DISCORD_BOT_ENABLED -eq 'false') {
        Write-Host 'Local Discord bot disabled; the production bot runs on the Linux server.'
    } elseif ($config.DISCORD_BOT_TOKEN) {
        Start-TrackedProcess 'bot' (Join-Path $projectRoot '.runtime/bin/discord-bot.exe') @() $projectRoot
        Start-Sleep -Seconds 2
        if (!(Read-TrackedProcess 'bot')) { throw 'Bot exited. Check .local/bot.stderr.log.' }
    } else { Write-Host 'Discord bot waits for its token in .env.' }
    Write-Host "Website: $($config.WEBSITE_URL)"
    Write-Host 'ServBay manages the Fishbound site and cloudflared tunnel.'
}

function Start-DevWebsite($config) {
    $nodeExecutable = 'C:\ServBay\packages\node\current\node.exe'
    $vite = Join-Path $projectRoot 'node_modules/vite/bin/vite.js'
    if ((Test-LocalPort 5174) -and !(Read-TrackedProcess 'dev-web')) { throw 'Port 5174 belongs to an untracked process; it was left alone.' }
    $previousUri = $env:FISHBOUND_DEV_DATABASE_URI
    try {
        if ($config.SPACETIMEDB_URI -eq 'http://127.0.0.1:3100') {
            Confirm-SharedFishbound $config
            $env:FISHBOUND_DEV_DATABASE_URI = $config.SPACETIMEDB_URI
        }
        Start-TrackedProcess 'dev-web' $nodeExecutable @($vite, 'dev', '--host', '127.0.0.1', '--port', '5174', '--strictPort') (Join-Path $projectRoot 'apps/web')
    } finally {
        $env:FISHBOUND_DEV_DATABASE_URI = $previousUri
    }
    Wait-ForService 'dev-web' 'http://127.0.0.1:5174/'
    Write-Host 'Private development website: https://fishbound.test/'
}

if ($Action -eq 'Close' -or $Action -eq 'Restart') { Close-GameServices }
if ($Action -eq 'Start' -or $Action -eq 'Restart') {
    $config = Read-LocalGameConfig
    if ($Target -ne 'Dev') { Start-GameServices $config }
    if ($Target -notin @('Web', 'Linker')) { Start-DevWebsite $config }
}
