param([Parameter(Mandatory=$true)][ValidateSet('Install','Start','Status','Stop','Remove','Recover')][string]$Action,
    [string]$RuntimeDirectory,[string]$SettingsFile,[ValidateRange(0,3600)][int]$LifetimeSeconds=0,
    [ValidateRange(5,600)][int]$WaitSeconds=120)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'task-control.ps1')
$taskContext=Get-TaskContext $RuntimeDirectory $SettingsFile
$taskLock=[IO.File]::Open((Join-Path $taskContext.runtime 'service-task-control.lock'),'OpenOrCreate','ReadWrite','None')
try {
    if($Action -eq 'Install'){
        $taskInherited=@(Get-ChildItem Env: | Where-Object { $_.Name -like 'LEDGER_*' -and $_.Name -notmatch '^LEDGER_(TEST_|REQUIRE_|WINDOWS_|TRACE_)' })
        if($taskInherited.Count){throw 'Persist configuration in the instance file before using scheduled hosting; inherited LEDGER settings are not copied'}
        $null=Get-TaskBinding $taskContext
        if(Test-Path -LiteralPath $taskContext.meta){
            $taskMeta=Get-TaskMeta $taskContext
            $taskExisting=Get-OwnedTask $taskContext $taskMeta
            if($taskExisting){
                if($taskMeta.lifetime_seconds -ne $LifetimeSeconds -or (Get-TaskConfigHash $taskContext) -cne $taskMeta.configuration_sha256){throw 'Installed configuration differs; stop and remove this owned task before reinstalling'}
                @{installed=$true;already_installed=$true;task_name=$taskContext.name} | ConvertTo-Json -Compress
                exit 0
            }
            throw 'Descriptor exists but task is missing; inspect the instance before reinstalling'
        }
        if(Get-ScheduledTask -TaskName $taskContext.name -TaskPath '\' -ErrorAction SilentlyContinue){throw 'A task with this name exists without matching ownership; refusing replacement'}
        $taskOwner=[guid]::NewGuid().ToString('N')
        $taskDescription='ShushuResearch service-host-v1 '+$taskOwner+' '+$taskContext.binding
        $taskArguments=Get-TaskArguments $taskContext $taskOwner $LifetimeSeconds
        $taskAction=New-ScheduledTaskAction -Execute $taskContext.shell -Argument $taskArguments -WorkingDirectory $taskContext.root
        $taskPrincipal=New-ScheduledTaskPrincipal -UserId $taskContext.sid -LogonType Interactive -RunLevel Limited
        $taskLimit=if($LifetimeSeconds){[TimeSpan]::FromSeconds($LifetimeSeconds+60)}else{[TimeSpan]::Zero}
        $taskSettings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit $taskLimit -Hidden -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        $taskRegistered=$false
        try {
            $null=Register-ScheduledTask -TaskName $taskContext.name -TaskPath '\' -Action $taskAction -Principal $taskPrincipal -Settings $taskSettings -Description $taskDescription
            $taskRegistered=$true
            $taskXml=Export-ScheduledTask -TaskName $taskContext.name -TaskPath '\'
            $taskMeta=@{schema=1;binding=$taskContext.binding;root=$taskContext.root;instance=$taskContext.runtime;settings_file=$taskContext.settings;
                owner_sid=$taskContext.sid;owner_id=$taskOwner;task_name=$taskContext.name;description=$taskDescription;lifetime_seconds=$LifetimeSeconds;
                definition_sha256=(Get-TaskDigest $taskXml);configuration_sha256=(Get-TaskConfigHash $taskContext)}
            Write-TaskJson $taskContext.meta $taskMeta
        } catch {
            if($taskRegistered){
                $taskOrphan=Get-ScheduledTask -TaskName $taskContext.name -TaskPath '\'
                if($taskOrphan.Description -ceq $taskDescription -and $taskOrphan.Actions[0].Arguments -ceq $taskArguments){Unregister-ScheduledTask -TaskName $taskContext.name -TaskPath '\' -Confirm:$false}
            }
            throw
        }
        @{installed=$true;already_installed=$false;task_name=$taskContext.name;interactive_logon_only=$true;automatic_logon_trigger=$false} | ConvertTo-Json -Compress
    } else {
        $taskMeta=Get-TaskMeta $taskContext
        $taskExisting=Get-OwnedTask $taskContext $taskMeta
        if($Action -eq 'Status') { Get-ServiceTaskState $taskContext $taskMeta | ConvertTo-Json -Depth 6 -Compress }
        elseif($Action -eq 'Start' -or $Action -eq 'Recover'){
            if(-not $taskExisting){throw 'The registered task is missing'}
            if((Get-TaskConfigHash $taskContext) -cne $taskMeta.configuration_sha256){throw 'Configuration changed; reinstall this owned task before starting'}
            if($Action -eq 'Recover' -and $taskExisting.State -eq 'Running'){throw 'Recovery requires the original scheduled host to be stopped; inspect that host.'}
            $taskRecovery=$null
            if($Action -eq 'Recover'){
                # Acquire the same host lock without replacing the descriptor or
                # accepting manual services. Hold it through the original stop.
                $taskRecoveryLock=[IO.File]::Open((Join-Path $taskContext.runtime 'service-host.lock'),'OpenOrCreate','ReadWrite','None')
                try {
                    $taskOrphan=Get-OrphanedTaskHost $taskContext $taskMeta
                    if((Get-OwnedTask $taskContext $taskMeta).State -eq 'Running'){throw 'Original host started during inspection; recovery refused.'}
                    $taskNative=@(Get-TaskNativeServices $taskContext)
                    if(-not $taskNative.Count){throw 'No orphaned services remain; inspect and use Start.'}
                    $taskRecoveryId=[guid]::NewGuid().ToString('N')
                    $taskRecoveryPath=Join-Path $taskContext.runtime ('service-recovery-'+$taskRecoveryId+'.json')
                    $taskRecovery=@{schema=1;owner_id=$taskMeta.owner_id;previous_run_id=$taskOrphan.run_id;phase='stop_requested';
                        at=[DateTime]::UtcNow.ToString('o');stopped_verified_services=0;business_requests_replayed=$false}
                    Write-TaskJson $taskRecoveryPath $taskRecovery
                    $taskStopArgs=@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',(Join-Path $taskContext.root 'scripts/stop.ps1'),'-RequireRecordedServices','-RuntimeDirectory',$taskContext.runtime)
                    if($taskContext.settings){$taskStopArgs+=@('-SettingsFile',$taskContext.settings)}
                    $taskRecoveryLog=Join-Path $taskContext.runtime ('recovery-stop-'+$taskRecoveryId+'.log')
                    try {
                        & $taskContext.shell @taskStopArgs *> $taskRecoveryLog
                        if($LASTEXITCODE -ne 0){throw 'Recorded-service stop returned failure.'}
                    } catch {
                        # Windows PowerShell promotes native stderr to a terminating
                        # error under Stop, before LASTEXITCODE can be inspected.
                        $taskRecovery.phase='stop_failed'
                        $taskRecovery.error_type=$_.Exception.GetType().Name
                        try { $_ | Out-String | Add-Content -LiteralPath $taskRecoveryLog -Encoding utf8 } catch { }
                        Write-TaskJson $taskRecoveryPath $taskRecovery
                        throw 'Recovery stop failed; original records and private diagnostics retained. Do not start another instance.'
                    }
                    if(@(Get-TaskNativeServices $taskContext).Count){throw 'Recovery stop is incomplete; refused to start another host.'}
                    $taskRecovery.stopped_verified_services=$taskNative.Count
                    $taskRecovery.phase='services_stopped'
                    Write-TaskJson $taskRecoveryPath $taskRecovery
                } finally {$taskRecoveryLock.Dispose()}
            }
            if($taskExisting.State -eq 'Running'){
                $taskState=Get-ServiceTaskState $taskContext $taskMeta
                if(-not $taskState.ready){throw 'Task is running but not ready; inspect the existing host without starting another'}
                $taskState | ConvertTo-Json -Depth 6 -Compress
                exit 0
            }
            if(@(Get-TaskNativeServices $taskContext).Count){throw 'Manual/native services are already running; stop them through their original controller before task startup'}
            $taskStamp=[DateTime]::UtcNow
            Start-ScheduledTask -TaskName $taskContext.name -TaskPath '\'
            if($taskRecovery){$taskRecovery.phase='start_requested';Write-TaskJson $taskRecoveryPath $taskRecovery}
            $taskWatch=[Diagnostics.Stopwatch]::StartNew()
            do {
                $taskObservedHost=Get-CurrentTaskHost $taskContext $taskMeta
                if(-not $taskObservedHost -or $taskObservedHost.state -ne 'ready'){
                    if($taskObservedHost -and $taskObservedHost.state -eq 'failed'){throw 'Registered host failed; private diagnostics and original task retained'}
                    Start-Sleep -Milliseconds 300
                    continue
                }
                $taskState=Get-ServiceTaskState $taskContext $taskMeta
                if($taskState.ready -and [DateTime]::Parse($taskState.host.at).ToUniversalTime() -ge $taskStamp){
                    if($taskRecovery){
                        $taskRecovery.phase='ready';Write-TaskJson $taskRecoveryPath $taskRecovery
                        $taskState | Add-Member -NotePropertyName orphan_recovery -NotePropertyValue $taskRecovery
                    }
                    $taskState | ConvertTo-Json -Depth 6 -Compress;exit 0
                }
                if($taskState.host -and $taskState.host.state -eq 'failed'){throw 'Registered host failed; private diagnostics and original task retained'}
                Start-Sleep -Milliseconds 300
            } while($taskWatch.Elapsed.TotalSeconds -lt $WaitSeconds)
            throw 'Task startup observation timed out; inspect the same task, do not create another'
        } elseif($Action -eq 'Stop'){
            if(-not $taskExisting -or $taskExisting.State -ne 'Running'){
                @{running=$false;native_processes=@(Get-TaskNativeServices $taskContext).Count;manual_services_not_stopped=$true} | ConvertTo-Json -Compress
                exit 0
            }
            $taskHost=Get-CurrentTaskHost $taskContext $taskMeta
            if(-not $taskHost){throw 'Running task host identity is not confirmed; refused a forced stop'}
            Write-TaskJson $taskContext.stop @{owner_id=$taskMeta.owner_id;run_id=$taskHost.run_id;at=[DateTime]::UtcNow.ToString('o')}
            $taskWatch=[Diagnostics.Stopwatch]::StartNew()
            do {
                $taskCurrent=Get-OwnedTask $taskContext $taskMeta
                if($taskCurrent.State -ne 'Running' -and -not @(Get-TaskNativeServices $taskContext).Count){@{stopped=$true;native_processes=0;business_requests_replayed=$false} | ConvertTo-Json -Compress;exit 0}
                Start-Sleep -Milliseconds 300
            } while($taskWatch.Elapsed.TotalSeconds -lt $WaitSeconds)
            throw 'Stop observation timed out; inspect this original host before any further action'
        } elseif($Action -eq 'Remove'){
            if($taskExisting -and $taskExisting.State -eq 'Running'){throw 'Stop the owned task before removing its definition'}
            if($taskExisting){Unregister-ScheduledTask -TaskName $taskContext.name -TaskPath '\' -Confirm:$false}
            $taskArchive=$taskContext.meta+'.removed-'+[guid]::NewGuid().ToString('N')+'.json'
            Move-Item -LiteralPath $taskContext.meta -Destination $taskArchive
            @{removed=$true;native_services_not_stopped=$true} | ConvertTo-Json -Compress
        }
    }
} finally { $taskLock.Dispose() }
