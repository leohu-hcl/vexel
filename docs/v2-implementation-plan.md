# Vexel — 通用数字美术工作台与分层 L3 插件化重构实施文档

> **文档状态**：实施蓝图（v1.1 · 正式定名 **Vexel**）  
> **适用范围**：Vexel（原 ArtVault）无包袱重构（架构、协议、视觉、代码迁移与分阶段交付）  
> **创建日期**：2026-12-17
> **品牌与工程标识冻结**：应用名 `Vexel` · Bundle ID `com.vexel.desktop` · 协议 `vexel://` · 插件后缀 `.vpkg` · 前端 Scope `@vexel/*` · Rust Crate 前缀 `vexel-*` · CLI `vexel-cli`

---

## 1. 核心架构决策冻结（ADR Summary）

本轮重构不再背负 V1 的数据库结构、CLI 参数或旧前端代码兼容包袱，所有核心决策如下：

| 决策项 | 冻结结论 | 关键原因 |
|---|---|---|
| **产品定位（方向 A）** | **数字/游戏美术与多媒体通用工作台** | 脱离 NAS 强绑定；本地目录直连、临时拖入对比零配置开箱即用；NAS 资产同步降维为一等公民插件 |
| **底层技术栈** | **Tauri 2 + Rust Workspace + React 19 + TypeScript + Tailwind v4** | 完整保留 5 版本 Spine WebGL、浏览器级 WASM/Worker/Canvas 生态，且与 `extract-taste` CSS 体系 100% 原生契合 |
| **视觉体系** | **Figma（画布优先 + 插件轨 + 悬浮 HUD）× Linear（无色偏深炭 + 1px 发丝线 + 克制排版）** | 通过 `ibelick/skills/extract-taste` 实测建立 `taste/vexel/` 设计规范画布，作为全局唯一设计真源 |
| **插件化级别** | **分层 L3（Tier 0 内置原生 + Tier 1 外部纯 ESM + Tier 2 按需 JSON-RPC/MCP 桥）** | 85% 外部插件零额外进程（共享 React/UI Kit + 宿主 Rust 原语 + 浏览器 Worker/WASM/WebGL）；15% 重型外部集成走跨语言进程外协议，彻底避开 Rust `.dll` ABI 地狱 |
| **核心业务四维解耦** | **`数据源 (Source)` / `CAS 快照引擎 (Snapshot)` / `版本视图 (Versioning)` / `审核门禁 (Review)`** 四者分离 | 本地目录可一键升级本地快照库；NAS 源自动挂接快照引擎；未来 Git/P4V 直接实现 `VersionProvider` 复用全套版本与 Diff UI；无版本目录也能独立跑审核与 AI |
| **前端隔离策略** | **共享单实例 React + UI Kit + `PluginErrorBoundary` + Rust 后端权限网关（Obsidian 模式）** | 插件可无缝往画布叠层（九宫格/OCR/标注/Spine），安全边界严格守在 Rust `CapabilityGatekeeper` |
| **分支与兼容策略** | **新建 `v2` 分支无包袱重建，`main` 保留 V1 冻结参考** | 零历史包袱，同时精准抽取 V1 中成熟的 Rust/TS 核心算法模块，避免重复造轮子 |

---

## 2. 总体架构与 Monorepo 目录规划

### 2.1 系统分层架构

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                        Host Shell (apps/desktop)                           │
│  Figma×Linear 布局壳 · 左侧插件轨 · 顶部多工作区标签 · 画布舞台 · 右侧检视器  │
│  命令面板 (Ctrl+K) · 统一右键菜单 · 快捷键引擎 · 插件管理器 · ErrorBoundary │
└───────────────────────────────┬────────────────────────────────────────────┘
                                │ @vexel/sdk (Contribution Points + 受控 ctx)
┌───────────────────────────────┴────────────────────────────────────────────┐
│              L3 Plugin Runtime & Capability Gatekeeper (前端 + Rust)        │
│  · 前端：PluginLoader (动态 ESM) · Import Map (共享 React/UIKit) · Lazy激活 │
│  · 协议：vexel://asset/<ws>/<ref> 统一流式资产协议 · vexel://plugin/<id>/...│
│  · 网关：CapabilityGatekeeper (按 manifest.json 逐项校验 plugin_id 权限)     │
└───────────┬──────────────────────────┬──────────────────────────┬──────────┘
            │ Tier 0 (同进程 Trait)     │ Tier 1 (受控 Rust 原语)   │ Tier 2 (JSON-RPC/MCP)
