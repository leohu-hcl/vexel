import { useState } from "react";
import {
  Bug,
  Check,
  Database,
  FolderOpen,
  GitCompareArrows,
  Grid3X3,
  KeyRound,
  PenTool,
  Pipette,
  ScanText,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import {
  Button,
  FloatingHud,
  HudButton,
  HudDivider,
  Input,
  InspectorSection,
  NumericField,
  SegmentedControl,
  StatusPill,
} from "@vexel/ui-kit";
import type { PluginContext, VexelPlugin } from "@vexel/sdk";
import { VEXEL_PLUGIN_API_VERSION } from "@vexel/sdk";

/* =========================================================================
 * Built-in Plugin 1: vexel.workspace.local (Zero-Config Launchpad)
 * ========================================================================= */
function LocalLaunchpadView() {
  return (
    <div className="flex-1 h-full flex flex-col items-center justify-center p-10 bg-vx-ground/94">
      <div className="w-full max-w-[660px] flex flex-col gap-6">
        <div>
          <div className="inline-flex items-center gap-2 mb-3">
            <StatusPill tone="synced">Vexel V2 · M1 L3 Runtime Live</StatusPill>
            <span className="vx-mono text-[11px] text-vx-ink-muted">
              Plugin API v{VEXEL_PLUGIN_API_VERSION}
            </span>
          </div>
          <h1 className="text-[28px] leading-[34px] font-semibold tracking-[-0.025em] text-vx-ink">
            拖入任意美术目录，即刻开始检视与对比
          </h1>
          <p className="text-[13px] text-vx-ink-soft mt-2 leading-relaxed">
            当前页面由内置插件 <code className="vx-mono text-vx-ink">vexel.workspace.local</code>{" "}
            通过 <code className="vx-mono text-vx-ink">@vexel/sdk</code> 动态注册。打开左下角「插件管理器」可实时停用/启用任意模块，观察左侧插件轨与右侧检视区热卸载。
          </p>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2 hover:border-white/15 transition-colors">
            <FolderOpen className="w-4 h-4 text-vx-studio" />
            <div className="text-[12.5px] font-medium text-vx-ink">打开本地目录</div>
            <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
              M2 接入：免建库直连高速浏览 PNG / PSD / Spine / 字体。
            </p>
          </div>
          <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2 hover:border-white/15 transition-colors">
            <GitCompareArrows className="w-4 h-4 text-vx-accent" />
            <div className="text-[12.5px] font-medium text-vx-ink">临时视觉 Diff</div>
            <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
              M2 接入：拖入 2 张图或 2 个目录，4 模式像素级对比。
            </p>
          </div>
          <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2 hover:border-white/15 transition-colors">
            <Database className="w-4 h-4 text-vx-ok" />
            <div className="text-[12.5px] font-medium text-vx-ink">挂载 NAS 插件库</div>
            <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
              M4 接入：NAS 源 + CAS 快照引擎 + 基线版本审阅工作流。
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

const localWorkspacePlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "launchpad",
      title: "启动台与本地工作区",
      icon: <FolderOpen className="w-4 h-4" />,
      order: 10,
      renderView: LocalLaunchpadView,
    });
    ctx.registerCommand({
      id: "local.openFolder",
      title: "本地工作区：打开本地美术目录（M2）",
      category: "Workspace",
      run: () => ctx.host.toast("info", "本地目录浏览引擎将在 M2 阶段接入"),
    });
    ctx.registerInspectorPanel({
      id: "local.tokens",
      title: "Design Tokens",
      order: 20,
      Component: () => (
        <InspectorSection title="Vexel Tokens" right="Linear × Figma">
          <div className="flex flex-col gap-1.5 text-[11px] vx-mono text-vx-ink-soft">
            <div className="flex justify-between"><span>ground</span><span>#08090a</span></div>
            <div className="flex justify-between"><span>rail</span><span>#0f1011</span></div>
            <div className="flex justify-between"><span>canvas</span><span>#191a1d</span></div>
            <div className="flex justify-between"><span>studio</span><span className="text-vx-studio">#0d99ff</span></div>
            <div className="flex justify-between"><span>guide</span><span className="text-vx-guide">#ff4d8d</span></div>
          </div>
        </InspectorSection>
      ),
    });
  },
};

