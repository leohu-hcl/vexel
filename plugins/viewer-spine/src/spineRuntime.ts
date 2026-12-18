import type { AssetEntry, AssetRef, ScopedDirEntry } from "@vexel/sdk";

export type SpineRuntimeChannel = "3.8" | "4.0" | "4.1" | "4.2" | "4.3";

export interface SpineRuntimeExports {
  channel: SpineRuntimeChannel;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  core: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  webgl: any;
}

export interface SpineBundleSpec {
  skeletonRelPath: string;
  skeletonUrl: string;
  skeletonFormat: "binary" | "json";
  altSkeleton?: {
    relPath: string;
    url: string;
    format: "binary" | "json";
  };
  atlasRelPath: string;
  atlasUrl: string;
  textureUrls: Record<string, string>;
  hintVersion?: string | null;
}

const loadedRuntimes = new Map<SpineRuntimeChannel, Promise<SpineRuntimeExports>>();

function loadLegacySpine38Script(): Promise<SpineRuntimeExports> {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win = window as any;
    if (win.spine && win.spine.webgl) {
      resolve({ channel: "3.8", core: win.spine, webgl: win.spine.webgl });
      return;
    }
    const existing = document.querySelector<HTMLScriptElement>(
      'script[data-spine-runtime="3.8"]',
    );
    if (existing) {
      existing.addEventListener("load", () => {
        if (win.spine?.webgl) {
          resolve({ channel: "3.8", core: win.spine, webgl: win.spine.webgl });
        } else {
          reject(new Error("Spine 3.8 运行时脚本已加载但未暴露全局 window.spine.webgl"));
        }
      });
      existing.addEventListener("error", () => reject(new Error("加载 Spine 3.8 运行时脚本失败")));
      return;
    }
    const script = document.createElement("script");
    script.src = "/vendor/spine-webgl-3.8.js";
    script.async = true;
    script.dataset.spineRuntime = "3.8";
    script.onload = () => {
      if (win.spine?.webgl) {
        resolve({ channel: "3.8", core: win.spine, webgl: win.spine.webgl });
      } else {
        reject(new Error("Spine 3.8 运行时脚本未正确初始化"));
      }
    };
    script.onerror = () => reject(new Error("无法加载内置 Spine 3.8 WebGL 运行时"));
    document.head.appendChild(script);
  });
}

/** Lazily loads the exact matching Spine WebGL runtime so cold-start bundle stays lean. */
export function loadSpineRuntime(channel: SpineRuntimeChannel): Promise<SpineRuntimeExports> {
  const existing = loadedRuntimes.get(channel);
  if (existing) return existing;

  const task: Promise<SpineRuntimeExports> = (async () => {
    if (channel === "3.8") {
      return loadLegacySpine38Script();
    }
    if (channel === "4.0") {
      const mod = await import("spine-webgl-40");
      return { channel, core: mod, webgl: mod };
    }
    if (channel === "4.1") {
      const mod = await import("spine-webgl-41");
      return { channel, core: mod, webgl: mod };
    }
    if (channel === "4.2") {
      const mod = await import("spine-webgl-42");
      return { channel, core: mod, webgl: mod };
    }
    const mod = await import("spine-webgl-43");
    return { channel: "4.3", core: mod, webgl: mod };
  })();

  loadedRuntimes.set(channel, task);
  task.catch(() => loadedRuntimes.delete(channel));
  return task;
}

export function pickSpineRuntimeChannel(version: string | null | undefined): SpineRuntimeChannel {
  if (!version) return "4.2";
  const m = version.trim().match(/^(\d+)\.(\d+)/);
  if (!m) return "4.2";
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major <= 3) return "3.8";
  if (major === 4) {
    if (minor <= 0) return "4.0";
    if (minor === 1) return "4.1";
    if (minor === 2) return "4.2";
    return "4.3";
  }
  return "4.3";
}

function readBinaryHeaderVersion(bytes: Uint8Array): string | null {
  const limit = Math.min(bytes.length, 96);
  let ascii = "";
  for (let i = 0; i < limit; i++) {
    const b = bytes[i];
    ascii += b >= 32 && b <= 126 ? String.fromCharCode(b) : " ";
  }
  const match = ascii.match(/\b([34]\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)\b/);
  return match ? match[1] : null;
}

export function detectSpineVersion(
  payload: string | Uint8Array,
  format: "binary" | "json",
  hintVersion?: string | null,
): string | null {
  if (format === "json" && typeof payload === "string") {
    try {
      const parsed = JSON.parse(payload);
      const v = parsed?.skeleton?.spine;
      if (typeof v === "string" && v.trim()) return v.trim();
    } catch {
      const m = payload.slice(0, 2048).match(/"spine"\s*:\s*"([^"]+)"/);
      if (m) return m[1];
    }
  } else if (format === "binary" && payload instanceof Uint8Array) {
    const v = readBinaryHeaderVersion(payload);
    if (v) return v;
  }
  return hintVersion ?? null;
}

