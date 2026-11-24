param([string]$RuntimeDirectory, [string]$SettingsFile, [switch]$RequireRecordedServices)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service-control.ps1')
try {
    Initialize-LedgerControl $RuntimeDirectory $SettingsFile
    if ($RequireRecordedServices) { $null = Assert-LedgerRecordedServices }
    $controlPath = Join-Path $ledgerRuntime 'supervision-control.json'
    if (Test-Path -LiteralPath $controlPath) {
        $control = Get-Content -LiteralPath $controlPath -Raw -Encoding utf8 | ConvertFrom-Json
        $control.enabled = $false
        Write-LedgerSupervisionControl $control
    }
    Stop-LedgerServices @(Get-LedgerServices | Where-Object role -eq 'supervisor')
    Stop-LedgerServices @(Get-LedgerServices | Where-Object role -eq 'observer')
    Stop-LedgerServices @(Get-LedgerServices)
    Write-LedgerRecord
    if (@(Get-LedgerServices).Count) { throw 'Managed service still running; record retained.' }
    Write-Output 'Managed services stopped. Interrupted work is preserved for explicit recovery; unknown model calls are not replayed.'
} finally {
    if (Get-Variable ledgerControlLock -Scope Script -ErrorAction SilentlyContinue) { $ledgerControlLock.Dispose() }
}