/* =========================================================================
 * Built-in Plugin 2: vexel.viewer.image-diff (Stage & UI Kit Preview)
 * ========================================================================= */
function DiffStagePreview() {
  const [diffMode, setDiffMode] = useState<"side" | "wipe" | "onion" | "pixel">("wipe");
  const [nineSliceOn, setNineSliceOn] = useState(true);

  return (
    <div className="flex-1 h-full flex flex-col items-center justify-center gap-6 p-8 relative">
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
            vexel.viewer.image-diff · 视觉舞台与 @vexel/ui-kit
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
          <HudButton active={nineSliceOn} tone="guide" onClick={() => setNineSliceOn((v) => !v)}>
            <Grid3X3 className="w-3.5 h-3.5" />
            <span>九宫格</span>
          </HudButton>
          <HudButton><PenTool className="w-3.5 h-3.5" /><span>标注</span></HudButton>
          <HudButton><Pipette className="w-3.5 h-3.5" /><span>吸管</span></HudButton>
          <HudButton><ScanText className="w-3.5 h-3.5" /><span>OCR</span></HudButton>
          <HudDivider />
          <span className="vx-mono text-[11px] text-vx-ink-soft px-2">100%</span>
          <HudDivider />
          <HudButton active tone="ok"><Check className="w-3.5 h-3.5" /><span>放行 (A)</span></HudButton>
        </FloatingHud>
      </div>
    </div>
  );
}

function NineSliceInspector() {
  const [slice, setSlice] = useState({ l: "48", r: "48", t: "44", b: "44" });
  return (
    <InspectorSection title="Nine-Slice Guides" right={<span className="text-vx-guide">Unity</span>}>
      <div className="grid grid-cols-2 gap-1.5">
        <NumericField prefix="L" value={slice.l} onChange={(l) => setSlice((s) => ({ ...s, l }))} />
        <NumericField prefix="R" value={slice.r} onChange={(r) => setSlice((s) => ({ ...s, r }))} />
        <NumericField prefix="T" value={slice.t} onChange={(t) => setSlice((s) => ({ ...s, t }))} />
        <NumericField prefix="B" value={slice.b} onChange={(b) => setSlice((s) => ({ ...s, b }))} />
      </div>
    </InspectorSection>
  );
}

const imageDiffPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "image-diff",
      title: "视觉 Diff 舞台与 UI 规范",
      icon: <GitCompareArrows className="w-4 h-4" />,
      order: 20,
      renderView: DiffStagePreview,
    });
    ctx.registerInspectorPanel({
      id: "image-diff.nine-slice",
      title: "Nine-Slice",
      order: 10,
      Component: NineSliceInspector,
    });
    ctx.registerCommand({
      id: "diff.toggleMode",
      title: "视觉 Diff：切换对比模式",
      category: "Viewer",
      shortcut: "1-4",
      run: () => ctx.host.toast("info", "已由 vexel.viewer.image-diff 插件响应命令"),
    });
  },
};

/* =========================================================================
 * Built-in Plugin 3: vexel.tools.diagnostics (M1 Fault Isolation & Gatekeeper Verifier)
 * ========================================================================= */
