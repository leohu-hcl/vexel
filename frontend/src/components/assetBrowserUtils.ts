import type { RevisionEntry, ReviewStatus } from "../types";
import { REVIEW_STATUS_TOKENS } from "./statusTokens";

export type BrowserAssetCategory =
  | "all"
  | "image"
  | "psd"
  | "audio"
  | "video"
  | "font"
  | "spine"
  | "other";
export type BrowserSortKey =
  | "path_asc"
  | "name_asc"
  | "size_desc"
  | "size_asc"
  | "resolution_desc"
  | "mtime_desc";
export type CanvasBgMode = "checker" | "dark" | "gray" | "light";

const NOISE_EXTENSIONS = new Set([
  "meta",
  "mat",
  "asset",
  "prefab",
  "controller",
  "anim",
  "playable",
  "overridecontroller",
  "lighting",
  "physicmaterial",
]);

const FONT_EXTENSIONS = new Set(["ttf", "otf", "woff", "woff2", "ttc"]);
const SPINE_EXTENSIONS = new Set(["spine", "skel", "atlas"]);
const AUDIO_EXTENSIONS = new Set(["wav", "mp3", "ogg", "flac", "m4a", "aac"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov"]);
const TEXT_PREVIEW_EXTENSIONS = new Set([
  "json",
  "txt",
  "md",
  "meta",
  "mat",
  "xml",
  "csv",
  "yaml",
  "yml",
  "atlas",
  "shader",
  "cginc",
  "hlsl",
  "anim",
  "prefab",
  "controller",
  "ini",
  "cfg",
  "log",
]);

export function getExtension(relPath: string): string {
  const name = relPath.split("/").pop() || relPath;
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

export function getFileName(relPath: string): string {
  return relPath.split("/").pop() || relPath;
}

export function getDirPath(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx > 0 ? relPath.slice(0, idx) : "";
}

export function isNoiseAsset(relPath: string): boolean {
  return NOISE_EXTENSIONS.has(getExtension(relPath));
}

export function isFontAsset(relPath: string): boolean {
  return FONT_EXTENSIONS.has(getExtension(relPath));
}

export function isAudioAsset(relPath: string): boolean {
  return AUDIO_EXTENSIONS.has(getExtension(relPath));
}

export function isVideoAsset(relPath: string): boolean {
  return VIDEO_EXTENSIONS.has(getExtension(relPath));
}

export function isPsdAsset(entry: RevisionEntry): boolean {
  if (entry.asset_kind === "psd") return true;
  const ext = getExtension(entry.rel_path);
  return ext === "psd" || ext === "psb";
}

export function isSpineAtlasPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return lower.endsWith(".atlas") || lower.endsWith(".atlas.txt");
}

export function isSpineBinarySkelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return lower.endsWith(".skel") || lower.endsWith(".skel.bytes");
}

export function isSpineAsset(entry: RevisionEntry): boolean {
  if (entry.asset_kind === "spine") return true;
  if (isSpineAtlasPath(entry.rel_path) || isSpineBinarySkelPath(entry.rel_path)) return true;
  const ext = getExtension(entry.rel_path);
  if (SPINE_EXTENSIONS.has(ext)) return true;
  const lower = entry.rel_path.toLowerCase();
  if ((ext === "json" || ext === "bytes") && lower.includes("spine")) return true;
  return false;
}

export function isTextPreviewable(entry: RevisionEntry): boolean {
  if (entry.storage_state === "metadata_only") return false;
  if (entry.size > 2 * 1024 * 1024) return false;
  return TEXT_PREVIEW_EXTENSIONS.has(getExtension(entry.rel_path));
}

export function classifyAssetCategory(entry: RevisionEntry): Exclude<BrowserAssetCategory, "all"> {
  if (isPsdAsset(entry)) return "psd";
  if (entry.asset_kind === "image") return "image";
  if (entry.asset_kind === "audio" || isAudioAsset(entry.rel_path)) return "audio";
  if (isVideoAsset(entry.rel_path)) return "video";
  if (entry.asset_kind === "font" || isFontAsset(entry.rel_path)) return "font";
  if (isSpineAsset(entry)) return "spine";
  return "other";
}

export function canvasBgClass(bg: CanvasBgMode | string): string {
  switch (bg) {
    case "dark":
      return "bg-neutral-950";
    case "gray":
      return "bg-neutral-600";
    case "light":
      return "bg-white";
    default:
      return "checkerboard-bg";
  }
}

export function reviewStatusBadge(status?: ReviewStatus | null): {
  label: string;
  className: string;
  dotClass: string;
} | null {
  if (!status) return null;
  const tok = REVIEW_STATUS_TOKENS[status];
  if (!tok) return null;
  return {
    label: tok.shortLabel,
    className: tok.badgeClass,
    dotClass: tok.dotClass,
  };
}
