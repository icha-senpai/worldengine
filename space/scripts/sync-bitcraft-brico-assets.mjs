import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  bitcraftImageExtension,
  bitcraftSpriteVariants,
} from "../src/bitcraft-ui/bitjitaAssets.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const cdnBase = "https://cdn.brico.app";
const publicAssetRoot = path.join(root, "public", "bitcraft-assets");
const sitePrefix = "/bitcraft-assets/";
const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const force = args.has("--force");
const concurrency = Number.parseInt(process.env.BITCRAFT_ASSET_SYNC_CONCURRENCY ?? "8", 10);
const maxImageBytes = 10 * 1024 * 1024;

const iconKeys = new Set([
  "iconAssetName", "icon_asset_name",
  "itemIconAssetName", "item_icon_asset_name",
  "cargoIconAssetName", "cargo_icon_asset_name",
  "overrideIconAssetName", "override_icon_asset_name",
]);
const assetPaths = new Set(["UI/Badges/badge-tier-container.webp"]);
for (let tier = 1; tier <= 10; tier += 1) {
  assetPaths.add(`UI/Badges/badge-tier-number-${tier}.webp`);
}

const namespaces = new Set(["GeneratedIcons", "Items", "Cargo", "UI"]);
function remember(assetPath) {
  assetPaths.add(assetPath);
  if (assetPath.startsWith("sprites/")) namespaces.add(assetPath.split("/")[1]);
}

function addSiteAsset(value) {
  if (!value.startsWith(sitePrefix)) return;
  let assetPath;
  try {
    assetPath = decodeURIComponent(value.slice(sitePrefix.length));
  } catch {
    return;
  }
  if (
    bitcraftImageExtension.test(assetPath) &&
    bitcraftSpriteVariants(assetPath)[0]?.path === assetPath
  ) remember(assetPath);
}

function addSprite(value) {
  if (typeof value !== "string") return;
  addSiteAsset(value);
  for (const { path: spritePath } of bitcraftSpriteVariants(value)) {
    remember(`sprites/${spritePath}`);
  }
}

function scanValue(value) {
  if (typeof value === "string") {
    addSiteAsset(value);
  } else if (Array.isArray(value)) {
    for (const item of value) scanValue(item);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (iconKeys.has(key)) addSprite(child);
      else scanValue(child);
    }
  }
}

