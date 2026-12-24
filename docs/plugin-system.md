# Vexel 插件架构与 UI 扩展开发规范

> 本文档定义 Vexel（v2）插件系统的核心边界、宿主能力 API、UI 布局与受控扩展点、权限安全模型以及外部 `.vpkg` 插件开发与打包规范。所有内置插件（Tier 0）与外部插件（Tier 1 / Tier 2）均遵循同一套契约。

---

## 1. 设计哲学与宿主 / 插件边界

Vexel 采用 **「微内核宿主 + L3 可插拔生态」** 架构。为了保证用户仅启用少量插件（例如仅使用「本地目录」）时界面依然简洁克制，系统严格执行以下铁律：

> **核心原则：「停用即消失」（Zero Hardcoding）**
>
> 1. 宿主外壳（`apps/desktop`）**只提供**通用布局框架、工作区上下文路由、设置弹窗容器、文件/缓存路径管理和权限网关；**不得硬编码**任何具体业务插件的面板、操作按钮或领域术语（如 CAS 快照校验、审核门禁、AI 审图等）。
> 2. 任何插件一旦在插件管理器中停用，其注册的所有导航视图、检视器卡片、画布工具、设置区块、命令和样式表必须通过 `ContributionRegistry.disposeByPlugin(pluginId)` 立即从界面消失。
> 3. **历史遗留数据例外规则**：若某插件停用后，其在本地数据目录中留下的物理文件（如历史快照对象或孤立文件）仍占用显著磁盘空间，宿主**仅在检测到真实磁盘残留时**，于设置弹窗底部展示一行**默认折叠的轻量提示**，允许用户按需展开回收空间或前往插件管理器重新启用对应插件；绝不向从未使用过该插件的用户暴露专业治理界面。

### 1.1 宿主壳层 vs. 插件职责划分

| 维度 | 宿主外壳（`apps/desktop` + `vexel-kernel` + `vexel-runtime`） | 业务插件（`plugins/*` / `examples/plugins/*`） |
| --- | --- | --- |
| **窗口与导航框架** | 顶部 38px 工作室菜单栏（文件/视图/窗口/布局/插件/帮助 + 工作区切换器 + 布局预设）、全自由 Dockview 停靠工作台（支持分屏/合并 Tab/浮窗/最大化/预设持久化）、分层右键菜单引擎 | 通过扩展点声明可停靠视图/面板、独立检视器 Tab、语义角色 (`roles`)、菜单项与作用域右键菜单 |
| **设置与存储管理** | 数据目录路径与迁移、缩略图缓存清理、通用 `StorageContributor` 指标/残留动作槽位 | 通过后端 `StorageContributor` 与前端 `registerSettingsSection` 贡献领域存储统计与维护动作 |
| **工作区与资产流** | 工作区注册表、`vexel://` 异步流式资源协议、路径防逃逸检查、L1 `vexel-media-core` | 实现具体数据源（本地目录 / NAS / Git）扫描、版本快照与业务工作流（通过 `ServiceRegistry` 组合） |
| **安全与容错** | Rust `CapabilityGatekeeper` 鉴权、`BackendPlugin` 自注册路由、`EventBus` 生命周期治理、`PluginErrorBoundary` 隔离 | 在单一事实源 `manifest.json` 中声明 `capabilities` 与 `activationEvents` |
| **共享运行时** | 暴露单例 `window.__VEXEL_SHARED__`（React / `@vexel/ui-kit` / `@vexel/sdk` / 图标懒加载） | 复用宿主共享依赖，领域 DTO 按需消费 `@vexel/contracts/*` |

### 1.2 L0–L4 整体架构拓扑

```mermaid
flowchart TB
    subgraph L4["L4 宿主适配器（薄外壳，零业务插件直连）"]
        Desktop["apps/desktop + crates/vexel-desktop (Tauri 2 IPC & vexel://)"]
        CLI["crates/vexel-cli (Headless CLI)"]
    end

    subgraph L3["L3 前端插件生态（统一消费 @vexel/sdk / @vexel/contracts / @vexel/ui-kit）"]
        T0["Tier 0 内置插件 (plugins/*/manifest.json 单一事实源，支持按需动态激活)"]
        T1["Tier 1 外部 ESM (.vpkg)"]
        T2["Tier 2 外部 Sidecar (.vpkg)"]
    end

    subgraph L2["L2 无头运行时 crates/vexel-runtime"]
        Router["BackendPlugin 动态命名空间路由"]
        SvcReg["ServiceRegistry (SnapshotService / StorageContributor)"]
        Bus["EventBus (进程内 Pub/Sub + HostEventSink + Worker 启停生命周期)"]
    end

    subgraph L1["L1 通用基础设施 & 无横向依赖的领域插件 Crates"]
        Infra["vexel-media-core / vexel-primitives / vexel-rpc-bridge"]
        Domain["vexel-plugin-* (local / media / snapshot / nas)"]
    end

    subgraph L0["L0 零业务微内核 crates/vexel-kernel"]
        Kernel["AssetRef / WorkspaceStore / PluginRegistry / CapabilityGatekeeper / Traits / EventBus / Path Helpers"]
    end

    Desktop & CLI --> Router
    T0 & T1 & T2 -->|"register*() / intents / events"| Desktop
    T0 & T1 & T2 -->|"ctx.host.call(ns, action)"| Router
    Router --> Domain & Infra
    Domain -->|"仅依赖 L0/L1，零横向互引"| Infra & Kernel
    SvcReg & Bus --> Kernel
```

---

## 2. UI 布局结构与受控扩展点

插件**不能**直接修改宿主 DOM 或随意覆盖全局 CSS，必须通过 `@vexel/sdk` 提供的受控扩展点将 React 组件声明式挂载到宿主指定区域。

### 2.1 工作台区域与槽位地图

```text
+-------------------------------------------------------------------------------------+
| [VX] 文件 视图 窗口 布局 插件 帮助 | [工作区切换器]          [布局预设 ▾] [搜索 Ctrl+K] |
+-------------------------------------------------------------------------------------+ <- Top Menu Bar (38px)
| [画廊] [对比舞台] [版本时间轴] [+] [□] [⋮]  || [资产遥测] [文件历史] [+] [□] [⋮]      |
+-------------------------------------------++----------------------------------------+
|                                           ||                                        |
|      自由停靠工作台 (Dockview Workbench)   ||      所有检视器与业务面板均为独立 Tab   |
|      · 任意层级水平 / 垂直分屏与拖拽调宽    ||      · 支持独立拆出、叠放、合并或悬浮   |
|      · 窗口内悬浮面板 (Floating Panel)     ||      · 右键 Tab 菜单 (拆分/悬浮/AddTab)|
|      · Shift+Space / 双击 Tab 最大化还原   ||      · when 不满足时保留 Tab 并提示空态 |
|                                           ||                                        |
+-------------------------------------------++----------------------------------------+
```

