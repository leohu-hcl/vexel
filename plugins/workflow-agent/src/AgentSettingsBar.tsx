import { useState } from "react";
import { CheckCircle2, PlugZap, RefreshCw, Save, Sparkles, XCircle } from "lucide-react";
import { Button, Input, NumericField, Select, StatusPill } from "@vexel/ui-kit";
import type { PluginContext } from "@vexel/sdk";
import type {
  AgentGlobalConfig,
  AgentModelOption,
  AgentProfileConfig,
  AgentTestResult,
  AgentToolKind,
  AgentToolStatus,
} from "./types";

const EMPTY_PROFILE: AgentProfileConfig = {
  executablePath: "",
  model: "",
  reasoningEffort: "",
  extraArgs: "",
};

export function AgentSettingsBar({
  ctx,
  config,
  tools,
  hasReviewView = true,
  onConfigChange,
  onSaveConfig,
  onRedetect,
}: {
  ctx: PluginContext;
  config: AgentGlobalConfig;
  tools: AgentToolStatus[];
  hasReviewView?: boolean;
  onConfigChange: (next: AgentGlobalConfig) => void;
  onSaveConfig: (next: AgentGlobalConfig) => Promise<void>;
  onRedetect: () => Promise<void>;
}) {
  const [models, setModels] = useState<AgentModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AgentTestResult | null>(null);

  const activeTool = config.activeTool;
  const activeProfile = config.profiles[activeTool] ?? EMPTY_PROFILE;

  const updateProfile = (patch: Partial<AgentProfileConfig>) => {
    const merged: AgentProfileConfig = { ...activeProfile, ...patch };
    onConfigChange({
      ...config,
      profiles: {
        ...config.profiles,
        [activeTool]: merged,
      },
    });
  };

  const handleFetchModels = async (tool: AgentToolKind) => {
    setLoadingModels(true);
    try {
      await onSaveConfig(config);
      const list = await ctx.host.call<AgentModelOption[]>("agent", "fetchModels", { tool });
      setModels(list);
      ctx.host.toast("info", `已从 ${tool} 本地配置读取 ${list.length} 个可用模型`);
    } catch (err) {
      ctx.host.toast("error", `读取模型列表失败: ${String(err)}`);
    } finally {
      setLoadingModels(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      await onSaveConfig(config);
      const res = await ctx.host.call<AgentTestResult>("agent", "testTool", {
        tool: activeTool,
      });
      setTestResult(res);
      ctx.host.toast(
        res.ok ? "success" : "error",
        res.ok
          ? `${activeTool} 连通性测试成功 (${res.durationMs}ms)`
          : `${activeTool} 测试失败: ${res.error ?? "未知错误"}`,
      );
    } catch (err) {
      ctx.host.toast("error", `连通性测试异常: ${String(err)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="rounded-[8px] border border-vx-line bg-vx-rail p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-vx-studio" />
          <h3 className="text-[13px] font-semibold text-vx-ink">
            本地 AI Agent CLI 自动探测与调度配置（5 引擎）
          </h3>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            onClick={() => void onRedetect()}
          >
            重新探测
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={testing}
            icon={<PlugZap className="w-3.5 h-3.5" />}
            onClick={() => void handleTest()}
          >
            {testing ? "测试中…" : "连通测试"}
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon={<Save className="w-3.5 h-3.5" />}
            onClick={() => void onSaveConfig(config)}
          >
            保存配置
          </Button>
        </div>
      </div>

      {/* 5-CLI detector cards */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
        {tools.map((t) => {
          const selected = t.tool === activeTool;
          return (
            <button
              key={t.tool}
              type="button"
              onClick={() => {
                onConfigChange({ ...config, activeTool: t.tool });
                setModels([]);
                setTestResult(null);
              }}
              title={t.resolvedPath ?? "未在 PATH 中检测到可执行文件"}
              className={`p-2.5 rounded-[6px] border text-left cursor-pointer transition-colors ${
                selected
                  ? "border-vx-studio bg-vx-studio/14"
                  : "border-vx-line bg-vx-surface hover:border-vx-line-strong"
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[12px] font-medium text-vx-ink truncate">
                  {t.displayName}
                </span>
                {t.installed ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-vx-ok shrink-0" />
                ) : (
                  <XCircle className="w-3.5 h-3.5 text-vx-ink-muted shrink-0" />
                )}
              </div>
              <div className="vx-mono text-[10px] text-vx-ink-muted truncate mt-1">
                {t.installed ? t.resolvedPath : "未检测到"}
              </div>
            </button>
          );
        })}
      </div>

      {/* Active profile config */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-2.5">
        <label className="flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-vx-ink-muted">模型名称（留空用 CLI 默认）</span>
            <button
              type="button"
              disabled={loadingModels}
              onClick={() => void handleFetchModels(activeTool)}
              className="text-[10.5px] text-[#67c2ff] hover:underline cursor-pointer"
            >
              {loadingModels ? "读取中…" : "读取本地模型"}
            </button>
          </div>
          <Input
            list="vexel-agent-models"
            value={activeProfile.model}
            onChange={(e) => updateProfile({ model: e.target.value })}
            placeholder="例如 gpt-5 / claude-sonnet-4"
            className="vx-mono"
          />
          <datalist id="vexel-agent-models">
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </datalist>
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-vx-ink-muted">推理深度（Reasoning Effort）</span>
          <Select
            value={activeProfile.reasoningEffort}
            onChange={(e) => updateProfile({ reasoningEffort: e.target.value })}
            wrapperClassName="w-full"
          >
            <option value="">默认 (auto)</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="max">max</option>
          </Select>
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-vx-ink-muted">
            门禁自动回写策略{!hasReviewView ? "（需启用审核门禁）" : ""}
          </span>
          <Select
            value={config.writebackMode}
            disabled={!hasReviewView}
            onChange={(e) => onConfigChange({ ...config, writebackMode: e.target.value })}
            wrapperClassName="w-full"
          >
            <option value="advisory">仅建议（人工手动采纳）</option>
            <option value="mark_rejected">AI 判 Reject 自动标为需返修</option>
            <option value="auto_approve_low_risk">低风险 Approve 自动放行 + Reject 标返修</option>
          </Select>
        </label>

        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-vx-ink-muted">超时阈值（秒）</span>
          <NumericField
            prefix="SEC"
            value={config.timeoutSecs}
            min={30}
            max={1800}
            step={30}
            onChange={(v) =>
              onConfigChange({ ...config, timeoutSecs: Math.max(30, Number(v) || 240) })
            }
          />
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-vx-ink-muted">
            自定义可执行文件路径（覆盖 PATH 探测）
          </span>
          <Input
            value={activeProfile.executablePath}
            onChange={(e) => updateProfile({ executablePath: e.target.value })}
            placeholder="留空自动从 PATH / APPDATA npm 探测"
            className="vx-mono"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-vx-ink-muted">项目附加审图规范 Prompt（可选）</span>
          <Input
            value={config.customPrompt}
            onChange={(e) => onConfigChange({ ...config, customPrompt: e.target.value })}
            placeholder="例如：所有主界面按钮须保持 2px 暖金描边，禁止白边锯齿…"
          />
        </label>
      </div>

      {testResult && (
        <div className="rounded-[6px] border border-vx-line bg-vx-surface px-3 py-2 flex items-center justify-between gap-2 text-[11.5px] vx-mono">
          <div className="flex items-center gap-2 min-w-0">
            <StatusPill tone={testResult.ok ? "approved" : "rejected"}>
              {testResult.ok ? "PASS" : "FAIL"}
            </StatusPill>
            <span className="text-vx-ink truncate">
              {testResult.ok ? testResult.output || "OK" : testResult.error}
            </span>
          </div>
          <span className="text-vx-ink-muted shrink-0">{testResult.durationMs}ms</span>
        </div>
      )}
    </div>
  );
}
