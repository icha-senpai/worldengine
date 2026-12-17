param([ValidateSet('Start', 'Stop', 'Restart')][string]$Action = 'Start')

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$sharedData = $env:SPACE_DATA_DIR
$data = if ($sharedData) { [IO.Path]::GetFullPath($sharedData) } else { Join-Path $project '.runtime\data' }
$logs = Join-Path $project '.runtime\services'

function Get-ServiceProcess([int]$Port, [string]$Kind) {
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
    if (-not $listeners.Count) {
        # Some Windows builds report loopback listeners with an undefined TCP state.
        $candidates = @(Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue | Where-Object {
            $_.LocalAddress -eq '127.0.0.1' -and $_.RemotePort -eq 0 -and
                $_.CimInstanceProperties['State'].Value -eq 0
        })
        if ($candidates.Count -and (Test-NetConnection -ComputerName 127.0.0.1 -Port $Port -InformationLevel Quiet -WarningAction SilentlyContinue)) {
            $listeners = $candidates
        }
    }
    $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($ownerId in $owners) {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId = $ownerId"
        $command = $process.CommandLine
        $owned = $false
        if ($command) {
            if ($Kind -eq 'database') {
                $owned = $process.Name -eq 'spacetimedb-standalone.exe' -and
                    $command.IndexOf($data, [StringComparison]::OrdinalIgnoreCase) -ge 0
            } else {
                $owned = $process.Name -eq 'node.exe' -and
                    $command.IndexOf($project, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
                    $command -match 'vite' -and
                    ($Port -eq 5180 -or $command -match 'playtest')
            }
        }
        if (-not $owned) { throw "Port $Port belongs to another process ($ownerId). Leaving it alone." }
        $process
    }
}

function Wait-Service([int]$Port, [string]$Kind, [string]$Url) {
    $deadline = (Get-Date).AddSeconds(45)
    $lastFailure = 'No owned process is listening.'
    while ((Get-Date) -lt $deadline) {
        $process = @(Get-ServiceProcess $Port $Kind)
        if ($process.Count) {
            try {
                $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 10
                if ($response.StatusCode -eq 200) { return }
            } catch { $lastFailure = $_.Exception.Message }
        }
        Start-Sleep -Milliseconds 300
    }
    throw "$Kind did not become ready on port $Port. $lastFailure See logs in $logs."
}

function Stop-Services {
    # Validate both ports before stopping either service.
    $frontend = @(Get-ServiceProcess 5181 'frontend')
    $mainFrontend = @(Get-ServiceProcess 5180 'frontend')
    $database = @()
    if (!$sharedData) { $database = @(Get-ServiceProcess 3100 'database') }
    & (Join-Path $PSScriptRoot 'collector-services.ps1') -Action Stop
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw 'Collector could not be stopped safely.' }
    & (Join-Path $PSScriptRoot 'collector-services.ps1') -Action Stop -Target Test
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw 'Test storage guard could not be stopped safely.' }
    foreach ($process in @($frontend) + @($mainFrontend) + @($database)) {
        Stop-Process -Id $process.ProcessId -ErrorAction Stop
        Wait-Process -Id $process.ProcessId -Timeout 15 -ErrorAction SilentlyContinue
    }
    if ($sharedData) {
        Write-Host 'Both Space frontend servers stopped. The shared database was left running.'
    } else {
        Write-Host 'Space database and both frontend servers stopped. Database files preserved.'
    }
}

function Start-Services {
    if ($sharedData -and !(Test-Path -LiteralPath (Join-Path $data 'control-db') -PathType Container)) {
        throw "Configured SpaceTimeDB store does not exist: $data"
    }
    $database = @(Get-ServiceProcess 3100 'database')
    $frontend = @(Get-ServiceProcess 5181 'frontend')
    $mainFrontend = @(Get-ServiceProcess 5180 'frontend')
    $cli = Join-Path $env:LOCALAPPDATA 'SpacetimeDB\spacetime.exe'
    $vite = Join-Path $project 'node_modules\vite\bin\vite.js'
    $node = (& node -p 'process.execPath').Trim()
    if ($LASTEXITCODE -ne 0) { throw 'Node.js is unavailable.' }
    if (-not (Test-Path $vite)) { throw 'Run npm install in the space folder first.' }
    if (-not (Test-Path (Join-Path $project '.env.playtest.local'))) {
        throw 'Missing .env.playtest.local. Configure the test databases before starting.'
    }
    New-Item -ItemType Directory -Path $logs -Force | Out-Null
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    if (-not $database.Count) {
        if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { throw 'Install the official SpaceTimeDB CLI first.' }
        $version = (& $cli --version | Out-String)
        if ($LASTEXITCODE -ne 0 -or $version -notmatch 'tool version 2\.18\.0;') {
            throw "SpaceTimeDB 2.18.0 is required for Space. Select it with 'spacetime version use 2.18.0'."
        }
        Start-Process -FilePath $cli -ArgumentList "start --listen-addr 127.0.0.1:3100 --data-dir `"$data`" --non-interactive" -WorkingDirectory $project -WindowStyle Hidden -RedirectStandardOutput "$logs\database-$stamp.log" -RedirectStandardError "$logs\database-$stamp.err.log" | Out-Null
    }
    Wait-Service 3100 'database' 'http://127.0.0.1:3100/v1/ping'
    if (-not $mainFrontend.Count) {
        Start-Process -FilePath $node -ArgumentList "`"$vite`" --host 127.0.0.1 --port 5180 --strictPort" -WorkingDirectory $project -WindowStyle Hidden -RedirectStandardOutput "$logs\main-frontend-$stamp.log" -RedirectStandardError "$logs\main-frontend-$stamp.err.log" | Out-Null
    }
    Wait-Service 5180 'frontend' 'http://127.0.0.1:5180/'
    if (-not $frontend.Count) {
        Start-Process -FilePath $node -ArgumentList "`"$vite`" --mode playtest --host 127.0.0.1 --port 5181 --strictPort" -WorkingDirectory $project -WindowStyle Hidden -RedirectStandardOutput "$logs\frontend-$stamp.log" -RedirectStandardError "$logs\frontend-$stamp.err.log" | Out-Null
    }
    Wait-Service 5181 'frontend' 'http://127.0.0.1:5181/'
    & (Join-Path $PSScriptRoot 'collector-services.ps1') -Action Start
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw 'Collector could not be started.' }
    & (Join-Path $PSScriptRoot 'collector-services.ps1') -Action Start -Target Test
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw 'Test storage guard could not be started.' }
    Write-Host 'Space database ready: http://127.0.0.1:3100'
    Write-Host 'Main app ready: https://space.test/evergather (http://127.0.0.1:5180/evergather)'
    Write-Host 'Test server ready: http://127.0.0.1:5181/evergather'
    Write-Host "Logs: $logs"
}

try {
    # Process inspection must work before we can safely identify existing services.
    Get-CimInstance Win32_Process -Filter "ProcessId = $PID" -ErrorAction Stop | Out-Null
    if ($Action -in @('Stop', 'Restart')) { Stop-Services }
    if ($Action -in @('Start', 'Restart')) { Start-Services }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
