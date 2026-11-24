# Local operator helpers. No task registration or service mutation on dot-source.
Set-StrictMode -Version Latest

function Get-TaskDigest([string]$value) {
    $hash=[Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($value)))).Replace('-','').ToLowerInvariant() }
    finally { $hash.Dispose() }
}
function Write-TaskJson([string]$path,$value) {
    $temporary=$path+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
    try {
        [IO.File]::WriteAllText($temporary,($value | ConvertTo-Json -Depth 8),[Text.UTF8Encoding]::new($false))
        $writeWatch=[Diagnostics.Stopwatch]::StartNew()
        while($true){
            try {
                if([IO.File]::Exists($path)){[IO.File]::Replace($temporary,$path,[System.Management.Automation.Language.NullString]::Value)}
                else{[IO.File]::Move($temporary,$path)}
                return
            } catch [IO.IOException] {
                $code=$_.Exception.GetBaseException().HResult -band 0xffff
                if($code -notin @(2,32,33,80,183) -or $writeWatch.ElapsedMilliseconds -ge 1000){throw}
                Start-Sleep -Milliseconds 50
            }
        }
    } finally {
        if([IO.File]::Exists($temporary)){Remove-Item -LiteralPath $temporary -ErrorAction SilentlyContinue}
    }
}
function Read-TaskJson([string]$path) {
    $stream=[IO.File]::Open($path,'Open','Read',([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    $reader=$null
    try {
        $reader=[IO.StreamReader]::new($stream,[Text.UTF8Encoding]::new($false,$true),$true)
        # Identity fields must keep their original JSON string representation.
        # Core 7.5+ can disable automatic date conversion; Windows 5.1 already
        # preserves these strings. Older Core editions cannot guarantee this.
        $jsonText=$reader.ReadToEnd()
        $jsonCommand=Get-Command ConvertFrom-Json -CommandType Cmdlet
        if($jsonCommand.Parameters.ContainsKey('DateKind')){
            return ($jsonText | ConvertFrom-Json -DateKind String)
        }
        if($PSVersionTable.PSEdition -eq 'Core'){
            throw [PlatformNotSupportedException]::new('Service control requires Windows PowerShell 5.1 or PowerShell 7.5+ to preserve JSON identity strings.')
        }
        return ($jsonText | ConvertFrom-Json)
    } finally {
        if($reader){$reader.Dispose()}else{$stream.Dispose()}
    }
}
function Get-TaskContext([string]$runtimeDirectory,[string]$settingsFile) {
    $root=[IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
    $runtime=if($runtimeDirectory){[IO.Path]::GetFullPath($runtimeDirectory)}else{Join-Path $root '.runtime'}
    if($runtime.TrimEnd('\') -eq ([IO.Path]::GetPathRoot($runtime)).TrimEnd('\')){throw 'A drive root cannot be a service instance'}
    $settings=if($settingsFile){(Resolve-Path -LiteralPath $settingsFile).Path}else{''}
    if(($root+$runtime+$settings) -match '["\r\n]'){throw 'Unsupported path characters'}
    New-Item -ItemType Directory -Path $runtime -Force | Out-Null
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $key=Get-TaskDigest ($root.ToLowerInvariant()+"`n"+$runtime.ToLowerInvariant()+"`n"+$settings.ToLowerInvariant()+"`n"+$sid)
    return [pscustomobject]@{root=$root;runtime=$runtime;settings=$settings;sid=$sid;name=('ShushuResearch-'+$key.Substring(0,20));binding=$key;
        meta=(Join-Path $runtime 'service-task.json');status=(Join-Path $runtime 'service-host-status.json');stop=(Join-Path $runtime 'service-host-stop.json');
        python=(Join-Path $root '.venv/Scripts/python.exe');shell=(Get-Command powershell.exe).Source;host_script=(Join-Path $root 'scripts/service-host.ps1')}
}
function Get-TaskConfigHash($context) {
    $file=if($context.settings){$context.settings}else{Join-Path $context.root '.env'}
    if(Test-Path -LiteralPath $file){
        $digest=[Security.Cryptography.SHA256]::Create()
        $stream=[IO.File]::OpenRead($file)
        try {return ([BitConverter]::ToString($digest.ComputeHash($stream))).Replace('-','').ToLowerInvariant()}
        finally {$stream.Dispose();$digest.Dispose()}
    }
    return Get-TaskDigest 'no-private-file'
}
function Get-TaskMeta($context) {
    if(-not (Test-Path -LiteralPath $context.meta)){throw 'Task is not installed for this instance'}
    $meta=Read-TaskJson $context.meta
    if($meta.schema -ne 1 -or $meta.binding -cne $context.binding -or $meta.root -cne $context.root -or $meta.instance -cne $context.runtime -or $meta.settings_file -cne $context.settings -or $meta.owner_sid -cne $context.sid -or $meta.task_name -cne $context.name){throw 'Task descriptor/instance ownership mismatch'}
    return $meta
}
function Get-OwnedTask($context,$meta) {
    $task=Get-ScheduledTask -TaskName $context.name -TaskPath '\' -ErrorAction SilentlyContinue
    if(-not $task){return $null}
    $xml=Export-ScheduledTask -TaskName $context.name -TaskPath '\'
    if($task.Description -cne $meta.description -or (Get-TaskDigest $xml) -cne $meta.definition_sha256){throw 'Task definition changed; refusing to operate on an unverified task'}
    return $task
}
function Get-TaskNativeServices($context) {
    . (Join-Path $context.root 'scripts/service-control.ps1')
    Initialize-LedgerControl $context.runtime $context.settings
    try { return @(Get-LedgerServices) } finally { $ledgerControlLock.Dispose() }
}
function Get-TaskBinding($context) {
    $args=@('-X','utf8',(Join-Path $context.root 'scripts/managed_service.py'),'--instance',$context.runtime,'--role','describe')
    if($context.settings){$args+=@('--settings-file',$context.settings)}
    $body=& $context.python @args
    if($LASTEXITCODE -ne 0){throw 'Cannot inspect instance binding; private configuration unchanged'}
    $binding=$body | ConvertFrom-Json
    $address=$null
    $local=([string]$binding.host -ieq 'localhost') -or ([Net.IPAddress]::TryParse([string]$binding.host,[ref]$address) -and [Net.IPAddress]::IsLoopback($address))
    if(-not $local){throw 'The local interactive task requires a loopback binding; use a secured deployment for remote access'}
    return $binding
}
function Get-TaskReady($context) {
    $binding=Get-TaskBinding $context
    $url=[UriBuilder]::new('http',[string]$binding.host,[int]$binding.port).Uri.AbsoluteUri.TrimEnd('/')+'/health/ready'
    try { return (Invoke-RestMethod -Uri $url -TimeoutSec 3).status -eq 'ready' } catch { return $false }
}
function Get-CurrentTaskHost($context,$meta) {
    # File.Replace can make a pathname briefly unavailable on Windows. Read
    # directly: a prior existence check adds a second race and proves nothing.
    # Retry only transient missing/sharing/lock errors, never identity mismatch.
    $readWatch=[Diagnostics.Stopwatch]::StartNew()
    while($true){
        try {$hostState=Read-TaskJson $context.status;break}
        catch [IO.IOException] {
            $code=$_.Exception.GetBaseException().HResult -band 0xffff
            if($code -notin @(2,32,33) -or $readWatch.ElapsedMilliseconds -ge 250){return $null}
            Start-Sleep -Milliseconds 20
        }
    }
    if($hostState.owner_id -cne $meta.owner_id -or $hostState.binding -cne $context.binding){return $null}
    $process=Get-Process -Id $hostState.pid -ErrorAction SilentlyContinue
    if(-not $process){return $null}
    try {
        if($process.HasExited -or $process.StartTime.ToUniversalTime().ToString('o') -cne $hostState.created){return $null}
    } finally {$process.Dispose()}
    return $hostState
}
function Get-ServiceTaskState($context,$meta) {
    $task=Get-OwnedTask $context $meta
    $hostState=Get-CurrentTaskHost $context $meta
    $running=[bool]($task -and $task.State -eq 'Running')
    # Startup owns the existing instance lock. Observe its host record until it
    # declares ready rather than making a competing native enumeration fail.
    $inspectionPending=$running -and (-not $hostState -or $hostState.state -ne 'ready')
    $nativeCount=if($inspectionPending){$null}else{@(Get-TaskNativeServices $context).Count}
    $configurationCurrent=(Get-TaskConfigHash $context) -ceq $meta.configuration_sha256
    $hostFresh=$hostState -and ([DateTime]::UtcNow-[DateTime]::Parse($hostState.at).ToUniversalTime()).TotalSeconds -lt 20
    $ready=$running -and $hostState -and $hostFresh -and $configurationCurrent -and $hostState.state -eq 'ready' -and $nativeCount -eq 8
    if($ready){$ready=Get-TaskReady $context}
    $lifecycle=if($ready){'ready'}elseif(-not $running -and $nativeCount -gt 0){'orphaned_services'}elseif($running){'starting_or_unverified'}else{'stopped'}
    return [pscustomobject]@{task_name=$context.name;registered=[bool]$task;running=$running;ready=[bool]$ready;
        lifecycle_status=$lifecycle;recovery_action=if($lifecycle -eq 'orphaned_services'){'InspectThenRecover'}else{$null};
        native_processes=$nativeCount;native_inspection=if($inspectionPending){'pending_host_ready'}else{'confirmed'};host=if($hostState){$hostState}else{$null};
        interactive_logon_only=$true;automatic_logon_trigger=$false;configuration_current=$configurationCurrent}
}

function Get-OrphanedTaskHost($context,$meta) {
    # Do not turn a transient read failure, stale heartbeat or PID reuse into
    # permission to stop services. Caller also holds the original host lock.
    $hostRecord=Read-TaskJson $context.status
    $runGuid=[guid]::Empty
    if($hostRecord.schema -ne 1 -or $hostRecord.owner_id -cne $meta.owner_id -or $hostRecord.binding -cne $context.binding -or
        [int]$hostRecord.pid -le 0 -or -not [guid]::TryParse([string]$hostRecord.run_id,[ref]$runGuid) -or $runGuid -eq [guid]::Empty){
        throw 'Recovery host record ownership is invalid; no service was stopped.'
    }
    $null=[DateTime]::Parse([string]$hostRecord.created)
    $process=Get-Process -Id $hostRecord.pid -ErrorAction SilentlyContinue
    if($process){
        try { if(-not $process.HasExited){throw 'Recovery refused while the recorded host PID is alive; inspect the original host.'} }
        finally {$process.Dispose()}
    }
    return $hostRecord
}
function Get-TaskArguments($context,[string]$owner,[int]$lifetime) {
    $quote={param($value) '"'+([string]$value).TrimEnd('\')+'"'}
    $parts=@('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File',(& $quote $context.host_script),'-RuntimeDirectory',(& $quote $context.runtime),'-OwnerId',$owner,'-LifetimeSeconds',[string]$lifetime)
    if($context.settings){$parts+=@('-SettingsFile',(& $quote $context.settings))}
    return $parts -join ' '
}
