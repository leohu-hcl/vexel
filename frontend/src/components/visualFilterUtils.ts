export type ColorBucketId =
  | "all"
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "cyan"
  | "blue"
  | "purple"
  | "pink"
  | "neutral";

export type SizeBucketId = "all" | "small" | "medium" | "large";
export type AspectBucketId = "all" | "square" | "landscape" | "portrait";

export const COLOR_BUCKETS: { id: ColorBucketId; label: string; swatch: string }[] = [
  { id: "red", label: "红", swatch: "#ef4444" },
  { id: "orange", label: "橙", swatch: "#f97316" },
  { id: "yellow", label: "黄", swatch: "#eab308" },
  { id: "green", label: "绿", swatch: "#22c55e" },
  { id: "cyan", label: "青", swatch: "#06b6d4" },
  { id: "blue", label: "蓝", swatch: "#3b82f6" },
  { id: "purple", label: "紫", swatch: "#a855f7" },
  { id: "pink", label: "粉", swatch: "#ec4899" },
  { id: "neutral", label: "黑白灰", swatch: "#94a3b8" },
];

function hexToHsl(hex: string): { h: number; s: number; l: number } | null {
  const m = hex.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      case b:
        h = (r - g) / d + 4;
        break;
    }
    h *= 60;
  }
  return { h, s, l };
}

export function classifyHexColorBucket(hex: string): Exclude<ColorBucketId, "all"> | null {
  const hsl = hexToHsl(hex);
  if (!hsl) return null;
  const { h, s, l } = hsl;
  if (s < 0.16 || l < 0.12 || l > 0.92) return "neutral";
  if (h < 18 || h >= 345) return "red";
  if (h < 42) return "orange";
  if (h < 68) return "yellow";
  if (h < 162) return "green";
  if (h < 200) return "cyan";
  if (h < 252) return "blue";
  if (h < 298) return "purple";
  return "pink";
}

export function matchesColorBucket(
  dominantColors: string[] | undefined,
  bucket: ColorBucketId,
): boolean {
  if (bucket === "all") return true;
  if (!dominantColors || dominantColors.length === 0) return false;
  return dominantColors.some((hex) => classifyHexColorBucket(hex) === bucket);
}

export function matchesSizeBucket(
  width: number | undefined,
  height: number | undefined,
  bucket: SizeBucketId,
): boolean {
  if (bucket === "all") return true;
  if (!width || !height) return false;
  const maxSide = Math.max(width, height);
  if (bucket === "small") return maxSide <= 128;
  if (bucket === "medium") return maxSide > 128 && maxSide <= 512;
  return maxSide > 512;
}

export function matchesAspectBucket(
  width: number | undefined,
  height: number | undefined,
  bucket: AspectBucketId,
): boolean {
  if (bucket === "all") return true;
  if (!width || !height) return false;
  const ratio = width / height;
  if (bucket === "square") return Math.abs(ratio - 1) <= 0.1;
  if (bucket === "landscape") return ratio > 1.1;
  return ratio < 0.9;
}