### 2.2 已提供的 15 类 UI / 路由扩展点

所有注册方法均挂载在 `PluginContext` 上，且返回值均为 `Disposable`，并由宿主自动追踪到 `ctx.subscriptions`，在插件停用或卸载时统一释放。

> **统一自由停靠面板与菜单扩展（向后兼容 `apiVersion: "1.0"`）**：
> - 既有 `registerActivityRail` 自动映射为 `workspace`/`tool` 类别的可停靠面板；既有 `registerInspectorPanel` 每一项自动映射为独立可停靠的检视器 Tab（默认成组停靠在右侧，可自由拆出/悬浮）。
> - **⑬ 通用可停靠面板 `ctx.registerDockPanel(panel)`**（配合 `manifest.contributes.dockPanels` 与 `onPanel:<id>` 懒激活）：直接注册带 `category` (`"workspace" | "inspector" | "tool"`)、`dock` 尺寸/位置提示、`when` 与 `emptyHint` 的原生停靠面板。
> - **⑭ 顶部菜单项 `ctx.registerMenuItem(item)`**（配合 `manifest.contributes.menus`）：向顶部 6 个标准菜单槽位（`file` / `view` / `window` / `layout` / `plugins` / `help`）按 `group` 与 `order` 注入菜单项，支持 `checked` / `disabled` / `when`。
> - **⑮ 作用域右键菜单项 `ctx.registerContextMenuItem(item)`**（配合 `manifest.contributes.contextMenus`）：按 `scope`（如 `panel.tab` / `dock.empty` / `asset.item` / `stage.canvas` / `folder.node` / `revision.item`）声明式注入右键菜单项；宿主通过 `ctx.host.showScopedContextMenu(scope, target, x, y, localEntries?)` 统一分组排序与防溢出渲染（`ContextMenuEntry` 增量支持 `submenu` 与 `checked`）。
> - **布局服务 `ctx.host.layout`**：提供 `getActivePanelId()`、`isPanelFocused(id)`、`isPanelOpen(id)`、`openPanel(id, opts)`、`closePanel(id)`、`focusPanel(id)`、`subscribe()`，便于插件在多面板同屏下精准隔离快捷键与跨面板联动。
> - **可调宽侧栏组件 `<ResizablePane>`**：由 `@vexel/ui-kit` 提供（并经 `window.__VEXEL_SHARED__.uiKit` 暴露给外部插件），便于插件内部侧栏支持拖拽调宽与双击重置。

#### ① 左侧主导航与工作台视图：`ctx.registerActivityRail(item)`

```ts
export interface ActivityRailRegistration {
  id: string;
  title: string;
  shortLabel?: string;    // 56px 左侧栏图标下方的紧凑短标签（2–4 字），默认截取 title
  hiddenInRail?: boolean; // 设为 true 时不常驻左侧导航栏，仅通过命令面板/Intent 访问
  roles?: ViewRole[];     // 语义角色（如 "gallery" / "stage" / "timeline" / "review" / "agent"）
  handlesIntents?: string[]; // 语义 Intent（如 "asset.openStage" / "workspace.openGallery"）
  icon: ReactNode;
  order?: number;         // < 80 位于主导航区；>= 80 位于左下角工具区；默认 100
  badge?: () => number | string | null;
  renderView: ComponentType<{ workspace: WorkspaceConfig | null }>;
}
```

- **渲染与保活机制**：用户访问过的视图会保持挂载（通过 CSS `hidden` 切换），确保目录树滚动位置、筛选条件和审核进度在切换页签时不丢失；一旦所属插件停用，视图立即卸载且宿主自动切回首个可用视图。
- **`order` 分段约定**：
  - `10–29`：核心资产浏览、检视舞台、版本时间轴
  - `30–49`：专业工作流（审核门禁、AI 审图）
  - `50–79`：第三方/外部工具插件（推荐范围）
  - `80–99`：底部系统与源管理类视图（如 NAS 源管理 `82`）

#### ② 专业文件检视器：`ctx.registerViewer(viewer)`

```ts
export interface ViewerRegistration {
  id: string;
  title: string;
  extensions: string[]; // 不含点或含点均可，如 ["ttf", "otf"] / ["skel.bytes"] / ["*"]
  priority?: number;    // 数值越大优先级越高，默认 0
  Component: ComponentType<ViewerProps>;
}
```

- **匹配规则**：通过 `ctx.host.contributions.matchViewers(asset)` 按 `priority` 降序匹配。支持复合扩展名（如 `skel.bytes`、`atlas.txt`）及通配符 `"*"`。
- **优先级分段约定**：
  - `90–100`：高专有二进制/富媒体格式（如 Spine `100`、字体/音视频 `90`）
  - `60–89`：通用格式或需启发式探测的格式（如 Spine JSON `70`、文本源码 `60`）
  - `0–59`：兜底/通用预览器

#### ③ 检视画布悬浮工具：`ctx.registerCanvasTool(tool)`

```ts
export interface CanvasToolRegistration {
  id: string;
  title: string;
  shortcut?: string;           // 舞台内单键快捷键，如 "9" / "a" / "o" / "f"
  icon?: ReactNode;
  order?: number;              // 默认 100，升序排列
  layer?: "image" | "stage";   // "image" 随画布缩放平移；"stage" 固定在舞台视口层
  tone?: "default" | "guide";  // HUD 按钮与画板徽标色调（如九宫格使用 "guide"）
  capturesArrowKeys?: boolean; // 设为 true 时激活期间接管左右方向键，避免舞台切图冲突
  when?: (asset: AssetEntry) => boolean;
  Overlay?: ComponentType<CanvasToolOverlayProps>;
  onToggle?: (active: boolean) => void;
}
```

- **互斥激活**：画布工具在同一时刻仅有一个 `activeCanvasToolId` 处于激活状态，通过 `ctx.host.contributions.getActiveCanvasToolId()` / `setActiveCanvasToolId(id)` 联动画布 HUD 与右侧 Inspector 面板。

#### ④ 右侧检视器折叠面板：`ctx.registerInspectorPanel(panel)`

```ts
export interface InspectorPanelRegistration {
  id: string;
  title: string;
  order?: number; // 默认 100，升序排列
  when?: (asset: AssetEntry | null, workspace: WorkspaceConfig | null) => boolean;
  Component: ComponentType<InspectorPanelProps>;
}
```

