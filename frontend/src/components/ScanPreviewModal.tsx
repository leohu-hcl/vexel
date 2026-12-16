import React, { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  CheckCircle2,
  Database,
  Loader2,
  Radar,
  RefreshCw,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import { api, formatBytes, formatRevSeq } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { ChangeType, ScanPreviewResult, ScanProgressEvent } from "../types";

const PHASE_LABEL: Record<string, string> = {
  walking: "正在遍历 NAS 目录",
  settling: "正在复核近期写入文件稳定性",
  hashing: "正在并行计算内容指纹 (SHA-256)",
  storing: "正在拉取文件并生成缩略图/预览",
  committing: "正在提交快照事务",
};

const CT_LABEL: Record<ChangeType, { txt: string; cls: string }> = {
  added: { txt: "新增", cls: "text-emerald-400 bg-emerald-500/15" },
  modified: { txt: "修改", cls: "text-amber-400 bg-amber-500/15" },
  renamed: { txt: "移动", cls: "text-indigo-300 bg-indigo-500/15" },
  deleted: { txt: "删除", cls: "text-rose-400 bg-rose-500/15" },
};

export const ScanPreviewModal: React.FC = () => {
  const {
    projects,
    activeProjectId,
    scanModalOpen,
    setScanModalOpen,
    clearNasNotice,
    refreshActiveProject,
    showToast,
  } = useVaultStore();

  const project = projects.find((p) => p.id === activeProjectId) ?? null;

  const [scanning, setScanning] = useState(false);
  const [ingesting, setIngesting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<ScanProgressEvent | null>(null);
  const [forceStrict, setForceStrict] = useState(false);
  const [preview, setPreview] = useState<ScanPreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [tagsText, setTagsText] = useState("");

  useEffect(() => {
    if (!scanModalOpen) return;
    let alive = true;
    let unsub: (() => void) | null = null;
    listen<ScanProgressEvent>("vault:scan-progress", (ev) => {
      if (alive) setProgress(ev.payload);
    })
      .then((fn) => {
        if (alive) unsub = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      alive = false;
      unsub?.();
    };
  }, [scanModalOpen]);

  const handleCancelOp = async () => {
    setCancelling(true);
    try {
      await api.cancelScanOperation();
    } catch {
      // ignore
    }
  };

  const runScan = async (strict: boolean) => {
    if (!project) return;
    setScanning(true);
    setCancelling(false);
    setProgress(null);
    setError(null);
    try {
      const res = await api.scanPreview(project.id, strict);
      setPreview(res);
    } catch (e) {
      setError(String(e));
      setPreview(null);
    } finally {
      setScanning(false);
      setCancelling(false);
      setProgress(null);
    }
  };

  useEffect(() => {
    if (scanModalOpen && project) {
      setNote("");
      setTagsText("");
      setForceStrict(false);
      runScan(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanModalOpen, project?.id]);

  useEffect(() => {
    if (!scanModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !ingesting) setScanModalOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [scanModalOpen, ingesting, setScanModalOpen]);

  if (!scanModalOpen || !project) return null;

  const handleIngest = async () => {
    setIngesting(true);
    setCancelling(false);
    setProgress(null);
    setError(null);
    try {
      const tags = tagsText
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const rev = await api.ingestSnapshot(project.id, note.trim(), tags, forceStrict, false);
      clearNasNotice(project.id);
      setScanModalOpen(false);
      await refreshActiveProject();
      if (rev) {
        showToast(
          "success",
          `已成功入库生成快照 ${formatRevSeq(rev.seq_no)}（+${rev.stats.added} ~${rev.stats.modified} ⇄${rev.stats.renamed} -${rev.stats.deleted}）`,
        );
      } else {
        showToast("info", "NAS 与本地最新快照一致，未产生新版本");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setIngesting(false);
      setCancelling(false);
      setProgress(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-bg-surface border border-border-strong rounded-2xl shadow-2xl flex flex-col max-h-[85vh] overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-border-subtle flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Radar className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-text-primary">
              扫描 NAS 变更预检 — {project.name}
            </h3>
          </div>
          <button
            onClick={() => !ingesting && setScanModalOpen(false)}
            className="p-1 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs bg-bg-base/70 border border-border-subtle rounded-xl px-3.5 py-2.5">
            <div className="truncate font-mono text-text-secondary" title={project.source_path}>
              源目录：{project.source_path}
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <label className="inline-flex items-center gap-1.5 text-text-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={forceStrict}
                  onChange={(e) => {
                    setForceStrict(e.target.checked);
                    runScan(e.target.checked);
                  }}
                  className="accent-indigo-500"
                />
                强制全量内容哈希
              </label>
              <button
                onClick={() => runScan(forceStrict)}
                disabled={scanning || ingesting}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${scanning ? "animate-spin" : ""}`} />
                重新扫描
              </button>
            </div>
          </div>

          {(scanning || ingesting) && (
            <div className="py-8 px-4 rounded-xl bg-bg-base/70 border border-indigo-500/30 flex flex-col items-center justify-center text-xs text-text-secondary gap-3">
              <Loader2 className="w-7 h-7 animate-spin text-indigo-400" />
              <div className="font-medium text-text-primary">
                {cancelling
                  ? "正在安全取消当前操作..."
                  : progress
                    ? PHASE_LABEL[progress.phase] ?? "正在处理 NAS 资源..."
                    : ingesting
                      ? "正在拉取文件并生成快照..."
                      : "正在多线程扫描 NAS 文件与内容指纹，请稍候..."}
              </div>
              {progress && (
                <div className="w-full max-w-md space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-mono text-text-muted">
                    <span>
                      {progress.total > 0
                        ? `${progress.current} / ${progress.total}`
                        : `已发现 ${progress.current} 个文件`}
                    </span>
                    {progress.total > 0 && (
                      <span>
                        {Math.min(100, Math.round((progress.current / progress.total) * 100))}%
                      </span>
                    )}
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-bg-elevated overflow-hidden">
                    <div
                      style={{
                        width:
                          progress.total > 0
                            ? `${Math.min(100, Math.round((progress.current / progress.total) * 100))}%`
                            : "45%",
                      }}
                      className={`h-full bg-indigo-500 transition-all duration-150 ${
                        progress.total === 0 ? "animate-pulse" : ""
                      }`}
                    />
                  </div>
                  <div
                    className="text-[10.5px] font-mono text-text-muted truncate text-center"
                    title={progress.current_path}
                  >
                    {progress.current_path}
                  </div>
                </div>
              )}
              <button
                onClick={handleCancelOp}
                disabled={cancelling}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-rose-300 text-[11px] font-medium cursor-pointer disabled:opacity-50"
              >
                <Square className="w-2.5 h-2.5" />
                {cancelling ? "正在中止..." : "取消操作"}
              </button>
            </div>
          )}

          {error && (
            <div className="p-3.5 rounded-xl bg-rose-500/15 border border-rose-500/40 text-xs text-rose-200">
              {error}
            </div>
          )}

          {!scanning && preview && (
            <>
              {/* KPI Strip */}
              <div className="grid grid-cols-5 gap-2 text-center">
                {[
                  ["新增", `+${preview.added}`, "text-emerald-400"],
                  ["修改", `~${preview.modified}`, "text-amber-400"],
                  ["移动/重命名", `⇄${preview.renamed}`, "text-indigo-300"],
                  ["删除", `-${preview.deleted}`, "text-rose-400"],
                  ["待写体积", formatBytes(preview.estimated_ingest_bytes), "text-text-primary"],
                ].map(([lbl, val, cls]) => (
                  <div
                    key={lbl}
                    className="bg-bg-elevated border border-border-subtle rounded-xl p-2.5"
                  >
                    <div className={`text-base font-bold font-mono ${cls}`}>{val}</div>
                    <div className="text-[10.5px] text-text-muted mt-0.5">{lbl}</div>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-3 text-[11px] text-text-muted">
                <span>扫描文件：{preview.scanned_files} 个（耗时 {preview.duration_ms}ms）</span>
                {preview.skipped_ignored > 0 && (
                  <span>规则忽略：{preview.skipped_ignored} 个</span>
                )}
                {preview.skipped_unstable > 0 && (
                  <span className="text-amber-400">
                    防半图跳过（写入中/锁定）：{preview.skipped_unstable} 个
                  </span>
                )}
                {preview.metadata_only > 0 && (
                  <span className="text-violet-300 inline-flex items-center gap-1">
                    <Database className="w-3 h-3" />
                    大文件仅元数据：{preview.metadata_only} 个
                  </span>
                )}
              </div>

              {!preview.has_changes ? (
                <div className="py-8 flex flex-col items-center justify-center text-center bg-bg-base/40 rounded-xl border border-border-subtle">
                  <ShieldCheck className="w-9 h-9 text-emerald-400 mb-2" />
                  <p className="text-sm font-medium text-text-primary">
                    当前 NAS 与本地最新快照完全一致，没有新增变更
                  </p>
                </div>
              ) : (
                <>
                  {/* Preview File List */}
                  <div className="border border-border-subtle rounded-xl overflow-hidden bg-bg-base/40">
                    <div className="px-3 py-1.5 bg-bg-elevated border-b border-border-subtle text-[11px] text-text-muted flex justify-between">
                      <span>待入库变更清单（共 {preview.items.length} 项）</span>
                      <span>确认非拷贝半成品后再点入库</span>
                    </div>
                    <div className="max-h-56 overflow-y-auto divide-y divide-border-subtle/50">
                      {preview.items.slice(0, 300).map((it) => {
                        const ct = CT_LABEL[it.change_type];
                        return (
                          <div
                            key={`${it.change_type}:${it.rel_path}`}
                            className="px-3 py-1.5 flex items-center gap-2 text-xs"
                          >
                            <span
                              className={`px-1.5 py-0.2 rounded text-[10px] font-semibold shrink-0 ${ct.cls}`}
                            >
                              {ct.txt}
                            </span>
                            <span className="font-mono text-[11.5px] text-text-primary truncate flex-1">
                              {it.old_path ? `${it.old_path} → ${it.rel_path}` : it.rel_path}
                            </span>
                            {it.storage_state === "metadata_only" && (
                              <span className="px-1.5 py-0.2 rounded bg-violet-500/15 text-violet-300 text-[10px] shrink-0">
                                仅元数据
                              </span>
                            )}
                            <span className="font-mono text-[10.5px] text-text-muted shrink-0">
                              {formatBytes(it.size)}
                            </span>
                          </div>
                        );
                      })}
                      {preview.items.length > 300 && (
                        <div className="px-3 py-2 text-center text-[11px] text-text-muted">
                          仅预览前 300 项，入库时将完整包含全部 {preview.items.length} 项。
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Snapshot Note & Tags */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    <div className="md:col-span-2">
                      <label className="block text-[11px] text-text-muted mb-1">
                        本次快照备注（可选）
                      </label>
                      <input
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        placeholder="例如：商店页二版切图更新 / 活动图标调整"
                        className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-1.5 text-xs text-text-primary focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-text-muted mb-1">
                        标签（逗号分隔）
                      </label>
                      <input
                        value={tagsText}
                        onChange={(e) => setTagsText(e.target.value)}
                        placeholder="例如：商店, v1.2"
                        className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-1.5 text-xs text-text-primary focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                  </div>
                </>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-border-subtle bg-bg-elevated/40 flex items-center justify-end gap-2">
          <button
            onClick={() => setScanModalOpen(false)}
            disabled={ingesting}
            className="px-3.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-secondary cursor-pointer"
          >
            关闭
          </button>
          <button
            onClick={handleIngest}
            disabled={scanning || ingesting || !preview || !preview.has_changes}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-medium cursor-pointer"
          >
            {ingesting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5" />
            )}
            {ingesting ? "正在拉取并生成快照..." : "确认拉取并入库"}
          </button>
        </div>
      </div>
    </div>
  );
};
