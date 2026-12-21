# Vexel — 通用数字美术工作台、视觉 Diff 与 L3 插件引擎

面向 **「本地目录 / NAS 上游 → 视觉检视与 PSD 图层预览 → CAS 快照 / 审核门禁 → Unity 同步 / 外部插件生态」** 的数字美术资源工作台。

- **技术栈**：Tauri 2 (Rust) + React 19 + TypeScript + Tailwind CSS v4 + Zustand + SQLite (WAL) + CAS 内容寻址去重存储
- **双端同源架构**：桌面端 `vexel.exe`（`crates/vexel-desktop`）与原生命令行 `vexel-cli.exe`（`crates/vexel-cli`）共享同一套无头运行时 `vexel-runtime` 与 SQLite/CAS 数据目录。
- **双仓插件生态**：主仓保持精简核心（7 个内置插件），垂类查看器与工作流扩展统一托管在官方插件总仓 **[leohu-hcl/vexel-plugins](https://github.com/leohu-hcl/vexel-plugins)**，桌面端内置默认索引源一键热安装与保留数据热升级。

## 仓库结构

- `crates/vexel-kernel`、`crates/vexel-media-core`、`crates/vexel-primitives`、`crates/vexel-rpc-bridge`：L0 微内核、媒体解码、受控原语与 Tier 2 Sidecar 桥接
- `crates/vexel-runtime`：L2 无头运行时（`BackendPlugin` 动态路由、`ServiceRegistry`、`EventBus`、插件市场与后台 Worker）
- `crates/vexel-plugin-*`：核心内置后端（`local` / `media` / `ocr` / `snapshot` / `nas` / `review`）
- `crates/vexel-desktop`、`crates/vexel-cli`：Tauri 2 桌面宿主与原生 CLI
- `apps/desktop`、`packages/*`、`plugins/*`：前端工作台外壳、`@vexel/sdk` / `@vexel/ui-kit` / `@vexel/contracts` 与 7 个核心内置插件
- `docs/plugin-system.md`：[插件架构与 UI 扩展开发规范](docs/plugin-system.md)（宿主边界、扩展点、权限矩阵与 `.vpkg` 开发指南）

## 官方扩展插件源（`vexel-plugins`）

在桌面端左下角 **插件 → 插件市场索引**（已预填默认源）可按需安装与热更新官方 `.vpkg` 插件：

```text
https://leohu-hcl.github.io/vexel-plugins/marketplace-index.json
```

当前官方外部插件：`com.leohu.nas-push`（本地→NAS 多规则安全推送）、`vexel.viewer.spine`（Spine 3.8–4.3 WebGL 播放器）、`vexel.workflow.agent`（AI 多 CLI 联合审图）、`vexel.tools.diagnostics`（沙箱自检面板）。

## 本地开发与构建

```powershell
# 1. 安装依赖
npm install

# 2. 运行架构守卫（Rust DAG / 清单真源 / 宿主纯净度 / 插件隔离 / SDK 纯净度）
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

所有命令均支持 `--data-dir <目录>`（或环境变量 `VEXEL_DATA_DIR`）与 `--json` 输出：

```powershell
# 列出工作区 / 注册本地目录
vexel-cli workspace list --json
vexel-cli workspace add-local --path "D:\Art\UI" --name "UI 资源" --json

# CAS 快照列表与创建
vexel-cli snapshot list --workspace <ws_id> --json
vexel-cli snapshot create --workspace <ws_id> --note "美术日常更新" --json

# 审核门禁 / 体检 / 报告 / Unity 同步（以及已安装外部 AI 插件时的 agent 命令）
vexel-cli review --help
vexel-cli agent --help
```
