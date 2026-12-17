@echo off
setlocal
chcp 65001 >nul
where pwsh >nul 2>nul
if %errorlevel%==0 (
    pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\make-installer.ps1" %*
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\make-installer.ps1" %*
)
set EXIT_CODE=%errorlevel%
echo.
if not %EXIT_CODE%==0 (
    echo [FAILED] 安装包制作失败，退出码: %EXIT_CODE%
)
pause
exit /b %EXIT_CODE%
