import type {
  AgentToolKind,
  ReviewIssueCategory,
  ReviewStandardConfig,
  RevisionEntry,
} from "../types";
import { getDirPath, getFileName } from "./assetBrowserUtils";

export const DEFAULT_REVIEW_STANDARD: ReviewStandardConfig = {
  check_missing_slices: true,
  check_wrong_or_broken_slices: true,
  check_edge_clipping_0px: false,
  check_naming_typos: true,
  check_excessive_transparency: false,
  transparent_waste_threshold_pct: 45,
  check_nine_slice_friendly: false,
  check_font_spec_baked_text_conflict: true,
  ignore_ui_logic_and_button_states: true,
  ignore_reference_sheet_defects: true,
  ignore_i18n_baked_text: true,
  ignore_design_spec_copy_diffs: true,
  ignore_code_solvable_effects: true,
  report_output_dir: "",
  auto_export_bundle: true,
  parallel_submodule_workers: 2,
  custom_ignore_notes: "",
};

export function mergeReviewStandard(
  raw?: Partial<ReviewStandardConfig> | null,
): ReviewStandardConfig {
  return {
    ...DEFAULT_REVIEW_STANDARD,
    ...(raw ?? {}),
  };
}

export function issueCategoryLabelZh(cat: ReviewIssueCategory | string): string {
  switch (cat) {
    case "missing_slice":
      return "没切图 / 漏切";
    case "wrong_slice":
      return "切图不对 / 破损";
    case "edge_clipping_0px":
      return "0px 贴边";
    case "naming_typo":
      return "命名拼写 / 冲突";
    case "transparent_waste":
      return "透明留白过大";
    case "nine_slice":
      return "九宫格不友好";
    case "text_spec_conflict":
      return "程序字与文字切图冲突";
    default:
      return "其他切图问题";
  }
}

export function joinFsPath(baseDir: string, child: string): string {
  const cleanBase = baseDir.trim().replace(/[\\/]+$/, "");
  if (!cleanBase) return child;
  const sep = cleanBase.includes("\\") ? "\\" : "/";
  return `${cleanBase}${sep}${child.replace(/^[\\/]+/, "")}`;
}

export function estimateWorkspaceSubmoduleCount(
  normDir: string,
  entries: RevisionEntry[],
  refCount: number,
): number {
  if (entries.length === 0) return 0;
  const cleanDir = normDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const prefix = cleanDir ? `${cleanDir}/` : "";
  const modules = new Set<string>();
  for (const e of entries) {
    const ed = getDirPath(e.rel_path);
    if (ed === cleanDir) {
      modules.add(cleanDir);
      continue;
    }
    const rest = prefix && ed.startsWith(prefix) ? ed.slice(prefix.length) : ed;
    const firstSeg = rest.split("/")[0] || "";
    modules.add(firstSeg ? (cleanDir ? `${cleanDir}/${firstSeg}` : firstSeg) : cleanDir);
  }
  if (modules.size <= 1 || (entries.length <= 16 && refCount <= 8)) {
    return 1;
  }
  return modules.size;
}

export function toolSupportsWorkspaceMode(tool: AgentToolKind): boolean {
  return tool === "codex" || tool === "claude" || tool === "agy";
}

function fileStemLower(relPath: string): string {
  const fname = getFileName(relPath);
  const idx = fname.lastIndexOf(".");
  return (idx > 0 ? fname.slice(0, idx) : fname).trim().toLowerCase();
}

const CN_REF_KEYWORDS = [
  "效果图",
  "标注",
  "示意图",
  "说明",
  "规范",
  "参考",
  "设计稿",
  "标准图",
  "总览",
  "全图",
  "合图",
  "预览图",
];

const STRONG_EN_REF_TOKENS = new Set([
  "mockup",
  "mockups",
  "wireframe",
  "spec",
  "specs",
  "overview",
  "reference",
]);

