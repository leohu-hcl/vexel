param(
    [switch]$FrontendOnly,
    [string]$RustLog = "info,artvault_core=debug,artvault_desktop=debug"
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $RepoRoot

# Ensure Cargo & Node are available in PATH
$env:PATH = "$env:USERPROFILE\.cargo\bin;C:\Program Files\nodejs;$env:PATH"
$env:RUST_LOG = $RustLog
$env:RUST_BACKTRACE = "1"

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  ArtVault Debug / Dev Runner" -ForegroundColor Cyan
Write-Host "  Repo: $RepoRoot" -ForegroundColor DarkGray
Write-Host "  RUST_LOG: $env:RUST_LOG" -ForegroundColor DarkGray
Write-Host "============================================================" -ForegroundColor Cyan

foreach ($cmd in @("cargo", "rustc", "node", "npm")) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        Write-Error "未找到必需工具 '$cmd'，请确认已安装 Rust / Node.js 并配置 PATH。"
    }
}

if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
    Write-Host "[deps] 正在安装根目录依赖..." -ForegroundColor Cyan
    npm install
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
if (-not (Test-Path (Join-Path $RepoRoot "frontend\node_modules"))) {
    Write-Host "[deps] 正在安装前端依赖..." -ForegroundColor Cyan
    npm --prefix frontend install
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if ($FrontendOnly) {
    Write-Host "启动纯前端 Vite 热更新开发服务器 (http://localhost:1420)..." -ForegroundColor Green
    npm run dev:frontend
    exit $LASTEXITCODE
}

# Stop running release artvault.exe so dev instance won't collide
$running = Get-Process -Name "artvault" -ErrorAction SilentlyContinue
if ($running) {
    Write-Host "检测到正在运行的 artvault.exe，正在关闭以便启动调试实例..." -ForegroundColor Yellow
    Stop-Process -Name "artvault" -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
}

Write-Host "正在启动 Tauri 桌面端调试模式（前端 Vite HMR + Rust Debug 控制台日志 + DevTools）..." -ForegroundColor Green
Write-Host "提示：按 Ctrl+C 可停止调试服务；在桌面窗口内右键或按 F12 / Ctrl+Shift+I 可打开 DevTools。" -ForegroundColor DarkGray
npm run tauri:dev
exit $LASTEXITCODE
