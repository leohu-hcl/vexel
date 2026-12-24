# Vexel — 通用数字美术工作台、视觉 Diff 与 L3 插件引擎

面向 **「本地目录 / NAS 上游 → 视觉检视与 PSD 图层预览 → CAS 快照 / 审核门禁 → Unity 同步 / 外部插件生态」** 的数字美术资源工作台，内置全栈多语言（`简体中文 / English / 跟随系统` 免重启热切换）与可扩展 `.vpkg` 插件架构。

- **技术栈**：Tauri 2 (Rust) + React 19 + TypeScript + Tailwind CSS v4 + Zustand + SQLite (WAL) + CAS 内容寻址去重存储
- **双端同源架构**：桌面端 `vexel.exe`（`crates/vexel-desktop`）与原生命令行 `vexel-cli.exe`（`crates/vexel-cli`）共享同一套无头运行时 `vexel-runtime` 与 SQLite/CAS 数据目录。
- **全栈多语言底层（i18n / l10n）**：
  - 偏好持久化于 `bootstrap.json`（支持 `VEXEL_LOCALE` 环境变量覆盖），切换语言即时刷新桌面壳层、原生窗口标题、系统托盘菜单及所有已适配插件视图，无需重启也不丢失保活视图状态；
  - 零依赖 `@vexel/i18n` 引擎 + `@vexel/sdk` 的 `ctx.i18n` / `ctx.host.locale` / `LocalizedText` 协议，插件词典按 `pluginId` 隔离并在停用时自动释放；
  - Rust `PluginRegistry` 自动提取插件 `locales/*.json` 中的 `$manifest` 元数据，Tier 2 Sidecar 自动注入 `VEXEL_LOCALE` 并接收 `vexel/localeChanged` JSON-RPC 通知。
- **双仓微内核架构**：主仓保持极简微内核（仅保留 **4 个核心 Tier 0 内置插件**，零 ONNX/重型垂类依赖），多格式预览、画布工具、离线 OCR、审核门禁、Spine、AI 审图、NAS 推送等扩展统一托管在精选插件仓 **[leohu-hcl/vexel-plugins](https://github.com/leohu-hcl/vexel-plugins)**，桌面端默认预填索引地址，一键热安装（含跨平台原生 Rust Sidecar 自动匹配）与保留数据热升级。

## 仓库结构

- `crates/vexel-kernel`、`crates/vexel-media-core`、`crates/vexel-primitives`、`crates/vexel-rpc-bridge`：L0 微内核（含 `bootstrap.json` 路径/语言引导、`PluginManifest` 多语言提取、结构化错误码）、媒体解码、受控原语与 Tier 2 Sidecar 桥接
- `crates/vexel-runtime`：L2 无头运行时（`BackendPlugin` 动态路由、`ServiceRegistry`、`EventBus`、跨平台插件市场与后台 Worker）
- `crates/vexel-plugin-*`：4 个核心内置后端（`local` / `media` / `snapshot` / `nas`）
- `crates/vexel-desktop`、`crates/vexel-cli`：Tauri 2 桌面宿主与原生 CLI
- `apps/desktop`、`packages/*`、`plugins/*`：前端工作台外壳、`@vexel/i18n` / `@vexel/sdk` / `@vexel/ui-kit` / `@vexel/contracts` 与 4 个核心内置插件（`workspace-local`、`viewer-image-diff`、`versioning`、`workspace-nas`）
- `docs/plugin-system.md`：[插件架构与 UI 扩展开发规范](docs/plugin-system.md)（宿主边界、扩展点、多语言开发规范、权限矩阵与 `.vpkg` 打包指南）

## 精选扩展源（`vexel-plugins`）

在桌面端左下角 **插件 → 插件市场索引**（已默认预填索引地址）可按需安装与热更新 `.vpkg` 扩展插件（自动按当前操作系统/架构选择 `platformDownloads` 原生包，支持中英双语展示）：

```text
https://leohu-hcl.github.io/vexel-plugins/marketplace-index.json
```

当前精选扩展插件（11 个）：
- **工作流与交付（Tier 2 Sidecar）**：`vexel.workflow.review`（审核门禁与交付报告 · Rust Sidecar）、`vexel.tools.lint`（切图体检与资产治理 · Rust Sidecar）、`vexel.export.unity`（Unity 导出与 `.meta` 同步管线 · Rust Sidecar）、`vexel.tools.webhook`（群机器人通知中心 · Node Sidecar）、`vexel.workflow.agent`（AI 多 CLI 联合审图）、`com.leohu.nas-push`（本地→NAS 多规则安全推送）
- **画布工具与 OCR**：`vexel.tools.canvas`（九宫格切图与批注 · Tier 1 ESM）、`vexel.tools.ocr`（PP-OCRv5 离线文字识别 · Rust Sidecar）、`vexel.tools.diagnostics`（沙箱自检面板 · Tier 1 ESM）
- **垂类检视器（Tier 1 ESM）**：`vexel.viewer.rich-formats`（PSD 图层 / 字体 / 音视频 / 序列帧 / 文本预览）、`vexel.viewer.spine`（Spine 3.8–4.3 WebGL 播放器）

## 本地开发与构建

```powershell
# 1. 安装依赖
npm install

# 2. 运行 6 项架构守卫（Rust DAG / 清单真源 / 宿主纯净度 / 插件隔离 / SDK 纯净度 / i18n 词典对齐）
npm run check:arch

# 3. 运行全量前端 TypeScript 类型检查
npm run typecheck

# 4. 运行全量 Rust 单元与集成测试
npm run test:rust

# 5. 启动 Tauri 2 桌面端开发模式（等价于 npm run v2:tauri:dev）
npm run tauri:dev

# 6. 构建 Windows NSIS 安装包（或双击 make-vexel-installer.bat）
npm run installer
```

## CLI 常用命令（`vexel-cli --json`）

所有命令均支持 `--data-dir <目录>`（或环境变量 `VEXEL_DATA_DIR` / `VEXEL_LOCALE`）与 `--json` 输出：

```powershell
# 列出工作区 / 注册本地目录
vexel-cli workspace list --json
vexel-cli workspace add-local --path "D:\Art\UI" --name "UI 资源" --json

# CAS 快照列表与创建
vexel-cli snapshot list --workspace <ws_id> --json
vexel-cli snapshot create --workspace <ws_id> --note "美术日常更新" --json

# 已安装外部插件时，自动经由各自 Sidecar RPC 调用审核门禁、切图体检、Unity 同步、群通知或 AI 审图
vexel-cli review --help
vexel-cli lint --help
vexel-cli sync --help
vexel-cli notify --help
vexel-cli agent --help
```
