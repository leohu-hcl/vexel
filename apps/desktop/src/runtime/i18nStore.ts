import { useSyncExternalStore } from "react";
import { create } from "zustand";
import {
  buildFallbackChain,
  detectBrowserLocale,
  normalizePreference,
  parseWireError,
  resolveEffectiveLocale,
  resolveLocalizedText,
  resolveManifestField,
  VexelI18nEngine,
  type LocaleCode,
  type LocalePreference,
  type MessageCatalog,
  type SupportedLocaleInfo,
  type TranslationParams,
} from "@vexel/i18n";
import type { Disposable, LocalizedText, PluginI18n, PluginManifest } from "@vexel/sdk";
import type { UiKitMessages } from "@vexel/ui-kit";
import zhCNMessages from "../locales/zh-CN.json";
import enMessages from "../locales/en.json";
import { buildPluginAssetUrl, hostApi, isTauriEnv } from "./hostApi";

const LOCALE_STORAGE_KEY = "vexel.ui.locale";

function readInitialBrowserPreference(): LocalePreference {
  try {
    return normalizePreference(localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return "system";
  }
}

export const i18nEngine = new VexelI18nEngine(
  readInitialBrowserPreference(),
  detectBrowserLocale(),
);

i18nEngine.registerHostMessages("zh-CN", zhCNMessages as MessageCatalog);
i18nEngine.registerHostMessages("en", enMessages as MessageCatalog);

function syncDocumentLanguage(locale: LocaleCode): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale;
  document.title = i18nEngine.tHost("app.title");
}

syncDocumentLanguage(i18nEngine.getLocale());

export type BuiltinLocaleBundles = Record<string, Record<LocaleCode, MessageCatalog>>;

let builtinLocaleBundles: BuiltinLocaleBundles = {};
const inflightExternalLoads = new Map<string, Promise<void>>();
const failedExternalLoads = new Set<string>();

export function registerBuiltinLocaleBundles(bundles: BuiltinLocaleBundles): void {
  builtinLocaleBundles = bundles;
}

export async function ensurePluginLocaleLoaded(
  manifest: PluginManifest,
  targetLocale: LocaleCode = i18nEngine.getLocale(),
): Promise<void> {
  const pluginId = manifest.id;

  // Tier 0 built-in plugin catalogs bundled via single source of truth
  const builtin = builtinLocaleBundles[pluginId];
  if (builtin) {
    if (!i18nEngine.hasPluginLocale(pluginId, targetLocale)) {
      i18nEngine.registerPluginMessages(pluginId, builtin, manifest.locales?.default ?? "zh-CN");
    }
    return;
  }

  // Tier 1 / Tier 2 external plugins declaring `manifest.locales`
  const spec = manifest.locales;
  if (!spec) return;
  const dir = (spec.dir ?? "locales").replace(/^\/+|\/+$/g, "");
  const supported = Array.isArray(spec.supported) && spec.supported.length > 0 ? spec.supported : null;
  const chain = buildFallbackChain(targetLocale, spec.default ?? "zh-CN");
  const candidates = supported
    ? chain.filter((loc) => supported.includes(loc))
    : chain;

  await Promise.all(
    candidates.map(async (loc) => {
      if (i18nEngine.hasPluginLocale(pluginId, loc)) return;
      const cacheKey = `${pluginId}::${loc}`;
      if (failedExternalLoads.has(cacheKey)) return;
      const existing = inflightExternalLoads.get(cacheKey);
      if (existing) return existing;

      const task = (async () => {
        try {
          if (!isTauriEnv()) return;
          const url = `${buildPluginAssetUrl(pluginId, `${dir}/${loc}.json`)}?t=${Date.now()}`;
          const res = await fetch(url);
          if (!res.ok) {
            failedExternalLoads.add(cacheKey);
            return;
          }
          const json = (await res.json()) as MessageCatalog;
          i18nEngine.registerPluginMessages(
            pluginId,
            { [loc]: json },
            spec.default ?? "zh-CN",
          );
        } catch {
          failedExternalLoads.add(cacheKey);
        } finally {
          inflightExternalLoads.delete(cacheKey);
        }
      })();

      inflightExternalLoads.set(cacheKey, task);
      return task;
    }),
  );
}