┌───────────▼──────────┐  ┌────────────▼────────────┐  ┌──────────▼──────────┐
│ 官方内置后端插件       │  │ 外部纯 ESM 插件 (.vpkg)  │  │ 外部系统桥接插件      │
│ · vexel-plugin-local │  │ · 3D glTF / Live2D 预览 │  │ · Perforce P4V 源    │
│ · vexel-plugin-snap  │  │ · DDS/KTX2 (浏览器WASM) │  │ · Git / LFS 源       │
│ · vexel-plugin-nas   │  │ · 自定义 Lint / 报告     │  │ · Blender / Maya 桥  │
│ · vexel-plugin-media │  │ · 飞书/Jira/自定义导出   │  │ · 本地 Python AI 服务 │
│ · vexel-plugin-review│  │ (零额外进程 / 跨平台单包) │  │ (按需拉起 / 空闲休眠) │
│ · vexel-plugin-ocr   │  └─────────────────────────┘  └─────────────────────┘
│ · vexel-plugin-agent │
└──────────────────────┘
```

### 2.2 V2 Monorepo 目录结构

```text
vexel/
├── Cargo.toml                           # Rust Workspace 根配置
├── package.json                         # npm Workspace 根配置
├── docs/
│   └── v2-implementation-plan.md        # 本文档
├── taste/
│   ├── style-exploration/               # 已完成的 4 风格探索示意图
│   └── vexel/                           # extract-taste 正式 Figma×Linear 规范画布
│       ├── index.html                   # :root tokens + Rules + 全部基础组件状态
│       └── canvas.js
│
├── crates/                              # ================= Rust 后端 =================
│   ├── vexel-kernel/                    # 纯核心抽象：AssetRef, Workspace, 核心 Traits, Manifest, 权限网关, 事件总线
│   ├── vexel-primitives/                # 受控系统原语（fs / image / kv / http / process），供 Tier 1 插件调用
│   ├── vexel-rpc-bridge/                # Tier 2 外部 Sidecar / JSON-RPC 2.0 / MCP 适配与进程池管理
│   ├── vexel-plugin-local/              # Tier 0：本地目录直连、临时对比会话、本地文件系统监控
│   ├── vexel-plugin-snapshot/           # Tier 0：通用 SQLite WAL + SHA-256 CAS 去重快照引擎（可挂接任意无历史源）
│   ├── vexel-plugin-nas/                # Tier 0：NAS UNC 长路径、断线检测、半图防抖、定时巡检（自动组合 snapshot）
│   ├── vexel-plugin-media/              # Tier 0：图像/SVG/TGA/EXR + PSD/PSB 解析 + 缩略图/预览缓存管线
│   ├── vexel-plugin-review/             # Tier 0：审核门禁、批注、Lint 体检、报告导出、Unity/通用同步、Webhook
│   ├── vexel-plugin-ocr/                # Tier 0：oar-ocr 本地识别
│   ├── vexel-plugin-agent/              # Tier 0：多 CLI AI Agent 调度与目录联合审核
│   ├── vexel-desktop/                   # Tauri 2 极简宿主入口（窗口、托盘、vexel:// 协议、统一网关命令）
│   └── vexel-cli/                       # V2 命令行工具（--json 输出，服务外部 AI Agent Skill）
│
├── packages/                            # =============== 前端公共包 ===============
│   ├── ui-kit/                          # @vexel/ui-kit：严格按 taste/vexel 打造的 Figma×Linear 基础组件库
│   └── plugin-sdk/                      # @vexel/sdk：L3 插件开发契约、TypeScript 类型、贡献点声明与测试工具
│
├── apps/
│   └── desktop/                         # 极简 Host Shell（布局、插件加载器、命令面板、快捷键、右键菜单、插件市场）
│
├── plugins/                             # =============== 官方内置前端插件 ===============
│   ├── workspace-local/                 # 启动台（零配置拖入即用）+ 本地目录工作区 + 临时对比会话
│   ├── workspace-nas/                   # NAS 绑定配置、在线状态、巡检通知、自动入库开关
│   ├── versioning/                      # 版本时间线、基线📌、From→To 变更清单、单文件演变历史
│   ├── viewer-image-diff/               # 高速资产画廊 + 交互看图台 + 4 模式像素级 Visual Diff + 通道/吸管
│   ├── viewer-spine/                    # Spine 3.8 / 4.0 / 4.1 / 4.2 / 4.3 WebGL 骨骼播放台
│   ├── viewer-rich-formats/             # PSD 图层预览、字体实时预览、序列帧、音视频与文本预览
│   ├── tools-canvas/                    # 九宫格切分、涂鸦标注合成剪贴板、OCR 框选叠层
│   ├── workflow-review/                 # 审核门禁、规范体检中心、资产治理、变更报告与 Unity 同步
│   └── workflow-agent/                  # 多 CLI AI Agent 配置、目录联合审核、实时流监控面板
│
└── examples/
    ├── ext-plugin-hello-converter/      # Tier 1 外部纯 ESM 示例插件（打包 .vpkg，验证热安装与受控图像原语）
    └── ext-plugin-git-bridge/           # Tier 2 外部 JSON-RPC 示例插件（验证按需 Sidecar 实现 VersionProvider）
