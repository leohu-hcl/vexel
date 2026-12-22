import { useEffect, useState } from "react";
import { GitCompareArrows, History, Loader2 } from "lucide-react";
import { Button, InspectorSection } from "@vexel/ui-kit";
import type { InspectorPanelProps, PluginContext } from "@vexel/sdk";
import type { FileHistoryPoint } from "./types";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function FileHistoryInspector({
  ctx,
  workspace,
  asset,
}: InspectorPanelProps & { ctx: PluginContext }) {
  const { t, formatDate } = ctx.i18n.useTranslation();
  const [points, setPoints] = useState<FileHistoryPoint[]>([]);
  const [loading, setLoading] = useState(false);

  const wsId = asset?.assetRef.workspaceId ?? workspace?.id ?? null;
  const relPath = asset?.assetRef.relPath ?? null;

  useEffect(() => {
    if (!wsId || !relPath || workspace?.versionProvider !== "snapshot") {
      setPoints([]);
      setLoading(false);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      ctx.host
        .call<FileHistoryPoint[]>("snapshot", "fileHistory", { workspaceId: wsId, relPath })
        .then((res) => {
          if (alive) setPoints(Array.isArray(res) ? res : []);
        })
        .catch(() => {
          if (alive) setPoints([]);
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }, 80);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [ctx, wsId, relPath, workspace?.versionProvider]);

  if (!asset || workspace?.versionProvider !== "snapshot") return null;

  return (
    <InspectorSection
      title={t("inspector.sectionTitle")}
      right={
        <span className="vx-mono text-[10px]">
          {t("inspector.revisionCount", { count: points.length })}
        </span>
      }
    >
      {loading ? (
        <div className="flex items-center gap-2 text-[11px] text-vx-ink-muted py-1">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-vx-studio" />
          <span>{t("inspector.loading")}</span>
        </div>
      ) : points.length === 0 ? (
        <div className="text-[11px] text-vx-ink-muted flex items-center gap-1.5">
          <History className="w-3.5 h-3.5 shrink-0" />
          <span>{t("inspector.empty")}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5 max-h-64 overflow-y-auto">
          {points.map((pt, idx) => {
            const older = points[idx + 1] ?? null;
            return (
              <div
                key={pt.revisionId}
                className="rounded-[6px] border border-vx-line bg-vx-ground p-2 flex flex-col gap-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => ctx.host.selection.openInspect(pt.asset)}
                    className="inline-flex items-center gap-1.5 text-left cursor-pointer hover:text-vx-studio"
                  >
                    <span className="vx-mono text-[11px] font-semibold text-vx-ink">
                      {pt.label}
                    </span>
                    <span
                      className={`vx-mono text-[9.5px] uppercase ${
                        pt.change === "added" ? "text-[#6ee7b7]" : "text-[#fcd34d]"
                      }`}
                    >
                      {pt.change === "added"
                        ? t("inspector.changeAdded")
                        : t("inspector.changeModified")}
                    </span>
                  </button>
                  <span className="vx-mono text-[10px] text-vx-ink-muted">
                    {formatDate(pt.createdMs, {
                      month: "2-digit",
                      day: "2-digit",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                </div>

                <div className="flex items-center justify-between vx-mono text-[10px] text-vx-ink-soft">
                  <span>
                    {pt.asset.width && pt.asset.height
                      ? `${pt.asset.width}×${pt.asset.height}`
                      : pt.asset.kind.toUpperCase()}
                  </span>
                  <span>{formatBytes(pt.asset.sizeBytes)}</span>
                </div>

                {pt.note && (
                  <div className="text-[10.5px] text-vx-ink-muted truncate" title={pt.note}>
                    {pt.note}
                  </div>
                )}

                {older && (
                  <div className="pt-0.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      className="w-full"
                      icon={<GitCompareArrows className="w-3 h-3 text-vx-studio" />}
                      onClick={() =>
                        ctx.host.selection.openCompare({
                          left: older.asset,
                          right: pt.asset,
                          leftLabel: `${older.label} (${t("inspector.oldTag")})`,
                          rightLabel: `${pt.label} (${t("inspector.newTag")})`,
                          title: pt.asset.assetRef.relPath,
                        })
                      }
                    >
                      {t("inspector.comparePair", { from: older.label, to: pt.label })}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </InspectorSection>
  );
}
