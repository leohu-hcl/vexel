import { create } from "zustand";
import { api } from "../api/tauri";
import { filterDiffItems } from "../components/diffFilterUtils";
import type {
  AgentBatchProgressEvent,
  AgentBatchSummary,
  AgentReviewConfig,
  AgentReviewRecord,
  AuditLogEntry,
  ChangeType,
  CliInfo,
  DiffItem,
  DiffResult,
  DirectoryAgentReviewRecord,
  DirectoryReviewRequest,
  GlobalConfig,
  NasChangeNotice,
  Project,
  ReviewStatus,
  Revision,
  RevisionEntry,
  StorageStats,
} from "../types";

export type ActiveTab = "dashboard" | "diff" | "browser" | "lint" | "governance" | "audit";
export type ViewMode = "list" | "grid";
export type SettingsTab = "general" | "agent" | "cli";

export interface ToastMessage {
  id: number;
  kind: "success" | "info" | "error";
  text: string;
}

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

export interface SyncModalRequest {
  title?: string;
  fromSelector: string | null;
  toSelector: string;
  relPaths: string[] | null;
  statusFilter?: ReviewStatus | null;
}

export interface ReviewUndoSnapshot {
  projectId: string;
  label: string;
  entries: {
    rel_path: string;
    content_fingerprint: string;
    prev_status: ReviewStatus;
    prev_human_note: string;
    prev_consumer_note: string;
  }[];
}

const AUTO_ADVANCE_STORAGE_KEY = "artvault_auto_advance_review";
function loadAutoAdvancePref(): boolean {
  try {
    const v = localStorage.getItem(AUTO_ADVANCE_STORAGE_KEY);
    if (v === "0") return false;
    if (v === "1") return true;
  } catch {
    // ignore
  }
  return true;
}

interface VaultState {
  loading: boolean;
  globalConfig: GlobalConfig | null;
  storageStats: StorageStats | null;
  cliInfo: CliInfo | null;
  needsOnboarding: boolean;

  projects: Project[];
  activeProjectId: string | null;
  sourceOnline: boolean | null;

  revisions: Revision[];
  fromSelector: string; // "baseline" | "prev" | "empty" | revision id
  toSelector: string; // "latest" | revision id

  diffResult: DiffResult | null;
  diffLoading: boolean;
  revisionEntries: RevisionEntry[];
  browserRevSelector: string;
  auditLogs: AuditLogEntry[];

  activeTab: ActiveTab;
  selectedDiffPath: string | null;
  selectedEntryPath: string | null;
  browserLocateRequest: { relPath: string; nonce: number } | null;
  checkedPaths: string[];

  // Filters
  searchQuery: string;
  filterChangeType: "all" | ChangeType;
  filterReviewStatus: "all" | ReviewStatus;
  onlyDimChanged: boolean;
  onlyLint: boolean;
  onlyMetadataOnly: boolean;
  viewMode: ViewMode;
  gridScale: "sm" | "md" | "lg";

  // Modals & Alerts
  scanModalOpen: boolean;
  projectModalMode: null | "create" | "edit";
  settingsModalOpen: boolean;
  settingsInitialTab: SettingsTab;
  reportModalOpen: boolean;
  syncModalRequest: SyncModalRequest | null;
  commandPaletteOpen: boolean;
  shortcutsModalOpen: boolean;
  nasNotices: Record<string, NasChangeNotice>;
  toasts: ToastMessage[];
  toast: ToastMessage | null;
  confirmDialog: ConfirmDialogOptions | null;
  autoAdvanceOnReview: boolean;
  reviewUndoStack: ReviewUndoSnapshot[];

  // Agent Review live state
  agentReviewingPath: string | null;
  agentSingleError: { relPath: string; error: string } | null;
  agentBatchState: {
    current: number;
    total: number;
    chunkIndex: number;
    chunkTotal: number;
    relPath: string;
    succeeded: number;
    failed: number;
  } | null;
  agentLastBatchSummary: AgentBatchSummary | null;
  directoryReviews: Record<string, DirectoryAgentReviewRecord>;
  directoryReviewModalTarget: { dirPath: string; includeSubdirs: boolean } | null;
  directoryReportModalDir: string | null;

