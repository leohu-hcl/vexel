import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactJsxRuntime from "react/jsx-runtime";
import * as VexelUiKit from "@vexel/ui-kit";
import * as VexelSdk from "@vexel/sdk";

export interface VexelSharedRuntime {
  react: typeof React;
  reactDom: typeof ReactDOM;
  reactJsxRuntime: typeof ReactJsxRuntime;
  uiKit: typeof VexelUiKit;
  sdk: typeof VexelSdk;
  loadIcons: () => Promise<typeof import("lucide-react")>;
}

declare global {
  interface Window {
    __VEXEL_SHARED__?: VexelSharedRuntime;
  }
}

/**
 * Exposes singleton React + @vexel/ui-kit + @vexel/sdk instances so externally loaded
 * L3 ESM plugins (.vpkg) never bundle duplicate React hooks or divergent visual tokens.
 * Icons stay lazy-loaded so the host cold-start bundle remains ultra-lean.
 */
export function initSharedPluginRuntime(): VexelSharedRuntime {
  if (!window.__VEXEL_SHARED__) {
    window.__VEXEL_SHARED__ = {
      react: React,
      reactDom: ReactDOM,
      reactJsxRuntime: ReactJsxRuntime,
      uiKit: VexelUiKit,
      sdk: VexelSdk,
      loadIcons: () => import("lucide-react"),
    };
  }
  return window.__VEXEL_SHARED__;
}
