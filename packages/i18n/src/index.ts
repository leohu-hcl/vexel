export type LocaleCode = string;
export type LocalePreference = "system" | LocaleCode;
export type TranslationParams = Record<string, string | number | boolean | null | undefined>;
export type MessageCatalog = Record<string, unknown>;
export type LocalizedText = string | (() => string);

export interface SupportedLocaleInfo {
  code: LocaleCode;
  nativeName: string;
}

export interface DisposableHandle {
  dispose(): void;
}

export interface StructuredWireError {
  code: string;
  params: Record<string, unknown>;
  message: string;
}

export const WIRE_ERROR_PREFIX = "VEXEL_ERR::";

export const DEFAULT_SOURCE_LOCALE: LocaleCode = "zh-CN";
export const SECONDARY_FALLBACK_LOCALE: LocaleCode = "en";

export const SUPPORTED_LOCALES: readonly SupportedLocaleInfo[] = [
  { code: "zh-CN", nativeName: "简体中文" },
  { code: "en", nativeName: "English" },
] as const;

export function normalizeLocaleTag(raw?: string | null): LocaleCode | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.replace(/_/g, "-").toLowerCase();
  if (lower === "system" || lower === "auto") return "system";
  if (
    lower === "zh" ||
    lower === "zh-cn" ||
    lower === "zh-hans" ||
    lower === "zh-hans-cn" ||
    lower === "zh-sg"
  ) {
    return "zh-CN";
  }
  if (lower === "en" || lower.startsWith("en-")) {
    return "en";
  }
  const parts = trimmed
    .replace(/_/g, "-")
    .split("-")
    .filter(Boolean)
    .map((seg, i) => {
      if (i === 0) return seg.toLowerCase();
      if (seg.length === 2) return seg.toUpperCase();
      if (seg.length === 4) return seg[0].toUpperCase() + seg.slice(1).toLowerCase();
      return seg.toLowerCase();
    });
  return parts.length > 0 ? parts.join("-") : null;
}

export function normalizePreference(raw?: string | null): LocalePreference {
  const norm = normalizeLocaleTag(raw);
  if (!norm || norm === "system") return "system";
  return norm;
}

export function detectBrowserLocale(): LocaleCode {
  if (typeof navigator !== "undefined") {
    const candidates = [
      ...(Array.isArray(navigator.languages) ? navigator.languages : []),
      navigator.language,
    ];
    for (const cand of candidates) {
      const norm = normalizeLocaleTag(cand);
      if (norm && norm !== "system") return norm;
    }
  }
  return DEFAULT_SOURCE_LOCALE;
}

export function resolveEffectiveLocale(
  preference: LocalePreference,
  systemHint?: string | null,
): LocaleCode {
  const normPref = normalizePreference(preference);
  const candidate =
    normPref === "system"
      ? normalizeLocaleTag(systemHint) ?? detectBrowserLocale()
      : normPref;
  const lower = candidate.toLowerCase();
  if (lower === "zh" || lower.startsWith("zh-")) return "zh-CN";
  if (lower === "en" || lower.startsWith("en-")) return "en";
  return SECONDARY_FALLBACK_LOCALE;
}

/**
 * Builds deterministic lookup fallback chain:
 * `effectiveLocale -> same-language base -> en -> defaultLocale -> zh-CN`.
 */
export function buildFallbackChain(
  effectiveLocale: LocaleCode,
  defaultLocale?: LocaleCode,
): LocaleCode[] {
  const seen = new Set<string>();
  const chain: LocaleCode[] = [];
  const push = (code?: string | null) => {
    if (!code || code === "system") return;
    if (!seen.has(code)) {
      seen.add(code);
      chain.push(code);
    }
  };
  push(effectiveLocale);
  const dash = effectiveLocale.indexOf("-");
  if (dash > 0) {
    const base = effectiveLocale.slice(0, dash).toLowerCase();
    if (base === "zh") push("zh-CN");
    else push(base);
  }
  push(SECONDARY_FALLBACK_LOCALE);
  push(defaultLocale);
  push(DEFAULT_SOURCE_LOCALE);
  return chain;
}

export function flattenMessages(
  catalog: MessageCatalog,
  prefix = "",
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [k, v] of Object.entries(catalog)) {
    if (prefix === "" && k === "$manifest") continue;
    const next = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") {
      out[next] = v;
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenMessages(v as MessageCatalog, next, out);
    }
  }
  return out;
}

