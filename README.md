# Vexel — 通用数字美术工作台、视觉 Diff 与 L3 插件引擎

面向 **「本地目录 / NAS 上游 → 视觉检视与 PSD 图层预览 → CAS 快照 / 审核门禁 / AI Agent 审核 → Unity 同步」** 的数字美术资源工作台。

- **技术栈**：Tauri 2 (Rust) + React 19 + TypeScript + Tailwind CSS v4 + Zustand + SQLite (WAL) + CAS 内容寻址去重存储
- **双端同源架构**：桌面端 `vexel.exe`（`crates/vexel-desktop`）与原生命令行 `vexel-cli.exe`（`crates/vexel-cli`）共享同一套内核、插件 crates 与 SQLite/CAS 数据目录。

## 仓库结构

- `crates/vexel-kernel`、`crates/vexel-primitives`、`crates/vexel-rpc-bridge`：内核、能力网关与外部插件桥接
- `crates/vexel-plugin-*`：媒体解码（含原生 PSD/PSB 图层解析与合成）、本地/NAS 工作区、CAS 快照与大文件单槽缓存、OCR、审核门禁、AI Agent
- `crates/vexel-desktop`、`crates/vexel-cli`：Tauri 2 桌面宿主与原生 CLI
- `apps/desktop`、`packages/*`、`plugins/*`：前端工作台外壳、插件 SDK / UI Kit 与内置插件
- `docs/plugin-system.md`：[插件架构与 UI 扩展开发规范](docs/plugin-system.md)（宿主边界、扩展点、权限矩阵与 `.vpkg` 指南）

## 本地开发与构建

```powershell
# 1. 安装依赖
npm install

# 2. 运行全量前端 TypeScript 类型检查（12 个包）
npm run typecheck

# 3. 运行全量 Rust 单元与集成测试（11 个包）
npm run test:rust

# 4. 启动 Tauri 2 桌面端开发模式（等价于 npm run v2:tauri:dev）
npm run tauri:dev

# 5. 构建 Windows NSIS 安装包（或双击 make-vexel-installer.bat）
npm run installer
```

## CLI 常用命令（`vexel-cli --json`）

所有命令均支持 `--data-dir <目录>`（或环境变量 `VEXEL_DATA_DIR`）与 `--json` 输出：

```powershell
# 列出工作区 / 注册本地目录
vexel-cli workspace list --json
vexel-cli workspace add-local --path "D:\Art\UI" --name "UI 资源" --json

# CAS 快照列表与创建
vexel-cli snapshot list --workspace <ws_id> --json
vexel-cli snapshot create --workspace <ws_id> --note "美术日常更新" --json

# 审核门禁 / 体检 / 报告 / Unity 同步与 AI Agent 检测
vexel-cli review --help
vexel-cli agent --help
```