```

---

## 3. 核心抽象与 L3 插件协议规范

### 3.1 统一资产寻址：`AssetRef` 与 `vexel://` 流式协议

彻底消灭 V1 中“一切资产必须先有 CAS `sha256` 才能预览”的强耦合。所有下游插件（浏览、Diff、Spine、PSD、九宫格、OCR、审核）统一面向 `AssetRef` 编程：

```ts
export interface AssetRef {
  workspaceId: string;           // 所属工作区 ID（如 local_01 / adhoc_diff_02 / nas_war）
  relPath: string;               // 规范化正斜杠相对路径，如 "UI/Lobby/btn_summon.png"
  revisionId?: string | null;    // 无版本工作区为 null；有版本工作区为 "r042" / commit sha
  contentHash?: string | null;   // 可选内容指纹（本地直连按需惰性计算，快照模式立即可得）
  locator:
    | { kind: "disk"; absPath: string }
    | { kind: "cas"; vaultId: string; sha256: string }
    | { kind: "virtual"; pluginId: string; uri: string };
}
```

**统一流式自定义协议**（替代原 `artvault://`，Windows 下映射 `http://vexel.localhost`）：
- `vexel://asset/thumb/{workspaceId}/{encodedKey}` — 缩略图（自动命中 LRU 磁盘/内存缓存，未命中则调用 `AssetHandler` 后台生成）
- `vexel://asset/preview/{workspaceId}/{encodedKey}` — 高清 Web 预览图（供 PSD/TGA/EXR/SVG）
- `vexel://asset/raw/{workspaceId}/{encodedKey}` — 原始字节流（支持 HTTP Range，供视频/音频/Spine `.skel`/`.atlas`/字体直接加载）
- `vexel://plugin/{pluginId}/{assetPath}` — 外部 L3 插件前端 ESM 模块及静态资源加载通道（含路径穿越防护）

### 3.2 Rust 后端核心 Traits（`vexel-kernel`）

四维解耦在 Rust 层的最小核心契约（Tier 0 内置直接实现，Tier 2 外部通过 `av-rpc-bridge` 代理实现）：

```rust
/// 1. 数据源插件（Local / NAS / Git / P4V / S3）
#[async_trait]
pub trait SourceProvider: Send + Sync {
    fn source_kind(&self) -> &'static str; // "local" | "nas" | "adhoc" | "git" ...
    async fn check_health(&self, ws: &WorkspaceConfig) -> Result<SourceHealth>;
    async fn list_entries(&self, ws: &WorkspaceConfig, dir: Option<&str>) -> Result<Vec<AssetEntry>>;
    async fn resolve_stream(&self, ws: &WorkspaceConfig, asset: &AssetRef) -> Result<AssetByteSource>;
    fn supports_snapshot_attach(&self) -> bool { false } // Local/NAS 返回 true，可挂接 CAS 快照引擎
}

/// 2. 版本提供者（CAS 快照引擎 / Git / P4V 均实现此 Trait）
#[async_trait]
pub trait VersionProvider: Send + Sync {
    async fn list_revisions(&self, ws_id: &str) -> Result<Vec<RevisionMeta>>;
    async fn get_baseline(&self, ws_id: &str) -> Result<Option<String>>;
    async fn set_baseline(&self, ws_id: &str, rev_id: &str) -> Result<()>;
    async fn diff(&self, ws_id: &str, from: &RevisionSelector, to: &RevisionSelector) -> Result<DiffBundle>;
    async fn file_history(&self, ws_id: &str, rel_path: &str) -> Result<Vec<AssetHistoryPoint>>;
}

/// 3. 格式解析与预览提取器（沿用并升级 V1 handler.rs）
pub trait AssetHandler: Send + Sync {
    fn id(&self) -> &'static str;
    fn priority(&self) -> i32;
    fn can_handle(&self, rel_path: &str, ext: &str) -> bool;
    fn inspect(&self, ctx: &InspectContext) -> Result<HandlerOutput>;
}

/// 4. 审核门禁与批注（独立于版本，绑定 workspace + rel_path + content_hash）
#[async_trait]
pub trait ReviewStore: Send + Sync {
    async fn get_review(&self, key: &AssetReviewKey) -> Result<Option<ReviewRecord>>;
    async fn set_review(&self, key: &AssetReviewKey, patch: ReviewPatch) -> Result<ReviewRecord>;
    async fn list_annotations(&self, key: &AssetReviewKey) -> Result<Vec<AssetAnnotation>>;
}
```

