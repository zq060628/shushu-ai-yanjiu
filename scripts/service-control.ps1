# Shared Windows process identity. Dot-source only; no broad interpreter cleanup.
Set-StrictMode -Version Latest

function Initialize-LedgerControl([string]$runtimeDirectory, [string]$settingsFile) {
    $script:ledgerRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
    $script:ledgerPython = Join-Path $ledgerRoot '.venv/Scripts/python.exe'
    $script:ledgerEntry = Join-Path $ledgerRoot 'scripts/managed_service.py'
    $script:ledgerRuntime = if ($runtimeDirectory) { [IO.Path]::GetFullPath($runtimeDirectory) } else { Join-Path $ledgerRoot '.runtime' }
    $script:ledgerSettings = if ($settingsFile) { (Resolve-Path -LiteralPath $settingsFile).Path } else { '' }
    $script:ledgerRecordPath = Join-Path $ledgerRuntime 'processes.json'
    New-Item -ItemType Directory -Force -Path $ledgerRuntime | Out-Null
    $lockWait = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        try {
            $script:ledgerControlLock = [IO.File]::Open((Join-Path $ledgerRuntime 'service-control.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
            break
        } catch {
            $cause = $_.Exception.GetBaseException()
            if ($cause -isnot [IO.IOException] -or ($cause.HResult -band 0xffff) -notin @(32,33) -or $lockWait.Elapsed.TotalSeconds -ge 15) { throw }
            Start-Sleep -Milliseconds 200
        }
    }
    if (-not ('LedgerCommandLine' -as [type])) {
        Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class LedgerCommandLine {
    [DllImport("shell32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern IntPtr CommandLineToArgvW(string command, out int count);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
    public static string[] Split(string command) {
        int count; IntPtr memory = CommandLineToArgvW(command, out count);
        if (memory == IntPtr.Zero) throw new InvalidOperationException("Cannot parse command line");
        try {
            string[] args = new string[count];
            for (int i=0; i<count; i++) args[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(memory, i*IntPtr.Size));
            return args;
        } finally { LocalFree(memory); }
    }
}
'@
    }
    if (Test-Path -LiteralPath $ledgerRecordPath) {
        $record = Get-Content -LiteralPath $ledgerRecordPath -Raw -Encoding utf8 | ConvertFrom-Json
        if (-not $record.PSObject.Properties['schema'] -or $record.schema -ne 2) {
            throw 'Legacy process record: inspect the old CLI processes before adopting this instance. No process was stopped.'
        }
        if ($record.root -ne $ledgerRoot -or $record.instance -ne $ledgerRuntime -or $record.settings_file -ne $ledgerSettings) {
            throw 'Instance record/configuration mismatch. Use the original RuntimeDirectory and SettingsFile.'
        }
    }
}

function Get-LedgerArguments([string]$role) {
    $items = @('-X', 'utf8', $ledgerEntry, '--instance', $ledgerRuntime)
    if ($ledgerSettings) { $items += @('--settings-file', $ledgerSettings) }
    return $items + @('--role', $role)
}

function Test-LedgerBindingAvailable($binding) {
    # A failed connect only excludes a listener. An unrelated non-listening
    # socket can still reserve this address/port. Never force SO_REUSEADDR.
    $address = $null
    $addresses = @(if ([Net.IPAddress]::TryParse([string]$binding.host, [ref]$address)) {
        $address
    } else {
        [Net.Dns]::GetHostAddresses([string]$binding.host) | Sort-Object -Property AddressFamily, IPAddressToString -Unique
    })
    if (-not $addresses.Count) { throw 'Configured API host did not resolve to a bindable address.' }
    $probes = [Collections.Generic.List[Net.Sockets.Socket]]::new()
    try {
        foreach ($item in $addresses) {
            $probe = [Net.Sockets.Socket]::new($item.AddressFamily, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Tcp)
            $probes.Add($probe)
            $probe.ExclusiveAddressUse = $true
            if ($item.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetworkV6) { $probe.DualMode = $false }
            try {
                $probe.Bind([Net.IPEndPoint]::new($item, [int]$binding.port))
            } catch [Net.Sockets.SocketException] {
                if ($_.Exception.SocketErrorCode -in @([Net.Sockets.SocketError]::AddressAlreadyInUse, [Net.Sockets.SocketError]::AccessDenied)) { return $false }
                throw
            }
        }
        return $true
    } finally {
        foreach ($probe in $probes) { $probe.Dispose() }
    }
}

function Test-LedgerIdentity($process, [string]$role) {
    if (-not $process -or -not $process.CommandLine -or -not $process.ExecutablePath) { return $false }
    $parts = [LedgerCommandLine]::Split($process.CommandLine)
    $expected = @(Get-LedgerArguments $role)
    if ($parts.Length -ne $expected.Length + 1) { return $false }
    for ($i=0; $i -lt $expected.Length; $i++) {
        if ($parts[$i+1] -cne $expected[$i]) { return $false }
    }
    return ([IO.Path]::GetFileName($process.ExecutablePath) -ieq 'python.exe')
}

function Get-LedgerServices {
    $all = @(Get-CimInstance Win32_Process -Filter "Name='python.exe'")
    $result = @()
    foreach ($process in $all) {
        foreach ($role in @('api', 'worker', 'supervisor', 'observer')) {
            if (Test-LedgerIdentity $process $role) {
                $result += [pscustomobject]@{ role=$role; pid=[int]$process.ProcessId; parent=[int]$process.ParentProcessId; created=$process.CreationDate.ToUniversalTime().ToString('o') }
            }
        }
    }
    return $result
}

function Write-LedgerRecord {
    $record = @{ schema=2; root=$ledgerRoot; instance=$ledgerRuntime; settings_file=$ledgerSettings; services=@(Get-LedgerServices) }
    $temporary = Join-Path $ledgerRuntime ('processes-' + [guid]::NewGuid().ToString('N') + '.tmp')
    $record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $temporary -Encoding utf8
    Move-Item -LiteralPath $temporary -Destination $ledgerRecordPath -Force
}

function Assert-LedgerRecordedServices {
    # Caller holds service-control.lock. Every live service must still have its
    # exact role, PID, parent and creation time in this instance's original record.
    $record = Get-Content -LiteralPath $ledgerRecordPath -Raw -Encoding utf8 | ConvertFrom-Json
    if ($record.schema -ne 2 -or $record.root -cne $ledgerRoot -or $record.instance -cne $ledgerRuntime -or $record.settings_file -cne $ledgerSettings) {
        throw 'Recovery process record binding mismatch; no service was stopped.'
    }
    $saved = @{}
    foreach ($row in @($record.services)) {
        if ($row.role -notin @('api','worker','supervisor','observer') -or [int]$row.pid -le 0 -or $saved.ContainsKey([string]$row.pid)) {
            throw 'Recovery process record is invalid; no service was stopped.'
        }
        $saved[[string]$row.pid] = $row
    }
    $current = @(Get-LedgerServices)
    if (-not $current.Count) { throw 'No orphaned services remain; use Start after inspecting this instance.' }
    foreach ($row in $current) {
        $known = $saved[[string]$row.pid]
        if (-not $known -or $known.role -cne $row.role -or $known.created -cne $row.created -or [int]$known.parent -ne [int]$row.parent) {
            throw 'Recovery live process identity differs from the saved record; no service was stopped.'
        }
    }
    return $current.Count
}

function Write-LedgerSupervisionControl($control) {
    $temporary = Join-Path $ledgerRuntime ('supervision-control-' + [guid]::NewGuid().ToString('N') + '.tmp')
    $control | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $temporary -Encoding utf8
    Move-Item -LiteralPath $temporary -Destination (Join-Path $ledgerRuntime 'supervision-control.json') -Force
}

function Stop-LedgerServices($services) {
    $ids = @($services | ForEach-Object { $_.pid })
    foreach ($saved in @($services | Sort-Object @{Expression={ if ($ids -contains $_.parent) { 0 } else { 1 } }})) {
        $handle = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
        if (-not $handle) { continue }
        try {
            if ($handle.HasExited) { continue }
            try { $null = $handle.Handle } catch {
                if ($handle.HasExited) { continue }
                throw
            }
            # Keep the verified native handle through Kill; CIM can retain incomplete
            # metadata while a parent launcher exits after its child was stopped.
            $process = Get-CimInstance Win32_Process -Filter "ProcessId=$($saved.pid)"
            if ($handle.HasExited) { continue }
            if ((-not (Test-LedgerIdentity $process $saved.role)) -or $process.CreationDate.ToUniversalTime().ToString('o') -cne $saved.created) {
                throw 'Process identity changed; refused to stop it.'
            }
            if ([math]::Abs(($handle.StartTime.ToUniversalTime() - $process.CreationDate.ToUniversalTime()).TotalMilliseconds) -gt 1) {
                throw 'Process handle creation time mismatch.'
            }
            if ($handle.HasExited) { continue }
            try { $handle.Kill() } catch {
                if (-not $handle.HasExited) { throw }
            }
            if (-not $handle.WaitForExit(5000)) { throw 'Managed process did not stop.' }
        } finally { $handle.Dispose() }
    }
}

function Start-LedgerService([string]$role) {
    # Python explicitly closes inherited handles; redirected PowerShell pipes must
    # not stay open until the long-running service exits.
    $launched = & $ledgerPython @(Get-LedgerArguments $role) --launch
    if ($LASTEXITCODE -ne 0) { throw 'Background service launch failed.' }
    return $launched
}
