<#
.SYNOPSIS
    ArtVault Windows 分发安装包一键制作脚本（发给其他人安装使用）

.DESCRIPTION
    自动完成：环境检查 → 可选版本号同步 → 可选测试 → 编译前端与 artvault-cli.exe →
    自动注入 DirectML.dll、artvault-cli.exe、VC++ 运行库（及可选离线 OCR 模型）→
    生成简体中文 NSIS 安装程序（免管理员权限安装）与可选绿色便携版 ZIP →
    归档到 release\v<Version>\ 并生成 SHA256 校验与《使用说明.txt》。

.PARAMETER Version
    可选。指定新版本号（例如 0.2.0），会自动同步 Cargo.toml、package.json、
    frontend/package.json 与 src-tauri/tauri.conf.json。留空则沿用当前版本号。

.PARAMETER OutDir
    可选。分发包输出目录，默认 release\v<Version>。

.PARAMETER IncludeOcrModels
    可选。是否将本地 PP-OCRv5 模型直接打进安装包，支持 none（默认，体积小，安装后在软件设置里一键下载）、
    mobile（约 +16MB，开箱即用离线 OCR）、server（高精度，约 +130MB）。

.PARAMETER WithPortableZip
    开关参数。除 NSIS 安装包外，额外生成一份绿色免安装 ZIP 包。

.PARAMETER WithTests
    开关参数。打包前先运行 Rust 核心与 CLI 测试。

.PARAMETER SkipFrontend
    开关参数。若 frontend/dist 已存在则跳过前端重新编译，加快重打包速度。

.PARAMETER OpenOutput
    开关参数。打包完成后自动在资源管理器中打开输出目录。

.EXAMPLE
    .\scripts\make-installer.ps1
    .\scripts\make-installer.ps1 -Version 0.2.0 -WithPortableZip
    .\scripts\make-installer.ps1 -IncludeOcrModels mobile -WithPortableZip -OpenOutput
#>
[CmdletBinding()]
param(
    [string]$Version = "",
    [string]$OutDir = "",
    [ValidateSet("none", "mobile", "server")]
    [string]$IncludeOcrModels = "none",
    [switch]$WithPortableZip,
    [switch]$WithTests,
    [switch]$SkipFrontend,
    [switch]$OpenOutput
)

$ErrorActionPreference = "Stop"
$sw = [System.Diagnostics.Stopwatch]::StartNew()

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $RepoRoot

# Ensure Cargo & Node are available in PATH
$env:PATH = "$env:USERPROFILE\.cargo\bin;C:\Program Files\nodejs;$env:PATH"