- **强烈建议**：务必在组件最外层使用 `@vexel/ui-kit` 的 `<InspectorSection title="..." ...>`，并合理编写 `when(asset, workspace)` 条件，避免在不相关资产类型下显示空面板。
- **`order` 分段约定**：`10` 基础元数据 → `20–29` 格式解析与审核状态 → `30–59` 画布工具与分析面板 → `60–79` 版本历史与外部插件面板。

#### ⑤ 全局命令与快捷键：`ctx.registerCommand(cmd)`

```ts
export interface CommandRegistration {
  id: string;       // 建议采用 "<pluginShort>.<action>" 命名空间，如 "versioning.openTimeline"
  title: string;    // 显示在 Ctrl+K 命令面板中的可读标题
  category?: string;
  shortcut?: string; // 如 "Ctrl O"（仅在含 Ctrl/Cmd/Alt 修饰键时全局拦截）
  run: () => void | Promise<void>;
}
```

#### ⑥ 设置弹窗扩展区块：`ctx.registerSettingsSection(section)`

用于向宿主设置弹窗（如「存储与缓存设置」）按需注入领域配置、磁盘统计或维护操作区块，实现「插件启用时可见、停用即消失」。

```ts
export type SettingsSectionScope = "storage" | "general";

export interface SettingsSectionProps {
  scope: SettingsSectionScope;
  storageInfo: StorageInfo | null;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  refreshStorageInfo: () => Promise<void>;
}

export interface SettingsSectionRegistration {
  id: string;
  title: string;
  scope: SettingsSectionScope;
  order?: number; // 默认 100，升序排列
  /** 声明该区块接管的宿主领域标识（如 ["cas-snapshots"]），用于抑制宿主重复的兜底提示 */
  handles?: string[];
  when?: (storageInfo: StorageInfo | null) => boolean;
  Component: ComponentType<SettingsSectionProps>;
}
```

- **参考样板**：[`plugins/versioning/src/CasStorageSettingsSection.tsx`](../plugins/versioning/src/CasStorageSettingsSection.tsx) 演示了如何将 CAS 快照容量统计、孤立对象监测、快速/全量 SHA-256 校验与安全 GC 作为插件扩展区块注册到 `scope: "storage"`，并声明 `handles: ["cas-snapshots"]`。
- **互斥锁与刷新协作**：插件区块在执行耗时操作（如全量校验或清理）时调用 `props.setBusy(true)`，宿主会自动禁止误触关闭弹窗并禁用冲突按钮；操作完成后调用 `await props.refreshStorageInfo()` 刷新全局磁盘用量。

#### ⑦ 顶部工作区切换器动作：`ctx.registerWorkspaceAction(action)`

用于向顶部 `WorkspaceSwitcher` 下拉菜单贡献数据源创建/接入入口，避免宿主硬编码具体数据源（如本地目录、NAS、Git 等）。

```ts
export interface WorkspaceActionRegistration {
  id: string;
  title: string;
  icon?: ReactNode;
  order?: number;    // 默认 100，升序排列
  primary?: boolean; // 设为 true 时同时作为下拉菜单顶部快捷入口
  when?: () => boolean;
  run: () => void | Promise<void>;
}
```

#### ⑧ 工作区工具栏动作：`ctx.registerToolbarAction(action)`

用于向画廊等工作区顶栏动态注入插件专属操作按钮（例如版本插件仅在启用时向资产画廊注入「启用本地快照 / 打快照」按钮）。

```ts
export type WorkspaceToolbarScope = "gallery";

export interface WorkspaceToolbarActionProps {
  workspace: WorkspaceConfig;
  refreshWorkspace: () => Promise<void>;
}

export interface WorkspaceToolbarActionRegistration {
  id: string;
  scope: WorkspaceToolbarScope;
  order?: number;
  when?: (workspace: WorkspaceConfig) => boolean;
  Component: ComponentType<WorkspaceToolbarActionProps>;
}
```

#### ⑨ 资产上下文菜单动作：`ctx.registerAssetAction(action)`

用于向资产画廊右键菜单按条件注入单资产动作（如版本插件的「补拉快照版本实体」或第三方格式转换快捷操作）。

```ts
export interface AssetActionContext {
  workspace: WorkspaceConfig | null;
  asset: AssetEntry;
  updateAsset: (updated: AssetEntry) => void;
}

export interface AssetActionRegistration {
  id: string;
  label: string | ((ctx: AssetActionContext) => string);
  icon?: ReactNode;
  order?: number;
  danger?: boolean;
  when?: (asset: AssetEntry, workspace: WorkspaceConfig | null) => boolean;
  run: (ctx: AssetActionContext) => void | Promise<void>;
}
```

#### ⑩ 工作区来源元信息：`ctx.registerWorkspaceSourceMeta(meta)`

向顶部 `WorkspaceSwitcher` 贡献工作区来源类型（`sourceKind`）的图标与选中行为（例如 `local`、`adhoc`、`nas`），宿主不再硬编码任何具体来源分支。

#### ⑪ 工作区徽章：`ctx.registerWorkspaceBadge(badge)`

向顶部 `WorkspaceSwitcher` 贡献条件徽章（例如版本插件仅在启用时为 `versionProvider === "snapshot"` 的工作区渲染 `CAS` 徽章）。

#### ⑫ 语义 Intent 处理器：`ctx.registerIntent(intent, handler)`

用于跨插件动作解耦（如 `review.applyVerdict`），调用方通过 `ctx.host.intents.canHandle(intent)` 与 `ctx.host.intents.invoke(intent, payload)` 协作，严禁跨插件硬编码探测 `hasView("...")` 或直接调用其他插件的后端写入接口。

### 2.3 规划中的后续扩展点（Roadmap）

以下扩展点将在后续里程碑按需开放，届时遵循相同的 `Disposable` + `ErrorBoundary` 契约：

| 规划扩展点 | 目标位置 | 典型用途 |
| --- | --- | --- |
| `registerStatusBadge` | 画廊缩略图卡片角标 / 列表行状态列 | 按插件启停动态渲染审核状态圆点、AI 风险标记或版本变更角标 |
| 声明式 `contributes.contextMenus` | 配合 `manifest.json` 静态声明 | 懒加载插件在激活前即可在右键菜单占位展示 |

### 2.4 内置与精选扩展插件注册全景表

**核心内置插件（主仓 Tier 0，4 个）：**