function makeDiagnosticsView(ctx: PluginContext) {
  return function DiagnosticsView() {
    const [shouldCrash, setShouldCrash] = useState(false);
    const [log, setLog] = useState<string[]>([
      "准备就绪：可实时验证 ErrorBoundary 容错与 Rust CapabilityGatekeeper 越权拦截。",
    ]);

    if (shouldCrash) {
      throw new Error("Simulated plugin render panic inside vexel.tools.diagnostics!");
    }

    const append = (line: string) => setLog((prev) => [...prev.slice(-7), line]);

    const testAuthorizedKv = async () => {
      try {
        const ts = new Date().toLocaleTimeString();
        await ctx.host.call("kv", "set", { key: "last_ping", value: ts });
        const got = await ctx.host.call<string>("kv", "get", { key: "last_ping" });
        append(`[OK] storage:plugin-kv 读写成功 → last_ping = "${got}"`);
        ctx.host.toast("success", `KV 原语读写成功: ${got}`);
      } catch (err) {
        append(`[ERR] KV 调用失败: ${String(err)}`);
      }
    };

    const testUnauthorizedFs = async () => {
      try {
        await ctx.host.call("fs", "readText", { workspaceId: "any", relPath: "secret.txt" });
        append("[UNEXPECTED] 未授权 fs.readText 竟然通过了！");
      } catch (err) {
        append(`[BLOCKED ✓] 越权 fs.readText 已被权限网关拦截 → ${String(err)}`);
        ctx.host.toast("info", "权限网关成功拦截未授权的 fs:workspace-read 调用");
      }
    };

    return (
      <div className="flex-1 h-full flex items-center justify-center p-8 bg-vx-ground/92">
        <div className="w-full max-w-[600px] rounded-[10px] border border-vx-line-strong bg-vx-rail p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-vx-studio" />
              <h2 className="text-[14px] font-semibold text-vx-ink">
                M1 · L3 插件安全与容错实时验证台
              </h2>
            </div>
            <StatusPill tone="approved">权限网关在线</StatusPill>
          </div>

          <p className="text-[12px] text-vx-ink-soft leading-relaxed">
            本插件只声明了 <code className="vx-mono text-vx-ink">storage:plugin-kv</code> 与{" "}
            <code className="vx-mono text-vx-ink">ui:toast</code>，刻意未声明{" "}
            <code className="vx-mono text-vx-ink">fs:workspace-read</code>。点击下方按钮可直接验收 M1 DoD：
          </p>

          <div className="flex flex-wrap gap-2">
            <Button variant="primary" icon={<KeyRound className="w-3.5 h-3.5" />} onClick={testAuthorizedKv}>
              测试已授权 KV 读写
            </Button>
            <Button
              variant="secondary"
              icon={<ShieldAlert className="w-3.5 h-3.5 text-vx-warn" />}
              onClick={testUnauthorizedFs}
            >
              测试越权 fs.readText（应拦截）
            </Button>
            <Button
              variant="danger"
              icon={<Bug className="w-3.5 h-3.5" />}
              onClick={() => setShouldCrash(true)}
            >
              模拟插件渲染崩溃（验证局部降级）
            </Button>
          </div>

          <div className="rounded-[6px] border border-vx-line bg-vx-ground p-3 vx-mono text-[11px] text-vx-ink-soft flex flex-col gap-1.5 min-h-[112px]">
            {log.map((line, i) => (
              <div
                key={i}
                className={
                  line.startsWith("[OK]")
                    ? "text-[#6ee7b7]"
                    : line.startsWith("[BLOCKED")
                      ? "text-[#fcd34d]"
                      : ""
                }
              >
                {line}
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  };
}

const diagnosticsPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "diagnostics",
      title: "L3 插件沙箱自检",
      icon: <Bug className="w-4 h-4" />,
      order: 90,
      renderView: makeDiagnosticsView(ctx),
    });
    ctx.registerCommand({
      id: "diagnostics.pingKv",
      title: "自检：验证插件隔离 KV 存储",
      category: "Diagnostics",
      run: async () => {
        await ctx.host.call("kv", "set", { key: "cmd_ping", value: Date.now() });
        ctx.host.toast("success", "插件隔离 KV 写入成功");
      },
    });
  },
};

export const BUILTIN_PLUGINS: Record<string, VexelPlugin> = {
  "vexel.workspace.local": localWorkspacePlugin,
  "vexel.viewer.image-diff": imageDiffPlugin,
  "vexel.tools.diagnostics": diagnosticsPlugin,
};
