import type { AgentModelOption, AgentToolKind } from "../types";

export interface EffortOption {
  value: string; // "" means tool/model default
  label: string;
  shortLabel: string;
  tip: string;
}

const EFFORT_META: Record<string, { label: string; shortLabel: string; tip: string }> = {
  "": { label: "默认", shortLabel: "默认", tip: "跟随该工具或模型的默认思考强度" },
  off: { label: "关闭", shortLabel: "off", tip: "关闭深度思考，响应最快、耗时最低" },
  none: { label: "关闭", shortLabel: "none", tip: "不启用额外推理思考，速度最快" },
  minimal: { label: "极低", shortLabel: "min", tip: "极轻量推理，适合简单快速扫描" },
  low: { label: "低", shortLabel: "low", tip: "轻度思考，速度较快、成本低" },
  medium: { label: "中", shortLabel: "med", tip: "均衡模式，适合大多数日常切图审核" },
  high: { label: "高", shortLabel: "high", tip: "深度思考，适合对照效果图查漏切与复杂目录" },
  xhigh: { label: "极高", shortLabel: "xhigh", tip: "高深度推理，最细致但耗时与 Token 更高" },
  max: { label: "最大", shortLabel: "max", tip: "最大思考预算，适合最严格的整模块验收" },
  ultra: { label: "极限", shortLabel: "ultra", tip: "极限推理强度（仅部分模型支持）" },
};

const DEFAULT_TOOL_LEVELS: Record<AgentToolKind, string[]> = {
  codex: ["low", "medium", "high", "xhigh", "max"],
  claude: ["low", "medium", "high", "xhigh", "max"],
  agy: ["none", "low", "medium", "high", "xhigh", "max"],
  omp: ["off", "low", "medium", "high", "xhigh", "max"],
  pi: ["off", "low", "medium", "high", "xhigh", "max"],
};

export function getEffortOptionsForTool(
  tool: AgentToolKind,
  selectedModel?: AgentModelOption | null,
): EffortOption[] {
  const rawLevels =
    selectedModel?.reasoning_levels && selectedModel.reasoning_levels.length > 0
      ? selectedModel.reasoning_levels.filter((lv) => lv !== "persistent")
      : DEFAULT_TOOL_LEVELS[tool];

  const defaultTip = selectedModel?.default_reasoning_level
    ? `跟随模型默认（当前模型默认：${selectedModel.default_reasoning_level}）`
    : EFFORT_META[""].tip;

  const opts: EffortOption[] = [
    {
      value: "",
      label: "默认",
      shortLabel: "默认",
      tip: defaultTip,
    },
  ];

  for (const lv of rawLevels) {
    const key = lv.trim().toLowerCase();
    if (!key || opts.some((o) => o.value === key)) continue;
    const meta = EFFORT_META[key];
    opts.push({
      value: key,
      label: meta ? meta.label : key,
      shortLabel: meta ? meta.shortLabel : key,
      tip: meta ? `${meta.label} (${key}) — ${meta.tip}` : key,
    });
  }
  return opts;
}

export function formatEffortBadge(effort?: string): string {
  const clean = (effort ?? "").trim().toLowerCase();
  if (!clean || clean === "default" || clean === "auto") return "";
  return EFFORT_META[clean]?.shortLabel ?? clean;
}

export function getEffortCliHint(tool: AgentToolKind, effort?: string): string {
  const clean = (effort ?? "").trim().toLowerCase();
  if (!clean || clean === "default" || clean === "auto") {
    return "未显式传参，将使用 CLI / 模型默认思考强度";
  }
  switch (tool) {
    case "codex":
      return `将自动传递 -c model_reasoning_effort="${clean === "off" ? "none" : clean}"`;
    case "claude":
      return `将自动传递 --effort ${clean}`;
    case "agy":
      return `将自动传递 --effort ${clean === "off" ? "none" : clean}`;
    case "omp":
      return `将自动传递 --thinking=${clean === "none" ? "off" : clean}`;
    case "pi":
      return `将自动传递 --thinking ${clean === "none" ? "off" : clean}`;
  }
}