### 3.3 L3 插件包规范（`.vpkg` 与 `manifest.json`）

`.vpkg` 本质为标准 ZIP 包（开发模式直接指向未压缩目录实现热重载），根目录必须包含 `manifest.json`：

```json
{
  "id": "com.studio.gltf-viewer",
  "name": "glTF / GLB 3D 资产预览器",
  "version": "1.0.0",
  "apiVersion": "1.0",
  "engines": { "vexel": ">=2.0.0 <3.0.0" },
  "tier": 1,
  "author": "Studio TA Team",
  "description": "在工作台舞台直接预览 3D 模型、线框与材质贴图",
  "frontend": {
    "entry": "frontend/index.mjs",
    "style": "frontend/style.css"
  },
  "backend": null,
  "activationEvents": [
    "onFileExt:.glb",
    "onFileExt:.gltf",
    "onCommand:gltf.openInspector"
  ],
  "capabilities": [
    "assets:read",
    "storage:plugin-kv",
    "ui:toast"
  ],
  "contributes": {
    "assetViewers": [
      { "id": "gltf-stage", "title": "3D 预览", "extensions": [".glb", ".gltf"], "priority": 100 }
    ],
    "inspectorPanels": [
      { "id": "gltf-mesh-stats", "title": "网格与材质", "when": "assetExt in ['.glb', '.gltf']" }
    ],
    "commands": [
      { "id": "gltf.toggleWireframe", "title": "切换 3D 线框模式", "shortcut": "Alt+W" }
    ]
  }
}
```

> **Tier 2 后端插件声明示例**：若需要原生后端，在 `backend` 字段声明：
> ```json
> "backend": {
>   "protocol": "jsonrpc-stdio",
>   "entry": { "windows-x64": "backend/p4-bridge.exe", "macos-arm64": "backend/p4-bridge" },
>   "idleTimeoutSec": 300,
>   "provides": ["source:p4v", "versioning:p4v"]
> }
> ```

### 3.4 权限网关（`CapabilityGatekeeper`）与安全矩阵

- 前端**禁用第三方插件直接调用原始 Tauri `invoke`**；宿主 SDK 仅提供 `ctx.call(namespace, action, payload)`，由宿主统一附带已验证的 `pluginId` 发往 Rust 唯一入口 `plugin_dispatch`。
- Rust 侧 `CapabilityGatekeeper` 按表强制拦截：

| 权限标识 | 允许能力 | 风险等级 & 用户确认 |
|---|---|---|
| `assets:read` | 读取当前打开工作区的资产元数据与流式 URL | 低（安装确认） |
| `fs:workspace-read` | 遍历/读取当前工作区目录内文件 | 中（安装确认） |
| `fs:workspace-write` | 写入工作区或用户通过原生 Dialog 选定的导出目录 | 高（显著警示） |
| `storage:plugin-kv` | 读写该插件隔离命名空间内的 SQLite KV | 低（默认允许） |
| `image:primitives` | 调用宿主 Rust `vexel-primitives` 图像缩放/哈希/格式转换 | 低（安装确认） |
| `clipboard:write` | 写入文本或合成图片到系统剪贴板 | 低（安装确认） |
| `http:fetch` | 发起指定白名单域名的 HTTP 请求（如 Webhook） | 中（列明域名） |
| `process:sidecar` | 拉起插件自带的 Tier 2 Sidecar 或声明白名单的本地 CLI | 高（二次明确授权） |

### 3.5 前端插件 SDK（`@vexel/sdk`）与共享依赖机制

1. **零重复打包 React**：Host 在构建时将 `react`、`react-dom`、`@vexel/ui-kit`、`lucide-react` 暴露至受控宿主模块表（通过浏览器原生 Import Map 或 `window.__VEXEL_SHARED__` + Rollup/Vite 插件映射），外部插件编译时设为 `external`。
2. **标准生命周期与自动清理（`Disposable`）**：
   ```ts
   export interface VexelPlugin {
     activate(ctx: PluginContext): void | Promise<void>;
     deactivate?(): void | Promise<void>;
   }
   ```
   插件通过 `ctx.registerViewer(...)`、`ctx.registerCanvasTool(...)`、`ctx.registerCommand(...)`、`ctx.onEvent(...)` 返回的句柄自动收入 `ctx.subscriptions`，禁用或热卸载时宿主一键彻底释放所有 UI 槽位、监听器和后端 Sidecar，防内存泄漏。
3. **8 大标准贡献点（精准贴合 Figma × Linear 布局）**：
   `activityRail` · `workspaceSources` · `versionProviders` · `assetViewers` · `canvasTools` · `inspectorPanels` · `commands & menus` · `exporters & hooks`。