| 插件 ID | 名称 | ActivityRail (`order`) | InspectorPanel (`order`) | Viewer (`priority`) | CanvasTool (`order`) | Settings / Action 扩展 |
| --- | --- | --- | --- | --- | --- | --- |
| `vexel.workspace.local` | 本地目录与零配置启动台 | `launchpad` (`10`) | — | — | — | WorkspaceAction: `open-folder` (`10`), `compare-files` (`30`), `compare-folders` (`40`) |
| `vexel.viewer.image-diff` | 图像画廊与 4 模式视觉 Diff | `image-diff` (`20`) | `image-diff.telemetry` (`10`) | — | — | — |
| `vexel.versioning` | CAS 快照与版本时间轴 | `versioning` (`25`) | `file-history` (`60`) | — | — | SettingsSection: `cas-governance` (`storage`/`20`); ToolbarAction: `gallery-snapshot` (`20`); AssetAction: `hydrate` (`20`) |
| `vexel.workspace.nas` | NAS 共享目录同步源 | `nas-sync` (`82`) | — | — | — | WorkspaceAction: `bind-source` (`20`) |

**精选外部扩展插件（托管于 `leohu-hcl/vexel-plugins`，共 11 个 `.vpkg` 按需安装与热更新）：**

| 插件 ID | 形态 | 名称 | 主要扩展点 |
| --- | --- | --- | --- |
| `vexel.viewer.rich-formats` | Tier 1 ESM | 多格式专业预览 | Viewer `rich-font`/`audio`/`video` (`90`), `rich-text` (`60`); Inspector `psd-layers` (`20`); CanvasTool `sequence-player` (`40`, `stage`) |
| `vexel.tools.canvas` | Tier 1 ESM | 画布专业工具套件 | CanvasTool `nine-slice` (`10`), `annotation` (`20`); Inspector `nine-slice` (`30`), `annotation` (`40`); Intent `canvas.queryNineSlices` |
| `vexel.tools.ocr` | Tier 2 Rust Sidecar | PP-OCRv5 离线文字识别 | CanvasTool `ocr` (`30`); Inspector `ocr` (`50`) |
| `vexel.workflow.review` | Tier 2 Rust Sidecar | 审核门禁与交付报告 | ActivityRail `workflow-review` (`30`); Inspector `workflow-review.gate` (`25`); Intent `review.applyVerdict` / `review.batchApplyVerdict` / `review.queryRecords`; Storage Settings |
| `vexel.tools.lint` | Tier 2 Rust Sidecar | 切图体检与资产治理 | ActivityRail `tools-lint` (`32`); Inspector `tools-lint.asset` (`28`); Intent `lint.queryLastReport` |
| `vexel.export.unity` | Tier 2 Rust Sidecar | Unity 资产导出与同步管线 | ActivityRail `export-unity` (`42`); AssetAction `export-unity.sync-single` (`35`); Storage Settings |
| `vexel.tools.webhook` | Tier 2 Node Sidecar | 群机器人 Webhook 通知中心 | General Settings `tools-webhook.settings` (`40`); Intent `notify.send` / `notify.isConfigured`（零侧栏干扰） |
| `com.leohu.nas-push` | Tier 2 Node Sidecar | 本地资产推送到 NAS | ActivityRail `nas-push` (`40`)、画廊工具栏 & 右键单文件推送 |
| `vexel.workflow.agent` | Tier 2 Node Sidecar | AI Agent 多 CLI 联合审图 | ActivityRail `workflow-agent` (`35`)、InspectorPanel `workflow-agent.inspect` (`30`) |
| `vexel.viewer.spine` | Tier 1 ESM | Spine 3.8–4.3 WebGL 播放器 | Viewer `spine-webgl` (`100`), `spine-webgl-json` (`70`) |
| `vexel.tools.diagnostics` | Tier 1 ESM | L3 插件沙箱自检面板 | ActivityRail `diagnostics` (`90`, 仅 `Ctrl+K` 入口) |

### 2.5 视觉规范与 UI 红线

Vexel 遵循 **Linear × Figma 暗色工业级视觉语言**（定义于 [`packages/ui-kit/src/tokens.css`](../packages/ui-kit/src/tokens.css)）：

- **优先复用 `@vexel/ui-kit` 组件**：
  - 表单与按钮：`Button`, `Input`, `Textarea`, `Select`, `Checkbox`, `Slider`, `NumericField`, `SegmentedControl`, `Kbd`
  - 工作室骨架：`ViewHeader`, `InspectorSection`, `FloatingHud`, `HudButton`, `HudDivider`, `IconRailButton`, `StatusPill`, `EmptyState`
  - 模态确认：`ConfirmDialog`, `PermissionDialog`
- **使用语义 Design Tokens**（严禁写死亮色背景或随意引入高饱和渐变）：
  - 层级表面：`bg-vx-ground` (`#08090a`) → `bg-vx-rail` (`#0f1011`) → `bg-vx-surface` (`#131416`) → `bg-vx-canvas` (`#191a1d`) → `bg-vx-hud` (`#1d1e22`) → `bg-vx-elevated` (`#23252a`)
  - 文字与边框：`text-vx-ink`, `text-vx-ink-soft`, `text-vx-ink-muted`, `border-vx-line`, `border-vx-line-strong`
  - 语义强调：`vx-accent`（主 CTA `#5e6ad2`）、`vx-studio`（交互高亮 `#0d99ff`）、`vx-guide`（九宫格切线 `#ff4d8d`）、`vx-ok` / `vx-warn` / `vx-danger`
  - 排版工具类：`.vx-display`（标题）、`.vx-mono`（等宽数字与路径，启用 `tabular-nums`）、`.vx-eyebrow`（10px 全大写小节标题）、`.vx-checkerboard`（透明通道棋盘格）
- **开发红线（严禁违反）**：
  1. 禁止在插件中直接操作宿主容器 DOM（如 `document.querySelector('header')`）或向全局注入无前缀样式。
  2. 禁止在 `apps/desktop` 宿主壳层中写死针对特定 `pluginId` 的 UI 分支或文案。
  3. 禁止通过 `ctx.host.call` 返回 Base64 编码的大图片；所有图片/媒体预览必须通过 `ctx.host.assetUrl(kind, ref)` 经由 `vexel://` 流式加载。
  4. 外部插件禁止将第二份 `react` / `react-dom` 打包进 bundle，必须从 `window.__VEXEL_SHARED__` 解构。

---

## 3. 宿主能力 API（`PluginContext` 与 `ctx.host.*`）

每个插件的 `activate(ctx: PluginContext)` 会收到由宿主构造的独立上下文对象（定义见 [`packages/plugin-sdk/src/index.ts`](../packages/plugin-sdk/src/index.ts)）：

### 3.1 `ctx` 顶层属性

