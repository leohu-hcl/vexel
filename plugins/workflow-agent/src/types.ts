export type AgentToolKind = "agy" | "codex" | "claude" | "omp" | "pi";
export type AgentVerdict = "approve" | "needs_review" | "reject";
export type AgentRiskLevel = "low" | "medium" | "high";

export interface AgentProfileConfig {
  executablePath: string;
  model: string;
  reasoningEffort: string;
  extraArgs: string;
}

export interface AgentGlobalConfig {
  activeTool: AgentToolKind;
  timeoutSecs: number;
  writebackMode: "advisory" | "mark_rejected" | "auto_approve_low_risk" | string;
  customPrompt: string;
  profiles: Record<string, AgentProfileConfig>;
}

export interface AgentToolStatus {
  tool: AgentToolKind;
  displayName: string;
  installed: boolean;
  resolvedPath?: string | null;
  supportsWorkspaceMode: boolean;
}

export interface AgentModelOption {
  id: string;
  label: string;
  reasoningLevels: string[];
  defaultReasoningLevel?: string | null;
}

export interface AgentTestResult {
  ok: boolean;
  tool: string;
  model: string;
  durationMs: number;
  output: string;
  error?: string | null;
}

export interface AgentStreamEvent {
  runId: string;
  kind: string;
  text: string;
  toolName?: string | null;
  tokens?: number | null;
  timestampMs: number;
}

export interface AgentItemReviewRecord {
  id: string;
  workspaceId: string;
  relPath: string;
  contentHash: string;
  tool: string;
  model: string;
  verdict: AgentVerdict;
  risk: AgentRiskLevel;
  summary: string;
  findings: string[];
  suggestedNote: string;
  rawOutput: string;
  trace: string;
  durationMs: number;
  createdMs: number;
}

export interface DirectoryReviewIssue {
  relPath: string;
  severity: string;
  category: string;
  message: string;
  suggestion: string;
}

export interface DirectoryItemVerdict {
  relPath: string;
  verdict: AgentVerdict;
  summary: string;
}

export interface AgentDirectoryReviewRecord {
  id: string;
  workspaceId: string;
  dirPrefix: string;
  assetCount: number;
  tool: string;
  model: string;
  verdict: AgentVerdict;
  risk: AgentRiskLevel;
  summary: string;
  issues: DirectoryReviewIssue[];
  itemVerdicts: DirectoryItemVerdict[];
  rawOutput: string;
  trace: string;
  durationMs: number;
  createdMs: number;
}
