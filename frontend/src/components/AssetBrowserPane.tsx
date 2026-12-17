import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownWideNarrow,
  Bot,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  ClipboardCopy,
  Copy,
  Database,
  Download,
  DownloadCloud,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FileImage,
  FileQuestion,
  FileText,
  Film,
  FolderOpen,
  FolderTree,
  LayoutGrid,
  List,
  Loader2,
  PanelLeft,
  PanelRight,
  Play,
  Plus,
  Rocket,
  RotateCcw,
  ScanText,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Tag,
  Terminal,
  Type,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  api,
  blobUrl,
  formatBytes,
  formatDateTime,
  formatRevSeq,
  pickDirectory,
  previewUrl,
  thumbUrl,
} from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import { makeOcrAssetKey, useOcrStore } from "../store/useOcrStore";
import type { RevisionEntry, ReviewStatus } from "../types";
import { AssetFolderTree } from "./AssetFolderTree";
import { AssetPreviewPanel } from "./AssetPreviewPanel";
import {
  appendIgnoreGlob,
  buildAnyDepthDirIgnoreGlob,
  buildExactDirIgnoreGlob,
  doesRuleCoverDir,
  extractIgnoredDirRules,
  findMatchingDirIgnoreRules,
  removeIgnoreGlobs,
  type IgnoredDirRule,
} from "./ignoreRulesUtils";
import { buildFullNasPath, copyImageUrlToClipboard, openContextMenu } from "./ContextMenu";
import { buildArtistFeedbackText } from "./DirectoryReportModal";
import { joinFsPath } from "./directoryReviewUtils";
import {
  findSiblingSequencePaths,
  naturalComparePath,
  SequencePlayerModal,
  type SequencePlayerSource,
} from "./SequencePlayerModal";
import {
  type AspectBucketId,
  COLOR_BUCKETS,
  type ColorBucketId,
  matchesAspectBucket,
  matchesColorBucket,
  matchesSizeBucket,
  type SizeBucketId,
} from "./visualFilterUtils";
import {
  type BrowserAssetCategory,
  type BrowserSortKey,
  canvasBgClass,
  type CanvasBgMode,
  classifyAssetCategory,
  getDirPath,
  getExtension,
  getFileName,
  isFontAsset,
  isNoiseAsset,
  isPsdAsset,
  isSpineAsset,
  isTextPreviewable,
  reviewStatusBadge,
} from "./assetBrowserUtils";

type ReviewFilterValue = "all" | ReviewStatus | "unreviewed";

const CARD_SIZE_MIN = 100;
const CARD_SIZE_MAX = 420;
const CARD_SIZE_DEFAULT = 190;
const LIST_ROW_HEIGHT = 48;
const CARD_SIZE_STORAGE_KEY = "artvault_browser_card_size";
const PREVIEW_WIDTH_STORAGE_KEY = "artvault_browser_preview_width";

function loadInitialPreviewWidth(): number {
  try {
    const raw = localStorage.getItem(PREVIEW_WIDTH_STORAGE_KEY);
    const n = raw ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= 300 && n <= 760) {
      return Math.round(n);
    }
  } catch {
    // ignore
  }
  return 390;
}

function loadInitialCardSize(): number {
  try {
    const raw = localStorage.getItem(CARD_SIZE_STORAGE_KEY);
    const n = raw ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= CARD_SIZE_MIN && n <= CARD_SIZE_MAX) {
      return Math.round(n);
    }
  } catch {
    // ignore storage errors
  }
  return CARD_SIZE_DEFAULT;
}

