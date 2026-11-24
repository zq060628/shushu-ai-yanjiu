param([switch]$Demo, [switch]$SkipSync, [switch]$Supervise, [switch]$Observe, [switch]$RequireNewInstance, [string]$RuntimeDirectory, [string]$SettingsFile)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service-control.ps1')
$startedRoles = @()
try {
    Initialize-LedgerControl $RuntimeDirectory $SettingsFile
    Set-Location -LiteralPath $ledgerRoot
    $env:PYTHONUTF8 = '1'
    $existing = @(Get-LedgerServices)
    if ($RequireNewInstance -and $existing.Count) { throw 'Existing services cannot be adopted by a new host.' }
    if ($Demo -and $existing.Count) { throw 'Stop services before creating a demo.' }
    if (-not $existing.Count) {
        if (-not $SkipSync) {
            & uv sync --frozen
            if ($LASTEXITCODE -ne 0) { throw 'Locked dependency installation failed; no services started.' }
        }
        if (-not (Test-Path -LiteralPath $ledgerPython)) { throw 'Workspace Python is unavailable.' }
    }
    $description = & $ledgerPython @(Get-LedgerArguments 'describe')
    if ($LASTEXITCODE -ne 0) { throw 'Cannot read service binding; inspect private configuration.' }
    $binding = $description | ConvertFrom-Json
    $connectHost = if ($binding.host -eq '0.0.0.0') { '127.0.0.1' } elseif ($binding.host -eq '::') { '::1' } else { $binding.host }
    $uriHost = if ($connectHost.Contains(':')) { '[' + $connectHost + ']' } else { $connectHost }
    $url = 'http://' + $uriHost + ':' + $binding.port
    if (-not @($existing | Where-Object role -eq 'api').Count) {
        if (-not (Test-LedgerBindingAvailable $binding)) {
            throw ('Configured API binding {0}:{1} is occupied or unavailable for exclusive binding. No process will be stopped.' -f $uriHost, $binding.port)
        }
    }
    if (-not $existing.Count) {
        & $ledgerPython @(Get-LedgerArguments 'init')
        if ($LASTEXITCODE -ne 0) { throw 'Migration failed; no services started.' }
        if ($Demo) {
            & $ledgerPython @(Get-LedgerArguments 'demo')
            if ($LASTEXITCODE -ne 0) { throw 'Demo initialization failed.' }
        }
    }
    foreach ($role in @('api', 'worker')) {
        if (-not @($existing | Where-Object role -eq $role).Count) {
            $startedRoles += $role
            $null = Start-LedgerService $role
        }
    }
    $healthy = $false
    for ($attempt=0; $attempt -lt 30; $attempt++) {
        try { $healthy = (Invoke-RestMethod -Uri "$url/health/ready" -TimeoutSec 3).status -eq 'ready' } catch { $healthy = $false }
        if ($healthy) { break }
        Start-Sleep -Milliseconds 300
    }
    Start-Sleep -Milliseconds 1200
    $current = @(Get-LedgerServices)
    if (-not $healthy -or -not @($current | Where-Object role -eq 'api').Count -or -not @($current | Where-Object role -eq 'worker').Count) {
        throw 'Startup failed; inspect this instance log files. Existing services are preserved.'
    }
    if ($Supervise) {
        Stop-LedgerServices @($current | Where-Object role -eq 'supervisor')
        & $ledgerPython @(Get-LedgerArguments 'supervision-enable')
        if ($LASTEXITCODE -ne 0) { throw 'Supervisor activation failed.' }
        $startedRoles += 'supervisor'
        $null = Start-LedgerService 'supervisor'
        Start-Sleep -Milliseconds 1200
        if (-not @(Get-LedgerServices | Where-Object role -eq 'supervisor').Count) {
            throw 'Supervisor did not remain running; inspect instance logs.'
        }
    }
    if ($Observe -and -not @(Get-LedgerServices | Where-Object role -eq 'observer').Count) {
        $observationPath = Join-Path $ledgerRuntime 'observation-status.json'
        $previousJournal = $null
        if (Test-Path -LiteralPath $observationPath) {
            try { $previousJournal = (Get-Content -LiteralPath $observationPath -Raw -Encoding utf8 | ConvertFrom-Json).journal } catch { }
        }
        $startedRoles += 'observer'
        $null = Start-LedgerService 'observer'
        $observationReady = $false
        for ($attempt=0; $attempt -lt 50; $attempt++) {
            if (Test-Path -LiteralPath $observationPath) {
                try {
                    $observation = Get-Content -LiteralPath $observationPath -Raw -Encoding utf8 | ConvertFrom-Json
                    $observationReady = $observation.journal -and $observation.journal -ne $previousJournal -and $observation.samples -ge 1 -and $observation.state -eq 'healthy'
                } catch { $observationReady = $false }
            }
            if ($observationReady) { break }
            Start-Sleep -Milliseconds 300
        }
        if (-not $observationReady -or -not @(Get-LedgerServices | Where-Object role -eq 'observer').Count) {
            throw 'Observer first healthy sample was not confirmed; inspect instance logs.'
        }
    }
    Write-LedgerRecord
    Write-Output "Local readiness passed: database, schema, API storage and worker heartbeat. URL: $url . External providers and research quality are not probed."
} catch {
    if ($startedRoles.Count) {
        Stop-LedgerServices @(Get-LedgerServices | Where-Object { $startedRoles -contains $_.role })
        Write-LedgerRecord
    }
    throw
} finally {
    if (Get-Variable ledgerControlLock -Scope Script -ErrorAction SilentlyContinue) { $ledgerControlLock.Dispose() }
}
