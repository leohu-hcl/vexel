# ArtVault — 美术资源版本库、视觉审核台与 AI Agent 资源供给站

面向 **「NAS 美术上游 → 本地视觉审核 / AI 审核 → 人工 / Unity Agent 消费」** 的单向快照式美术资源版本管理器。

- **技术栈**：Tauri 2 (Rust) + React 19 + TypeScript + Tailwind CSS v4 + Zustand + SQLite (WAL) + CAS 内容寻址去重存储
- **双消费端同源架构**：桌面端 `artvault.exe` 与零依赖原生命令行 `artvault-cli.exe` 共享同一核心引擎 `artvault-core` 与同一个 SQLite/CAS 仓库；外部 CLI 写入的状态桌面端 3 秒内自动同步刷新。

## 核心能力

1. **NAS 单向增量快照与防爆盘策略**
   - 原生支持 Windows UNC 中文长路径（例如 `\\NAS\Public\MyGame\Art`）。
   - 支持 **纯手动 / 定时巡检+桌面通知 / 定时自动入库** 三种触发模式，可配置巡检间隔、快速增量 / 严格全量哈希与防半图稳定窗口。
   - **大文件防爆盘**：可配置体积阈值（默认 `50 MB`）与特定大后缀（`.psd/.psb/.ai/.mp4/.zip` 等）走 `仅记录元数据` 策略，既能追踪变更又不占本地磁盘，且支持单文件/批量随时补拉实体。
   - 底层 **CAS（Content-Addressable Storage）去重存储**：跨版本未变动的切图只存一份实体。

2. **跨版本累积对比 & 「当前 UI 基线」📌**
   - 支持将任意快照设为当前 UI 基线，一键合并计算 `基线 → 最新版` 的净变更，自动识别通过内容哈希配对的 **重命名 / 移动 (`⇄`)**。

3. **4 模式专业视觉 Diff & PSD/PSB 预览与图层对比**
   - 支持 PNG / JPG / WebP / GIF / BMP / SVG（`resvg` 矢量渲染）及 **PSD / PSB 源文件预览**（即使 PSD 为 `仅元数据` 模式也可直接提取合成预览图与图层清单，支持历史版本一键补生成预览）。
   - `1` 并排对比（同步缩放平移 + 同步十字光标）
   - `2` 卷帘对比（可拖动分割线）
   - `3` 洋葱皮叠加（透明度滑块 + 长按 `Space` 闪看旧图）
   - `4` 逐像素 RGBA 差异高亮（变动像素占比 + 色差容差调节）
   - 内置棋盘格 / 纯黑 / 中灰 / 纯白画布底色切换、高倍像素锐利模式与尺寸变动强预警。

4. **全量资产浏览器与交互看图台**
   - **左侧可折叠层级目录树 + 面包屑**：支持按父目录递归浏览（可切「含子目录 / 仅当前层」），目录右键一键导出、平铺导出或定位 NAS 目录。
   - **多维筛选与排序**：图片 / PSD / 字体 / Spine / 其他分类芯片、一键隐藏 `.meta/.mat/.asset` 等杂项、体检告警 / 仅元数据 / 审核状态过滤；支持按路径、文件名、体积、分辨率、源修改时间排序。
   - **无级缩放与高效浏览**：网格 / 详情列表双视图，支持 **`Ctrl + 鼠标滚轮`**（及顶部滑块滚轮）无级调整卡片尺寸、分批递增渲染、`←/→/↑/↓` 键盘逛图、多选与按筛选/目录导出。
   - **右侧交互预览台**：可拖拽调宽/收起，支持图片滚轮缩放/拖拽平移/全屏 Lightbox（`Space`）、**`.ttf/.otf` 字体实时预览**、**`.json/.txt/.meta` 文本内联预览**、审核状态快捷操作与**单文件跨版本演变时间线**（一键跳转对应版本 Diff）。

5. **内置多工具 AI Agent 联合审核**
   - 支持配置并调用 5 种本地 Agent CLI：`OMP`、`Codex`、`Claude Code`、`Pi`、`Antigravity (agy)`，支持自动检测、模型列表拉取、连通性测试、可编辑基础审核提示词（含一键恢复默认）与团队自定义规范。
   - **整包跨目录联合审核**：自动识别效果图/标注参考图、注入公共资源目录清单（如 `**/General/**`），按可配置批大小统一上下文审核并写回结构化结论与建议。

6. **可配置切图体检、三段式门禁、右键菜单与变更报告**
   - 切图规范体检（尺寸变动、偶数/4 的倍数对齐及豁免规则、分辨率/体积上限、文件名规范、透明留白检测）。
   - 三段式门禁：`待审核 (pending)` → `已放行 (approved)` → `已同步 (synced)`（外加 `ignored`）；内容修改后自动重置为 `pending` 并保留历史 `synced` 同步路径供参考。
   - 全局统一桌面右键菜单，一键导出 **独立单文件 HTML（内嵌 Base64 缩略图 + 筛选）** 与 **Markdown 变更单**。

## 本地开发与构建

```powershell
# 1. 安装前端依赖
npm --prefix frontend install

# 2. 运行核心引擎与 CLI 单元/集成测试
cargo test -p artvault-core -p artvault-cli

# 3. 启动 Tauri 2 桌面端开发模式
npm run tauri:dev

# 4. 编译生产版本（桌面端内置前端资源 + 独立原生 CLI）
npm run build:release
```

> 注意：编译桌面端 Release 时必须启用 `artvault-desktop/custom-protocol` feature（`npm run build:release` 已包含），确保静态资源内嵌到 `artvault.exe`。

## Agent Skill 调用参考（`artvault-cli --json`）

所有命令均支持 `--vault <本地仓库目录>`（或环境变量 `ARTVAULT_ROOT`）以及 `--json` 严格 JSON 输出：

```powershell
# 列出项目与基线/最新快照
artvault-cli project list --json

# 扫描 / 入库
artvault-cli scan --project "示例项目-美术" --json
artvault-cli ingest --project "示例项目-美术" --note "美术日常更新" --json

# 拉取「基线 → 最新版」中已人工放行 (approved) 的净变更清单
artvault-cli diff --project "示例项目-美术" --from baseline --to latest --status approved --json

# 将所有已放行的变更资源安全导出到暂存目录供 Agent 写入 Unity
artvault-cli export --project "示例项目-美术" --from baseline --rev latest --status approved --out "D:\tmp\ui_staging" --json

# Agent 写入 Unity 后回写同步状态与 Unity 目标路径（桌面端 3 秒内自动同步刷新）
artvault-cli review set --project "示例项目-美术" --path "大厅/btn_buy.png" --status synced --by agent --consumer-note "Assets/UI/Lobby/btn_buy.png" --json

# 全部同步完成后推进当前 UI 基线
artvault-cli baseline set --project "示例项目-美术" --rev latest --json

# 生成独立 HTML 或 Markdown 变更报告
artvault-cli report --project "示例项目-美术" --from baseline --to latest --format html --out "D:\reports\diff.html" --json

# 检测本机可用 AI Agent 审核 CLI
artvault-cli agent detect --json
```