export const AssetBrowserPane: React.FC = () => {
  const {
    projects,
    activeProjectId,
    revisions,
    revisionEntries,
    browserRevSelector,
    selectedEntryPath,
    browserLocateRequest,
    globalConfig,
    agentBatchState,
    directoryReviews,
    selectBrowserRevision,
    setSelectedEntryPath,
    clearBrowserLocateRequest,
    refreshActiveProject,
    updateEntryReview,
    jumpToDiffAsset,
    openDirectoryReviewModal,
    openDirectoryReportModal,
    openSyncModal,
    setProjectModalMode,
    updateProjectIgnoreGlobs,
    setAgentMonitorOpen,
    cancelAgentBatch,
    showToast,
  } = useVaultStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  // Layout toggles
  const [treeOpen, setTreeOpen] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(true);
  const [previewWidth, setPreviewWidth] = useState<number>(loadInitialPreviewWidth);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [sequenceSource, setSequenceSource] = useState<SequencePlayerSource | null>(null);

  const handlePreviewWidthChange = useCallback((w: number) => {
    const rounded = Math.round(w);
    setPreviewWidth(rounded);
    try {
      localStorage.setItem(PREVIEW_WIDTH_STORAGE_KEY, String(rounded));
    } catch {
      // ignore
    }
  }, []);

  // Navigation & Filters
  const [selectedDir, setSelectedDir] = useState(""); // "" = root
  const [includeSubdirs, setIncludeSubdirs] = useState(true);
  const [showIgnoredInTree, setShowIgnoredInTree] = useState(false);
  const [entriesWithIgnored, setEntriesWithIgnored] = useState<RevisionEntry[] | null>(null);
  const [loadingIgnoredEntries, setLoadingIgnoredEntries] = useState(false);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<BrowserAssetCategory>("all");
  const [hideNoise, setHideNoise] = useState(true);
  const [onlyLint, setOnlyLint] = useState(false);
  const [onlyMetadataOnly, setOnlyMetadataOnly] = useState(false);
  const [reviewFilter, setReviewFilter] = useState<ReviewFilterValue>("all");
  const [colorBucket, setColorBucket] = useState<ColorBucketId>("all");
  const [sizeBucket, setSizeBucket] = useState<SizeBucketId>("all");
  const [aspectBucket, setAspectBucket] = useState<AspectBucketId>("all");
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [batchTagInput, setBatchTagInput] = useState("");
  const [sortBy, setSortBy] = useState<BrowserSortKey>("path_asc");

  // View display
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [cardSizePx, setCardSizePx] = useState<number>(loadInitialCardSize);
  const [zoomHudVisible, setZoomHudVisible] = useState(false);
  const zoomHudTimerRef = useRef<number | null>(null);
  const [gridBg, setGridBg] = useState<CanvasBgMode>(
    (globalConfig?.default_canvas_bg as CanvasBgMode) || "checker",
  );

  // Multi-select & batch actions
  const [checkedSet, setCheckedSet] = useState<Set<string>>(() => new Set());
  const [flatExport, setFlatExport] = useState(false);
  const [lastClickedPath, setLastClickedPath] = useState<string | null>(null);
  const [refreshingPsd, setRefreshingPsd] = useState(false);
  const [batchPulling, setBatchPulling] = useState(false);

  // True viewport virtualization state (keeps DOM & GPU textures bounded to ~25-45 visible items)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const sliderWrapRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollPathRef = useRef<string | null>(null);
  const [viewport, setViewport] = useState({ width: 960, height: 640 });
  const [scrollTop, setScrollTop] = useState(0);
  const scrollRafRef = useRef<number | null>(null);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const syncSize = () => {
      setViewport((prev) =>
        prev.width === el.clientWidth && prev.height === el.clientHeight
          ? prev
          : { width: el.clientWidth || 960, height: el.clientHeight || 640 },
      );
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleVirtualScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const nextTop = e.currentTarget.scrollTop;
    if (scrollRafRef.current != null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setScrollTop(nextTop);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current != null) window.cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  const adjustCardSize = useCallback((nextOrUpdater: number | ((prev: number) => number)) => {
    setCardSizePx((prev) => {
      const raw = typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
      const clamped = Math.max(CARD_SIZE_MIN, Math.min(CARD_SIZE_MAX, Math.round(raw)));
      try {
        localStorage.setItem(CARD_SIZE_STORAGE_KEY, String(clamped));
      } catch {
        // ignore
      }
      return clamped;
    });
    setZoomHudVisible(true);
    if (zoomHudTimerRef.current) window.clearTimeout(zoomHudTimerRef.current);
    zoomHudTimerRef.current = window.setTimeout(() => setZoomHudVisible(false), 950);
  }, []);

  // Ctrl + Mouse Wheel over grid smoothly scales card size (non-passive so WebView2 doesn't zoom page)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || viewMode !== "grid") return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 18 : -18;
      adjustCardSize((prev) => prev + delta);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [viewMode, adjustCardSize]);

  // Mouse Wheel directly over the toolbar size slider adjusts card size even without holding Ctrl
  useEffect(() => {
    const el = sliderWrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 14 : -14;
      adjustCardSize((prev) => prev + delta);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [viewMode, adjustCardSize]);

  useEffect(() => {
    return () => {
      if (zoomHudTimerRef.current) window.clearTimeout(zoomHudTimerRef.current);
    };
  }, []);

  // Reset directory & checks when switching project or revision
  useEffect(() => {
    setCheckedSet(new Set());
    setLastClickedPath(null);
  }, [activeProjectId, browserRevSelector]);

  useEffect(() => {
    setShowIgnoredInTree(false);
    setEntriesWithIgnored(null);
  }, [activeProjectId]);

  useEffect(() => {
    if (!showIgnoredInTree || !activeProjectId || revisions.length === 0) {
      setEntriesWithIgnored(null);
      setLoadingIgnoredEntries(false);
      return;
    }
    let cancelled = false;
    setLoadingIgnoredEntries(true);
    api
      .getRevisionEntries(activeProjectId, browserRevSelector, true)
      .then((list) => {
        if (!cancelled) setEntriesWithIgnored(list);
      })
      .catch((err) => {
        if (!cancelled) {
          showToast("error", `加载已忽略目录预览失败: ${String(err)}`);
          setShowIgnoredInTree(false);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingIgnoredEntries(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    showIgnoredInTree,
    activeProjectId,
    browserRevSelector,
    revisions.length,
    activeProject?.updated_at,
    revisionEntries,
    showToast,
  ]);

  // Reset scroll position whenever filters/dir/sort/viewMode change (unless locating a specific file)
  useEffect(() => {
    if (pendingScrollPathRef.current) return;
    setScrollTop(0);
    scrollContainerRef.current?.scrollTo({ top: 0 });
  }, [
    selectedDir,
    includeSubdirs,
    query,
    category,
    hideNoise,
    onlyLint,
    onlyMetadataOnly,
    reviewFilter,
    colorBucket,
    sizeBucket,
    aspectBucket,
    tagFilter,
    sortBy,
    viewMode,
    browserRevSelector,
  ]);

  const allProjectTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of revisionEntries) {
      for (const t of e.tags ?? []) {
        counts.set(t, (counts.get(t) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [revisionEntries]);

  // Base counters (before category/status filters)
  const statsSummary = useMemo(() => {
    let noise = 0;
    let lint = 0;
    let metaOnly = 0;
    let missingPsd = 0;
    const catCounts: Record<BrowserAssetCategory, number> = {
      all: revisionEntries.length,
      image: 0,
      psd: 0,
      audio: 0,
      video: 0,
      font: 0,
      spine: 0,
      other: 0,
    };
    for (const e of revisionEntries) {
      if (isNoiseAsset(e.rel_path)) noise++;
      if (e.lint_warnings.length > 0) lint++;
      if (e.storage_state === "metadata_only") metaOnly++;
      if (isPsdAsset(e) && !e.preview_key) missingPsd++;
      catCounts[classifyAssetCategory(e)]++;
    }
    return { noise, lint, metaOnly, missingPsd, catCounts };
  }, [revisionEntries]);

  const treeEntries = useMemo(() => {
    const base = showIgnoredInTree && entriesWithIgnored ? entriesWithIgnored : revisionEntries;
    return hideNoise && category !== "other"
      ? base.filter((e) => !isNoiseAsset(e.rel_path))
      : base;
  }, [revisionEntries, entriesWithIgnored, showIgnoredInTree, hideNoise, category]);

  const matchingIgnoreRulesForSelectedDir = useMemo(
    () =>
      selectedDir
        ? findMatchingDirIgnoreRules(selectedDir, activeProject?.config.ignore_globs)
        : [],
    [selectedDir, activeProject?.config.ignore_globs],
  );

  const isSelectedDirIgnored = useMemo(() => {
    if (!showIgnoredInTree || !selectedDir || !entriesWithIgnored) return false;
    if (matchingIgnoreRulesForSelectedDir.length > 0) return true;
    let foundAny = false;
    for (const e of entriesWithIgnored) {
      const dir = getDirPath(e.rel_path);
      if (dir === selectedDir || dir.startsWith(`${selectedDir}/`)) {
        foundAny = true;
        if (!e.ignored_by_rule) return false;
      }
    }
    return foundAny;
  }, [showIgnoredInTree, selectedDir, entriesWithIgnored, matchingIgnoreRulesForSelectedDir]);

  // Filtered + Sorted list
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sourceEntries =
      isSelectedDirIgnored && entriesWithIgnored ? entriesWithIgnored : revisionEntries;
    const list = sourceEntries.filter((e) => {
      if (isSelectedDirIgnored) {
        if (!e.ignored_by_rule) return false;
      }
      if (selectedDir) {
        const dir = getDirPath(e.rel_path);
        if (includeSubdirs) {
          if (dir !== selectedDir && !dir.startsWith(`${selectedDir}/`)) return false;
        } else {
          if (dir !== selectedDir) return false;
        }
      }
      if (hideNoise && category !== "other" && isNoiseAsset(e.rel_path)) return false;
      if (category !== "all" && classifyAssetCategory(e) !== category) return false;
      if (onlyLint && e.lint_warnings.length === 0) return false;
      if (onlyMetadataOnly && e.storage_state !== "metadata_only") return false;
      if (reviewFilter !== "all") {
        if (reviewFilter === "unreviewed") {
          if (e.review_status != null) return false;
        } else if (e.review_status !== reviewFilter) {
          return false;
        }
      }
      if (colorBucket !== "all" && !matchesColorBucket(e.meta.image?.dominant_colors, colorBucket)) {
        return false;
      }
      if (
        sizeBucket !== "all" &&
        !matchesSizeBucket(
          e.meta.image?.width ?? e.meta.psd?.width,
          e.meta.image?.height ?? e.meta.psd?.height,
          sizeBucket,
        )
      ) {
        return false;
      }
      if (
        aspectBucket !== "all" &&
        !matchesAspectBucket(
          e.meta.image?.width ?? e.meta.psd?.width,
          e.meta.image?.height ?? e.meta.psd?.height,
          aspectBucket,
        )
      ) {
        return false;
      }
      if (tagFilter !== "all" && !(e.tags ?? []).includes(tagFilter)) {
        return false;
      }
      if (q) {
        const hay = `${e.rel_path} ${e.human_note ?? ""} ${e.consumer_note ?? ""} ${(e.tags ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      switch (sortBy) {
        case "name_asc":
          return getFileName(a.rel_path).localeCompare(getFileName(b.rel_path), "zh-Hans-CN");
        case "size_desc":
          return b.size - a.size || a.rel_path.localeCompare(b.rel_path);
        case "size_asc":
          return a.size - b.size || a.rel_path.localeCompare(b.rel_path);
        case "resolution_desc": {
          const areaA = a.meta.image ? a.meta.image.width * a.meta.image.height : -1;
          const areaB = b.meta.image ? b.meta.image.width * b.meta.image.height : -1;
          return areaB - areaA || b.size - a.size;
        }
        case "mtime_desc":
          return b.source_mtime_ms - a.source_mtime_ms || a.rel_path.localeCompare(b.rel_path);
        case "path_asc":
        default:
          return a.rel_path.localeCompare(b.rel_path, "zh-Hans-CN");
      }
    });

    return list;
  }, [
    revisionEntries,
    entriesWithIgnored,
    isSelectedDirIgnored,
    selectedDir,
    includeSubdirs,
    query,
    category,
    hideNoise,
    onlyLint,
    onlyMetadataOnly,
    reviewFilter,
    colorBucket,
    sizeBucket,
    aspectBucket,
    tagFilter,
    sortBy,
  ]);

  const filteredBytes = useMemo(
    () => filtered.reduce((acc, e) => acc + e.size, 0),
    [filtered],
  );

  // Virtualizer geometry (computed cleanly from live viewport & cardSizePx)
  const gridGapPx = cardSizePx <= 130 ? 8 : 10;
  const cardThumbHeightPx = Math.round(cardSizePx * 0.66);
  const isCompactCard = cardSizePx <= 136;
  const cardFooterHeightPx = isCompactCard ? 26 : 44;
  const cardTotalHeightPx = cardThumbHeightPx + cardFooterHeightPx + 2;
  const gridRowStride = cardTotalHeightPx + gridGapPx;
  const gridInnerWidth = Math.max(cardSizePx, viewport.width - 24);
  const gridCols = Math.max(1, Math.floor((gridInnerWidth + gridGapPx) / (cardSizePx + gridGapPx)));
  const totalGridRows = Math.ceil(filtered.length / gridCols);
  const totalGridHeight = totalGridRows > 0 ? totalGridRows * gridRowStride - gridGapPx : 0;
  const startGridRow = Math.max(0, Math.floor(Math.max(0, scrollTop - 12) / gridRowStride) - 2);
  const endGridRow =
    totalGridRows > 0
      ? Math.min(totalGridRows - 1, Math.ceil((scrollTop + viewport.height) / gridRowStride) + 2)
      : -1;
  const virtualGridItems = useMemo(() => {
    if (endGridRow < startGridRow) return [];
    return filtered.slice(startGridRow * gridCols, (endGridRow + 1) * gridCols);
  }, [filtered, startGridRow, endGridRow, gridCols]);

  const totalListHeight = filtered.length * LIST_ROW_HEIGHT;
  const startListRow = Math.max(0, Math.floor(Math.max(0, scrollTop - 28) / LIST_ROW_HEIGHT) - 4);
  const endListRow =
    filtered.length > 0
      ? Math.min(filtered.length - 1, Math.ceil((scrollTop + viewport.height) / LIST_ROW_HEIGHT) + 4)
      : -1;
  const virtualListItems = useMemo(() => {
    if (endListRow < startListRow) return [];
    return filtered.slice(startListRow, endListRow + 1);
  }, [filtered, startListRow, endListRow]);

  const activeEntry = useMemo(
    () => filtered.find((e) => e.rel_path === selectedEntryPath) ?? filtered[0] ?? null,
    [filtered, selectedEntryPath],
  );

  const checkedItems = useMemo(
    () => filtered.filter((e) => checkedSet.has(e.rel_path)),
    [filtered, checkedSet],
  );

  const hasActiveFilters =
    selectedDir !== "" ||
    query.trim() !== "" ||
    category !== "all" ||
    onlyLint ||
    onlyMetadataOnly ||
    reviewFilter !== "all" ||
    colorBucket !== "all" ||
    sizeBucket !== "all" ||
    aspectBucket !== "all" ||
    tagFilter !== "all";

  const resetAllFilters = () => {
    setSelectedDir("");
    setQuery("");
    setCategory("all");
    setHideNoise(false);
    setOnlyLint(false);
    setOnlyMetadataOnly(false);
    setReviewFilter("all");
    setColorBucket("all");
    setSizeBucket("all");
    setAspectBucket("all");
    setTagFilter("all");
  };

  // Jump from a searched/filtered asset directly into its owning folder with the asset highlighted & centered
  const locateEntryInFolder = useCallback(
    (relPath: string) => {
      const dir = getDirPath(relPath);
      pendingScrollPathRef.current = relPath;
      setTreeOpen(true);
      setSelectedDir(dir);
      setQuery("");
      setCategory("all");
      setOnlyLint(false);
      setOnlyMetadataOnly(false);
      setReviewFilter("all");
      setColorBucket("all");
      setSizeBucket("all");
      setAspectBucket("all");
      setTagFilter("all");
      if (isNoiseAsset(relPath)) {
        setHideNoise(false);
      }
      setSelectedEntryPath(relPath);
      showToast("info", `已定位至目录：${dir || "/"}`);
    },
    [setSelectedEntryPath, showToast],
  );

  // Honor cross-tab locate requests (e.g. from Diff or Lint Center right-click menus)
  useEffect(() => {
    if (!browserLocateRequest) return;
    locateEntryInFolder(browserLocateRequest.relPath);
    clearBrowserLocateRequest();
  }, [browserLocateRequest, locateEntryInFolder, clearBrowserLocateRequest]);

  // Auto-scroll virtualized viewport to the located asset once filtered list settles
  useEffect(() => {
    const targetPath = pendingScrollPathRef.current;
    if (!targetPath) return;
    const idx = filtered.findIndex((e) => e.rel_path === targetPath);
    if (idx < 0) return;
    pendingScrollPathRef.current = null;
    const sc = scrollContainerRef.current;
    if (!sc) return;
    const itemTop =
      viewMode === "grid"
        ? 12 + Math.floor(idx / gridCols) * gridRowStride
        : 28 + idx * LIST_ROW_HEIGHT;
    const itemH = viewMode === "grid" ? cardTotalHeightPx : LIST_ROW_HEIGHT;
    const centeredTop = Math.max(0, Math.round(itemTop - Math.max(24, (viewport.height - itemH) / 2)));
    sc.scrollTo({ top: centeredTop });
    setScrollTop(centeredTop);
  }, [filtered, viewMode, gridCols, gridRowStride, cardTotalHeightPx, viewport.height]);

  // Step prev/next entry helper (used by keyboard & Lightbox) with automatic virtual scroll into view
  const stepEntry = useCallback(
    (delta: number) => {
      if (filtered.length === 0) return;
      const curIdx = activeEntry
        ? filtered.findIndex((e) => e.rel_path === activeEntry.rel_path)
        : 0;
      const nextIdx = Math.max(0, Math.min(filtered.length - 1, curIdx + delta));
      const target = filtered[nextIdx];
      if (!target) return;
      setSelectedEntryPath(target.rel_path);

      const sc = scrollContainerRef.current;
      if (sc) {
        const itemTop =
          viewMode === "grid"
            ? 12 + Math.floor(nextIdx / gridCols) * gridRowStride
            : 28 + nextIdx * LIST_ROW_HEIGHT;
        const itemBottom =
          itemTop + (viewMode === "grid" ? cardTotalHeightPx : LIST_ROW_HEIGHT);
        if (itemTop < sc.scrollTop) {
          sc.scrollTo({ top: Math.max(0, itemTop - 12) });
        } else if (itemBottom > sc.scrollTop + sc.clientHeight) {
          sc.scrollTo({ top: itemBottom - sc.clientHeight + 12 });
        }
      }
    },
    [filtered, activeEntry, setSelectedEntryPath, viewMode, gridCols, gridRowStride, cardTotalHeightPx],
  );

  // Keyboard navigation in Asset Browser (Arrows + Space QuickLook + Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (useVaultStore.getState().hasAnyModalOpen()) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === "Escape") {
        if (lightboxOpen) {
          e.preventDefault();
          setLightboxOpen(false);
        } else if (checkedSet.size > 0) {
          e.preventDefault();
          setCheckedSet(new Set());
        }
        return;
      }

      if (e.key === " ") {
        if (activeEntry) {
          const canLightbox =
            Boolean(activeEntry.preview_key) ||
            (activeEntry.asset_kind === "image" && activeEntry.storage_state !== "metadata_only");
          if (canLightbox) {
            e.preventDefault();
            setLightboxOpen((v) => !v);
          }
        }
        return;
      }

      if (e.key === "ArrowRight") {
        e.preventDefault();
        stepEntry(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepEntry(-1);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = viewMode === "grid" ? gridCols : 1;
        stepEntry(e.key === "ArrowDown" ? step : -step);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxOpen, checkedSet.size, activeEntry, stepEntry, viewMode, gridCols]);

  const handleBackfillPsd = async () => {
    if (!activeProjectId) return;
    setRefreshingPsd(true);
    try {
      const res = await api.refreshPsdPreviews(activeProjectId, browserRevSelector, false);
      showToast(
        "success",
        `PSD 预览生成完成：成功 ${res.upgraded}/${res.total} 个${
          res.failed > 0 ? `（${res.failed} 个跳过）` : ""
        }`,
      );
      await refreshActiveProject();
    } catch (e) {
      showToast("error", `生成 PSD 预览失败: ${String(e)}`);
    } finally {
      setRefreshingPsd(false);
    }
  };

  const handleExport = async (paths: string[] | null, flat = flatExport) => {
    if (!activeProjectId) return;
    const outDir = await pickDirectory("选择导出目标文件夹");
    if (!outDir) return;
    try {
      const res = await api.exportFiles(activeProjectId, browserRevSelector, paths, outDir, flat);
      const skipped =
        res.skipped_metadata_only.length > 0
          ? `（跳过 ${res.skipped_metadata_only.length} 个仅元数据项）`
          : "";
      showToast("success", `已导出 ${res.exported.length} 个文件至 ${res.output_dir}${skipped}`);
    } catch (e) {
      showToast("error", `导出失败: ${String(e)}`);
    }
  };

  const handleExportDir = async (dirPath: string, recursive: boolean, flat: boolean) => {
    const dirPaths = revisionEntries
      .filter((e) => {
        if (!dirPath) return true;
        const d = getDirPath(e.rel_path);
        return recursive ? d === dirPath || d.startsWith(`${dirPath}/`) : d === dirPath;
      })
      .map((e) => e.rel_path);
    if (dirPaths.length === 0) {
      showToast("info", "该目录下没有可导出的文件");
      return;
    }
    await handleExport(dirPath === "" && recursive ? null : dirPaths, flat);
  };

  const stepOutOfIgnoredDir = useCallback(
    (dir: string, ignoreGlobs: string[]) => {
      if (!dir) return "";
      const parts = dir.split("/");
      while (parts.length > 0) {
        const cand = parts.join("/");
        if (findMatchingDirIgnoreRules(cand, ignoreGlobs).length === 0) {
          return cand;
        }
        parts.pop();
      }
      return "";
    },
    [],
  );

  const handleIgnoreDir = async (dirPath: string, mode: "exact" | "any_depth") => {
    const clean = dirPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!clean) return;
    const folderName = clean.split("/").pop() ?? clean;
    const pattern =
      mode === "any_depth"
        ? buildAnyDepthDirIgnoreGlob(folderName)
        : buildExactDirIgnoreGlob(clean);
    if (!pattern) return;
    const label = mode === "any_depth" ? `所有同名「${folderName}」目录` : `目录「${clean}」`;

    let nextGlobsAfter: string[] | null = null;
    const ok = await updateProjectIgnoreGlobs((current) => {
      const { next, added } = appendIgnoreGlob(current, pattern);
      nextGlobsAfter = next;
      return {
        next,
        changed: added,
        toastMessage: added
          ? `已忽略${label}（立即生效且后续跳过扫描；可在目录导航「已忽略」随时恢复）`
          : `规则 ${pattern} 已在项目忽略列表中`,
      };
    });

    if (ok && nextGlobsAfter && !showIgnoredInTree && selectedDir) {
      const nextDir = stepOutOfIgnoredDir(selectedDir, nextGlobsAfter);
      if (nextDir !== selectedDir) {
        setSelectedDir(nextDir);
        setCheckedSet(new Set());
      }
    }
  };

  const handleRestoreDir = async (dirPath: string) => {
    if (!activeProject) return;
    const matched = findMatchingDirIgnoreRules(dirPath, activeProject.config.ignore_globs);
    if (matched.length === 0) {
      showToast("info", "该目录由自定义通配规则忽略，请在「项目设置 → 过滤与防爆盘」中编辑");
      setProjectModalMode("edit", "filter");
      return;
    }
    const patterns = matched.map((m) => m.pattern);
    await updateProjectIgnoreGlobs((current) => {
      const { next, removedCount } = removeIgnoreGlobs(current, patterns);
      return {
        next,
        changed: removedCount > 0,
        toastMessage:
          removedCount > 0
            ? `已恢复目录「${dirPath}」（移除 ${removedCount} 条忽略规则，立即生效）`
            : "未找到对应的忽略规则",
      };
    });
  };

  const handleRestoreIgnoreRule = async (rule: IgnoredDirRule) => {
    await updateProjectIgnoreGlobs((current) => {
      const { next, removedCount } = removeIgnoreGlobs(current, [rule.pattern]);
      return {
        next,
        changed: removedCount > 0,
        toastMessage:
          removedCount > 0
            ? `已恢复「${rule.label}」（后续扫描也会重新追踪）`
            : "该忽略规则已不存在",
      };
    });
  };

  const handleRestoreAllIgnoredDirs = async () => {
    if (!activeProject) return;
    const rules = extractIgnoredDirRules(activeProject.config.ignore_globs);
    if (rules.length === 0) return;
    const patterns = rules.map((r) => r.pattern);
    await updateProjectIgnoreGlobs((current) => {
      const { next, removedCount } = removeIgnoreGlobs(current, patterns);
      return {
        next,
        changed: removedCount > 0,
        toastMessage:
          removedCount > 0
            ? `已全部恢复 ${removedCount} 条目录忽略规则`
            : "没有可恢复的目录忽略规则",
      };
    });
    setShowIgnoredInTree(false);
  };

  const handleToggleShowIgnoredInTree = (nextVal: boolean) => {
    setShowIgnoredInTree(nextVal);
    if (!nextVal && selectedDir && activeProject) {
      const nextDir = stepOutOfIgnoredDir(selectedDir, activeProject.config.ignore_globs ?? []);
      if (nextDir !== selectedDir) {
        setSelectedDir(nextDir);
        setCheckedSet(new Set());
      }
    }
  };

  const handleJumpToIgnoredRule = async (rule: IgnoredDirRule) => {
    if (!activeProjectId) return;
    let list = entriesWithIgnored;
    if (!showIgnoredInTree || !list) {
      setShowIgnoredInTree(true);
      setLoadingIgnoredEntries(true);
      try {
        list = await api.getRevisionEntries(activeProjectId, browserRevSelector, true);
        setEntriesWithIgnored(list);
      } catch (err) {
        showToast("error", `加载已忽略目录失败: ${String(err)}`);
        setLoadingIgnoredEntries(false);
        return;
      } finally {
        setLoadingIgnoredEntries(false);
      }
    }
    const matchingDirs = new Set<string>();
    for (const e of list) {
      if (!e.ignored_by_rule) continue;
      const d = getDirPath(e.rel_path);
      if (d && doesRuleCoverDir(rule, d)) {
        matchingDirs.add(d);
      }
    }
    if (matchingDirs.size === 0) {
      showToast(
        "info",
        `「${rule.label}」在当前快照中没有历史归档文件（点击右侧「恢复」后下次扫描将重新纳入）`,
      );
      return;
    }
    if (rule.kind === "exact") {
      setSelectedDir(rule.dirPath);
    } else {
      const sorted = Array.from(matchingDirs).sort((a, b) => a.length - b.length || a.localeCompare(b));
      // Pick the shallowest matched folder whose segment matches rule.dirPath
      const target = sorted[0];
      const segLower = rule.dirPath.toLowerCase();
      const parts = target.split("/");
      const segIdx = parts.findIndex((p) => p.toLowerCase() === segLower);
      setSelectedDir(segIdx >= 0 ? parts.slice(0, segIdx + 1).join("/") : target);
    }
  };

  const handleSyncPaths = (paths: string[], title: string, revSelector = browserRevSelector) => {
    if (!activeProjectId || paths.length === 0) {
      showToast("info", "没有可同步的文件");
      return;
    }
    openSyncModal({
      title,
      fromSelector: null,
      toSelector: revSelector,
      relPaths: paths,
      statusFilter: null,
    });
  };

  const handleSyncDir = (dirPath: string, recursive: boolean) => {
    const dirPaths = revisionEntries
      .filter((e) => {
        if (hideNoise && isNoiseAsset(e.rel_path)) return false;
        if (!dirPath) return true;
        const d = getDirPath(e.rel_path);
        return recursive ? d === dirPath || d.startsWith(`${dirPath}/`) : d === dirPath;
      })
      .map((e) => e.rel_path);
    if (dirPaths.length === 0) {
      showToast("info", "该目录下没有可同步的文件");
      return;
    }
    const label = dirPath
      ? `目录 ${dirPath}${recursive ? "" : " (仅当前层)"}`
      : "全部资产";
    handleSyncPaths(dirPaths, label);
  };

  const handlePullSingle = async (relPath: string) => {
    if (!activeProjectId) return;
    try {
      await api.pullMetadataBlob(activeProjectId, browserRevSelector, relPath);
      showToast("success", "已补拉完整原文件并更新预览");
      await refreshActiveProject();
    } catch (err) {
      showToast("error", `补拉失败: ${String(err)}`);
    }
  };

  const handleBatchPullMetadata = async (items: RevisionEntry[]) => {
    if (!activeProjectId) return;
    const targets = items.filter((e) => e.storage_state === "metadata_only");
    if (targets.length === 0) return;
    setBatchPulling(true);
    let ok = 0;
    let fail = 0;
    try {
      for (const t of targets) {
        try {
          await api.pullMetadataBlob(activeProjectId, browserRevSelector, t.rel_path);
          ok++;
        } catch {
          fail++;
        }
      }
      showToast(
        fail > 0 ? "info" : "success",
        `批量补拉完成：成功 ${ok} 项${fail > 0 ? `，失败 ${fail} 项` : ""}`,
      );
      await refreshActiveProject();
    } finally {
      setBatchPulling(false);
    }
  };

  const handleBatchReviewStatus = async (items: RevisionEntry[], status: ReviewStatus) => {
    if (!activeProjectId || items.length === 0) return;
    try {
      await api.batchUpdateReview(
        items.map((it) => ({
          project_id: activeProjectId,
          rel_path: it.rel_path,
          content_fingerprint: it.sha256,
          status,
          human_note: null,
          consumer_note: null,
          actor: "human",
        })),
      );
      showToast("success", `已批量更新 ${items.length} 项审核状态`);
      await refreshActiveProject();
    } catch (err) {
      showToast("error", `批量更新失败: ${String(err)}`);
    }
  };

  const handleUpdateAssetTags = async (entry: RevisionEntry, tags: string[]) => {
    if (!activeProjectId) return;
    try {
      const saved = await api.setAssetTags(activeProjectId, entry.rel_path, tags);
      useVaultStore.setState((st) => ({
        revisionEntries: st.revisionEntries.map((e) =>
          e.rel_path === entry.rel_path ? { ...e, tags: saved } : e,
        ),
      }));
    } catch (err) {
      showToast("error", `保存标签失败: ${String(err)}`);
    }
  };

  const handleBatchAddTag = async () => {
    const clean = batchTagInput.trim().replace(/^#+/, "").trim();
    if (!activeProjectId || !clean || checkedItems.length === 0) return;
    try {
      const rels = checkedItems.map((i) => i.rel_path);
      await api.batchAddAssetTag(activeProjectId, rels, clean);
      const relSet = new Set(rels);
      useVaultStore.setState((st) => ({
        revisionEntries: st.revisionEntries.map((e) => {
          if (!relSet.has(e.rel_path)) return e;
          const next = Array.from(new Set([...(e.tags ?? []), clean])).sort();
          return { ...e, tags: next };
        }),
      }));
      setBatchTagInput("");
      showToast("success", `已为 ${checkedItems.length} 项资产添加标签 #${clean}`);
    } catch (err) {
      showToast("error", `批量打标签失败: ${String(err)}`);
    }
  };

  const toggleCheck = (relPath: string, shiftKey = false) => {
    setCheckedSet((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastClickedPath) {
        const a = filtered.findIndex((e) => e.rel_path === lastClickedPath);
        const b = filtered.findIndex((e) => e.rel_path === relPath);
        if (a >= 0 && b >= 0) {
          const [start, end] = a < b ? [a, b] : [b, a];
          for (let i = start; i <= end; i++) {
            next.add(filtered[i].rel_path);
          }
          return next;
        }
      }
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
    setLastClickedPath(relPath);
  };

  const handleItemClick = (e: React.MouseEvent, entry: RevisionEntry) => {
    setSelectedEntryPath(entry.rel_path);
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      toggleCheck(entry.rel_path, e.shiftKey);
    } else {
      setLastClickedPath(entry.rel_path);
    }
  };

  const allFilteredChecked =
    filtered.length > 0 && filtered.every((e) => checkedSet.has(e.rel_path));

  const toggleSelectAllFiltered = () => {
    if (allFilteredChecked) {
      setCheckedSet(new Set());
    } else {
      setCheckedSet(new Set(filtered.map((e) => e.rel_path)));
    }
  };

  const entryImageUrl = (e: RevisionEntry): string | null =>
    e.preview_key
      ? previewUrl(e.preview_key)
      : e.asset_kind === "image" && e.storage_state !== "metadata_only"
        ? blobUrl(e.sha256, e.rel_path)
        : null;

  const openSequenceForEntries = (entries: RevisionEntry[], title: string) => {
    const frames = [...entries]
      .sort((a, b) => naturalComparePath(a.rel_path, b.rel_path))
      .map((item) => {
        const url = entryImageUrl(item);
        return url ? { label: getFileName(item.rel_path), url } : null;
      })
      .filter((x): x is { label: string; url: string } => x !== null);
    if (frames.length < 2) {
      showToast("info", "至少需要 2 张有效图片才能播放序列帧");
      return;
    }
    setSequenceSource({ mode: "frames", title, frames });
  };

  const openSpriteSheetForEntry = (entry: RevisionEntry) => {
    const url = entryImageUrl(entry);
    if (!url) {
      showToast("info", "该资源无法作为图片雪碧图播放");
      return;
    }
    setSequenceSource({
      mode: "sheet",
      title: getFileName(entry.rel_path),
      url,
      width: entry.meta.image?.width ?? entry.meta.psd?.width,
      height: entry.meta.image?.height ?? entry.meta.psd?.height,
    });
  };

  const handleEntryContextMenu = (e: React.MouseEvent, entry: RevisionEntry) => {
    if (!activeProject) return;
    setSelectedEntryPath(entry.rel_path);
    const fileName = getFileName(entry.rel_path);
    const fullNas = buildFullNasPath(activeProject.source_path, entry.rel_path);
    const imgUrl = entryImageUrl(entry);
    const isPsdMissingPreview = isPsdAsset(entry) && !entry.preview_key;
    const multiBatch = checkedItems.length > 1 && checkedSet.has(entry.rel_path);
    const multiImageItems = multiBatch ? checkedItems.filter((i) => !!entryImageUrl(i)) : [];
    const siblingSeqPaths = imgUrl
      ? findSiblingSequencePaths(
          entry.rel_path,
          revisionEntries.filter((it) => !!entryImageUrl(it)).map((it) => it.rel_path),
        )
      : [];
    const entryDir = getDirPath(entry.rel_path);
    const canJumpToFolder =
      query.trim() !== "" ||
      selectedDir !== entryDir ||
      category !== "all" ||
      onlyLint ||
      onlyMetadataOnly ||
      reviewFilter !== "all";

    openContextMenu(e, [
      {
        type: "header",
        label: multiBatch ? `已选中 ${checkedItems.length} 项（含 ${fileName}）` : fileName,
      },
      ...(canJumpToFolder
        ? [
            {
              label: `在所属目录中查看 (${entryDir || "/"})`,
              icon: <FolderTree className="w-3.5 h-3.5 text-indigo-400" />,
              onClick: () => locateEntryInFolder(entry.rel_path),
            },
            { type: "separator" as const },
          ]
        : []),
      ...(multiBatch
        ? [
            ...(multiImageItems.length >= 2
              ? [
                  {
                    label: `播放已选序列帧 (${multiImageItems.length} 帧)...`,
                    icon: <Play className="w-3.5 h-3.5 text-emerald-400" />,
                    onClick: () =>
                      openSequenceForEntries(
                        multiImageItems,
                        `已选序列帧 (${multiImageItems.length} 帧)`,
                      ),
                  },
                ]
              : []),
            {
              label: `同步已选 ${checkedItems.length} 项到引擎...`,
              icon: <Rocket className="w-3.5 h-3.5 text-emerald-400" />,
              onClick: () =>
                handleSyncPaths(
                  checkedItems.map((i) => i.rel_path),
                  `已选 ${checkedItems.length} 项`,
                ),
            },
            {
              label: `导出已选 ${checkedItems.length} 项（保留目录）...`,
              icon: <Download className="w-3.5 h-3.5 text-indigo-400" />,
              onClick: () => handleExport(checkedItems.map((i) => i.rel_path), false),
            },
            {
              label: `平铺导出已选 ${checkedItems.length} 项...`,
              icon: <Download className="w-3.5 h-3.5" />,
              onClick: () => handleExport(checkedItems.map((i) => i.rel_path), true),
            },
            {
              label: `复制已选 ${checkedItems.length} 项相对路径`,
              icon: <Copy className="w-3.5 h-3.5" />,
              onClick: () => {
                navigator.clipboard.writeText(checkedItems.map((i) => i.rel_path).join("\n"));
                showToast("info", `已复制 ${checkedItems.length} 条相对路径`);
              },
            },
            {
              label: `批量标记审核状态 (${checkedItems.length})`,
              icon: <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />,
              children: [
                {
                  label: "标为已放行",
                  icon: <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />,
                  onClick: () => handleBatchReviewStatus(checkedItems, "approved"),
                },
                {
                  label: "标为已同步",
                  icon: <CheckCheck className="w-3.5 h-3.5 text-emerald-400" />,
                  onClick: () => handleBatchReviewStatus(checkedItems, "synced"),
                },
                {
                  label: "标为已忽略",
                  icon: <XCircle className="w-3.5 h-3.5 text-zinc-400" />,
                  onClick: () => handleBatchReviewStatus(checkedItems, "ignored"),
                },
              ],
            },
            { type: "separator" as const },
          ]
        : []),
      ...(entry.storage_state !== "metadata_only"
        ? [
            {
              label: "同步此文件到引擎...",
              icon: <Rocket className="w-3.5 h-3.5 text-emerald-400" />,
              onClick: () => handleSyncPaths([entry.rel_path], `单文件 ${fileName}`),
            },
            {
              label: "导出此历史版本文件...",
              icon: <Download className="w-3.5 h-3.5" />,
              onClick: () => handleExport([entry.rel_path], false),
            },
          ]
        : [
            {
              label: "从 NAS 补拉完整原文件入库",
              icon: <DownloadCloud className="w-3.5 h-3.5 text-violet-400" />,
              onClick: () => handlePullSingle(entry.rel_path),
            },
          ]),
      ...(isPsdMissingPreview
        ? [
            {
              label: "补生成本版 PSD 预览",
              icon: <Sparkles className="w-3.5 h-3.5 text-sky-400" />,
              onClick: () => handleBackfillPsd(),
            },
          ]
        : []),
      ...(imgUrl
        ? [
            ...(siblingSeqPaths.length >= 2
              ? [
                  {
                    label: `播放同组序列帧 (${siblingSeqPaths.length} 帧)...`,
                    icon: <Play className="w-3.5 h-3.5 text-emerald-400" />,
                    onClick: () => {
                      const pathSet = new Set(siblingSeqPaths);
                      const matched = revisionEntries.filter((it) => pathSet.has(it.rel_path));
                      openSequenceForEntries(matched, `${fileName} 同组序列`);
                    },
                  },
                ]
              : []),
            {
              label: "按雪碧图 (Sprite Sheet) 切分播放...",
              icon: <Film className="w-3.5 h-3.5 text-indigo-400" />,
              onClick: () => openSpriteSheetForEntry(entry),
            },
            {
              label: "全屏看图 (Space)",
              icon: <FileImage className="w-3.5 h-3.5 text-indigo-400" />,
              onClick: () => setLightboxOpen(true),
            },
            ...(() => {
              const ocrKey = makeOcrAssetKey(activeProject.id, entry.sha256, entry.rel_path);
              const ocrState = useOcrStore.getState();
              const existingOcr = ocrState.resultsByKey[ocrKey] ?? null;
              const ocrShown = !!ocrState.visibleByKey[ocrKey];
              const triggerOcr = (force = false) => {
                setPreviewOpen(true);
                void ocrState.runOcrForAsset({
                  projectId: activeProject.id,
                  revisionSelector: browserRevSelector,
                  relPath: entry.rel_path,
                  sha256: entry.sha256,
                  force,
                  showToast,
                });
              };
              return [
                {
                  label: existingOcr
                    ? ocrShown
                      ? `隐藏 OCR 对比叠层 (${existingOcr.lines.length} 行)`
                      : `显示 OCR 对比叠层 (${existingOcr.lines.length} 行)`
                    : "OCR 文字识别并叠层对比 (PP-OCRv5)",
                  icon: <ScanText className="w-3.5 h-3.5 text-emerald-400" />,
                  checked: ocrShown && !!existingOcr,
                  onClick: () => {
                    if (existingOcr) {
                      if (!ocrShown) setPreviewOpen(true);
                      ocrState.toggleVisible(ocrKey);
                    } else {
                      triggerOcr(false);
                    }
                  },
                  ...(existingOcr
                    ? {
                        children: [
                          {
                            label: ocrShown ? "隐藏叠层" : "显示叠层对比",
                            icon: ocrShown ? (
                              <EyeOff className="w-3.5 h-3.5" />
                            ) : (
                              <Eye className="w-3.5 h-3.5 text-emerald-400" />
                            ),
                            onClick: () => {
                              if (!ocrShown) setPreviewOpen(true);
                              ocrState.toggleVisible(ocrKey);
                            },
                          },
                          {
                            label: "在全屏看图中对比 OCR 叠层",
                            icon: <FileImage className="w-3.5 h-3.5 text-indigo-400" />,
                            onClick: () => {
                              ocrState.setVisible(ocrKey, true);
                              setLightboxOpen(true);
                            },
                          },
                          {
                            label: "复制全部识别文字",
                            icon: <Copy className="w-3.5 h-3.5 text-sky-400" />,
                            onClick: () => {
                              navigator.clipboard.writeText(
                                existingOcr.lines.map((l) => l.text).join("\n"),
                              );
                              showToast("info", `已复制 ${existingOcr.lines.length} 行 OCR 文字`);
                            },
                          },
                          {
                            label: "重新运行 OCR 识别（忽略缓存）",
                            icon: <RotateCcw className="w-3.5 h-3.5 text-amber-400" />,
                            onClick: () => triggerOcr(true),
                          },
                        ],
                      }
                    : {}),
                },
              ];
            })(),
            {
              label: "复制预览图到剪贴板",
              icon: <Copy className="w-3.5 h-3.5 text-indigo-400" />,
              onClick: () =>
                copyImageUrlToClipboard(imgUrl)
                  .then(() => showToast("success", "已复制图片到剪贴板"))
                  .catch((err) => showToast("error", `复制失败: ${String(err)}`)),
            },
          ]
        : []),
      {
        label: "快速标记审核状态",
        icon: <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />,
        children: [
          {
            label: "标为已放行",
            icon: <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />,
            onClick: () => updateEntryReview(entry, { status: "approved" }),
          },
          {
            label: "标为已同步",
            icon: <CheckCheck className="w-3.5 h-3.5 text-emerald-400" />,
            onClick: () => updateEntryReview(entry, { status: "synced" }),
          },
          {
            label: "标为已忽略",
            icon: <XCircle className="w-3.5 h-3.5 text-zinc-400" />,
            onClick: () => updateEntryReview(entry, { status: "ignored" }),
          },
          {
            label: "重置为待审",
            icon: <RotateCcw className="w-3.5 h-3.5 text-zinc-400" />,
            onClick: () => updateEntryReview(entry, { status: "pending" }),
          },
        ],
      },
      { type: "separator" },
      {
        label: "复制路径",
        icon: <Copy className="w-3.5 h-3.5" />,
        children: [
          {
            label: "复制相对路径",
            onClick: () => {
              navigator.clipboard.writeText(entry.rel_path);
              showToast("info", "已复制相对路径");
            },
          },
          {
            label: "复制文件名",
            onClick: () => {
              navigator.clipboard.writeText(fileName);
              showToast("info", `已复制 ${fileName}`);
            },
          },
          {
            label: "复制完整 NAS 路径",
            onClick: () => {
              navigator.clipboard.writeText(fullNas);
              showToast("info", "已复制完整 NAS 路径");
            },
          },
        ],
      },
      {
        label: "在资源管理器中定位 NAS 源文件",
        icon: <FolderOpen className="w-3.5 h-3.5" />,
        onClick: () =>
          api.revealInExplorer(fullNas, true).catch((err) => showToast("error", String(err))),
      },
    ]);
  };

  if (revisions.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-text-muted">
        暂无历史快照，请先执行扫描入库。
      </div>
    );
  }

  const breadcrumbs = selectedDir ? selectedDir.split("/") : [];

  // Only upgrade grid tile beyond 256px thumb when cards are very large AND image isn't a huge multi-megapixel sheet
  const useHighResGridImg = cardSizePx >= 320;

  const checkedMetaOnlyCount = checkedItems.filter(
    (i) => i.storage_state === "metadata_only",
  ).length;

  return (
    <div className="flex-1 flex min-w-0 min-h-0">
      {/* 1. Left Collapsible Folder Tree */}
      {treeOpen && (
        <AssetFolderTree
          entries={treeEntries}
          activeProject={activeProject}
          selectedDir={selectedDir}
          includeSubdirs={includeSubdirs}
          showIgnoredInTree={showIgnoredInTree}
          loadingIgnoredEntries={loadingIgnoredEntries}
          directoryReviews={directoryReviews}
          onSelectDir={setSelectedDir}
          onToggleIncludeSubdirs={setIncludeSubdirs}
          onToggleShowIgnoredInTree={handleToggleShowIgnoredInTree}
          onIgnoreDir={handleIgnoreDir}
          onRestoreDir={handleRestoreDir}
          onRestoreIgnoreRule={handleRestoreIgnoreRule}
          onRestoreAllIgnoredDirs={handleRestoreAllIgnoredDirs}
          onJumpToIgnoredRule={handleJumpToIgnoredRule}
          onOpenIgnoreSettings={() => setProjectModalMode("edit", "filter")}
          onExportDir={handleExportDir}
          onSyncDir={handleSyncDir}
          onReviewDir={openDirectoryReviewModal}
          onViewDirReport={openDirectoryReportModal}
          showToast={showToast}
        />
      )}

      {/* 2. Center Asset Grid / List Workbench */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* Toolbar Row 1: Tree toggle, Revision, Search, View/Density, Preview toggle */}
        <div className="px-3 py-2 border-b border-border-subtle bg-bg-surface/80 flex flex-wrap items-center gap-2">
          <button
            onClick={() => setTreeOpen((v) => !v)}
            title={treeOpen ? "收起目录树" : "展开目录树"}
            className={`p-1.5 rounded-lg border cursor-pointer transition ${
              treeOpen
                ? "bg-indigo-600/15 border-indigo-500/40 text-indigo-300"
                : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
            }`}
          >
            <PanelLeft className="w-3.5 h-3.5" />
          </button>

          {/* Revision Picker with note */}
          <select
            value={browserRevSelector}
            onChange={(e) => selectBrowserRevision(e.target.value)}
            className="bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs text-text-primary max-w-[230px] cursor-pointer"
          >
            <option value="latest">
              最新 ({formatRevSeq(revisions[0].seq_no)}
              {revisions[0].note ? ` · ${revisions[0].note.slice(0, 14)}` : ""})
            </option>
            {revisions.map((r) => (
              <option key={r.id} value={r.id}>
                {formatRevSeq(r.seq_no)}
                {r.is_baseline ? " 📌" : ""}
                {r.note ? ` · ${r.note.slice(0, 14)}` : ""} ({r.stats.total_files})
              </option>
            ))}
          </select>

          {/* Search */}
          <div className="relative flex-1 min-w-[180px]">
            <Search className="w-3.5 h-3.5 text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索文件名、路径或备注..."
              className="w-full bg-bg-base border border-border-subtle rounded-lg pl-8 pr-7 py-1.5 text-xs text-text-primary focus:outline-none focus:border-indigo-500"
            />
            {query && (
              <button
                onClick={() => setQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* View Mode & Grid Controls */}
          <div className="flex items-center gap-1 bg-bg-base border border-border-subtle rounded-lg p-0.5">
            <button
              onClick={() => setViewMode("grid")}
              title="网格缩略图视图"
              className={`p-1 rounded-md cursor-pointer ${
                viewMode === "grid"
                  ? "bg-indigo-600 text-white"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setViewMode("list")}
              title="详情列表视图"
              className={`p-1 rounded-md cursor-pointer ${
                viewMode === "list"
                  ? "bg-indigo-600 text-white"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              <List className="w-3.5 h-3.5" />
            </button>
          </div>

          {viewMode === "grid" && (
            <>
              <div
                ref={sliderWrapRef}
                title="拖动滑块、悬停滚动滚轮，或在网格区按住 Ctrl + 滚轮无级调整卡片大小（双击尺寸复位）"
                className="hidden sm:flex items-center gap-1.5 bg-bg-base border border-border-subtle rounded-lg px-2 py-1 text-[10.5px]"
              >
                <button
                  onClick={() => adjustCardSize((v) => v - 24)}
                  title="缩小卡片"
                  className="text-text-muted hover:text-text-primary cursor-pointer"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </button>
                <input
                  type="range"
                  min={CARD_SIZE_MIN}
                  max={CARD_SIZE_MAX}
                  step={4}
                  value={cardSizePx}
                  onChange={(e) => adjustCardSize(Number(e.target.value))}
                  className="w-20 accent-indigo-500 cursor-pointer"
                />
                <button
                  onClick={() => adjustCardSize((v) => v + 24)}
                  title="放大卡片"
                  className="text-text-muted hover:text-text-primary cursor-pointer"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </button>
                <button
                  onDoubleClick={() => adjustCardSize(CARD_SIZE_DEFAULT)}
                  onClick={() => adjustCardSize(CARD_SIZE_DEFAULT)}
                  title="点击复位默认尺寸 (190px)"
                  className="font-mono text-[10px] text-text-muted hover:text-indigo-300 w-9 text-right cursor-pointer"
                >
                  {cardSizePx}px
                </button>
              </div>

              <div className="hidden lg:flex items-center gap-1" title="切换缩略图画布底色">
                {(
                  [
                    ["checker", "checkerboard-bg"],
                    ["dark", "bg-neutral-950"],
                    ["gray", "bg-neutral-500"],
                    ["light", "bg-white"],
                  ] as [CanvasBgMode, string][]
                ).map(([bg, cls]) => (
                  <button
                    key={bg}
                    onClick={() => setGridBg(bg)}
                    className={`w-4 h-4 rounded border cursor-pointer ${cls} ${
                      gridBg === bg
                        ? "border-indigo-400 ring-1 ring-indigo-400"
                        : "border-border-strong/70"
                    }`}
                  />
                ))}
              </div>
            </>
          )}

          <button
            onClick={() => setPreviewOpen((v) => !v)}
            title={previewOpen ? "收起右侧预览面板" : "展开右侧预览面板"}
            className={`p-1.5 rounded-lg border cursor-pointer transition ${
              previewOpen
                ? "bg-indigo-600/15 border-indigo-500/40 text-indigo-300"
                : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
            }`}
          >
            <PanelRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Toolbar Row 2: Type Chips, Noise Toggle, Status, Sort, Actions */}
        <div className="px-3 py-1.5 border-b border-border-subtle bg-bg-surface/45 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["all", "全部"],
                ["image", "图片"],
                ["psd", "PSD"],
                ["audio", "音频"],
                ["video", "视频"],
                ["font", "字体"],
                ["spine", "Spine"],
                ["other", "其他"],
              ] as [BrowserAssetCategory, string][]
            ).map(([cat, label]) => {
              const count = statsSummary.catCounts[cat];
              if (cat !== "all" && count === 0) return null;
              const active = category === cat;
              return (
                <button
                  key={cat}
                  onClick={() => setCategory(cat)}
                  className={`px-2 py-0.5 rounded-full border cursor-pointer transition ${
                    active
                      ? "bg-indigo-600/25 border-indigo-500/50 text-indigo-200 font-medium"
                      : "bg-bg-base/70 border-border-subtle text-text-secondary hover:text-text-primary"
                  }`}
                >
                  {label} <span className="font-mono text-[10px] opacity-80">{count}</span>
                </button>
              );
            })}

            {statsSummary.noise > 0 && (
              <button
                onClick={() => setHideNoise((v) => !v)}
                title="隐藏 Unity .meta / .mat / .asset / .prefab 等非美术直接看图杂项"
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border cursor-pointer transition ${
                  hideNoise
                    ? "bg-emerald-500/15 border-emerald-500/35 text-emerald-300"
                    : "bg-bg-base/70 border-border-subtle text-text-muted hover:text-text-primary"
                }`}
              >
                <EyeOff className="w-3 h-3" />
                隐藏杂项 ({statsSummary.noise})
              </button>
            )}

            <button
              onClick={() => setOnlyLint((v) => !v)}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border cursor-pointer transition ${
                onlyLint
                  ? "bg-amber-500/20 border-amber-500/45 text-amber-300"
                  : "bg-bg-base/70 border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              <ShieldAlert className="w-3 h-3" />
              告警 ({statsSummary.lint})
            </button>

            {statsSummary.metaOnly > 0 && (
              <button
                onClick={() => setOnlyMetadataOnly((v) => !v)}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border cursor-pointer transition ${
                  onlyMetadataOnly
                    ? "bg-violet-500/20 border-violet-500/45 text-violet-300"
                    : "bg-bg-base/70 border-border-subtle text-text-muted hover:text-text-primary"
                }`}
              >
                <Database className="w-3 h-3" />
                仅元数据 ({statsSummary.metaOnly})
              </button>
            )}

            <select
              value={reviewFilter}
              onChange={(e) => setReviewFilter(e.target.value as ReviewFilterValue)}
              className="bg-bg-base border border-border-subtle rounded-md px-2 py-0.5 text-[11px] text-text-secondary cursor-pointer"
            >
              <option value="all">全部审核状态</option>
              <option value="approved">已放行</option>
              <option value="synced">已同步</option>
              <option value="pending">待审</option>
              <option value="ignored">已忽略</option>
              <option value="unreviewed">未记录审核</option>
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            <div className="inline-flex items-center gap-1 bg-bg-base border border-border-subtle rounded-md px-2 py-0.5">
              <ArrowDownWideNarrow className="w-3 h-3 text-text-muted" />
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as BrowserSortKey)}
                className="bg-transparent text-[11px] text-text-secondary focus:outline-none cursor-pointer"
              >
                <option value="path_asc">路径顺序</option>
                <option value="name_asc">文件名 A→Z</option>
                <option value="size_desc">体积 从大到小</option>
                <option value="size_asc">体积 从小到大</option>
                <option value="resolution_desc">分辨率 从大到小</option>
                <option value="mtime_desc">修改时间 最新</option>
              </select>
            </div>

            {statsSummary.missingPsd > 0 && (
              <button
                onClick={handleBackfillPsd}
                disabled={refreshingPsd}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-[11px] font-medium cursor-pointer"
              >
                {refreshingPsd ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Sparkles className="w-3 h-3" />
                )}
                补生成 PSD ({statsSummary.missingPsd})
              </button>
            )}

            <button
              onClick={() => openDirectoryReviewModal(selectedDir, includeSubdirs)}
              disabled={Boolean(agentBatchState) || filtered.length === 0 || isSelectedDirIgnored}
              title={
                isSelectedDirIgnored
                  ? "已忽略目录不参与 AI 审核，请先恢复此目录"
                  : `对当前目录「${selectedDir || "全部根目录"}」发起 AI Agent 模块整体验收`
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-violet-600/20 hover:bg-violet-600/35 disabled:opacity-45 border border-violet-500/40 text-violet-300 text-[11px] font-medium cursor-pointer"
            >
              <Bot className="w-3 h-3" />
              审核此目录
            </button>

            <button
              onClick={() =>
                handleExport(
                  hasActiveFilters || hideNoise ? filtered.map((e) => e.rel_path) : null,
                  flatExport,
                )
              }
              disabled={filtered.length === 0 || isSelectedDirIgnored}
              title={
                isSelectedDirIgnored
                  ? "已忽略目录不参与导出，请先恢复此目录"
                  : hasActiveFilters || hideNoise
                    ? "仅导出当前筛选出的文件"
                    : "导出当前快照全部文件"
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 disabled:opacity-40 border border-indigo-500/40 text-indigo-300 text-[11px] font-medium cursor-pointer"
            >
              <Download className="w-3 h-3" />
              {hasActiveFilters || hideNoise
                ? `导出筛选 (${filtered.length})`
                : `导出整版 (${revisionEntries.length})`}
            </button>
          </div>
        </div>

        {/* Toolbar Row 2.5: Visual Library Filters (Dominant Hue + Size/Aspect + Asset Tags) */}
        <div className="px-3 py-1.5 border-b border-border-subtle/70 bg-bg-surface/30 flex flex-wrap items-center gap-2 text-[11px]">
          {/* Dominant Hue Swatches */}
          <div className="flex items-center gap-1" title="按贴图主色调筛选（基于入库/补算提取的 Top-3 主色）">
            <span className="text-[10.5px] text-text-muted mr-0.5">色系:</span>
            <button
              onClick={() => setColorBucket("all")}
              className={`px-1.5 py-0.2 rounded border text-[10px] cursor-pointer ${
                colorBucket === "all"
                  ? "bg-indigo-600/25 border-indigo-500/50 text-indigo-200 font-medium"
                  : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              全
            </button>
            {COLOR_BUCKETS.map((c) => (
              <button
                key={c.id}
                onClick={() => setColorBucket((prev) => (prev === c.id ? "all" : c.id))}
                title={`按${c.label}色系筛选`}
                style={{ backgroundColor: c.swatch }}
                className={`w-4 h-4 rounded-full border cursor-pointer transition ${
                  colorBucket === c.id
                    ? "ring-2 ring-white border-white scale-110"
                    : "border-black/30 opacity-80 hover:opacity-100"
                }`}
              />
            ))}
          </div>

          <div className="h-3.5 w-px bg-border-subtle" />

          {/* Dimension & Aspect Range */}
          <select
            value={sizeBucket}
            onChange={(e) => setSizeBucket(e.target.value as SizeBucketId)}
            className="bg-bg-base border border-border-subtle rounded-md px-2 py-0.5 text-[11px] text-text-secondary cursor-pointer"
          >
            <option value="all">全部尺寸</option>
            <option value="small">小图标 (≤128px)</option>
            <option value="medium">中等 (129~512px)</option>
            <option value="large">大图 (&gt;512px)</option>
          </select>

          <select
            value={aspectBucket}
            onChange={(e) => setAspectBucket(e.target.value as AspectBucketId)}
            className="bg-bg-base border border-border-subtle rounded-md px-2 py-0.5 text-[11px] text-text-secondary cursor-pointer"
          >
            <option value="all">全部比例</option>
            <option value="square">1:1 方形</option>
            <option value="landscape">横版 (W&gt;H)</option>
            <option value="portrait">竖版 (H&gt;W)</option>
          </select>

          {/* Asset Tag Filter */}
          <div className="inline-flex items-center gap-1 bg-bg-base border border-border-subtle rounded-md px-2 py-0.5">
            <Tag className="w-3 h-3 text-indigo-400" />
            <select
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
              className="bg-transparent text-[11px] text-text-secondary focus:outline-none cursor-pointer"
            >
              <option value="all">
                {allProjectTags.length > 0
                  ? `全部标签 (${allProjectTags.length})`
                  : "暂无标签"}
              </option>
              {allProjectTags.map(([tag, cnt]) => (
                <option key={tag} value={tag}>
                  #{tag} ({cnt})
                </option>
              ))}
            </select>
          </div>

          {(colorBucket !== "all" ||
            sizeBucket !== "all" ||
            aspectBucket !== "all" ||
            tagFilter !== "all") && (
            <button
              onClick={() => {
                setColorBucket("all");
                setSizeBucket("all");
                setAspectBucket("all");
                setTagFilter("all");
              }}
              className="px-1.5 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover text-[10.5px] text-text-muted hover:text-text-primary cursor-pointer"
            >
              重置视觉筛选
            </button>
          )}
        </div>

        {/* Breadcrumb + Live Summary Bar */}
        <div className="px-3 py-1.5 border-b border-border-subtle/80 bg-bg-base/60 flex items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-1 min-w-0 overflow-x-auto">
            <label className="inline-flex items-center gap-1.5 mr-2 shrink-0 cursor-pointer text-text-secondary">
              <input
                type="checkbox"
                checked={allFilteredChecked}
                onChange={toggleSelectAllFiltered}
                className="accent-indigo-500 cursor-pointer"
              />
              <span>全选</span>
            </label>

            <button
              onClick={() => setSelectedDir("")}
              className={`shrink-0 hover:text-text-primary cursor-pointer ${
                selectedDir === "" ? "text-indigo-300 font-medium" : "text-text-muted"
              }`}
            >
              全部
            </button>
            {breadcrumbs.map((seg, i) => {
              const target = breadcrumbs.slice(0, i + 1).join("/");
              const isLast = i === breadcrumbs.length - 1;
              return (
                <React.Fragment key={target}>
                  <ChevronRight className="w-3 h-3 text-text-muted shrink-0" />
                  <button
                    onClick={() => setSelectedDir(target)}
                    className={`shrink-0 truncate max-w-[160px] cursor-pointer ${
                      isLast
                        ? "text-indigo-300 font-medium"
                        : "text-text-muted hover:text-text-primary"
                    }`}
                  >
                    {seg}
                  </button>
                </React.Fragment>
              );
            })}
            {selectedDir && (
              <span className="ml-1.5 px-1.5 py-0.2 rounded bg-bg-elevated text-[10px] text-text-muted shrink-0">
                {includeSubdirs ? "含子目录" : "仅当前层"}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0 text-[10.5px] font-mono text-text-muted">
            <span>
              {filtered.length} / {revisionEntries.length} 项 · {formatBytes(filteredBytes)}
            </span>
            {filtered.length > 0 && !isSelectedDirIgnored && (
              <button
                onClick={() => {
                  const syncable = filtered
                    .filter((e) => e.storage_state !== "metadata_only")
                    .map((e) => e.rel_path);
                  const title = selectedDir
                    ? `目录 ${selectedDir}${includeSubdirs ? "" : " (仅当前层)"}`
                    : hasActiveFilters
                      ? `当前筛选 (${syncable.length} 项)`
                      : `全部资产 (${syncable.length} 项)`;
                  handleSyncPaths(syncable, title);
                }}
                title={
                  selectedDir
                    ? `按项目引擎映射将目录「${selectedDir}」下当前列表中的文件同步到目标 Unity 工程`
                    : "将当前筛选结果中的文件按映射规则同步到目标 Unity 工程"
                }
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-300 font-sans font-medium text-[10.5px] cursor-pointer transition"
              >
                <Rocket className="w-3 h-3" />
                {selectedDir ? "同步当前目录" : "同步当前列表"}
              </button>
            )}
            <label
              title="勾选后导出时将所有文件平铺到目标目录根下（不保留原目录层级）"
              className="hidden xl:inline-flex items-center gap-1 font-sans text-text-secondary cursor-pointer"
            >
              <input
                type="checkbox"
                checked={flatExport}
                onChange={(e) => setFlatExport(e.target.checked)}
                className="accent-indigo-500 cursor-pointer"
              />
              平铺导出
            </label>
          </div>
        </div>

        {/* Temporary Preview Banner when inspecting an ignored directory */}
        {isSelectedDirIgnored && (
          <div className="px-3 py-2 border-b border-amber-500/35 bg-amber-500/10 flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-200">
            <div className="flex items-center gap-2 min-w-0">
              <EyeOff className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span className="truncate">
                当前正在临时查看已忽略目录{" "}
                <strong className="font-mono text-amber-100">{selectedDir}</strong>
                （共 {filtered.length} 项 · 已排除出目录统计、体检告警、Diff 核对、资产治理与引擎同步）
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={() => handleRestoreDir(selectedDir)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600/25 hover:bg-emerald-600/40 border border-emerald-500/45 text-emerald-200 font-medium cursor-pointer transition"
              >
                <RotateCcw className="w-3 h-3" />
                恢复追踪此目录
              </button>
              <button
                onClick={() => handleToggleShowIgnoredInTree(false)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-bg-base/70 hover:bg-bg-elevated border border-border-subtle text-text-secondary cursor-pointer transition"
              >
                <Eye className="w-3 h-3" />
                退出临时查看
              </button>
            </div>
          </div>
        )}

        {/* Live Agent Review Progress Strip */}
        {agentBatchState && (
          <div className="px-3 py-2 border-b border-violet-500/35 bg-violet-950/35 flex items-center gap-2.5 text-[11px]">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-violet-400 shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="text-violet-200 font-medium truncate">
                AI 审核中（第 {agentBatchState.chunkIndex}/{agentBatchState.chunkTotal} 批 · 已完{" "}
                {agentBatchState.current}/{agentBatchState.total}）：{agentBatchState.relPath}
              </div>
              <div className="h-1 mt-1 bg-bg-base rounded-full overflow-hidden">
                <div
                  style={{
                    width: `${Math.round(
                      (agentBatchState.current / Math.max(1, agentBatchState.total)) * 100,
                    )}%`,
                  }}
                  className="h-full bg-violet-500 transition-all"
                />
              </div>
            </div>
            <button
              onClick={() => setAgentMonitorOpen(true)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-violet-500/25 hover:bg-violet-500/40 text-violet-100 text-[10.5px] cursor-pointer shrink-0"
            >
              <Terminal className="w-2.5 h-2.5" />
              实时流
            </button>
            <button
              onClick={() => cancelAgentBatch()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 text-[10.5px] cursor-pointer shrink-0"
            >
              <Square className="w-2.5 h-2.5" />
              停止
            </button>
          </div>
        )}

        {/* Compact Directory AI Review Report Banner for active selectedDir */}
        {!agentBatchState && directoryReviews[selectedDir] && (() => {
          const rec = directoryReviews[selectedDir];
          const isOk = rec.overall_verdict === "approve";
          const structured = rec.issues ?? [];
          const activeIssues = structured.filter((i) => i.included);
          const p0Count = activeIssues.filter((i) => i.severity === "p0").length;
          const p1Count = activeIssues.filter((i) => i.severity === "p1").length;
          return (
            <div
              className={`px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-[11px] ${
                isOk
                  ? "border-emerald-500/30 bg-emerald-500/8 text-emerald-200"
                  : "border-amber-500/30 bg-amber-500/8 text-amber-200"
              }`}
            >
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Bot className={`w-3.5 h-3.5 shrink-0 ${isOk ? "text-emerald-400" : "text-amber-400"}`} />
                <span
                  className={`px-1.5 py-0.2 rounded-full text-[10px] font-medium shrink-0 ${
                    isOk
                      ? "bg-emerald-500/20 text-emerald-300"
                      : "bg-amber-500/20 text-amber-300"
                  }`}
                >
                  {isOk ? "目录 AI 通过" : "目录 AI 需复核"}
                </span>
                <span className="truncate text-text-primary">{rec.summary}</span>
                {structured.length > 0 ? (
                  <>
                    {p0Count > 0 && (
                      <span className="shrink-0 px-1.5 py-0.2 rounded bg-rose-500/22 text-rose-200 text-[10px] font-mono">
                        P0 阻断 {p0Count}
                      </span>
                    )}
                    {p1Count > 0 && (
                      <span className="shrink-0 px-1.5 py-0.2 rounded bg-amber-500/22 text-amber-200 text-[10px] font-mono">
                        P1 建议 {p1Count}
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    {rec.missing_assets.length > 0 && (
                      <span className="shrink-0 px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-300 text-[10px] font-mono">
                        漏切 {rec.missing_assets.length}
                      </span>
                    )}
                    {rec.consistency_issues.length > 0 && (
                      <span className="shrink-0 px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 text-[10px] font-mono">
                        一致性 {rec.consistency_issues.length}
                      </span>
                    )}
                  </>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  onClick={() => openDirectoryReportModal(selectedDir)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary text-[10.5px] cursor-pointer"
                >
                  <FileText className="w-3 h-3 text-indigo-400" />
                  查看完整报告
                </button>
                {rec.export_dir && (
                  <>
                    <button
                      onClick={() =>
                        api
                          .openPathDefault(joinFsPath(rec.export_dir!, "report.html"))
                          .catch((err) => showToast("error", String(err)))
                      }
                      title="在浏览器中打开独立 HTML 美术验收报告"
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-200 text-[10.5px] cursor-pointer"
                    >
                      <ExternalLink className="w-3 h-3" />
                      HTML 报告
                    </button>
                    <button
                      onClick={() =>
                        api
                          .revealInExplorer(rec.export_dir!, false)
                          .catch((err) => showToast("error", String(err)))
                      }
                      title={`打开标准化审核目录：${rec.export_dir}`}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary text-[10.5px] cursor-pointer"
                    >
                      <FolderOpen className="w-3 h-3 text-amber-400" />
                      审核目录
                    </button>
                  </>
                )}
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(buildArtistFeedbackText(rec));
                    showToast("success", "已复制目录整改反馈单，可直接粘贴发给美术");
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary text-[10.5px] cursor-pointer"
                >
                  <ClipboardCopy className="w-3 h-3" />
                  复制整改单
                </button>
                <button
                  onClick={() => openDirectoryReviewModal(selectedDir, includeSubdirs, true)}
                  className="px-2 py-0.5 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary text-[10.5px] cursor-pointer"
                >
                  重审
                </button>
              </div>
            </div>
          );
        })()}

        {/* Multi-Select Batch Action Bar */}
        {checkedItems.length > 0 && (
          <div className="px-3 py-2 border-b border-indigo-500/35 bg-indigo-950/40 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 text-indigo-200 font-medium">
              <span>已选中 {checkedItems.length} 项</span>
              <span className="text-[11px] font-mono text-indigo-300/80">
                ({formatBytes(checkedItems.reduce((a, i) => a + i.size, 0))})
              </span>
              <span className="text-[10.5px] text-indigo-300/60 hidden md:inline">
                提示：Ctrl 点选 · Shift 连选 · Esc 清空
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                onClick={() =>
                  handleSyncPaths(
                    checkedItems.map((i) => i.rel_path),
                    `已选 ${checkedItems.length} 项`,
                  )
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium cursor-pointer"
              >
                <Rocket className="w-3 h-3" />
                同步选中到引擎 ({checkedItems.length})
              </button>
              <button
                onClick={() => handleExport(checkedItems.map((i) => i.rel_path), flatExport)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-medium cursor-pointer"
              >
                <Download className="w-3 h-3" />
                导出选中 ({checkedItems.length})
              </button>
              <button
                onClick={() => {
                  navigator.clipboard.writeText(checkedItems.map((i) => i.rel_path).join("\n"));
                  showToast("info", `已复制 ${checkedItems.length} 条路径`);
                }}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary text-[11px] cursor-pointer"
              >
                <Copy className="w-3 h-3" />
                复制路径
              </button>
              {checkedMetaOnlyCount > 0 && (
                <button
                  onClick={() => handleBatchPullMetadata(checkedItems)}
                  disabled={batchPulling}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-[11px] cursor-pointer"
                >
                  {batchPulling ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <DownloadCloud className="w-3 h-3" />
                  )}
                  补拉实体 ({checkedMetaOnlyCount})
                </button>
              )}
              <div className="inline-flex items-center gap-1 bg-bg-base/80 border border-indigo-500/35 rounded-lg px-1.5 py-0.5">
                <Tag className="w-3 h-3 text-indigo-400" />
                <input
                  value={batchTagInput}
                  onChange={(e) => setBatchTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleBatchAddTag();
                  }}
                  placeholder="批量加标签..."
                  className="w-24 bg-transparent text-[11px] text-text-primary placeholder:text-text-muted focus:outline-none"
                />
                <button
                  onClick={handleBatchAddTag}
                  disabled={!batchTagInput.trim()}
                  className="p-0.5 rounded hover:bg-indigo-600/30 text-indigo-300 disabled:opacity-35 cursor-pointer"
                  title="为所有已选资产添加该标签"
                >
                  <Plus className="w-3 h-3" />
                </button>
              </div>
              <button
                onClick={() => handleBatchReviewStatus(checkedItems, "approved")}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-sky-600/20 hover:bg-sky-600/35 border border-sky-500/40 text-sky-300 text-[11px] cursor-pointer"
              >
                <CheckCircle2 className="w-3 h-3" />
                批量放行
              </button>
              <button
                onClick={() => setCheckedSet(new Set())}
                className="px-2 py-1 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary text-[11px] cursor-pointer"
              >
                取消选择
              </button>
            </div>
          </div>
        )}

        {/* Main Scroll Area (Virtualized Grid + Virtualized List) */}
        <div
          ref={scrollContainerRef}
          onScroll={handleVirtualScroll}
          className="relative flex-1 overflow-y-auto min-h-0"
        >
          {/* Subtle HUD badge shown briefly while scaling cards */}
          {viewMode === "grid" && zoomHudVisible && (
            <div className="sticky top-2.5 z-20 pointer-events-none flex justify-end px-3 h-0 overflow-visible">
              <div className="h-fit px-2.5 py-1 rounded-full bg-bg-elevated/95 border border-indigo-500/40 shadow-lg text-[11px] font-mono text-indigo-200 backdrop-blur-sm">
                卡片尺寸 {cardSizePx}px · Ctrl+滚轮缩放
              </div>
            </div>
          )}
          {filtered.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center p-8 text-center gap-3">
              <Search className="w-8 h-8 text-text-muted/60" />
              <div className="text-xs text-text-secondary">当前筛选条件下没有匹配的资产</div>
              <button
                onClick={resetAllFilters}
                className="px-3 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-xs font-medium cursor-pointer"
              >
                清空全部筛选条件
              </button>
            </div>
          ) : viewMode === "grid" ? (
            <div className="p-3">
              <div style={{ height: `${totalGridHeight}px` }} className="relative">
                <div
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    transform: `translateY(${startGridRow * gridRowStride}px)`,
                    gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))`,
                    gap: `${gridGapPx}px`,
                  }}
                  className="grid content-start"
                >
                  {virtualGridItems.map((entry) => {
                    const selected = activeEntry?.rel_path === entry.rel_path;
                    const checked = checkedSet.has(entry.rel_path);
                    const fileName = getFileName(entry.rel_path);
                    const ext = getExtension(entry.rel_path).toUpperCase();
                    const statusBadge = reviewStatusBadge(entry.review_status);
                    const pixels = entry.meta.image
                      ? entry.meta.image.width * entry.meta.image.height
                      : 0;
                    const cardImgSrc =
                      useHighResGridImg && entry.preview_key
                        ? previewUrl(entry.preview_key)
                        : useHighResGridImg &&
                            entry.asset_kind === "image" &&
                            entry.storage_state !== "metadata_only" &&
                            pixels > 0 &&
                            pixels <= 1_048_576 &&
                            entry.size <= 2 * 1024 * 1024
                          ? blobUrl(entry.sha256, entry.rel_path)
                          : entry.thumb_key
                            ? thumbUrl(entry.thumb_key)
                            : null;

                    return (
                      <div
                        key={entry.rel_path}
                        style={{ height: `${cardTotalHeightPx}px` }}
                        onClick={(e) => handleItemClick(e, entry)}
                        onDoubleClick={() => {
                          setSelectedEntryPath(entry.rel_path);
                          if (
                            entry.preview_key ||
                            (entry.asset_kind === "image" && entry.storage_state !== "metadata_only")
                          ) {
                            setLightboxOpen(true);
                          }
                        }}
                        onContextMenu={(e) => handleEntryContextMenu(e, entry)}
                        className={`group rounded-xl border overflow-hidden cursor-pointer transition flex flex-col ${
                          selected
                            ? "bg-bg-elevated border-indigo-500 ring-1 ring-indigo-500/40"
                            : checked
                              ? "bg-indigo-950/30 border-indigo-500/60"
                              : "bg-bg-surface/70 border-border-subtle hover:border-border-strong"
                        }`}
                      >
                        <div
                          style={{ height: `${cardThumbHeightPx}px` }}
                          className="bg-[#101219] shrink-0 flex items-center justify-center p-2 relative"
                        >
                          {/* Selection checkbox */}
                          <div
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleCheck(entry.rel_path, e.shiftKey);
                            }}
                            className={`absolute top-1.5 left-1.5 z-10 transition ${
                              checked ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {}}
                              className="w-3.5 h-3.5 accent-indigo-500 cursor-pointer shadow"
                            />
                          </div>

                          {/* Top-right badges: lint + metadata_only + review status dot */}
                          <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                            {entry.lint_warnings.length > 0 && (
                              <span
                                title={`${entry.lint_warnings.length} 项体检告警`}
                                className="px-1 py-0.5 rounded bg-amber-500/90 text-slate-950 text-[9px] font-bold flex items-center gap-0.5"
                              >
                                <ShieldAlert className="w-2.5 h-2.5" />
                                {entry.lint_warnings.length}
                              </span>
                            )}
                            {entry.storage_state === "metadata_only" && (
                              <span className="px-1.5 py-0.5 rounded bg-violet-600/85 text-white text-[9px]">
                                仅元数据
                              </span>
                            )}
                            {statusBadge && (
                              <span
                                title={`审核状态：${statusBadge.label}`}
                                className={`w-2.5 h-2.5 rounded-full ring-2 ring-black/50 ${statusBadge.dotClass}`}
                              />
                            )}
                          </div>

                          {/* Bottom-left format tag */}
                          {isPsdAsset(entry) ? (
                            <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-sky-600/90 text-white text-[9px] font-bold">
                              PSD
                            </span>
                          ) : isFontAsset(entry.rel_path) ? (
                            <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-indigo-600/90 text-white text-[9px] font-bold">
                              {ext || "FONT"}
                            </span>
                          ) : isSpineAsset(entry) ? (
                            <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-fuchsia-600/90 text-white text-[9px] font-bold">
                              SPINE
                            </span>
                          ) : null}

                          {/* Thumbnail / Type icon */}
                          {cardImgSrc ? (
                            <img
                              src={cardImgSrc}
                              alt={fileName}
                              loading="lazy"
                              decoding="async"
                              className={`max-w-full max-h-full object-contain ${canvasBgClass(
                                gridBg,
                              )} ring-1 ring-white/18 shadow-sm`}
                            />
                          ) : isFontAsset(entry.rel_path) ? (
                            <div className="flex flex-col items-center gap-1 text-indigo-300/80">
                              <Type className="w-7 h-7" />
                              <span className="text-[10px] font-mono">Aa 字体</span>
                            </div>
                          ) : isTextPreviewable(entry) ? (
                            <div className="flex flex-col items-center gap-1 text-sky-300/80">
                              <FileCode2 className="w-7 h-7" />
                              <span className="text-[10px] font-mono">.{ext.toLowerCase()}</span>
                            </div>
                          ) : entry.asset_kind === "image" ? (
                            <FileImage className="w-7 h-7 text-text-muted" />
                          ) : (
                            <div className="flex flex-col items-center gap-1 text-text-muted">
                              <FileQuestion className="w-7 h-7" />
                              {ext && <span className="text-[9.5px] font-mono">.{ext.toLowerCase()}</span>}
                            </div>
                          )}
                        </div>

                        <div
                          className={`flex-1 flex flex-col justify-center overflow-hidden ${
                            isCompactCard ? "px-1.5 py-0.5" : "px-2 py-1"
                          }`}
                        >
                          <div
                            className={`${
                              isCompactCard ? "text-[10px]" : "text-[11px]"
                            } font-medium text-text-primary truncate`}
                            title={entry.rel_path}
                          >
                            {fileName}
                          </div>
                          {!isCompactCard && (
                            <div className="mt-0.5 flex items-center justify-between text-[10px] text-text-muted font-mono">
                              <span className="truncate">
                                {entry.meta.image
                                  ? `${entry.meta.image.width}×${entry.meta.image.height}`
                                  : ext || entry.asset_kind}
                              </span>
                              <span className="shrink-0 ml-1">{formatBytes(entry.size)}</span>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            /* Virtualized Detail List / Table View */
            <div className="min-w-full">
              <div className="sticky top-0 z-10 h-7 grid grid-cols-[28px_38px_minmax(180px,1.5fr)_105px_80px_84px_56px_120px] items-center gap-2 px-3 bg-bg-surface border-b border-border-subtle text-[10.5px] font-medium text-text-muted">
                <span />
                <span>预览</span>
                <span>文件名 / 目录</span>
                <span>分辨率 / 类型</span>
                <span className="text-right">体积</span>
                <span className="text-center">审核状态</span>
                <span className="text-center">体检</span>
                <span className="text-right">修改时间</span>
              </div>

              <div style={{ height: `${totalListHeight}px` }} className="relative">
                <div
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    transform: `translateY(${startListRow * LIST_ROW_HEIGHT}px)`,
                  }}
                  className="divide-y divide-border-subtle/50"
                >
                  {virtualListItems.map((entry) => {
                    const selected = activeEntry?.rel_path === entry.rel_path;
                    const checked = checkedSet.has(entry.rel_path);
                    const fileName = getFileName(entry.rel_path);
                    const dirPath = getDirPath(entry.rel_path);
                    const ext = getExtension(entry.rel_path).toUpperCase();
                    const statusBadge = reviewStatusBadge(entry.review_status);

                    return (
                      <div
                        key={entry.rel_path}
                        style={{ height: `${LIST_ROW_HEIGHT}px` }}
                        onClick={(e) => handleItemClick(e, entry)}
                        onDoubleClick={() => {
                          setSelectedEntryPath(entry.rel_path);
                          if (
                            entry.preview_key ||
                            (entry.asset_kind === "image" && entry.storage_state !== "metadata_only")
                          ) {
                            setLightboxOpen(true);
                          }
                        }}
                        onContextMenu={(e) => handleEntryContextMenu(e, entry)}
                        className={`grid grid-cols-[28px_38px_minmax(180px,1.5fr)_105px_80px_84px_56px_120px] items-center gap-2 px-3 text-xs cursor-pointer transition ${
                          selected
                            ? "bg-indigo-600/18"
                            : checked
                              ? "bg-indigo-950/30"
                              : "hover:bg-bg-hover/60"
                        }`}
                      >
                        <div
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleCheck(entry.rel_path, e.shiftKey);
                          }}
                          className="flex items-center justify-center"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {}}
                            className="accent-indigo-500 cursor-pointer"
                          />
                        </div>

                        <div
                          className={`w-8 h-8 rounded border border-border-subtle ${canvasBgClass(
                            gridBg,
                          )} flex items-center justify-center overflow-hidden shrink-0`}
                        >
                          {entry.thumb_key ? (
                            <img
                              src={thumbUrl(entry.thumb_key)}
                              alt={fileName}
                              loading="lazy"
                              decoding="async"
                              className="max-w-full max-h-full object-contain"
                            />
                          ) : isFontAsset(entry.rel_path) ? (
                            <Type className="w-4 h-4 text-indigo-300" />
                          ) : isTextPreviewable(entry) ? (
                            <FileCode2 className="w-4 h-4 text-sky-300" />
                          ) : (
                            <FileQuestion className="w-4 h-4 text-text-muted" />
                          )}
                        </div>

                        <div className="min-w-0">
                          <div className="text-[11.5px] font-medium text-text-primary truncate flex items-center gap-1.5">
                            <span className="truncate">{fileName}</span>
                            {entry.storage_state === "metadata_only" && (
                              <span className="shrink-0 px-1 py-0.2 rounded bg-violet-500/20 text-violet-300 text-[9px]">
                                仅元数据
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] font-mono text-text-muted truncate">
                            {dirPath || "/"}
                          </div>
                        </div>

                        <div className="text-[11px] font-mono text-text-secondary truncate">
                          {entry.meta.image
                            ? `${entry.meta.image.width}×${entry.meta.image.height}`
                            : ext || entry.asset_kind}
                        </div>

                        <div className="text-[11px] font-mono text-text-secondary text-right">
                          {formatBytes(entry.size)}
                        </div>

                        <div className="flex items-center justify-center">
                          {statusBadge ? (
                            <span
                              className={`px-1.5 py-0.5 rounded-full border text-[10px] ${statusBadge.className}`}
                            >
                              {statusBadge.label}
                            </span>
                          ) : (
                            <span className="text-[10px] text-text-muted">—</span>
                          )}
                        </div>

                        <div className="flex items-center justify-center">
                          {entry.lint_warnings.length > 0 ? (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-mono">
                              <ShieldAlert className="w-2.5 h-2.5" />
                              {entry.lint_warnings.length}
                            </span>
                          ) : (
                            <span className="text-[10px] text-emerald-400/70">OK</span>
                          )}
                        </div>

                        <div className="text-[10.5px] font-mono text-text-muted text-right">
                          {formatDateTime(entry.source_mtime_ms)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 3. Right Interactive Preview & History Panel (always mounted so Lightbox works even when side panel is collapsed) */}
      <AssetPreviewPanel
        entry={activeEntry}
        allEntries={revisionEntries}
        activeProject={activeProject}
        browserRevSelector={browserRevSelector}
        latestRevId={revisions[0]?.id ?? null}
        defaultCanvasBg={globalConfig?.default_canvas_bg || "checker"}
        width={previewWidth}
        panelVisible={previewOpen}
        onWidthChange={handlePreviewWidthChange}
        onClosePanel={() => setPreviewOpen(false)}
        lightboxOpen={lightboxOpen}
        onSetLightboxOpen={setLightboxOpen}
        onStepEntry={stepEntry}
        onExportSingle={(rel) => handleExport([rel], false)}
        onSyncSingle={(rel, revSel) =>
          handleSyncPaths([rel], `单文件 ${getFileName(rel)}`, revSel ?? browserRevSelector)
        }
        onPullMetadataBlob={handlePullSingle}
        onBackfillPsd={handleBackfillPsd}
        refreshingPsd={refreshingPsd}
        onUpdateReview={updateEntryReview}
        onJumpToDiff={jumpToDiffAsset}
        onSelectRevision={async (revId) => {
          const curPath = activeEntry?.rel_path ?? null;
          await selectBrowserRevision(revId);
          if (curPath) {
            pendingScrollPathRef.current = curPath;
            setSelectedEntryPath(curPath);
          }
        }}
        onPlaySpriteSheet={openSpriteSheetForEntry}
        onUpdateTags={handleUpdateAssetTags}
        onContextMenu={handleEntryContextMenu}
        showToast={showToast}
      />

      <SequencePlayerModal
        source={sequenceSource}
        defaultBg={gridBg}
        onClose={() => setSequenceSource(null)}
      />
    </div>
  );
};
