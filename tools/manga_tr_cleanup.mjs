/**
 * Manga translation cache cleanup.
 *
 * Policy:
 * - Delete leftover job files immediately: *.job.json, *.progress.json,
 *   *.progress.json.tmp, *.letter.json, other *.tmp files, and _preview dirs.
 * - Delete orphan OCR files and lettered page folders whose parent {key}.json is gone.
 * - For the same chapter (kind/source/id/chapter), keep only the newest complete cache.
 * - Keep recent complete chapter caches so reopening a translated chapter still works.
 * - Delete complete caches older than 30 days, then evict the oldest remaining
 *   caches if the folder is still over 1.5 GB. Caches from the last 24 hours
 *   are kept unless they are leftovers, orphans, or superseded duplicates.
 * - Never delete files that belong to a currently running translation job.
 */
import { readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MANGA_TR_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MANGA_TR_MAX_BYTES = 1536 * 1024 * 1024;
export const MANGA_TR_MIN_KEEP_MS = 24 * 60 * 60 * 1000;

const KEY_RE = /^[a-f0-9]{16,40}$/;
const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function chapterId(record) {
  return [record?.kind, record?.source, record?.id, record?.chapter]
    .map((value) => String(value || ""))
    .join("\u0001");
}

async function pathSize(target) {
  try {
    const info = await stat(target);
    if (!info.isDirectory()) return info.size;
    let total = 0;
    const entries = await readdir(target, { withFileTypes: true });
    for (const entry of entries) {
      total += await pathSize(path.join(target, entry.name));
    }
    return total;
  } catch {
    return 0;
  }
}

async function removePath(target, deleted) {
  const bytes = await pathSize(target);
  await rm(target, { recursive: true, force: true });
  deleted.push({ path: target, bytes });
  return bytes;
}

function isLeftoverFile(name) {
  return (
    name.endsWith(".job.json")
    || name.endsWith(".progress.json")
    || name.endsWith(".progress.json.tmp")
    || name.endsWith(".letter.json")
    || name.endsWith(".tmp")
  );
}

function leftoverJobId(name) {
  const match = name.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return match ? match[1] : "";
}

function isPreviewName(name) {
  return /(^|[._-])preview([._-]|$)/i.test(name) || name === "_preview" || name.endsWith("_preview");
}

function cacheTime(cache) {
  return Number(cache?.createdAt) || Number(cache?.mtimeMs) || 0;
}

export async function cleanupMangaTranslations({
  dir,
  keepKeys = new Set(),
  keepJobIds = new Set(),
  ttlMs = MANGA_TR_TTL_MS,
  maxBytes = MANGA_TR_MAX_BYTES,
  minKeepMs = MANGA_TR_MIN_KEEP_MS,
  now = Date.now(),
} = {}) {
  if (!dir) throw new Error("cleanup dir is required");
  const keepKeySet = keepKeys instanceof Set ? keepKeys : new Set(keepKeys);
  const keepJobSet = keepJobIds instanceof Set ? keepJobIds : new Set(keepJobIds);
  const deleted = [];
  let freed = 0;

  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { freed: 0, remaining: 0, deleted, kept: [] };
    }
    throw error;
  }

  const files = new Map();
  const dirs = new Map();
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) dirs.set(entry.name, full);
    else files.set(entry.name, full);
  }

  for (const [name, full] of files) {
    if (!isLeftoverFile(name)) continue;
    const jobId = leftoverJobId(name);
    if (jobId && keepJobSet.has(jobId)) continue;
    freed += await removePath(full, deleted);
    files.delete(name);
  }

  for (const [name, full] of dirs) {
    if (!isPreviewName(name)) continue;
    freed += await removePath(full, deleted);
    dirs.delete(name);
  }

  const caches = [];
  for (const [name, full] of files) {
    if (!name.endsWith(".json") || name.endsWith(".ocr.json")) continue;
    const key = name.slice(0, -5);
    if (!KEY_RE.test(key)) continue;
    let record = null;
    try { record = JSON.parse(await readFile(full, "utf8")); } catch {}
    const info = await stat(full).catch(() => null);
    caches.push({
      key,
      jsonPath: full,
      ocrPath: path.join(dir, `${key}.ocr.json`),
      pageDir: path.join(dir, key),
      record,
      complete: record?.status === "complete",
      createdAt: Number(record?.createdAt) || info?.mtimeMs || 0,
      mtimeMs: info?.mtimeMs || 0,
    });
  }

  const liveKeys = new Set(caches.map((cache) => cache.key));
  for (const cache of caches) {
    if (keepKeySet.has(cache.key)) liveKeys.add(cache.key);
  }

  for (const [name, full] of files) {
    if (!name.endsWith(".ocr.json")) continue;
    const key = name.slice(0, -".ocr.json".length);
    if (!KEY_RE.test(key) || liveKeys.has(key) || keepKeySet.has(key)) continue;
    freed += await removePath(full, deleted);
    files.delete(name);
  }

  for (const [name, full] of dirs) {
    if (isPreviewName(name)) continue;
    if (KEY_RE.test(name) && (liveKeys.has(name) || keepKeySet.has(name))) continue;
    if (KEY_RE.test(name) || isPreviewName(name)) {
      freed += await removePath(full, deleted);
      dirs.delete(name);
    }
  }

  const dropCache = async (cache) => {
    if (keepKeySet.has(cache.key)) return;
    if (files.has(`${cache.key}.json`)) {
      freed += await removePath(cache.jsonPath, deleted);
      files.delete(`${cache.key}.json`);
    }
    if (files.has(`${cache.key}.ocr.json`)) {
      freed += await removePath(cache.ocrPath, deleted);
      files.delete(`${cache.key}.ocr.json`);
    }
    if (dirs.has(cache.key)) {
      freed += await removePath(cache.pageDir, deleted);
      dirs.delete(cache.key);
    }
    liveKeys.delete(cache.key);
  };

  const remainingCaches = () => caches.filter((cache) => liveKeys.has(cache.key));

  for (const cache of remainingCaches()) {
    if (keepKeySet.has(cache.key)) continue;
    if (cache.complete) continue;
    const age = now - cacheTime(cache);
    if (age < minKeepMs) continue;
    await dropCache(cache);
  }

  const byChapter = new Map();
  for (const cache of remainingCaches()) {
    if (!cache.complete) continue;
    const id = chapterId(cache.record);
    if (!id.replace(/\u0001/g, "")) continue;
    if (!byChapter.has(id)) byChapter.set(id, []);
    byChapter.get(id).push(cache);
  }
  for (const group of byChapter.values()) {
    group.sort((a, b) => cacheTime(b) - cacheTime(a));
    for (const cache of group.slice(1)) await dropCache(cache);
  }

  for (const cache of remainingCaches()) {
    if (keepKeySet.has(cache.key) || !cache.complete) continue;
    const age = now - cacheTime(cache);
    if (age > ttlMs) await dropCache(cache);
  }

  const cacheBytes = async (cache) => {
    let total = 0;
    total += await pathSize(cache.jsonPath);
    total += await pathSize(cache.ocrPath);
    total += await pathSize(cache.pageDir);
    return total;
  };

  let remaining = await pathSize(dir);
  if (remaining > maxBytes) {
    const evictable = remainingCaches()
      .filter((cache) => cache.complete && !keepKeySet.has(cache.key))
      .sort((a, b) => cacheTime(a) - cacheTime(b));
    for (const cache of evictable) {
      if (remaining <= maxBytes) break;
      const age = now - cacheTime(cache);
      if (age < minKeepMs) continue;
      const bytes = await cacheBytes(cache);
      await dropCache(cache);
      remaining -= bytes;
    }
    remaining = await pathSize(dir);
  }

  return {
    freed,
    remaining,
    deleted,
    kept: remainingCaches().map((cache) => cache.key),
  };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const dir = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "manga-translations");
  const result = await cleanupMangaTranslations({ dir });
  console.log(JSON.stringify({
    freed: result.freed,
    remaining: result.remaining,
    deleted: result.deleted.map((item) => ({ name: path.basename(item.path), bytes: item.bytes })),
    kept: result.kept,
  }, null, 2));
}
