param(
    [switch]$WithTests,
    [switch]$SkipCli,
    [switch]$SkipInstaller
)

$ErrorActionPreference = "Stop"
$sw = [System.Diagnostics.Stopwatch]::StartNew()

# Locate repository root regardless of current working directory
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $RepoRoot

# Ensure Cargo & Node are available in PATH
$env:PATH = "$env:USERPROFILE\.cargo\bin;C:\Program Files\nodejs;$env:PATH"

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  ArtVault Release Build Script" -ForegroundColor Cyan
Write-Host "  Repo: $RepoRoot" -ForegroundColor DarkGray
Write-Host "============================================================" -ForegroundColor Cyan

# Verify required toolchains
foreach ($cmd in @("cargo", "rustc", "node", "npm")) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        Write-Error "未找到必需工具 '$cmd'，请确认已安装 Rust / Node.js 并配置 PATH。"
    }
}

# Stop running artvault.exe to prevent Windows file-lock errors (os error 5)
$running = Get-Process -Name "artvault" -ErrorAction SilentlyContinue
if ($running) {
    Write-Host "[1/5] 检测到正在运行的 artvault.exe，正在关闭以释放文件锁..." -ForegroundColor Yellow
    Stop-Process -Name "artvault" -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 700
} else {
    Write-Host "[1/5] 环境检查通过（无占用中的 artvault.exe）" -ForegroundColor Green
}

# Ensure npm dependencies exist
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

if ($WithTests) {
    Write-Host "[2/5] 运行 Rust 单元测试与 CLI 集成测试..." -ForegroundColor Cyan
    cargo test -p artvault-core -p artvault-cli
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Write-Host "[2/5] 跳过测试（如需先跑测试请加参数 -WithTests）" -ForegroundColor DarkGray
}

if (-not $SkipCli) {
    Write-Host "[3/5] 编译 Release CLI (artvault-cli.exe)..." -ForegroundColor Cyan
    cargo build --release -p artvault-cli
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Write-Host "[3/5] 跳过 CLI 编译 (-SkipCli)" -ForegroundColor DarkGray
}

if ($SkipInstaller) {
    Write-Host "[4/5] 编译前端并构建桌面便携版 (artvault.exe)..." -ForegroundColor Cyan
    npm run build:release
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Write-Host "[4/5] 编译前端、桌面端与 NSIS 安装包 (tauri build)..." -ForegroundColor Cyan
    npm run tauri:build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$sw.Stop()
Write-Host ""
Write-Host "[5/5] 打包完成！总耗时: $([math]::Round($sw.Elapsed.TotalSeconds, 1))s" -ForegroundColor Green
Write-Host "------------------------------------------------------------" -ForegroundColor DarkGray

$outputs = @(
    "target\release\artvault.exe",
    "target\release\artvault-cli.exe"
) + (Get-ChildItem -Path "target\release\bundle\nsis\*.exe" -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })

foreach ($p in $outputs) {
    $full = if ([System.IO.Path]::IsPathRooted($p)) { $p } else { Join-Path $RepoRoot $p }
    if (Test-Path $full) {
        $item = Get-Item $full
        $mb = [math]::Round($item.Length / 1MB, 2)
        Write-Host ("  OK  {0}  ({1} MB · {2})" -f $item.FullName, $mb, $item.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss")) -ForegroundColor White
    }
}
Write-Host "------------------------------------------------------------" -ForegroundColor DarkGray
