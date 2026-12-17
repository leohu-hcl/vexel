export interface IgnoredDirRule {
  // Original raw pattern persisted in `project.config.ignore_globs`.
  pattern: string;
  // "exact": specific relative dir; "any_depth": any folder with that name; "glob": wildcard dir rule.
  kind: "exact" | "any_depth" | "glob";
  // Normalized relative path (`UI/废弃`), bare folder name (`废弃`), or wildcard dir body.
  dirPath: string;
  // Human-readable display label.
  label: string;
}

const SYSTEM_HIDDEN_DIR_RULES = new Set(["**/.git/**"]);

export function normalizeIgnorePattern(raw: string): string {
  let s = raw.trim().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  while (s.startsWith("/")) s = s.slice(1);
  return s;
}

export function normalizeRelDir(dirPath: string): string {
  let s = dirPath.trim().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  return s.replace(/^\/+|\/+$/g, "");
}

export function buildExactDirIgnoreGlob(dirPath: string): string {
  const clean = normalizeRelDir(dirPath);
  return clean ? `${clean}/**` : "";
}

export function buildAnyDepthDirIgnoreGlob(dirName: string): string {
  const clean = normalizeRelDir(dirName).split("/").pop() ?? "";
  return clean ? `**/${clean}/**` : "";
}

/**
 * Parse user-managed directory ignore rules from `project.config.ignore_globs`.
 * Built-in system VCS rules (e.g. `**\/.git\/**`) and pure file globs (e.g. `**\/*.tmp`) are omitted.
 */
export function extractIgnoredDirRules(ignoreGlobs: string[] | undefined | null): IgnoredDirRule[] {
  if (!ignoreGlobs || ignoreGlobs.length === 0) return [];
  const out: IgnoredDirRule[] = [];
  const seen = new Set<string>();

  for (const raw of ignoreGlobs) {
    const norm = normalizeIgnorePattern(raw);
    if (!norm) continue;
    const lower = norm.toLowerCase();
    if (SYSTEM_HIDDEN_DIR_RULES.has(lower)) continue;

    let body: string | null = null;
    if (norm.endsWith("/**")) {
      body = norm.slice(0, -3).replace(/\/+$/, "");
    } else if (norm.endsWith("/")) {
      body = norm.replace(/\/+$/, "");
    }
    if (!body) continue;

    if (body.startsWith("**/")) {
      const seg = body.slice(3);
      if (seg && !seg.includes("/") && !seg.includes("*") && !seg.includes("?")) {
        const key = `any:${seg.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            pattern: raw,
            kind: "any_depth",
            dirPath: seg,
            label: seg,
          });
        }
      } else if (seg) {
        const key = `glob:${body.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            pattern: raw,
            kind: "glob",
            dirPath: body,
            label: body,
          });
        }
      }
    } else if (!body.includes("*") && !body.includes("?")) {
      const key = `exact:${body.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          pattern: raw,
          kind: "exact",
          dirPath: body,
          label: body,
        });
      }
    } else {
      const key = `glob:${body.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          pattern: raw,
          kind: "glob",
          dirPath: body,
          label: body,
        });
      }
    }
  }

  return out;
}

/** Check whether a specific directory path is matched by a given `IgnoredDirRule`. */
export function doesRuleCoverDir(rule: IgnoredDirRule, dirPath: string): boolean {
  const normDir = normalizeRelDir(dirPath).toLowerCase();
  if (!normDir) return false;
  const target = rule.dirPath.toLowerCase();
  if (rule.kind === "exact") {
    return normDir === target || normDir.startsWith(`${target}/`);
  }
  if (rule.kind === "any_depth") {
    return normDir.split("/").includes(target);
  }
  // Best-effort glob check for wildcard directory rules like `UI/tmp_*`
  const escaped = target
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  try {
    const re = new RegExp(`^${escaped}(?:/.*)?$`, "i");
    return re.test(normDir);
  } catch {
    return false;
  }
}

/** Return all raw `ignore_globs` directory rules that currently cover `dirPath`. */
export function findMatchingDirIgnoreRules(
  dirPath: string,
  ignoreGlobs: string[] | undefined | null,
): IgnoredDirRule[] {
  return extractIgnoredDirRules(ignoreGlobs).filter((rule) => doesRuleCoverDir(rule, dirPath));
}

/** Add a glob pattern if not already present (case-insensitive normalized comparison). */
export function appendIgnoreGlob(
  ignoreGlobs: string[],
  newPattern: string,
): { next: string[]; added: boolean } {
  const normNew = normalizeIgnorePattern(newPattern).toLowerCase();
  if (!normNew) return { next: ignoreGlobs, added: false };
  const exists = ignoreGlobs.some((p) => normalizeIgnorePattern(p).toLowerCase() === normNew);
  if (exists) return { next: ignoreGlobs, added: false };
  return { next: [...ignoreGlobs, newPattern], added: true };
}

/** Remove one or more patterns from `ignore_globs` (case-insensitive normalized comparison). */
export function removeIgnoreGlobs(
  ignoreGlobs: string[],
  patternsToRemove: string[],
): { next: string[]; removedCount: number } {
  const removeSet = new Set(
    patternsToRemove.map((p) => normalizeIgnorePattern(p).toLowerCase()).filter(Boolean),
  );
  if (removeSet.size === 0) return { next: ignoreGlobs, removedCount: 0 };
  const next = ignoreGlobs.filter(
    (p) => !removeSet.has(normalizeIgnorePattern(p).toLowerCase()),
  );
  return { next, removedCount: ignoreGlobs.length - next.length };
}