| 属性 / 方法 | 说明 |
| --- | --- |
| `ctx.pluginId` | 当前插件唯一 ID（后端鉴权以此为调用方身份） |
| `ctx.manifest` | 插件清单只读副本（含自动提取的 `manifestL10n`） |
| `ctx.i18n` | 插件独立命名空间多语言服务（`t`、`bind`、`registerMessages`、`useTranslation`），停用时自动释放 |
| `ctx.subscriptions` | `Disposable[]`，插件也可手动 `push` 自定义清理器，停用时宿主自动逐一 `dispose()` |
| `ctx.register*` | 12 类受控 UI/命令/Intent 扩展点注册函数（标题字段支持 `LocalizedText = string \| (() => string)` 免重启热切换） |

### 3.2 `ctx.host` 核心方法

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `call` | `call<T>(namespace, action, payload?) => Promise<T>` | 通过 Rust `CapabilityGatekeeper` 发起受权后端调用 |
| `assetUrl` | `assetUrl(kind: "thumb" \| "preview" \| "raw", ref: AssetRef) => string` | 生成异步 `vexel://asset/{kind}/...` 流式 URL，自动适配 `disk` / `cas` / `virtual` 三种 `AssetLocator` |
| `toast` | `toast(kind: "info" \| "success" \| "error", message: string) => void` | 在工作台右下角弹出非阻断通知 |
| `pickFolder` | `pickFolder(title?) => Promise<string \| null>` | 唤起系统原生目录选择器 |
| `pickFiles` | `pickFiles(title?, multiple?) => Promise<string[]>` | 唤起系统原生文件选择器 |
| `saveFile` | `saveFile(title?, defaultPath?) => Promise<string \| null>` | 唤起系统原生保存路径对话框 |
| `onEvent` | `onEvent<T>(eventName, listener) => Disposable` | 订阅 Tauri 宿主实时推送事件（自动登记到 `ctx.subscriptions`） |
| `focusView` / `goBack` / `getPreviousViewId` | 视图路由控制 | 切换当前主舞台激活的 `ActivityRail` 视图或返回上一视图 |
| `showContextMenu` | `showContextMenu(x, y, entries) => void` | 在鼠标坐标唤起宿主统一风格的右键菜单 |
| `isOverlayOpen` | `isOverlayOpen() => boolean` | 查询当前是否有宿主弹窗（命令面板/插件管理器/存储设置）、右键菜单或对话框打开，供插件安全抑制快捷键而无需探测宿主 DOM |
| `disablePlugin` | `disablePlugin(pluginId) => Promise<void>` | 请求停用故障插件（仅允许内置宿主槽位或插件自停用，外部插件不可跨停用其他插件） |
| `openStorageSettings` / `openSettings` | `openSettings(scope?: "general" \| "storage") => void` | 打开宿主设置弹窗并定位到指定分页（保留 `openStorageSettings()` 兼容） |
| `getStorageDir` | `getStorageDir() => Promise<string \| null>` | 读取当前生效（或已配置）的本地数据根目录路径 |

### 3.3 `ctx.host` 响应式子服务

- **`ctx.host.locale`**：`get()`, `getPreference()`, `listSupported()`, `subscribe(listener)`, `formatDate(input, opts?)`, `formatNumber(val, opts?)`, `compareText(a, b)` —— 宿主流式语言偏好与原生 `Intl` 格式化原语

- **`ctx.host.workspaces`**：`list()`, `activeId()`, `setActive(id)`, `refresh()`, `remove(id)`, `rename(id, name)`, `subscribe(listener)`
- **`ctx.host.selection`**：`getAsset()`, `setAsset(asset)`, `getCompare()`, `setCompare(pair)`, `openInspect(asset, list?)`, `openCompare(pair)`, `getInspectList()`, `stepInspect(-1 | 1)`, `getPreviewOverride()`, `setPreviewOverride(override)`, `subscribe(listener)`
- **`ctx.host.contributions`**：`hasView(viewId)`, `hasRole(role)`, `findViewByRole(role)`, `listViews()`, `listViewers()`, `matchViewers(asset)`, `listCanvasTools()`, `listWorkspaceActions()`, `listWorkspaceSources()`, `listWorkspaceBadges()`, `listToolbarActions(scope)`, `listAssetActions()`, `getActiveCanvasToolId()`, `setActiveCanvasToolId(toolId)`, `subscribe(listener)`
- **`ctx.host.events`**：`emit(topic, payload)`, `on(topic, listener)` —— 前端插件事件总线（替代 `window.dispatchEvent(new CustomEvent(...))`，订阅自动纳入 `ctx.subscriptions`）
- **`ctx.host.intents`**：`canHandle(intent)`, `invoke(intent, payload?)`, `request<TRes>(intent, payload?)` —— 语义 Intent 路由器（自动触发 `onIntent:<intent>` 按需激活；`invoke` 执行单向触发，`request` 支持带返回值的只读跨插件查询，向下兼容 `apiVersion: "1.0"`）

> **注意**：`workspaces.subscribe`、`selection.subscribe` 和 `contributions.subscribe` 返回的 `Disposable` 在 React 组件卸载时应在 `useEffect` 清理函数中调用 `dispose()`（或在模块级注册时推入 `ctx.subscriptions`）。

### 3.4 宿主实时事件目录（`ctx.host.onEvent`）

| 事件名 | 触发来源 | Payload 类型 / 说明 |
| --- | --- | --- |
| `vexel://large-cache-progress` | `asset.cacheLargeFile` | `LargeCacheProgressEvent`（大文件单槽下载实时字节/速度/百分比进度） |
| `vexel:nas-poll-event` | NAS 后台巡检线程 | `NasPollResult`（仅当 `vexel.workspace.nas` 启用时触发） |

---

## 4. 权限安全模型与后端能力矩阵

### 4.1 9 项系统能力（`Capability`）

所有插件（**包含 Tier 0 内置插件与外部 `.vpkg` 插件**）在每次 `ctx.host.call` 时均由 Rust `CapabilityGatekeeper::require(plugin_id, cap)` 强制校验其声明并获批的能力；此外，`snapshot.*`、`nas.*` 领域命名空间同时受所属核心插件启用状态守卫（停用后对应后端路由与后台监听均立即停止工作）。外部插件安装前还必须通过宿主 `PermissionDialog` 经用户逐项授权并持久化至 `PluginRegistry`。

| Capability | 风险级别 | 权限说明 |
| --- | --- | --- |
| `assets:read` | 低 (`low`) | 读取已打开工作区的资产索引、缩略图、快照历史与路径解析原语 |
| `storage:plugin-kv` | 低 (`low`) | 读写插件自身按 `plugin_id` 严格隔离的 SQLite KV 存储 |
| `image:primitives` | 低 (`low`) | 调用宿主 Rust 图像探测、像素差、PSD 解析/图层合成与格式转换 |
| `clipboard:write` | 低 (`low`) | 向系统剪贴板写入文本或合成对比图片 |
| `ui:toast` | 低 (`low`) | 在右下角弹出通知提示 |
| `fs:workspace-read` | 受限 (`scoped`) | 遍历或读取**已授权工作区目录内**的文件（Rust 强制防 `..` 路径逃逸） |
| `http:fetch` | 受限 (`scoped`) | 发起受控网络请求（Webhook 通知、OCR 离线模型下载等） |
| `fs:workspace-write` | 高 (`high`) | 向工作区子目录或用户选定路径写入导出文件（如图片批量转换、Unity 同步、报告导出） |
| `process:sidecar` | 高 (`high`) | 拉起插件自带的 Tier 2 进程外 Sidecar，或调度本地 AI Agent CLI |