export function clearExternalLocaleCacheForPlugin(pluginId: string): void {
  const prefix = `${pluginId}::`;
  for (const key of [...failedExternalLoads]) {
    if (key.startsWith(prefix)) failedExternalLoads.delete(key);
  }
}

export function formatHostError(err: unknown): string {
  const parsed = parseWireError(err);
  if (parsed) {
    const key = `errors.${parsed.code}`;
    const translated = i18nEngine.tHost(
      key,
      parsed.params as TranslationParams,
      parsed.message,
    );
    if (translated !== key) return translated;
    return parsed.message;
  }
  return err instanceof Error ? err.message : String(err ?? "");
}

export function resolveManifestText(
  manifest: PluginManifest,
  fieldPath: "name" | "description" | string,
  fallbackValue: string,
  locale: LocaleCode = i18nEngine.getLocale(),
): string {
  return resolveManifestField(manifest, fieldPath, locale, fallbackValue);
}

export function getUiKitMessagesForLocale(): UiKitMessages {
  const t = i18nEngine.tHost;
  return {
    confirm: t("uiKit.confirm"),
    cancel: t("uiKit.cancel"),
    installExternalPlugin: t("uiKit.installExternalPlugin"),
    permissionNotice: t("uiKit.permissionNotice"),
    trustAndEnablePlugin: t("uiKit.trustAndEnablePlugin"),
    riskLow: t("uiKit.riskLow"),
    riskScoped: t("uiKit.riskScoped"),
    riskHigh: t("uiKit.riskHigh"),
  };
}

export function createPluginI18n(
  pluginId: string,
  subscriptions: Disposable[],
): PluginI18n {
  const translate = (
    key: string,
    params?: TranslationParams,
    fallback?: string,
  ): string => i18nEngine.tPlugin(pluginId, key, params, fallback);

  const subscribeExternal = (cb: () => void) => {
    const sub = i18nEngine.subscribe(cb);
    return () => sub.dispose();
  };

  return {
    get locale() {
      return i18nEngine.getLocale();
    },
    t: translate,
    bind: (key, params, fallback) => () => translate(key, params, fallback),
    registerMessages: (bundles, defaultLocale) => {
      const disp = i18nEngine.registerPluginMessages(pluginId, bundles, defaultLocale);
      subscriptions.push(disp);
      return disp;
    },
    useTranslation: () => {
      useSyncExternalStore(subscribeExternal, i18nEngine.getSnapshot, i18nEngine.getSnapshot);
      return {
        locale: i18nEngine.getLocale(),
        t: translate,
        formatDate: i18nEngine.formatDate,
        formatNumber: i18nEngine.formatNumber,
        compareText: i18nEngine.compareText,
      };
    },
  };
}

interface LocaleStoreState {
  preference: LocalePreference;
  effectiveLocale: LocaleCode;
  envOverride: string | null;
  initialized: boolean;
  initLocale: () => Promise<void>;
  setLocalePreference: (
    preference: LocalePreference,
    activeManifests?: PluginManifest[],
  ) => Promise<void>;
}

let localeEventSub: Disposable | null = null;