async function discover() {
  if (!(await fs.lstat(publicAssetRoot)).isDirectory()) {
    throw new Error("Expected an unlinked local mirror directory.");
  }
  const local = new Set();
  for (const entry of await fs.readdir(publicAssetRoot, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Linked path in the local mirror.");
    if (!entry.isFile() || !bitcraftImageExtension.test(entry.name)) continue;
    const assetPath = path.relative(publicAssetRoot, path.join(entry.parentPath, entry.name))
      .split(path.sep).join("/");
    local.add(assetPath);
    remember(assetPath);
  }

  const sources = [];
  for (const directory of ["bitcraft/src/content", "src"]) {
    for (const entry of await fs.readdir(path.join(root, directory), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const source = path.join(entry.parentPath, entry.name);
      if (entry.name.endsWith(".json")) scanValue(JSON.parse(await fs.readFile(source, "utf8")));
      else if (/\.(js|vue|ts|tsx|css)$/.test(entry.name)) sources.push(source);
    }
  }
  // Unqualified literals are limited to asset namespaces found in data or the mirror.
  for (const source of sources) {
    const text = await fs.readFile(source, "utf8");
    for (const [, , value] of text.matchAll(/(["'`])([^"'`\r\n]+)\1/g)) {
      addSiteAsset(value);
      if (value.includes("/") && namespaces.has(value.split("/")[0])) addSprite(value);
    }
  }
  return local;
}

const mediaTypes = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

// These legacy catalog paths name the same sprite under Brico's nested export.
const legacyAliases = new Map([
  "Cargo/PyreliteOreChunk",
  "Items/AurumiteOre",
  "Items/ElenvarOre",
  "Items/FerralithOre",
  "Items/LuminiteOre",
  "Items/Skiff",
].map((name) => [
  `sprites/GeneratedIcons/${name}.webp`,
  `sprites/GeneratedIcons/Other/GeneratedIcons/${name}.webp`,
]));

function isImage(bytes, extension) {
  if (bytes.length < 12 || bytes.length > maxImageBytes) return false;
  const at = (start, end) => bytes.toString("ascii", start, end);
  switch (extension) {
    case ".webp":
      return bytes.length >= 20 && at(0, 4) === "RIFF" && at(8, 12) === "WEBP" &&
        bytes.readUInt32LE(4) === bytes.length - 8 &&
        ["VP8 ", "VP8L", "VP8X"].includes(at(12, 16));
    case ".png":
      return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
        at(12, 16) === "IHDR" && at(bytes.length - 8, bytes.length - 4) === "IEND";
    case ".jpg":
    case ".jpeg":
      return bytes[0] === 255 && bytes[1] === 216 &&
        bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
    case ".gif":
      return ["GIF87a", "GIF89a"].includes(at(0, 6)) && bytes.at(-1) === 59;
    case ".avif":
      return at(4, 8) === "ftyp" && ["avif", "avis"].includes(at(8, 12));
    default:
      return false;
  }
}

async function fetchImage(assetPath, extension) {
  const url = `${cdnBase}/${assetPath.split("/").map(encodeURIComponent).join("/")}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) await delay(500 * 2 ** attempt);
    try {
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (attempt < 2 && (response.status === 429 || response.status >= 500)) continue;
        return response.status === 404 ? "unavailable" : `HTTP ${response.status}`;
      }
      if (
        response.headers.get("content-type")?.split(";")[0].trim() !== mediaTypes[extension] ||
        Number(response.headers.get("content-length")) > maxImageBytes
      ) {
        await response.body?.cancel();
        return "unexpected content type or size";
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      return isImage(bytes, extension) ? bytes : "invalid image";
    } catch (error) {
      if (attempt === 2) return error.cause?.code ?? error.name;
    }
  }
}

async function writeAtomically(destination, bytes) {
  const stage = `${destination}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(stage, bytes, { flag: "wx" });
  try {
    await fs.rename(stage, destination);
  } finally {
    await fs.unlink(stage).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

const local = await discover();
const assets = [...assetPaths].sort((left, right) => left.localeCompare(right));
const folded = new Map();
for (const asset of assets) {
  const key = asset.toLowerCase();
  if (folded.has(key)) throw new Error(`Case collision: ${folded.get(key)} and ${asset}`);
  folded.set(key, asset);
}
const counts = {
  total: assets.length, kept: 0, unchanged: 0, downloaded: 0, updated: 0,
  aliased: 0, missing: 0, unavailable: 0, retainedUnavailable: 0, failed: 0,
};
const unavailable = [];
const failures = [];
const retainedUnavailable = [];
const aliases = [];
let cursor = 0;

async function syncAsset(assetPath) {
  const exists = local.has(assetPath);
  if (dryRun) return exists ? "kept" : "missing";
  const extension = path.extname(assetPath).toLowerCase();
  // Do not import active content (such as SVG) from the CDN onto our origin.
  if (!mediaTypes[extension]) return exists ? "kept" : "unavailable";
  const destination = path.join(publicAssetRoot, ...assetPath.split("/"));
  const prior = exists ? await fs.readFile(destination) : null;
  const valid = prior && isImage(prior, extension);
  if (prior && !valid) local.delete(assetPath);
  const alias = legacyAliases.get(assetPath);
  if (valid && !force && !alias) return "kept";

  let remote = await fetchImage(assetPath, extension);
  const useAlias = remote === "unavailable" && alias;
  if (useAlias) remote = await fetchImage(alias, extension);
  if (remote === "unavailable") return valid ? "retainedUnavailable" : remote;
  if (!Buffer.isBuffer(remote)) {
    failures.push({ assetPath, reason: remote, retained: Boolean(valid) });
    return "failed";
  }
  if (useAlias) {
    if (!valid || !prior.equals(remote)) await writeAtomically(destination, remote);
    local.add(assetPath);
    aliases.push({ assetPath, source: alias });
    return "aliased";
  }
  if (valid && prior.equals(remote)) return "unchanged";
  await writeAtomically(destination, remote);
  local.add(assetPath);
  return exists ? "updated" : "downloaded";
}

async function worker() {
  while (cursor < assets.length) {
    const assetPath = assets[cursor++];
    const result = await syncAsset(assetPath);
    counts[result] += 1;
    if (result === "unavailable") unavailable.push(assetPath);
    if (result === "retainedUnavailable") retainedUnavailable.push(assetPath);
  }
}

await Promise.all(Array.from(
  { length: dryRun ? 1 : Math.max(1, Math.min(concurrency || 8, 16)) },
  worker,
));
const manifest = {
  generatedAt: new Date().toISOString(),
  source: cdnBase,
  counts,
  assets,
  mirroredAssets: assets.filter((assetPath) => local.has(assetPath)),
  aliases: aliases.sort((a, b) => a.assetPath.localeCompare(b.assetPath)),
  unavailable: unavailable.sort(),
  retainedUnavailable: retainedUnavailable.sort(),
  failures: failures.sort((a, b) => a.assetPath.localeCompare(b.assetPath)),
};
if (!dryRun) {
  await writeAtomically(path.join(publicAssetRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}
console.log(JSON.stringify({
  ...counts,
  toCheck: dryRun && force ? counts.total : null,
  manifest: dryRun ? null : "public/bitcraft-assets/manifest.json",
}, null, 2));
if (failures.length) {
  console.error(JSON.stringify(manifest.failures.slice(0, 20), null, 2));
  process.exitCode = 1;
}
