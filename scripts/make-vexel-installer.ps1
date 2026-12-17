<#
.SYNOPSIS
    Vexel V2 Windows NSIS 发布安装包一键构建脚本

.DESCRIPTION
    自动完成：环境检查 → 可选全量测试与类型检查 → 打包官方示例 .vpkg 插件包与市场索引 →
    构建前端 @vexel/desktop → 编译 Release 版 vexel-cli.exe 与 Tauri 2 NSIS 安装包 →
    归档至 release\vexel-v<Version>\，附带 vexel-cli.exe、示例 .vpkg、SHA256SUMS.txt 与《使用说明.txt》。

.PARAMETER Version
    可选。指定发布版本号（例如 2.0.0），留空则读取 crates\vexel-desktop\tauri.conf.json。

.PARAMETER OutDir
    可选。输出目录，默认 release\vexel-v<Version>。

.PARAMETER WithTests
    开关参数。打包前先执行 Rust 11 包全量测试与前端 12 包 Typecheck。

.PARAMETER WithPortableZip
    开关参数。除 NSIS 安装包外，额外生成免安装绿色便携 ZIP。

.PARAMETER SkipFrontend
    开关参数。若 apps\desktop\dist 已存在则跳过前端编译。

.PARAMETER OpenOutput
    开关参数。打包完成后自动打开输出目录。
#>
[CmdletBinding()]
param(
    [string]$Version = "",
    [string]$OutDir = "",
    [switch]$WithTests,
    [switch]$WithPortableZip,
    [switch]$SkipFrontend,
    [switch]$OpenOutput
)

$ErrorActionPreference = "Stop"
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $RepoRoot

$env:PATH = "$env:USERPROFILE\.cargo\bin;C:\Program Files\nodejs;$env:PATH"

function Write-Step([string]$Tag, [string]$Message, [ConsoleColor]$Color = [ConsoleColor]::Cyan) {
    Write-Host "[$Tag] $Message" -ForegroundColor $Color
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Find-VcRuntimeDlls {
    $dllNames = @("msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll")
    $candidateDirs = New-Object System.Collections.Generic.List[string]
    foreach ($vsBase in @(
        "C:\Program Files\Microsoft Visual Studio\2022",
        "C:\Program Files (x86)\Microsoft Visual Studio\2022"
    )) {
        if (Test-Path $vsBase) {
            $crtDirs = Get-ChildItem -Path $vsBase -Directory -Recurse -Filter "Microsoft.VC*.CRT" -ErrorAction SilentlyContinue |
                Where-Object { $_.FullName -match '\\x64\\' } |
                Sort-Object FullName -Descending
            foreach ($d in $crtDirs) { $candidateDirs.Add($d.FullName) }
        }
    }
    $candidateDirs.Add("C:\Windows\System32")
    $found = @{}
    foreach ($dir in $candidateDirs) {
        foreach ($name in $dllNames) {
            if (-not $found.ContainsKey($name)) {
                $p = Join-Path $dir $name
                if (Test-Path $p) { $found[$name] = $p }
            }
        }
        if ($found.Count -eq $dllNames.Count) { break }
    }
    return $found
}

$tauriConfPath = Join-Path $RepoRoot "crates\vexel-desktop\tauri.conf.json"
$tauriConf = Get-Content $tauriConfPath -Raw -Encoding UTF8 | ConvertFrom-Json
$AppVersion = if ($Version.Trim()) { $Version.Trim() } else { [string]$tauriConf.version }
$ProductName = [string]$tauriConf.productName
$FinalOutDir = if ($OutDir.Trim()) { $OutDir.Trim() } else { Join-Path $RepoRoot "release\vexel-v$AppVersion" }

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  $ProductName V2 Windows Release 打包脚本 (v$AppVersion)" -ForegroundColor Cyan
Write-Host "  仓库路径: $RepoRoot" -ForegroundColor DarkGray
Write-Host "  输出目录: $FinalOutDir" -ForegroundColor DarkGray
Write-Host "=================================================================" -ForegroundColor Cyan

# Step 1: Check toolchain
Write-Step "1/6" "检查构建工具链（cargo / rustc / node / npm）..."
foreach ($cmd in @("cargo", "rustc", "node", "npm")) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        throw "未找到必需工具 '$cmd'，请确认已安装 Rust 与 Node.js 并加入 PATH。"
    }
}

foreach ($procName in @("vexel", "vexel-cli")) {
    $running = Get-Process -Name $procName -ErrorAction SilentlyContinue
    if ($running) {
        Write-Host "  关闭正在运行的 $procName.exe 以释放文件锁..." -ForegroundColor Yellow
        Stop-Process -Name $procName -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
    }
}

# Step 2: Pack official example .vpkg plugins & marketplace index
Write-Step "2/6" "打包官方外部示例 .vpkg 插件包与静态市场索引..."
node scripts/pack-example-vpkgs.mjs
if ($LASTEXITCODE -ne 0) { throw "打包示例 .vpkg 失败" }

# Step 3: Optional tests & typecheck
if ($WithTests) {
    Write-Step "3/6" "运行全量 Rust 测试与前端 TypeScript 检查..."
    npm run v2:test:rust
    if ($LASTEXITCODE -ne 0) { throw "Rust 测试失败" }
    npm run v2:typecheck
    if ($LASTEXITCODE -ne 0) { throw "前端 TypeScript 检查失败" }
} else {
    Write-Step "3/6" "跳过单元测试（可加 -WithTests 启用全量测试）..." -Color DarkGray
}