const SOFT_EN_REF_TOKENS = new Set(["layout", "preview", "ref"]);

const UI_WIDGET_TOKENS = new Set([
  "btn",
  "button",
  "icon",
  "ic",
  "tab",
  "frame",
  "bar",
  "slot",
  "slider",
  "toggle",
  "check",
  "badge",
  "tag",
  "title",
  "text",
  "label",
  "img",
  "bg",
  "item",
]);

const PAIR_REF_SUFFIXES = [
  "标注",
  "效果图",
  "示意图",
  "说明",
  "规范",
  "spec",
  "annotated",
  "markup",
];

const EXCLUDE_FULLSCREEN_KEYWORDS = [
  "背景",
  "底图",
  "底板",
  "立绘",
  "原画",
  "特效",
  "临时",
  "遮罩",
  "蒙版",
  "贴图",
  "bg",
  "background",
  "temp",
  "spine",
  "cg",
  "mask",
  "effect",
  "fx",
];

export function isVisualAssetEntry(entry: RevisionEntry): boolean {
  return entry.asset_kind === "image" || entry.asset_kind === "psd";
}

export function isReferenceAssetPath(relPath: string): boolean {
  const fname = getFileName(relPath).toLowerCase();
  if (CN_REF_KEYWORDS.some((k) => fname.includes(k))) {
    return true;
  }
  const stem = fileStemLower(relPath);
  const tokens = stem.split(/[^a-z0-9]+/i).filter(Boolean);
  if (tokens.some((t) => STRONG_EN_REF_TOKENS.has(t))) {
    return true;
  }
  if (
    tokens.some((t) => SOFT_EN_REF_TOKENS.has(t)) &&
    !tokens.some((t) => UI_WIDGET_TOKENS.has(t))
  ) {
    return true;
  }
  return false;
}

