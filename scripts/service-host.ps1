param([Parameter(Mandatory=$true)][string]$RuntimeDirectory,[string]$SettingsFile,
    [Parameter(Mandatory=$true)][string]$OwnerId,[ValidateRange(0,3600)][int]$LifetimeSeconds=0)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
. (Join-Path $PSScriptRoot 'task-control.ps1')
$taskContext=Get-TaskContext $RuntimeDirectory $SettingsFile
$taskMeta=Get-TaskMeta $taskContext
if($taskMeta.owner_id -cne $OwnerId -or $taskMeta.lifetime_seconds -ne $LifetimeSeconds){throw 'Host arguments do not match the installed descriptor'}
$taskDefinition=Get-OwnedTask $taskContext $taskMeta
if(-not $taskDefinition -or $taskDefinition.State -ne 'Running'){throw 'Host must be started by its registered task'}
if((Get-TaskConfigHash $taskContext) -cne $taskMeta.configuration_sha256){throw 'Configuration changed; reinstall while services are stopped'}
$taskHostLock=[IO.File]::Open((Join-Path $taskContext.runtime 'service-host.lock'),'OpenOrCreate','ReadWrite','None')
$taskRun=[guid]::NewGuid().ToString('N')
$taskProcess=Get-Process -Id $PID
$taskCreated=$taskProcess.StartTime.ToUniversalTime().ToString('o');$taskProcess.Dispose()
$taskStarted=$false;$taskExit=0;$taskFailureType=''
$taskClock=[Diagnostics.Stopwatch]::StartNew()
$taskEventName='service-host-events-'+$taskRun+'.jsonl'
$taskEventPath=Join-Path $taskContext.runtime $taskEventName
$script:taskStatusWriteErrors=0
$script:taskLastStatusError=''
$taskLastStopError=''

function Write-HostEvent([string]$eventName,[string]$errorType='',[int]$errorCode=0) {
    try {
        if([IO.File]::Exists($taskEventPath) -and [IO.FileInfo]::new($taskEventPath).Length -ge 1048576){return}
        $entry=@{schema=1;event=$eventName;owner_id=$OwnerId;run_id=$taskRun;at=[DateTime]::UtcNow.ToString('o');
            error_type=$errorType;error_hresult=$errorCode}
        [IO.File]::AppendAllText($taskEventPath,(($entry | ConvertTo-Json -Compress)+[Environment]::NewLine),[Text.UTF8Encoding]::new($false))
    } catch { }
}
function Write-HostState([string]$state,[string]$errorType='') {
    try {
        Write-TaskJson $taskContext.status @{schema=1;owner_id=$OwnerId;binding=$taskContext.binding;run_id=$taskRun;pid=[int]$PID;created=$taskCreated;
            state=$state;error_type=$errorType;at=[DateTime]::UtcNow.ToString('o');lifetime_seconds=$LifetimeSeconds;
            diagnostic_log=$taskEventName;status_write_errors=$script:taskStatusWriteErrors}
        if($script:taskLastStatusError){Write-HostEvent 'status_write_recovered';$script:taskLastStatusError=''}
    } catch {
        $cause=$_.Exception.GetBaseException()
        if($cause -isnot [IO.IOException] -and $cause -isnot [UnauthorizedAccessException]){throw}
        $script:taskStatusWriteErrors++
        if(-not $script:taskLastStatusError){Write-HostEvent 'status_write_failed' $cause.GetType().Name $cause.HResult}
        $script:taskLastStatusError=$cause.GetType().Name
    }
}
try {
    foreach($taskEnv in @(Get-ChildItem Env: | Where-Object Name -like 'LEDGER_*')){Remove-Item -LiteralPath ('Env:'+ $taskEnv.Name)}
    Write-HostEvent 'starting'
    Write-HostState 'starting'
    $taskArgs=@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',(Join-Path $taskContext.root 'scripts/start.ps1'),'-SkipSync','-Supervise','-Observe','-RequireNewInstance','-RuntimeDirectory',$taskContext.runtime)
    if($taskContext.settings){$taskArgs+=@('-SettingsFile',$taskContext.settings)}
    & $taskContext.shell @taskArgs *> (Join-Path $taskContext.runtime ('task-start-'+$taskRun+'.log'))
    if($LASTEXITCODE -ne 0){throw 'Task instance startup failed; existing/manual services were not adopted'}
    $taskStarted=$true
    Write-HostEvent 'ready'
    Write-HostState 'ready'
    while($LifetimeSeconds -eq 0 -or $taskClock.Elapsed.TotalSeconds -lt $LifetimeSeconds){
        if(Test-Path -LiteralPath $taskContext.stop){
            try {
                $taskStop=Read-TaskJson $taskContext.stop
                if($taskStop -and $taskStop.PSObject.Properties['owner_id'] -and $taskStop.PSObject.Properties['run_id'] -and
                    $taskStop.owner_id -ceq $OwnerId -and $taskStop.run_id -ceq $taskRun){Write-HostEvent 'stop_requested';break}
                $taskLastStopError=''
            } catch {
                $cause=$_.Exception.GetBaseException()
                if($taskLastStopError -cne $cause.GetType().Name){Write-HostEvent 'stop_marker_ignored' $cause.GetType().Name $cause.HResult}
                $taskLastStopError=$cause.GetType().Name
            }
        }
        Write-HostState 'ready'
        Start-Sleep -Milliseconds 500
    }
} catch {
    $taskExit=1
    $cause=$_.Exception.GetBaseException()
    $taskFailureType=$cause.GetType().Name
    Write-HostEvent 'lifecycle_failed' $taskFailureType $cause.HResult
    Write-HostState 'failed' $taskFailureType
} finally {
    try {
        if($taskStarted){
            # A reporting defect must not skip cleanup of owned native services.
            try {Write-HostState 'stopping'} catch {
                $taskExit=1
                $cause=$_.Exception.GetBaseException()
                $taskFailureType=$cause.GetType().Name
                Write-HostEvent 'status_write_failed' $taskFailureType $cause.HResult
            }
            $taskArgs=@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',(Join-Path $taskContext.root 'scripts/stop.ps1'),'-RuntimeDirectory',$taskContext.runtime)
            if($taskContext.settings){$taskArgs+=@('-SettingsFile',$taskContext.settings)}
            & $taskContext.shell @taskArgs *> (Join-Path $taskContext.runtime ('task-stop-'+$taskRun+'.log'))
            if($LASTEXITCODE -ne 0){$taskExit=1;$taskFailureType='InstanceStopFailed';Write-HostEvent 'stop_failed' $taskFailureType}
        }
    } catch {
        $taskExit=1
        $cause=$_.Exception.GetBaseException()
        $taskFailureType='InstanceStopFailed'
        Write-HostEvent 'stop_failed' $cause.GetType().Name $cause.HResult
    } finally {
        try {
            if($taskStarted){
                if($taskExit -eq 0){Write-HostState 'stopped';Write-HostEvent 'stopped'}
                else{Write-HostState 'failed' $taskFailureType}
            }
        } finally {$taskHostLock.Dispose()}
    }
}
exit $taskExit