# Step 4: Build frontend
$frontendDist = Join-Path $RepoRoot "apps\desktop\dist"
if ($SkipFrontend -and (Test-Path $frontendDist)) {
    Write-Step "4/6" "跳过前端编译（复用现有 apps\desktop\dist）..." -Color DarkGray
} else {
    Write-Step "4/6" "构建 Vexel V2 前端生产产物（@vexel/desktop）..."
    npm run v2:build
    if ($LASTEXITCODE -ne 0) { throw "前端构建失败" }
}

# Step 5: Build Release vexel-cli & Tauri 2 NSIS installer
Write-Step "5/6" "编译 Release 版 vexel-cli.exe 与 Vexel Windows NSIS 安装包..."
cargo build --release -p vexel-cli
if ($LASTEXITCODE -ne 0) { throw "vexel-cli Release 编译失败" }

npx tauri build --config crates/vexel-desktop/tauri.conf.json --bundles nsis
if ($LASTEXITCODE -ne 0) { throw "Tauri 2 NSIS 安装包构建失败" }

# Step 6: Archive outputs + SHA256 + README
Write-Step "6/6" "归档发布产物、示例 .vpkg 与 SHA256 校验文件..."
New-Item -ItemType Directory -Force -Path $FinalOutDir | Out-Null

$nsisDir = Join-Path $RepoRoot "target\release\bundle\nsis"
$setupExe = Get-ChildItem -Path $nsisDir -Filter "*setup*.exe" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $setupExe) {
    throw "未在 $nsisDir 中找到 NSIS 安装包"
}
$archivedSetup = Join-Path $FinalOutDir "Vexel_${AppVersion}_x64-setup.exe"
Copy-Item -Force $setupExe.FullName $archivedSetup

$cliExe = Join-Path $RepoRoot "target\release\vexel-cli.exe"
if (Test-Path $cliExe) {
    Copy-Item -Force $cliExe (Join-Path $FinalOutDir "vexel-cli.exe")
}

$vpkgOut = Join-Path $FinalOutDir "sample-plugins"
New-Item -ItemType Directory -Force -Path $vpkgOut | Out-Null
Copy-Item -Force (Join-Path $RepoRoot "examples\dist\*.vpkg") $vpkgOut
Copy-Item -Force (Join-Path $RepoRoot "examples\dist\marketplace-index.json") $vpkgOut

if ($WithPortableZip) {
    $stageDir = Join-Path $FinalOutDir "_portable_stage"
    if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
    Copy-Item -Force (Join-Path $RepoRoot "target\release\vexel.exe") $stageDir
    if (Test-Path $cliExe) { Copy-Item -Force $cliExe $stageDir }
    $vcDlls = Find-VcRuntimeDlls
    foreach ($kv in $vcDlls.GetEnumerator()) {
        Copy-Item -Force $kv.Value (Join-Path $stageDir $kv.Key)
    }
    $portableZip = Join-Path $FinalOutDir "Vexel_${AppVersion}_x64-portable.zip"
    if (Test-Path $portableZip) { Remove-Item -Force $portableZip }
    Compress-Archive -Path (Join-Path $stageDir "*") -DestinationPath $portableZip -CompressionLevel Optimal
    Remove-Item -Recurse -Force $stageDir
}

# Generate SHA256SUMS.txt
$hashLines = Get-ChildItem -Path $FinalOutDir -File | Sort-Object Name | ForEach-Object {
    $h = (Get-FileHash -Path $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    "$h  $($_.Name)"
}
Write-Utf8NoBom (Join-Path $FinalOutDir "SHA256SUMS.txt") (($hashLines -join "`n") + "`n")

$readmeText = @"
Vexel v$AppVersion Windows 分发包说明
==========================================

1. Vexel_${AppVersion}_x64-setup.exe
   - 标准 Windows NSIS 安装包，支持免管理员权限安装与卸载。
2. vexel-cli.exe
   - Vexel V2 命令行工具，与桌面端共享 SQLite WAL 数据库，支持 --workspace 与 --json。
3. sample-plugins/
   - 包含 2 个官方 L3 外部示例插件（.vpkg）与静态市场索引 marketplace-index.json：
     * ext-plugin-hello-converter.vpkg（Tier 1 纯 ESM 批量 WebP/PNG/JPEG 转换）
     * ext-plugin-git-bridge.vpkg（Tier 2 JSON-RPC 2.0 Sidecar Git 仓库版本桥接）
   - 直接将任意 .vpkg 拖入 Vexel 主窗口，或在「插件管理器」中选择安装即可零编译热生效。
"@
Write-Utf8NoBom (Join-Path $FinalOutDir "使用说明.txt") $readmeText

$sw.Stop()
Write-Host ""
Write-Host "[DONE] Vexel v$AppVersion 发布归档完成（耗时 $([math]::Round($sw.Elapsed.TotalSeconds, 1))s）→ $FinalOutDir" -ForegroundColor Green

if ($OpenOutput) {
    Start-Process explorer.exe $FinalOutDir
}
