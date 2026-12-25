@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
echo 正在打开鼠鼠爱研究，请稍候…
if not exist ".venv\Scripts\python.exe" (
    echo 正在安装项目依赖，请确保已安装 uv。
    uv sync --frozen --no-dev
    if errorlevel 1 goto failed
)
if not exist ".runtime\service-task.json" (
    echo 正在为当前用户安装本机服务任务…
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\service-task.ps1 -Action Install
    if errorlevel 1 goto failed
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ^
    "$ErrorActionPreference = 'Stop';" ^
    ". .\scripts\task-control.ps1;" ^
    "$status = & .\scripts\service-task.ps1 -Action Start | ConvertFrom-Json;" ^
    "if (-not $status.ready) { throw 'Service is not ready.' };" ^
    "$binding = Get-TaskBinding (Get-TaskContext);" ^
    "$url = [UriBuilder]::new('http', $binding.host, $binding.port).Uri.AbsoluteUri;" ^
    "Write-Host $url; Start-Process -FilePath $url"
if errorlevel 1 goto failed
popd
exit /b 0

:failed
echo 工作台未能打开，请查看上方报错。自定义实例请按 README 使用原配置启动。
popd
pause
exit /b 1