  // Actions
  showToast: (kind: ToastMessage["kind"], text: string) => void;
  clearToast: (id?: number) => void;
  pauseToast: (id: number) => void;
  resumeToast: (id: number) => void;
  askConfirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  resolveConfirm: (accepted: boolean) => void;
  hasAnyModalOpen: () => boolean;
  setAutoAdvanceOnReview: (enabled: boolean) => void;
  undoLastReview: () => Promise<void>;
  setActiveTab: (tab: ActiveTab) => void;
  setFilters: (patch: Partial<Pick<
    VaultState,
    | "searchQuery"
    | "filterChangeType"
    | "filterReviewStatus"
    | "onlyDimChanged"
    | "onlyLint"
    | "onlyMetadataOnly"
    | "viewMode"
    | "gridScale"
  >>) => void;
  setSelectedDiffPath: (path: string | null) => void;
  setSelectedEntryPath: (path: string | null) => void;
  locateInAssetBrowser: (relPath: string) => void;
  clearBrowserLocateRequest: () => void;
  toggleCheckedPath: (path: string) => void;
  setCheckedPaths: (paths: string[]) => void;

  setScanModalOpen: (open: boolean) => void;
  setProjectModalMode: (mode: null | "create" | "edit") => void;
  setSettingsModalOpen: (open: boolean, initialTab?: SettingsTab) => void;
  setReportModalOpen: (open: boolean) => void;
  openSyncModal: (req: SyncModalRequest) => void;
  closeSyncModal: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setShortcutsModalOpen: (open: boolean) => void;
  setNasNotice: (notice: NasChangeNotice) => void;
  clearNasNotice: (projectId: string) => void;
  runAgentReviewSingle: (item: DiffItem) => Promise<void>;
  runAgentReviewBatch: (items: DiffItem[]) => Promise<void>;
  runAgentReviewDirectory: (req: Omit<DirectoryReviewRequest, "project_id" | "revision_selector">) => Promise<void>;
  openDirectoryReviewModal: (dirPath: string, includeSubdirs: boolean) => void;
  closeDirectoryReviewModal: () => void;
  openDirectoryReportModal: (dirPath: string) => void;
  closeDirectoryReportModal: () => void;
  updateAgentReviewConfig: (agentReview: AgentReviewConfig) => Promise<void>;
  cancelAgentBatch: () => Promise<void>;
  clearAgentFeedback: () => void;
  handleAgentBatchProgress: (ev: AgentBatchProgressEvent) => void;
  patchDiffItemAgentReview: (relPath: string, rec: AgentReviewRecord) => void;

  bootstrap: () => Promise<void>;
  refreshStorageAndCli: () => Promise<void>;
  selectProject: (projectId: string) => Promise<void>;
  checkActiveSource: () => Promise<void>;
  refreshActiveProject: () => Promise<void>;
  setCompareRange: (fromSel: string, toSel: string) => Promise<void>;
  jumpToDiffAsset: (fromSel: string, toSel: string, relPath: string) => Promise<void>;
  selectBrowserRevision: (revSel: string) => Promise<void>;
  setBaseline: (revSelector: string) => Promise<void>;
  updateEntryReview: (
    entry: RevisionEntry,
    patch: {
      status?: ReviewStatus;
      human_note?: string;
      consumer_note?: string;
    },
  ) => Promise<void>;
  updateItemReview: (
    item: DiffItem,
    patch: {
      status?: ReviewStatus;
      human_note?: string;
      consumer_note?: string;
    },
  ) => Promise<void>;
  batchUpdateStatus: (items: DiffItem[], status: ReviewStatus) => Promise<void>;
  adoptAiSuggestions: (
    targets: { item: DiffItem; status: ReviewStatus; note?: string }[],
  ) => Promise<void>;
  applyTheme: (theme: string) => void;
}

let toastSeq = 1;
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();
let confirmResolver: ((accepted: boolean) => void) | null = null;

function scheduleToastDismiss(
  id: number,
  ms: number,
  dismiss: (id: number) => void,
) {
  const prev = toastTimers.get(id);
  if (prev) clearTimeout(prev);
  toastTimers.set(
    id,
    setTimeout(() => {
      toastTimers.delete(id);
      dismiss(id);
    }, ms),
  );
}

