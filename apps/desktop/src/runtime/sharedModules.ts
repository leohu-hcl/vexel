import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactJsxRuntime from "react/jsx-runtime";
import * as VexelUiKit from "@vexel/ui-kit";
import * as VexelSdk from "@vexel/sdk";
import { resolveLocalizedText } from "@vexel/i18n";
import { i18nEngine, useExternalSharedLocale } from "./i18nStore";

export interface VexelSharedI18n {
  getLocale: () => string;
  getPreference: () => string;
  listSupported: typeof i18nEngine.getSupportedLocales;
  subscribe: (listener: (locale: string) => void) => { dispose(): void };
  useLocale: () => string;
  resolveText: typeof resolveLocalizedText;
  formatDate: typeof i18nEngine.formatDate;
  formatNumber: typeof i18nEngine.formatNumber;
  compareText: typeof i18nEngine.compareText;
}

export interface VexelSharedRuntime {
  react: typeof React;
  reactDom: typeof ReactDOM;
  reactJsxRuntime: typeof ReactJsxRuntime;
  uiKit: typeof VexelUiKit;
  sdk: typeof VexelSdk;
  i18n: VexelSharedI18n;
  loadIcons: () => Promise<typeof import("lucide-react")>;
}

declare global {
  interface Window {
    __VEXEL_SHARED__?: VexelSharedRuntime;
  }
}

/**
 * Exposes singleton React + @vexel/ui-kit + @vexel/sdk + host i18n instances so externally loaded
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
      i18n: {
        getLocale: () => i18nEngine.getLocale(),
        getPreference: () => i18nEngine.getPreference(),
        listSupported: () => i18nEngine.getSupportedLocales(),
        subscribe: (listener) => {
          let prev = i18nEngine.getLocale();
          return i18nEngine.subscribe(() => {
            const next = i18nEngine.getLocale();
            if (next !== prev) {
              prev = next;
              listener(next);
            }
          });
        },
        useLocale: useExternalSharedLocale,
        resolveText: resolveLocalizedText,
        formatDate: i18nEngine.formatDate,
        formatNumber: i18nEngine.formatNumber,
        compareText: i18nEngine.compareText,
      },
      loadIcons: () => import("lucide-react"),
    };
  }
  return window.__VEXEL_SHARED__;
}