export function isReferenceEntry(
  entry: RevisionEntry,
  sameDirSiblings: RevisionEntry[],
): boolean {
  if (!isVisualAssetEntry(entry)) return false;
  if (isReferenceAssetPath(entry.rel_path)) return true;

  const entryDir = getDirPath(entry.rel_path);
  const stem = fileStemLower(entry.rel_path);
  if (Array.from(stem).length >= 2) {
    for (const sib of sameDirSiblings) {
      if (
        sib.rel_path === entry.rel_path ||
        getDirPath(sib.rel_path) !== entryDir ||
        !isVisualAssetEntry(sib)
      ) {
        continue;
      }
      const sibStem = fileStemLower(sib.rel_path);
      if (sibStem.startsWith(stem)) {
        const rest = sibStem.slice(stem.length).replace(/^[-_\s（(【]+/, "");
        if (rest && PAIR_REF_SUFFIXES.some((suf) => rest.startsWith(suf))) {
          return true;
        }
      }
    }
  }

  const im = entry.meta?.image;
  if (im) {
    const isFullscreen =
      (im.width >= 1000 && im.height >= 1800) || (im.width >= 1800 && im.height >= 1000);
    if (isFullscreen) {
      const fname = getFileName(entry.rel_path);
      const hasNonAscii = /[^\x00-\x7F]/.test(fname);
      const lower = fname.toLowerCase();
      if (hasNonAscii && !EXCLUDE_FULLSCREEN_KEYWORDS.some((k) => lower.includes(k))) {
        return true;
      }
    }
  }

  return false;
}

function referencePriorityRank(relPath: string): number {
  const lower = getFileName(relPath).toLowerCase();
  if (lower.includes("标注") || lower.includes("spec") || lower.includes("annotated")) return 0;
  if (lower.includes("效果图") || lower.includes("mockup")) return 1;
  if (lower.includes("示意图") || lower.includes("wireframe") || lower.includes("总览")) return 2;
  if (lower.includes("说明") || lower.includes("规范")) return 3;
  return 4;
}

function stripRefSuffixesForMatch(raw: string): string {
  let s = raw.toLowerCase();
  for (const kw of ["效果图", "示意图", "标注", "设计稿", "标准图", "预览图", "规范", "参考"]) {
    s = s.split(kw).join("");
  }
  return s.replace(/^[-_\s（）()【】]+|[-_\s（）()【】]+$/g, "");
}

function splitFolderTokens(folderName: string): string[] {
  return folderName
    .split(/[-_\s/（）()【】、,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function cjkOverlapMatches(token: string, candidate: string): boolean {
  const tokChars = Array.from(token).filter((c) => !/\s/.test(c));
  if (tokChars.length < 3) return false;
  let shared = 0;
  for (const ch of tokChars) {
    if (candidate.includes(ch)) shared += 1;
  }
  const needed = Math.ceil((tokChars.length * 3) / 4);
  return shared >= 3 && shared >= needed;
}

function detectCommonPrefixToken(parentRefs: RevisionEntry[]): string | null {
  if (parentRefs.length < 2) return null;
  const counts = new Map<string, number>();
  for (const e of parentRefs) {
    const stem = fileStemLower(e.rel_path);
    const match = stem.match(/^([^-\s_]+)[-\s_]/);
    if (match && Array.from(match[1]).length >= 2) {
      counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
    }
  }
  const threshold = Math.ceil(parentRefs.length / 2);
  let bestKey: string | null = null;
  let bestCount = 0;
  for (const [k, c] of counts.entries()) {
    if (c >= threshold && c >= 2 && c > bestCount) {
      bestKey = k;
      bestCount = c;
    }
  }
  return bestKey;
}

function parentRefMatchesFolder(
  refRelPath: string,
  folderName: string,
  commonPrefix: string | null,
): boolean {
  const refStem = fileStemLower(refRelPath);
  let refCore = stripRefSuffixesForMatch(refStem);
  if (commonPrefix && refCore.startsWith(commonPrefix)) {
    const trimmed = refCore.slice(commonPrefix.length).replace(/^[-_\s]+/, "");
    if (trimmed) refCore = trimmed;
  }

  const rawTokens = splitFolderTokens(folderName);
  if (rawTokens.length === 0) return false;

  let specificTokens = rawTokens;
  if (rawTokens.length > 1 && commonPrefix) {
    const filtered = rawTokens.filter((t) => t !== commonPrefix);
    if (filtered.length > 0) specificTokens = filtered;
  }

  for (const tok of specificTokens) {
    if (Array.from(tok).length < 2) continue;
    if (refCore.includes(tok) || refStem.includes(tok)) return true;
    if (cjkOverlapMatches(tok, refCore)) return true;
    for (const seg of splitFolderTokens(refCore)) {
      if (cjkOverlapMatches(tok, seg)) return true;
    }
  }
  return false;
}

export interface DetectedDirectoryRefs {
  refs: RevisionEntry[];
  inheritedPaths: Set<string>;
  parentDir: string | null;
  candidatePool: RevisionEntry[];
}

export function detectDirectoryReferences(
  normDir: string,
  dirEntries: RevisionEntry[],
  allEntries: RevisionEntry[],
): DetectedDirectoryRefs {
  const dirPathSet = new Set(dirEntries.map((e) => e.rel_path));
  const byDir = new Map<string, RevisionEntry[]>();
  for (const e of dirEntries) {
    const d = getDirPath(e.rel_path);
    const list = byDir.get(d);
    if (list) list.push(e);
    else byDir.set(d, [e]);
  }

  const refs: RevisionEntry[] = [];
  const seen = new Set<string>();
  for (const e of dirEntries) {
    const sibs = byDir.get(getDirPath(e.rel_path)) ?? [];
    if (isReferenceEntry(e, sibs) && !seen.has(e.rel_path)) {
      seen.add(e.rel_path);
      refs.push(e);
    }
  }

  const inheritedPaths = new Set<string>();
  let parentDir: string | null = null;
  let parentDirectVisuals: RevisionEntry[] = [];

  if (normDir) {
    const slash = normDir.lastIndexOf("/");
    parentDir = slash >= 0 ? normDir.slice(0, slash) : "";
    const leafName = slash >= 0 ? normDir.slice(slash + 1) : normDir;

    const parentDirect = allEntries.filter(
      (e) => getDirPath(e.rel_path) === parentDir && !dirPathSet.has(e.rel_path),
    );
    parentDirectVisuals = parentDirect.filter(isVisualAssetEntry);

    const parentRefs = parentDirect.filter((e) => isReferenceEntry(e, parentDirect));
    if (parentRefs.length > 0) {
      const commonPrefix = detectCommonPrefixToken(parentRefs);
      let matched = parentRefs.filter((e) =>
        parentRefMatchesFolder(e.rel_path, leafName, commonPrefix),
      );
      if (matched.length === 0 && refs.length === 0 && parentRefs.length <= 6) {
        matched = parentRefs;
      }
      for (const e of matched) {
        if (!seen.has(e.rel_path)) {
          seen.add(e.rel_path);
          inheritedPaths.add(e.rel_path);
          refs.push(e);
        }
      }
    }
  }

  refs.sort((a, b) => {
    const pa = referencePriorityRank(a.rel_path);
    const pb = referencePriorityRank(b.rel_path);
    if (pa !== pb) return pa - pb;
    return a.rel_path.localeCompare(b.rel_path);
  });

  // Candidate pool for manual "+ add reference": all visual assets in dir + direct parent dir
  const candidatePool: RevisionEntry[] = [];
  const poolSeen = new Set<string>();
  for (const e of [...parentDirectVisuals, ...dirEntries.filter(isVisualAssetEntry)]) {
    if (!poolSeen.has(e.rel_path)) {
      poolSeen.add(e.rel_path);
      candidatePool.push(e);
    }
  }

  return { refs, inheritedPaths, parentDir, candidatePool };
}

export function estimateModuleChunkCount(
  entries: RevisionEntry[],
  chunkSize: number,
): number {
  if (entries.length === 0) return 0;
  const byDir = new Map<string, number>();
  for (const e of entries) {
    const d = getDirPath(e.rel_path);
    byDir.set(d, (byDir.get(d) ?? 0) + 1);
  }
  let total = 0;
  for (const count of byDir.values()) {
    if (chunkSize === 0 || count <= chunkSize) {
      total += 1;
    } else {
      total += Math.ceil(count / chunkSize);
    }
  }
  return total;
}

function globToRegExp(rawPattern: string): RegExp | null {
  const norm = rawPattern.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!norm) return null;
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  try {
    return new RegExp(re, "i");
  } catch {
    return null;
  }
}

export interface MatchedSharedDirSummary {
  dirPath: string;
  count: number;
}

export function detectSharedAssetDirs(
  allEntries: RevisionEntry[],
  excludePaths: Set<string>,
  globs: string[],
): { totalFiles: number; dirs: MatchedSharedDirSummary[] } {
  const regexes = globs.map(globToRegExp).filter((r): r is RegExp => r !== null);
  if (regexes.length === 0) return { totalFiles: 0, dirs: [] };

  const countsByDir = new Map<string, number>();
  let totalFiles = 0;
  for (const e of allEntries) {
    if (excludePaths.has(e.rel_path)) continue;
    const norm = e.rel_path.replace(/\\/g, "/");
    if (regexes.some((re) => re.test(norm))) {
      totalFiles += 1;
      const d = getDirPath(norm) || "(根目录)";
      countsByDir.set(d, (countsByDir.get(d) ?? 0) + 1);
    }
  }
  const dirs: MatchedSharedDirSummary[] = Array.from(countsByDir.entries())
    .map(([dirPath, count]) => ({ dirPath, count }))
    .sort((a, b) => b.count - a.count || a.dirPath.localeCompare(b.dirPath));
  return { totalFiles, dirs };
}

