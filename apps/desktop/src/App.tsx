import { useState } from "react";
import {
  Blocks,
  Bone,
  Check,
  Database,
  FolderOpen,
  GitCompareArrows,
  Grid3X3,
  Layers,
  PenTool,
  Pipette,
  ScanText,
  Search,
  Sparkles,
} from "lucide-react";
import {
  Button,
  FloatingHud,
  HudButton,
  HudDivider,
  IconRailButton,
  Input,
  InspectorSection,
  Kbd,
  NumericField,
  PermissionDialog,
  SegmentedControl,
  StatusPill,
} from "@vexel/ui-kit";
import { VEXEL_PLUGIN_API_VERSION } from "@vexel/sdk";

type ShellTab = "launchpad" | "uikit";
type DiffMode = "side" | "wipe" | "onion" | "pixel";

export default function App() {
  const [activeTab, setActiveTab] = useState<ShellTab>("launchpad");
  const [diffMode, setDiffMode] = useState<DiffMode>("wipe");
  const [nineSliceOn, setNineSliceOn] = useState(true);
  const [slice, setSlice] = useState({ l: "48", r: "48", t: "44", b: "44" });
  const [permOpen, setPermOpen] = useState(false);

  return (
    <div className="h-screen w-screen flex flex-col bg-vx-ground text-vx-ink overflow-hidden select-none">
      {/* Top Figma×Linear Workspace Tab Bar */}
      <header className="h-[38px] shrink-0 bg-vx-rail border-b border-vx-line-strong flex items-stretch justify-between pr-3">
        <div className="flex items-stretch">
          <div className="w-[44px] border-r border-vx-line-strong flex items-center justify-center vx-mono font-bold text-[12px] tracking-[0.04em] text-vx-studio">
            VX
          </div>
          <button
            type="button"
            onClick={() => setActiveTab("launchpad")}
            className={`px-3.5 text-[11.5px] border-r border-vx-line flex items-center gap-2 cursor-pointer transition-colors ${
              activeTab === "launchpad"
                ? "bg-vx-ground text-vx-ink shadow-[inset_0_2px_0_var(--vx-studio)] font-medium"
                : "text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.03]"
            }`}
          >
            <FolderOpen className="w-3.5 h-3.5 text-vx-studio" />
            <span>启动台 · 零配置工作区</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("uikit")}
            className={`px-3.5 text-[11.5px] border-r border-vx-line flex items-center gap-2 cursor-pointer transition-colors ${
              activeTab === "uikit"
                ? "bg-vx-ground text-vx-ink shadow-[inset_0_2px_0_var(--vx-studio)] font-medium"
                : "text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.03]"
            }`}
          >
            <Sparkles className="w-3.5 h-3.5 text-vx-accent" />
            <span>@vexel/ui-kit 规范画廊</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            className="h-6 px-2.5 rounded-[6px] border border-vx-line bg-vx-surface text-[11px] text-vx-ink-muted hover:text-vx-ink-soft inline-flex items-center gap-2.5 cursor-pointer"
          >
            <Search className="w-3 h-3" />
            <span>搜索资产、插件或命令...</span>
            <Kbd>Ctrl K</Kbd>
          </button>
          <Button variant="secondary" size="sm" onClick={() => setPermOpen(true)}>
            预览 L3 授权弹窗
          </Button>
          <Button variant="primary" size="sm" icon={<Check className="w-3 h-3" />}>
            放行 (A)
          </Button>
        </div>
      </header>

      {/* Main 3-Pane Studio Shell */}
      <div className="flex-1 min-h-0 flex">
        {/* Leftmost 44px Figma Plugin Icon Rail */}
        <nav className="w-[44px] shrink-0 bg-vx-rail border-r border-vx-line-strong py-2.5 flex flex-col items-center gap-1.5">
          <IconRailButton
            active={activeTab === "launchpad"}
            title="启动台 / 通用工作区"
            onClick={() => setActiveTab("launchpad")}
          >
            <FolderOpen className="w-4 h-4" />
          </IconRailButton>
          <IconRailButton
            active={activeTab === "uikit"}
            title="视觉 Diff 与 UI Kit 画廊"
            onClick={() => setActiveTab("uikit")}
          >
            <GitCompareArrows className="w-4 h-4" />
          </IconRailButton>
          <IconRailButton title="资产画廊（M2 接入）">
            <Layers className="w-4 h-4" />
          </IconRailButton>
          <IconRailButton title="Spine 骨骼播放台（M3 接入）">
            <Bone className="w-4 h-4" />
          </IconRailButton>
          <span className="w-5 h-px bg-vx-line my-1" />
          <IconRailButton title="NAS 资产版本库插件（M4 接入）">
            <Database className="w-4 h-4 text-vx-ok" />
          </IconRailButton>
          <div className="mt-auto">
            <IconRailButton title="L3 插件中心（M1 接入）" onClick={() => setPermOpen(true)}>
              <Blocks className="w-4 h-4" />
            </IconRailButton>
          </div>
        </nav>

        {/* Center Stage */}
        <main className="flex-1 min-w-0 relative flex flex-col bg-vx-canvas vx-checkerboard overflow-auto">
          {activeTab === "launchpad" ? (
            <div className="flex-1 flex flex-col items-center justify-center p-10 bg-vx-ground/92">
              <div className="w-full max-w-[660px] flex flex-col gap-6">
                <div>
                  <div className="inline-flex items-center gap-2 mb-3">
                    <StatusPill tone="synced">Vexel V2 · M0 Skeleton</StatusPill>
                    <span className="vx-mono text-[11px] text-vx-ink-muted">
                      Plugin API v{VEXEL_PLUGIN_API_VERSION}
                    </span>
                  </div>
                  <h1 className="text-[28px] leading-[34px] font-semibold tracking-[-0.025em] text-vx-ink">
                    拖入任意美术目录，即刻开始检视与对比
                  </h1>
                  <p className="text-[13px] text-vx-ink-soft mt-2 leading-relaxed">
                    零配置本地优先工作台：直接打开本地目录、拖入两张图片秒开 4 模式视觉 Diff，或按需挂载 NAS 资产版本库与外部 L3 `.vpkg` 插件。
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2 hover:border-white/15 transition-colors">
                    <FolderOpen className="w-4 h-4 text-vx-studio" />
                    <div className="text-[12.5px] font-medium text-vx-ink">打开本地目录</div>
                    <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                      免建库、零拷贝直连浏览 PNG / PSD / Spine / 字体。
                    </p>
                  </div>
                  <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2 hover:border-white/15 transition-colors">
                    <GitCompareArrows className="w-4 h-4 text-vx-accent" />
                    <div className="text-[12.5px] font-medium text-vx-ink">临时视觉 Diff</div>
                    <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                      拖入 2 张图或 2 个文件夹，并排/卷帘/洋葱皮/像素差对比。
                    </p>
                  </div>
                  <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2 hover:border-white/15 transition-colors">
                    <Database className="w-4 h-4 text-vx-ok" />
                    <div className="text-[12.5px] font-medium text-vx-ink">挂载 NAS 插件库</div>
                    <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                      一键组合 NAS 源 + CAS 快照引擎 + 基线版本审阅流。
                    </p>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center gap-6 p-8 relative">
              <div className="absolute top-3.5 left-1/2 -translate-x-1/2">
                <SegmentedControl
                  value={diffMode}
                  onChange={setDiffMode}
                  options={[
                    { value: "side", label: "并排", shortcut: "1" },
                    { value: "wipe", label: "卷帘", shortcut: "2" },
                    { value: "onion", label: "洋葱皮", shortcut: "3" },
                    { value: "pixel", label: "像素差", shortcut: "4" },
                  ]}
                />
              </div>

              <div className="w-full max-w-[560px] rounded-[8px] border border-vx-line-strong bg-vx-rail p-5 flex flex-col gap-4 shadow-[0_20px_52px_rgba(0,0,0,0.48)]">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-semibold text-vx-ink">
                    @vexel/ui-kit · 核心原语交互验证
                  </span>
                  <span className="vx-mono text-[11px] text-vx-ink-muted">mode={diffMode}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary">主操作</Button>
                  <Button variant="secondary">次操作</Button>
                  <Button variant="studio">画布确认</Button>
                  <Button variant="ghost">轻量操作</Button>
                  <Button variant="danger">拒绝退回</Button>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Input placeholder="过滤资产路径，如 UI/Lobby/btn_*" className="w-60" />
                  <StatusPill tone="pending">待审核</StatusPill>
                  <StatusPill tone="approved">已放行</StatusPill>
                  <StatusPill tone="lint">体检告警</StatusPill>
                  <StatusPill tone="synced">已同步</StatusPill>
                </div>
              </div>

              <div className="absolute bottom-4 left-1/2 -translate-x-1/2">
                <FloatingHud>
                  <HudButton
                    active={nineSliceOn}
                    tone="guide"
                    onClick={() => setNineSliceOn((v) => !v)}
                  >
                    <Grid3X3 className="w-3.5 h-3.5" />
                    <span>九宫格</span>
                  </HudButton>
                  <HudButton>
                    <PenTool className="w-3.5 h-3.5" />
                    <span>标注</span>
                  </HudButton>
                  <HudButton>
                    <Pipette className="w-3.5 h-3.5" />
                    <span>吸管</span>
                  </HudButton>
                  <HudButton>
                    <ScanText className="w-3.5 h-3.5" />
                    <span>OCR</span>
                  </HudButton>
                  <HudDivider />
                  <span className="vx-mono text-[11px] text-vx-ink-soft px-2">100%</span>
                  <HudDivider />
                  <HudButton active tone="ok">
                    <Check className="w-3.5 h-3.5" />
                    <span>放行 (A)</span>
                  </HudButton>
                </FloatingHud>
              </div>
            </div>
          )}
        </main>

        {/* Right Linear-Hairline Inspector */}
        <aside className="w-[260px] shrink-0 bg-vx-rail border-l border-vx-line-strong flex flex-col">
          <div className="h-8 px-3 border-b border-vx-line flex items-center justify-between">
            <span className="text-[11px] font-semibold text-vx-ink">Inspector</span>
            <span className="vx-mono text-[10px] text-vx-ink-muted">M0 Preview</span>
          </div>

          <InspectorSection title="Nine-Slice Guides" right={<span className="text-vx-guide">Unity</span>}>
            <div className="grid grid-cols-2 gap-1.5">
              <NumericField prefix="L" value={slice.l} onChange={(l) => setSlice((s) => ({ ...s, l }))} />
              <NumericField prefix="R" value={slice.r} onChange={(r) => setSlice((s) => ({ ...s, r }))} />
              <NumericField prefix="T" value={slice.t} onChange={(t) => setSlice((s) => ({ ...s, t }))} />
              <NumericField prefix="B" value={slice.b} onChange={(b) => setSlice((s) => ({ ...s, b }))} />
            </div>
          </InspectorSection>

          <InspectorSection title="Design Tokens">
            <div className="flex flex-col gap-1.5 text-[11px] vx-mono text-vx-ink-soft">
              <div className="flex justify-between"><span>ground</span><span>#08090a</span></div>
              <div className="flex justify-between"><span>rail</span><span>#0f1011</span></div>
              <div className="flex justify-between"><span>canvas</span><span>#191a1d</span></div>
              <div className="flex justify-between"><span>studio</span><span className="text-vx-studio">#0d99ff</span></div>
              <div className="flex justify-between"><span>guide</span><span className="text-vx-guide">#ff4d8d</span></div>
            </div>
          </InspectorSection>
        </aside>
      </div>

      <PermissionDialog
        open={permOpen}
        pluginName="glTF 3D Viewer"
        pluginId="com.studio.gltf-viewer"
        tierLabel="Tier 1 ESM (.vpkg)"
        permissions={[
          {
            capability: "assets:read",
            description: "通过 vexel:// 流式读取当前工作区内的 .glb / .gltf 文件",
            risk: "low",
          },
          {
            capability: "storage:plugin-kv",
            description: "在隔离命名空间保存视角与材质偏好",
            risk: "low",
          },
          {
            capability: "fs:workspace-read",
            description: "读取同级贴图依赖文件（限定于当前已打开工作区）",
            risk: "scoped",
          },
        ]}
        onCancel={() => setPermOpen(false)}
        onApprove={() => setPermOpen(false)}
      />
    </div>
  );
}
