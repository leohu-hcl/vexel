import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  CheckCheck,
  CheckCircle2,
  FolderSearch,
  Grid3X3,
  Loader2,
  Maximize2,
  Minimize2,
  Rocket,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { api, pickDirectory } from "../api/tauri";
import type {
  ExportProcessOptions,
  Project,
  ReviewStatus,
  SyncPathMapping,
  SyncResult,
} from "../types";

const SYNC_MODAL_SIZE_KEY = "artvault_sync_modal_size_v1";
const MIN_MODAL_W = 560;
const MIN_MODAL_H = 440;

function loadInitialModalSize(): { w: number; h: number } {
  const maxW = Math.max(MIN_MODAL_W, window.innerWidth - 40);
  const maxH = Math.max(MIN_MODAL_H, window.innerHeight - 40);
  try {
    const raw = localStorage.getItem(SYNC_MODAL_SIZE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Number.isFinite(parsed?.w) && Number.isFinite(parsed?.h)) {
        return {
          w: Math.max(MIN_MODAL_W, Math.min(maxW, Math.round(parsed.w))),
          h: Math.max(MIN_MODAL_H, Math.min(maxH, Math.round(parsed.h))),
        };
      }
    }
  } catch {
    // ignore
  }
  return {
    w: Math.min(860, maxW),
    h: Math.min(680, maxH),
  };
}

function normalizeRel(s: string): string {
  return s.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/** Pure JS twin of backend `resolve_target_rel_path` for instant UI path prediction. */
export function resolveTargetRelPath(
  relPath: string,
  mappings?: SyncPathMapping[],
): string {
  const normRel = normalizeRel(relPath);
  if (!mappings || mappings.length === 0) return normRel;
  const lowerRel = normRel.toLowerCase();

  let best: { m: SyncPathMapping; pref: string; score: number } | null = null;
  for (const m of mappings) {
    if (!m.enabled) continue;
    const pref = normalizeRel(m.source_prefix);
    const prefLower = pref.toLowerCase();
    const matched =
      pref === "" ||
      lowerRel === prefLower ||
      lowerRel.startsWith(`${prefLower}/`);
    if (!matched) continue;
    const score = pref === "" ? 0 : pref.length + 1;
    if (!best || score > best.score) {
      best = { m, pref, score };
    }
  }
  if (!best) return normRel;
  const targetDir = normalizeRel(best.m.target_dir);
  const suffix =
    best.pref === ""
      ? normRel
      : normRel.length === best.pref.length
        ? ""
        : normRel.slice(best.pref.length).replace(/^\/+/, "");
  if (!targetDir) return suffix;
  if (!suffix) return targetDir;
  return `${targetDir}/${suffix}`;
}

/** Case-insensitive glob twin of backend `compile_lint_globs` (used to auto-exclude mockups/annotations). */
function matchesSkipLintGlobs(relPath: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return false;
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  const baseName = norm.split("/").pop() ?? norm;
  for (const raw of patterns) {
    const pat = raw.trim().replace(/\\/g, "/").toLowerCase();
    if (!pat) continue;
    const target = pat.includes("/") ? norm : baseName;
    const escaped = pat
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "__DOUBLE_STAR__")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]")
      .replace(/__DOUBLE_STAR__/g, ".*");
    try {
      if (new RegExp(`^${escaped}$`, "i").test(target)) return true;
    } catch {
      // ignore invalid glob
    }
  }
  return false;
}

interface SyncProjectModalProps {
  open: boolean;
  title?: string;
  project: Project | null;
  fromSelector: string | null;
  toSelector: string;
  relPaths: string[] | null;
  statusFilter?: ReviewStatus | null;
  onClose: () => void;
  onSynced: (res: SyncResult) => void;
  onOpenMappings?: () => void;
  showToast: (kind: "success" | "info" | "error", text: string) => void;
}

