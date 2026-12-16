import { blobUrl } from "../api/tauri";
import type { RevisionEntry } from "../types";
import { getDirPath, getFileName, isSpineAtlasPath, isSpineBinarySkelPath } from "./assetBrowserUtils";

export type SpineRuntimeChannel = "3.8" | "4.0" | "4.1" | "4.2" | "4.3";

export interface SpineBundleSpec {
  title: string;
  skeletonRelPath: string;
  skeletonUrl: string;
  skeletonFormat: "json" | "binary";
  atlasRelPath: string;
  atlasUrl: string;
  /** Lowercase texture basename (e.g. "skeletons.png") -> artvault:// blob URL */
  textureUrls: Record<string, string>;
  hintVersion?: string | null;
  altSkeleton?: {
    relPath: string;
    url: string;
    format: "json" | "binary";
  } | null;
}

function stripSpineSuffix(fileName: string): string {
  return fileName
    .replace(/\.(skel\.bytes|atlas\.txt|skel|atlas|json)$/i, "")
    .toLowerCase();
}

function isStored(e: RevisionEntry): boolean {
  return e.storage_state !== "metadata_only" && !!e.sha256;
}

function isSpineJsonCandidate(e: RevisionEntry, hasSiblingAtlas: boolean): boolean {
  if (!isStored(e)) return false;
  if (!e.rel_path.toLowerCase().endsWith(".json")) return false;
  if (e.meta.spine?.role === "skeleton" || e.asset_kind === "spine") return true;
  return hasSiblingAtlas;
}

/**
 * Automatically pair a Spine bundle (skeleton `.json`/`.skel`/`.skel.bytes` + `.atlas`/`.atlas.txt` + `.png` pages)
 * from the same folder in `allEntries`, supporting Unity conventions like `hei3fan.json` + `skeletons.atlas.txt` + `skeletons.png`.
 */
export function resolveSpineBundleForEntry(
  entry: RevisionEntry | null,
  allEntries: RevisionEntry[],
): SpineBundleSpec | null {
  if (!entry || !isStored(entry)) return null;

  const dir = getDirPath(entry.rel_path);
  const siblings = allEntries.filter(
    (e) => isStored(e) && getDirPath(e.rel_path) === dir,
  );
  const atlases = siblings.filter((e) => isSpineAtlasPath(e.rel_path));
  if (atlases.length === 0) return null;

  const isSelectedAtlas = isSpineAtlasPath(entry.rel_path);
  const isSelectedBinary = isSpineBinarySkelPath(entry.rel_path);
  const isSelectedJson = isSpineJsonCandidate(entry, atlases.length > 0);
  if (!isSelectedAtlas && !isSelectedBinary && !isSelectedJson) {
    return null;
  }

  const jsonSkels = siblings.filter((e) => isSpineJsonCandidate(e, true));
  const binSkels = siblings.filter((e) => isSpineBinarySkelPath(e.rel_path));
  const allSkels = [...jsonSkels, ...binSkels];
  if (allSkels.length === 0) return null;

  const clickedStem = stripSpineSuffix(getFileName(entry.rel_path));

  let skeletonEntry: RevisionEntry;
  let atlasEntry: RevisionEntry;

  if (isSelectedAtlas) {
    atlasEntry = entry;
    skeletonEntry =
      jsonSkels.find((s) => stripSpineSuffix(getFileName(s.rel_path)) === clickedStem) ??
      binSkels.find((s) => stripSpineSuffix(getFileName(s.rel_path)) === clickedStem) ??
      jsonSkels[0] ??
      binSkels[0];
  } else {
    skeletonEntry = entry;
    atlasEntry =
      atlases.find((a) => stripSpineSuffix(getFileName(a.rel_path)) === clickedStem) ??
      atlases[0];
  }

  const skeletonFormat: "json" | "binary" = isSpineBinarySkelPath(skeletonEntry.rel_path)
    ? "binary"
    : "json";

  // Find alternative format skeleton in same folder (e.g. switch between hei3fan.json and hei3fan.skel.bytes)
  const skelStem = stripSpineSuffix(getFileName(skeletonEntry.rel_path));
  const altEntry =
    skeletonFormat === "json"
      ? binSkels.find((b) => stripSpineSuffix(getFileName(b.rel_path)) === skelStem) ??
        binSkels[0] ??
        null
      : jsonSkels.find((j) => stripSpineSuffix(getFileName(j.rel_path)) === skelStem) ??
        jsonSkels[0] ??
        null;

  // Map all image files in same directory (and immediate child folders) by basename
  const textureUrls: Record<string, string> = {};
  for (const e of allEntries) {
    if (!isStored(e)) continue;
    const eDir = getDirPath(e.rel_path);
    const inScope =
      eDir === dir || (dir === "" ? !eDir.includes("/") : eDir.startsWith(`${dir}/`));
    if (!inScope) continue;
    const lower = e.rel_path.toLowerCase();
    if (
      lower.endsWith(".png") ||
      lower.endsWith(".webp") ||
      lower.endsWith(".jpg") ||
      lower.endsWith(".jpeg")
    ) {
      const base = getFileName(e.rel_path).toLowerCase();
      // Prefer exact same directory over child directory
      if (eDir === dir || !textureUrls[base]) {
        textureUrls[base] = blobUrl(e.sha256, e.rel_path);
      }
    }
  }

  return {
    title: getFileName(skeletonEntry.rel_path),
    skeletonRelPath: skeletonEntry.rel_path,
    skeletonUrl: blobUrl(skeletonEntry.sha256, skeletonEntry.rel_path),
    skeletonFormat,
    atlasRelPath: atlasEntry.rel_path,
    atlasUrl: blobUrl(atlasEntry.sha256, atlasEntry.rel_path),
    textureUrls,
    hintVersion:
      skeletonEntry.meta.spine?.spine_version ??
      altEntry?.meta.spine?.spine_version ??
      null,
    altSkeleton: altEntry
      ? {
          relPath: altEntry.rel_path,
          url: blobUrl(altEntry.sha256, altEntry.rel_path),
          format: isSpineBinarySkelPath(altEntry.rel_path) ? "binary" : "json",
        }
      : null,
  };
}