### 3.6 Tier 2 JSON-RPC 2.0 / MCP 协议性能铁律

为防止外部后端插件拖垮体验，协议层强制执行 3 条铁律：
1. **批量/流式返回**：目录扫描与 Diff 计算必须返回分页/批量数组或流式 Notification，**禁止单文件一次 RPC**。
2. **大二进制走路径引用**：图片、缩略图、PSD 预览图一律落盘到插件临时/缓存目录后只传 `filePath` 给宿主，**禁止在 JSON-RPC 中传 Base64 大图**。
3. **懒启动 + 空闲休眠**：仅当用户打开对应类型工作区时拉起进程；无监听任务的 Sidecar 超过 `idleTimeoutSec`（默认 5 分钟）自动温和终止释放内存。

---

## 4. V1 既有代码资产的复用与拆解映射表

无包袱重构 ≠ 盲目丢弃已经打磨好的高难度算法。以下是现有代码库的精确处置策略：

### 4.1 Rust 后端处置清单

| V1 现有文件 | 行数 | 处置策略 | V2 目标归属 |
|---|---:|---|---|
| [agent_review.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/agent_review.rs) | 6,910 | **抽取核心调度器与 CLI 适配，按模块拆小** | `crates/vexel-plugin-agent` |
| [review_export.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/review_export.rs) & [review_precheck.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/review_precheck.rs) | 4,567 | **抽取核心目录审核导出/预检逻辑，解耦 `VaultEngine`** | `crates/vexel-plugin-agent` + `vexel-plugin-review` |
| [ocr.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/ocr.rs) | 880 | **几乎原样迁移**（改为独立 `AssetHandler`/工具服务） | `crates/vexel-plugin-ocr` |
| [handler.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/handler.rs) & [psd_handler.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/psd_handler.rs) | 1,220 | **升级并复用**（解码、SVG `resvg`、dHash、留白计算、PSD 图层） | `crates/vexel-plugin-media` + `vexel-primitives` |
| [export_pipeline.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/export_pipeline.rs) | 631 | **复用核心管线**（透明裁边、4px 补齐、Unity `.meta` 九宫格回写、覆盖备份） | `crates/vexel-plugin-review` |
| [lint.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/lint.rs) / [report.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/report.rs) / [webhook.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/webhook.rs) / [analytics.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/analytics.rs) | 1,590 | **面向 `AssetRef` 轻量改造后复用** | `crates/vexel-plugin-review` |
| [storage.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/storage.rs) & [diff.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/diff.rs) | 659 | **复用 CAS 去重与重命名配对算法，解耦项目硬绑定** | `crates/vexel-plugin-snapshot` |
| [scanner.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/scanner.rs) & [watcher.rs](file:///d:/_work/github/file-storage/src-tauri/src/watcher.rs) | 1,345 | **拆分为两块**：通用目录遍历归 `vexel-plugin-local`；UNC 校验/防半图稳定窗口/定时巡检归 `vexel-plugin-nas` | `vexel-plugin-local` + `vexel-plugin-nas` |
| [db.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/db.rs) & [lib.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/lib.rs) & [models.rs](file:///d:/_work/github/file-storage/crates/artvault-core/src/models.rs) | 6,173 | **彻底拆解重构**（告别 2,400 行单体 `VaultEngine` 与大一统表结构，改为按插件分库/分命名空间表） | `vexel-kernel` + 各领域插件 |
| [commands.rs](file:///d:/_work/github/file-storage/src-tauri/src/commands.rs) & [lib.rs](file:///d:/_work/github/file-storage/src-tauri/src/lib.rs) | 3,244 | **彻底重写为精简宿主网关**（统一 `plugin_dispatch` + `vexel://` 协议 + 托盘） | `crates/vexel-desktop` |

### 4.2 前端 React 资产处置清单

| V1 现有模块 | 处置策略 | V2 目标归属 |
|---|---|---|
| [spineRuntime.ts](file:///d:/_work/github/file-storage/frontend/src/components/spineRuntime.ts) + `spine-webgl-3.8 ~ 4.3` | **完整复用核心运行时封装**，UI 外壳按 Figma×Linear 重写 | `plugins/viewer-spine` |
| [VisualDiffCanvas.tsx](file:///d:/_work/github/file-storage/frontend/src/components/VisualDiffCanvas.tsx) + [SliceInspectFrame.tsx](file:///d:/_work/github/file-storage/frontend/src/components/SliceInspectFrame.tsx) | **复用核心缩放/卷帘/像素差算法**，拆小为纯 Hook + 悬浮 HUD 组件 | `plugins/viewer-image-diff` |
| [NineSliceTools.tsx](file:///d:/_work/github/file-storage/frontend/src/components/NineSliceTools.tsx) / [AnnotationTools.tsx](file:///d:/_work/github/file-storage/frontend/src/components/AnnotationTools.tsx) / [OcrCanvasOverlay.tsx](file:///d:/_work/github/file-storage/frontend/src/components/OcrCanvasOverlay.tsx) | **抽取核心几何与合成逻辑**，注册为标准 `canvasTools` 叠层插件 | `plugins/tools-canvas` |
| [App.tsx](file:///d:/_work/github/file-storage/frontend/src/App.tsx) / [useVaultStore.ts](file:///d:/_work/github/file-storage/frontend/src/store/useVaultStore.ts) / [Sidebar.tsx](file:///d:/_work/github/file-storage/frontend/src/components/Sidebar.tsx) / [HeaderBar.tsx](file:///d:/_work/github/file-storage/frontend/src/components/HeaderBar.tsx) / [index.css](file:///d:/_work/github/file-storage/frontend/src/index.css) | **彻底废弃重写**（根治巨型 Store、硬编码 Tab 与浅色样式补丁） | `apps/desktop` + `packages/ui-kit` |
| [AssetBrowserPane.tsx](file:///d:/_work/github/file-storage/frontend/src/components/AssetBrowserPane.tsx) / [ChangeListPane.tsx](file:///d:/_work/github/file-storage/frontend/src/components/ChangeListPane.tsx) / [ProjectModal.tsx](file:///d:/_work/github/file-storage/frontend/src/components/ProjectModal.tsx) / [SettingsModal.tsx](file:///d:/_work/github/file-storage/frontend/src/components/SettingsModal.tsx) | **按新设计系统与虚拟列表重写**（拆分到对应插件中，单文件严格控制在 400 行内） | 各业务插件目录 |

---

## 5. 视觉体系落地规范（`extract-taste` 驱动）

在编写任何业务页面前，必须先完成设计系统冻结，确保全应用及外部插件视觉零割裂：

1. **提取与融合流程**：
   - 使用 `ibelick/skills/extract-taste` 对真实参考源（**Linear** 定深炭底色/发丝线/字阶/表格列表密度 + **Figma** 定画布舞台/左侧图标轨/顶部文档标签/悬浮 HUD 工具条/品红辅助线）进行像素级实测；
   - 融合产出正式的 **`taste/vexel/index.html`**（含 `:root` Design Tokens、3–6 条带数值的 Rules、Avoid 清单，以及 Palette / Fonts / Type Scale / Signature / 全部核心控件状态）。
2. **硬性视觉基线（Figma × Linear）**：
   - **底色体系（绝对无色偏）**：画布/主底 `#09090B` ~ `#141417`，侧栏/检视器 `#0E0E12`，浮层 HUD `#18181E`；禁用高饱和环境光污染审图色感。
   - **边界与圆角**：统一 `1px solid rgba(255, 255, 255, 0.08)` 发丝线；按钮/输入框 `6px`，浮层/弹窗 `10px`，画布艺术板 `0px`~`2px` 锐利边缘。
   - **文字与数字**：正文字色 `#EDEDEF` / `#8F9099` / `#5C5D66`（禁用纯白 `#FFFFFF` 大面积文本）；所有分辨率、体积、像素差、版本号强制 `tabular-nums` 等宽数字。
   - **主强调色克制使用**：冷蓝 `#3B82F6` / `#5E6AD2` 仅用于主操作与选中态；品红 `#FF4D8D` 专用于九宫格/画布参考线；语义状态仅用低干扰 `6px` 圆点或克制胶囊。
   - **全部沉淀至 `packages/ui-kit`**：Button、SegmentedControl、Tree、VirtualGrid、DataTable、InspectorSection、FloatingHud、CommandPalette、ContextMenu、Modal、Toast、Badge 全部一次封装到位，宿主和所有 L3 插件共用同一套原语。

---

## 6. 分阶段实施路线图（M0 → M6）与验收标准

严格执行 **“每个里程碑都可编译、可运行、可肉眼验收”** 的节奏，杜绝“憋大招半年跑不起来”：

### M0：分支隔离、视觉规范冻结与基础 UI Kit（预计 3–4 天）
- **核心任务**：
  1. 已将 V1 打包改动归档至 `main` 并切出独立 `v2` 重构分支。
  2. 执行 `extract-taste`（Linear + Figma 实测融合），产出并通过 `measure.mjs check` 验收的 `taste/vexel/index.html`。
  3. 搭建 Rust Workspace + 前端 Monorepo（`packages/ui-kit`、`packages/plugin-sdk`、`apps/desktop`），实现首批 Figma×Linear 基础组件与画廊验证页。
- **验收标准（DoD）**：浏览器打开 `taste/vexel/index.html` 通过零报错校验；`packages/ui-kit` 完整呈现深色组件状态；Monorepo 前后端冷构建绿灯通过。

### M1：L3 插件内核、权限网关与极简 Host Shell（预计 5–7 天）
- **核心任务**：
  1. 实现 `crates/vexel-kernel`（`AssetRef`、`WorkspaceConfig`、核心 Traits、`PluginManifest`、`CapabilityGatekeeper`、事件总线）与 `crates/vexel-primitives`（受控 `fs/image/kv/http` 原语）。
  2. 实现 `crates/vexel-desktop` 极简 Tauri 壳子：窗口/托盘、`vexel://asset/...` 与 `vexel://plugin/...` 双流式协议、唯一统一网关命令 `plugin_dispatch`。
  3. 实现 `apps/desktop`：Figma×Linear 主框架布局（左侧插件轨、顶部多工作区标签、中心舞台、右侧检视器）、`PluginLoader`（支持内置 + 外部动态 ESM + Import Map 共享 React/UIKit）、`Lazy Activation`、`PluginErrorBoundary`、命令面板 `Ctrl+K`、统一右键菜单、以及「插件管理器」设置页。
- **验收标准（DoD）**：主程序启动呈现全新 Figma×Linear 空工作台；可在插件管理器查看插件清单、开关插件且 UI 槽位实时热挂载/卸载；故意在测试插件里抛异常时仅局部面板报错降级、主窗口不崩溃；未授权的 `fs` 调用被 Rust 权限网关拦截并返回明确错误。

### M2：零配置本地直连体验 + 核心看图与视觉 Diff（预计 5–7 天）
- **核心任务**：
  1. 实现 `crates/vexel-plugin-local` + `crates/vexel-plugin-media`（复用 V1 图像/SVG 解码、dHash、缩略图缓存管线）。
  2. 实现 `plugins/workspace-local`：零配置启动台（支持拖入本地目录直接挂载工作区、拖入单文件直接检视、拖入 2 文件/2 目录直接拉起「临时对比会话」）。
  3. 实现 `plugins/viewer-image-diff`：**真虚拟化滚动资产网格**（万级缩略图 60fps 流畅滚动 + `Ctrl+滚轮` 无级缩放）+ 交互看图台 + 4 模式专业视觉 Diff（并排/卷帘/洋葱皮/像素差 + 同步缩放平移 + 十字光标 + 通道切换）。
- **验收标准（DoD）**：无需配置 NAS，拖入一个含 5,000+ 张图的本地美术目录秒开浏览，滚动流畅、内存稳定；拖入两张图 2 秒内进入 4 模式卷帘/像素差对比，视觉完全符合 `taste/vexel` 规范。

### M3：多格式专业预览与画布工具插件（预计 4–5 天）
- **核心任务**：
  1. 实现 `plugins/viewer-spine`（复用 V1 `spineRuntime.ts` 完整支持 Spine 3.8 / 4.0 / 4.1 / 4.2 / 4.3 播放、皮肤/动画切换、骨骼调试）。
  2. 实现 `plugins/viewer-rich-formats`（PSD/PSB 合成图与图层清单、`.ttf/.otf` 字体实时预览、序列帧播放、音视频与 JSON/文本预览）。
  3. 实现 `crates/vexel-plugin-ocr` + `plugins/tools-canvas`（以 `canvasTools` 悬浮 HUD 形式挂载：九宫格交互编辑 + 拉伸预览、涂鸦标注合成并写入剪贴板、本地 OCR 识别与选区叠层）。
- **验收标准（DoD）**：以上所有格式与工具在「本地直连目录」和「临时对比」中均可直接工作；在插件管理器关闭 Spine 或 OCR 插件后对应入口与工具条干净消失。

### M4：CAS 快照引擎、版本管理与 NAS 数据源插件（预计 6–8 天）
- **核心任务**：
  1. 实现 `crates/vexel-plugin-snapshot`（独立通用 SQLite WAL 快照表 + SHA-256 CAS 去重存储 + 大文件仅元数据防爆盘与按需补拉 + 跨版本 Diff 含重命名配对 `⇄`）。
  2. 实现 `crates/vexel-plugin-nas` + `plugins/workspace-nas`（UNC 中文长路径、断线检测、防半图稳定窗口、定时巡检 + 系统托盘通知 + 自动入库，创建 NAS 工作区时自动组合挂载 `vexel-plugin-snapshot`）。
  3. 实现 `plugins/versioning`（统一消费 `VersionProvider`：左侧版本时间线、当前基线 📌 切换、`From → To` 累积 Diff 清单、单文件跨版本演变历史）。
  4. 支持在「普通本地目录工作区」一键点击 **“启用本地快照版本管理”**，原地挂接 `vexel-plugin-snapshot` 获得全部版本能力。
- **验收标准（DoD）**：普通本地外包目录与 NAS 共享目录均可顺滑打快照、切基线、做跨版本累积视觉 Diff；停用 `workspace-nas` 插件时，软件仍是一个完整优雅的通用本地美术与快照工作台。

### M5：审核门禁、规范体检、AI Agent 联合审核与 V2 CLI（预计 6–8 天）
- **核心任务**：
  1. 实现 `crates/vexel-plugin-review` + `plugins/workflow-review`：独立审核门禁（`pending/approved/rejected/synced` + `J/K/A/R/S/Ctrl+Z` 键盘流，无版本本地目录也可打标导出）、切图 Lint 体检中心、资产治理、独立 HTML/Markdown 变更报告、Unity 同步管线（含 `.meta` 九宫格回写与覆盖备份）、Webhook。
  2. 实现 `crates/vexel-plugin-agent` + `plugins/workflow-agent`：迁移 V1 5 种本地 CLI（`OMP / Codex / Claude Code / Pi / agy`）自动检测、单图与整包目录联合审核、实时流监控面板。
  3. 实现 `crates/vexel-cli`：精简 V2 CLI（统一 `--workspace` 与 `--json` 输出，与桌面端共享 WAL 3 秒同步）。
- **验收标准（DoD）**：完整跑通「NAS/本地入库 → 人工/AI 联合审核放行 → 导出/同步至 Unity → CLI 回写状态桌面端实时刷新 → 推进基线」全闭环。

### M6：L3 外部生态闭环验证与发布打包（预计 4–5 天）
- **核心任务**：
  1. 实现 `crates/vexel-rpc-bridge`（Tier 2 Sidecar / JSON-RPC 2.0 / MCP 适配、批量协议、空闲休眠回收、崩溃隔离重启）。
  2. 独立编写并打包 **2 个真实外部 `.vpkg` 示例插件**：
     - `ext-plugin-hello-converter`（Tier 1 纯 ESM：拖入 `.vpkg` 安装，调用受控 `sdk.image` 原语批量转 WebP/压缩并注册右键菜单）；
     - `ext-plugin-git-bridge`（Tier 2 JSON-RPC Sidecar：连接本机 Git 仓库并实现 `SourceProvider + VersionProvider`，直接白嫖主软件全套版本时间线与视觉 Diff）。
  3. 实现插件市场静态索引源拉取（支持公司内网 HTTP / GitHub JSON）、本地开发目录热重载、以及 Windows NSIS 安装包构建脚本。
- **验收标准（DoD）**：外部 `.vpkg` 插件可不重新编译主程序、直接拖入主界面完成权限授权 → 热安装 → 生效 → 禁用/热卸载；通过性能红线基准检查；产出可安装 Release 包。

---

## 7. 性能红线与工程防翻车护栏

| 指标 / 约束 | V2 目标红线 | 保障手段 |
|---|---|---|
| **冷启动到首屏可交互** | **< 800 ms**（含 10 个官方插件 + 5 个懒加载外部插件） | 全员 `activationEvents` 懒激活；禁止启动时阻塞扫描磁盘 |
| **万级资产目录滚动** | **稳定 60 FPS**，内存增长平滑 | 强约束虚拟滚动（`@tanstack/react-virtual`）+ 缩略图分级 LRU 缓存 + 取消离屏请求 |
| **状态更新隔离** | 单项交互重绘仅限目标局部组件 | 废弃单一全局 Store；每个插件维护独立轻 Store + 精确 Selector |
| **代码文件规模约束** | 单个前端组件建议 ≤ 400 行，核心逻辑下沉纯 TS/Rust 模块 | 禁止再出现 V1 中 2,500 行单组件或 2,700 行 `commands.rs` |
| **外部插件容错** | 单插件异常/死循环不影响主工作台可用性 | 全槽位 `PluginErrorBoundary` + Rust 网关超时控制 + Sidecar 崩溃熔断 |
| **架构纯度检查** | 官方内置插件严禁反向 import `apps/desktop` 内部代码 | 通过 ESLint `no-restricted-imports` + Workspace 依赖边界在 CI 强制校验 |

---

## 8. 立即行动（M0 执行中）

1. **Git 现场整理与切分支**：已完成 V1 归档提交至 `main`，已切出 `v2` 分支；
2. **启动 `extract-taste` 视觉实测**：实测 **Linear + Figma** 真实视觉标杆，产出正式的 `taste/vexel/index.html` 规范画布；
3. **初始化 Vexel V2 Monorepo 骨架 + `@vexel/ui-kit` + `@vexel/sdk`**，随后无缝推进 M1。