### 4.2 后端 `namespace.action` 完整路由表

前端插件通过 `ctx.host.call(namespace, action, payload)` 调用以下受控后端原语与领域服务：

| Namespace | Action | 所需 Capability | 说明 |
| --- | --- | --- | --- |
| **`kv`** | `get`, `set`, `delete`, `listKeys` | `storage:plugin-kv` | 插件私有隔离 SQLite KV 存储（不同插件间不可互相读写） |
| **`fs`** | `listDir`, `readText` | `fs:workspace-read` | 仅限工作区根目录内路径；`readText` 限制 `<= 4 MB` |
| **`image`** | `probe` | `image:primitives` | 快速探测工作区图片宽高、格式、体积与 SHA-256 |
| **`image`** | `convert` | `image:primitives` + `fs:workspace-write` | 批量转换为 WebP / PNG / JPEG（可选最大边长缩放），受路径清洗保护 |
| **`local`** | `openFolder`, `scan`, `createAdhocDiff`, `loadAdhocDiff` | `fs:workspace-read` | 本地目录直连扫描、大文件缓存状态标注与临时双图/双目录对比 |
| **`asset`** | `exportFile`, `cacheLargeFile`, `evictLargeCache` | `assets:read` | 导出原文件到本地路径、大文件单槽下载缓存（带进度事件）与缓存清理 |
| **`asset`** | `resolvePath`, `collectEntries` | `assets:read`（`materializePreview` 额外需 `image:primitives`） | 受控解析工作区/CAS 资产绝对路径（可选通过 `MediaCache` 物化 PSD/PSB/SVG 预览图）或收集工作区资产清单（`relPath`/`absPath`/`sizeBytes`/`sha256`）供外部 Sidecar 使用 |
| **`media`** | `pixelDiff`, `inspectPsd`, `renderPsdLayers` | `image:primitives` | 像素差计算（支持 `__ext:<pluginId>` 指向插件 `.cache/` 内的虚拟资产）、PSD/PSB 结构解析与实时图层显隐合成（均通过 `vexel://` 流式返回，零 Base64） |
| **`snapshot`** | `config`, `listRevisions`, `getBaseline`, `listEntries`, `diff`, `fileHistory`, `stats`, `verifyCas` | `assets:read`（需 `vexel.versioning` 已启用） | 读取快照版本、跨版本 Diff、单文件演变历史与 CAS 完整性校验 |
| **`snapshot`** | `attach`, `preview`, `create`, `setBaseline`, `hydrate`, `gcCas` | `fs:workspace-read`（需 `vexel.versioning` 已启用） | 关联工作区快照、扫描变更、创建 CAS 去重快照、锁定基线、大文件按需补拉与孤立对象 GC |
| **`nas`** | `checkHealth`, `addWorkspace`, `updateSettings`, `pollNow`, `pollAll` | `fs:workspace-read`（需 `vexel.workspace.nas` 已启用） | Windows UNC 路径规范化、断线延迟探活、配置保存与主动巡检 |
| **`rpc`** | `<任意自定义方法名>` | `process:sidecar` | Tier 2 插件专属：将调用转发至插件自带的 JSON-RPC 2.0 Sidecar 进程（支持 Node/Python 脚本及原生 Rust/Go 二进制，如 `vexel.tools.ocr`、`vexel.workflow.review`、`vexel.tools.lint`、`vexel.export.unity`、`vexel.tools.webhook`、`com.leohu.nas-push`、`vexel.workflow.agent`） |

### 4.3 运行时崩溃隔离

所有插件贡献的视图、检视器面板、设置区块均包裹在 [`PluginErrorBoundary`](../apps/desktop/src/runtime/PluginErrorBoundary.tsx) 中：
- 单个插件抛出渲染异常时，仅该槽位降级为错误卡片（显示 `pluginId @ slotName` 与异常堆栈），**不会导致 Vexel 主界面白屏**。
- 用户可在错误卡片上点击「重新渲染面板」重试，或一键「禁用此插件」立即隔离故障。

---

## 5. 插件分级、`manifest.json` 规范与生命周期

### 5.1 三级插件形态（Tier 0 / 1 / 2）

| 等级 | `tier` 值 | 适用场景 | 前端加载方式 | 后端运行方式 |
| --- | --- | --- | --- | --- |
| **Tier 0 内置插件** | `"built_in"` | 核心工作台底座模块（4 个） | 统一以 `plugins/*/manifest.json` 为单一事实源；随启动激活或通过 `() => import(...)` + `activationEvents` 按需懒激活 | 进程内 `BackendPlugin` 自注册到 `vexel-runtime`，仍经由 `CapabilityGatekeeper` 鉴权 |
| **Tier 1 外部纯 ESM** | `"external_esm"` | 90% 第三方工具插件（批量处理、格式检查、自定义预览器、报告导出等） | 经 `vexel://plugin/{id}/{entry}` 原生 ESM 动态加载，消费 `window.__VEXEL_SHARED__` | 复用宿主 Rust 原语（`kv` / `fs` / `image` 等）或浏览器 WASM/Worker |
| **Tier 2 外部 Sidecar** | `"external_bridge"` | 需要对接外部系统或私有 SDK（Git、Perforce、SVN、DCC、内部中台等） | 同 Tier 1 | 独立进程外 JSON-RPC 2.0 stdio Sidecar，通过 `ctx.host.call("rpc", method, params)` 调用 |

### 5.2 `manifest.json` 完整 Schema

