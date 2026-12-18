import { useState } from "react";
import { Bug, KeyRound, ShieldAlert, Sparkles } from "lucide-react";
import { Button, StatusPill } from "@vexel/ui-kit";
import type { PluginContext, VexelPlugin } from "@vexel/sdk";
import workspaceLocalPlugin from "@vexel/plugin-workspace-local";
import workspaceNasPlugin from "@vexel/plugin-workspace-nas";
import versioningPlugin from "@vexel/plugin-versioning";
import viewerImageDiffPlugin from "@vexel/plugin-viewer-image-diff";
import viewerSpinePlugin from "@vexel/plugin-viewer-spine";
import viewerRichFormatsPlugin from "@vexel/plugin-viewer-rich-formats";
import toolsCanvasPlugin from "@vexel/plugin-tools-canvas";
import workflowReviewPlugin from "@vexel/plugin-workflow-review";
import workflowAgentPlugin from "@vexel/plugin-workflow-agent";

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
      <div className="flex-1 h-full flex items-center justify-center p-8 bg-vx-ground">
        <div className="w-full max-w-[600px] rounded-[10px] border border-vx-line-strong bg-vx-rail p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-vx-studio" />
              <h2 className="vx-display text-[14px] font-semibold tracking-[-0.015em] text-vx-ink">
                L3 插件安全与容错实时验证台
              </h2>
            </div>
            <StatusPill tone="approved">权限网关在线</StatusPill>
          </div>

          <p className="text-[12px] text-vx-ink-soft leading-relaxed">
            本插件只声明了 <code className="vx-mono text-vx-ink">storage:plugin-kv</code> 与{" "}
            <code className="vx-mono text-vx-ink">ui:toast</code>，刻意未声明{" "}
            <code className="vx-mono text-vx-ink">fs:workspace-read</code>。
          </p>

          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              icon={<KeyRound className="w-3.5 h-3.5" />}
              onClick={testAuthorizedKv}
            >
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
      title: "沙箱自检",
      shortLabel: "自检",
      hiddenInRail: true,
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
  "vexel.workspace.local": workspaceLocalPlugin,
  "vexel.workspace.nas": workspaceNasPlugin,
  "vexel.versioning": versioningPlugin,
  "vexel.viewer.image-diff": viewerImageDiffPlugin,
  "vexel.viewer.spine": viewerSpinePlugin,
  "vexel.viewer.rich-formats": viewerRichFormatsPlugin,
  "vexel.tools.canvas": toolsCanvasPlugin,
  "vexel.workflow.review": workflowReviewPlugin,
  "vexel.workflow.agent": workflowAgentPlugin,
  "vexel.tools.diagnostics": diagnosticsPlugin,
};