/** Extract page filenames and optional `pma:true/false` hint from `.atlas` / `.atlas.txt` content. */
export function parseAtlasTextInfo(atlasText: string): {
  pages: string[];
  pmaHint: boolean | null;
} {
  const pages: string[] = [];
  let pmaHint: boolean | null = null;
  for (const raw of atlasText.split(/\r?\n/)) {
    const t = raw.trim().replace(/^\uFEFF/, "");
    if (!t) continue;
    if (t.includes(":")) {
      const lower = t.toLowerCase();
      if (lower.startsWith("pma:")) {
        const val = lower.slice(4).trim();
        if (val === "true") pmaHint = true;
        else if (val === "false") pmaHint = false;
      }
      continue;
    }
    const lower = t.toLowerCase();
    if (
      lower.endsWith(".png") ||
      lower.endsWith(".webp") ||
      lower.endsWith(".jpg") ||
      lower.endsWith(".jpeg")
    ) {
      if (!pages.includes(t)) pages.push(t);
    }
  }
  return { pages, pmaHint };
}

/** Detect exact Spine version string (e.g. `"3.8.99"`, `"4.1.24"`) from JSON or binary `.skel` data. */
export function detectSpineVersion(
  data: string | Uint8Array,
  format: "json" | "binary",
  hint?: string | null,
): string | null {
  if (format === "json" && typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      const v = parsed?.skeleton?.spine;
      if (typeof v === "string" && v.trim()) return v.trim();
    } catch {
      // fall through
    }
  } else if (format === "binary" && data instanceof Uint8Array) {
    const slice = data.subarray(0, Math.min(data.length, 160));
    let ascii = "";
    for (let i = 0; i < slice.length; i++) {
      const b = slice[i];
      ascii += b >= 32 && b <= 126 ? String.fromCharCode(b) : " ";
    }
    const m = ascii.match(/\b([34]\.\d+(?:\.\d+)*)\b/);
    if (m?.[1]) return m[1];
  }
  return hint?.trim() || null;
}

export function pickSpineRuntimeChannel(version: string | null): SpineRuntimeChannel {
  if (!version) return "4.2";
  if (version.startsWith("3.")) return "3.8";
  if (version.startsWith("4.0")) return "4.0";
  if (version.startsWith("4.1")) return "4.1";
  if (version.startsWith("4.3")) return "4.3";
  return "4.2";
}

// Unified runtime adapter covering Spine 3.8, 4.0, 4.1, 4.2, and 4.3
export interface LoadedSpineRuntime {
  channel: SpineRuntimeChannel;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  core: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  webgl: any;
}

let spine38Promise: Promise<LoadedSpineRuntime> | null = null;

function loadSpine38Runtime(): Promise<LoadedSpineRuntime> {
  if (spine38Promise) return spine38Promise;
  spine38Promise = new Promise((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win = window as any;
    if (win.spine && win.spine.webgl) {
      resolve({ channel: "3.8", core: win.spine, webgl: win.spine.webgl });
      return;
    }
    const script = document.createElement("script");
    script.src = "/vendor/spine-webgl-3.8.js";
    script.async = true;
    script.onload = () => {
      if (win.spine && win.spine.webgl) {
        resolve({ channel: "3.8", core: win.spine, webgl: win.spine.webgl });
      } else {
        spine38Promise = null;
        reject(new Error("Spine 3.8 Runtime 加载成功但未导出 window.spine.webgl"));
      }
    };
    script.onerror = () => {
      spine38Promise = null;
      reject(new Error("无法加载内置 Spine 3.8 WebGL Runtime (/vendor/spine-webgl-3.8.js)"));
    };
    document.head.appendChild(script);
  });
  return spine38Promise;
}

export async function loadSpineRuntime(
  channel: SpineRuntimeChannel,
): Promise<LoadedSpineRuntime> {
  switch (channel) {
    case "3.8":
      return loadSpine38Runtime();
    case "4.0": {
      const mod = await import("spine-webgl-40");
      return { channel: "4.0", core: mod, webgl: mod };
    }
    case "4.1": {
      const mod = await import("spine-webgl-41");
      return { channel: "4.1", core: mod, webgl: mod };
    }
    case "4.3": {
      const mod = await import("spine-webgl-43");
      return { channel: "4.3", core: mod, webgl: mod };
    }
    case "4.2":
    default: {
      const mod = await import("spine-webgl-42");
      return { channel: "4.2", core: mod, webgl: mod };
    }
  }
}

export function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`贴图加载失败: ${url}`));
    img.src = url;
  });
}
