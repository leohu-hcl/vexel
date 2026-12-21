import type { AssetRef } from "@vexel/sdk";

export interface PixelDiffOutput {
  widthA: number;
  heightA: number;
  widthB: number;
  heightB: number;
  dimensionChanged: boolean;
  totalPixels: number;
  changedPixels: number;
  changedPct: number;
  maxChannelDelta: number;
  /** Virtual ephemeral PNG asset reference streamed via `ctx.host.assetUrl("raw", diffAsset)`. */
  diffAsset: AssetRef;
}
