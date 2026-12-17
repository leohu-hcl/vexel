import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Brain,
  Check,
  ChevronDown,
  Loader2,
  RefreshCw,
  Settings2,
} from "lucide-react";
import { api } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type {
  AgentApplyMode,
  AgentModelOption,
  AgentReviewConfig,
  AgentToolKind,
  AgentToolStatus,
} from "../types";
import {
  formatEffortBadge,
  getEffortCliHint,
  getEffortOptionsForTool,
} from "./agentEffortUtils";

const TOOL_LIST: { id: AgentToolKind; label: string }[] = [
  { id: "agy", label: "Antigravity" },
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude" },
  { id: "omp", label: "OMP" },
  { id: "pi", label: "Pi" },
];

const APPLY_MODES: { id: AgentApplyMode; label: string; tip: string }[] = [
  { id: "suggest_only", label: "仅建议", tip: "只记录 AI 结论，不自动改动审核状态" },
  { id: "auto_approve_safe", label: "安全自动放行", tip: "低风险 approve 自动标为已放行" },
  { id: "auto_apply_all", label: "全自动应用", tip: "approve 自动放行，ignore 自动忽略" },
];

const quickModelCache: Record<string, AgentModelOption[]> = {};

function shortModelLabel(model: string): string {
  const m = model.trim();
  if (!m) return "";
  // Compact long model ids for header pill display
  const stripped = m
    .replace(/^gemini-4-/, "")
    .replace(/^claude-/, "")
    .replace(/^anthropic\//, "")
    .replace(/^openai\//, "")
    .replace(/^google\//, "");
  return stripped.length > 18 ? `${stripped.slice(0, 17)}…` : stripped;
}

export const AgentQuickSwitcher: React.FC = () => {
  const {
    globalConfig,
    updateAgentReviewConfig,
    setSettingsModalOpen,
  } = useVaultStore();

  const [open, setOpen] = useState(false);
  const [statuses, setStatuses] = useState<AgentToolStatus[]>([]);
  const [models, setModels] = useState<AgentModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [saving, setSaving] = useState(false);
  const [customModel, setCustomModel] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const agentCfg: AgentReviewConfig | undefined = globalConfig?.agent_review;
  const activeTool: AgentToolKind = agentCfg?.active_tool ?? "agy";
  const activeProfile = agentCfg?.profiles?.[activeTool] ?? {
    executable_path: "",
    model: "",
    reasoning_effort: "",
    extra_args: "",
  };
  const activeEffort = (activeProfile.reasoning_effort ?? "").trim().toLowerCase();
  const selectedModelOption = models.find((m) => m.id === (activeProfile.model ?? "").trim()) ?? null;
  const effortOptions = getEffortOptionsForTool(activeTool, selectedModelOption);
  const effortBadge = formatEffortBadge(activeEffort);
  const applyMode: AgentApplyMode = agentCfg?.apply_mode ?? "suggest_only";

  // Close popover on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // Fast pure-Rust PATH detection when opening popover (0 subprocesses)
  useEffect(() => {
    if (!open) return;
    api
      .detectAgentTools()
      .then((list) => setStatuses(list))
      .catch(() => {});
  }, [open]);

  const modelReqRef = useRef(0);

  const loadModels = async (tool: AgentToolKind, customPath: string, force = false) => {
    const reqId = ++modelReqRef.current;
    const key = `${tool}::${customPath.trim()}`;
    if (!force && quickModelCache[key]?.length) {
      setModels(quickModelCache[key]);
      setLoadingModels(false);
      return;
    }
    setModels([]);
    setLoadingModels(true);
    try {
      const opts = await api.fetchAgentModels(tool, customPath || null);
      if (modelReqRef.current !== reqId) return;
      if (opts.length > 0) {
        quickModelCache[key] = opts;
      } else {
        delete quickModelCache[key];
      }
      setModels(opts);
    } catch {
      if (modelReqRef.current !== reqId) return;
      setModels([]);
    } finally {
      if (modelReqRef.current === reqId) {
        setLoadingModels(false);
      }
    }
  };

  useEffect(() => {
    if (!open) return;
    setCustomModel(activeProfile.model ?? "");
    loadModels(activeTool, activeProfile.executable_path ?? "", false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeTool]);

  const patchAgent = async (updater: (prev: AgentReviewConfig) => AgentReviewConfig) => {
    if (!agentCfg) return;
    setSaving(true);
    try {
      await updateAgentReviewConfig(updater(agentCfg));
    } finally {
      setSaving(false);
    }
  };

  const handleSelectTool = (tool: AgentToolKind) => {
    if (tool === activeTool) return;
    patchAgent((prev) => ({ ...prev, active_tool: tool }));
  };

  const handleSelectModel = (modelId: string) => {
    setCustomModel(modelId);
    patchAgent((prev) => ({
      ...prev,
      profiles: {
        ...prev.profiles,
        [activeTool]: {
          ...(prev.profiles[activeTool] ?? {
            executable_path: "",
            model: "",
            reasoning_effort: "",
            extra_args: "",
          }),
          model: modelId.trim(),
        },
      },
    }));
  };

  const handleSelectEffort = (effort: string) => {
    const clean = effort.trim().toLowerCase();
    if (clean === activeEffort) return;
    patchAgent((prev) => ({
      ...prev,
      profiles: {
        ...prev.profiles,
        [activeTool]: {
          ...(prev.profiles[activeTool] ?? {
            executable_path: "",
            model: "",
            reasoning_effort: "",
            extra_args: "",
          }),
          reasoning_effort: clean,
        },
      },
    }));
  };

  const handleSelectApplyMode = (mode: AgentApplyMode) => {
    if (mode === applyMode) return;
    patchAgent((prev) => ({ ...prev, apply_mode: mode }));
  };

  const shortModel = shortModelLabel(activeProfile.model ?? "");

  return (
    <div ref={wrapRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title={`当前 AI 审核引擎：${activeTool}${activeProfile.model ? ` / ${activeProfile.model}` : ""}${effortBadge ? ` · 思考强度: ${effortBadge}` : ""}（点击快捷切换）`}
        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition cursor-pointer ${
          open
            ? "bg-violet-600/25 border-violet-400/60 text-violet-200 ring-1 ring-violet-500/30"
            : "bg-violet-600/12 hover:bg-violet-600/22 border-violet-500/35 text-violet-300"
        }`}
      >
        <Bot className="w-3.5 h-3.5 shrink-0" />
        <span className="font-mono">{activeTool}</span>
        {shortModel && (
          <span className="hidden xl:inline text-[10.5px] font-mono text-violet-300/75 max-w-[120px] truncate">
            · {shortModel}
          </span>
        )}
        {effortBadge && (
          <span className="hidden xl:inline px-1 py-0 rounded bg-violet-500/25 border border-violet-400/35 text-[9.5px] font-mono text-violet-100 shrink-0">
            {effortBadge}
          </span>
        )}
        <ChevronDown
          className={`w-3 h-3 text-violet-300/80 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-[310px] rounded-2xl bg-bg-surface border border-border-strong shadow-2xl z-50 overflow-hidden text-xs">
          {/* Header */}
          <div className="px-3.5 py-2.5 border-b border-border-subtle flex items-center justify-between bg-bg-base/50">
            <span className="font-semibold text-text-primary flex items-center gap-1.5">
              <Bot className="w-3.5 h-3.5 text-violet-400" />
              AI 审核引擎快切
            </span>
            {saving && (
              <span className="inline-flex items-center gap-1 text-[10px] text-indigo-300">
                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                保存中
              </span>
            )}
          </div>

          <div className="p-3.5 space-y-3.5">
            {/* 1. Tool picker */}
            <div>
              <div className="text-[10.5px] font-medium text-text-muted mb-1.5">审核 CLI 工具</div>
              <div className="grid grid-cols-3 gap-1.5">
                {TOOL_LIST.map((t) => {
                  const st = statuses.find((s) => s.tool === t.id);
                  const selected = activeTool === t.id;
                  return (
                    <button
                      key={t.id}
                      onClick={() => handleSelectTool(t.id)}
                      title={st?.resolved_path ?? (st?.installed === false ? "未检测到安装" : t.label)}
                      className={`px-2 py-1.5 rounded-lg border text-left flex items-center justify-between gap-1 transition cursor-pointer ${
                        selected
                          ? "bg-violet-600/20 border-violet-500/60 text-violet-200 font-medium"
                          : "bg-bg-base/70 border-border-subtle text-text-secondary hover:border-border-strong hover:text-text-primary"
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                            st
                              ? st.installed
                                ? "bg-emerald-400"
                                : "bg-zinc-500"
                              : "bg-zinc-600"
                          }`}
                        />
                        <span className="truncate text-[11px]">{t.label}</span>
                      </span>
                      {selected && <Check className="w-3 h-3 text-violet-300 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. Model selector */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[10.5px] font-medium text-text-muted">模型（来自工具配置）</span>
                <button
                  onClick={() => loadModels(activeTool, activeProfile.executable_path ?? "", true)}
                  disabled={loadingModels}
                  title="重新从该工具的配置或 CLI 读取模型列表"
                  className="inline-flex items-center gap-1 text-[10px] text-indigo-400 hover:text-indigo-300 cursor-pointer"
                >
                  <RefreshCw className={`w-2.5 h-2.5 ${loadingModels ? "animate-spin" : ""}`} />
                  刷新列表
                </button>
              </div>
              <select
                value={
                  !customModel
                    ? ""
                    : models.some((m) => m.id === customModel)
                      ? customModel
                      : "__custom__"
                }
                onChange={(e) => {
                  if (e.target.value !== "__custom__") {
                    handleSelectModel(e.target.value);
                  }
                }}
                className="w-full bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5 text-[11.5px] font-mono text-text-primary focus:outline-none focus:border-indigo-500 cursor-pointer"
              >
                <option value="">(使用工具默认模型)</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                  </option>
                ))}
                {customModel && !models.some((m) => m.id === customModel) && (
                  <option value="__custom__">自定义：{customModel}</option>
                )}
              </select>
              {!loadingModels && models.length === 0 && (
                <div className="mt-1 text-[10px] text-text-muted">
                  未从 {activeTool} 读取到已配置模型（将使用工具默认模型，或前往设置手填）
                </div>
              )}
            </div>

            {/* 2.5 Reasoning effort selector */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[10.5px] font-medium text-text-muted inline-flex items-center gap-1">
                  <Brain className="w-3 h-3 text-violet-400" />
                  思考强度 (Reasoning Effort)
                </span>
                {selectedModelOption?.default_reasoning_level && !activeEffort && (
                  <span className="text-[10px] font-mono text-text-muted">
                    默认: {selectedModelOption.default_reasoning_level}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1 bg-bg-base p-1 rounded-lg border border-border-subtle">
                {effortOptions.map((opt) => {
                  const selected = activeEffort === opt.value;
                  return (
                    <button
                      key={opt.value || "default"}
                      type="button"
                      onClick={() => handleSelectEffort(opt.value)}
                      title={opt.tip}
                      className={`flex-1 min-w-[42px] px-1.5 py-1 rounded-md text-[10.5px] font-medium transition cursor-pointer ${
                        selected
                          ? "bg-violet-600/30 text-violet-100 border border-violet-500/50"
                          : "text-text-muted hover:text-text-primary border border-transparent"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <div className="mt-1 text-[9.5px] font-mono text-text-muted truncate" title={getEffortCliHint(activeTool, activeEffort)}>
                {getEffortCliHint(activeTool, activeEffort)}
              </div>
            </div>

            {/* 3. Apply mode */}
            <div>
              <div className="text-[10.5px] font-medium text-text-muted mb-1.5">审核结论应用方式</div>
              <div className="grid grid-cols-3 gap-1 bg-bg-base p-1 rounded-lg border border-border-subtle">
                {APPLY_MODES.map((m) => (
                  <button
                    key={m.id}
                    onClick={() => handleSelectApplyMode(m.id)}
                    title={m.tip}
                    className={`py-1 px-1.5 rounded-md text-[10.5px] transition cursor-pointer ${
                      applyMode === m.id
                        ? "bg-indigo-600 text-white font-medium"
                        : "text-text-muted hover:text-text-primary"
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Footer link to full Agent Settings */}
          <div className="px-3.5 py-2 border-t border-border-subtle bg-bg-base/50">
            <button
              onClick={() => {
                setOpen(false);
                setSettingsModalOpen(true, "agent");
              }}
              className="w-full py-1.5 rounded-lg hover:bg-bg-hover text-[11px] text-indigo-300 hover:text-indigo-200 font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer transition"
            >
              <Settings2 className="w-3.5 h-3.5" />
              编辑审核提示词、批大小与高级设置 →
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
