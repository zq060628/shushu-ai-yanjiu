param([string]$RuntimeDirectory, [string]$SettingsFile, [Parameter(Mandatory=$true)][string]$Generation)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service-control.ps1')
try {
    Initialize-LedgerControl $RuntimeDirectory $SettingsFile
    $controlPath = Join-Path $ledgerRuntime 'supervision-control.json'
    $control = Get-Content -LiteralPath $controlPath -Raw -Encoding utf8 | ConvertFrom-Json
    if (-not $control.enabled -or $control.generation -cne $Generation) { exit 0 }
    function Save-Observation([string]$status, $missingRoles) {
        $value = @{ observed_at=[DateTime]::UtcNow.ToString('o'); generation=$Generation; status=$status; missing=@($missingRoles); attempts=$control.attempts }
        $tmp = Join-Path $ledgerRuntime ('supervision-' + [guid]::NewGuid().ToString('N') + '.tmp')
        $value | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $tmp -Encoding utf8
        Move-Item -LiteralPath $tmp -Destination (Join-Path $ledgerRuntime 'supervision-status.json') -Force
    }
    if ($control.blocked) { Save-Observation 'blocked_manual_restart_required' @(); exit 0 }
    $fingerprint = & $ledgerPython @(Get-LedgerArguments 'supervision-signature')
    if ($LASTEXITCODE -ne 0 -or $fingerprint -cne $control.signature) {
        Save-Observation 'code_or_configuration_changed' @(); exit 0
    }
    $services = @(Get-LedgerServices)
    $missing = @(@('api','worker') | Where-Object { $role = $_; -not @($services | Where-Object role -eq $role).Count })
    if (-not $missing.Count) { Save-Observation 'processes_present' @(); exit 0 }
    # Retry the missing process, not its business request. No migration, dependency sync or killing.
    if ($control.attempts -ge 3) {
        $control.blocked = $true
        Write-LedgerSupervisionControl $control
        Save-Observation 'blocked_manual_restart_required' $missing; exit 0
    }
    $control.attempts++
    Write-LedgerSupervisionControl $control
    $null = & $ledgerPython @(Get-LedgerArguments 'check-schema')
    if ($LASTEXITCODE -ne 0) { Save-Observation 'schema_check_failed' $missing; exit 0 }
    if ($missing -contains 'api') {
        $description = & $ledgerPython @(Get-LedgerArguments 'describe')
        if ($LASTEXITCODE -ne 0) { Save-Observation 'binding_check_failed' $missing; exit 0 }
        $binding = $description | ConvertFrom-Json
        if (-not (Test-LedgerBindingAvailable $binding)) {
            Save-Observation 'unmanaged_port_occupied' $missing; exit 0
        }
    }
    foreach ($role in $missing) { $null = Start-LedgerService $role }
    Write-LedgerRecord
    Save-Observation 'restart_requested' $missing
} catch {
    # A concurrent start/stop may own the lock. Do not bypass it or infer process death.
    Write-Output 'Supervision observation unavailable; no forced recovery.'
    exit 1
} finally {
    if (Get-Variable ledgerControlLock -Scope Script -ErrorAction SilentlyContinue) { $ledgerControlLock.Dispose() }
}