export const SyncProjectModal: React.FC<SyncProjectModalProps> = ({
  open,
  title,
  project,
  fromSelector,
  toSelector,
  relPaths,
  statusFilter = "approved",
  onClose,
  onSynced,
  onOpenMappings,
  showToast,
}) => {
  const [modalSize, setModalSize] = useState<{ w: number; h: number }>(loadInitialModalSize);
  const [maximized, setMaximized] = useState(false);
  const [resizing, setResizing] = useState(false);

  const [targetRoot, setTargetRoot] = useState("");
  const [opts, setOpts] = useState<ExportProcessOptions>({
    trim_transparent: false,
    pad_align_4: false,
    write_unity_meta_border: true,
    backup_before_overwrite: true,
  });
  const [excludeSkipLint, setExcludeSkipLint] = useState(true);
  const [hideIdentical, setHideIdentical] = useState(false);
  const [preview, setPreview] = useState<SyncResult | null>(null);
  const [checkedSet, setCheckedSet] = useState<Set<string>>(new Set());
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const isSingleExplicit = Boolean(relPaths && relPaths.length === 1);

  // Keep modal clamped inside viewport when desktop window resizes
  useEffect(() => {
    if (!open) return;
    const onResize = () => {
      const maxW = Math.max(MIN_MODAL_W, window.innerWidth - 32);
      const maxH = Math.max(MIN_MODAL_H, window.innerHeight - 32);
      setModalSize((prev) => ({
        w: Math.max(MIN_MODAL_W, Math.min(maxW, prev.w)),
        h: Math.max(MIN_MODAL_H, Math.min(maxH, prev.h)),
      }));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);

  const startResize = (
    e: React.MouseEvent,
    mode: "e" | "w" | "s" | "n" | "se" | "sw" | "ne" | "nw",
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setMaximized(false);
    setResizing(true);

    const startX = e.clientX;
    const startY = e.clientY;
    const startW = modalSize.w;
    const startH = modalSize.h;
    let latestW = startW;
    let latestH = startH;

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      const maxW = Math.max(MIN_MODAL_W, window.innerWidth - 28);
      const maxH = Math.max(MIN_MODAL_H, window.innerHeight - 28);

      // Modal is flex-centered, so dragging either side changes width by 2*delta to track cursor 1:1
      let nextW = startW;
      let nextH = startH;
      if (mode.includes("e")) nextW = startW + dx * 2;
      if (mode.includes("w")) nextW = startW - dx * 2;
      if (mode.includes("s")) nextH = startH + dy * 2;
      if (mode.includes("n")) nextH = startH - dy * 2;

      latestW = Math.round(Math.max(MIN_MODAL_W, Math.min(maxW, nextW)));
      latestH = Math.round(Math.max(MIN_MODAL_H, Math.min(maxH, nextH)));
      setModalSize({ w: latestW, h: latestH });
    };

    const onUp = () => {
      setResizing(false);
      try {
        localStorage.setItem(SYNC_MODAL_SIZE_KEY, JSON.stringify({ w: latestW, h: latestH }));
      } catch {
        // ignore
      }
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  useEffect(() => {
    if (!open || !project) return;
    setTargetRoot(project.config.target_project_root ?? "");
    setOpts({
      trim_transparent: project.config.default_export_options?.trim_transparent ?? false,
      pad_align_4: project.config.default_export_options?.pad_align_4 ?? false,
      write_unity_meta_border:
        project.config.default_export_options?.write_unity_meta_border ?? true,
      backup_before_overwrite:
        project.config.default_export_options?.backup_before_overwrite ?? true,
    });
    setExcludeSkipLint(!isSingleExplicit);
    setHideIdentical(false);
    setPreview(null);
    setCheckedSet(new Set());
    setPreviewError(null);
  }, [open, project, isSingleExplicit, relPaths, toSelector]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !syncing) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, syncing, onClose]);

  useEffect(() => {
    if (!open || !project) return;
    if (!targetRoot.trim()) {
      setPreview(null);
      setCheckedSet(new Set());
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setLoadingPreview(true);
    setPreviewError(null);
    api
      .syncToTargetProject({
        projectId: project.id,
        fromSelector,
        revisionSelector: toSelector,
        relPaths,
        statusFilter: relPaths && relPaths.length > 0 ? null : statusFilter,
        targetRootOverride: targetRoot.trim(),
        options: opts,
        dryRun: true,
      })
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((e) => {
        if (!cancelled) {
          setPreview(null);
          setPreviewError(String(e));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, project, fromSelector, toSelector, relPaths, statusFilter, targetRoot, opts]);

  const skipGlobs = project?.config.lint_rules.skip_lint_globs ?? [];

  // Sort preview rows: actionable changed/new files first -> skipped mockups -> already identical files
  const annotatedPreviews = useMemo(() => {
    const mapped = (preview?.previews ?? []).map((p) => {
      const isSkipLint = matchesSkipLintGlobs(p.rel_path, skipGlobs);
      const isIdenticalSkip = p.skipped_reason === "identical";
      return { ...p, isSkipLint, isIdenticalSkip };
    });
    mapped.sort((a, b) => {
      const rank = (x: typeof a) => {
        if (!x.skipped_reason && !x.isSkipLint) return 0; // real changed / new assets first
        if (!x.skipped_reason && x.isSkipLint) return 1; // mockups/annotations
        if (x.isIdenticalSkip) return 2; // identical files
        return 3; // metadata_only / missing
      };
      return rank(a) - rank(b) || a.rel_path.localeCompare(b.rel_path, "zh-Hans-CN");
    });
    return mapped;
  }, [preview, skipGlobs]);

  // Re-initialize selection whenever preview list or excludeSkipLint toggle changes
  useEffect(() => {
    const next = new Set<string>();
    for (const p of annotatedPreviews) {
      if (p.skipped_reason) continue;
      if (excludeSkipLint && p.isSkipLint) continue;
      next.add(p.rel_path);
    }
    setCheckedSet(next);
  }, [annotatedPreviews, excludeSkipLint]);

  if (!open || !project) return null;

  const readyItems = annotatedPreviews.filter((p) => !p.skipped_reason);
  const identicalItems = annotatedPreviews.filter((p) => p.isIdenticalSkip);
  const skipLintCount = readyItems.filter((p) => p.isSkipLint).length;
  const selectedItems = readyItems.filter((p) => checkedSet.has(p.rel_path));
  const overwriteCount = selectedItems.filter((p) => p.will_overwrite && !p.already_identical).length;
  const newCount = selectedItems.filter((p) => !p.will_overwrite).length;
  const metaUpdateCount = opts.write_unity_meta_border
    ? selectedItems.filter((p) => p.meta_border_needs_update).length
    : 0;

  const visiblePreviews = hideIdentical
    ? annotatedPreviews.filter((p) => !p.isIdenticalSkip)
    : annotatedPreviews;

  const toggleItem = (relPath: string) => {
    setCheckedSet((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const handleConfirmSync = async () => {
    if (!targetRoot.trim()) {
      showToast("error", "请先选择或填写目标引擎工程根目录");
      return;
    }
    if (selectedItems.length === 0) {
      showToast("info", "当前没有需要同步的差异文件");
      return;
    }
    setSyncing(true);
    try {
      const finalPaths = selectedItems.map((p) => p.rel_path);
      const res = await api.syncToTargetProject({
        projectId: project.id,
        fromSelector,
        revisionSelector: toSelector,
        relPaths: finalPaths,
        statusFilter: null,
        targetRootOverride: targetRoot.trim(),
        options: opts,
        dryRun: false,
      });
      const skipCnt = (res.skipped_identical?.length ?? 0) + identicalItems.length;
      showToast(
        "success",
        `已同步 ${res.synced.length} 项到工程${
          res.meta_updated.length > 0 ? `，无损更新 ${res.meta_updated.length} 个 Unity .meta 九宫格` : ""
        }${skipCnt > 0 ? `（已自动跳过 ${skipCnt} 项一致文件）` : ""}`,
      );
      onSynced(res);
      onClose();
    } catch (e) {
      showToast("error", `同步失败: ${String(e)}`);
    } finally {
      setSyncing(false);
    }
  };

  const boxStyle: React.CSSProperties = maximized
    ? { width: "calc(100vw - 32px)", height: "calc(100vh - 32px)" }
    : { width: `${modalSize.w}px`, height: `${modalSize.h}px` };

  return (
    <div
      className={`fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4 ${
        resizing ? "select-none" : ""
      }`}
    >
      <div
        style={boxStyle}
        className="relative bg-bg-surface border border-border-strong rounded-2xl shadow-2xl flex flex-col overflow-hidden"
      >
        {/* 4-Side + 4-Corner Drag Resize Handles */}
        <div
          onMouseDown={(e) => startResize(e, "e")}
          className="absolute top-2 bottom-2 right-0 w-1.5 cursor-ew-resize hover:bg-indigo-500/40 z-30 transition-colors"
        />
        <div
          onMouseDown={(e) => startResize(e, "w")}
          className="absolute top-2 bottom-2 left-0 w-1.5 cursor-ew-resize hover:bg-indigo-500/40 z-30 transition-colors"
        />
        <div
          onMouseDown={(e) => startResize(e, "s")}
          className="absolute left-2 right-2 bottom-0 h-1.5 cursor-ns-resize hover:bg-indigo-500/40 z-30 transition-colors"
        />
        <div
          onMouseDown={(e) => startResize(e, "n")}
          className="absolute left-2 right-2 top-0 h-1.5 cursor-ns-resize hover:bg-indigo-500/40 z-30 transition-colors"
        />
        <div
          onMouseDown={(e) => startResize(e, "nw")}
          className="absolute top-0 left-0 w-3 h-3 cursor-nwse-resize z-40"
        />
        <div
          onMouseDown={(e) => startResize(e, "ne")}
          className="absolute top-0 right-0 w-3 h-3 cursor-nesw-resize z-40"
        />
        <div
          onMouseDown={(e) => startResize(e, "sw")}
          className="absolute bottom-0 left-0 w-3 h-3 cursor-nesw-resize z-40"
        />
        <div
          onMouseDown={(e) => startResize(e, "se")}
          title="拖拽调整窗口大小"
          className="absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize z-40 flex items-end justify-end p-0.5 text-text-muted/60 hover:text-indigo-400"
        >
          <svg viewBox="0 0 10 10" className="w-2.5 h-2.5">
            <path d="M9 1L1 9M9 5L5 9M9 8.5L8.5 9" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </div>

        {/* Header */}
        <div className="shrink-0 px-5 py-3.5 border-b border-border-subtle flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Rocket className="w-4 h-4 text-emerald-400 shrink-0" />
            <h3 className="text-sm font-semibold text-text-primary truncate">
              同步到游戏引擎工程 — {project.name}
            </h3>
            {title && (
              <span
                className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-mono text-[10.5px] truncate max-w-[300px]"
                title={title}
              >
                {title}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setMaximized((v) => !v)}
              title={maximized ? "还原窗口大小" : "最大化同步窗口"}
              className="p-1 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
            >
              {maximized ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-5 space-y-3.5 overflow-y-auto flex-1 min-h-0 text-xs flex flex-col">
          {/* Target root directory */}
          <div className="shrink-0">
            <div className="flex items-center justify-between gap-2 mb-1">
              <label className="text-text-secondary font-medium">
                目标引擎工程根目录（已配 {project.config.sync_mappings?.filter((m) => m.enabled).length ?? 0} 条目录映射）
              </label>
              {onOpenMappings && (
                <button
                  type="button"
                  onClick={onOpenMappings}
                  className="inline-flex items-center gap-1 text-[11px] text-indigo-300 hover:underline cursor-pointer"
                >
                  <SlidersHorizontal className="w-3 h-3" />
                  管理目录映射规则
                </button>
              )}
            </div>
            <div className="flex gap-2">
              <input
                value={targetRoot}
                onChange={(e) => setTargetRoot(e.target.value)}
                placeholder="例如：D:\Work\MyUnityGame"
                className="flex-1 bg-bg-base border border-border-subtle rounded-lg px-3 py-2 font-mono text-text-primary focus:outline-none focus:border-indigo-500"
              />
              <button
                onClick={async () => {
                  const dir = await pickDirectory("选择目标 Unity / 游戏引擎工程根目录");
                  if (dir) setTargetRoot(dir);
                }}
                className="px-3 py-2 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary inline-flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <FolderSearch className="w-3.5 h-3.5" />
                浏览
              </button>
            </div>
          </div>

          {/* Processing options */}
          <div className="shrink-0 grid grid-cols-2 gap-2 p-3 rounded-xl bg-bg-base/70 border border-border-subtle">
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={opts.trim_transparent}
                onChange={(e) => setOpts({ ...opts, trim_transparent: e.target.checked })}
                className="mt-0.5 accent-indigo-500"
              />
              <div>
                <div className="font-medium text-text-primary">导出 PNG 自动裁透明留白</div>
                <div className="text-[10.5px] text-text-muted">仅作用于落盘副本，不改动本地 CAS 原档</div>
              </div>
            </label>
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={opts.pad_align_4}
                onChange={(e) => setOpts({ ...opts, pad_align_4: e.target.checked })}
                className="mt-0.5 accent-indigo-500"
              />
              <div>
                <div className="font-medium text-text-primary">导出 PNG 自动居中补齐 4× 对齐</div>
                <div className="text-[10.5px] text-text-muted">方便 ASTC / ETC2 纹理压缩，不拉伸像素</div>
              </div>
            </label>
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={opts.write_unity_meta_border}
                onChange={(e) => setOpts({ ...opts, write_unity_meta_border: e.target.checked })}
                className="mt-0.5 accent-emerald-500"
              />
              <div>
                <div className="font-medium text-text-primary">无损同步已有 Unity .meta 九宫格</div>
                <div className="text-[10.5px] text-text-muted">仅修改现有 .meta 的 spriteBorder，绝不改 GUID</div>
              </div>
            </label>
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={opts.backup_before_overwrite}
                onChange={(e) => setOpts({ ...opts, backup_before_overwrite: e.target.checked })}
                className="mt-0.5 accent-emerald-500"
              />
              <div>
                <div className="font-medium text-text-primary">覆盖前自动备份旧文件</div>
                <div className="text-[10.5px] text-text-muted">备份至仓库 sync_backups/ 便于随时回滚</div>
              </div>
            </label>
          </div>

          {/* Dry-run preview table with SHA-256 identical comparison & per-file checkboxes */}
          <div className="flex-1 min-h-0 flex flex-col space-y-2">
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-text-secondary">
                落盘比对预演（待写入{" "}
                <strong className="text-emerald-300">{selectedItems.length}</strong> /{" "}
                {readyItems.length}
                {newCount > 0 ? ` · 新建 ${newCount}` : ""}
                {overwriteCount > 0 ? ` · 覆盖 ${overwriteCount}` : ""}
                {metaUpdateCount > 0 ? ` · .meta 九宫格 ${metaUpdateCount}` : ""}
                {identicalItems.length > 0 ? (
                  <span className="text-sky-300"> · 已一致跳过 {identicalItems.length}</span>
                ) : null}
                ）
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {loadingPreview && (
                  <span className="inline-flex items-center gap-1 text-text-muted">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    SHA-256 比对中...
                  </span>
                )}
                {identicalItems.length > 0 && readyItems.length > 0 && (
                  <label
                    className="inline-flex items-center gap-1 text-[11px] text-sky-300/90 cursor-pointer"
                    title="隐藏内容与目标工程完全一致的文件，专注查看真正有变动的条目"
                  >
                    <input
                      type="checkbox"
                      checked={hideIdentical}
                      onChange={(e) => setHideIdentical(e.target.checked)}
                      className="accent-sky-500"
                    />
                    隐藏已一致 ({identicalItems.length})
                  </label>
                )}
                {!isSingleExplicit && skipLintCount > 0 && (
                  <label
                    className="inline-flex items-center gap-1 text-[11px] text-amber-300/90 cursor-pointer"
                    title="按项目「跳过全部静态检查」规则自动取消勾选标注/效果图/说明图"
                  >
                    <input
                      type="checkbox"
                      checked={excludeSkipLint}
                      onChange={(e) => setExcludeSkipLint(e.target.checked)}
                      className="accent-amber-500"
                    />
                    排除标注/效果图 ({skipLintCount})
                  </label>
                )}
                {readyItems.length > 1 && (
                  <div className="flex items-center gap-1 text-[10.5px]">
                    <button
                      type="button"
                      onClick={() =>
                        setCheckedSet(new Set(readyItems.map((p) => p.rel_path)))
                      }
                      className="px-1.5 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary cursor-pointer"
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setCheckedSet(
                          new Set(
                            readyItems
                              .filter((p) => p.will_overwrite)
                              .map((p) => p.rel_path),
                          ),
                        )
                      }
                      title="仅勾选目标工程中已存在但内容不同的文件（安全覆盖更新）"
                      className="px-1.5 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-amber-300 cursor-pointer"
                    >
                      仅覆盖项
                    </button>
                    <button
                      type="button"
                      onClick={() => setCheckedSet(new Set())}
                      className="px-1.5 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-muted cursor-pointer"
                    >
                      清空
                    </button>
                  </div>
                )}
              </div>
            </div>

            {!loadingPreview &&
              readyItems.length === 0 &&
              identicalItems.length > 0 && (
                <div className="shrink-0 px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 flex items-center gap-2 text-[11px]">
                  <CheckCheck className="w-4 h-4 shrink-0" />
                  <span>
                    全部 {identicalItems.length} 个文件经字节级 SHA-256 校验均与目标工程完全一致，无需重复同步！
                  </span>
                </div>
              )}

            {previewError ? (
              <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300">
                {previewError}
              </div>
            ) : !targetRoot.trim() ? (
              <div className="flex-1 flex items-center justify-center p-6 rounded-xl bg-bg-base/50 border border-border-subtle text-center text-text-muted">
                请先选择目标引擎工程根目录，即可预演并比对每个文件的映射落盘路径。
              </div>
            ) : annotatedPreviews.length === 0 ? (
              <div className="flex-1 flex items-center justify-center p-6 rounded-xl bg-bg-base/50 border border-border-subtle text-center text-text-muted">
                当前没有符合条件的待同步资产。
              </div>
            ) : (
              <div className="flex-1 min-h-[140px] overflow-y-auto rounded-xl border border-border-subtle divide-y divide-border-subtle/60 bg-bg-base/50">
                {visiblePreviews.map((item) => {
                  const disabled = Boolean(item.skipped_reason);
                  const checked = !disabled && checkedSet.has(item.rel_path);
                  return (
                    <label
                      key={item.rel_path}
                      className={`px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] transition ${
                        item.isIdenticalSkip
                          ? "opacity-55 cursor-default bg-bg-base/30"
                          : disabled
                            ? "opacity-55 cursor-not-allowed"
                            : checked
                              ? "cursor-pointer hover:bg-bg-hover/40"
                              : "opacity-50 cursor-pointer hover:bg-bg-hover/40"
                      }`}
                    >
                      <div className="min-w-0 flex-1 flex items-center gap-2 font-mono">
                        <input
                          type="checkbox"
                          disabled={disabled}
                          checked={checked}
                          onChange={() => toggleItem(item.rel_path)}
                          className="accent-emerald-500 shrink-0 cursor-pointer disabled:cursor-default"
                        />
                        <span className="text-text-secondary truncate" title={item.rel_path}>
                          {item.rel_path}
                        </span>
                        <ArrowRight className="w-3 h-3 text-text-muted shrink-0" />
                        <span
                          className="text-indigo-300 truncate"
                          title={item.target_abs_path}
                        >
                          {item.target_rel_path || "—"}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {item.isSkipLint && (
                          <span className="px-1.5 py-0.5 rounded bg-zinc-500/20 text-zinc-300 text-[10px]">
                            标注/效果图
                          </span>
                        )}
                        {item.isIdenticalSkip ? (
                          <span
                            title="目标工程中已有完全相同的资源（SHA-256 一致），自动跳过不写盘"
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 text-[10px]"
                          >
                            <CheckCheck className="w-2.5 h-2.5" />
                            已一致 · 跳过
                          </span>
                        ) : item.skipped_reason ? (
                          <span className="px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-300 text-[10px]">
                            跳过 ({item.skipped_reason})
                          </span>
                        ) : item.already_identical && item.meta_border_needs_update ? (
                          <span
                            title="图片内容已一致，本次仅无损更新 .meta 九宫格边框"
                            className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px]"
                          >
                            仅更新 .meta
                          </span>
                        ) : item.will_overwrite ? (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[10px]">
                            覆盖变更
                          </span>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px]">
                            新建
                          </span>
                        )}
                        {opts.write_unity_meta_border &&
                          item.meta_border_needs_update &&
                          item.nine_slice_border && (
                            <span
                              title={`将无损更新 .meta spriteBorder: L${item.nine_slice_border[0]} B${item.nine_slice_border[1]} R${item.nine_slice_border[2]} T${item.nine_slice_border[3]}`}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/35 text-emerald-300 text-[10px]"
                            >
                              <Grid3X3 className="w-2.5 h-2.5" />
                              .meta 九宫格
                            </span>
                          )}
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="shrink-0 px-5 py-3 border-t border-border-subtle bg-bg-elevated/40 flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1.5 text-[11px] text-text-muted min-w-0">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span className="truncate">
              仅写入有差异的资源，一致文件自动跳过（避免 Unity 无谓重导）· 边缘/右下角可拖放调尺寸
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary cursor-pointer"
            >
              取消
            </button>
            <button
              onClick={handleConfirmSync}
              disabled={syncing || loadingPreview || selectedItems.length === 0}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 text-white font-medium cursor-pointer"
            >
              {syncing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              {selectedItems.length === 0 && identicalItems.length > 0
                ? "全部已一致，无需同步"
                : `确认同步到工程 (${selectedItems.length})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