export const useLocaleStore = create<LocaleStoreState>((set) => ({
  preference: i18nEngine.getPreference(),
  effectiveLocale: i18nEngine.getLocale(),
  envOverride: null,
  initialized: false,

  initLocale: async () => {
    const systemHint = detectBrowserLocale();
    try {
      const info = await hostApi.getLocale(systemHint);
      i18nEngine.setLocaleState(info.preference, info.effectiveLocale);
      syncDocumentLanguage(info.effectiveLocale);
      set({
        preference: info.preference,
        effectiveLocale: info.effectiveLocale,
        envOverride: info.envOverride ?? null,
        initialized: true,
      });
    } catch {
      const pref = i18nEngine.getPreference();
      const eff = resolveEffectiveLocale(pref, systemHint);
      i18nEngine.setLocaleState(pref, eff);
      syncDocumentLanguage(eff);
      set({
        preference: pref,
        effectiveLocale: eff,
        envOverride: null,
        initialized: true,
      });
    }

    if (!localeEventSub && isTauriEnv()) {
      localeEventSub = hostApi.onEvent<{ preference?: string; effectiveLocale?: string }>(
        "vexel:locale-changed",
        (ev) => {
          if (!ev?.effectiveLocale) return;
          const pref = normalizePreference(ev.preference ?? ev.effectiveLocale);
          i18nEngine.setLocaleState(pref, ev.effectiveLocale);
          syncDocumentLanguage(ev.effectiveLocale);
          set({
            preference: pref,
            effectiveLocale: ev.effectiveLocale,
          });
        },
      );
    }
  },

  setLocalePreference: async (preference, activeManifests = []) => {
    const systemHint = detectBrowserLocale();
    const normPref = normalizePreference(preference);
    const optimisticEffective = resolveEffectiveLocale(normPref, systemHint);

    i18nEngine.setLocaleState(normPref, optimisticEffective);
    syncDocumentLanguage(optimisticEffective);
    set({
      preference: normPref,
      effectiveLocale: optimisticEffective,
    });

    const info = await hostApi.setLocale(normPref, systemHint);
    i18nEngine.setLocaleState(info.preference, info.effectiveLocale);
    syncDocumentLanguage(info.effectiveLocale);
    set({
      preference: info.preference,
      effectiveLocale: info.effectiveLocale,
      envOverride: info.envOverride ?? null,
    });

    if (activeManifests.length > 0) {
      await Promise.all(
        activeManifests.map((m) => ensurePluginLocaleLoaded(m, info.effectiveLocale)),
      );
    }
  },
}));

const subscribeHostI18n = (cb: () => void) => {
  const sub = i18nEngine.subscribe(cb);
  return () => sub.dispose();
};

export function useHostI18n(): {
  locale: LocaleCode;
  preference: LocalePreference;
  envOverride: string | null;
  supportedLocales: SupportedLocaleInfo[];
  t: (key: string, params?: TranslationParams, fallback?: string) => string;
  formatDate: (input: Date | number | string, options?: Intl.DateTimeFormatOptions) => string;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  compareText: (a: string, b: string) => number;
  formatError: (err: unknown) => string;
  resolveText: (value: LocalizedText | undefined | null) => string;
  resolveManifest: (manifest: PluginManifest, field: string, fallback: string) => string;
  uiKitMessages: UiKitMessages;
} {
  useSyncExternalStore(subscribeHostI18n, i18nEngine.getSnapshot, i18nEngine.getSnapshot);
  const envOverride = useLocaleStore((s) => s.envOverride);
  const locale = i18nEngine.getLocale();
  return {
    locale,
    preference: i18nEngine.getPreference(),
    envOverride,
    supportedLocales: i18nEngine.getSupportedLocales(),
    t: i18nEngine.tHost,
    formatDate: i18nEngine.formatDate,
    formatNumber: i18nEngine.formatNumber,
    compareText: i18nEngine.compareText,
    formatError: formatHostError,
    resolveText: resolveLocalizedText,
    resolveManifest: (manifest, field, fallback) =>
      resolveManifestText(manifest, field, fallback, locale),
    uiKitMessages: getUiKitMessagesForLocale(),
  };
}

export function useExternalSharedLocale(): LocaleCode {
  useSyncExternalStore(subscribeHostI18n, i18nEngine.getSnapshot, i18nEngine.getSnapshot);
  return i18nEngine.getLocale();
}
