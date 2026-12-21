import type { AssetRef } from "@vexel/sdk";

export interface PsdLayerInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  visible: boolean;
  selfVisible?: boolean;
  opacity: number;
  blendMode?: string;
  groupPath?: string[];
  clippingMask?: boolean;
}

export interface PsdInspectResult {
  width: number;
  height: number;
  version: number;
  channels: number;
  depth: number;
  colorMode: string;
  hasAlpha: boolean;
  fileSizeBytes: number;
  layerCount: number;
  layers: PsdLayerInfo[];
  previewSource: "composite" | "embedded_thumb" | "none" | string;
  layersParsed?: boolean;
  canToggleLayers?: boolean;
  layersTruncated?: boolean;
}

export interface PsdRenderLayersResult {
  width: number;
  height: number;
  renderedLayerCount: number;
  durationMs: number;
  /** Virtual ephemeral PNG asset reference streamed via `ctx.host.assetUrl("raw", renderedAsset)`. */
  renderedAsset: AssetRef;
}