```json
{
  "id": "com.example.my-plugin",
  "name": "我的美术工具插件",
  "version": "1.0.0",
  "apiVersion": "1.0",
  "tier": "external_esm",
  "author": "Team Name",
  "description": "一句话说明插件用途",
  "frontend": {
    "entry": "frontend/index.mjs",
    "style": "frontend/style.css"
  },
  "backend": {
    "protocol": "jsonrpc-stdio",
    "entry": {
      "windows-x86_64": "backend/server.mjs",
      "macos-aarch64": "backend/server.mjs",
      "linux-x86_64": "backend/server.mjs",
      "any": "backend/server.mjs"
    },
    "idleTimeoutSec": 180,
    "provides": ["sourceProvider", "versionProvider"]
  },
  "locales": {
    "default": "zh-CN",
    "supported": ["zh-CN", "en"],
    "dir": "locales"
  },
  "activationEvents": ["onStartup"],
  "capabilities": ["assets:read", "fs:workspace-read", "ui:toast"],
  "contributes": {
    "activityRail": [{ "id": "my-view", "title": "我的视图", "order": 60 }],
    "inspectorPanels": [{ "id": "my-panel", "title": "我的检视面板", "order": 45 }],
    "settingsSections": [{ "id": "my-settings", "title": "扩展存储设置", "scope": "storage", "order": 50 }],
    "commands": [{ "id": "my.open", "title": "打开我的插件视图" }]
  }
}
```

- `id` 校验规则：由 `vexel_kernel::validate_plugin_id` 校验，建议使用反向域名格式（小写字母、数字、`.`、`-`、`_`，不得含路径分隔符）。
- `apiVersion`：当前固定为 `"1.0"`（`CURRENT_PLUGIN_API_VERSION`）。
- `frontend.style`（可选）：宿主激活时动态注入 `<link data-vexel-plugin="<id>">`，停用时自动从 `<head>` 移除。

### 5.3 Tier 1 共享运行时：`window.__VEXEL_SHARED__`

外部 ESM 插件无需自带 React 或 UI 组件库，直接从全局单例解构（定义于 [`apps/desktop/src/runtime/sharedModules.ts`](../apps/desktop/src/runtime/sharedModules.ts)）：

```js
const { react: React, reactDom, reactJsxRuntime, uiKit, sdk, loadIcons } = window.__VEXEL_SHARED__;
const { createElement: h, useState, useEffect } = React;
const { Button, Input, InspectorSection, StatusPill } = uiKit;
```

如需 `lucide-react` 图标，可异步调用 `const icons = await loadIcons();`（按需懒加载，不增加宿主冷启动体积）。

### 5.4 Tier 2 Sidecar 协议与零 Base64 铁律

- **通信协议**：标准换行分隔的 JSON-RPC 2.0 over `stdin`/`stdout`（请求 `{ jsonrpc: "2.0", id, method, params }`，响应 `{ jsonrpc: "2.0", id, result | error }`）。
- **运行环境与保活**：宿主拉起 Sidecar 时注入 `VEXEL_PLUGIN_DIR` 指向插件目录；后台 Reaper 每 30 秒扫描一次，超过 `idleTimeoutSec`（默认 300 秒）无调用则自动终止进程释放内存，下次调用时按需冷启。
- **二进制资产零 Base64 铁律**：严禁在 JSON-RPC 响应中内联 Base64 图片。Sidecar 应将二进制文件物化至 `${VEXEL_PLUGIN_DIR}/.cache/...` 并返回相对路径 `cacheRelPath`，前端构造如下 `AssetRef` 交由宿主 `vexel://` 流式解码与缩略图缓存：
  ```js
  const assetRef = {
    workspaceId: `__ext:${ctx.pluginId}`,
    relPath: cacheRelPath, // 必须位于 .cache/ 下（如 ".cache/compare/remote.png"）
    locator: { kind: "virtual", pluginId: ctx.pluginId, uri: cacheRelPath },
  };
  const previewUrl = ctx.host.assetUrl("preview", assetRef);
  ```
- **热升级保留数据约定**：插件运行期状态与缓存应分别写入 `${VEXEL_PLUGIN_DIR}/.data/` 与 `${VEXEL_PLUGIN_DIR}/.cache/`。宿主在 `install_vpkg` 覆盖升级同 ID 插件时会自动先停用旧 Sidecar 并保留 `.data/` 与 `.cache/` 目录（同时拒绝 `.vpkg` 压缩包直接包含 `.data/` 或 `.cache/` 条目）。

### 5.5 插件生命周期

1. **发现与登记**：启动时 `PluginRegistry` 加载内置清单与本地已安装外部插件记录（`enabled` 与 `approvedCapabilities`）。
2. **激活**：`activationEvents` 为空、包含 `"onStartup"` 或 `"*"` 时随启动自动激活；否则保持 `lazy` 状态，并在以下宿主事件发生时由 `activateByEvent(event)` 按需唤醒：
   - `onView:<viewId>`：切换至目标视图时
   - `onCommand:<commandId>`：在 `Ctrl+K` 命令面板中执行懒加载插件声明的命令时
   - `onIntent:<intent>`：调用 `ctx.host.intents.invoke(intent)` 时
   - `onFileExt:<ext>` / `onAssetKind:<kind>`：选中对应扩展名（含复合扩展名如 `skel.bytes`）或资产类别时
   - `onWorkspaceSource:<sourceKind>`：切换至对应数据源类型工作区时
3. **运行**：调用 `plugin.activate(ctx)`，所有扩展点注册和 `onEvent` 订阅自动纳入 `subscriptions`。
4. **停用 / 热重载 / 卸载**：
   - 若为 Tier 2 插件，先停止其 Sidecar 进程；
   - 执行 `await plugin.deactivate?.()`；
   - 释放所有 `subscriptions` 中的 `Disposable`；
   - 移除动态注入的 `<link>` 样式表；
   - 调用 `useContributionRegistry.getState().disposeByPlugin(pluginId)` 彻底清除所有 UI 贡献；
   - 热重载时自动附带 `?t=${Date.now()}` 绕过浏览器 ESM 模块缓存重新加载。

### 5.6 多语言（i18n / l10n）插件开发规范

Vexel 提供面向 Tier 0 / Tier 1 / Tier 2 全生态的零依赖多语言底层支持，且对旧版 `apiVersion: "1.0"` 插件 100% 向后兼容：

1. **目录与清单声明（推荐）**：在插件根目录下创建 `locales/zh-CN.json`、`locales/en.json`，并在 `manifest.json` 中声明 `"locales": { "default": "zh-CN", "supported": ["zh-CN", "en"], "dir": "locales" }`。
   - JSON 内的保留字段 `"$manifest"`（如 `"name"`, `"description"`, `"contributes.activityRail.<id>.title"`）会在插件未安装/未激活前由 Rust `PluginRegistry` 自动提取，供权限弹窗、插件管理器与懒加载命令面板使用；
   - 其余字段自动注入当前插件隔离的 `ctx.i18n` 命名空间，停用时随 `disposeByPlugin` 自动释放。