function Write-Step([string]$Tag, [string]$Message, [ConsoleColor]$Color = [ConsoleColor]::Cyan) {
    Write-Host "[$Tag] $Message" -ForegroundColor $Color
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Update-ProjectVersion([string]$NewVer) {
    if ($NewVer -notmatch '^\d+\.\d+\.\d+$') {
        throw "版本号格式无效: '$NewVer'，请使用语义化版本号（如 0.2.0）。"
    }

    # 1. Root Cargo.toml ([workspace.package] version)
    $cargoTomlPath = Join-Path $RepoRoot "Cargo.toml"
    $cargoText = [System.IO.File]::ReadAllText($cargoTomlPath)
    $updatedCargo = [regex]::Replace(
        $cargoText,
        '(\[workspace\.package\][\s\S]*?\r?\nversion\s*=\s*")[^"]+(")',
        ('${1}' + $NewVer + '${2}'),
        1
    )
    Write-Utf8NoBom $cargoTomlPath $updatedCargo

    # 2. JSON files with top-level "version"
    foreach ($rel in @("package.json", "frontend\package.json", "src-tauri\tauri.conf.json")) {
        $p = Join-Path $RepoRoot $rel
        $txt = [System.IO.File]::ReadAllText($p)
        $updated = [regex]::Replace($txt, '("version"\s*:\s*")[^"]+(")', ('${1}' + $NewVer + '${2}'), 1)
        Write-Utf8NoBom $p $updated
    }
}

function Find-VcRuntimeDlls {
    $dllNames = @("msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll")
    $candidateDirs = New-Object System.Collections.Generic.List[string]

    # Prefer official VS Redist x64 CRT folder if installed
    foreach ($vsBase in @(
        "C:\Program Files\Microsoft Visual Studio\2022",
        "C:\Program Files (x86)\Microsoft Visual Studio\2022",
        "C:\Program Files (x86)\Microsoft Visual Studio\2019"
    )) {
        if (Test-Path $vsBase) {
            $crtDirs = Get-ChildItem -Path $vsBase -Directory -Recurse -Filter "Microsoft.VC*.CRT" -ErrorAction SilentlyContinue |
                Where-Object { $_.FullName -match '\\x64\\' } |
                Sort-Object FullName -Descending
            foreach ($d in $crtDirs) { $candidateDirs.Add($d.FullName) }
        }
    }

    # Fallback to Windows System32 (64-bit)
    $candidateDirs.Add("C:\Windows\System32")

    $found = @{}
    foreach ($dir in $candidateDirs) {
        foreach ($name in $dllNames) {
            if (-not $found.ContainsKey($name)) {
                $p = Join-Path $dir $name
                if (Test-Path $p) {
                    $found[$name] = $p
                }
            }
        }
        if ($found.Count -eq $dllNames.Count) { break }
    }
    return $found
}

# Read current version from src-tauri/tauri.conf.json
$tauriConfPath = Join-Path $RepoRoot "src-tauri\tauri.conf.json"
$tauriConf = Get-Content $tauriConfPath -Raw -Encoding UTF8 | ConvertFrom-Json
$AppVersion = if ($Version.Trim()) { $Version.Trim() } else { [string]$tauriConf.version }
$ProductName = [string]$tauriConf.productName

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  $ProductName Windows 安装包制作脚本 (v$AppVersion)" -ForegroundColor Cyan
Write-Host "  仓库路径: $RepoRoot" -ForegroundColor DarkGray
Write-Host "  离线 OCR 模型: $IncludeOcrModels | 绿色便携包: $WithPortableZip" -ForegroundColor DarkGray
Write-Host "=================================================================" -ForegroundColor Cyan

# Step 1: Toolchain & running process check
Write-Step "1/7" "检查构建工具链与进程占用..."
foreach ($cmd in @("cargo", "rustc", "node", "npm")) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        throw "未找到必需工具 '$cmd'，请确认已安装 Rust 与 Node.js 并加入 PATH。"
    }
}

foreach ($procName in @("artvault", "artvault-cli")) {
    $running = Get-Process -Name $procName -ErrorAction SilentlyContinue
    if ($running) {
        Write-Host "  检测到正在运行的 $procName.exe，正在关闭以释放文件锁..." -ForegroundColor Yellow
        Stop-Process -Name $procName -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 600
    }
}

