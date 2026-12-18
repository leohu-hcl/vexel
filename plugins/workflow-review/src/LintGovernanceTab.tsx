import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AlertTriangle, Copy, Play, Save, ShieldCheck } from "lucide-react";
import { Button, Input, NumericField, StatusPill } from "@vexel/ui-kit";
import type {
  LintGovernanceReport,
  LintRules,
  PluginContext,
  WorkspaceConfig,
  WorkspaceReviewConfig,
} from "@vexel/sdk";

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export function LintGovernanceTab({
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
  const [rules, setRules] = useState<LintRules>(config.lintRules);
  const [skipText, setSkipText] = useState(config.lintRules.skipLintGlobs.join(", "));
  const [exemptText, setExemptText] = useState(config.lintRules.alignExemptGlobs.join(", "));
  const [report, setReport] = useState<LintGovernanceReport | null>(null);
  const [running, setRunning] = useState(false);
  const [sevFilter, setSevFilter] = useState<"all" | "error" | "warning" | "info">("all");

  useEffect(() => {
    setRules(config.lintRules);
    setSkipText(config.lintRules.skipLintGlobs.join(", "));
    setExemptText(config.lintRules.alignExemptGlobs.join(", "));
  }, [config]);

  const buildRules = (): LintRules => ({
    ...rules,
    skipLintGlobs: skipText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    alignExemptGlobs: exemptText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  });

  const handleSaveAndRun = useCallback(
    async (runAfter: boolean) => {
      const nextRules = buildRules();
      await onSaveConfig({ ...config, lintRules: nextRules });
      if (!runAfter) return;
      setRunning(true);
      try {
        const res = await ctx.host.call<LintGovernanceReport>("review", "lint", {
          workspaceId: workspace.id,
        });
        setReport(res);
        ctx.host.toast(
          res.summary.errorCount > 0 ? "info" : "success",
          `体检完成：健康分 ${res.summary.healthScore}/100（${res.issues.length} 条告警）`,
        );
      } catch (err) {
        ctx.host.toast("error", `规范体检失败: ${String(err)}`);
      } finally {
        setRunning(false);
      }
    },
    [ctx, workspace.id, config, rules, skipText, exemptText, onSaveConfig],
  );

  const filteredIssues = useMemo(
    () =>
      (report?.issues ?? []).filter(
        (i) => sevFilter === "all" || i.severity === sevFilter,
      ),
    [report?.issues, sevFilter],
  );

  const issuesScrollRef = useRef<HTMLDivElement | null>(null);
  const issuesVirtualizer = useVirtualizer({
    count: filteredIssues.length,
    getScrollElement: () => issuesScrollRef.current,
    estimateSize: () => 82,
    overscan: 6,
  });

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-4 bg-vx-ground/90">
      {/* Lint rule editor card */}
      <div className="rounded-[8px] border border-vx-line bg-vx-rail p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <h3 className="text-[13px] font-semibold text-vx-ink flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-vx-studio" />
              切图规范体检规则（7 项静态规则 + 豁免 Glob）
            </h3>
            <p className="text-[11.5px] text-vx-ink-soft mt-0.5">
              同时支持无版本普通本地目录与 CAS 快照版本；保存规则后可直接驱动桌面端与 CLI 统一体检。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              icon={<Save className="w-3.5 h-3.5" />}
              onClick={() => void handleSaveAndRun(false)}
            >
              保存规则
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={running}
              icon={<Play className="w-3.5 h-3.5" />}
              onClick={() => void handleSaveAndRun(true)}
            >
              {running ? "体检扫描中…" : "保存并运行体检"}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          <NumericField
            prefix="体积上限 KB"
            value={rules.maxFileSizeKb}
            min={0}
            step={128}
            onChange={(v) => setRules((r) => ({ ...r, maxFileSizeKb: Math.max(0, Number(v) || 0) }))}
          />
          <NumericField
            prefix="最大单边 PX"
            value={rules.maxResolution}
            min={0}
            step={256}
            onChange={(v) => setRules((r) => ({ ...r, maxResolution: Math.max(0, Number(v) || 0) }))}
          />
          <NumericField
            prefix="透明留白上限 %"
            value={rules.maxTransparentMarginPct}
            min={0}
            max={99}
            step={5}
            onChange={(v) =>
              setRules((r) => ({
                ...r,
                maxTransparentMarginPct: Math.min(99, Math.max(0, Number(v) || 0)),
              }))
            }
          />
        </div>

        <div className="flex flex-wrap gap-4 text-[12px] text-vx-ink-soft">
          {(
            [
              ["requireEvenDimensions", "要求偶数尺寸 (2px)"],
              ["requireMultipleOf4", "强制 4px 对齐 (ETC2/ASTC)"],
              ["forbidNonAsciiFilename", "禁止中文/非 ASCII 路径"],
              ["forbidSpacesOrSpecialChars", "禁止空格与特殊符号"],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={rules[key]}
                onChange={(e) => setRules((r) => ({ ...r, [key]: e.target.checked }))}
                className="accent-vx-studio"
              />
              <span>{label}</span>
            </label>
          ))}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-vx-ink-muted">跳过体检 Glob（逗号分隔）</span>
            <Input
              value={skipText}
              onChange={(e) => setSkipText(e.target.value)}
              placeholder="例如: **/raw/**, **/*.psd"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-vx-ink-muted">尺寸对齐豁免 Glob（逗号分隔）</span>
            <Input
              value={exemptText}
              onChange={(e) => setExemptText(e.target.value)}
              placeholder="例如: ui/slices/**, **/btn_*.png"
            />
          </label>
        </div>
      </div>

      {/* Results & Asset Governance */}
      {report && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2.5">
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-3">
              <div className="text-[11px] text-vx-ink-muted">资产健康分</div>
              <div
                className={`text-[22px] font-semibold vx-mono mt-1 ${
                  report.summary.healthScore >= 85
                    ? "text-vx-ok"
                    : report.summary.healthScore >= 60
                      ? "text-vx-warn"
                      : "text-vx-danger"
                }`}
              >
                {report.summary.healthScore}
                <span className="text-[12px] text-vx-ink-muted">/100</span>
              </div>
            </div>
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-3">
              <div className="text-[11px] text-vx-ink-muted">扫描总量</div>
              <div className="text-[18px] font-semibold vx-mono text-vx-ink mt-1">
                {report.summary.totalFiles} 项
              </div>
              <div className="text-[10.5px] vx-mono text-vx-ink-muted">
                {formatBytes(report.summary.totalBytes)}
              </div>
            </div>
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-3">
              <div className="text-[11px] text-vx-ink-muted">严重错误</div>
              <div className="text-[20px] font-semibold vx-mono text-vx-danger mt-1">
                {report.summary.errorCount}
              </div>
            </div>
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-3">
              <div className="text-[11px] text-vx-ink-muted">规范警告</div>
              <div className="text-[20px] font-semibold vx-mono text-vx-warn mt-1">
                {report.summary.warningCount}
              </div>
            </div>
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-3">
              <div className="text-[11px] text-vx-ink-muted">重复文件浪费</div>
              <div className="text-[18px] font-semibold vx-mono text-vx-ink mt-1">
                {report.summary.duplicateGroupCount} 组
              </div>
              <div className="text-[10.5px] vx-mono text-vx-ink-muted">
                {formatBytes(report.summary.duplicateWastedBytes)}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            {/* Issues table */}
            <div className="lg:col-span-2 rounded-[8px] border border-vx-line bg-vx-rail flex flex-col overflow-hidden">
              <div className="px-3.5 py-2.5 border-b border-vx-line flex items-center justify-between">
                <span className="text-[12px] font-medium text-vx-ink flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-vx-warn" />
                  告警清单 ({filteredIssues.length})
                </span>
                <div className="flex items-center gap-1">
                  {(["all", "error", "warning", "info"] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setSevFilter(s)}
                      className={`h-6 px-2 rounded text-[11px] cursor-pointer ${
                        sevFilter === s
                          ? "bg-vx-studio/20 text-vx-ink"
                          : "text-vx-ink-muted hover:text-vx-ink"
                      }`}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
              <div ref={issuesScrollRef} className="max-h-[360px] overflow-y-auto">
                {filteredIssues.length === 0 ? (
                  <div className="p-6 text-center text-[12px] text-vx-ok">
                    全部通过，当前筛选项无规范问题！
                  </div>
                ) : (
                  <div
                    style={{
                      height: `${issuesVirtualizer.getTotalSize()}px`,
                      width: "100%",
                      position: "relative",
                    }}
                  >
                    {issuesVirtualizer.getVirtualItems().map((vRow) => {
                      const iss = filteredIssues[vRow.index];
                      if (!iss) return null;
                      return (
                        <div
                          key={`${iss.relPath}-${iss.ruleCode}-${vRow.index}`}
                          data-index={vRow.index}
                          ref={issuesVirtualizer.measureElement}
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            width: "100%",
                            transform: `translateY(${vRow.start}px)`,
                          }}
                          className="px-3.5 py-2 border-b border-vx-line flex items-start justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <StatusPill
                                tone={
                                  iss.severity === "error"
                                    ? "rejected"
                                    : iss.severity === "warning"
                                      ? "pending"
                                      : "neutral"
                                }
                              >
                                {iss.ruleCode}
                              </StatusPill>
                              <span className="vx-mono text-[11.5px] text-vx-ink truncate">
                                {iss.relPath}
                              </span>
                            </div>
                            <div className="text-[12px] text-vx-ink-soft mt-1">{iss.message}</div>
                            <div className="text-[11px] text-vx-ink-muted">{iss.detail}</div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Governance breakdown */}
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-3.5 flex flex-col gap-3">
              <div>
                <h4 className="text-[11.5px] font-semibold text-vx-ink-soft uppercase tracking-wider">
                  格式体积分布
                </h4>
                <div className="mt-2 flex flex-col gap-1.5">
                  {report.summary.formatBreakdown.slice(0, 8).map((b) => (
                    <div key={b.ext} className="flex items-center justify-between text-[11.5px] vx-mono">
                      <span className="text-vx-ink uppercase">.{b.ext}</span>
                      <span className="text-vx-ink-soft">
                        {b.count} 项 · {formatBytes(b.totalBytes)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="border-t border-vx-line pt-3">
                <h4 className="text-[11.5px] font-semibold text-vx-ink-soft uppercase tracking-wider">
                  Top 体积资产
                </h4>
                <div className="mt-2 flex flex-col gap-1.5">
                  {report.summary.largestFiles.slice(0, 6).map((f) => (
                    <div key={f.relPath} className="flex items-center justify-between gap-2 text-[11px] vx-mono">
                      <span className="text-vx-ink truncate">{f.relPath}</span>
                      <span className="text-vx-ink-muted shrink-0">{formatBytes(f.sizeBytes)}</span>
                    </div>
                  ))}
                </div>
              </div>

              {report.summary.duplicateGroups.length > 0 && (
                <div className="border-t border-vx-line pt-3">
                  <h4 className="text-[11.5px] font-semibold text-vx-ink-soft uppercase tracking-wider flex items-center gap-1">
                    <Copy className="w-3 h-3" /> 重复哈希组
                  </h4>
                  <div className="mt-2 flex flex-col gap-1.5 text-[11px]">
                    {report.summary.duplicateGroups.slice(0, 4).map((g) => (
                      <div key={g.contentHash} className="p-2 rounded bg-vx-surface border border-vx-line">
                        <div className="vx-mono text-vx-warn">
                          {g.paths.length} 份相同 · 浪费 {formatBytes(g.wastedBytes)}
                        </div>
                        <div className="vx-mono text-vx-ink-muted truncate mt-0.5">
                          {g.paths.join(" / ")}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