export function parseAtlasTextInfo(atlasText: string): {
  pages: string[];
  pmaHint: boolean | null;
} {
  const pages: string[] = [];
  let pmaHint: boolean | null = null;
  const lines = atlasText.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.includes(":") && /\.(png|webp|jpg|jpeg)$/i.test(line)) {
      if (!pages.includes(line)) pages.push(line);
      continue;
    }
    const lower = line.toLowerCase();
    if (lower.startsWith("pma:")) {
      const val = lower.slice(4).trim();
      if (val === "true" || val === "1") pmaHint = true;
      else if (val === "false" || val === "0") pmaHint = false;
    }
  }
  return { pages, pmaHint };
}

export function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`加载 Spine 贴图页失败: ${url}`));
    img.src = url;
  });
}

function stemOf(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".atlas.txt")) return lower.slice(0, -10);
  if (lower.endsWith(".skel.bytes")) return lower.slice(0, -11);
  const idx = lower.lastIndexOf(".");
  return idx >= 0 ? lower.slice(0, idx) : lower;
}

export interface SpineSiblingItem {
  name: string;
  relPath: string;
  isDir?: boolean;
  /** Optional exact AssetRef (e.g. from CAS snapshot entries so each sibling uses its own sha256). */
  assetRef?: AssetRef;
}

function makeSiblingRef(base: AssetRef, item: SpineSiblingItem): AssetRef {
  if (item.assetRef) return item.assetRef;
  if (item.relPath === base.relPath) return base;
  // Never reuse another file's CAS sha256! Fall back to workspace-scoped disk locator.
  return {
    workspaceId: base.workspaceId,
    relPath: item.relPath,
    locator: { kind: "disk", absPath: "" },
  };
}

/** Pairs a Spine skeleton/atlas asset with sibling .atlas, .skel/.json, and texture pages in the same folder. */
export function resolveSpineBundleFromSiblings(
  asset: AssetEntry,
  siblings: (ScopedDirEntry | SpineSiblingItem)[],
  streamUrl: (kind: "thumb" | "preview" | "raw", ref: AssetRef) => string,
): SpineBundleSpec | null {
  const files: SpineSiblingItem[] = siblings.filter((s) => !s.isDir);
  const selfName = asset.assetRef.relPath.split("/").pop() ?? asset.assetRef.relPath;
  const targetStem = stemOf(selfName);

  const atlases = files.filter((f) => /\.(atlas|atlas\.txt)$/i.test(f.name));
  const skels = files.filter((f) => /\.(skel|skel\.bytes)$/i.test(f.name));
  const jsons = files.filter((f) => /\.json$/i.test(f.name));

  const pickBest = (list: SpineSiblingItem[]) =>
    list.find((f) => stemOf(f.name) === targetStem) ??
    list.find((f) => stemOf(f.name).startsWith(targetStem) || targetStem.startsWith(stemOf(f.name))) ??
    list[0] ??
    null;

  const atlas = pickBest(atlases);
  if (!atlas) return null;

  const lowerSelf = selfName.toLowerCase();
  let primarySkel: { entry: SpineSiblingItem; format: "binary" | "json" } | null = null;
  let altSkel: { entry: SpineSiblingItem; format: "binary" | "json" } | null = null;

  const bestBin = pickBest(skels);
  const bestJson = pickBest(jsons);

  if (lowerSelf.endsWith(".json")) {
    const selfEntry = files.find((f) => f.relPath === asset.assetRef.relPath) ?? bestJson;
    if (selfEntry) primarySkel = { entry: selfEntry, format: "json" };
    if (bestBin) altSkel = { entry: bestBin, format: "binary" };
  } else if (lowerSelf.endsWith(".skel") || lowerSelf.endsWith(".skel.bytes")) {
    const selfEntry = files.find((f) => f.relPath === asset.assetRef.relPath) ?? bestBin;
    if (selfEntry) primarySkel = { entry: selfEntry, format: "binary" };
    if (bestJson) altSkel = { entry: bestJson, format: "json" };
  } else {
    // Clicked on .atlas / .atlas.txt directly
    if (bestBin) {
      primarySkel = { entry: bestBin, format: "binary" };
      if (bestJson) altSkel = { entry: bestJson, format: "json" };
    } else if (bestJson) {
      primarySkel = { entry: bestJson, format: "json" };
    }
  }

  if (!primarySkel) return null;

  const textureUrls: Record<string, string> = {};
  for (const f of files) {
    if (/\.(png|webp|jpg|jpeg)$/i.test(f.name)) {
      textureUrls[f.name.toLowerCase()] = streamUrl("raw", makeSiblingRef(asset.assetRef, f));
    }
  }

  return {
    skeletonRelPath: primarySkel.entry.relPath,
    skeletonUrl: streamUrl("raw", makeSiblingRef(asset.assetRef, primarySkel.entry)),
    skeletonFormat: primarySkel.format,
    altSkeleton: altSkel
      ? {
          relPath: altSkel.entry.relPath,
          url: streamUrl("raw", makeSiblingRef(asset.assetRef, altSkel.entry)),
          format: altSkel.format,
        }
      : undefined,
    atlasRelPath: atlas.relPath,
    atlasUrl: streamUrl("raw", makeSiblingRef(asset.assetRef, atlas)),
    textureUrls,
  };
}