if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
    Write-Host "  安装根目录 npm 依赖..." -ForegroundColor Gray
    npm install
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
if (-not (Test-Path (Join-Path $RepoRoot "frontend\node_modules"))) {
    Write-Host "  安装前端 npm 依赖..." -ForegroundColor Gray
    npm --prefix frontend install
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# Step 2: Optional version sync & tests
if ($Version.Trim()) {
    Write-Step "2/7" "同步项目版本号到 v$AppVersion..."
    Update-ProjectVersion $AppVersion
} else {
    Write-Step "2/7" "沿用当前版本号 v$AppVersion（如需升级版本可传 -Version x.y.z）" DarkGray
}

if ($WithTests) {
    Write-Host "  运行 Rust 单元测试与 CLI 集成测试..." -ForegroundColor Cyan
    cargo test -p artvault-core -p artvault-cli
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# Step 3: Build frontend
$frontendDist = Join-Path $RepoRoot "frontend\dist"
if ($SkipFrontend -and (Test-Path (Join-Path $frontendDist "index.html"))) {
    Write-Step "3/7" "跳过前端编译（复用已有 frontend\dist）" DarkGray
} else {
    Write-Step "3/7" "编译前端生产资源 (frontend\dist)..."
    npm --prefix frontend run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# Step 4: Build artvault-cli.exe (Release) & verify DirectML.dll
Write-Step "4/7" "编译 Release 命令行工具 (artvault-cli.exe) 并核验运行库..."
cargo build --release -p artvault-cli
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$cliExe = Join-Path $RepoRoot "target\release\artvault-cli.exe"
$directMlDll = Join-Path $RepoRoot "target\release\DirectML.dll"

if (-not (Test-Path $cliExe)) {
    throw "未找到编译后的 artvault-cli.exe: $cliExe"
}
if (-not (Test-Path $directMlDll)) {
    Write-Host "  target\release\DirectML.dll 尚未生成，先预编译桌面端以触发 DirectML 拷贝..." -ForegroundColor Yellow
    cargo build --release -p artvault-desktop --features custom-protocol
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
if (-not (Test-Path $directMlDll)) {
    throw "未找到 DirectML.dll ($directMlDll)。请检查 oar-ocr / ort 依赖编译输出。"
}

# Step 5: Stage extra installer resources & build dynamic Tauri override config
Write-Step "5/7" "准备安装包附加资源（CLI、DirectML.dll$(if ($IncludeOcrModels -ne 'none') { "、PP-OCRv5 $IncludeOcrModels 模型" })）..."
$stageDir = Join-Path $RepoRoot "target\installer-stage"
if (Test-Path $stageDir) {
    Remove-Item $stageDir -Recurse -Force
}
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

Copy-Item $cliExe (Join-Path $stageDir "artvault-cli.exe") -Force
Copy-Item $directMlDll (Join-Path $stageDir "DirectML.dll") -Force

$resourcesMap = [ordered]@{
    "../target/installer-stage/artvault-cli.exe" = "artvault-cli.exe"
    "../target/installer-stage/DirectML.dll"     = "DirectML.dll"
}

$ocrStageDir = $null
if ($IncludeOcrModels -ne "none") {
    $ocrSourceDir = Join-Path $env:APPDATA "artvault\ArtVault\config\models\pp-ocrv5"
    $requiredOcrFiles = if ($IncludeOcrModels -eq "mobile") {
        @("pp-ocrv5_mobile_det.onnx", "pp-ocrv5_mobile_rec.onnx", "ppocrv5_dict.txt")
    } else {
        @("pp-ocrv5_server_det.onnx", "pp-ocrv5_server_rec.onnx", "ppocrv5_dict.txt")
    }

    $missingOcr = @($requiredOcrFiles | Where-Object { -not (Test-Path (Join-Path $ocrSourceDir $_)) })
    if ($missingOcr.Count -gt 0) {
        Write-Host "  本地缺少 PP-OCRv5 ($IncludeOcrModels) 模型，正在通过 artvault-cli 自动下载..." -ForegroundColor Yellow
        & $cliExe ocr install --variant $IncludeOcrModels
        if ($LASTEXITCODE -ne 0) {
            throw "自动下载 PP-OCRv5 ($IncludeOcrModels) 模型失败，请检查网络或改用 -IncludeOcrModels none。"
        }
    }

    $ocrStageDir = Join-Path $stageDir "models\pp-ocrv5"
    New-Item -ItemType Directory -Path $ocrStageDir -Force | Out-Null
    foreach ($f in $requiredOcrFiles) {
        $src = Join-Path $ocrSourceDir $f
        if (-not (Test-Path $src)) {
            throw "未找到所需 OCR 模型文件: $src"
        }
        Copy-Item $src (Join-Path $ocrStageDir $f) -Force
        $resourcesMap["../target/installer-stage/models/pp-ocrv5/$f"] = "models/pp-ocrv5/$f"
    }
}

$overrideConfPath = Join-Path $stageDir "tauri.installer.conf.json"
$overrideConf = [ordered]@{
    build  = [ordered]@{
        beforeBuildCommand = ""
    }
    bundle = [ordered]@{
        resources = $resourcesMap
    }
}
Write-Utf8NoBom $overrideConfPath ($overrideConf | ConvertTo-Json -Depth 6)

# Step 6: Run Tauri NSIS build
Write-Step "6/7" "编译桌面端并生成简体中文 NSIS 安装程序..."
npx tauri build --bundles nsis --config $overrideConfPath
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$nsisBundleDir = Join-Path $RepoRoot "target\release\bundle\nsis"
$builtSetup = Get-ChildItem -Path $nsisBundleDir -Filter "*${AppVersion}*setup.exe" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
if (-not $builtSetup) {
    $builtSetup = Get-ChildItem -Path $nsisBundleDir -Filter "*-setup.exe" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
}
if (-not $builtSetup) {
    throw "未在 $nsisBundleDir 中找到生成的 NSIS 安装包。"
}

# Step 7: Assemble shareable release directory
Write-Step "7/7" "归档分发产物、生成使用说明与 SHA256 校验..."
$resolvedOutDir = if ($OutDir.Trim()) {
    if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $RepoRoot $OutDir }
} else {
    Join-Path $RepoRoot "release\v$AppVersion"
}
New-Item -ItemType Directory -Path $resolvedOutDir -Force | Out-Null

$ocrSuffix = if ($IncludeOcrModels -ne "none") { "-ocr-$IncludeOcrModels" } else { "" }
$finalSetupName = "${ProductName}_${AppVersion}_x64${ocrSuffix}-setup.exe"
$finalSetupPath = Join-Path $resolvedOutDir $finalSetupName
Copy-Item $builtSetup.FullName $finalSetupPath -Force

$deliverables = New-Object System.Collections.Generic.List[string]
$deliverables.Add($finalSetupPath)

# Generate friendly recipient README
$ocrNote = if ($IncludeOcrModels -ne "none") {
    "- 本安装包已内置本地 PP-OCRv5 ($IncludeOcrModels) 离线模型，安装后即可直接离线识别标注图文字。"
} else {
    "- 如需使用本地标注图文字 OCR 识别，打开软件后进入「设置 → Agent 审核 → 标注图 OCR」点击一键下载即可（约 20MB，支持国内镜像）。"
}

$readmeContent = @"
$ProductName v$AppVersion 安装与使用说明
========================================

一、运行环境要求
- 操作系统：Windows 10 / Windows 11 (64 位)
- WebView2：Windows 11 及新版 Windows 10 已内置；如系统缺失，安装程序会自动静默补装。
- 运行库：安装包已内置 DirectML.dll 与 Visual C++ 运行库，无需额外安装环境。

二、安装步骤（无需管理员权限）
1. 双击运行 $finalSetupName
2. 若 Windows Defender SmartScreen 提示“Windows 已保护你的电脑”（因内部测试包未购买商业代码签名证书）：
   点击「更多信息」→「仍要运行」即可继续安装。
3. 按中文向导完成安装，默认安装至当前用户目录（%LOCALAPPDATA%\ArtVault），并可勾选创建桌面快捷方式。

三、首次使用建议
1. 启动后先在设置中选择一个本地仓库目录（建议放在空间充足的非系统盘，例如 D:\ArtVaultData）。
2. 新建项目并指向团队 NAS 或本地美术资源目录，即可执行快照入库、4 模式视觉 Diff 对比、切图体检与导出。
3. 命令行工具 artvault-cli.exe 已随软件安装在同一目录，可在软件「设置」页面直接复制完整调用路径给 AI Agent / Skill 使用。
$ocrNote

四、卸载方式
- 在 Windows「设置 → 应用 → 已安装的应用」中搜索 ArtVault 卸载，或在安装目录运行 uninstall.exe。
- 卸载默认不会删除你的本地仓库数据目录（如 D:\ArtVaultData），请放心升级覆盖安装。
"@
$readmePath = Join-Path $resolvedOutDir "使用说明.txt"
Write-Utf8NoBom $readmePath $readmeContent

# Optional Portable ZIP
if ($WithPortableZip) {
    Write-Host "  正在打包绿色免安装版 ZIP..." -ForegroundColor Cyan
    $portableRoot = Join-Path $stageDir "portable"
    $portableAppDir = Join-Path $portableRoot "${ProductName}_${AppVersion}_x64"
    New-Item -ItemType Directory -Path $portableAppDir -Force | Out-Null

    Copy-Item (Join-Path $RepoRoot "target\release\artvault.exe") (Join-Path $portableAppDir "artvault.exe") -Force
    Copy-Item $cliExe (Join-Path $portableAppDir "artvault-cli.exe") -Force
    Copy-Item $directMlDll (Join-Path $portableAppDir "DirectML.dll") -Force
    Copy-Item $readmePath (Join-Path $portableAppDir "使用说明.txt") -Force

    $vcDlls = Find-VcRuntimeDlls
    foreach ($kv in $vcDlls.GetEnumerator()) {
        Copy-Item $kv.Value (Join-Path $portableAppDir $kv.Key) -Force
    }
    if ($ocrStageDir -and (Test-Path $ocrStageDir)) {
        $portableModels = Join-Path $portableAppDir "models\pp-ocrv5"
        New-Item -ItemType Directory -Path $portableModels -Force | Out-Null
        Copy-Item (Join-Path $ocrStageDir "*") $portableModels -Force
    }

    $portableZipName = "${ProductName}_${AppVersion}_x64${ocrSuffix}-portable.zip"
    $portableZipPath = Join-Path $resolvedOutDir $portableZipName
    if (Test-Path $portableZipPath) { Remove-Item $portableZipPath -Force }
    Compress-Archive -Path $portableAppDir -DestinationPath $portableZipPath -CompressionLevel Optimal
    $deliverables.Add($portableZipPath)
}

# Generate SHA256SUMS.txt
$hashLines = foreach ($file in $deliverables) {
    $h = (Get-FileHash -Path $file -Algorithm SHA256).Hash.ToLowerInvariant()
    "$h  $(Split-Path $file -Leaf)"
}
$shaPath = Join-Path $resolvedOutDir "SHA256SUMS.txt"
Write-Utf8NoBom $shaPath (($hashLines -join "`r`n") + "`r`n")

$sw.Stop()
Write-Host ""
Write-Host "=================================================================" -ForegroundColor Green
Write-Host "  安装包制作完成！总耗时: $([math]::Round($sw.Elapsed.TotalSeconds, 1))s" -ForegroundColor Green
Write-Host "  输出目录: $resolvedOutDir" -ForegroundColor White
Write-Host "-----------------------------------------------------------------" -ForegroundColor DarkGray
foreach ($file in @($deliverables + @($readmePath, $shaPath))) {
    $item = Get-Item $file
    $sizeStr = if ($item.Length -ge 1MB) {
        "{0:N2} MB" -f ($item.Length / 1MB)
    } else {
        "{0:N1} KB" -f ($item.Length / 1KB)
    }
    Write-Host ("  OK  {0,-48} ({1})" -f $item.Name, $sizeStr) -ForegroundColor White
}
Write-Host "-----------------------------------------------------------------" -ForegroundColor DarkGray
Write-Host "  已打包内容: artvault.exe + artvault-cli.exe + DirectML.dll + VC++ 运行库$(if ($IncludeOcrModels -ne 'none') { " + PP-OCRv5 ($IncludeOcrModels)" })" -ForegroundColor Gray
Write-Host "  直接把上述 setup.exe（和 使用说明.txt）发给其他人双击安装即可。" -ForegroundColor Yellow
Write-Host "=================================================================" -ForegroundColor Green

if ($OpenOutput) {
    Start-Process explorer.exe $resolvedOutDir
}
