@echo off
setlocal
chcp 65001 >nul
where pwsh >nul 2>nul
if %errorlevel%==0 (
    pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\dev.ps1" %*
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\dev.ps1" %*
)
set EXIT_CODE=%errorlevel%
if not %EXIT_CODE%==0 (
    echo.
    echo [FAILED] 调试运行异常退出，退出码: %EXIT_CODE%
    pause
)
exit /b %EXIT_CODE%
