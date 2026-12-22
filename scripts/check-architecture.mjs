#!/usr/bin/env node
/**
 * Vexel Architecture Guard (CI Gate)
 *
 * Enforces L0-L4 layering, plugin isolation, manifest single-source-of-truth,
 * and host-shell purity across both Rust crates and TypeScript workspaces.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = path.resolve(import.meta.dirname, "..");
const violations = [];
const checks = [];

function fail(category, message) {
  violations.push(`[${category}] ${message}`);
}

function pass(message) {
  checks.push(message);
}

function walkFiles(dir, exts) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "target") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      results.push(full);
    }
  }
  return results;
}

function rel(p) {
  return path.relative(ROOT, p).replace(/\\/g, "/");
}

// ============================================================================
// 1. Rust Cargo Dependency DAG Gate (via `cargo metadata`)
// ============================================================================
function checkRustDag() {
  const cargoBin = process.platform === "win32" && fs.existsSync("C:\\Users\\Administrator\\.cargo\\bin\\cargo.exe")
    ? "C:\\Users\\Administrator\\.cargo\\bin\\cargo.exe"
    : "cargo";

  let raw;
  try {
    raw = execFileSync(cargoBin, ["metadata", "--no-deps", "--format-version", "1"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    fail("rust-dag", `failed to execute cargo metadata: ${err.message}`);
    return;
  }

  const meta = JSON.parse(raw);
  const workspaceNames = new Set(meta.packages.map((p) => p.name));

  const L0 = new Set(["vexel-kernel"]);
  const L1 = new Set(["vexel-media-core", "vexel-primitives", "vexel-rpc-bridge"]);
  const L2 = new Set(["vexel-runtime"]);
  const HOSTS = new Set(["vexel-desktop", "vexel-cli"]);

  for (const pkg of meta.packages) {
    const internalDeps = pkg.dependencies
      .filter((d) => workspaceNames.has(d.name) && (d.kind === null || d.kind === "normal"))
      .map((d) => d.name);

    if (L0.has(pkg.name)) {
      if (internalDeps.length > 0) {
        fail("rust-dag", `L0 crate '${pkg.name}' must have zero internal deps, found: ${internalDeps.join(", ")}`);
      }
    } else if (L1.has(pkg.name)) {
      const illegal = internalDeps.filter((d) => !L0.has(d) && !L1.has(d));
      if (illegal.length > 0) {
        fail("rust-dag", `L1 crate '${pkg.name}' must only depend on L0/L1, found: ${illegal.join(", ")}`);
      }
    } else if (pkg.name.startsWith("vexel-plugin-")) {
      const illegal = internalDeps.filter(
        (d) => d.startsWith("vexel-plugin-") || L2.has(d) || HOSTS.has(d),
      );
      if (illegal.length > 0) {
        fail(
          "rust-dag",
          `Plugin crate '${pkg.name}' has forbidden horizontal/upward deps: ${illegal.join(", ")}`,
        );
      }
    } else if (HOSTS.has(pkg.name)) {
      const illegal = internalDeps.filter((d) => d.startsWith("vexel-plugin-"));
      if (illegal.length > 0) {
        fail(
          "rust-dag",
          `Host adapter '${pkg.name}' must not depend directly on plugin crates (route via vexel-runtime), found: ${illegal.join(", ")}`,
        );
      }
    }
  }

  pass(`Rust Cargo DAG verified across ${meta.packages.length} workspace crates (0 horizontal plugin deps, 0 direct host->plugin deps)`);
}

// ============================================================================
// 2. Built-in Manifest Single Source of Truth & Schema Gate
// ============================================================================
function checkManifests() {
  const pluginsDir = path.join(ROOT, "plugins");
  const dirs = fs
    .readdirSync(pluginsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const seenIds = new Set();
  const manifestPaths = [];

  for (const dir of dirs) {
    const manifestFile = path.join(pluginsDir, dir, "manifest.json");
    if (!fs.existsSync(manifestFile)) {
      fail("manifest", `plugins/${dir} is missing manifest.json`);
      continue;
    }
    manifestPaths.push(`plugins/${dir}/manifest.json`);

    let data;
    try {
      data = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    } catch (err) {
      fail("manifest", `invalid JSON in plugins/${dir}/manifest.json: ${err.message}`);
      continue;
    }

    for (const key of ["id", "name", "version", "apiVersion", "tier", "capabilities"]) {
      if (!(key in data)) {
        fail("manifest", `plugins/${dir}/manifest.json missing required field '${key}'`);
      }
    }
    if (data.apiVersion !== "1.0") {
      fail("manifest", `plugins/${dir}/manifest.json apiVersion must be "1.0", got "${data.apiVersion}"`);
    }
    if (data.tier !== "built_in") {
      fail("manifest", `plugins/${dir}/manifest.json tier must be "built_in", got "${data.tier}"`);
    }
    if (!Array.isArray(data.capabilities)) {
      fail("manifest", `plugins/${dir}/manifest.json capabilities must be an array`);
    }
    if (!Array.isArray(data.activationEvents) || data.activationEvents.length === 0) {
      fail("manifest", `plugins/${dir}/manifest.json activationEvents must be a non-empty array`);
    }
    if (seenIds.has(data.id)) {
      fail("manifest", `duplicate built-in plugin id '${data.id}'`);
    }
    seenIds.add(data.id);
  }

  // Verify Rust vexel-runtime embeds every built-in manifest.json
  const runtimeLib = fs.readFileSync(path.join(ROOT, "crates/vexel-runtime/src/lib.rs"), "utf8");
  for (const mp of manifestPaths) {
    if (!runtimeLib.includes(`"${mp}"`)) {
      fail("manifest", `crates/vexel-runtime/src/lib.rs does not embed '${mp}'`);
    }
  }

  // Verify desktop builtins imports every manifest.json
  const desktopBuiltins = fs.readFileSync(
    path.join(ROOT, "apps/desktop/src/builtins/m1Plugins.tsx"),
    "utf8",
  );
  for (const id of seenIds) {
    if (!desktopBuiltins.includes(`"${id}"`)) {
      fail("manifest", `apps/desktop/src/builtins/m1Plugins.tsx missing loader entry for '${id}'`);
    }
  }

  pass(`Manifest single source of truth verified for ${seenIds.size} built-in plugins`);
}

// ============================================================================
// 3. Desktop Host Shell Purity Gate
// ============================================================================
function checkDesktopHostPurity() {
  const desktopSrc = path.join(ROOT, "apps/desktop/src");
  const files = walkFiles(desktopSrc, [".ts", ".tsx"]);

  const forbiddenDomainImports = [/@vexel\/contracts/, /@vexel\/plugin-/];
  const forbiddenShellPatterns = [
    { re: /\bcasHealth\b/, desc: "CAS domain field 'casHealth'" },
    { re: /["']cas-snapshots["']/, desc: "CAS contributor tag 'cas-snapshots'" },
    { re: /\bhost_verify_cas\b|\bhost_gc_cas\b|\bhost_clear_large_cache\b/, desc: "domain-specific Tauri CAS command" },
    { re: /sourceKind\s*===\s*["'](adhoc|nas|local)["']/, desc: "hardcoded workspace sourceKind check" },
    { re: /versionProvider\s*===\s*["']snapshot["']/, desc: "hardcoded versionProvider === 'snapshot'" },
    { re: /["'](image-diff|workflow-review|workflow-agent|nas-sync|versioning)["']/, desc: "hardcoded plugin view id" },
  ];

  for (const file of files) {
    const r = rel(file);
    const content = fs.readFileSync(file, "utf8");

    if (r === "apps/desktop/src/builtins/m1Plugins.tsx") {
      continue;
    }

    for (const pat of forbiddenDomainImports) {
      if (pat.test(content)) {
        fail("host-purity", `${r} must not import domain package matching ${pat}`);
      }
    }

    // hostApi.ts keeps browser-only mock dispatch simulator below `dispatch<T>`
    const checkContent =
      r === "apps/desktop/src/runtime/hostApi.ts"
        ? content.split("async dispatch<T = unknown>")[0]
        : content;

    for (const { re, desc } of forbiddenShellPatterns) {
      if (re.test(checkContent)) {
        fail("host-purity", `${r} contains forbidden host coupling: ${desc}`);
      }
    }
  }

  pass(`Desktop host shell purity verified across ${files.length} files (0 domain imports, 0 hardcoded view/source ids)`);
}

// ============================================================================
// 4. Frontend Plugin Isolation Gate
// ============================================================================
function checkFrontendPluginIsolation() {
  const pluginsDir = path.join(ROOT, "plugins");
  const files = walkFiles(pluginsDir, [".ts", ".tsx"]);

  for (const file of files) {
    const r = rel(file);
    const content = fs.readFileSync(file, "utf8");

    if (/from\s+["']@vexel\/plugin-/.test(content)) {
      fail("plugin-isolation", `${r} imports another @vexel/plugin-* directly`);
    }
    if (/window\.dispatchEvent\s*\(\s*new\s+CustomEvent\s*\(\s*["']vexel:/.test(content)) {
      fail("plugin-isolation", `${r} dispatches raw window CustomEvent; use ctx.host.events instead`);
    }
    if (/contributions\.hasView\s*\(/.test(content)) {
      fail("plugin-isolation", `${r} probes sibling plugin via contributions.hasView(); use ctx.host.intents.canHandle() or hasRole()`);
    }
    if (/\.call\s*(?:<[^>]+>)?\s*\(\s*["']review["']\s*,\s*["']set["']/.test(content) && !r.startsWith("plugins/workflow-review/")) {
      fail("plugin-isolation", `${r} directly mutates review namespace from outside workflow-review; use intent 'review.applyVerdict'`);
    }
  }

  pass(`Frontend plugin isolation verified across ${files.length} plugin source files`);
}

// ============================================================================
// 5. SDK Purity Gate
// ============================================================================
function checkSdkPurity() {
  const sdkDir = path.join(ROOT, "packages/plugin-sdk/src");
  const files = walkFiles(sdkDir, [".ts", ".tsx"]);
  const forbiddenSdkTypes = [
    /\bCasStorageHealth\b/,
    /\bReviewStatus\b/,
    /\bAgentVerdict\b/,
    /\bNasWorkspaceSettings\b/,
    /\bPsdInfo\b/,
  ];

  for (const file of files) {
    const r = rel(file);
    const content = fs.readFileSync(file, "utf8");
    for (const re of forbiddenSdkTypes) {
      if (re.test(content)) {
        fail("sdk-purity", `${r} leaks domain type matching ${re}; move it to @vexel/contracts or plugin types.ts`);
      }
    }
  }

  pass(`SDK purity verified across ${files.length} file(s) (zero domain DTO leakage)`);
}

// ============================================================================
// 6. i18n Catalog Integrity & Placeholder Parity Gate
// ============================================================================
function flattenLocaleObj(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") {
      out[next] = v;
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenLocaleObj(v, next, out);
    }
  }
  return out;
}

function extractPlaceholders(str) {
  const found = new Set();
  for (const m of str.matchAll(/\{([a-zA-Z0-9_.-]+)\}/g)) {
    found.add(m[1]);
  }
  return [...found].sort();
}

const PLURAL_SUFFIX_RE = /_(zero|one|two|few|many|other)$/;

function checkLocaleBundleSet(label, dirPath, baseLocale, supportedLocales) {
  const basePath = path.join(dirPath, `${baseLocale}.json`);
  if (!fs.existsSync(basePath)) {
    fail("i18n", `${label} missing base locale file '${rel(basePath)}'`);
    return 0;
  }

  let baseFlat;
  try {
    baseFlat = flattenLocaleObj(JSON.parse(fs.readFileSync(basePath, "utf8")));
  } catch (err) {
    fail("i18n", `invalid JSON in ${rel(basePath)}: ${err.message}`);
    return 0;
  }

  let checkedFiles = 1;
  for (const loc of supportedLocales) {
    if (loc === baseLocale) continue;
    const locPath = path.join(dirPath, `${loc}.json`);
    if (!fs.existsSync(locPath)) {
      fail("i18n", `${label} declares locale '${loc}' but missing '${rel(locPath)}'`);
      continue;
    }
    let flat;
    try {
      flat = flattenLocaleObj(JSON.parse(fs.readFileSync(locPath, "utf8")));
    } catch (err) {
      fail("i18n", `invalid JSON in ${rel(locPath)}: ${err.message}`);
      continue;
    }
    checkedFiles += 1;

    for (const [key, baseVal] of Object.entries(baseFlat)) {
      if (!(key in flat)) {
        fail("i18n", `${rel(locPath)} is missing translation key '${key}'`);
        continue;
      }
      const baseParams = extractPlaceholders(baseVal);
      const locParams = extractPlaceholders(flat[key]);
      if (baseParams.join(",") !== locParams.join(",")) {
        fail(
          "i18n",
          `${rel(locPath)} key '${key}' placeholder mismatch: expected {${baseParams.join(", ")}}, got {${locParams.join(", ")}}`,
        );
      }
    }

    for (const key of Object.keys(flat)) {
      if (key in baseFlat) continue;
      // Allow language-specific plural variants (e.g. `foo_one` / `foo_other`) when base key `foo` exists
      const stem = key.replace(PLURAL_SUFFIX_RE, "");
      if (stem !== key && stem in baseFlat) {
        const baseParams = extractPlaceholders(baseFlat[stem]);
        const locParams = extractPlaceholders(flat[key]);
        if (baseParams.join(",") !== locParams.join(",")) {
          fail(
            "i18n",
            `${rel(locPath)} plural key '${key}' placeholder mismatch: expected {${baseParams.join(", ")}}, got {${locParams.join(", ")}}`,
          );
        }
        continue;
      }
      fail("i18n", `${rel(locPath)} has stale/extra key '${key}' absent from ${baseLocale}.json`);
    }
  }
  return checkedFiles;
}

function checkI18nCatalogs() {
  let totalFiles = 0;

  // 1. Desktop host catalogs
  totalFiles += checkLocaleBundleSet(
    "desktop host",
    path.join(ROOT, "apps/desktop/src/locales"),
    "zh-CN",
    ["zh-CN", "en"],
  );

  // 2. Built-in plugins & example plugins declaring `locales`
  const roots = [path.join(ROOT, "plugins"), path.join(ROOT, "examples/plugins")];
  let pluginSets = 0;
  for (const rootDir of roots) {
    if (!fs.existsSync(rootDir)) continue;
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestFile = path.join(rootDir, entry.name, "manifest.json");
      if (!fs.existsSync(manifestFile)) continue;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      } catch {
        continue;
      }
      if (!data.locales) continue;
      const baseLocale = data.locales.default || "zh-CN";
      const supported = Array.isArray(data.locales.supported) ? data.locales.supported : [baseLocale];
      const locDir = path.join(rootDir, entry.name, data.locales.dir || "locales");
      totalFiles += checkLocaleBundleSet(data.id || entry.name, locDir, baseLocale, supported);
      pluginSets += 1;
    }
  }

  pass(`i18n catalog integrity & placeholder parity verified across ${totalFiles} locale files (host + ${pluginSets} localized plugins)`);
}

checkRustDag();
checkManifests();
checkDesktopHostPurity();
checkFrontendPluginIsolation();
checkSdkPurity();
checkI18nCatalogs();

for (const ok of checks) {
  console.log(`  [PASS] ${ok}`);
}

if (violations.length > 0) {
  console.error(`\nArchitecture guard failed with ${violations.length} violation(s):`);
  for (const v of violations) {
    console.error(`  [FAIL] ${v}`);
  }
  process.exit(1);
}

console.log("\nAll Vexel architecture guards passed.");