export function extractManifestL10n(catalog: MessageCatalog): Record<string, string> {
  const section = catalog.$manifest;
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    return {};
  }
  const out: Record<string, string> = {};
  const walk = (obj: Record<string, unknown>, prefix: string) => {
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string") {
        out[next] = v;
      } else if (v && typeof v === "object" && !Array.isArray(v)) {
        walk(v as Record<string, unknown>, next);
      }
    }
  };
  walk(section as Record<string, unknown>, "");
  return out;
}

export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (match, key: string) => {
    const val = params[key];
    if (val === undefined || val === null) return match;
    return String(val);
  });
}

const pluralRulesCache = new Map<string, Intl.PluralRules>();

function getPluralRules(locale: LocaleCode): Intl.PluralRules | null {
  if (typeof Intl === "undefined" || typeof Intl.PluralRules !== "function") {
    return null;
  }
  let rules = pluralRulesCache.get(locale);
  if (!rules) {
    try {
      rules = new Intl.PluralRules(locale);
      pluralRulesCache.set(locale, rules);
    } catch {
      return null;
    }
  }
  return rules;
}

function lookupTemplate(
  dict: Record<string, string> | undefined,
  key: string,
  locale: LocaleCode,
  params?: TranslationParams,
): string | undefined {
  if (!dict) return undefined;
  const countVal = params?.count;
  if (typeof countVal === "number" && Number.isFinite(countVal)) {
    const rules = getPluralRules(locale);
    if (rules) {
      const category = rules.select(countVal);
      const pluralKey = `${key}_${category}`;
      if (pluralKey in dict) return dict[pluralKey];
    }
    if (countVal === 1 && `${key}_one` in dict) return dict[`${key}_one`];
    if (`${key}_other` in dict) return dict[`${key}_other`];
  }
  return dict[key];
}

export function resolveLocalizedText(value: LocalizedText | undefined | null): string {
  if (value === undefined || value === null) return "";
  return typeof value === "function" ? value() : value;
}

export function resolveManifestField(
  manifest: {
    locales?: { default?: string } | null;
    manifestL10n?: Record<string, Record<string, string>>;
  },
  fieldPath: string,
  locale: LocaleCode,
  fallbackValue: string,
): string {
  const l10n = manifest.manifestL10n;
  if (!l10n) return fallbackValue;
  const chain = buildFallbackChain(locale, manifest.locales?.default);
  for (const loc of chain) {
    const hit = l10n[loc]?.[fieldPath];
    if (typeof hit === "string" && hit.length > 0) {
      return hit;
    }
  }
  return fallbackValue;
}

export function parseWireError(err: unknown): StructuredWireError | null {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
  const idx = raw.indexOf(WIRE_ERROR_PREFIX);
  if (idx < 0) return null;
  const jsonPart = raw.slice(idx + WIRE_ERROR_PREFIX.length).trim();
  try {
    const parsed = JSON.parse(jsonPart) as Partial<StructuredWireError>;
    if (typeof parsed.code === "string" && parsed.code.length > 0) {
      return {
        code: parsed.code,
        params:
          parsed.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)
            ? (parsed.params as Record<string, unknown>)
            : {},
        message: typeof parsed.message === "string" ? parsed.message : raw,
      };
    }
  } catch {
    // ignore malformed structured error
  }
  return null;
}

export class VexelI18nEngine {
  private preference: LocalePreference = "system";
  private locale: LocaleCode = DEFAULT_SOURCE_LOCALE;
  private version = 0;
  private hostCatalogs = new Map<LocaleCode, Record<string, string>>();
  private pluginCatalogs = new Map<string, Map<LocaleCode, Record<string, string>>>();
  private pluginDefaultLocales = new Map<string, LocaleCode>();
  private listeners = new Set<() => void>();
  private collators = new Map<LocaleCode, Intl.Collator>();

  constructor(initialPreference: LocalePreference = "system", systemHint?: string | null) {
    this.preference = normalizePreference(initialPreference);
    this.locale = resolveEffectiveLocale(this.preference, systemHint);
  }

  getLocale(): LocaleCode {
    return this.locale;
  }

  getPreference(): LocalePreference {
    return this.preference;
  }

  getSupportedLocales(): SupportedLocaleInfo[] {
    return SUPPORTED_LOCALES.map((item) => ({ ...item }));
  }

  /** Monotonic snapshot token for React `useSyncExternalStore`. */
  getSnapshot = (): string => `${this.locale}:${this.version}`;

  setLocaleState(preference: LocalePreference, effectiveLocale: LocaleCode): void {
    const nextPref = normalizePreference(preference);
    const nextLocale = resolveEffectiveLocale(effectiveLocale);
    if (this.preference === nextPref && this.locale === nextLocale) return;
    this.preference = nextPref;
    this.locale = nextLocale;
    this.bump();
  }

