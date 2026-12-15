import React, { useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, FolderSearch, Layers, Loader2, Wifi, WifiOff } from "lucide-react";
import { api, pickDirectory } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { SourceCheckResult } from "../types";

export const OnboardingModal: React.FC = () => {
  const { globalConfig, needsOnboarding, bootstrap, showToast } = useVaultStore();

  const [vaultRoot, setVaultRoot] = useState("");
  const [projName, setProjName] = useState("示例项目 - 美术资源");
  const [nasPath, setNasPath] = useState("");
  const [checking, setChecking] = useState(false);
  const [checkRes, setCheckRes] = useState<SourceCheckResult | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (needsOnboarding) {
      api
        .getSuggestedVaultRoot()
        .then((p) => setVaultRoot(p))
        .catch(() => setVaultRoot("D:\\ArtVaultData"));
    }
  }, [needsOnboarding]);

  if (!needsOnboarding || !globalConfig) return null;

  const handleTest = async () => {
    setChecking(true);
    try {
      const res = await api.checkSourcePath(nasPath.trim());
      setCheckRes(res);
    } catch (e) {
      setCheckRes({
        accessible: false,
        is_dir: false,
        normalized_path: nasPath,
        sample_entries: 0,
        error: String(e),
      });
    } finally {
      setChecking(false);
    }
  };

  const handleStart = async (createInitialProject: boolean) => {
    if (!vaultRoot.trim()) {
      showToast("error", "请先选择本地仓库存储目录");
      return;
    }
    setSubmitting(true);
    try {
      await api.saveGlobalSettings({
        ...globalConfig,
        vault_root: vaultRoot.trim(),
      });
      if (createInitialProject && projName.trim() && nasPath.trim()) {
        await api.createProject(projName.trim(), nasPath.trim());
      }
      await bootstrap();
      showToast("success", "ArtVault 初始化完成！");
    } catch (e) {
      showToast("error", `初始化失败: ${String(e)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-bg-base flex items-center justify-center p-6">
      <div className="w-full max-w-xl bg-bg-surface border border-border-strong rounded-2xl shadow-2xl p-7 space-y-6">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-indigo-500 to-violet-600 flex items-center justify-center shadow-lg shadow-indigo-500/30">
            <Layers className="w-6 h-6 text-white" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-text-primary">欢迎使用 ArtVault</h1>
            <p className="text-xs text-text-muted">
              面向 NAS 美术上游的单向快照版本库、视觉 Diff 审核台与 Agent 资源供给站
            </p>
          </div>
        </div>

        <div className="space-y-4 text-xs">
          {/* Step 1: Local Vault Root */}
          <div className="p-4 rounded-xl bg-bg-base/70 border border-border-subtle space-y-2">
            <div className="font-semibold text-text-primary">
              1. 选择本地版本仓库目录（建议放在非系统盘，底层 CAS 自动去重）
            </div>
            <div className="flex gap-2">
              <input
                value={vaultRoot}
                onChange={(e) => setVaultRoot(e.target.value)}
                className="flex-1 bg-bg-surface border border-border-subtle rounded-lg px-3 py-2 font-mono text-text-primary focus:outline-none focus:border-indigo-500"
              />
              <button
                onClick={async () => {
                  const d = await pickDirectory("选择 ArtVault 本地存储目录");
                  if (d) setVaultRoot(d);
                }}
                className="px-3 py-2 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary inline-flex items-center gap-1.5 cursor-pointer"
              >
                <FolderSearch className="w-3.5 h-3.5" />
                选择目录
              </button>
            </div>
          </div>

          {/* Step 2: Initial NAS Project */}
          <div className="p-4 rounded-xl bg-bg-base/70 border border-border-subtle space-y-3">
            <div className="font-semibold text-text-primary">
              2. 绑定首个 NAS 美术资源目录（可随时在设置中修改或添加多个项目）
            </div>
            <div>
              <label className="block text-text-muted mb-1">项目名称</label>
              <input
                value={projName}
                onChange={(e) => setProjName(e.target.value)}
                className="w-full bg-bg-surface border border-border-subtle rounded-lg px-3 py-2 text-text-primary focus:outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="block text-text-muted mb-1">NAS 路径</label>
              <div className="flex gap-2">
                <input
                  value={nasPath}
                  onChange={(e) => setNasPath(e.target.value)}
                  className="flex-1 bg-bg-surface border border-border-subtle rounded-lg px-3 py-2 font-mono text-text-primary focus:outline-none focus:border-indigo-500"
                />
                <button
                  onClick={handleTest}
                  disabled={checking}
                  className="px-3 py-2 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 inline-flex items-center gap-1 cursor-pointer shrink-0"
                >
                  {checking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wifi className="w-3.5 h-3.5" />}
                  测试连通
                </button>
              </div>
              {checkRes && (
                <div
                  className={`mt-2 px-3 py-1.5 rounded-lg border flex items-center gap-1.5 text-[11px] ${
                    checkRes.accessible
                      ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                      : "bg-amber-500/10 border-amber-500/30 text-amber-300"
                  }`}
                >
                  {checkRes.accessible ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      NAS 连通正常（抽样发现 {checkRes.sample_entries} 项）
                    </>
                  ) : (
                    <>
                      <WifiOff className="w-3.5 h-3.5" />
                      当前未连通（{checkRes.error}），你仍可先保存配置，连上内网后再扫描
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between pt-1">
          <button
            onClick={() => handleStart(false)}
            disabled={submitting}
            className="text-xs text-text-muted hover:text-text-primary cursor-pointer"
          >
            仅初始化仓库，稍后再添加项目
          </button>
          <button
            onClick={() => handleStart(true)}
            disabled={submitting}
            className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-md shadow-indigo-600/30 cursor-pointer disabled:opacity-50"
          >
            {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            进入 ArtVault 工作台
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
