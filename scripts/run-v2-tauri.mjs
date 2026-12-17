import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const V2_TAURI_DIR = path.join(REPO_ROOT, "crates", "vexel-desktop");

const env = { ...process.env };
const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
const sep = process.platform === "win32" ? ";" : ":";
const cargoBin = path.join(os.homedir(), ".cargo", "bin");
const localNodeBin = path.join(REPO_ROOT, "node_modules", ".bin");

const currentParts = (env[pathKey] || "").split(sep).filter(Boolean);
const prepend = [cargoBin, localNodeBin].filter(
  (dir) => fs.existsSync(dir) && !currentParts.some((p) => p.toLowerCase() === dir.toLowerCase()),
);
env[pathKey] = [...prepend, ...currentParts].join(sep);

const tauriJs = path.join(REPO_ROOT, "node_modules", "@tauri-apps", "cli", "tauri.js");
if (!fs.existsSync(tauriJs)) {
  console.error(`[vexel] 未找到 ${tauriJs}，请先在仓库根目录执行 npm install`);
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.length === 0) {
  args.push("dev");
}

const child = spawn(process.execPath, [tauriJs, ...args], {
  cwd: V2_TAURI_DIR,
  env,
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
