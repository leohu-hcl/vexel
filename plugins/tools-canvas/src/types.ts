export type OcrModelVariant = "mobile" | "server";

export interface OcrModelFileStatus {
  name: string;
  role: string;
  path: string;
  exists: boolean;
  sizeBytes: number;
  expectedBytes: number;
}

export interface OcrStatus {
  variant: OcrModelVariant;
  engineKey: string;
  modelsDir: string;
  ready: boolean;
  files: OcrModelFileStatus[];
  missingFiles: string[];
}

export interface OcrTextLine {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
  pxBox: [number, number, number, number];
}

export interface OcrImageResult {
  sha256: string;
  engineKey: string;
  imageWidth: number;
  imageHeight: number;
  tiled: boolean;
  lines: OcrTextLine[];
  durationMs: number;
  createdAt: number;
}
