import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const PLUGIN_DIR = process.env.VEXEL_PLUGIN_DIR || process.cwd();
const CACHE_ROOT = path.join(PLUGIN_DIR, ".cache");
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "tga", "psd"]);
let currentLocale = process.env.VEXEL_LOCALE || "zh-CN";

function msg(zh, en) {
  return currentLocale.toLowerCase().startsWith("en") ? en : zh;
}

function runGit(repoPath, args, encoding = "utf8") {
  return execFileSync("git", args, {
    cwd: repoPath,
    encoding,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
}

function isImagePath(p) {
  const ext = path.extname(p).replace(/^\./, "").toLowerCase();
  return IMAGE_EXTS.has(ext);
}

function handleMethod(method, params = {}) {
  switch (method) {
    case "git.ping": {
      const version = execFileSync("git", ["--version"], { encoding: "utf8", windowsHide: true }).trim();
      return { ok: true, gitVersion: version, pid: process.pid, protocol: "jsonrpc-stdio", locale: currentLocale };
    }

    case "git.listCommits": {
      const repoPath = String(params.repoPath || "").trim();
      if (!repoPath || !fs.existsSync(repoPath)) {
        throw new Error(msg(`Git 仓库路径不存在: ${repoPath}`, `Git repository path does not exist: ${repoPath}`));
      }
      const limit = Math.min(Math.max(Number(params.limit) || 30, 1), 100);
      const raw = runGit(repoPath, [
        "log",
        `-n`,
        String(limit),
        "--pretty=format:%H%x1f%h%x1f%an%x1f%cI%x1f%s",
      ]);
      const commits = raw
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [hash, shortHash, author, dateIso, subject] = line.split("\x1f");
          return { hash, shortHash, author, dateIso, subject };
        });
      const branch = runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
      return { repoPath, branch, commits };
    }

    case "git.diffCommits": {
      const repoPath = String(params.repoPath || "").trim();
      const fromRev = String(params.fromRev || "").trim();
      const toRev = String(params.toRev || "HEAD").trim();
      if (!repoPath || !fromRev || !toRev) {
        throw new Error(msg("缺少 repoPath / fromRev / toRev 参数", "Missing required parameters: repoPath / fromRev / toRev"));
      }
      const raw = runGit(repoPath, ["diff", "--name-status", "-M", fromRev, toRev]);
      const items = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const code = parts[0] || "";
        if (code.startsWith("R") && parts.length >= 3) {
          items.push({
            change: "renamed",
            prevRelPath: parts[1],
            relPath: parts[2],
            isImage: isImagePath(parts[2]),
          });
        } else if (parts.length >= 2) {
          const relPath = parts[1];
          const change =
            code === "A" ? "added" : code === "D" ? "deleted" : "modified";
          items.push({
            change,
            prevRelPath: null,
            relPath,
            isImage: isImagePath(relPath),
          });
        }
      }
      return { repoPath, fromRev, toRev, total: items.length, items };
    }

    case "git.materializeFile": {
      // Protocol Iron Law #2: extract binary revision into plugin `.cache/` and return relative path (ZERO Base64!)
      const repoPath = String(params.repoPath || "").trim();
      const rev = String(params.rev || "").trim();
      const relPath = String(params.relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
      if (!repoPath || !rev || !relPath) {
        throw new Error(msg("缺少 repoPath / rev / relPath 参数", "Missing required parameters: repoPath / rev / relPath"));
      }
      const safeRev = rev.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 16);
      const buf = runGit(repoPath, ["show", `${rev}:${relPath}`], "buffer");
      const cacheRelPath = `.cache/${safeRev}/${relPath}`;
      const absOut = path.join(PLUGIN_DIR, cacheRelPath);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, buf);
      return {
        cacheRelPath,
        sizeBytes: buf.length,
        rev,
        relPath,
      };
    }

    default:
      throw new Error(`unknown git-bridge RPC method: ${method}`);
  }
}

fs.mkdirSync(CACHE_ROOT, { recursive: true });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = req.id;
  if (id === undefined) {
    if (req.method === "vexel/localeChanged" && typeof req.params?.locale === "string") {
      currentLocale = req.params.locale;
    }
    return;
  }
  try {
    const result = handleMethod(req.method, req.params || {});
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      }) + "\n",
    );
  }
});