  registerHostMessages(locale: LocaleCode, catalog: MessageCatalog): void {
    const norm = normalizeLocaleTag(locale) ?? locale;
    const prev = this.hostCatalogs.get(norm) ?? {};
    this.hostCatalogs.set(norm, { ...prev, ...flattenMessages(catalog) });
    this.bump();
  }

  registerPluginMessages(
    pluginId: string,
    bundles: Record<LocaleCode, MessageCatalog>,
    defaultLocale?: LocaleCode,
  ): DisposableHandle {
    let byLocale = this.pluginCatalogs.get(pluginId);
    if (!byLocale) {
      byLocale = new Map();
      this.pluginCatalogs.set(pluginId, byLocale);
    }
    if (defaultLocale) {
      const normDef = normalizeLocaleTag(defaultLocale) ?? defaultLocale;
      this.pluginDefaultLocales.set(pluginId, normDef);
    }
    const addedKeysByLocale = new Map<LocaleCode, string[]>();
    for (const [loc, catalog] of Object.entries(bundles)) {
      const norm = normalizeLocaleTag(loc) ?? loc;
      const flat = flattenMessages(catalog);
      const prev = byLocale.get(norm) ?? {};
      byLocale.set(norm, { ...prev, ...flat });
      addedKeysByLocale.set(norm, Object.keys(flat));
    }
    this.bump();
    return {
      dispose: () => {
        const cur = this.pluginCatalogs.get(pluginId);
        if (!cur) return;
        for (const [loc, keys] of addedKeysByLocale.entries()) {
          const bucket = cur.get(loc);
          if (!bucket) continue;
          for (const k of keys) delete bucket[k];
          if (Object.keys(bucket).length === 0) cur.delete(loc);
        }
        if (cur.size === 0) {
          this.pluginCatalogs.delete(pluginId);
        }
        this.bump();
      },
    };
  }

  hasPluginLocale(pluginId: string, locale: LocaleCode): boolean {
    const norm = normalizeLocaleTag(locale) ?? locale;
    return Boolean(this.pluginCatalogs.get(pluginId)?.has(norm));
  }

  disposePlugin(pluginId: string): void {
    const existed = this.pluginCatalogs.delete(pluginId);
    this.pluginDefaultLocales.delete(pluginId);
    if (existed) this.bump();
  }

  tHost = (key: string, params?: TranslationParams, fallback?: string): string => {
    const chain = buildFallbackChain(this.locale, DEFAULT_SOURCE_LOCALE);
    for (const loc of chain) {
      const tpl = lookupTemplate(this.hostCatalogs.get(loc), key, loc, params);
      if (tpl !== undefined) {
        return interpolate(tpl, params);
      }
    }
    return interpolate(fallback ?? key, params);
  };

  tPlugin(
    pluginId: string,
    key: string,
    params?: TranslationParams,
    fallback?: string,
  ): string {
    const byLocale = this.pluginCatalogs.get(pluginId);
    const defaultLoc = this.pluginDefaultLocales.get(pluginId);
    const chain = buildFallbackChain(this.locale, defaultLoc);
    if (byLocale) {
      for (const loc of chain) {
        const tpl = lookupTemplate(byLocale.get(loc), key, loc, params);
        if (tpl !== undefined) {
          return interpolate(tpl, params);
        }
      }
    }
    return interpolate(fallback ?? key, params);
  }

  formatDate = (
    input: Date | number | string,
    options?: Intl.DateTimeFormatOptions,
  ): string => {
    const date = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(date.getTime())) return typeof input === "string" ? input : "";
    try {
      return new Intl.DateTimeFormat(this.locale, options).format(date);
    } catch {
      return date.toISOString();
    }
  };

  formatNumber = (value: number, options?: Intl.NumberFormatOptions): string => {
    if (!Number.isFinite(value)) return String(value);
    try {
      return new Intl.NumberFormat(this.locale, options).format(value);
    } catch {
      return String(value);
    }
  };

  compareText = (a: string, b: string): number => {
    let collator = this.collators.get(this.locale);
    if (!collator && typeof Intl !== "undefined" && typeof Intl.Collator === "function") {
      try {
        collator = new Intl.Collator(this.locale, { numeric: true, sensitivity: "base" });
        this.collators.set(this.locale, collator);
      } catch {
        collator = undefined;
      }
    }
    return collator ? collator.compare(a, b) : a.localeCompare(b, this.locale);
  };

  subscribe = (listener: () => void): DisposableHandle => {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };

  private bump(): void {
    this.version += 1;
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // isolate subscriber errors
      }
    }
  }
}