2. **极简单文件内联注册**：若不希望拆分 JSON 文件，可在 `activate(ctx)` 中直接调用 `ctx.i18n.registerMessages({ "zh-CN": {...}, en: {...} })`。
3. **免重启即时热切换**：
   - 注册扩展点时用 `title: ctx.i18n.bind("view.title")`（返回惰性求值函数 `() => string`），用户切换语言时宿主自动刷新标题且**不重置视图状态**；
   - React 组件内调用 `const { t, formatDate, formatNumber, compareText } = ctx.i18n.useTranslation()` 即可自动响应式重渲染。
4. **Tier 2 Sidecar 语言同步**：宿主拉起 Sidecar 时自动注入环境变量 `VEXEL_LOCALE`；运行期切换语言时向存活 Sidecar 推送 JSON-RPC 2.0 Notification `{"jsonrpc":"2.0","method":"vexel/localeChanged","params":{"locale":"en"}}`（无 `id`，无需响应）。

---

## 6. 开发、热重载与 `.vpkg` 打包发布

### 6.1 最小 Tier 1 插件示例

目录结构：

```text
my-vexel-plugin/
├─ manifest.json
└─ frontend/
   └─ index.mjs
```

`frontend/index.mjs`：

```js
const { react: React, uiKit } = window.__VEXEL_SHARED__;
const { createElement: h } = React;
const { Button, InspectorSection } = uiKit;

export default {
  activate(ctx) {
    ctx.registerInspectorPanel({
      id: "hello.panel",
      title: "示例检视面板",
      order: 65,
      when: (asset) => Boolean(asset),
      Component: ({ asset }) =>
        h(
          InspectorSection,
          { title: "示例面板" },
          h(
            Button,
            {
              size: "sm",
              variant: "secondary",
              onClick: () => ctx.host.toast("info", `当前资产：${asset?.assetRef.relPath}`),
            },
            "显示路径",
          ),
        ),
    });

    ctx.registerSettingsSection({
      id: "hello.storage",
      title: "示例插件缓存",
      scope: "storage",
      order: 60,
      Component: () =>
        h(
          "div",
          { className: "rounded-[8px] border border-vx-line bg-vx-surface p-4 text-[12px] text-vx-ink-soft" },
          "该区块仅在插件启用时出现在「存储与缓存设置」弹窗中，停用后自动消失。",
        ),
    });
  },
};
```

### 6.2 本地开发目录热重载（免打包、零复制）

1. 启动桌面端：`npm run tauri:dev`。
2. 打开左下角 **「插件」→「安装 / 热重载」→「选择插件开发目录」**，选中包含 `manifest.json` 的源码目录并批准权限。
3. Vexel 直接引用你的源码目录（不复制文件，卸载时绝不删除源码）。修改 `frontend/index.mjs` 或 Sidecar 脚本后，点击已安装列表中的 **「热重载」** 按钮即可立即生效。

### 6.3 打包 `.vpkg` 与静态插件市场索引

`.vpkg` 本质为标准 UTF-8 路径 ZIP 压缩包（根目录直接包含 `manifest.json`、`frontend/`、`backend/`）。

仓库内置零依赖打包脚本 [`scripts/pack-example-vpkgs.mjs`](../scripts/pack-example-vpkgs.mjs)：

```powershell
# 打包 examples/plugins/* 为 .vpkg 并生成 examples/dist/marketplace-index.json
npm run v2:pack:plugins
```

分发与安装方式：
- **默认插件索引（精选扩展源，桌面端已预填）**：`https://leohu-hcl.github.io/vexel-plugins/marketplace-index.json`（源码托管于 `leohu-hcl/vexel-plugins`，支持纯零构建 ESM、`esbuild` + Tailwind v4 共享运行时构建，以及多平台原生 Rust Sidecar 二进制经 GitHub Releases + `platformDownloads` 按系统/架构自动分包）。打开「插件管理器 → 插件市场索引」会自动拉取，并支持一键安装、保留 `.data/` 数据的原地热升级以及 **Pre-release 预发布通道**（在「设置 → 通用」或插件市场顶部勾选「显示预发布版本」即可接收 `prereleasePlugins[]` 中的预发布更新包与实验性插件，关闭开关后可按 SemVer 切回正式版）。
- **拖拽安装**：将任意 `.vpkg` 文件直接拖入 Vexel 窗口即可唤起权限审阅并热安装。
- **团队内网 / 自定义源**：可将任意 `marketplace-index.json` 与 `.vpkg` 托管于内网 HTTP 服务或本地目录，在市场索引输入框替换即可。

### 6.4 仓库参考样板

- **Tier 1 ESM 示例**：[`examples/plugins/ext-plugin-hello-converter`](../examples/plugins/ext-plugin-hello-converter/manifest.json)（批量转 WebP / PNG / JPEG，展示 `ActivityRail` + `InspectorPanel` + `image.convert` 原语）
- **Tier 2 Sidecar 示例**：[`examples/plugins/ext-plugin-git-bridge`](../examples/plugins/ext-plugin-git-bridge/manifest.json)（JSON-RPC 2.0 Git 桥接，展示进程外 Sidecar + `.cache/` 零 Base64 虚拟资产流）
- **内置 `SettingsSection` 样板**：[`plugins/versioning/src/CasStorageSettingsSection.tsx`](../plugins/versioning/src/CasStorageSettingsSection.tsx)（展示如何将存储治理 UI 与宿主弹窗彻底解耦）

---

## 7. 新功能与 PR 架构自检清单

在向 Vexel 新增插件能力或修改宿主外壳前，请逐项核对：

- [ ] **零硬编码**：宿主 `apps/desktop` 中是否避免了任何特定业务插件的 UI、按钮或专业术语？
- [ ] **停用即消失**：在插件管理器中停用该插件后，导航栏、检视器、画布工具、设置弹窗、命令面板中是否再无残留入口？
- [ ] **扩展点优先**：新增 UI 注入点是否优先抽象为 `@vexel/sdk` 的通用扩展点（并在 `ContributionRegistry.disposeByPlugin` 中清理）？
- [ ] **最小权限**：`manifest.json` 与后端 `dispatch` 是否只申请和校验了必要 `Capability`，且路径经过 `resolve_scoped_path` / `sanitize_rel_subpath`？
- [ ] **流式零 Base64**：图片/媒体传输是否统一走 `ctx.host.assetUrl`（`vexel://`）而非在 JSON IPC 中传输 Base64？
- [ ] **视觉统一与容错**：组件是否使用 `@vexel/ui-kit` 和 `vx-*` 语义色板，并由宿主 `PluginErrorBoundary` 隔离渲染异常？
- [ ] **CI 架构门禁通过**：提交前运行 `npm run check:arch`，确保 Cargo 依赖 DAG、清单单一事实源、宿主壳层纯净度、插件隔离边界、SDK 纯净度及多语言词典对齐（Gate 6）全部通过校验。
