import { useCallback, useEffect, useState } from "react";
import {
  Bell,
  FileCode2,
  FileText,
  FolderOpen,
  Play,
  Plus,
  Save,
  SearchCheck,
  Send,
  Trash2,
} from "lucide-react";
import { Button, Input, StatusPill } from "@vexel/ui-kit";
import type {
  ExportSyncConfig,
  PluginContext,
  ReportGenerateResult,
  SyncExecutionResult,
  SyncHistoryEntry,
  SyncPreviewResult,
  WebhookConfig,
  WebhookKind,
  WebhookSendResult,
  WorkspaceConfig,
  WorkspaceReviewConfig,
} from "@vexel/sdk";

export function SyncReportTab({
  ctx,
  workspace,
  config,
  onSaveConfig,
}: {
  ctx: PluginContext;
  workspace: WorkspaceConfig;
  config: WorkspaceReviewConfig;
  onSaveConfig: (next: WorkspaceReviewConfig) => Promise<void>;
}) {
  const [syncCfg, setSyncCfg] = useState<ExportSyncConfig>(config.exportSync);
  const [webhookCfg, setWebhookCfg] = useState<WebhookConfig>(config.webhook);
  const [statusFilter, setStatusFilter] = useState("approved");
  const [preview, setPreview] = useState<SyncPreviewResult | null>(null);
  const [execResult, setExecResult] = useState<SyncExecutionResult | null>(null);
  const [logs, setLogs] = useState<SyncHistoryEntry[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSyncCfg(config.exportSync);
    setWebhookCfg(config.webhook);
  }, [config]);

  const loadLogs = useCallback(async () => {
    try {
      const list = await ctx.host.call<SyncHistoryEntry[]>("review", "listSyncLogs", {
        workspaceId: workspace.id,
      });
      setLogs(list);
    } catch {
      // ignore in mock mode
    }
  }, [ctx, workspace.id]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const pickTargetDir = async () => {
    const dir = await ctx.host.pickFolder("选择目标 Unity / 游戏工程资产根目录");
    if (dir) {
      setSyncCfg((c) => ({ ...c, targetRoot: dir }));
    }
  };

  const handleSave = async () => {
    await onSaveConfig({ ...config, exportSync: syncCfg, webhook: webhookCfg });
  };

  const handlePreview = async () => {
    setBusy(true);
    try {
      await onSaveConfig({ ...config, exportSync: syncCfg, webhook: webhookCfg });
      const res = await ctx.host.call<SyncPreviewResult>("review", "previewSync", {
        workspaceId: workspace.id,
        statusFilter,
        configOverride: syncCfg,
      });
      setPreview(res);
      setExecResult(null);
      ctx.host.toast("info", `Dry-Run 预检完成：共 ${res.totalItems} 项待同步`);
    } catch (err) {
      ctx.host.toast("error", `预检失败: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleExecute = async () => {
    setBusy(true);
    try {
      await onSaveConfig({ ...config, exportSync: syncCfg, webhook: webhookCfg });
      const res = await ctx.host.call<SyncExecutionResult>("review", "executeSync", {
        workspaceId: workspace.id,
        statusFilter,
        configOverride: syncCfg,
        notifyWebhook: webhookCfg.enabled,
      });
      setExecResult(res);
      ctx.host.toast(
        res.failedCount > 0 ? "error" : "success",
        `同步完成：新增 ${res.exportedCount} · 覆盖 ${res.overwrittenCount} · .meta 更新 ${res.unityMetaUpdatedCount}`,
      );
      await loadLogs();
    } catch (err) {
      ctx.host.toast("error", `执行同步失败: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleExportReport = async (format: "html" | "md") => {
    try {
      const ext = format === "html" ? "html" : "md";
      const outPath = await ctx.host.saveFile(
        `导出 ${format.toUpperCase()} 审核报告`,
        `${workspace.name}-review-report.${ext}`,
      );
      if (!outPath) return;
      const res = await ctx.host.call<ReportGenerateResult>("review", "generateReport", {
        workspaceId: workspace.id,
        format,
        outPath,
      });
      ctx.host.toast("success", `报告已导出（${res.itemCount} 项）→ ${res.savedPath}`);
    } catch (err) {
      ctx.host.toast("error", `导出报告失败: ${String(err)}`);
    }
  };

  const handleTestWebhook = async () => {
    setBusy(true);
    try {
      await onSaveConfig({ ...config, exportSync: syncCfg, webhook: webhookCfg });
      const res = await ctx.host.call<WebhookSendResult>("review", "sendWebhook", {
        workspaceId: workspace.id,
        configOverride: webhookCfg,
        title: `Vexel Webhook 连通性测试 — ${workspace.name}`,
        markdown: `工作区 **${workspace.name}** Webhook 通道已就绪。`,
      });
      if (res.ok) {
        ctx.host.toast("success", `Webhook 测试成功 (HTTP ${res.statusCode})`);
      } else {
        ctx.host.toast("error", `Webhook 发送失败: ${res.error ?? `HTTP ${res.statusCode}`}`);
      }
    } catch (err) {
      ctx.host.toast("error", `Webhook 测试异常: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-4 bg-vx-ground/90">
      {/* Unity / Engine Export & Sync Pipeline */}
      <div className="rounded-[8px] border border-vx-line bg-vx-rail p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <h3 className="text-[13px] font-semibold text-vx-ink">
              Unity / 游戏工程一键同步管线
            </h3>
            <p className="text-[11.5px] text-vx-ink-soft mt-0.5">
              支持前缀路径映射、透明裁边、居中 4px 补齐、Unity `.meta` 九宫格无损回写与覆盖前自动备份。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" icon={<Save className="w-3.5 h-3.5" />} onClick={() => void handleSave()}>
              保存配置
            </Button>
            <Button size="sm" variant="secondary" disabled={busy} icon={<SearchCheck className="w-3.5 h-3.5" />} onClick={() => void handlePreview()}>
              Dry-Run 预览
            </Button>
            <Button size="sm" variant="primary" disabled={busy} icon={<Play className="w-3.5 h-3.5" />} onClick={() => void handleExecute()}>
              执行同步
            </Button>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Input
            value={syncCfg.targetRoot}
            onChange={(e) => setSyncCfg((c) => ({ ...c, targetRoot: e.target.value }))}
            placeholder="目标引擎资产根目录，例如 D:\Projects\MyGame\Assets\Art"
            className="flex-1 vx-mono"
          />
          <Button size="sm" variant="secondary" icon={<FolderOpen className="w-3.5 h-3.5" />} onClick={() => void pickTargetDir()}>
            选择目录
          </Button>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="h-7 rounded-[6px] border border-vx-line bg-vx-surface px-2 text-[12px] text-vx-ink"
          >
            <option value="approved">仅同步：已放行</option>
            <option value="pending">仅同步：待审核</option>
            <option value="synced">重新同步：已同步</option>
          </select>
        </div>

        <div className="flex flex-wrap gap-4 text-[12px] text-vx-ink-soft">
          {(
            [
              ["trimTransparent", "PNG 自动透明裁边"],
              ["alignMultipleOf4", "居中补齐 4px 倍数"],
              ["writeUnityMeta", "无损回写 Unity .meta 九宫格"],
              ["backupBeforeOverwrite", "覆盖前自动备份"],
              ["autoMarkSynced", "同步后自动回写「已同步」"],
              ["flat", "扁平导出（忽略子目录）"],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={syncCfg[key]}
                onChange={(e) => setSyncCfg((c) => ({ ...c, [key]: e.target.checked }))}
                className="accent-vx-studio"
              />
              <span>{label}</span>
            </label>
          ))}
        </div>

        {/* Path prefix mappings */}
        <div className="border-t border-vx-line pt-2.5 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-vx-ink-muted">目录前缀映射规则（源相对路径前缀 → 工程相对路径前缀）</span>
            <Button
              size="sm"
              variant="ghost"
              icon={<Plus className="w-3 h-3" />}
              onClick={() =>
                setSyncCfg((c) => ({
                  ...c,
                  mappings: [...c.mappings, { sourcePrefix: "", targetPrefix: "" }],
                }))
              }
            >
              新增映射
            </Button>
          </div>
          {syncCfg.mappings.map((m, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <Input
                value={m.sourcePrefix}
                onChange={(e) =>
                  setSyncCfg((c) => ({
                    ...c,
                    mappings: c.mappings.map((x, i) =>
                      i === idx ? { ...x, sourcePrefix: e.target.value } : x,
                    ),
                  }))
                }
                placeholder="源前缀（如 ui/icons）"
                className="flex-1 vx-mono"
              />
              <span className="text-vx-ink-muted">→</span>
              <Input
                value={m.targetPrefix}
                onChange={(e) =>
                  setSyncCfg((c) => ({
                    ...c,
                    mappings: c.mappings.map((x, i) =>
                      i === idx ? { ...x, targetPrefix: e.target.value } : x,
                    ),
                  }))
                }
                placeholder="目标前缀（如 Assets/UI/Icons）"
                className="flex-1 vx-mono"
              />
              <Button
                size="sm"
                variant="ghost"
                icon={<Trash2 className="w-3.5 h-3.5" />}
                onClick={() =>
                  setSyncCfg((c) => ({
                    ...c,
                    mappings: c.mappings.filter((_, i) => i !== idx),
                  }))
                }
              />
            </div>
          ))}
        </div>

        {/* Preview or Execution result */}
        {preview && (
          <div className="rounded-[6px] border border-vx-line bg-vx-surface p-3 text-[11.5px] flex flex-col gap-2">
            <div className="flex items-center justify-between vx-mono">
              <span className="text-vx-ink font-medium">
                Dry-Run 预览：共 {preview.totalItems} 项（新增 {preview.newCount} / 覆盖{" "}
                {preview.overwriteCount} / .meta 回写 {preview.metaPatchCount}）
              </span>
              <StatusPill tone="pending">未写入磁盘</StatusPill>
            </div>
            <div className="max-h-[150px] overflow-y-auto divide-y divide-vx-line">
              {preview.items.map((it) => (
                <div key={it.relPath} className="py-1 flex items-center justify-between gap-2 vx-mono text-[11px]">
                  <span className="text-vx-ink truncate">
                    {it.relPath} → {it.targetRelPath}
                  </span>
                  <span className="text-vx-ink-muted shrink-0">
                    {it.targetExists ? "覆盖" : "新增"}
                    {it.nineSlice ? ` · 9-Slice(${it.nineSlice.join(",")})` : ""}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {execResult && (
          <div className="rounded-[6px] border border-vx-ok/30 bg-vx-ok/5 p-3 text-[11.5px] vx-mono flex flex-col gap-1">
            <div className="text-vx-ink">
              同步完成：新增 {execResult.exportedCount} · 覆盖 {execResult.overwrittenCount} · 相同跳过{" "}
              {execResult.skippedIdenticalCount} · 失败 {execResult.failedCount} · Unity .meta 更新{" "}
              {execResult.unityMetaUpdatedCount}
            </div>
            {execResult.backupDir && (
              <div className="text-vx-ink-soft">覆盖前备份目录：{execResult.backupDir}</div>
            )}
          </div>
        )}
      </div>

      {/* Reports & Webhook row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Standalone Report */}
        <div className="rounded-[8px] border border-vx-line bg-vx-rail p-4 flex flex-col gap-3">
          <h3 className="text-[13px] font-semibold text-vx-ink">独立变更与返修审核报告</h3>
          <p className="text-[11.5px] text-vx-ink-soft">
            生成零外部依赖的深色 HTML 交互报告或 Markdown 清单，可直接发给外包/策划/程序确认返修项。
          </p>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              icon={<FileCode2 className="w-3.5 h-3.5" />}
              onClick={() => void handleExportReport("html")}
            >
              导出独立 HTML 报告
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon={<FileText className="w-3.5 h-3.5" />}
              onClick={() => void handleExportReport("md")}
            >
              导出 Markdown 清单
            </Button>
          </div>
          {logs.length > 0 && (
            <div className="border-t border-vx-line pt-2.5">
              <div className="text-[11px] text-vx-ink-muted mb-1.5">最近同步记录</div>
              <div className="flex flex-col gap-1 max-h-[120px] overflow-y-auto">
                {logs.slice(0, 5).map((l) => (
                  <div key={l.id} className="flex items-center justify-between text-[11px] vx-mono text-vx-ink-soft">
                    <span className="truncate max-w-[65%]">{l.targetRoot}</span>
                    <span>
                      +{l.exportedCount} ~{l.overwrittenCount} ={l.skippedIdenticalCount}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Webhook Notifications */}
        <div className="rounded-[8px] border border-vx-line bg-vx-rail p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h3 className="text-[13px] font-semibold text-vx-ink flex items-center gap-1.5">
              <Bell className="w-4 h-4 text-vx-studio" />
              Webhook 群机器人通知
            </h3>
            <label className="inline-flex items-center gap-1.5 text-[12px] text-vx-ink-soft cursor-pointer">
              <input
                type="checkbox"
                checked={webhookCfg.enabled}
                onChange={(e) => setWebhookCfg((w) => ({ ...w, enabled: e.target.checked }))}
                className="accent-vx-studio"
              />
              同步后自动推送
            </label>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={webhookCfg.kind}
              onChange={(e) => setWebhookCfg((w) => ({ ...w, kind: e.target.value as WebhookKind }))}
              className="h-7 rounded-[6px] border border-vx-line bg-vx-surface px-2 text-[12px] text-vx-ink"
            >
              <option value="feishu">飞书 / Lark</option>
              <option value="we_com">企业微信</option>
              <option value="ding_talk">钉钉</option>
              <option value="generic">通用 JSON</option>
            </select>
            <Input
              value={webhookCfg.url}
              onChange={(e) => setWebhookCfg((w) => ({ ...w, url: e.target.value }))}
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
              className="flex-1 vx-mono"
            />
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !webhookCfg.url.trim()}
              icon={<Send className="w-3.5 h-3.5" />}
              onClick={() => void handleTestWebhook()}
            >
              发送测试通知
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