export const useVaultStore = create<VaultState>((set, get) => ({
  loading: true,
  globalConfig: null,
  storageStats: null,
  cliInfo: null,
  needsOnboarding: false,

  projects: [],
  activeProjectId: null,
  sourceOnline: null,

  revisions: [],
  fromSelector: "baseline",
  toSelector: "latest",

  diffResult: null,
  diffLoading: false,
  revisionEntries: [],
  browserRevSelector: "latest",
  auditLogs: [],

  activeTab: "diff",
  selectedDiffPath: null,
  selectedEntryPath: null,
  browserLocateRequest: null,
  checkedPaths: [],

  searchQuery: "",
  filterChangeType: "all",
  filterReviewStatus: "all",
  onlyDimChanged: false,
  onlyLint: false,
  onlyMetadataOnly: false,
  viewMode: "list",
  gridScale: "md",

  scanModalOpen: false,
  projectModalMode: null,
  settingsModalOpen: false,
  settingsInitialTab: "general",
  reportModalOpen: false,
  syncModalRequest: null,
  commandPaletteOpen: false,
  shortcutsModalOpen: false,
  nasNotices: {},
  toasts: [],
  toast: null,
  confirmDialog: null,
  autoAdvanceOnReview: loadAutoAdvancePref(),
  reviewUndoStack: [],
  agentReviewingPath: null,
  agentSingleError: null,
  agentBatchState: null,
  agentLastBatchSummary: null,
  directoryReviews: {},
  directoryReviewModalTarget: null,
  directoryReportModalDir: null,

  showToast: (kind, text) => {
    const id = ++toastSeq;
    const msg: ToastMessage = { id, kind, text };
    set((s) => {
      const next = [...s.toasts, msg].slice(-3);
      return { toasts: next, toast: msg };
    });
    const duration = kind === "error" ? 6500 : 3800;
    scheduleToastDismiss(id, duration, (tid) => get().clearToast(tid));
  },

  clearToast: (id) => {
    if (id === undefined) {
      for (const t of toastTimers.values()) clearTimeout(t);
      toastTimers.clear();
      set({ toasts: [], toast: null });
      return;
    }
    const timer = toastTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimers.delete(id);
    }
    set((s) => {
      const next = s.toasts.filter((t) => t.id !== id);
      return { toasts: next, toast: next[next.length - 1] ?? null };
    });
  },

  pauseToast: (id) => {
    const timer = toastTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimers.delete(id);
    }
  },

  resumeToast: (id) => {
    const found = get().toasts.find((t) => t.id === id);
    if (!found) return;
    scheduleToastDismiss(id, found.kind === "error" ? 4500 : 2500, (tid) => get().clearToast(tid));
  },

  askConfirm: (options) => {
    if (confirmResolver) {
      confirmResolver(false);
      confirmResolver = null;
    }
    return new Promise<boolean>((resolve) => {
      confirmResolver = resolve;
      set({ confirmDialog: options });
    });
  },

  resolveConfirm: (accepted) => {
    const fn = confirmResolver;
    confirmResolver = null;
    set({ confirmDialog: null });
    fn?.(accepted);
  },

  hasAnyModalOpen: () => {
    const s = get();
    return Boolean(
      s.needsOnboarding ||
        s.scanModalOpen ||
        s.projectModalMode !== null ||
        s.settingsModalOpen ||
        s.reportModalOpen ||
        s.syncModalRequest !== null ||
        s.directoryReviewModalTarget !== null ||
        s.directoryReportModalDir !== null ||
        s.confirmDialog !== null ||
        s.commandPaletteOpen ||
        s.shortcutsModalOpen,
    );
  },

  setCommandPaletteOpen: (open) =>
    set({ commandPaletteOpen: open, ...(open ? { shortcutsModalOpen: false } : {}) }),
  setShortcutsModalOpen: (open) =>
    set({ shortcutsModalOpen: open, ...(open ? { commandPaletteOpen: false } : {}) }),

  setAutoAdvanceOnReview: (enabled) => {
    try {
      localStorage.setItem(AUTO_ADVANCE_STORAGE_KEY, enabled ? "1" : "0");
    } catch {
      // ignore
    }
    set({ autoAdvanceOnReview: enabled });
  },

  undoLastReview: async () => {
    const stack = get().reviewUndoStack;
    if (stack.length === 0) return;
    const snap = stack[stack.length - 1];
    set({ reviewUndoStack: stack.slice(0, -1) });
    try {
      await api.batchUpdateReview(
        snap.entries.map((e) => ({
          project_id: snap.projectId,
          rel_path: e.rel_path,
          content_fingerprint: e.content_fingerprint,
          status: e.prev_status,
          human_note: e.prev_human_note,
          consumer_note: e.prev_consumer_note,
          actor: "human",
        })),
      );
      await get().refreshActiveProject();
      if (snap.entries.length === 1) {
        set({ selectedDiffPath: snap.entries[0].rel_path });
      }
      get().showToast("info", `已撤销：${snap.label}`);
    } catch (e) {
      get().showToast("error", `撤销失败: ${String(e)}`);
    }
  },

  setActiveTab: (tab) => {
    set({ activeTab: tab });
    const pid = get().activeProjectId;
    if (!pid) return;
    if (tab === "audit") {
      api.listAuditLogs(pid, 200).then((logs) => set({ auditLogs: logs })).catch(() => {});
    }
    if ((tab === "browser" || tab === "lint") && get().revisions.length > 0) {
      api
        .getRevisionEntries(pid, get().browserRevSelector)
        .then((entries) => set({ revisionEntries: entries }))
        .catch(() => {});
    }
  },

  setFilters: (patch) => set(patch),
  setSelectedDiffPath: (path) => set({ selectedDiffPath: path }),
  setSelectedEntryPath: (path) => set({ selectedEntryPath: path }),
  locateInAssetBrowser: (relPath) => {
    set({
      activeTab: "browser",
      selectedEntryPath: relPath,
      browserLocateRequest: { relPath, nonce: Date.now() },
    });
    const pid = get().activeProjectId;
    if (pid && get().revisionEntries.length === 0 && get().revisions.length > 0) {
      api
        .getRevisionEntries(pid, get().browserRevSelector)
        .then((entries) => set({ revisionEntries: entries }))
        .catch(() => {});
    }
  },
  clearBrowserLocateRequest: () => set({ browserLocateRequest: null }),

  toggleCheckedPath: (path) => {
    const cur = get().checkedPaths;
    if (cur.includes(path)) {
      set({ checkedPaths: cur.filter((p) => p !== path) });
    } else {
      set({ checkedPaths: [...cur, path] });
    }
  },

  setCheckedPaths: (paths) => set({ checkedPaths: paths }),
  setScanModalOpen: (open) => set({ scanModalOpen: open }),
  setProjectModalMode: (mode) => set({ projectModalMode: mode }),
  setSettingsModalOpen: (open, initialTab) =>
    set((s) => ({
      settingsModalOpen: open,
      settingsInitialTab: initialTab ?? (open ? s.settingsInitialTab : "general"),
    })),
  setReportModalOpen: (open) => set({ reportModalOpen: open }),
  openSyncModal: (req) => set({ syncModalRequest: req }),
  closeSyncModal: () => set({ syncModalRequest: null }),

  patchDiffItemAgentReview: (relPath, rec) => {
    const cur = get().diffResult;
    if (!cur) return;
    const items = cur.items.map((it) => {
      if (it.rel_path !== relPath) return it;
      const nextStatus = rec.applied_status ?? it.review_status;
      return {
        ...it,
        agent_review: rec,
        review_status: nextStatus,
      };
    });
    const rp = { total: items.length, pending: 0, approved: 0, rejected: 0, synced: 0, ignored: 0 };
    for (const it of items) rp[it.review_status]++;
    set({
      diffResult: {
        ...cur,
        items,
        stats: { ...cur.stats, review_progress: rp },
      },
    });
  },

  clearAgentFeedback: () => set({ agentLastBatchSummary: null, agentSingleError: null }),

  runAgentReviewSingle: async (item) => {
    const { activeProjectId, fromSelector, toSelector } = get();
    if (!activeProjectId) return;
    set({ agentReviewingPath: item.rel_path, agentSingleError: null });
    try {
      const fromArg = fromSelector === "empty" ? null : fromSelector;
      const rec = await api.runAgentReviewItem(activeProjectId, fromArg, toSelector, item.rel_path);
      get().patchDiffItemAgentReview(item.rel_path, rec);
      api.listRevisions(activeProjectId).then((revs) => set({ revisions: revs })).catch(() => {});
      const verdictZh =
        rec.verdict === "approve"
          ? "建议放行"
          : rec.verdict === "ignore"
            ? "建议忽略"
            : "需人工复核";
      get().showToast(
        "success",
        `AI 审核完成 (${rec.tool}/${rec.model})：${verdictZh}${
          rec.applied_status ? ` · 已自动更新状态` : ""
        }`,
      );
    } catch (e) {
      const errStr = String(e);
      set({ agentSingleError: { relPath: item.rel_path, error: errStr } });
      get().showToast("error", `Agent 审核失败: ${errStr}`);
    } finally {
      set({ agentReviewingPath: null });
    }
  },

  runAgentReviewBatch: async (items) => {
    const { activeProjectId, fromSelector, toSelector } = get();
    if (!activeProjectId || items.length === 0) return;
    set({
      agentLastBatchSummary: null,
      agentBatchState: {
        current: 0,
        total: items.length,
        chunkIndex: 1,
        chunkTotal: 1,
        relPath: items[0].rel_path,
        succeeded: 0,
        failed: 0,
      },
      checkedPaths: [],
    });
    try {
      const fromArg = fromSelector === "empty" ? null : fromSelector;
      const summary = await api.runAgentReviewBatch(
        activeProjectId,
        fromArg,
        toSelector,
        items.map((i) => i.rel_path),
      );
      set({ agentLastBatchSummary: summary });
      await get().refreshActiveProject();
      get().showToast(
        summary.failed > 0 ? "error" : "success",
        `批量 AI 审核${summary.cancelled ? "已中止" : "完成"}：成功 ${summary.succeeded}/${summary.total}${
          summary.failed > 0 ? `，失败 ${summary.failed}` : ""
        }`,
      );
    } catch (e) {
      const errStr = String(e);
      set({
        agentLastBatchSummary: {
          total: items.length,
          completed: 0,
          succeeded: 0,
          failed: items.length,
          cancelled: false,
          batch_summaries: [],
          errors: [errStr],
        },
      });
      get().showToast("error", `批量 Agent 审核失败: ${errStr}`);
    } finally {
      set({ agentBatchState: null });
    }
  },

  openDirectoryReviewModal: (dirPath, includeSubdirs) =>
    set({ directoryReviewModalTarget: { dirPath, includeSubdirs } }),
  closeDirectoryReviewModal: () => set({ directoryReviewModalTarget: null }),
  openDirectoryReportModal: (dirPath) => set({ directoryReportModalDir: dirPath }),
  closeDirectoryReportModal: () => set({ directoryReportModalDir: null }),

  updateAgentReviewConfig: async (agentReview) => {
    const cur = get().globalConfig;
    if (!cur) return;
    try {
      const updated = await api.saveGlobalSettings({
        ...cur,
        agent_review: agentReview,
      });
      set({ globalConfig: updated });
    } catch (e) {
      get().showToast("error", `保存 AI 引擎配置失败: ${String(e)}`);
    }
  },

  runAgentReviewDirectory: async (req) => {
    const { activeProjectId, browserRevSelector } = get();
    if (!activeProjectId) return;
    set({
      directoryReviewModalTarget: null,
      agentBatchState: {
        current: 0,
        total: 1,
        chunkIndex: 1,
        chunkTotal: 1,
        relPath: `准备审核目录 ${req.dir_path || "/"}...`,
        succeeded: 0,
        failed: 0,
      },
    });
    try {
      const res = await api.runAgentReviewDirectory({
        ...req,
        project_id: activeProjectId,
        revision_selector: browserRevSelector,
      });
      if (res.record) {
        const saved = res.record;
        set((s) => ({
          directoryReviews: { ...s.directoryReviews, [saved.dir_path]: saved },
        }));
      }
      await get().refreshActiveProject();
      if (res.reviewed === 0 && res.skipped > 0) {
        get().showToast(
          "info",
          `目录内全部 ${res.skipped} 项均已有同指纹审核记录；如需重审请取消勾选「跳过已审核」`,
        );
      } else if (res.record) {
        get().showToast(
          res.failed > 0 ? "info" : "success",
          `目录 [${res.dir_path || "/"}] AI 审核${res.cancelled ? "已中止" : "完成"}：成功 ${res.succeeded}/${res.reviewed}${
            res.skipped > 0 ? `，跳过已审 ${res.skipped}` : ""
          }`,
        );
        set({ directoryReportModalDir: res.record.dir_path });
      } else if (res.errors.length > 0) {
        get().showToast("error", `目录审核失败：${res.errors[0]}`);
      }
    } catch (e) {
      get().showToast("error", `目录 AI 审核失败: ${String(e)}`);
    } finally {
      set({ agentBatchState: null });
    }
  },

  cancelAgentBatch: async () => {
    try {
      await api.cancelAgentBatchReview();
      get().showToast("info", "正在中止剩余批量审核任务...");
    } catch {
      // ignore
    }
  },

  handleAgentBatchProgress: (ev) => {
    set((s) => {
      const prev = s.agentBatchState;
      const isResultTick = ev.record !== null || ev.error !== null;
      return {
        agentBatchState: {
          current: ev.current,
          total: ev.total,
          chunkIndex: ev.chunk_index || prev?.chunkIndex || 1,
          chunkTotal: ev.chunk_total || prev?.chunkTotal || 1,
          relPath: ev.rel_path,
          succeeded: (prev?.succeeded ?? 0) + (isResultTick && ev.ok ? 1 : 0),
          failed: (prev?.failed ?? 0) + (isResultTick && !ev.ok ? 1 : 0),
        },
      };
    });
    if (ev.record) {
      get().patchDiffItemAgentReview(ev.rel_path, ev.record);
    }
  },

  setNasNotice: (notice) =>
    set((s) => ({
      nasNotices: { ...s.nasNotices, [notice.project_id]: notice },
    })),

  clearNasNotice: (projectId) =>
    set((s) => {
      const next = { ...s.nasNotices };
      delete next[projectId];
      return { nasNotices: next };
    }),

  applyTheme: (theme) => {
    const root = document.documentElement;
    if (theme === "light") {
      root.classList.remove("dark");
    } else {
      root.classList.add("dark");
    }
  },

  bootstrap: async () => {
    set({ loading: true });
    try {
      const cfg = await api.getGlobalConfig();
      get().applyTheme(cfg.theme);
      set({ globalConfig: cfg });
      if (!cfg.vault_root) {
        set({ needsOnboarding: true, loading: false });
        return;
      }
      set({ needsOnboarding: false });
      const projects = await api.listProjects();
      set({ projects });
      await get().refreshStorageAndCli();
      if (projects.length > 0) {
        const keep = projects.find((p) => p.id === get().activeProjectId)?.id ?? projects[0].id;
        await get().selectProject(keep);
      } else {
        set({
          activeProjectId: null,
          revisions: [],
          diffResult: null,
          revisionEntries: [],
          auditLogs: [],
        });
      }
    } catch (e) {
      get().showToast("error", `初始化失败: ${String(e)}`);
    } finally {
      set({ loading: false });
    }
  },

  refreshStorageAndCli: async () => {
    try {
      const [stats, cli] = await Promise.all([api.getStorageStats(), api.getCliInfo()]);
      set({ storageStats: stats, cliInfo: cli });
    } catch {
      // ignore if vault not configured yet
    }
  },

  checkActiveSource: async () => {
    const { projects, activeProjectId } = get();
    const proj = projects.find((p) => p.id === activeProjectId);
    if (!proj) {
      set({ sourceOnline: null });
      return;
    }
    try {
      const res = await api.checkSourcePath(proj.source_path);
      set({ sourceOnline: res.accessible });
    } catch {
      set({ sourceOnline: false });
    }
  },

  selectProject: async (projectId) => {
    set({
      activeProjectId: projectId,
      selectedDiffPath: null,
      selectedEntryPath: null,
      checkedPaths: [],
      sourceOnline: null,
      browserRevSelector: "latest",
    });
    await get().refreshActiveProject();
    get().checkActiveSource();
  },

  refreshActiveProject: async () => {
    const pid = get().activeProjectId;
    if (!pid) return;
    try {
      const [projects, revisions] = await Promise.all([
        api.listProjects(),
        api.listRevisions(pid),
      ]);
      const proj = projects.find((p) => p.id === pid);
      set({ projects, revisions });

      if (revisions.length === 0) {
        set({
          diffResult: null,
          revisionEntries: [],
          auditLogs: [],
          selectedDiffPath: null,
        });
        return;
      }

      // Smart default comparison range:
      // If baseline exists and differs from latest, default baseline -> latest;
      // otherwise show prev -> latest (or empty -> r1 when only 1 revision exists).
      let fromSel = get().fromSelector;
      let toSel = get().toSelector;
      if (revisions.length === 1) {
        fromSel = "empty";
        toSel = "latest";
      } else if (
        fromSel === "baseline" &&
        proj?.baseline_revision_id &&
        proj.baseline_revision_id === proj.latest_revision_id &&
        toSel === "latest"
      ) {
        fromSel = "prev";
      } else if (fromSel === "baseline" && !proj?.baseline_revision_id) {
        fromSel = "prev";
      }

      await get().setCompareRange(fromSel, toSel);

      const [entries, logs, dirRevs] = await Promise.all([
        api.getRevisionEntries(pid, get().browserRevSelector).catch(() => []),
        api.listAuditLogs(pid, 200).catch(() => []),
        api.listDirectoryAgentReviews(pid).catch(() => []),
      ]);
      const dirReviewMap: Record<string, DirectoryAgentReviewRecord> = {};
      for (const r of dirRevs) {
        dirReviewMap[r.dir_path] = r;
      }
      set({ revisionEntries: entries, auditLogs: logs, directoryReviews: dirReviewMap });
      get().refreshStorageAndCli();
    } catch (e) {
      get().showToast("error", `刷新项目数据失败: ${String(e)}`);
    }
  },

  setCompareRange: async (fromSel, toSel) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    set({ fromSelector: fromSel, toSelector: toSel, diffLoading: true, checkedPaths: [] });
    try {
      const fromArg = fromSel === "empty" ? null : fromSel;
      const diff = await api.computeDiff(pid, fromArg, toSel, null);
      const prevSelected = get().selectedDiffPath;
      const nextSelected =
        prevSelected && diff.items.some((i) => i.rel_path === prevSelected)
          ? prevSelected
          : diff.items[0]?.rel_path ?? null;
      set({ diffResult: diff, selectedDiffPath: nextSelected, diffLoading: false });
    } catch (e) {
      set({ diffLoading: false });
      get().showToast("error", `计算差异失败: ${String(e)}`);
    }
  },

  jumpToDiffAsset: async (fromSel, toSel, relPath) => {
    set({
      activeTab: "diff",
      searchQuery: "",
      filterChangeType: "all",
      filterReviewStatus: "all",
      onlyDimChanged: false,
      onlyLint: false,
      onlyMetadataOnly: false,
      selectedDiffPath: relPath,
    });
    await get().setCompareRange(fromSel, toSel);
    set({ selectedDiffPath: relPath });
  },

  updateEntryReview: async (entry, patch) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    const prevSnapshot: ReviewUndoSnapshot | null =
      patch.status !== undefined
        ? {
            projectId: pid,
            label: `${entry.rel_path.split("/").pop() || entry.rel_path} 状态变更`,
            entries: [
              {
                rel_path: entry.rel_path,
                content_fingerprint: entry.sha256,
                prev_status: entry.review_status ?? "pending",
                prev_human_note: entry.human_note ?? "",
                prev_consumer_note: entry.consumer_note ?? "",
              },
            ],
          }
        : null;
    try {
      const rec = await api.updateReview({
        project_id: pid,
        rel_path: entry.rel_path,
        content_fingerprint: entry.sha256,
        status: patch.status ?? null,
        human_note: patch.human_note ?? null,
        consumer_note: patch.consumer_note ?? null,
        actor: "human",
      });
      if (prevSnapshot) {
        set((s) => ({
          reviewUndoStack: [...s.reviewUndoStack.slice(-29), prevSnapshot],
        }));
      }
      set((state) => ({
        revisionEntries: state.revisionEntries.map((e) =>
          e.rel_path === entry.rel_path && e.sha256 === entry.sha256
            ? {
                ...e,
                review_status: rec.status,
                human_note: rec.human_note,
                consumer_note: rec.consumer_note,
              }
            : e,
        ),
      }));
      // Sync diffResult in place if this item is currently visible in diff too
      const cur = get().diffResult;
      if (cur) {
        const items = cur.items.map((it) =>
          it.rel_path === entry.rel_path && it.content_fingerprint === entry.sha256
            ? {
                ...it,
                review_status: rec.status,
                human_note: rec.human_note,
                consumer_note: rec.consumer_note,
                updated_by: rec.updated_by,
                updated_at: rec.updated_at,
              }
            : it,
        );
        const rp = { total: items.length, pending: 0, approved: 0, rejected: 0, synced: 0, ignored: 0 };
        for (const it of items) rp[it.review_status]++;
        set({
          diffResult: {
            ...cur,
            items,
            stats: { ...cur.stats, review_progress: rp },
          },
        });
      }
      api.listRevisions(pid).then((revs) => set({ revisions: revs })).catch(() => {});
    } catch (e) {
      get().showToast("error", `更新状态失败: ${String(e)}`);
    }
  },

  selectBrowserRevision: async (revSel) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    set({ browserRevSelector: revSel });
    try {
      const entries = await api.getRevisionEntries(pid, revSel);
      set({ revisionEntries: entries, selectedEntryPath: entries[0]?.rel_path ?? null });
    } catch (e) {
      get().showToast("error", `加载版本文件失败: ${String(e)}`);
    }
  },

  setBaseline: async (revSelector) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    try {
      const updated = await api.setBaseline(pid, revSelector);
      get().showToast(
        "success",
        `已将当前 UI 基线设为 r${String(updated.baseline_seq ?? 0).padStart(3, "0")}`,
      );
      await get().refreshActiveProject();
    } catch (e) {
      get().showToast("error", `设置基线失败: ${String(e)}`);
    }
  },

  updateItemReview: async (item, patch) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    const statusChanging = patch.status !== undefined && patch.status !== item.review_status;
    const prevSnapshot: ReviewUndoSnapshot | null = statusChanging
      ? {
          projectId: pid,
          label: `${item.rel_path.split("/").pop() || item.rel_path} 状态变更`,
          entries: [
            {
              rel_path: item.rel_path,
              content_fingerprint: item.content_fingerprint,
              prev_status: item.review_status,
              prev_human_note: item.human_note,
              prev_consumer_note: item.consumer_note,
            },
          ],
        }
      : null;

    // Capture current visible list order BEFORE mutating status so auto-advance steps smoothly
    const preState = get();
    const visibleBefore = preState.diffResult
      ? filterDiffItems(preState.diffResult.items, preState)
      : [];
    const curVisibleIdx = visibleBefore.findIndex((i) => i.rel_path === item.rel_path);

    try {
      const rec = await api.updateReview({
        project_id: pid,
        rel_path: item.rel_path,
        content_fingerprint: item.content_fingerprint,
        status: patch.status ?? null,
        human_note: patch.human_note ?? null,
        consumer_note: patch.consumer_note ?? null,
        actor: "human",
      });
      // Update diffResult in place + refresh revision progress silently
      const cur = get().diffResult;
      if (cur) {
        const items = cur.items.map((it) =>
          it.rel_path === item.rel_path && it.content_fingerprint === item.content_fingerprint
            ? {
                ...it,
                review_status: rec.status,
                human_note: rec.human_note,
                consumer_note: rec.consumer_note,
                updated_by: rec.updated_by,
                updated_at: rec.updated_at,
              }
            : it,
        );
        const rp = { total: items.length, pending: 0, approved: 0, rejected: 0, synced: 0, ignored: 0 };
        for (const it of items) rp[it.review_status]++;

        // Auto-advance to next pending visible item when reviewing from Diff tab
        let nextSelected = get().selectedDiffPath;
        if (
          statusChanging &&
          patch.status !== "pending" &&
          get().activeTab === "diff" &&
          get().autoAdvanceOnReview &&
          get().selectedDiffPath === item.rel_path
        ) {
          const updatedMap = new Map(items.map((it) => [it.rel_path, it]));
          const afterPool = visibleBefore
            .slice(curVisibleIdx + 1)
            .map((x) => updatedMap.get(x.rel_path))
            .filter((x): x is DiffItem => Boolean(x));
          const beforePool = visibleBefore
            .slice(0, Math.max(0, curVisibleIdx))
            .map((x) => updatedMap.get(x.rel_path))
            .filter((x): x is DiffItem => Boolean(x));

          const nextPending =
            afterPool.find((x) => x.review_status === "pending") ??
            beforePool.find((x) => x.review_status === "pending");
          if (nextPending) {
            nextSelected = nextPending.rel_path;
          } else {
            const visibleAfter = filterDiffItems(items, get());
            if (!visibleAfter.some((x) => x.rel_path === item.rel_path)) {
              const fallback =
                visibleAfter[Math.min(Math.max(0, curVisibleIdx), visibleAfter.length - 1)];
              nextSelected = fallback?.rel_path ?? null;
            }
          }
        }

        set((s) => ({
          diffResult: {
            ...cur,
            items,
            stats: { ...cur.stats, review_progress: rp },
          },
          selectedDiffPath: nextSelected,
          reviewUndoStack: prevSnapshot
            ? [...s.reviewUndoStack.slice(-29), prevSnapshot]
            : s.reviewUndoStack,
        }));
      }
      api.listRevisions(pid).then((revs) => set({ revisions: revs })).catch(() => {});
      if (get().activeTab === "audit") {
        api.listAuditLogs(pid, 200).then((logs) => set({ auditLogs: logs })).catch(() => {});
      }
    } catch (e) {
      get().showToast("error", `更新状态失败: ${String(e)}`);
    }
  },

  batchUpdateStatus: async (items, status) => {
    const pid = get().activeProjectId;
    if (!pid || items.length === 0) return;
    const prevSnapshot: ReviewUndoSnapshot = {
      projectId: pid,
      label: `批量修改 ${items.length} 项状态`,
      entries: items.map((item) => ({
        rel_path: item.rel_path,
        content_fingerprint: item.content_fingerprint,
        prev_status: item.review_status,
        prev_human_note: item.human_note,
        prev_consumer_note: item.consumer_note,
      })),
    };
    try {
      await api.batchUpdateReview(
        items.map((item) => ({
          project_id: pid,
          rel_path: item.rel_path,
          content_fingerprint: item.content_fingerprint,
          status,
          human_note: null,
          consumer_note: null,
          actor: "human",
        })),
      );
      set((s) => ({
        checkedPaths: [],
        reviewUndoStack: [...s.reviewUndoStack.slice(-29), prevSnapshot],
      }));
      await get().refreshActiveProject();
      get().showToast("success", `已批量更新 ${items.length} 项状态（可 Ctrl+Z 撤销）`);
    } catch (e) {
      get().showToast("error", `批量更新失败: ${String(e)}`);
    }
  },

  adoptAiSuggestions: async (targets) => {
    const pid = get().activeProjectId;
    if (!pid || targets.length === 0) return;
    const prevSnapshot: ReviewUndoSnapshot = {
      projectId: pid,
      label: `批量采纳 ${targets.length} 条 AI 建议`,
      entries: targets.map(({ item }) => ({
        rel_path: item.rel_path,
        content_fingerprint: item.content_fingerprint,
        prev_status: item.review_status,
        prev_human_note: item.human_note,
        prev_consumer_note: item.consumer_note,
      })),
    };
    try {
      await api.batchUpdateReview(
        targets.map(({ item, status, note }) => ({
          project_id: pid,
          rel_path: item.rel_path,
          content_fingerprint: item.content_fingerprint,
          status,
          human_note: !item.human_note && note ? note : null,
          consumer_note: null,
          actor: "human",
        })),
      );
      set((s) => ({
        checkedPaths: [],
        reviewUndoStack: [...s.reviewUndoStack.slice(-29), prevSnapshot],
      }));
      await get().refreshActiveProject();
      get().showToast("success", `已一键采纳 ${targets.length} 条 AI 建议（可 Ctrl+Z 撤销）`);
    } catch (e) {
      get().showToast("error", `采纳 AI 建议失败: ${String(e)}`);
    }
  },
}));
