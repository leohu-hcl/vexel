import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGINS_SRC_DIR = path.join(REPO_ROOT, "examples", "plugins");
const DIST_DIR = path.join(REPO_ROOT, "examples", "dist");

// Standard IEEE 802.3 CRC32 table for RFC-1951 ZIP creation (zero external deps, always forward-slash paths)
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(rootDir, curDir = rootDir, out = []) {
  for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
    if (entry.name === ".cache" || entry.name === "node_modules") continue;
    const full = path.join(curDir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      out.push({ rel, full });
    }
  }
  return out;
}

function buildZipArchive(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { rel, full } of files) {
    const nameBuf = Buffer.from(rel, "utf8");
    const raw = fs.readFileSync(full);
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

fs.mkdirSync(DIST_DIR, { recursive: true });

const pluginDirs = fs
  .readdirSync(PLUGINS_SRC_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const marketplacePlugins = [];

for (const dirName of pluginDirs) {
  const dirPath = path.join(PLUGINS_SRC_DIR, dirName);
  const manifestPath = path.join(dirPath, "manifest.json");
  if (!fs.existsSync(manifestPath)) continue;

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const files = collectFiles(dirPath);
  const archiveBuf = buildZipArchive(files);
  const vpkgName = `${dirName}.vpkg`;
  const vpkgPath = path.join(DIST_DIR, vpkgName);
  fs.writeFileSync(vpkgPath, archiveBuf);

  const sha256 = crypto.createHash("sha256").update(archiveBuf).digest("hex");
  const i18n = {};
  if (manifest.locales) {
    const locDir = path.join(dirPath, manifest.locales.dir || "locales");
    for (const loc of manifest.locales.supported || []) {
      const locFile = path.join(locDir, `${loc}.json`);
      if (!fs.existsSync(locFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(locFile, "utf8"));
        const m = parsed.$manifest;
        if (m && typeof m === "object") {
          const entry = {};
          if (typeof m.name === "string") entry.name = m.name;
          if (typeof m.description === "string") entry.description = m.description;
          if (Object.keys(entry).length > 0) i18n[loc] = entry;
        }
      } catch {
        // ignore invalid locale file
      }
    }
  }
  marketplacePlugins.push({
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    tier: manifest.tier,
    author: manifest.author || "Vexel",
    description: manifest.description || "",
    capabilities: manifest.capabilities || [],
    downloadUrl: `./${vpkgName}`,
    sha256,
    tags: [manifest.tier === "external_bridge" ? "Tier 2 Sidecar" : "Tier 1 ESM", "Official Example"],
    ...(Object.keys(i18n).length > 0 ? { i18n } : {}),
  });

  console.log(`[packed] ${vpkgName} (${archiveBuf.length} bytes, sha256=${sha256.slice(0, 12)}…)`);
}

const indexPath = path.join(DIST_DIR, "marketplace-index.json");
fs.writeFileSync(
  indexPath,
  JSON.stringify(
    {
      name: "Vexel 官方外部插件示例索引（L3 生态验证）",
      updatedAt: new Date().toISOString(),
      plugins: marketplacePlugins,
    },
    null,
    2,
  ) + "\n",
  "utf8",
);
console.log(`[index] ${indexPath} (${marketplacePlugins.length} plugins)`);
