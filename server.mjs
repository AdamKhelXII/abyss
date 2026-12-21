/**
 * ABYSS — server
 * Arabic-first catalog browser, cast metadata, AI search and watch parties.
 *
 * Catalog:  Arabic-Nuvio (github.com/SafaaSalam/Arabic-Nuvio)
 * Anime:    the Arabic sites ani-cli-arabic targets, via the same providers
 * Cast:     TMDB, Jikan (MAL), TVmaze
 * Search:   NVIDIA NIM chat + embeddings (optional key), local parser fallback
 * Parties:  zero-dependency SSE room state
 *
 * Node 18+.
 */

import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import crypto from "node:crypto";
import os from "node:os";
import { lookup } from "node:dns/promises";
import { readFile, mkdir, writeFile, rename, readdir, unlink } from "node:fs/promises";
import { readFileSync, existsSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  DEFAULT_TRANSLATION_MODEL,
  TRANSLATION_MAX_CHARS,
  TRANSLATION_PROMPT_VERSION,
  TRANSLATION_SYSTEM_PROMPT,
  buildNvidiaBody,
  buildUserMessage,
  chunkBlocks,
  findSavedTranslation,
  hashText,
  normalizeBlocks,
  parseRetryAfter,
  parseTranslatedBlocks,
  saveTranslation,
  serializeBlocks,
  shouldRetryStatus,
  sourceHash,
  translationKey,
  validateTranslation,
  scriptProblem,
} from "./tools/translation.mjs";
import { cleanupMangaTranslations } from "./tools/manga_tr_cleanup.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const PUBLIC = path.join(__dirname, "public");
const SYNC_DIR = path.join(__dirname, "data", "sync");
const SYNC_CODE_RE = /^[A-Za-z0-9_-]{6,32}$/;

async function syncRead(code) {
  if (!SYNC_CODE_RE.test(code)) return null;
  try {
    return JSON.parse(await readFile(path.join(SYNC_DIR, `${code}.json`), "utf8"));
  } catch {
    return null;
  }
}

const syncLocks = new Map();

async function syncWrite(code, doc) {
  await mkdir(SYNC_DIR, { recursive: true });
  const file = path.join(SYNC_DIR, `${code}.json`);
  if (!existsSync(file)) {
    const files = await readdir(SYNC_DIR).catch(() => []);
    if (files.length >= 500) throw Object.assign(new Error("sync limit"), { status: 507 });
  }
  const run = async () => {
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(doc), "utf8");
    await rename(tmp, file);
  };
  const prev = syncLocks.get(code) || Promise.resolve();
  const next = prev.catch(() => {}).then(run);
  syncLocks.set(code, next);
  try {
    await next;
  } finally {
    if (syncLocks.get(code) === next) syncLocks.delete(code);
  }
}

/* Minimal .env loader (no dependency). */
try {
  for (const line of readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

const PORT = Number(process.env.PORT || 4321);
// Catalog JSON lives on the data branch; main now contains providers only.
const NUVIO = "https://raw.githubusercontent.com/SafaaSalam/Arabic-Nuvio/data";
const CATALOG_TTL = 10 * 60 * 1000;
const META_TTL = 60 * 60 * 1000;
const PAGE = 50;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const TMDB_KEY = process.env.TMDB_API_KEY || "8265bd1679663a7ea12ac168da84d2e8";
const TMDB_LANG = process.env.TMDB_LANG || "en-US";
const TMDB = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p";
// Nuvio providers read this global when mapping IMDb/TMDB ids.
globalThis.TMDB_API_KEY = TMDB_KEY;

const WYZIE_KEY = process.env.WYZIE_API_KEY || "";
const OPENSUBS_KEY = process.env.OPENSUBTITLES_API_KEY || "";
const OPENSUBS_USER = process.env.OPENSUBTITLES_USER || "";
const OPENSUBS_PASS = process.env.OPENSUBTITLES_PASS || "";

/* Python interpreter used by the reader, anime and Manga Lek helpers. */
const PYTHON =
  process.env.ABYSS_PYTHON ||
  [
    path.join(__dirname, ".venv", "Scripts", "python.exe"),
    path.join(__dirname, ".venv", "bin", "python"),
  ].find((p) => existsSync(p)) ||
  (process.platform === "win32" ? "python" : "python3");

const NV_KEY = process.env.NVIDIA_API_KEY || "";
const NV_BASE = (process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1").replace(/\/+$/, "");
const NV_ALLOWED_MODELS = [
  "qwen/qwen4-35b-a3b",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "thinkingmachines/inkling-2-small",
];
function allowedNvidiaModels(models) {
  const allowed = new Set(NV_ALLOWED_MODELS);
  const picked = [...new Set((models || []).map((m) => String(m || "").trim()).filter((m) => allowed.has(m)))];
  return picked.length ? picked : [...NV_ALLOWED_MODELS];
}
const NV_CHAT = allowedNvidiaModels([process.env.NVIDIA_CHAT_MODEL || NV_ALLOWED_MODELS[0]])[0];
/* Only these three NVIDIA models are used: Qwen first, Nemotron Ultra second,
   Inkling 2 Small as the backup. */
const NV_SMART_MODEL = allowedNvidiaModels([process.env.NVIDIA_SMART_MODEL || NV_ALLOWED_MODELS[0]])[0];
const NV_MODEL_CHAIN = allowedNvidiaModels([
  NV_SMART_MODEL,
  ...NV_ALLOWED_MODELS,
]);
const NV_SMART_CHAIN = NV_MODEL_CHAIN;
const NV_EMBED = process.env.NVIDIA_EMBED_MODEL || "nvidia/nv-embedqa-e5-v5";
const NV_TRANSLATION_MODEL = allowedNvidiaModels([process.env.NVIDIA_TRANSLATION_MODEL || DEFAULT_TRANSLATION_MODEL])[0];
const TRANSLATION_DIR = path.join(__dirname, "data", "translations");
const TRANSLATION_CHUNK_CHARS = Number(process.env.ABYSS_TRANSLATION_CHUNK_CHARS || TRANSLATION_MAX_CHARS);
const TRANSLATION_TARGET = "ar";
const translationJobs = new Map();
const translationRunning = new Map();

globalThis.SCRAPER_SETTINGS = globalThis.SCRAPER_SETTINGS || {};

/* ------------------------------------------------------------------ */
/* Catalog rows                                                        */
/* ------------------------------------------------------------------ */

const ROWS = [
  { id: "arabic_latest_movies", type: "movie", group: "movie", title: "New movies", note: "Latest" },
  { id: "arabic_trending_now", type: "movie", group: "movie", title: "Trending", note: "Trending" },
  { id: "arabic_top_10_week", type: "movie", group: "movie", title: "Top 10 this week", note: "Top 10" },
  { id: "arabic_latest_additions", type: "movie", group: "movie", title: "Newly added", note: "New" },
  { id: "src_cinemana_movies", type: "movie", group: "movie", title: "Cinemana — Movies", note: "Cinemana" },
  { id: "src_akwam_movies", type: "movie", group: "movie", title: "Akwam — Movies", note: "Akwam" },
  { id: "src_aflaam_movies", type: "movie", group: "movie", title: "Movies — Arabic", note: "Aflaam" },
  { id: "src_egybet_movies", type: "movie", group: "movie", title: "EgyBet — Movies", note: "EGYBET" },
  { id: "src_myseed_movies", type: "movie", group: "movie", title: "MySeed — Movies", note: "MySeed" },
  { id: "src_tuktukcima_movies", type: "movie", group: "movie", title: "TukTuk Cinema", note: "TukTuk" },
  { id: "src_aflamstream_movies", type: "movie", group: "movie", title: "AflamStream", note: "AflamStream" },
  { id: "src_flixmomo_movies", type: "movie", group: "movie", title: "FlixMomo", note: "FlixMomo" },
  { id: "akwam_arabic_movies", type: "movie", group: "movie", title: "Akwam — Arabic movies", note: "Akwam Arabic" },
  { id: "ako_arabic_movies", type: "movie", group: "movie", title: "AKO — Arabic movies", note: "ShoofLive", ako: { type: "movie", id: "shooflive-arabic-movies" } },
  { id: "ako_classic_movies", type: "movie", group: "movie", title: "AKO — Classics", note: "ShoofVod", ako: { type: "movie", id: "shoofvod-classic-movies" } },
  { id: "krtoon_new_movies", type: "movie", group: "movie", title: "Classic Cartoons — Movies", note: "Krtoon", krtoon: { type: "movie", id: "stardima-new-movies" } },
  { id: "krtoon_classic_movies", type: "movie", group: "movie", title: "Classic Cartoons — Classics", note: "Krtoon", krtoon: { type: "movie", id: "stardima-classic-movies" } },
  { id: "src_moviesdrive_movies", type: "movie", group: "movie", title: "MoviesDrive — Movies", note: "MoviesDrive" },
  { id: "src_bollyflix_movies", type: "movie", group: "movie", title: "Bollyflix — Movies", note: "Bollyflix" },
  { id: "src_moviesmod_movies", type: "movie", group: "movie", title: "Moviesmod — Movies", note: "Moviesmod" },

  { id: "arabic_latest_series", type: "series", group: "series", title: "New series", note: "Latest" },
  { id: "arabic_new_episodes_today", type: "series", group: "series", title: "New episodes today", note: "New episodes" },
  { id: "src_cinemana_series", type: "series", group: "series", title: "Cinemana — Series", note: "Cinemana" },
  { id: "src_akwam_series", type: "series", group: "series", title: "Akwam — Series", note: "Akwam" },
  { id: "src_aflaam_series", type: "series", group: "series", title: "Aflaam — Series", note: "Aflaam" },
  { id: "src_3isk_series", type: "series", group: "series", title: "Qissat Ishq — Turkish", note: "3isk" },
  { id: "src_alooytv_series", type: "series", group: "series", title: "Alwy TV", note: "AlooyTv" },
  { id: "src_shahidwbas_series", type: "series", group: "series", title: "Shahid — Ramadan", note: "ShahidWBas" },
  { id: "src_lodynet_series", type: "series", group: "series", title: "LodyNet — Drama", note: "LodyNet" },
  { id: "src_aia2tv_series", type: "series", group: "series", title: "Asia2TV", note: "Asia2TV" },
  { id: "src_krmzy_series", type: "series", group: "series", title: "Krmzy — Turkish", note: "Krmzy" },
  { id: "src_5tv_series", type: "series", group: "series", title: "5TV", note: "5TV" },
  { id: "src_qdrama_series", type: "series", group: "series", title: "Q-Drama", note: "QDrama" },
  { id: "src_egybet_series", type: "series", group: "series", title: "EgyBet — Series", note: "EGYBET" },
  { id: "src_myseed_series", type: "series", group: "series", title: "MySeed — Series", note: "MySeed" },
  { id: "src_flixmomo_series", type: "series", group: "series", title: "FlixMomo — Series", note: "FlixMomo" },
  { id: "src_moviesdrive_series", type: "series", group: "series", title: "MoviesDrive — Series", note: "MoviesDrive" },
  { id: "src_bollyflix_series", type: "series", group: "series", title: "Bollyflix — Series", note: "Bollyflix" },
  { id: "src_moviesmod_series", type: "series", group: "series", title: "Moviesmod — Series", note: "Moviesmod" },
  { id: "alooy_gulf_ramadan", type: "series", group: "series", title: "Alwy — Gulf drama", note: "Alooy Gulf" },
  { id: "alooy_arabic_ramadan", type: "series", group: "series", title: "Alwy — Arabic drama", note: "Alooy Arabic" },
  { id: "alooy_turkish_series", type: "series", group: "series", title: "Alwy — Turkish series", note: "Alooy Turkish" },
  { id: "akwam_arabic_series", type: "series", group: "series", title: "Akwam — Arabic series", note: "Akwam Arabic" },
  { id: "aflamstream_series", type: "series", group: "series", title: "AflamStream — Series", note: "AflamStream" },
  { id: "ako_arabic_series", type: "series", group: "series", title: "AKO — Arabic series", note: "ShoofLive", ako: { type: "series", id: "shooflive-arabic-series" } },
  { id: "ako_ramadan", type: "series", group: "series", title: "AKO — Ramadan", note: "ShoofLive", ako: { type: "series", id: "shooflive-ramadan" } },
  { id: "ako_turkish", type: "series", group: "series", title: "AKO — Turkish", note: "ShoofVod", ako: { type: "series", id: "shoofvod-turkish" } },
  { id: "ako_anime", type: "series", group: "anime", title: "AKO — Anime", note: "StarDima", ako: { type: "series", id: "stardima-series" } },
  { id: "krtoon_new_series", type: "series", group: "anime", title: "Classic Cartoons — New series", note: "Krtoon", krtoon: { type: "series", id: "stardima-new" } },
  { id: "krtoon_classic_series", type: "series", group: "anime", title: "Classic Cartoons — Classics", note: "Krtoon", krtoon: { type: "series", id: "stardima-classic" } },
  { id: "krtoon_cartoon_network", type: "series", group: "anime", title: "Classic Cartoons — Cartoon Network", note: "Krtoon", krtoon: { type: "series", id: "stardima-cn" } },

  { id: "src_anim3rb_series", type: "series", group: "anime", title: "Anime3rb", note: "Anime3rb" },
  { id: "src_anime4up_series", type: "series", group: "anime", title: "Anime4Up", note: "Anime4Up" },
  { id: "src_witanime_series", type: "series", group: "anime", title: "WitAnime", note: "WitAnime" },
  { id: "src_animephoenix_series", type: "series", group: "anime", title: "Anime Phoenix", note: "Anime Phoenix" },
  { id: "src_animerco_series", type: "series", group: "anime", title: "Animerco", note: "Animerco" },
];

/* Worldwide catalog rows, powered by TMDB with Arabic metadata. */
const WORLD_ROWS = [
  { id: "world_trending", group: "world", type: "movie", title: "Trending worldwide", note: "Trending", tmdb: { path: "/trending/all/week", media: "mixed" } },
  { id: "world_popular_movies", group: "world", type: "movie", title: "Popular worldwide movies", note: "Popular", tmdb: { path: "/movie/popular", media: "movie" } },
  { id: "world_top_movies", group: "world", type: "movie", title: "Top rated", note: "Top rated", tmdb: { path: "/movie/top_rated", media: "movie" } },
  { id: "world_now_playing", group: "world", type: "movie", title: "In cinemas now", note: "Now playing", tmdb: { path: "/movie/now_playing", media: "movie" } },
  { id: "world_upcoming", group: "world", type: "movie", title: "Coming soon", note: "Upcoming", tmdb: { path: "/movie/upcoming", media: "movie" } },
  { id: "world_popular_tv", group: "world", type: "series", title: "Popular global series", note: "Popular", tmdb: { path: "/tv/popular", media: "tv" } },
  { id: "world_top_tv", group: "world", type: "series", title: "Top rated — Series", note: "Top rated", tmdb: { path: "/tv/top_rated", media: "tv" } },
  { id: "world_airing_tv", group: "world", type: "series", title: "Airing now", note: "Airing", tmdb: { path: "/tv/airing_today", media: "tv" } },
  { id: "world_korean", group: "world", type: "series", title: "Korean", note: "Korea", tmdb: { path: "/discover/tv", media: "tv", params: { with_original_language: "ko", sort_by: "popularity.desc", "vote_count.gte": "40" } } },
  { id: "world_turkish", group: "world", type: "series", title: "Turkish", note: "Türkiye", tmdb: { path: "/discover/tv", media: "tv", params: { with_original_language: "tr", sort_by: "popularity.desc", "vote_count.gte": "20" } } },
  { id: "world_indian", group: "world", type: "movie", title: "Indian", note: "India", tmdb: { path: "/discover/movie", media: "movie", params: { with_original_language: "hi", sort_by: "popularity.desc", "vote_count.gte": "40" } } },
  { id: "world_japanese", group: "world", type: "series", title: "Japanese", note: "Japan", tmdb: { path: "/discover/tv", media: "tv", params: { with_original_language: "ja", sort_by: "popularity.desc", "vote_count.gte": "20" } } },
  { id: "world_spanish", group: "world", type: "movie", title: "Spanish", note: "España", tmdb: { path: "/discover/movie", media: "movie", params: { with_original_language: "es", sort_by: "popularity.desc", "vote_count.gte": "40" } } },
  { id: "world_french", group: "world", type: "movie", title: "French", note: "France", tmdb: { path: "/discover/movie", media: "movie", params: { with_original_language: "fr", sort_by: "popularity.desc", "vote_count.gte": "40" } } },
  { id: "world_arabic_intl", group: "world", type: "movie", title: "Arabic international", note: "Arabic", tmdb: { path: "/discover/movie", media: "movie", params: { with_original_language: "ar", sort_by: "popularity.desc", "vote_count.gte": "5" } } },
  { id: "world_documentary", group: "world", type: "movie", title: "Documentary", note: "Documentary", tmdb: { path: "/discover/movie", media: "movie", params: { with_genres: "99", sort_by: "popularity.desc", "vote_count.gte": "50" } } },
];

/* Generated genre/country rows: the library gets very large cheaply. */
const MOVIE_GENRES = [
  ["action", "Action", 28], ["comedy", "Comedy", 35], ["drama", "Drama", 18],
  ["horror", "Horror", 27], ["scifi", "Sci-Fi", 878], ["romance", "Romance", 10749],
  ["animation", "Animation", 16], ["thriller", "Thriller", 53], ["crime", "Crime", 80],
  ["family", "Family", 10751], ["mystery", "Mystery", 9648], ["adventure", "Adventure", 12],
  ["fantasy", "Fantasy", 14], ["war", "War", 10752], ["history", "History", 36],
  ["music", "Music", 10402], ["western", "Western", 37],
];
for (const [key, label, gid] of MOVIE_GENRES) {
  WORLD_ROWS.push({
    id: `world_m_${key}`, group: "world", type: "movie", title: label, note: "Genre",
    tmdb: { path: "/discover/movie", media: "movie", params: { with_genres: String(gid), sort_by: "popularity.desc", "vote_count.gte": "100" } },
  });
}

const TV_GENRES = [
  ["action", "Action series", 10759], ["comedy", "Comedy series", 35],
  ["drama", "Drama series", 18], ["mystery", "Mystery series", 9648],
  ["scifi", "Sci-Fi series", 10765], ["animation", "Animation series", 16],
  ["reality", "Reality shows", 10764],
];
for (const [key, label, gid] of TV_GENRES) {
  WORLD_ROWS.push({
    id: `world_tv_${key}`, group: "world", type: "series", title: label, note: "Genre",
    tmdb: { path: "/discover/tv", media: "tv", params: { with_genres: String(gid), sort_by: "popularity.desc", "vote_count.gte": "80" } },
  });
}

const COUNTRIES = [
  ["de", "DE", "German"], ["it", "IT", "Italian"], ["zh", "CN", "Chinese"], ["ru", "RU", "Russian"],
  ["pt", "PT", "Portuguese"], ["es", "ES", "Spanish"], ["mx", "MX", "Mexican"], ["th", "TH", "Thai"],
  ["id", "ID", "Indonesian"], ["tl", "PH", "Filipino"], ["da", "DK", "Danish"], ["nl", "NL", "Dutch"],
  ["pl", "PL", "Polish"], ["sv", "SE", "Swedish"],
];
for (const [code, cc, label] of COUNTRIES) {
  WORLD_ROWS.push({
    id: `world_c_${code}`, group: "world", type: "movie", title: label, note: "Country",
    tmdb: { path: "/discover/movie", media: "movie", params: { with_origin_country: cc, sort_by: "popularity.desc", "vote_count.gte": "40" } },
  });
}

/* Anime catalog via AniList (free, no key). */
const ANIME_ROWS = [
  { id: "anilist_trending", group: "anime", type: "series", title: "Trending anime worldwide", note: "AniList", anilist: { sort: "TRENDING_DESC" } },
  { id: "anilist_popular", group: "anime", type: "series", title: "Popular anime", note: "Popular", anilist: { sort: "POPULARITY_DESC" } },
  { id: "anilist_top", group: "anime", type: "series", title: "Top rated", note: "Top rated", anilist: { sort: "SCORE_DESC" } },
  { id: "anilist_action", group: "anime", type: "series", title: "Action anime", note: "Action", anilist: { sort: "POPULARITY_DESC", genre: "Action" } },
  { id: "anilist_romance", group: "anime", type: "series", title: "Romance anime", note: "Romance", anilist: { sort: "POPULARITY_DESC", genre: "Romance" } },
  { id: "anilist_comedy", group: "anime", type: "series", title: "Comedy anime", note: "Comedy", anilist: { sort: "POPULARITY_DESC", genre: "Comedy" } },
  { id: "anilist_fantasy", group: "anime", type: "series", title: "Fantasy anime", note: "Fantasy", anilist: { sort: "POPULARITY_DESC", genre: "Fantasy" } },
];

const ALL_ROWS = [...ROWS, ...WORLD_ROWS, ...ANIME_ROWS];

const SEARCH_ROWS = new Set(ROWS.map((r) => r.id));

/* ------------------------------------------------------------------ */
/* Providers                                                           */
/* ------------------------------------------------------------------ */

const PROVIDERS = {
  // Arabic-first: EgyDead (egydead.ca API) and EgyBest (egybesttv.net) only.
  // Both are tested end-to-end and cover the largest Arabic film libraries.
  movie: ["egydead", "egybest"],
  series: ["egydead", "egybest"],
  anime: ["anicli"],
};
for (const k of Object.keys(PROVIDERS)) PROVIDERS[k] = [...new Set(PROVIDERS[k])];

// Catalog ids left over from retired scrapers (akwam_, egybet_, …) resolve by
// title through the two live providers; no dead scraper is ever loaded.

/* Providers that keep failing are benched for a while instead of costing 8 s each time. */
const providerHealth = new Map();
const PROVIDER_COOLDOWN = 10 * 60 * 1000;

function providerReady(pid) {
  const h = providerHealth.get(pid);
  return !h || !h.until || Date.now() > h.until;
}

function providerOk(pid, ms) {
  providerHealth.set(pid, { fails: 0, until: 0, ms: ms || 0, ok: (providerHealth.get(pid)?.ok || 0) + 1 });
}

function providerFail(pid) {
  const h = providerHealth.get(pid) || { fails: 0, ok: 0 };
  h.fails = (h.fails || 0) + 1;
  if (h.fails >= 3) h.until = Date.now() + 3 * 60 * 1000;
  providerHealth.set(pid, h);
}

function providerRank(pid) {
  const order = PROVIDERS.movie;
  const i = order.indexOf(pid);
  return i === -1 ? 99 : i;
}

const providerCache = new Map();
function loadProvider(id) {
  if (providerCache.has(id)) return providerCache.get(id);
  let mod = null;
  try {
    mod = require(path.join(__dirname, "providers", `${id}.js`));
  } catch (err) {
    console.warn(`[provider] ${id}: ${err.message}`);
  }
  providerCache.set(id, mod);
  return mod;
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

const cache = new Map();
function capMap(map, max) {
  while (map.size > max) map.delete(map.keys().next().value);
}
const searchCache = new Map();
const smartCache = new Map();
const suggestCache = new Map();
const inflight = new Map();

async function fetchJson(url, { timeout = 12000, ttl = CATALOG_TTL } = {}) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttl) return hit.data;
  if (inflight.has(url)) return inflight.get(url);

  const p = (async () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: { "User-Agent": UA, Accept: "application/json" },
      });
      if (!res.ok) return hit ? hit.data : null;
      const data = await res.json();
      cache.set(url, { at: Date.now(), data });
      capMap(cache, 3000);
      return data;
    } catch {
      return hit ? hit.data : null;
    } finally {
      clearTimeout(t);
      inflight.delete(url);
    }
  })();

  inflight.set(url, p);
  return p;
}

const AR_DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;
function norm(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\u0131/g, "i")
    .replace(/\u0130/g, "i")
    .replace(/[\u0660-\u0669]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x0660 + 48))
    .replace(/[\u06F0-\u06F9]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x06F0 + 48))
    .replace(/\u0640/g, "")
    .replace(AR_DIACRITICS, "")
    .replace(/[\u0623\u0625\u0622\u0671]/g, "\u0627")
    .replace(/\u0649/g, "\u064a")
    .replace(/\u0629/g, "\u0647")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const STOP = new Set([
  "في", "من", "على", "عن", "مع", "الى", "إلى", "بعد", "قبل", "عام", "سنة",
  "حديث", "جديد", "افلام", "أفلام", "مسلسلات", "انمي", "أنمي", "مشاهده", "مشاهدة",
  "اون", "لاين", "مترجم", "مدبلج", "the", "a", "an", "of", "and", "movie",
  "film", "series", "show", "فيلم", "مسلسل",
]);

function normQuery(s) {
  return norm(s)
    .split(/\s+/)
    .map((w) => (w.length > 4 && /[\u0600-\u06FF]/.test(w) ? w.replace(/([\u0600-\u06FF])\1$/, "$1") : w))
    .join(" ");
}

const LOCAL_STORE_DIR = path.join(__dirname, "data", "nuvio-store");
// Full Nuvio store snapshots (data/store in the upstream repo) indexed by row id.
// They hold far more titles than the published 50-item catalog pages.
const LOCAL_ROW_FILES = {
  src_cinemana_movies: ["cinemana_newly_movies", "cinemana_mov_release_desc", "cinemana_mov_views_desc"],
  src_cinemana_series: ["cinemana_newly_series", "cinemana_ser_release_desc", "cinemana_ser_views_desc"],
  src_akwam_movies: ["akwam_latest_movies", "akwam_arabic_movies"],
  src_akwam_series: ["akwam_latest_series", "akwam_arabic_series"],
  src_aflaam_movies: ["aflaam_movies"],
  src_aflaam_series: ["aflaam_series"],
  src_3isk_series: ["3isk_turkish_series", "3isk_latest_episodes"],
  src_alooytv_series: ["alooy_latest_series", "alooy_gulf_ramadan", "alooy_arabic_ramadan", "alooy_turkish_series"],
  src_shahidwbas_series: ["shahidwbas_latest"],
  src_lodynet_series: ["lodynet_latest"],
  src_aia2tv_series: ["asia2tv_drama"],
  src_krmzy_series: ["krmzy_series"],
  src_5tv_series: ["5tv_featured"],
  src_qdrama_series: ["qdrama_series"],
  src_egybet_movies: ["egybet_movies"],
  src_egybet_series: ["egybet_series"],
  src_myseed_movies: ["myseed_movies"],
  src_myseed_series: ["myseed_series"],
  src_flixmomo_movies: ["flixmomo_movies"],
  src_flixmomo_series: ["flixmomo_series"],
  src_tuktukcima_movies: ["tuktukcima_recent"],
  src_aflamstream_movies: ["aflamstream_movies"],
  src_anim3rb_series: ["anim3rb_latest"],
  src_anime4up_series: ["anime4up_latest"],
  src_animerco_series: ["animerco_latest"],
  src_witanime_series: ["witanime_latest"],
  src_animephoenix_series: ["animephoenix_latest"],
  src_moviesdrive_movies: ["moviesdrive_movies"],
  src_moviesdrive_series: ["moviesdrive_series"],
  src_bollyflix_movies: ["bollyflix_movies"],
  src_bollyflix_series: ["bollyflix_series"],
  src_moviesmod_movies: ["moviesmod_movies"],
  src_moviesmod_series: ["moviesmod_series"],
  // Curated shelves that only exist in the store snapshots.
  alooy_gulf_ramadan: ["alooy_gulf_ramadan"],
  alooy_arabic_ramadan: ["alooy_arabic_ramadan"],
  alooy_turkish_series: ["alooy_turkish_series"],
  akwam_arabic_movies: ["akwam_arabic_movies"],
  akwam_arabic_series: ["akwam_arabic_series"],
  aflamstream_series: ["aflamstream_series"],
};
const localStoreCache = new Map();

function episodeBaseName(name) {
  return cleanReleaseName(String(name || ""))
    .replace(/\s*(?:الحلقة|الحلقه|حلقة|حلقه|Episode)\s*[\d\u0660-\u0669]+[\s\S]*$/i, " ")
    .replace(/\s*[-–|]\s*[^-–|]*$/," ")
    .replace(/^\s*(?:مشاهدة|مسلسل|فيلم)\s+/," ")
    .replace(/\s{2,}/g," ")
    .trim();
}
const EPISODE_FEED_ROWS = new Set(["src_qdrama_series", "src_shahidwbas_series", "src_3isk_series"]);

async function refreshStoreSnapshots() {
  let files = [];
  try { files = (await readdir(LOCAL_STORE_DIR)).filter((f) => f.endsWith(".json")); } catch { return 0; }
  let ok = 0;
  for (const file of files) {
    try {
      const res = await fetch(`${NUVIO}/data/store/${file}`, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) continue;
      const text = await res.text();
      const doc = JSON.parse(text);
      if (!Array.isArray(doc.items)) continue;
      const tmp = path.join(LOCAL_STORE_DIR, `${file}.tmp`);
      await writeFile(tmp, text, "utf8");
      await rename(tmp, path.join(LOCAL_STORE_DIR, file));
      ok += 1;
    } catch {}
  }
  if (ok) localStoreCache.clear();
  return ok;
}

async function localRowItems(rowId) {
  const files = LOCAL_ROW_FILES[rowId];
  if (!files) return null;
  if (localStoreCache.has(rowId)) return localStoreCache.get(rowId);
  const seen = new Set();
  let items = [];
  for (const file of files) {
    try {
      const doc = JSON.parse(await readFile(path.join(LOCAL_STORE_DIR, `${file}.json`), "utf8"));
      for (const it of doc.items || []) {
        if (!it?.id || seen.has(it.id)) continue;
        seen.add(it.id);
        items.push(it);
      }
    } catch {}
  }
  // Episode feeds (QDrama / ShahidWBas) publish one card per episode; keep one
  // card per series so browse/search show titles instead of episode spam.
  if (EPISODE_FEED_ROWS.has(rowId) && items.length) {
    const byName = new Map();
    for (const it of items) {
      const base = episodeBaseName(it.name) || it.name;
      if (!byName.has(base)) byName.set(base, { ...it, name: base });
    }
    items = [...byName.values()];
  }
  localStoreCache.set(rowId, items);
  return items;
}

async function catalogPage(type, id, skip = 0) {
  const local = await localRowItems(id);
  // On hosts where the local snapshot is absent, fall through to the
  // data-branch JSON instead of treating an empty local list as authoritative.
  if (local && local.length) return local.slice(skip, skip + PAGE);
  const base = `${NUVIO}/addon/catalog/${type}/${id}`;
  const url = skip > 0 ? `${base}/skip=${skip}.json` : `${base}.json`;
  const data = await fetchJson(url);
  return Array.isArray(data?.metas) ? data.metas : [];
}

const itemIndex = new Map();
function remember(items, group) {
  for (const it of items) {
    if (!it?.id) continue;
    if (group) it._group = group;
    itemIndex.set(it.id, it);
    if (itemIndex.size > 20000) itemIndex.delete(itemIndex.keys().next().value);
  }
}

function inferGroup(id, item) {
  if (item?._group) return item._group;
  const s = String(id || "");
  if (/^(mal:|anilist:)/i.test(s)) return "anime";
  if (/^(akwam_series|shahidwbas|3isk|alooy|krmzy|aia2tv|5tv|qdrama|egybet_series|myseed_series|cinemana_series|aflaam_series)/i.test(s)) return "series";
  if (/^(akwam_movie|myseed_|tuktuk|tuniflix|aflamstream|cinemana_)/i.test(s) || /_movies?$/i.test(s)) return "movie";
  return item?.type === "series" ? "series" : "movie";
}

function itemPayload(item) {
  return { ...publicItem(item), group: inferGroup(item?.id, item) };
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

const JUNK_ID = /^replaymatch_/i;
// Arabic has no \b, so match the word anywhere followed by a number.
const EPISODE_NAME = /(?:الحلقة|الحلقه|حلقة|حلقه|Episode)\s*[\d\u0660-\u0669]+/i;
const RELEASE_TAG = /\|\s*(?:480|720|1080|2160)p\b|\b(?:WEB[- ]?DL|WEBRip|BluRay|HDTV|HDCAM|Dual Audio|ESub|MSub)\b/i;
const junkItem = (it) => JUNK_ID.test(it?.id || "") || EPISODE_NAME.test(it?.name || "");

// Release names from Indian/aggregator sites embed quality, audio and size tags.
// Keep the title and drop the tags instead of hiding the whole row.
function cleanReleaseName(name) {
  let s = String(name || "");
  s = s.replace(/\[[^\]]*\]/g, " ").replace(/\{[^}]*\}/g, " ");
  s = s.replace(/\b(?:WEB[- ]?DL|WEBRip|BluRay|BDRip|HDTV|HDCAM|HDRip|DVDRip|PRE[- ]?DVD)\b/gi, " ");
  s = s.replace(/\b(?:ESubs?|MSubs?|Dual Audio|Multi Audio|ORG|English Audio|Korean Audio|Spanish Audio|Hindi Dubbed|x264|x265|HEVC|AAC|DD2\.0|DD5\.1|10bit|4K)\b/gi, " ");
  s = s.replace(/\b(?:480|540|720|1080|2160)p\b/gi, " ");
  s = s.replace(/\b(?:NETFLIX|AMAZON|AMZN|PRIME(?: VIDEO)?|DISNEY\+?|HULU|HBO(?: MAX)?|SONYLIV|ZEE5|HOTSTAR|JIOCINEMA|APPLE ?TV\+?)\b/gi, " ");
  s = s.replace(/\bWEB\s*Series\b/gi, " ");
  s = s.replace(/\(?(?:Ep|Episode)\s*\d+\s*Added\)?/gi, " ");
  s = s.replace(/\b\d+(?:\.\d+)?\s*(?:MB|GB)\b/gi, " ");
  s = s.replace(/\b(?:Full Movie|Full Series|Complete Series)\b/gi, " ");
  s = s.replace(/^\s*(?:مشاهدة|فيلم|مسلسل)\s+/i, " ");
  s = s.replace(/\(\s*\)/g, " ");
  s = s.replace(/\s*[|·]\s*(?=[|·]|$)/g, " ");
  s = s.replace(/\s{2,}/g, " ");
  s = s.replace(/[\s|·–-]+$/, "").replace(/[({\[]+$/, "").trim();
  return s || String(name || "");
}

const TITLE_DROP = new Set([
  "مسلسل", "فيلم", "مترجم", "مدبلج", "المترجم", "المدبلج", "الجزء", "مشاهدة",
  "series", "movie", "dubbed", "subtitled", "season",
]);

function titleKey(name) {
  return cleanReleaseName(name)
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\u0131/g, "i")
    .replace(/[\u0623\u0625\u0622\u0671]/g, "\u0627")
    .replace(/\u0649/g, "\u064a").replace(/\u0629/g, "\u0647")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w && !TITLE_DROP.has(w) && !/^ج\d+$/.test(w))
    .join("");
}

function itemKey(it) {
  const y = String(it?.releaseInfo || it?.year || "").slice(0, 4);
  const type = /series|tv/i.test(it?.type || "") ? "series" : "movie";
  return `${type}|${titleKey(it?.name)}|${/^\d{4}$/.test(y) ? y : ""}`;
}

function inferType(it) {
  const id = String(it?.id || "");
  if (/(?:^|_)series(?:__|_|$)/i.test(id) || /selary/i.test(id) || /episode/i.test(id)) return "series";
  if (/(?:^|_)movies?(?:__|_|$)/i.test(id) || /^film/i.test(id)) return "movie";
  return it?.type === "series" ? "series" : "movie";
}

function safeImageUrl(url) {
  const s = String(url || "").trim();
  if (!s || s.length > 2048) return "";
  if (!/^(?:https?:\/\/|\/(?!\/))/i.test(s)) return "";
  if (/["'<>\\\s]/.test(s)) return "";
  return s;
}

function publicItem(it) {
  const imdb = /^tt\d+$/i.test(it.id || "") ? it.id : it.imdb_id || "";
  return {
    id: it.id,
    imdb,
    type: inferType(it),
    name: cleanReleaseName(decodeEntities(it.name || "")),
    original: it.original || "",
    poster: safeImageUrl(it.poster),
    background: safeImageUrl(it.background || it.landscapePoster || it.poster),
    description: decodeEntities(it.description || ""),
    year: it.releaseInfo || it.year || "",
    rating: it.imdbRating || it.rating || "",
    genres: Array.isArray(it.genres) ? it.genres : [],
  };
}

/* ---------------- TMDB worldwide catalog ---------------- */

let GENRES = { movie: new Map(), tv: new Map() };
let GENRE_IDS = { movie: new Map(), tv: new Map() };
let genresReady = null;

function ensureGenres() {
  if (!genresReady) {
    genresReady = (async () => {
      try {
        const urls = [
          `${TMDB}/genre/movie/list?api_key=${TMDB_KEY}&language=${TMDB_LANG}`,
          `${TMDB}/genre/tv/list?api_key=${TMDB_KEY}&language=${TMDB_LANG}`,
          `${TMDB}/genre/movie/list?api_key=${TMDB_KEY}&language=en-US`,
          `${TMDB}/genre/tv/list?api_key=${TMDB_KEY}&language=en-US`,
        ];
        const [mAr, tAr, mEn, tEn] = await Promise.all(urls.map((u) => fetchJson(u, { ttl: 24 * 3600 * 1000 })));
        GENRES = {
          movie: new Map((mAr?.genres || []).map((g) => [g.id, g.name])),
          tv: new Map((tAr?.genres || []).map((g) => [g.id, g.name])),
        };
        GENRE_IDS = {
          movie: new Map((mEn?.genres || []).map((g) => [String(g.name).toLowerCase(), g.id])),
          tv: new Map((tEn?.genres || []).map((g) => [String(g.name).toLowerCase(), g.id])),
        };
      } catch {}
    })();
  }
  return genresReady;
}

function tmdbToItem(r, media) {
  if (!r || !r.id) return null;
  const isTv = media === "tv" || r.media_type === "tv";
  const map = isTv ? GENRES.tv : GENRES.movie;
  const genres = (r.genre_ids || []).map((id) => map.get(id)).filter(Boolean);
  return {
    id: String(r.id),
    tmdb: r.id,
    type: isTv ? "series" : "movie",
    name: r.title || r.name || r.original_title || r.original_name || "",
    original: r.original_title || r.original_name || "",
    poster: r.poster_path ? `${IMG}/w342${r.poster_path}` : "",
    background: r.backdrop_path ? `${IMG}/w780${r.backdrop_path}` : "",
    description: r.overview || "",
    releaseInfo: String(r.release_date || r.first_air_date || "").slice(0, 4),
    imdbRating: r.vote_average ? String(Number(r.vote_average).toFixed(1)) : "",
    genres,
    lang: r.original_language || "",
    popularity: Number(r.popularity) || 0,
    group: "world",
  };
}

async function tmdbPage(row, page) {
  await ensureGenres();
  const params = new URLSearchParams({
    api_key: TMDB_KEY,
    language: TMDB_LANG,
    page: String(Math.min(Math.max(page, 1), 500)),
    include_adult: "false",
    ...(row.tmdb.params || {}),
  });
  const data = await fetchJson(`${TMDB}${row.tmdb.path}?${params}`, { ttl: 30 * 60 * 1000 });
  return (data?.results || []).map((r) => tmdbToItem(r, row.tmdb.media)).filter(Boolean);
}

async function tmdbSearchType(q, media = "tv", page = 1, lang = TMDB_LANG) {
  if (!q) return [];
  await ensureGenres();
  const params = new URLSearchParams({
    api_key: TMDB_KEY,
    language: lang,
    query: q,
    page: String(page),
    include_adult: "false",
  });
  const endpoint = media === "movie" ? "movie" : "tv";
  const data = await fetchJson(`${TMDB}/search/${endpoint}?${params}`, { ttl: 10 * 60 * 1000 });
  return (data?.results || []).map((r) => tmdbToItem(r, media)).filter(Boolean);
}

async function tmdbSearch(q, page = 1) {
  await ensureGenres();
  const params = new URLSearchParams({
    api_key: TMDB_KEY,
    language: TMDB_LANG,
    query: q,
    page: String(page),
    include_adult: "false",
  });
  const data = await fetchJson(`${TMDB}/search/multi?${params}`, { ttl: 10 * 60 * 1000 });
  return (data?.results || [])
    .filter((r) => r.media_type !== "person")
    .map((r) => tmdbToItem(r, r.media_type))
    .filter(Boolean);
}

async function tmdbPersonSearch(q) {
  const params = new URLSearchParams({
    api_key: TMDB_KEY,
    language: TMDB_LANG,
    query: q,
    include_adult: "false",
  });
  const data = await fetchJson(`${TMDB}/search/person?${params}`, { ttl: 10 * 60 * 1000 });
  const wanted = norm(q);
  return (data?.results || [])
    .filter((p) => Number(p.popularity || 0) >= 1 || norm(p.name) === wanted)
    .sort((a, b) => Number(b.popularity || 0) - Number(a.popularity || 0))
    .slice(0, 4)
    .map((p) => ({
      id: p.id,
      name: p.name,
      profile: p.profile_path ? `${IMG}/w185${p.profile_path}` : "",
      known: p.known_for_department || "",
    }));
}

async function tmdbPersonCredits(personId) {
  if (!personId) return [];
  const d = await fetchJson(
    `${TMDB}/person/${personId}?api_key=${TMDB_KEY}&language=${TMDB_LANG}&append_to_response=combined_credits`,
    { ttl: META_TTL },
  );
  return (d?.combined_credits?.cast || [])
    .filter((c) => c.media_type === "movie" || c.media_type === "tv")
    .filter((c) => !(c.genre_ids || []).some((g) => g === 10767 || g === 10763 || g === 10764))
    .sort((a, b) => Number(b.popularity || 0) - Number(a.popularity || 0))
    .slice(0, 20)
    .map((c) => tmdbToItem(c, c.media_type))
    .filter(Boolean);
}

async function cinemetaSearch(q) {
  const out = [];
  for (const type of ["movie", "series"]) {
    try {
      const data = await fetchJson(
        `https://v3-cinemeta.strem.io/catalog/${type}/top/search=${encodeURIComponent(q)}.json`,
        { ttl: 10 * 60 * 1000 },
      );
      for (const m of data?.metas || []) {
        if (!m?.id || !/^tt\d+$/i.test(m.id)) continue;
        out.push({
          id: m.id,
          type: type === "series" ? "series" : "movie",
          name: m.name || "",
          poster: m.poster || "",
          background: m.background || m.poster || "",
          description: m.description || "",
          releaseInfo: String(m.releaseInfo || m.year || "").slice(0, 4),
          imdbRating: m.imdbRating || "",
          genres: Array.isArray(m.genres) ? m.genres : [],
          tmdb: null,
          group: "world",
        });
      }
    } catch {}
  }
  return out;
}

async function tmdbItemById(id, type) {
  await ensureGenres();
  const media = type === "series" ? "tv" : "movie";
  const d = await fetchJson(`${TMDB}/${media}/${id}?api_key=${TMDB_KEY}&language=${TMDB_LANG}`, { ttl: META_TTL });
  if (!d) return null;
  return tmdbToItem({ ...d, genre_ids: (d.genres || []).map((g) => g.id) }, media);
}

async function imdbFromTmdb(id, type) {
  if (!/^\d+$/.test(String(id))) return /^tt\d+$/i.test(String(id)) ? String(id) : "";
  const media = type === "series" ? "tv" : "movie";
  const d = await fetchJson(`${TMDB}/${media}/${id}/external_ids?api_key=${TMDB_KEY}`, { ttl: META_TTL });
  return d?.imdb_id || "";
}

async function resolveTmdbId(id, type) {
  if (/^tt\d+$/i.test(String(id))) {
    const found = await tmdbFind(id);
    return found ? { tmdb: found.tmdb, media: found.media } : null;
  }
  if (/^\d+$/.test(String(id))) return { tmdb: String(id), media: type === "series" ? "tv" : "movie" };
  return null;
}

function genreId(name, media) {
  const map = GENRE_IDS[media] || GENRE_IDS.movie;
  const target = String(name || "").toLowerCase().trim();
  if (!target) return null;
  if (map.has(target)) return map.get(target);
  for (const [label, id] of map.entries()) {
    if (label.includes(target) || target.includes(label)) return id;
  }
  return null;
}

async function tmdbFiltered({
  type = "any",
  genres = [],
  language = "",
  yearFrom = null,
  yearTo = null,
  pages = 2,
  startPage = 1,
  sort = "popularity",
} = {}) {
  await ensureGenres();
  const mediaList = type === "movie" ? ["movie"] : type === "series" ? ["tv"] : ["movie", "tv"];
  const out = [];

  for (const media of mediaList) {
    const gids = genres.map((g) => genreId(g, media)).filter(Boolean);
    // A genre TMDB only knows for movies (e.g. Horror on TV) must not return
    // unfiltered popular TV just because with_genres was omitted.
    if (genres.length && !gids.length) continue;

    for (let page = startPage; page < startPage + pages; page++) {
      const sortBy =
        sort === "az"
          ? media === "movie" ? "original_title.asc" : "name.asc"
          : sort === "rating"
            ? "vote_average.desc"
            : sort === "newest"
              ? media === "movie" ? "primary_release_date.desc" : "first_air_date.desc"
              : "popularity.desc";
      const params = new URLSearchParams({
        api_key: TMDB_KEY,
        language: TMDB_LANG,
        page: String(page),
        sort_by: sortBy,
        include_adult: "false",
        "vote_count.gte": sort === "rating" ? "50" : "20",
      });
      if (gids.length) params.set("with_genres", gids.join(","));
      if (language) params.set("with_original_language", language);
      if (yearFrom) params.set(media === "movie" ? "primary_release_date.gte" : "first_air_date.gte", `${yearFrom}-01-01`);
      if (yearTo) params.set(media === "movie" ? "primary_release_date.lte" : "first_air_date.lte", `${yearTo}-12-31`);

      const data = await fetchJson(`${TMDB}/discover/${media}?${params}`, { ttl: 30 * 60 * 1000 });
      for (const r of data?.results || []) {
        const item = tmdbToItem(r, media);
        if (item) out.push(item);
      }
    }
  }
  return out;
}

const ANILIST = "https://graphql.anilist.co";
const ANILIST_QUERY = `query($page:Int,$perPage:Int,$sort:[MediaSort],$genre:String){
  Page(page:$page,perPage:$perPage){
    media(type:ANIME, sort:$sort, genre:$genre, isAdult:false){
      id idMal title{romaji english native}
      coverImage{extraLarge large} bannerImage
      description(asHtml:false) seasonYear averageScore genres format
    }
  }
}`;

async function anilistPage(row, page) {
  try {
    const res = await fetch(ANILIST, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        query: ANILIST_QUERY,
        variables: {
          page: Math.min(Math.max(page, 1), 500),
          perPage: 25,
          sort: [row.anilist.sort || "POPULARITY_DESC"],
          genre: row.anilist.genre || null,
        },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const list = data?.data?.Page?.media || [];
    return list
      .filter((m) => m.idMal)
      .map((m) => ({
        id: `mal:${m.idMal}`,
        mal: m.idMal,
        type: m.format === "MOVIE" ? "movie" : "series",
        name: m.title?.english || m.title?.romaji || m.title?.native || "",
        poster: m.coverImage?.extraLarge || m.coverImage?.large || "",
        background: m.bannerImage || m.coverImage?.extraLarge || "",
        description: String(m.description || "").replace(/<[^>]+>/g, "").slice(0, 700),
        releaseInfo: m.seasonYear ? String(m.seasonYear) : "",
        imdbRating: m.averageScore ? (m.averageScore / 10).toFixed(1) : "",
        genres: m.genres || [],
        lang: "ja",
        group: "anime",
      }));
  } catch {
    return [];
  }
}

const ANILIST_ONE = `query($id:Int,$idMal:Int){
  Media(id:$id, idMal:$idMal, type:ANIME){
    id idMal title{romaji english native}
    coverImage{extraLarge large} bannerImage
    description(asHtml:false) seasonYear averageScore genres format
  }
}`;

async function anilistMedia({ id, idMal }) {
  try {
    const res = await fetch(ANILIST, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query: ANILIST_ONE, variables: { id: id || null, idMal: idMal || null } }),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.data?.Media || null;
  } catch {
    return null;
  }
}

const AKO_BASE = "https://akotv.sweenyxq.me";
async function akoCatalogPage(type, catalogId, skip = 0) {
  const url = `${AKO_BASE}/catalog/${type}/${catalogId}${skip > 0 ? `/skip=${skip}` : ""}.json`;
  const data = await fetchJson(url, { ttl: 10 * 60 * 1000 });
  return (Array.isArray(data?.metas) ? data.metas : []).map((m) => ({
    id: `ako_${m.id}`,
    type: type === "series" ? "series" : "movie",
    name: m.name || "",
    poster: m.poster || "",
    background: m.background || m.poster || "",
    description: m.description || "",
    releaseInfo: String(m.releaseInfo || m.year || "").slice(0, 4),
    imdbRating: m.imdbRating || "",
    genres: Array.isArray(m.genres) ? m.genres : Array.isArray(m.genre) ? m.genre : [],
    tmdb: null,
  }));
}

const KRTOON_BASE = "https://krtoonzaman.albranmaze7.workers.dev";
async function krtoonCatalogPage(type, catalogId, skip = 0) {
  const url = `${KRTOON_BASE}/catalog/${type}/${catalogId}${skip > 0 ? `/skip=${skip}` : ""}.json`;
  const data = await fetchJson(url, { ttl: 10 * 60 * 1000 });
  return (Array.isArray(data?.metas) ? data.metas : []).map((m) => {
    const info = String(m.releaseInfo || "");
    const year = info.match(/\d{4}/)?.[0] || "";
    const rating = info.match(/★\s*([\d.]+)/)?.[1] || "";
    return {
      id: `krtoon_${m.id}`,
      type: type === "series" ? "series" : "movie",
      name: m.name || "",
      poster: m.poster || "",
      background: m.background || m.poster || "",
      description: m.description || "",
      releaseInfo: year,
      imdbRating: rating,
      genres: Array.isArray(m.genres) ? m.genres : [],
      tmdb: null,
    };
  });
}

async function fetchRowPage(row, skip) {
  if (row.krtoon) return krtoonCatalogPage(row.krtoon.type, row.krtoon.id, skip);
  if (row.ako) return akoCatalogPage(row.ako.type, row.ako.id, skip);
  if (row.tmdb) return tmdbPage(row, Math.floor(skip / PAGE) + 1);
  if (row.anilist) return anilistPage(row, Math.floor(skip / PAGE) + 1);
  return catalogPage(row.type, row.id, skip);
}

/* ------------------------------------------------------------------ */
/* Browse / search                                                     */
/* ------------------------------------------------------------------ */

const browseCache = new Map();

async function browseGroup(group = "world", page = 0) {
  const BROWSE_MAX_PAGE = 79; // 80 pages, then "end of list"
  const cacheKey = `${group}:${page}`;
  const cached = browseCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 60_000) return cached.data;
  if (page > BROWSE_MAX_PAGE) return { items: [], page, hasMore: false };
  const rows = ALL_ROWS.filter((r) => r.group === group);
  const skip = page * PAGE;
  const lists = await Promise.all(rows.map((r) => fetchRowPage(r, skip)));

  const seen = new Set();
  const titleYears = new Map();
  const items = [];
  let hasMore = false;

  lists.forEach((list, i) => {
    if (rows[i]?.tmdb || rows[i]?.anilist) {
      if (page < BROWSE_MAX_PAGE) hasMore = true;
    } else if (list.length >= PAGE && page < BROWSE_MAX_PAGE) {
      hasMore = true;
    }
    for (const it of list) {
      if (!it?.id || seen.has(it.id) || junkItem(it)) continue;
      const type = /series|tv/i.test(it.type || "") ? "series" : "movie";
      const base = `${type}|${titleKey(it.name)}`;
      const y = String(it.releaseInfo || it.year || "").slice(0, 4);
      const year = /^\d{4}$/.test(y) ? y : "";
      if (base !== `${type}|`) {
        const years = titleYears.get(base);
        if (!years) titleYears.set(base, [year]);
        else if (!year || years.includes("") || years.includes(year)) continue;
        else years.push(year);
      }
      seen.add(it.id);
      items.push(it);
    }
  });

  // Native catalogs are finite (usually 250 items). Once they are exhausted,
  // keep movie/series shelves alive with TMDB discovery instead of dead-ending.
  if ((group === "movie" || group === "series") && page >= 4) {
    try {
      const more = await tmdbFiltered({
        type: group === "movie" ? "movie" : "series",
        genres: [],
        language: "",
        yearFrom: null,
        yearTo: null,
        pages: 1,
        startPage: page + 1,
        sort: "popular",
      });
      for (const it of more) {
        if (!it?.id || seen.has(it.id) || junkItem(it)) continue;
        seen.add(it.id);
        items.push(it);
      }
      if (more.length) hasMore = true;
    } catch {}
  }

  remember(items, group);
  const data = {
    items: items.map((it) => ({ ...publicItem(it), group, tmdb: it.tmdb || null })),
    page,
    hasMore: hasMore && items.length > 0 && page < BROWSE_MAX_PAGE,
  };
  if (browseCache.size > 100) browseCache.clear();
  browseCache.set(cacheKey, { at: Date.now(), data });
  return data;
}

function decodeSlug(id) {
  let value = String(id || "").replace(/~([0-9a-f]{2})/gi, "%$1");
  try { value = decodeURIComponent(value); } catch {}
  return value.replace(/[_\-]+/g, " ").replace(/\b(series|movie|watch|php|embed)\b/gi, " ");
}

const SEARCH_INDEX_FILE = path.join(__dirname, "data", "search-index.json");
let searchIndex = [];
let searchIndexAt = 0;
let searchIndexBuild = null;

try {
  const doc = JSON.parse(readFileSync(SEARCH_INDEX_FILE, "utf8"));
  if (Array.isArray(doc?.items) && doc.items.length) {
    searchIndex = doc.items;
    searchIndexAt = Number(doc.at) || 0;
  }
} catch {}

function indexTokens(query) {
  return String(query || "")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 1 && !STOP.has(t));
}

function matchesIndex(item, query, tokens) {
  if (!item?.key) return false;
  if (item.key.includes(query)) return true;
  return tokens.length > 0 && tokensMatchText(item.key, tokens);
}

let suggestDocs = [];
let suggestDocsAt = 0;
function ensureSuggestDocs() {
  if (suggestDocs.length && suggestDocsAt === searchIndexAt) return suggestDocs;
  suggestDocs = searchIndex.map((it) => ({
    it,
    n: norm(it.name || ""),
    alt: norm(it.original || ""),
    key: it.key || "",
  }));
  suggestDocsAt = searchIndexAt;
  return suggestDocs;
}

async function buildSearchIndex() {
  if (searchIndexBuild) return searchIndexBuild;
  searchIndexBuild = (async () => {
    const out = [];
    const seen = new Map();
    let cursor = 0;
    const rows = [...ALL_ROWS];
    const addList = (list, row) => {
      for (const it of list) {
        if (!it?.id || junkItem(it)) continue;
        const dup = seen.get(it.id);
        if (dup) {
          if (!dup.groups.includes(row.group)) dup.groups.push(row.group);
          continue;
        }
        const pub = publicItem(it);
        const itemGroup = row.group === "anime"
          ? "anime"
          : pub.type === "series" ? "series" : pub.type === "movie" ? "movie" : row.group;
        const item = {
          ...pub,
          original: it.original || "",
          popularity: Number(it.popularity) || 0,
          _group: itemGroup,
          groups: [itemGroup, row.group].filter((g, i, a) => a.indexOf(g) === i),
          tmdb: it.tmdb || null,
          key: norm(`${pub.name} ${it.original || ""} ${pub.year || ""} ${pub.description} ${it.id || ""} ${decodeSlug(it.id)}`),
        };
        seen.set(it.id, item);
        out.push(item);
      }
    };
    const jobs = rows.map((row) => async () => {
      // Local store rows are indexed in full (they hold thousands of titles).
      const local = await localRowItems(row.id);
      if (local && local.length) {
        for (let i = 0; i < local.length; i += PAGE) addList(local.slice(i, i + PAGE), row);
        return;
      }
      // TMDB/AniList rows get 3 pages; remote provider rows 5 pages (250 items).
      const skips = row.tmdb || row.anilist
        ? [0, PAGE, PAGE * 2]
        : [0, PAGE, PAGE * 2, PAGE * 3, PAGE * 4];
      for (const skip of skips) {
        let list = [];
        try {
          list = await withTimeout(fetchRowPage(row, skip), 9000);
        } catch {
          list = [];
        }
        addList(list, row);
      }
    });
    const worker = async () => {
      while (cursor < jobs.length) await jobs[cursor++]().catch(() => {});
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    // Never replace a healthy index with a partial scrape.
    if (out.length >= 300 && (out.length >= searchIndex.length * 0.6 || !searchIndex.length)) {
      const tmp = `${SEARCH_INDEX_FILE}.tmp`;
      await writeFile(tmp, JSON.stringify({ at: Date.now(), items: out }), "utf8").catch(() => {});
      await rename(tmp, SEARCH_INDEX_FILE).catch(() => {});
      searchIndex = out;
      searchIndexAt = Date.now();
    }
    searchIndexBuild = null;
    return out;
  })().catch(() => {
    searchIndexBuild = null;
    return searchIndex;
  });
  return searchIndexBuild;
}

async function searchRows(query, { perRowPages = 1, maxRows = 0, timeoutMs = 4000 } = {}) {
  let rows = [...ROWS, ...ANIME_ROWS].filter((r) => SEARCH_ROWS.has(r.id) || ANIME_ROWS.includes(r));
  const priority = (id) => (/akwam|cinemana|arabic_latest|alooy|aflaam|flixmomo|3isk|myseed|egybet|aia2tv/.test(id) ? 0 : 1);
  rows.sort((a, b) => priority(a.id) - priority(b.id));
  if (maxRows > 0) rows = rows.slice(0, maxRows);
  const jobs = [];
  for (const r of rows) {
    if (r.anilist || r.tmdb) continue;
    for (let p = 0; p < perRowPages; p++) jobs.push(withTimeout(catalogPage(r.type, r.id, p * PAGE), timeoutMs));
  }
  const lists = await Promise.all(jobs);
  const all = lists.flat();
  remember(all);
  return all.filter((it) => !junkItem(it));
}

/* ------------------------------------------------------------------ */
/* NVIDIA smart search                                                 */
/* ------------------------------------------------------------------ */

const GENRES_AR = {
  action: ["اكشن", "أكشن", "حركة", "action"],
  drama: ["دراما", "drama"],
  comedy: ["كوميدي", "كوميديا", "comedy"],
  horror: ["رعب", "horror"],
  "sci-fi": ["خيال علمي", "sci-fi", "science fiction"],
  romance: ["رومانسي", "رومانسية", "romance"],
  crime: ["جريمة", "crime"],
  thriller: ["اثارة", "إثارة", "thriller"],
  animation: ["انيميشن", "رسوم متحركة", "animation"],
  anime: ["انمي", "أنمي", "anime"],
  documentary: ["وثائقي", "documentary"],
  family: ["عائلي", "family"],
  mystery: ["غموض", "mystery"],
  adventure: ["مغامرة", "adventure"],
};

const LANGS = [
  [/(امريكي|أمريكي|american|english|انجليزي|إنجليزي)/i, "en"],
  [/(كوري|korean)/i, "ko"],
  [/(تركي|turkish)/i, "tr"],
  [/(هندي|hindi|bollywood)/i, "hi"],
  [/(ياباني|japanese)/i, "ja"],
  [/(اسباني|إسباني|spanish)/i, "es"],
  [/(فرنسي|french)/i, "fr"],
  [/(صيني|chinese)/i, "zh"],
  [/(ايطالي|إيطالي|italian)/i, "it"],
  [/(الماني|ألماني|german)/i, "de"],
  [/(عربي|arabic)/i, "ar"],
];

function searchVariants(raw) {
  const value = String(raw || "").trim();
  const set = new Set([value]);
  if (/\s/.test(value)) set.add(value.replace(/\s+/g, ""));
  const swaps = [["ج", "غ"], ["غ", "ج"], ["ي", "ى"], ["ى", "ي"], ["ة", "ه"], ["ه", "ة"], ["أ", "ا"], ["إ", "ا"], ["آ", "ا"]];
  for (const [from, to] of swaps) {
    if (value.includes(from)) set.add(value.split(from).join(to));
  }
  // Bare alefs are common when typing without a keyboard hamza: add the
  // hamza-above form for every word-initial alef (TMDB indexes "أبيض", not "ابيض").
  const hamzated = value.replace(/(^|\s)\u0627/g, "$1\u0623");
  if (hamzated !== value) set.add(hamzated);
  // Definite article is often dropped when typing: "هيبة" -> "الهيبة".
  if (!/\s/.test(value) && value.length > 2) {
    if (value.startsWith("ال")) set.add(value.slice(2));
    else set.add(`ال${value}`);
  }
  // Strip filler words and years ("قيامة عثمان مترجم", "khel khel mein 2024").
  const cleaned = value
    .split(/\s+/)
    .filter((w) => w && !STOP.has(norm(w)) && !/^(19|20)\d{2}$/.test(w))
    .join(" ");
  if (cleaned && cleaned !== value) set.add(cleaned);
  // Arabic double-letter typo: "الاختيارر" -> "الاختيار".
  const arTypo = value
    .split(/\s+/)
    .map((w) => (w.length > 4 && /[\u0600-\u06FF]/.test(w) ? w.replace(/([\u0600-\u06FF])\1$/, "$1") : w))
    .join(" ");
  if (arTypo !== value) set.add(arTypo);
  // Arabic conjunction: "واسود" -> "اسود" ("حب ابيض واسود" -> "حب ابيض اسود").
  const deWaw = value.replace(/(^|\s)و(?=[^\s]{3,})/g, "$1");
  if (deWaw !== value) {
    set.add(deWaw);
    set.add(deWaw.replace(/(^|\s)\u0627/g, "$1\u0623"));
  }
  return [...set].filter(Boolean).slice(0, 8);
}

function localParse(q) {
  const raw = String(q || "");
  const years = [...raw.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => Number(m[0])).sort((a, b) => a - b);
  const flat = norm(raw);

  let type = "any";
  if (/انمي|أنمي|anime/.test(raw)) type = "anime";
  else if (/مسلسل|series|show|دراما تلفزيونية/.test(raw)) type = "series";
  else if (/فيلم|movie|film/.test(raw)) type = "movie";

  let language = "";
  for (const [re, code] of LANGS) if (re.test(raw)) { language = code; break; }

  const genres = [];
  for (const [key, words] of Object.entries(GENRES_AR)) {
    if (words.some((w) => flat.includes(norm(w)))) genres.push(key);
  }

  const keywords = flat
    .split(/\s+/)
    .filter((w) =>
      w &&
      w.length > 1 &&
      !STOP.has(w) &&
      !/^(19|20)\d{2}$/.test(w) &&
      !LANGS.some(([re]) => re.test(w)) &&
      !genres.some((g) => GENRES_AR[g].some((x) => norm(x) === w)),
    );

  return {
    keywords,
    type,
    genres,
    language: language || null,
    yearFrom: years.length ? Math.min(...years) : null,
    yearTo: /بعد|after|since|منذ/.test(raw) ? null : years.length ? Math.max(...years) : null,
    sort: /احدث|أحدث|latest|new/.test(raw) ? "newest" : "relevance",
  };
}

function itemText(it) {
  const slug = /^\d+$/.test(String(it.id || "")) ? "" : decodeSlug(it.id);
  return `${it.name || ""} ${it.description || ""} ${(it.genres || []).join(" ")} ${slug}`.slice(0, 700);
}

// Arabic searchers often omit the conjunction "و" or the article "ال".
// Compare each token with and without those prefixes.
function tokenForms(token) {
  const forms = [token];
  const noWaw = token.replace(/^و(?=.{3,})/, "");
  if (noWaw !== token) forms.push(noWaw);
  const noAl = token.replace(/^ال(?=.{2,})/, "");
  if (noAl !== token) forms.push(noAl);
  // "هيبة" should also find "الهيبة".
  if (!token.startsWith("ال") && token.length > 2) forms.push(`ال${token}`);
  return forms;
}

function tokensMatchText(text, tokens) {
  return tokens.every((t) => tokenForms(t).some((form) => text.includes(form)));
}

function matchesFilters(it, f) {
  const flat = norm(itemText(it));
  const year = Number(String(it.releaseInfo || it.year || "").match(/\d{4}/)?.[0] || 0);

  if (f.type && f.type !== "any") {
    const want = f.type === "anime" ? "series" : f.type;
    if (it.type && it.type !== want) return false;
  }
  if (f.language) {
    if (!it.lang || it.lang !== f.language) return false;
  }
  if (f.yearFrom && year && year < f.yearFrom) return false;
  if (f.yearTo && year && year > f.yearTo) return false;
  if (Array.isArray(f.genres) && f.genres.length) {
    const hit = f.genres.some((g) => (GENRES_AR[g] || [g]).some((w) => flat.includes(norm(w))));
    if (!hit) return false;
  }
  if (Array.isArray(f.keywords) && f.keywords.length) {
    const hit = f.keywords.some((k) => flat.includes(norm(k)));
    if (!hit) return false;
  }
  return true;
}

function scoreItem(it, f) {
  const flat = norm(itemText(it));
  let s = 0;
  for (const k of f.keywords || []) if (flat.includes(norm(k))) s += 8;
  for (const g of f.genres || []) if ((GENRES_AR[g] || [g]).some((w) => flat.includes(norm(w)))) s += 4;
  const r = Number(String(it.imdbRating || "").replace(/[^\d.]/g, ""));
  if (Number.isFinite(r)) s += r / 2;
  if ((it.description || "").length > 120) s += 1;
  return s;
}

async function nvChat(messages, { maxTokens = 900, temperature = 0.1, models = null, timeoutMs = 12000 } = {}) {
  if (!NV_KEY) return null;
  const chain = allowedNvidiaModels(models || NV_MODEL_CHAIN);
  for (const model of chain) {
    try {
      const res = await fetch(`${NV_BASE}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${NV_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const out = data?.choices?.[0]?.message?.content;
      if (out && String(out).trim()) return String(out);
    } catch {}
  }
  return null;
}

async function nvEmbed(texts, inputType) {
  if (!NV_KEY || !texts.length) return null;
  try {
    const res = await fetch(`${NV_BASE}/embeddings`, {
      method: "POST",
      headers: { Authorization: `Bearer ${NV_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: NV_EMBED, input: texts, input_type: inputType, modality: "text" }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data?.data || []).map((d) => d.embedding);
  } catch {
    return null;
  }
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/* ------------------------------------------------------------------ */
/* Novel chapter translation (English → Arabic)                        */
/* ------------------------------------------------------------------ */

class TranslationProviderError extends Error {
  constructor(message, { code = "TRANSLATION_PROVIDER", status = 0, retryable = false, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = "TranslationProviderError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function translationError(status) {
  if (status === 401 || status === 403) {
    return new TranslationProviderError("The configured NVIDIA key cannot access the translation model.", {
      code: "TRANSLATION_AUTH", status,
    });
  }
  if (status === 429) {
    return new TranslationProviderError("The translation service is rate limited. Try again shortly.", {
      code: "TRANSLATION_RATE_LIMIT", status, retryable: true,
    });
  }
  if (shouldRetryStatus(status)) {
    return new TranslationProviderError("The translation service is temporarily unavailable.", {
      code: "TRANSLATION_PROVIDER", status, retryable: true,
    });
  }
  return new TranslationProviderError("The translation request was rejected.", {
    code: "TRANSLATION_REQUEST", status,
  });
}

/* NVIDIA's hosted models go down on their side ("DEGRADED function cannot be
   invoked", 404 "Not found for account", 5xx, timeouts). Translation then fell
   over completely. Try the configured model first, then the fallbacks, and skip
   a model that just failed this way for 10 minutes. */
const NV_TRANSLATION_FALLBACKS = allowedNvidiaModels(
  (process.env.NVIDIA_TRANSLATION_FALLBACKS || "nvidia/nemotron-3-ultra-550b-a55b,thinkingmachines/inkling-2-small")
    .split(",").map((m) => m.trim()).filter(Boolean),
);
const NV_TRANSLATION_CHAIN = allowedNvidiaModels([NV_TRANSLATION_MODEL, ...NV_TRANSLATION_FALLBACKS, ...NV_ALLOWED_MODELS]);
const nvModelDownUntil = new Map();

function modelUnavailable(error) {
  return error instanceof TranslationProviderError && error.code === "TRANSLATION_MODEL_DOWN";
}

async function nvTranslationRequest(messages) {
  const now = Date.now();
  const live = NV_TRANSLATION_CHAIN.filter((m) => (nvModelDownUntil.get(m) || 0) <= now);
  const chain = live.length ? live : NV_TRANSLATION_CHAIN;
  let lastError = null;
  for (const model of chain) {
    try {
      const result = await nvTranslationModelRequest(model, messages);
      const problem = scriptProblem(result.content);
      if (problem) {
        // Not down, just bad at this text: try the next model, don't bench it.
        lastError = new TranslationProviderError("The translation came back in the wrong language.", { code: "TRANSLATION_BAD_SCRIPT", retryable: true });
        console.warn(`[translate] model ${model} returned ${problem} text; trying the next one`);
        continue;
      }
      nvModelDownUntil.delete(model);
      return { ...result, model };
    } catch (error) {
      lastError = error;
      if (!modelUnavailable(error) && error?.code !== "TRANSLATION_TIMEOUT") throw error;
      nvModelDownUntil.set(model, Date.now() + 10 * 60 * 1000);
      console.warn(`[translate] model ${model} unavailable (${error.status || error.code}); trying the next one`);
    }
  }
  throw lastError || new TranslationProviderError("No translation model is available.", { code: "TRANSLATION_PROVIDER", retryable: true });
}

async function nvTranslationModelRequest(model, messages, { fallbackNoReasoning = false } = {}) {
  const body = buildNvidiaBody({
    model,
    messages,
    stream: false,
    fallbackNoReasoning,
  });
  let response;
  try {
    response = await fetch(`${NV_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${NV_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(model === NV_TRANSLATION_MODEL && NV_TRANSLATION_CHAIN.length > 1 ? 90000 : 180000),
    });
  } catch (error) {
    throw new TranslationProviderError(
      error?.name === "TimeoutError" ? "The translation request timed out." : "Could not reach the translation service.",
      { code: "TRANSLATION_TIMEOUT", retryable: true },
    );
  }
  const raw = await response.text();
  if (!response.ok) {
    // Some NVIDIA deployments expose enable_thinking only through
    // chat_template_kwargs. Use the documented equivalent once.
    if (response.status === 400 && !fallbackNoReasoning && /reasoning_effort|chat_template_kwargs|enable_thinking/i.test(raw)) {
      return nvTranslationModelRequest(model, messages, { fallbackNoReasoning: true });
    }
    if (/DEGRADED|cannot be invoked|Not found for account|function.*not found/i.test(raw) || response.status === 404 || response.status >= 500) {
      throw new TranslationProviderError("This translation model is unavailable right now.", {
        code: "TRANSLATION_MODEL_DOWN", status: response.status, retryable: true,
      });
    }
    const failure = translationError(response.status);
    failure.retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    throw failure;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new TranslationProviderError("The translation service returned invalid JSON.", {
      code: "TRANSLATION_PROVIDER", status: response.status, retryable: true,
    });
  }
  const choice = data?.choices?.[0];
  return {
    content: String(choice?.message?.content || "").trim(),
    finishReason: String(choice?.finish_reason || ""),
    requestId: String(data?.id || response.headers.get("x-request-id") || ""),
  };
}

async function requestTranslationSegment(messages, meta) {
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const started = Date.now();
    try {
      const value = await nvTranslationRequest(messages);
      meta.modelsUsed?.add(value.model);
      console.log(`[translate] ${meta.novelId}/${meta.chapter} segment ${meta.segment}/${meta.totalSegments} ok model=${value.model} attempt=${attempt} ms=${Date.now() - started}`);
      return value;
    } catch (error) {
      lastError = error;
      const retryable = error instanceof TranslationProviderError && error.retryable;
      console.warn(`[translate] ${meta.novelId}/${meta.chapter} segment ${meta.segment}/${meta.totalSegments} failed attempt=${attempt} code=${error?.code || "unknown"} status=${error?.status || 0}`);
      if (!retryable || attempt === 3) break;
      const wait = error.retryAfterMs || Math.min(12000, 800 * (2 ** (attempt - 1)));
      await sleep(wait);
    }
  }
  throw lastError || new TranslationProviderError("Translation failed.", { code: "TRANSLATION_PROVIDER" });
}

async function translateBlockChunk(chunk, meta, previousEnglish, previousArabic, depth = 0) {
  const sourceText = serializeBlocks(chunk);
  if (!sourceText.trim()) return [];
  const messages = [
    { role: "system", content: TRANSLATION_SYSTEM_PROMPT },
    {
      role: "user",
      content: buildUserMessage({
        novelTitle: meta.novelTitle,
        chapterTitle: meta.chapterTitle,
        sourceText,
        previousEnglish,
        previousArabic,
        segment: meta.segment,
        totalSegments: meta.totalSegments,
      }),
    },
  ];
  const result = await requestTranslationSegment(messages, meta);
  const valid = validateTranslation({
    text: result.content,
    finishReason: result.finishReason,
    sourceChars: sourceText.length,
    sourceText,
  });
  if (!valid.ok) {
    if (valid.code === "TRANSLATION_TRUNCATED" && depth < 2) {
      const pieces = chunk.length > 1
        ? [chunk.slice(0, Math.ceil(chunk.length / 2)), chunk.slice(Math.ceil(chunk.length / 2))]
        : chunkBlocks(chunk, Math.max(2000, Math.floor(TRANSLATION_CHUNK_CHARS / 2)));
      if (pieces.length > 1) {
        const output = [];
        let englishContext = previousEnglish;
        let arabicContext = previousArabic;
        for (const piece of pieces) {
          const part = await translateBlockChunk(piece, meta, englishContext, arabicContext, depth + 1);
          output.push(...part);
          englishContext = serializeBlocks(piece).slice(-900);
          arabicContext = serializeBlocks(part).slice(-900);
        }
        return output;
      }
    }
    throw new TranslationProviderError(valid.message, { code: valid.code });
  }
  const blocks = parseTranslatedBlocks(result.content, chunk);
  if (!blocks.length) {
    throw new TranslationProviderError("The translation service returned no readable text.", {
      code: "TRANSLATION_EMPTY",
    });
  }
  return blocks;
}

function publicTranslation(record) {
  return {
    id: record.id,
    status: record.status,
    kind: record.kind,
    source: record.source,
    novelId: record.novelId,
    chapter: record.chapter,
    targetLang: record.targetLang,
    novelTitle: record.novelTitle || "",
    chapterTitle: record.chapterTitle || "",
    blocks: record.blocks,
    paragraphs: record.paragraphs,
    text: record.text,
    createdAt: record.createdAt,
  };
}

async function mapPool(items, limit, worker) {
  const list = [...items];
  const out = new Array(list.length);
  let next = 0;
  async function run() {
    while (next < list.length) {
      const index = next;
      next += 1;
      out[index] = await worker(list[index], index);
    }
  }
  const n = Math.max(1, Math.min(limit, list.length || 1));
  await Promise.all(Array.from({ length: list.length ? n : 0 }, run));
  return out;
}

async function runTranslationJob(job) {
  const started = Date.now();
  try {
    const parts = new Array(job.chunks.length);
    const translateAt = async (index, previousEnglish, previousArabic) => {
      const chunk = job.chunks[index];
      const meta = {
        novelId: job.novelId,
        chapter: job.chapter,
        novelTitle: job.novelTitle,
        chapterTitle: job.chapterTitle,
        segment: index + 1,
        totalSegments: job.chunks.length,
        modelsUsed: (job.modelsUsed ||= new Set()),
      };
      return translateBlockChunk(chunk, meta, previousEnglish, previousArabic);
    };
    if (job.chunks.length) {
      parts[0] = await translateAt(0, "", "");
      job.progress = { done: 1, total: job.chunks.length };
      job.updatedAt = Date.now();
    }
    let finished = job.chunks.length ? 1 : 0;
    await mapPool(job.chunks.slice(1).map((_, i) => i + 1), 2, async (index) => {
      const previousEnglish = serializeBlocks(job.chunks[index - 1]).slice(-900);
      parts[index] = await translateAt(index, previousEnglish, "");
      finished += 1;
      job.progress = { done: finished, total: job.chunks.length };
      job.updatedAt = Date.now();
    });
    const blocks = parts.flat();
    const text = serializeBlocks(blocks);
    const record = await saveTranslation(TRANSLATION_DIR, job.chapterKey, {
      status: "complete",
      kind: job.kind,
      source: job.source,
      novelId: job.novelId,
      chapter: job.chapter,
      novelTitle: job.novelTitle,
      chapterTitle: job.chapterTitle,
      targetLang: TRANSLATION_TARGET,
      sourceHash: job.sourceHash,
      model: NV_TRANSLATION_MODEL,
      translatedWith: [...(job.modelsUsed || [])],
      promptVersion: TRANSLATION_PROMPT_VERSION,
      blocks,
      paragraphs: blocks.filter((block) => block.type !== "scene").map((block) => block.text),
      text,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    job.translation = publicTranslation(record);
    job.status = "complete";
    job.finishedAt = Date.now();
    console.log(`[translate] ${job.novelId}/${job.chapter} complete segments=${job.chunks.length} ms=${Date.now() - started}`);
  } catch (error) {
    job.status = "error";
    job.error = {
      code: error?.code || "TRANSLATION_FAILED",
      message: error?.message || "The translation failed. Try again.",
    };
    job.finishedAt = Date.now();
    console.warn(`[translate] ${job.novelId}/${job.chapter} error code=${job.error.code} ms=${Date.now() - started}`);
  } finally {
    job.updatedAt = Date.now();
    translationRunning.delete(job.jobKey);
    setTimeout(() => translationJobs.delete(job.id), 30 * 60 * 1000).unref?.();
  }
}

function startTranslationJob({ kind, source, id, chapter, novelTitle, chapterTitle, blocks, sourceHashValue }) {
  const chapterKey = translationKey(kind, source, id, chapter);
  const jobKey = hashText(`${chapterKey}\u0001${sourceHashValue}\u0001${NV_TRANSLATION_MODEL}\u0001${TRANSLATION_PROMPT_VERSION}\u0001${TRANSLATION_TARGET}`);
  const already = translationRunning.get(jobKey);
  if (already) {
    const existing = translationJobs.get(already);
    if (existing) return existing;
    translationRunning.delete(jobKey);
  }
  const chunks = chunkBlocks(blocks, TRANSLATION_CHUNK_CHARS);
  const idValue = crypto.randomUUID();
  const job = {
    id: idValue,
    jobKey,
    chapterKey,
    status: "running",
    kind,
    source,
    novelId: id,
    chapter,
    novelTitle,
    chapterTitle,
    sourceHash: sourceHashValue,
    chunks,
    progress: { done: 0, total: chunks.length },
    translation: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  translationJobs.set(idValue, job);
  translationRunning.set(jobKey, idValue);
  runTranslationJob(job).catch(() => {});
  return job;
}

/* ---------- manga/comic chapter -> Arabic (OCR transcript + LLM) ----------
   v1 renders a faithful Arabic transcript under each page instead of
   redrawing bubbles. Pipeline: page images -> tools/manga_ocr.py (RapidOCR,
   bubble-ish block clustering, manga reading order) -> numbered lines ->
   nvTranslationRequest -> aligned Arabic lines. Cached in
   data/manga-translations. Arabic sources never enter this pipeline. */
const MANGA_TR_DIR = path.join(__dirname, "data", "manga-translations");
const MANGA_OCR_SCRIPT = path.join(__dirname, "tools", "manga_ocr.py");
const MANGA_LETTER_SCRIPT = path.join(__dirname, "tools", "manga_letter.py");
const MANGA_LETTER_VERSION = "bubble-v4";
const MANGA_TR_VERSION = "ar-manga-v6";
const MANGA_OCR_ENGINE = "rapidocr-v6-tiny";
const MANGA_ARABIC_SOURCES = new Set(["mangalek", "mangaswat"]);
const MANGA_TR_MAX_PAGES = Math.max(1, Math.min(80, Math.floor(Number(process.env.ABYSS_MANGA_TR_MAX_PAGES || 80) || 80)));
const mangaTrJobs = new Map();
const mangaTrRunning = new Map();

/* Keep recent complete chapter caches; delete job leftovers immediately.
   After each job and on startup: drop orphan page dirs, preview folders,
   superseded caches for the same chapter, caches older than 30 days, and
   oldest caches if the folder exceeds 1.5 GB. */
async function sweepMangaTranslationCache(reason = "sweep") {
  try {
    const keepKeys = new Set([...mangaTrRunning.keys()].map((key) => String(key).slice(0, 40)));
    const keepJobIds = new Set(mangaTrRunning.values());
    const result = await cleanupMangaTranslations({
      dir: MANGA_TR_DIR,
      keepKeys,
      keepJobIds,
    });
    if (result.freed > 0) {
      console.log(`[manga-tr] cleanup ${reason}: freed ${result.freed} bytes, remaining ${result.remaining}`);
    }
    return result;
  } catch (error) {
    console.warn(`[manga-tr] cleanup ${reason} failed: ${error?.message || error}`);
    return null;
  }
}

async function clearMangaJobFiles(job) {
  if (!job) return;
  await unlink(job.jobFile).catch(() => {});
  await unlink(job.progressFile).catch(() => {});
  if (job.progressFile) await unlink(`${job.progressFile}.tmp`).catch(() => {});
  if (job.jobFile) await unlink(`${job.jobFile}.letter.json`).catch(() => {});
}

const MANGA_TR_SYSTEM = `أنت مترجم مانغا ومانهوا محترف من الإنجليزية إلى العربية الفصحى الطبيعية.

ستصلك أسطر حوار مرقّمة بالصيغة [[رقم]] النص، وهي مأخوذة بمسح ضوئي (OCR) من صفحات فصل مانغا مرتبة بترتيب القراءة.

التزم بما يلي:
1. أعد كل سطر مترجماً بنفس رقمه ونفس الصيغة تماماً [[رقم]] الترجمة، سطراً واحداً لكل رقم، وبالترتيب نفسه. لا تدمج الأسطر ولا تحذفها ولا تضف أسطراً جديدة.
2. حافظ على نبرة المتكلم: الصراخ والهمس والسخرية والتوتر. أصوات التأثير الصوتية (SFX مثل BOOM أو WHAM) ترجمها أو انقلها صوتياً بما يناسب العربية.
3. أسماء الأشخاص والأماكن والألقاب الوصفية: انقل الأسماء صوتياً إلى العربية بتهجئة ثابتة، وترجم الألقاب الوصفية إذا كان معناها مقصوداً.
4. النص قد يحتوي أخطاء OCR بسيطة (حروف مدمجة أو مقلوبة)؛ استنتج الكلمة المقصودة من السياق وترجم المعنى الصحيح، ولا تترجم الخطأ نفسه.
5. اكتب عربية طبيعية سليمة بعلامات الترقيم العربية، وضع الحوار بين «» عند الحاجة. لا تستخدم التشكيل الكامل.
6. أعد الأسطر المرقّمة المترجمة فقط: بلا مقدمة ولا شرح ولا أسطر فارغة إضافية.
7. اكتب كل سطر بالعربية فقط. ممنوع ترك كلمات إنجليزية داخل الترجمة مثل Place أو playboy أو countless أو commanded. ترجم المعنى أو انقل الاسم صوتياً إلى حروف عربية.
8. لا تنسخ الجملة الإنجليزية كما هي. إذا كان السطر اسماً أو لقباً فانقله صوتياً إلى العربية.`;

function mangaArabicHasLatin(text) {
  return /[A-Za-z]{2,}/.test(String(text || ""));
}

function mangaLineNeedsFix(line) {
  const en = String(line?.en || "").trim();
  const ar = String(line?.ar || "").trim();
  if (!en) return false;
  if (!ar) return true;
  return mangaArabicHasLatin(ar);
}

function mangaBatchMisaligned(batch, parsed, offset) {
  return batch.some((item, i) => {
    const ar = String(parsed.get(offset + i + 1) || "");
    if (!ar) return true;
    const letters = (String(item.en || "").match(/[A-Za-z]/g) || []).length;
    return letters > 0 && letters <= 14 && ar.replace(/\s+/g, "").length > 40;
  });
}

function parseNumberedArabic(text) {
  const map = new Map();
  const western = String(text || "").replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
  for (const line of western.split(/\r?\n/)) {
    const match = line.match(/^\s*\[{1,2}\s*(\d+)\s*\]{1,2}\s*[:：.)\-]?\s*(.+)$/);
    if (match) map.set(Number(match[1]), match[2].trim());
  }
  return map;
}

function runMangaOcr(job) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, [MANGA_OCR_SCRIPT, job.jobFile, job.progressFile], {
      cwd: __dirname, windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1" },
    });
    let out = "";
    let errTail = "";
    const killer = setTimeout(() => { try { child.kill(); } catch {} }, 25 * 60 * 1000);
    const poller = setInterval(async () => {
      try {
        const p = JSON.parse(await readFile(job.progressFile, "utf8"));
        job.progress = { phase: "ocr", done: Number(p.done) || 0, total: Number(p.total) || job.progress.total };
        job.updatedAt = Date.now();
      } catch {}
    }, 1500);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { errTail = (errTail + d).slice(-1500); });
    child.on("error", (error) => { clearTimeout(killer); clearInterval(poller); reject(error); });
    child.on("close", (code) => {
      clearTimeout(killer);
      clearInterval(poller);
      try {
        const start = out.lastIndexOf("\n{");
        const value = JSON.parse(out.slice(start >= 0 ? start + 1 : 0));
        if (code !== 0 || !value?.ok) throw new Error((errTail || value?.error || `ocr exit ${code}`).slice(0, 400));
        resolve(value);
      } catch (error) {
        reject(new Error(`OCR failed: ${error.message}`.slice(0, 400)));
      }
    });
  });
}

function isMangaJunkLine(text) {
  const value = String(text || "").trim();
  if (!value) return true;
  const letters = (value.match(/[A-Za-z]/g) || []).length;
  if (letters < 3) return true; // ISBNs, page numbers, stray glyphs
  // A long dialogue block can mention a scanlator URL. Drop only short watermark lines.
  const compact = value.replace(/\s+/g, "");
  if (letters < 28 && (/mangareader|manga\s*reader|qiscans|qiscan/i.test(value) || /\.(?:net|com|io|gg|org)\b/i.test(compact))) return true;
  const symbols = (value.match(/[^A-Za-z0-9\s]/g) || []).length;
  if (symbols / value.length > 0.6) return true;
  return false;
}

async function mangaTranslateRequest(messages) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await nvTranslationRequest(messages);
    } catch (error) {
      lastError = error;
      const retryable = error instanceof TranslationProviderError && error.retryable;
      if (!retryable || attempt === 3) break;
      await sleep(error.retryAfterMs || Math.min(12000, 800 * (2 ** (attempt - 1))));
    }
  }
  throw lastError || new TranslationProviderError("Translation failed.", { code: "TRANSLATION_PROVIDER" });
}

async function translateMangaLineBatch(batch, offset, job, { strict = false } = {}) {
  const numbered = batch.map((item, i) => `[[${offset + i + 1}]] ${item.en}`).join("\n");
  const titleBit = job.title ? ` من «${job.title}»` : "";
  const messages = [
    { role: "system", content: MANGA_TR_SYSTEM },
    {
      role: "user",
      content: strict
        ? `أعد ترجمة هذه الأسطر إلى العربية فقط. لا تُبقِ أي كلمة إنجليزية داخل السطر:\n\n${numbered}`
        : `ترجم أسطر المانغا التالية${titleBit} (${job.chapterTitle || "الفصل"}):\n\n${numbered}`,
    },
  ];
  let parsed = new Map();
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await mangaTranslateRequest(messages);
      parsed = parseNumberedArabic(result.content);
      if (!mangaBatchMisaligned(batch, parsed, offset)) break;
      messages.push({ role: "user", content: "تنبيه: أعد كل الأسطر كاملة بنفس الأرقام والصيغة [[رقم]] الترجمة، سطراً لكل رقم دون حذف أي سطر، وبالعربية فقط بلا كلمات إنجليزية." });
    }
  } catch (error) {
    console.warn(`[manga-tr] batch at line ${offset + 1} failed (${error?.code || "unknown"}); continuing untranslated`);
  }
  if (mangaBatchMisaligned(batch, parsed, offset)) parsed = new Map();
  const missing = batch.map((item, i) => offset + i + 1).filter((n) => !parsed.get(n) || mangaArabicHasLatin(parsed.get(n)));
  if (missing.length) {
    const chunks = [];
    const step = missing.length > 12 ? 1 : 12;
    for (let i = 0; i < missing.length; i += step) chunks.push(missing.slice(i, i + step));
    for (const chunk of chunks) {
      try {
        const retry = await mangaTranslateRequest([
          { role: "system", content: MANGA_TR_SYSTEM },
          { role: "user", content: `ترجم الأسطر التالية إلى العربية فقط، بنفس أرقامها وصيغة [[رقم]] الترجمة، بلا أي كلمة إنجليزية:\n\n${chunk.map((n) => `[[${n}]] ${batch[n - offset - 1].en}`).join("\n")}` },
        ]);
        for (const [n, value] of parseNumberedArabic(retry.content)) {
          if (!chunk.includes(n) || !value) continue;
          const prev = parsed.get(n) || "";
          if (!prev || mangaArabicHasLatin(prev) || !mangaArabicHasLatin(value)) parsed.set(n, value);
        }
      } catch {}
    }
  }
  return parsed;
}

async function fillMangaTranslations(flat, job) {
  if (!flat.length) return;
  const batches = [];
  let current = [];
  let chars = 0;
  for (const item of flat) {
    current.push(item);
    chars += item.en.length;
    if (chars >= 4500 || current.length >= 45) { batches.push(current); current = []; chars = 0; }
  }
  if (current.length) batches.push(current);
  let offset = 0;
  const prepared = batches.map((batch) => {
    const start = offset;
    offset += batch.length;
    return { batch, start };
  });
  let done = 0;
  await mapPool(prepared, 3, async ({ batch, start }) => {
    const parsed = await translateMangaLineBatch(batch, start, job);
    batch.forEach((item, i) => { item.ar = parsed.get(start + i + 1) || item.ar || ""; });
    done += batch.length;
    job.progress = { phase: "translate", done, total: flat.length };
    job.updatedAt = Date.now();
  });
  const leftover = flat.filter((item) => mangaLineNeedsFix(item));
  if (leftover.length) {
    const repairs = [];
    for (let i = 0; i < leftover.length; i += 12) repairs.push(leftover.slice(i, i + 12));
    await mapPool(repairs, 2, async (batch) => {
      const parsed = await translateMangaLineBatch(batch, 0, job, { strict: true });
      batch.forEach((item, n) => {
        const next = parsed.get(n + 1) || "";
        if (next && (!item.ar || mangaArabicHasLatin(item.ar) || !mangaArabicHasLatin(next))) item.ar = next;
      });
      job.progress = { phase: "translate", done: Math.min(flat.length, done), total: flat.length };
      job.updatedAt = Date.now();
    });
  }
}

async function translateMangaPages(ocrPages, job) {
  const flat = [];
  for (const page of ocrPages || []) {
    for (const block of page.blocks || []) {
      const en = String(block.text || "").trim();
      if (isMangaJunkLine(en)) continue;
      flat.push({ page: page.page, en, ar: "", box: { x: block.x, y: block.y, w: block.w, h: block.h } });
    }
  }
  if (!flat.length) return (ocrPages || []).map((p) => ({ page: p.page, lines: [] }));
  await fillMangaTranslations(flat, job);
  if (!flat.some((item) => item.ar)) {
    throw new TranslationProviderError("The translation service is unavailable right now. Try again in a few minutes.", { code: "TRANSLATION_PROVIDER", retryable: true });
  }
  return (ocrPages || []).map((p) => ({
    page: p.page,
    lines: flat.filter((f) => f.page === p.page).map((f) => ({ en: f.en, ar: f.ar, box: f.box })),
  }));
}

async function repairMangaPages(pages, job) {
  const flat = [];
  for (const page of pages || []) {
    for (const line of page.lines || []) {
      if (mangaLineNeedsFix(line)) flat.push(line);
    }
  }
  if (flat.length) await fillMangaTranslations(flat, job);
  return pages;
}

function letterMangaPages(job, pages) {
  return new Promise((resolve) => {
    if (!PYTHON || !existsSync(MANGA_LETTER_SCRIPT)) return resolve(false);
    let jobPages = [];
    try { jobPages = JSON.parse(readFileSync(job.jobFile, "utf8")).pages || []; } catch {}
    const byPage = new Map((pages || []).map((p) => [p.page, p.lines || []]));
    const payload = {
      outDir: path.join(MANGA_TR_DIR, job.key.slice(0, 40)),
      pages: jobPages.map((p) => ({ page: p.page, url: p.url, lines: byPage.get(p.page) || [] })),
    };
    const letterJob = `${job.jobFile}.letter.json`;
    writeFile(letterJob, JSON.stringify(payload), "utf8").then(() => {
      const child = spawn(PYTHON, [MANGA_LETTER_SCRIPT, letterJob], {
        cwd: __dirname, windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      });
      let out = "";
      const killer = setTimeout(() => { try { child.kill(); } catch {} }, 10 * 60 * 1000);
      child.stdout.on("data", (d) => { out += d; });
      child.on("error", () => { clearTimeout(killer); resolve(false); });
      child.on("close", () => {
        clearTimeout(killer);
        unlink(letterJob).catch(() => {});
        try {
          const start = out.indexOf("{");
          const value = JSON.parse(out.slice(start));
          const ok = Boolean(value?.ok && (value.pages || []).length);
          if (ok) job.progress = { phase: "letter", done: value.pages.length, total: pages.length };
          resolve(ok);
        } catch { resolve(false); }
      });
    }).catch(() => resolve(false));
  });
}

async function runMangaTrJob(job) {
  const started = Date.now();
  try {
    job.phase = "ocr";
    const ocrCache = path.join(MANGA_TR_DIR, `${job.key.slice(0, 40)}.ocr.json`);
    let ocr = null;
    try {
      const savedOcr = JSON.parse(await readFile(ocrCache, "utf8"));
      const expected = JSON.parse(await readFile(job.jobFile, "utf8")).pages?.length || 0;
      if (savedOcr?.ok && savedOcr.engine === MANGA_OCR_ENGINE && Array.isArray(savedOcr.pages) && savedOcr.pages.length === expected) ocr = savedOcr;
    } catch {}
    if (ocr) {
      job.progress = { phase: "ocr", done: ocr.pages.length, total: ocr.pages.length };
    } else {
      ocr = await runMangaOcr(job);
      await mkdir(MANGA_TR_DIR, { recursive: true });
      await writeFile(ocrCache, JSON.stringify(ocr), "utf8");
    }
    job.progress = { phase: "translate", done: 0, total: (ocr.pages || []).reduce((n, p) => n + (p.blocks || []).length, 0) };
    const pages = await translateMangaPages(ocr.pages, job);
    job.progress = { phase: "letter", done: 0, total: pages.length };
    const lettered = await letterMangaPages(job, pages);
    const record = {
      status: "complete", kind: job.kind, source: job.source, id: job.idValue, chapter: job.chapter,
      title: job.title, chapterTitle: job.chapterTitle, targetLang: "ar",
      pages, ocrPages: ocr.pages.length, truncated: job.truncated,
      letterVersion: lettered ? MANGA_LETTER_VERSION : "",
      letterKey: lettered ? job.key.slice(0, 40) : "",
      trVersion: MANGA_TR_VERSION, ocrEngine: MANGA_OCR_ENGINE,
      model: NV_TRANSLATION_MODEL, createdAt: Date.now(),
    };
    await mkdir(MANGA_TR_DIR, { recursive: true });
    await writeFile(job.cacheFile, JSON.stringify(record), "utf8");
    job.result = record;
    job.status = "complete";
    console.log(`[manga-tr] ${job.source}/${job.idValue}/${job.chapter} complete pages=${pages.length} ms=${Date.now() - started}`);
  } catch (error) {
    job.status = "error";
    job.error = { code: error?.code || "MANGA_TRANSLATION_FAILED", message: String(error?.message || "The manga translation failed.").slice(0, 300) };
    console.warn(`[manga-tr] ${job.source}/${job.idValue}/${job.chapter} error ${job.error.code} ms=${Date.now() - started}`);
  } finally {
    job.updatedAt = Date.now();
    mangaTrRunning.delete(job.key);
    await clearMangaJobFiles(job);
    await sweepMangaTranslationCache(job.status === "complete" ? "complete" : "failed");
    setTimeout(() => mangaTrJobs.delete(job.id), 30 * 60 * 1000).unref?.();
  }
}

const SMART_PARSE_SYSTEM = `You are the query brain of a movie/TV search engine (TMDB + Arabic/English catalog).
Convert the user's query (any language, typos, transliteration, or a vague plot description) into ONE minified JSON object. No markdown, no commentary.

Keys:
- "intent": "title" (looking for a specific work), "person" (actor/director), "description" (plot/vibe description), or "filters" (genre/year/language browsing)
- "titles": up to 4 likely ORIGINAL titles (English first) the user probably means. Correct typos and transliterations (ون بيس -> One Piece, افاتار -> Avatar). For plot descriptions, list famous works that match the plot. Empty array only if no specific work is plausible.
- "searchQueries": 2-5 short strings to run against TMDB/index search: include the corrected English title, the user's original phrasing, and key variants. No duplicates.
- "keywords": 0-5 content words from the query (plot/themes), user's language or English.
- "type": "movie"|"series"|"anime"|"any"
- "genres": subset of action, drama, comedy, horror, sci-fi, romance, crime, thriller, animation, anime, documentary, family, mystery, adventure
- "language": ISO 639-1 of the WORKS wanted (e.g. "ko" for Korean dramas) or null
- "yearFrom","yearTo": numbers or null (a single year means that year for both; "after 2020" -> yearFrom 2020)
- "person": actor/director name in English or null
- "sort": "relevance"|"newest"|"rating" ("best/top" -> rating, "latest/new" -> newest)

Rules: never output fields not listed. If unsure about titles, still give best guesses in "titles" — the search layer verifies them. Keep keywords free of genre/type/language words already captured elsewhere.`;

async function nvidiaParse(q) {
  const messages = [
    { role: "system", content: SMART_PARSE_SYSTEM },
    { role: "user", content: q },
  ];
  let out = await nvChat(messages, { models: NV_SMART_CHAIN, timeoutMs: 8000, maxTokens: 700 });
  if (!out) {
    // NVIDIA rate-limits/timeouts come in bursts; one short retry with the
    // proven model rescues most parses that would fall back to local mode.
    await sleep(1500);
    out = await nvChat(messages, { models: [NV_SMART_MODEL], timeoutMs: 8000, maxTokens: 700 });
  }
  if (!out) return null;
  try {
    const clean = out.replace(/```json|```/g, "").trim();
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    return JSON.parse(clean.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function smartSearch(q) {
  const raw = String(q || "").trim();
  let parsed = null;
  let engine = "local";

  // These two do not depend on the parsed filters — run them while the model thinks.
  const directSearch = tmdbSearch(raw, 1).catch(() => []);
  const qn = norm(raw);
  const qTokens = indexTokens(qn);
  const indexedLocal = searchIndex.length
    ? searchIndex.filter((it) => matchesIndex(it, qn, qTokens))
    : null;
  // Title hits before description-only matches (same rule as /api/search):
  // without it, local fallback mode returns hundreds of broad text matches.
  const rankedLocal = indexedLocal && indexedLocal.length
    ? [...indexedLocal].sort((a, b) => {
        const titleHit = (it) => {
          const t = norm(`${it.name || ""} ${it.original || ""}`);
          return t.includes(qn) || (qTokens.length > 0 && tokensMatchText(t, qTokens)) ? 1 : 0;
        };
        return titleHit(b) - titleHit(a);
      })
    : null;
  const localSearch = rankedLocal && rankedLocal.length
    ? Promise.resolve(rankedLocal.slice(0, 300))
    : searchRows(raw, { perRowPages: 1, maxRows: 12, timeoutMs: 3000 }).catch(() => []);

  if (NV_KEY) {
    // The UI paints quick local results first, then this replaces them, so
    // the smart parse may take longer than the old 4.5s race allowed.
    parsed = await Promise.race([
      nvidiaParse(raw),
      new Promise((resolve) => setTimeout(() => resolve(null), 15000)),
    ]);
    if (parsed) engine = "nvidia";
  }
  if (!parsed) parsed = localParse(raw);

  parsed.keywords = (parsed.keywords || []).map((k) => String(k)).filter(Boolean).slice(0, 5);
  if (!parsed.keywords.length && raw.split(/\s+/).filter(Boolean).length <= 4) parsed.keywords = [raw];
  parsed.genres = (parsed.genres || []).map((g) => String(g).toLowerCase()).slice(0, 4);
  parsed.type = ["movie", "series", "anime", "any"].includes(parsed.type) ? parsed.type : "any";
  parsed.yearFrom = Number.isFinite(parsed.yearFrom) ? parsed.yearFrom : null;
  parsed.yearTo = Number.isFinite(parsed.yearTo) ? parsed.yearTo : null;
  parsed.language = typeof parsed.language === "string" ? parsed.language.toLowerCase().slice(0, 2) : null;
  if (!/^[a-z]{2}$/.test(parsed.language || "")) parsed.language = null;
  parsed.intent = ["title", "person", "description", "filters"].includes(parsed.intent) ? parsed.intent : "title";
  parsed.titles = [...new Set((parsed.titles || []).map((t) => String(t).trim()).filter(Boolean))].slice(0, 4);
  parsed.searchQueries = [...new Set((parsed.searchQueries || []).map((t) => String(t).trim()).filter(Boolean))].slice(0, 5);
  parsed.person = typeof parsed.person === "string" && parsed.person.trim() ? parsed.person.trim().slice(0, 80) : null;

  const initialParsed = JSON.parse(JSON.stringify(parsed));

  // The model's corrected titles / query variants are extra searches, not
  // decoration: an Arabic plot description or transliterated name only
  // becomes findable when TMDB/the index are asked the English title too.
  const expandQueries = [...new Set([raw, ...parsed.titles, ...parsed.searchQueries])]
    .filter((v) => v && norm(v) !== norm(raw) || v === raw)
    .slice(0, 6);
  const suggestedNorm = parsed.titles.map((t) => norm(t)).filter(Boolean);
  const isSuggestedTitle = (it) => {
    if (!suggestedNorm.length) return false;
    const names = [norm(it.name || ""), norm(it.original || "")].filter(Boolean);
    return names.some((n) => suggestedNorm.some((s) => n === s || n.startsWith(`${s} `) || s.startsWith(`${n} `)));
  };
  const expandSearch = Promise.all(
    expandQueries.slice(1).flatMap((v) => [
      tmdbSearch(v, 1).catch(() => []),
      Promise.resolve(searchIndex.length ? searchIndex.filter((it) => matchesIndex(it, norm(v), indexTokens(norm(v)))).slice(0, 60) : []),
    ]),
  ).then((lists) => lists.flat()).catch(() => []);
  const personSearch = parsed.person
    ? tmdbPersonSearch(parsed.person).then((people) => (people.length ? tmdbPersonCredits(people[0].id).catch(() => []) : [])).catch(() => [])
    : Promise.resolve([]);

  const descriptive = (parsed.genres || []).length || parsed.language || parsed.yearFrom || parsed.yearTo;
  const [discovered, searched, local, expanded, personCredits] = await Promise.all([
    descriptive
      ? tmdbFiltered({
          type: parsed.type,
          genres: parsed.genres,
          language: parsed.language || "",
          yearFrom: parsed.yearFrom,
          yearTo: parsed.yearTo,
          pages: 2,
        }).catch(() => [])
      : Promise.resolve([]),
    directSearch,
    localSearch,
    expandSearch,
    personSearch,
  ]);
  const pool = [...discovered, ...searched, ...local, ...expanded, ...personCredits];
  const seen = new Set();
  const candidates = pool.filter((it) => (seen.has(it.id) ? false : seen.add(it.id)));

  // Relax filters one step at a time until the result set is useful.
  const ladder = [
    parsed,
    { ...parsed, yearFrom: null, yearTo: null },
    { ...parsed, yearFrom: null, yearTo: null, genres: [] },
    { ...parsed, yearFrom: null, yearTo: null, genres: [], language: null },
    { ...parsed, yearFrom: null, yearTo: null, genres: [], language: null, keywords: [] },
  ];

  let filtered = [];
  let relaxed = false;
  for (let i = 0; i < ladder.length; i++) {
    filtered = candidates.filter((it) => matchesFilters(it, ladder[i]));
    if (filtered.length >= 6 || i === ladder.length - 1) {
      relaxed = i > 0;
      if (relaxed) parsed = ladder[i];
      break;
    }
  }
  // A verified suggested title must survive keyword filtering: the model
  // may describe the plot with words TMDB never uses.
  if (suggestedNorm.length) {
    const inFiltered = new Set(filtered.map((it) => it.id));
    const titleHits = candidates.filter((it) => !inFiltered.has(it.id) && isSuggestedTitle(it)).slice(0, 10);
    if (titleHits.length) filtered = [...titleHits, ...filtered];
  }

  filtered.sort((a, b) => {
    const wanted = norm(raw);
    const ae = norm(a.name) === wanted ? 1 : 0;
    const be = norm(b.name) === wanted ? 1 : 0;
    if (ae !== be) return be - ae;
    // The model's corrected title, actually found, beats keyword scoring —
    // otherwise 500+ index rows bury it before the top-40 cut.
    const as = isSuggestedTitle(a) ? 1 : 0;
    const bs = isSuggestedTitle(b) ? 1 : 0;
    if (as !== bs) return bs - as;
    if (descriptive || suggestedNorm.length) {
      const at = a.tmdb ? 1 : 0;
      const bt = b.tmdb ? 1 : 0;
      if (at !== bt) return bt - at;
    }
    return scoreItem(b, parsed) - scoreItem(a, parsed);
  });
  let top = filtered.slice(0, 40);

  if (parsed.sort === "newest") {
    const yr = (it) => Number(String(it.releaseInfo || it.year || "").match(/\d{4}/)?.[0] || 0);
    top.sort((a, b) => yr(b) - yr(a));
  } else if (parsed.sort === "rating") {
    const rt = (it) => Number(String(it.imdbRating || "").replace(/[^\d.]/g, "")) || 0;
    top.sort((a, b) => rt(b) - rt(a));
  }

  // Semantic rerank: one query embedding + one passage batch.
  if (NV_KEY && top.length > 3) {
    const docs = top.slice(0, 30);
    const embeds = Promise.all([
      nvEmbed([raw], "query"),
      nvEmbed(docs.map(itemText), "passage"),
    ]).catch(() => [[], null]);
    const [qArr, dVecs] = await Promise.race([
      embeds,
      new Promise((resolve) => setTimeout(() => resolve([[], null]), 5000)),
    ]);
    const qVec = qArr?.[0];
    if (qVec && dVecs && dVecs.length === docs.length) {
      const scored = docs.map((it, i) => ({ it, s: cosine(qVec, dVecs[i]) }));
      scored.sort((a, b) => b.s - a.s);
      const rest = top.slice(30);
      top = [...scored.map((x) => x.it), ...rest];
      engine = "nvidia";
    }
  }

  // Suggested-title hits (the model's corrected title actually found in the
  // catalog) outrank everything else, including the embedding rerank.
  if (suggestedNorm.length) {
    const hits = top.filter(isSuggestedTitle);
    if (hits.length) {
      // Model's first guess is its best guess; popularity breaks ties.
      const guessRank = (it) => {
        const names = [norm(it.name || ""), norm(it.original || "")];
        const idx = suggestedNorm.findIndex((s) => names.some((n) => n === s || n.startsWith(`${s} `) || s.startsWith(`${n} `)));
        return idx < 0 ? 99 : idx;
      };
      hits.sort((a, b) => guessRank(a) - guessRank(b) || (Number(b.popularity) || 0) - (Number(a.popularity) || 0));
      top = [...hits, ...top.filter((it) => !hits.includes(it))];
    }
  }

  remember(top);
  let people = await tmdbPersonSearch(raw).catch(() => []);
  if (!people.length && parsed.person && norm(parsed.person) !== norm(raw)) {
    people = await tmdbPersonSearch(parsed.person).catch(() => []);
  }
  return {
    engine,
    parsed,
    initial: initialParsed,
    relaxed,
    people,
    counts: { discovered: discovered.length, searched: searched.length, local: local.length, expanded: expanded.length, person: personCredits.length },
    items: top.map(publicItem),
  };
}

/* ------------------------------------------------------------------ */
/* Cast & characters                                                   */
/* ------------------------------------------------------------------ */

function tmdbImg(p, size = "w185") {
  return p ? `https://image.tmdb.org/t/p/${size}${p}` : "";
}

async function tmdbFind(imdbId) {
  const d = await fetchJson(
    `https://api.themoviedb.org/3/find/${imdbId}?api_key=${TMDB_KEY}&external_source=imdb_id&language=${TMDB_LANG}`,
  );
  if (!d) return null;
  if (d.movie_results?.length) return { tmdb: d.movie_results[0].id, media: "movie" };
  if (d.tv_results?.length) return { tmdb: d.tv_results[0].id, media: "tv" };
  return null;
}

async function tmdbCredits(tmdbId, media) {
  const d = await fetchJson(
    `https://api.themoviedb.org/3/${media}/${tmdbId}?api_key=${TMDB_KEY}&language=${TMDB_LANG}&append_to_response=credits,external_ids`,
    { ttl: META_TTL },
  );
  if (!d) return null;

  const cast = (d.credits?.cast || []).slice(0, 24).map((c) => ({
    id: c.id,
    name: c.name,
    character: c.character || "",
    photo: tmdbImg(c.profile_path),
    order: c.order,
  }));

  const crew = (d.credits?.crew || []);
  let key = crew.filter((c) => c.job === "Director").map((c) => c.name);
  if (media === "tv") key = (d.created_by || []).map((c) => c.name);
  if (!key.length) key = crew.filter((c) => ["Creator", "Writer", "Screenplay"].includes(c.job)).slice(0, 2).map((c) => c.name);

  return {
    source: "tmdb",
    title: d.title || d.name || "",
    overview: d.overview || "",
    poster: tmdbImg(d.poster_path, "w500"),
    backdrop: tmdbImg(d.backdrop_path, "w1280"),
    runtime: d.runtime || (Array.isArray(d.episode_run_time) ? d.episode_run_time[0] : null),
    seasons: d.number_of_seasons || null,
    episodes: d.number_of_episodes || null,
    status: d.status || "",
    genres: (d.genres || []).map((g) => g.name),
    cast,
    keyPeople: key,
    imdb: d.external_ids?.imdb_id || d.imdb_id || "",
  };
}

async function jikanCharacters(malId) {
  const d = await fetchJson(`https://api.jikan.moe/v4/anime/${malId}/characters`, { ttl: META_TTL });
  if (!d?.data) return null;
  return d.data
    .filter((c) => c.role === "Main" || c.favorites > 20)
    .slice(0, 20)
    .map((c) => {
      const va = (c.voice_actors || []).find((v) => v.language === "Arabic") || (c.voice_actors || [])[0];
      return {
        name: c.character?.name || "",
        character: c.role || "",
        photo: c.character?.images?.jpg?.image_url || "",
        voice: va?.person?.name || "",
        voicePhoto: va?.person?.images?.jpg?.image_url || "",
      };
    });
}

async function jikanFindByTitle(name) {
  const d = await fetchJson(
    `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(name)}&limit=1`,
    { ttl: META_TTL },
  );
  return d?.data?.[0]?.mal_id || null;
}

async function tvmazeCast(name) {
  const s = await fetchJson(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(name)}`, { ttl: META_TTL });
  const show = s?.[0]?.show;
  if (!show) return null;
  const c = await fetchJson(`https://api.tvmaze.com/shows/${show.id}/cast`, { ttl: META_TTL });
  if (!Array.isArray(c)) return null;
  return {
    source: "tvmaze",
    title: show.name,
    overview: String(show.summary || "").replace(/<[^>]+>/g, ""),
    cast: c.slice(0, 20).map((x) => ({
      name: x.person?.name || "",
      character: x.character?.name || "",
      photo: x.person?.image?.medium || "",
    })),
    keyPeople: show.network?.name ? [show.network.name] : [],
  };
}

async function getMeta({ id, type, name, malId }) {
  // 1. Anime → Jikan characters when we can reach a MAL id.
  if (type === "anime" || String(id).startsWith("mal:") || malId) {
    const mid = malId || (String(id).startsWith("mal:") ? String(id).slice(4) : null) || (name ? await jikanFindByTitle(name) : null);
    if (mid) {
      const chars = await jikanCharacters(mid);
      const anime = await fetchJson(`https://api.jikan.moe/v4/anime/${mid}`, { ttl: META_TTL });
      if (chars) {
        const a = anime?.data;
        return {
          source: "jikan",
          title: a?.title_english || a?.title || name || "",
          overview: a?.synopsis || "",
          poster: a?.images?.jpg?.large_image_url || "",
          backdrop: "",
          genres: (a?.genres || []).map((g) => g.name),
          episodes: a?.episodes || null,
          status: a?.status || "",
          cast: chars.map((c) => ({
            name: c.voice || c.name,
            character: c.name,
            photo: c.voicePhoto || c.photo,
          })),
          keyPeople: [],
        };
      }
    }
  }

  // 2. TMDB by IMDb id (or numeric id).
  let found = null;
  if (/^tt\d+$/i.test(id || "")) found = await tmdbFind(id);
  else if (/^\d+$/.test(id || "")) found = { tmdb: id, media: type === "movie" ? "movie" : "tv" };

  if (found) {
    const credits = await tmdbCredits(found.tmdb, found.media);
    if (credits && credits.cast.length) return credits;
    if (credits) return credits;
  }

  // 3. TVmaze by title.
  if (name) {
    const tv = await tvmazeCast(name);
    if (tv?.cast?.length) return tv;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Streams                                                             */
/* ------------------------------------------------------------------ */

function episodeMatchesStream(s, season, episode, id) {
  if (season == null && episode == null) return true;
  if (/watch\.php/i.test(String(id || ""))) return true;
  const text = `${s?.url || ""} ${s?.title || ""}`;
  const m = text.match(/S(\d{1,2})[\s._-]?E(\d{1,3})/i);
  if (!m) return true;
  if (season != null && Number(m[1]) !== Number(season)) return false;
  if (episode != null && Number(m[2]) !== Number(episode)) return false;
  return true;
}

const SEQUEL_MARKERS = ["rises", "resurrections", "reloaded", "revolutions", "legacy", "forever", "reborn", "resurgence", "next chapter", "part ii", "part 2", "chapter 2"];
function sequelMismatchStream(s, title) {
  const wanted = norm(title || "");
  if (!wanted) return false;
  const url = String(s?.url || "").toLowerCase().replace(/[._-]+/g, " ");
  for (const marker of SEQUEL_MARKERS) {
    if (url.includes(marker) && !wanted.includes(marker)) return true;
  }
  return false;
}

function withTimeout(promise, ms) {  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => {
      if (!done) { done = true; resolve([]); }
    }, ms);
    Promise.resolve(promise)
      .then((v) => {
        if (!done) { done = true; clearTimeout(t); resolve(Array.isArray(v) ? v : []); }
      })
      .catch(() => {
        if (!done) { done = true; clearTimeout(t); resolve([]); }
      });
  });
}

function cleanStream(s, providerId) {
  if (!s || !s.url) return null;
  const url = String(s.url);
  if (!/^https?:\/\//i.test(url)) return null;
  if (/aflaam\.com\/uploads\/v\.mp4/i.test(url)) return null;
  if (/fembed\.com\/api\/source|\/\/ok\.ru\/|mixdrop\.[a-z]+\/e\//i.test(url)) return null;
  return {
    url,
    quality: /^\d{3,4}$/.test(String(s.quality || "").replace(/p$/i, "")) ? String(s.quality || "").replace(/p$/i, "") : "HLS",
    type: String(s.type || (/\.m3u8(\?|$)/i.test(url) ? "hls" : "mp4")),
    provider: providerId,
    headers: s.headers && typeof s.headers === "object" ? s.headers : {},
    subtitles: Array.isArray(s.subtitles)
      ? s.subtitles.filter((x) => x?.url).map((x) => ({
          url: String(x.url), lang: x.lang || "ar", label: x.language || x.name || "Arabic",
        }))
      : [],
    title: s.title || "",
  };
}

const cleanArg = (a) => String(a ?? "").replace(/\0/g, "").slice(0, 500);

/* ---------------- reader bridge (novels, manga, classics) ---------------- */
const READER_BRIDGE = path.join(__dirname, "tools", "reader_bridge.py");
const READER_SERVER = path.join(__dirname, "tools", "reader_server.py");
const READER_SERVER_URL = (process.env.ABYSS_READER_URL || "http://127.0.0.1:8792").replace(/\/+$/, "");
let readerServerProc = null;
const readerCache = new Map();
const READER_TTL = 10 * 60 * 1000;
const READER_CONCURRENCY = Math.max(1, Number(process.env.ABYSS_READER_CONCURRENCY || 3));
let readerActive = 0;
const readerWaiters = [];

async function withReaderSlot(task) {
  if (readerActive >= READER_CONCURRENCY) {
    await new Promise((resolve) => readerWaiters.push(resolve));
  }
  readerActive += 1;
  try {
    return await task();
  } finally {
    readerActive -= 1;
    const next = readerWaiters.shift();
    if (next) next();
  }
}

function readerPayload(args) {
  const payload = { command: args[0] };
  for (let i = 1; i < args.length; i += 2) {
    const key = String(args[i] || "").replace(/^--/, "");
    const value = args[i + 1];
    if (key === "id") payload.item_id = value;
    else if (key === "list") payload.list_name = value;
    else if (key === "page") payload.page = Number(value) || 1;
    else payload[key] = value;
  }
  return payload;
}

async function runReaderHttp(args, timeout) {
  const response = await fetch(`${READER_SERVER_URL}/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(readerPayload(args)),
    signal: AbortSignal.timeout(Math.max(5000, timeout)),
  });
  if (!response.ok) throw new Error(`reader server HTTP ${response.status}`);
  const data = await response.json();
  if (!data?.ok) return { error: String(data?.error || "reader error") };
  return data.value && data.value.error ? { error: data.value.error } : data.value;
}

function runReader(args, timeout = 90000) {
  if (!PYTHON || !existsSync(READER_BRIDGE)) return Promise.resolve(null);
  return withReaderSlot(async () => {
    if (process.env.ABYSS_READER_SERVER !== "0") {
      try {
        return await runReaderHttp(args, timeout);
      } catch {}
    }
    return runReaderProcess(args, timeout);
  });
}

function startReaderServer() {
  if (process.env.ABYSS_READER_SERVER === "0" || !PYTHON || !existsSync(READER_SERVER)) return;
  try {
    const log = openSync(path.join(__dirname, "data", "reader-server.log"), "a");
    readerServerProc = spawn(PYTHON, [READER_SERVER], {
      cwd: __dirname,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      stdio: ["ignore", log, log],
      windowsHide: true,
    });
    readerServerProc.on("error", () => {});
    readerServerProc.on("exit", (code) => {
      readerServerProc = null;
      if (code) setTimeout(startReaderServer, 5000).unref?.();
    });
  } catch {}
}

function runReaderProcess(args, timeout) {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const child = spawn(PYTHON, [READER_BRIDGE, ...args.map(cleanArg)], { cwd: __dirname, windowsHide: true });
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null);
    }, timeout);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", () => {});
    child.on("error", () => finish(null));
    child.on("close", () => {
      try {
        const start = out.indexOf("{");
        const value = start >= 0 ? JSON.parse(out.slice(start)) : null;
        finish(value && value.error ? { error: value.error } : value);
      } catch { finish(null); }
    });
  });
}

async function cachedReader(key, args, timeout = 90000) {
  const hit = readerCache.get(key);
  if (hit && Date.now() - hit.at < READER_TTL) return hit.value;
  const value = await runReader(args, timeout);
  const incompleteLek = Array.isArray(args) && args.includes("mangalek") && (value?.partial || (value?.chapters || []).some((chapter) => chapter?.external));
  if (value && !value.error && !incompleteLek) {
    readerCache.set(key, { at: Date.now(), value });
    if (readerCache.size > 300) readerCache.delete(readerCache.keys().next().value);
  }
  return value;
}

const READER_SOURCES = {
  novel: new Set(["novelphoenix", "freewebnovel", "novelfull", "readnovelfull", "novgo"]),
  manga: new Set(["mangakakalot", "mangaswat", "mangadex", "mangalek", "weebcentral", "mangakatana", "manganato"]),
  comic: new Set(["mangadex", "xoxocomics"]),
  classic: new Set(["gutenberg", "shamela"]),
};

// Only English prose sources are sent to the translator. Manga/comic pages,
// Arabic sources and reader-only HTML never go through this endpoint.
const TRANSLATABLE_SOURCES = new Set(["novelphoenix", "freewebnovel", "novelfull", "readnovelfull", "novgo"]);

// The Read hub's seven shelves are the coldest common reader path. Warm them
// once after boot (three Python processes at a time via withReaderSlot).
const READ_SHELF_WARM = [
  ["search", "--kind", "manga", "--source", "mangakakalot", "--lang", "en", "--page", "1", "--q", "one piece"],
  ["search", "--kind", "manga", "--source", "mangalek", "--lang", "ar", "--page", "1", "--q", "solo"],
  ["search", "--kind", "manga", "--source", "mangaswat", "--lang", "ar", "--page", "1", "--q", "solo"],
  ["search", "--kind", "comic", "--source", "xoxocomics", "--lang", "en", "--page", "1", "--q", "batman"],
  ["search", "--kind", "novel", "--source", "novelphoenix", "--lang", "en", "--page", "1", "--q", "shadow"],
  ["search", "--kind", "novel", "--source", "novelfull", "--lang", "en", "--page", "1", "--q", "shadow"],
  ["search", "--kind", "novel", "--source", "readnovelfull", "--lang", "en", "--page", "1", "--q", "shadow"],
  ["search", "--kind", "novel", "--source", "freewebnovel", "--lang", "en", "--page", "1", "--q", "shadow"],
  ["search", "--kind", "novel", "--source", "novgo", "--lang", "en", "--page", "1", "--q", "shadow"],
  ["search", "--kind", "classic", "--source", "gutenberg", "--lang", "en", "--page", "1", "--q", "christmas carol"],
  ["search", "--kind", "classic", "--source", "shamela", "--lang", "ar", "--page", "1", "--q", "كليلة"],
];

async function warmReadShelves() {
  if (process.env.ABYSS_WARM_READ === "0" || !PYTHON) return;
  await Promise.allSettled(READ_SHELF_WARM.map((args) => cachedReader(args.join("\u0001"), args, 90000)));
  console.log("[read] warmed shelves");
}

async function titleFromTMDB(id, type, lang = TMDB_LANG) {
  try {
    if (/^tt\d+$/i.test(String(id))) {
      const found = await tmdbFind(id);
      if (!found) return "";
      const d = await fetchJson(`${TMDB}/${found.media}/${found.tmdb}?api_key=${TMDB_KEY}&language=${lang}`);
      return d?.title || d?.name || d?.original_title || "";
    }
    if (/^\d+$/.test(String(id))) {
      const media = type === "series" ? "tv" : "movie";
      const d = await fetchJson(`${TMDB}/${media}/${id}?api_key=${TMDB_KEY}&language=${lang}`);
      return d?.title || d?.name || "";
    }
  } catch {}
  return "";
}

const ANIME_BRIDGE = path.join(__dirname, "tools", "anime_bridge.py");
const animeCache = new Map();

function runAnime(args, timeout = 30000) {
  if (!PYTHON || !existsSync(ANIME_BRIDGE)) return Promise.resolve(null);
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const child = spawn(PYTHON, [ANIME_BRIDGE, ...args.map(cleanArg)], { cwd: __dirname, windowsHide: true });
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null);
    }, timeout);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", () => {});
    child.on("error", () => finish(null));
    child.on("close", () => {
      try {
        const line = out.trim().split(/\r?\n/).filter(Boolean).pop() || "";
        finish(line.startsWith("{") ? JSON.parse(line) : null);
      } catch {
        finish(null);
      }
    });
  });
}

async function animeStreams({ title, episode = 1, movie = false }) {
  const cleanTitle = String(title || "").trim();
  if (!PYTHON || !cleanTitle) return [];

  const key = `${cleanTitle.toLowerCase()}|${episode}|${movie ? 1 : 0}`;
  const hit = animeCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.streams;

  const tryProvider = async (pid, timeout = 16000) => {
    const args = ["streams", cleanTitle, String(episode || 1), pid];
    if (movie) args.push("--movie");
    const res = await runAnime(args, timeout);
    if (!res?.ok || !Array.isArray(res.streams)) return [];
    return res.streams
      .filter((s) => s.url && /^https?:/i.test(s.url) && !/ok\.ru/i.test(s.url))
      .map((s) => ({
        url: String(s.url),
        quality: s.quality || "HD",
        type: s.type === "hls" ? "hls" : "mp4",
        provider: "anicli",
        headers: { ...(s.headers || {}), "User-Agent": UA },
        subtitles: [],
        language: "ar",
        title: `ani-cli-arabic · ${pid}${s.label ? ` · ${s.label}` : ""}`,
      }));
  };

  // Arabic-sub and Arabic-dub engines race; the rest are fallbacks.
  const primary = await Promise.all(["anime3rb", "stardima"].map((pid) => tryProvider(pid, 16000)));
  for (const streams of primary) {
    if (streams.length) {
      animeCache.set(key, { at: Date.now(), streams });
      capMap(animeCache, 100);
      return streams;
    }
  }
  for (const pid of ["stardima_kids", "hianime", "anime_slayer"]) {
    const streams = await tryProvider(pid, 16000);
    if (streams.length) {
      animeCache.set(key, { at: Date.now(), streams });
      capMap(animeCache, 100);
      return streams;
    }
  }

  animeCache.set(key, { at: Date.now(), streams: [] });
  capMap(animeCache, 100);
  return [];
}

async function runProviders({ id, type, season, episode, title, anime, onBatch, budgetMs = 15000 }) {
  const startedAt = Date.now();
  const isAnime = !!anime || type === "anime";
  const kind = isAnime ? "anime" : type === "movie" ? "movie" : "series";
  const prefix = (/^([a-z0-9][a-z0-9-]*)_/i.exec(String(id)) || [])[1]?.toLowerCase() || "";
  // Catalog rows left over from retired scrapers stay browsable; their ids are
  // resolved by title through EgyDead/EgyBest instead of a native scraper.
  const all = PROVIDERS[kind] || PROVIDERS.movie;
  const deadNative = Boolean(prefix && !all.includes(prefix));
  const healthy = all.filter(providerReady);
  const base = healthy.length ? healthy : all; // never leave the user with zero providers

  // Provider-native ids ("egydead_…") go straight to their own source.
  const native = prefix && base.includes(prefix) ? prefix : "";
  let order = native ? [native, ...base.filter((p) => p !== native)] : base;

  // Anime: ani-cli-arabic's providers (Anime Slayer / Stardima) first, for real direct files.
  let animeTitle = "";
  if (isAnime) {
    animeTitle = String(title || "").trim();
    if (!animeTitle) animeTitle = await titleFromTMDB(id, "series", "en-US").catch(() => "");
    if (animeTitle) order = ["anicli", ...order.filter((p) => p !== "anicli")];
  }

  // EgyDead (egydead.ca API) is the fastest and most complete Arabic source.
  // EgyBest runs beside it for movies; both are pure HTTP.
  if (!isAnime) {
    const rest = order.filter((p) => !["egydead", "egybest"].includes(p));
    order = ["egydead", "egybest", ...rest].filter(Boolean);
    if (native) order = [native, ...order.filter((p) => p !== native)];
  }
  // Dead provider ids: try the Arabic title sources only, with a short budget.
  if (deadNative && !isAnime) order = ["egydead", "egybest"];

  const mediaType = kind === "movie" ? "movie" : "tv";

  const out = [];
  const seen = new Set();
  const uniqueCount = () => new Set(out.map((s) => `${s.provider}|${s.quality}|${s.type}`)).size;
  // Under heavy parallel load, shorten each resolve so queued requests still get
  // a fast answer instead of all waiting for the 28 s budget.
  const resolveLoad = (typeof busyCounts !== "undefined" && busyCounts.get("resolve")) || 1;
  const tightLoad = resolveLoad > 6;
  const baseBudget = deadNative ? (isAnime ? 20000 : 8000)
    : isAnime ? Math.max(budgetMs, 45000)
    : native ? (prefix === "ako" ? 26000 : 15000)
    : Math.max(budgetMs, 28000);
  const budget = Date.now() + (tightLoad ? Math.min(baseBudget, native || deadNative ? 9000 : 14000) : baseBudget);

  let batchesRun = 0;
  for (let i = 0; i < order.length; ) {
    if (Date.now() > budget) break;
    // First batch: native + VixSrc + Akwam run together for normal titles so the
    // player starts in <0.5 s and still gets Akwam's 1080p files. Native ids run
    // their own scraper first, alone.
    const firstSize = i === 0 ? (native ? 1 : isAnime ? 1 : 2) : 3;
    let batch = i === 0 ? order.slice(0, firstSize) : order.slice(i, i + 3);
    if (!batch.length) break;
    let priorityCap = 8000;
    if (batch.length === 1) {
      if (batch[0] === "anicli") priorityCap = 25000;
      else if (batch[0] === "egydead") priorityCap = 18000;
      else if (batch[0] === "egybest") priorityCap = 18000;
      else if (batch[0] === "ako") priorityCap = 24000;
      else if (prefix && batch[0] === prefix) priorityCap = 12000; // native scraper
    }
    let batchCap = 8000;
    if (batch.length > 1) {
      if (batch.includes("egydead") || batch.includes("egybest")) batchCap = 18000;
    }
    const cap = Math.min(
      batch.length === 1 ? priorityCap : batchCap,
      Math.max(1200, budget - Date.now()),
    );
    const settleMs = onBatch
      ? (batch.includes("egydead") || batch.includes("egybest") ? 9000 : 5000)
      : 800;
    i += i === 0 ? firstSize : 3;
    batchesRun += 1;

    // Finish the batch as soon as we have enough streams (or the batch cap hits),
    // so a slow provider never holds the response hostage.
    await new Promise((resolve) => {
      let pending = batch.length;
      let done = false;
      let settleTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(settleTimer);
        resolve();
      };
      const armSettle = () => {
        if (settleTimer || done) return;
        settleTimer = setTimeout(finish, settleMs);
      };

      batch.forEach((pid) => {
        const t0 = Date.now();

        let work;
        if (pid === "anicli") {
          work = withTimeout(animeStreams({ title: animeTitle, episode: episode ?? 1, movie: kind === "movie" }), cap);
        } else {
          const mod = loadProvider(pid);
          if (!mod || typeof mod.getStreams !== "function") {
            pending--;
            if (!pending) finish();
            return;
          }
          // Episode-level ids already point at one episode; a season/episode
          // argument makes the scraper look for something else and fail.
          const episodeLevelId = /watch\.php|[?&]vid=/i.test(String(id)) || prefix === "qdrama";
          const sArg = episodeLevelId ? null : season ?? null;
          const eArg = episodeLevelId ? null : episode ?? null;
          work = withTimeout(mod.getStreams(id, mediaType, sArg, eArg, { title }), cap)
            .then((streams) => (streams || [])
              .map((s) => cleanStream(s, pid))
              .filter(Boolean)
              .filter((s) => episodeMatchesStream(s, season, episode, id))
              .filter((s) => !sequelMismatchStream(s, title)));
        }

        work
          .then((list) => {
            const ms = Date.now() - t0;
            if (list.length) providerOk(pid, ms);

            const fresh = [];
            for (const s of list) {
              if (seen.has(s.url)) continue;
              seen.add(s.url);
              out.push(s);
              fresh.push(s);
            }
            if (fresh.length && onBatch) onBatch(fresh, out);
            if (fresh.length) armSettle();
            if (uniqueCount() >= 3) finish();
            if (pid === "egydead" && out.length) finish();
          })
          .catch(() => {
            providerFail(pid);
            if (pid === "egydead" && out.length) finish();
          })
          .finally(() => {
            pending--;
            if (!pending) finish();
          });
      });

      if (!pending) finish();
      setTimeout(finish, cap + 400);
    });

    if (isAnime && out.length >= 1) break;
    if (uniqueCount() >= 3) break;
    if (native && out.length > 0) break;
    if (out.length >= 1 && batchesRun >= 2) break;
  }

  return { out, order };
}

const streamCache = new Map();
const inflightStreams = new Map();
const negativeStreams = new Map();
const STREAM_TTL = 6 * 60 * 1000;
const NEGATIVE_TTL = 45 * 1000;
const streamKey = ({ id, type, season, episode, anime, title }) => {
  const prefix = (/^([a-z0-9][a-z0-9-]*)_/i.exec(String(id || "")) || [])[1]?.toLowerCase() || "";
  // Title matters only for dead-provider fallback, where the same id is resolved
  // by searching a different title.
  const foreignPrefix = prefix && !["egydead", "egybest", "anicli"].includes(prefix);
  const titleKeyPart = foreignPrefix ? `:${norm(title || "").slice(0, 80)}` : "";
  return `${type}:${anime ? 1 : 0}:${id}:${type === "movie" ? 0 : season || 0}:${type === "movie" ? 0 : episode || 0}${titleKeyPart}`;
};

function streamCacheGet(args) {
  const hit = streamCache.get(streamKey(args));
  if (hit && Date.now() - hit.at < STREAM_TTL) return hit.streams;
  return null;
}

function streamCacheSet(args, streams) {
  if (!streams?.length) {
    negativeStreams.set(streamKey(args), Date.now());
    return;
  }
  negativeStreams.delete(streamKey(args));
  streamCache.set(streamKey(args), { at: Date.now(), streams: streams.slice(0, 30) });
  if (streamCache.size > 200) streamCache.delete(streamCache.keys().next().value);
}

function streamIsNegative(args) {
  const key = streamKey(args);
  const at = negativeStreams.get(key);
  if (!at) return false;
  if (Date.now() - at < NEGATIVE_TTL) return true;
  negativeStreams.delete(key);
  return false;
}

async function resolveStreams(args) {
  const key = streamKey(args);
  const hit = streamCacheGet(args);
  if (hit) return { streams: hit, tried: 0, cached: true };
  if (streamIsNegative(args)) return { streams: [], tried: 0, cached: true, empty: true };

  if (inflightStreams.has(key)) return inflightStreams.get(key);

  const job = (async () => {
    const { out, order } = await runProviders(args);
    out.sort((a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0) || providerRank(a.provider) - providerRank(b.provider));
    const streams = out.slice(0, 30);
    streamCacheSet(args, streams);
    return { streams, tried: order.length };
  })().finally(() => inflightStreams.delete(key));

  inflightStreams.set(key, job);
  return job;
}

/* ------------------------------------------------------------------ */
/* Subtitles                                                           */
/* ------------------------------------------------------------------ */

const subsCache = new Map();
const YIFY_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const yifySrtCache = new Map();
const yifyTrackStore = new Map();

function unzipFirstText(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString("utf8");
    off += 46 + nameLen + extraLen + commentLen;
    if (!/\.(srt|vtt)$/i.test(name)) continue;
    if (buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lName = buf.readUInt16LE(localOff + 26);
    const lExtra = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lName + lExtra;
    const data = buf.slice(start, start + compSize);
    try {
      return method === 0 ? data.toString("utf8") : zlib.inflateRawSync(data).toString("utf8");
    } catch { return null; }
  }
  return null;
}

async function yifyArabicSrt(imdb) {
  const key = String(imdb || "");
  if (!/^tt\d+$/i.test(key)) return null;
  const hit = yifySrtCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000) return hit.srt;
  try {
    const page = await fetch(`https://yifysubtitles.ch/movie-imdb/${key}`, {
      headers: { "User-Agent": YIFY_UA, Accept: "text/html" },
      signal: AbortSignal.timeout(12000),
    });
    if (!page.ok) return null;
    const html = await page.text();
    const link = html.match(/href="([^"]*\/subtitles\/[^"]*arabic[^"]*)"/i)?.[1];
    if (!link) return null;
    const detail = await fetch(`https://yifysubtitles.ch${link}`, {
      headers: { "User-Agent": YIFY_UA, Referer: "https://yifysubtitles.ch/" },
      signal: AbortSignal.timeout(12000),
    });
    if (!detail.ok) return null;
    const detailHtml = await detail.text();
    const zipPath = detailHtml.match(/href="([^"]*\.zip)"/i)?.[1];
    if (!zipPath) return null;
    const zip = await fetch(zipPath.startsWith("http") ? zipPath : `https://yifysubtitles.ch${zipPath}`, {
      headers: { "User-Agent": YIFY_UA, Referer: "https://yifysubtitles.ch/" },
      signal: AbortSignal.timeout(15000),
    });
    if (!zip.ok) return null;
    const srt = unzipFirstText(Buffer.from(await zip.arrayBuffer()));
    if (!srt || !srt.includes("-->")) return null;
    yifySrtCache.set(key, { at: Date.now(), srt });
    capMap(yifySrtCache, 200);
    return srt;
  } catch {
    return null;
  }
}


async function opensubsV3Search(imdb, type, season, episode) {
  if (!/^tt\d+$/i.test(String(imdb || ""))) return [];
  const path = type === "series"
    ? `series/${imdb}:${season || 1}:${episode || 1}`
    : `movie/${imdb}`;
  try {
    const res = await fetch(`https://opensubtitles-v3.strem.io/subtitles/${path}.json`, {
      headers: { "User-Agent": "ABYSS v2" },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data?.subtitles || [])
      .filter((s) => /^(ara|ar)$/i.test(String(s.lang || "")))
      .slice(0, 3)
      .map((s) => ({
        url: String(s.url || ""),
        lang: "ar",
        label: s.title ? `OpenSubtitles — ${s.title}`.slice(0, 70) : "OpenSubtitles — Arabic",
        source: "opensubtitles-v3",
        format: "srt",
      }))
      .filter((s) => /^https?:/i.test(s.url));
  } catch {
    return [];
  }
}

async function opensubsSearch(imdb, lang) {
  if (!OPENSUBS_KEY || !imdb) return [];
  try {
    const res = await fetch(
      `https://api.opensubtitles.com/api/v1/subtitles?imdb_id=${String(imdb).replace(/^tt/, "")}&languages=${encodeURIComponent(lang)}`,
      { headers: { "Api-Key": OPENSUBS_KEY, "User-Agent": "ABYSS v2" } },
    );
    if (!res.ok) return [];
    const data = await res.json();
    const files = [];
    for (const item of (data?.data || []).slice(0, 4)) {
      const f = item?.attributes?.files?.[0];
      if (f?.file_id) files.push(f);
    }
    const out = [];
    for (const f of files.slice(0, 2)) {
      const dl = await fetch("https://api.opensubtitles.com/api/v1/download", {
        method: "POST",
        headers: { "Api-Key": OPENSUBS_KEY, "Content-Type": "application/json", "User-Agent": "ABYSS v2" },
        body: JSON.stringify({ file_id: f.file_id }),
      });
      if (!dl.ok) continue;
      const j = await dl.json();
      if (j?.link) out.push({ url: j.link, lang, label: j.file_name || "Arabic", source: "opensubtitles", format: "srt" });
    }
    return out;
  } catch {
    return [];
  }
}

/* ---------------- MovieBox Arabic subtitles (keyless) ---------------- */
/*
 * The visitor API is signed with HMAC-MD5; a guest token unlocks search and
 * external captions. Streams from play-info are a decoy ("update your app"
 * trailer), but get-ext-captions returns real Arabic SRTs (often Windows-1256).
 */
const MB_BASE = "https://api.inmoviebox.com/wefeed-mobile-bff";
const MB_KEY = process.env.MOVIEBOX_PRIMARY_KEY || "76iRl07s0xSN9jqmEWAt79EBJZulIQIsV64FZr2O";
const MB_UA = "com.community.mbox.in/50020042 (Linux; Android 16; sdk_gphone64_x86_64; Cronet/133.0.6876.3)";
const mbState = { token: null, at: 0, device: crypto.randomBytes(16).toString("hex") };

function mbSign(url, method = "GET", body = "") {
  const timestamp = Date.now();
  const u = new URL(url);
  const params = [];
  u.searchParams.forEach((v, k) => params.push([decodeURIComponent(k), decodeURIComponent(v)]));
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const qs = params.map(([k, v]) => `${k}=${v}`).join("&");
  const canonicalUrl = qs ? `${u.pathname}?${qs}` : u.pathname;
  let bodyHash = "";
  let bodyLength = "";
  if (body) {
    bodyLength = String(Buffer.byteLength(body, "utf8"));
    bodyHash = crypto.createHash("md5").update(body, "utf8").digest("hex");
  }
  const canonical = [method.toUpperCase(), "application/json", "application/json; charset=utf-8", bodyLength, String(timestamp), bodyHash, canonicalUrl].join("\n");
  const sig = crypto.createHmac("md5", Buffer.from(MB_KEY, "base64")).update(canonical, "utf8").digest("base64");
  const rev = String(timestamp).split("").reverse().join("");
  return {
    "x-tr-signature": `${timestamp}|2|${sig}`,
    "x-client-token": `${timestamp},${crypto.createHash("md5").update(rev, "utf8").digest("hex")}`,
  };
}

async function mbRequest(url, { method = "GET", body = "", token = null } = {}) {
  const headers = {
    "User-Agent": MB_UA,
    Accept: "application/json",
    "Content-Type": "application/json; charset=utf-8",
    "x-client-info": JSON.stringify({ package_name: "com.community.mbox.in", device_id: mbState.device }),
    "x-client-status": "0",
    ...mbSign(url, method, body),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: method === "POST" ? body : undefined,
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    if (res.status === 441) { mbState.token = null; mbState.at = 0; }
    return null;
  }
  return res.json();
}

async function mbVisitorToken() {
  if (mbState.token && Date.now() - mbState.at < 12 * 3600 * 1000) return mbState.token;
  const url = `${MB_BASE}/user-api/visitor-login`;
  const data = await mbRequest(url, { method: "POST", body: "{}" }).catch(() => null);
  const token = data?.data?.token || null;
  if (token) {
    mbState.token = token;
    mbState.at = Date.now();
  }
  return token;
}

function mbPickSubject(subjects, { title, original, year, type }) {
  const wantType = type === "series" ? 2 : 1;
  const norm = (s) => String(s || "").toLowerCase().replace(/\[[^\]]*\]/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const wanted = [norm(title), norm(original)].filter(Boolean);
  let best = null;
  let bestScore = -1;
  for (const s of subjects) {
    if (Number(s.subjectType) !== wantType) continue;
    const label = norm(s.title);
    let score = 0;
    for (const w of wanted) {
      if (!w) continue;
      if (label === w) score = Math.max(score, 100);
      else if (label.includes(w) || w.includes(label)) score = Math.max(score, 60);
    }
    const y = Number(String(s.releaseDate || "").slice(0, 4));
    if (year && y) score += Math.max(0, 20 - Math.abs(y - Number(year)) * 4);
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return best;
}

async function movieboxCaptions({ title, original, year, type, season, episode }) {
  try {
    const token = await mbVisitorToken();
    if (!token || !title) return [];

    const searchUrl = `${MB_BASE}/subject-api/search/v2`;
    let subjects = [];
    const queries = [...new Set([original, title].filter(Boolean))];
    for (const q of queries) {
      const body = JSON.stringify({ page: 1, perPage: 10, keyword: q });
      const data = await mbRequest(searchUrl, { method: "POST", body, token }).catch(() => null);
      subjects.push(...((data?.data?.results || []).flatMap((r) => r.subjects || [])));
      if (subjects.length >= 15) break;
    }
    const subject = mbPickSubject(subjects, { title, original, year, type });
    if (!subject) return [];

    const sid = subject.subjectId;
    const s = Number(season) || 1;
    const e = Number(episode) || 1;
    const isMovie = type !== "series";
    const resUrl = `${MB_BASE}/subject-api/resource/v2?subjectId=${sid}&se=${isMovie ? 0 : s}&ep=${isMovie ? 0 : s * 100 + e}&isVip=true`;
    const res = await mbRequest(resUrl, { token }).catch(() => null);
    const list = res?.data?.list || [];
    const resource = list.find((x) => Number(x.episode) === (isMovie ? 0 : s * 100 + e)) || list[0];
    if (!resource?.resourceId) return [];

    const capUrl = `${MB_BASE}/subject-api/get-ext-captions?resourceId=${encodeURIComponent(resource.resourceId)}&subjectId=${encodeURIComponent(sid)}&episode=${isMovie ? 0 : s * 100 + e}`;
    const caps = await mbRequest(capUrl, { token }).catch(() => null);
    const tracks = caps?.data?.extCaptions || [];
    return tracks
      .filter((c) => c?.url && /^ar/i.test(String(c.lan || "")))
      .slice(0, 3)
      .map((c) => ({
        url: String(c.url),
        lang: "ar",
        label: c.lanName || "Arabic",
        source: "moviebox",
        format: "srt",
      }));
  } catch {
    return [];
  }
}

async function tmdbTitleMeta(id, type) {
  const media = type === "movie" ? "movie" : "tv";
  let tmdbId = /^\d+$/.test(String(id)) ? String(id) : "";
  if (!tmdbId && /^tt\d+$/i.test(String(id))) {
    const found = await fetchJson(`${TMDB}/find/${id}?api_key=${TMDB_KEY}&external_source=imdb_id`, { ttl: META_TTL });
    const pick = media === "movie" ? found?.movie_results?.[0] : found?.tv_results?.[0];
    tmdbId = pick?.id ? String(pick.id) : "";
  }
  if (!tmdbId) return null;
  const d = await fetchJson(`${TMDB}/${media}/${tmdbId}?api_key=${TMDB_KEY}&language=${TMDB_LANG}`, { ttl: META_TTL });
  if (!d) return null;
  return {
    title: d.title || d.name || "",
    original: d.original_title || d.original_name || "",
    year: String(d.release_date || d.first_air_date || "").slice(0, 4),
  };
}

const subsInflight = new Map();

async function searchSubtitles({ id, type, season, episode, lang = "ar" }) {
  const key = `${id}|${type}|${season || 0}|${episode || 0}|${lang}`;
  const hit = subsCache.get(key);
  if (hit) {
    const ttl = hit.data?.length ? 30 * 60 * 1000 : 5 * 60 * 1000;
    if (Date.now() - hit.at < ttl) return hit.data;
  }
  if (subsInflight.has(key)) return subsInflight.get(key);

  const job = (async () => {
    const out = [];
    const imdb = await imdbFromTmdb(id, type);
    const numeric = imdb || (/^\d+$/.test(String(id)) ? String(id) : "");

    if (WYZIE_KEY && numeric) {
      const qs = new URLSearchParams({ id: numeric, language: lang, key: WYZIE_KEY });
      if (season) qs.set("season", String(season));
      if (episode) qs.set("episode", String(episode));
      const data = await fetchJson(`https://sub.wyzie.io/search?${qs}`, { ttl: 10 * 60 * 1000 });
      const arr = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
      for (const s of arr) {
        if (!s?.url) continue;
        out.push({
          url: String(s.url),
          lang: s.language || lang,
          label: s.display || s.language || "Arabic",
          source: s.source || "wyzie",
          format: s.format || "",
        });
      }
    }

    if (!out.length) out.push(...(await opensubsSearch(imdb, lang)));

    // Keyless OpenSubtitles v3 Stremio addon: Arabic SRT for movies and episodes.
    if (!out.length && lang === "ar" && imdb) {
      out.push(...(await opensubsV3Search(imdb, type, season, episode)));
    }

    // YIFY has keyless Arabic movie subtitles (zip → SRT).
    if (!out.length && type !== "series" && lang === "ar" && imdb) {
      const srt = await yifyArabicSrt(imdb).catch(() => null);
      if (srt) {
        const token = crypto.randomUUID();
        yifyTrackStore.set(token, { at: Date.now(), srt });
        capMap(yifyTrackStore, 300);
        out.push({
          url: `/api/subs/yify?t=${token}`,
          lang: "ar",
          label: "YIFY — Arabic",
          source: "yify",
          format: "srt",
        });
      }
    }

    if (!out.length) {
      const meta = await tmdbTitleMeta(id, type).catch(() => null);
      if (meta) {
        const caps = await movieboxCaptions({ ...meta, type, season, episode }).catch(() => []);
        out.push(...caps);
      }
    }

    subsCache.set(key, { at: Date.now(), data: out });
    capMap(subsCache, 300);
    return out;
  })().finally(() => subsInflight.delete(key));

  subsInflight.set(key, job);
  return job;
}

/* ------------------------------------------------------------------ */
/* Watch parties (SSE)                                                 */
/* ------------------------------------------------------------------ */

const parties = new Map();
const PARTY_TTL = 6 * 60 * 60 * 1000;

function newCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 6; i++) s += alphabet[crypto.randomInt(alphabet.length)];
  return parties.has(s) ? newCode() : s;
}

function partySend(party, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of party.clients) {
    try { res.write(payload); } catch { party.clients.delete(res); }
  }
}

function partySnapshot(party) {
  return {
    code: party.code,
    title: party.title,
    itemId: party.itemId,
    type: party.type,
    season: party.season,
    episode: party.episode,
    state: party.state,
    source: party.source,
    control: party.control,
    hostCid: party.hostCid,
    members: party.members.size,
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [code, p] of parties) {
    if (now - p.createdAt > PARTY_TTL) {
      partySend(p, "closed", { reason: "expired" });
      for (const res of p.clients) { try { res.end(); } catch {} }
      parties.delete(code);
    } else {
      for (const res of p.clients) { try { res.write(": ping\n\n"); } catch {} }
    }
  }
}, 25000).unref?.();

/* ------------------------------------------------------------------ */
/* Static + proxy                                                      */
/* ------------------------------------------------------------------ */

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".webp": "image/webp", ".woff2": "font/woff2", ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });

const COMPRESSIBLE = /json|text|javascript|css|svg/i;
const encodedCache = new Map();
const HAS_ZSTD = typeof zlib.zstdCompressSync === "function";

function negotiate(acceptEncoding = "") {
  const ae = String(acceptEncoding).toLowerCase();
  if (ae.includes("br")) return "br";
  if (HAS_ZSTD && ae.includes("zstd")) return "zstd";
  if (ae.includes("gzip") || ae.includes("deflate")) return "gzip";
  return "";
}

function encodeBody(buf, enc, quality = 5) {
  if (!enc || buf.length < 1024) return buf;
  const key = crypto.createHash("sha1").update(buf).digest("hex") + ":" + enc + ":" + quality;
  const hit = encodedCache.get(key);
  if (hit) return hit;
  const out =
    enc === "br"
      ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality } })
      : enc === "zstd"
        ? zlib.zstdCompressSync(buf)
        : zlib.gzipSync(buf, { level: 6 });
  if (encodedCache.size > 300) encodedCache.clear();
  encodedCache.set(key, out);
  return out;
}

function send(res, req, status, body, type, cache = "no-store") {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const etag = `"${crypto.createHash("sha1").update(buf).digest("base64url").slice(0, 16)}"`;
  const headers = {
    "Content-Type": type,
    "Cache-Control": cache,
    ETag: etag,
    Vary: "Accept-Encoding",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "geolocation=(), microphone=(self)",
    "X-Frame-Options": "SAMEORIGIN",
  };
  if (/text\/html/i.test(type)) {
    headers["Content-Security-Policy"] =
      "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' blob: data: https:; connect-src 'self' https:; frame-src https://www.youtube-nocookie.com https://www.youtube.com; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'";
  }

  if (req && req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }

  let out = buf;
  if (COMPRESSIBLE.test(type)) {
    const enc = negotiate(req?.headers["accept-encoding"]);
    if (enc && buf.length >= 1024) {
      const quality = /javascript|css|svg/i.test(type) ? 9 : 5;
      out = encodeBody(buf, enc, quality);
      headers["Content-Encoding"] = enc;
    }
  }
  headers["Content-Length"] = out.length;
  res.writeHead(status, headers);
  res.end(out);
}

function json(res, code, obj, cache = "no-store") {
  return send(res, res.reqRef || null, code, JSON.stringify(obj), "application/json; charset=utf-8", cache);
}

const PUBLIC_HOSTS = new Set(
  String(process.env.ABYSS_PUBLIC_HOSTS || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
);

function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  let host = String(hostHeader).toLowerCase().trim();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end > 0 ? host.slice(1, end) : host;
  } else {
    host = host.split(":")[0];
  }
  if (host === "localhost" || host === "::1" || host === "0.0.0.0") return true;
  const own = os.hostname().toLowerCase();
  if (host === own || host === `${own}.local` || host.endsWith(".ts.net")) return true;
  // PaaS default hostnames and any explicitly configured public domain.
  if (host.endsWith(".code.run") || host.endsWith(".northflank.app")) return true;
  if ([...PUBLIC_HOSTS].some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) return true;
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a === 10 || a === 127 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254);
  }
  return false;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.host === req.headers.host;
  } catch {
    return false;
  }
}

function isPrivateHost(host) {
  const h = host.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h === "::1" || h === "[::1]") return true;
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
    (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function isPrivateIp(ip) {
  const v = String(ip || "").toLowerCase();
  if (!v) return true;
  if (v.includes(":")) {
    if (v === "::1" || v === "::") return true;
    if (v.startsWith("::ffff:")) return isPrivateIp(v.slice(7));
    return /^(fc|fd|fe8|fe9|fea|feb)/.test(v);
  }
  const p = v.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isFinite(n))) return true;
  return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) ||
    (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || p[0] >= 224;
}

// Resolve a URL and reject loopback/LAN/link-local targets, including DNS rebinding
// tricks such as 127.0.0.1.nip.io. Every redirect hop must call this again.
const dnsGuardCache = new Map();

async function assertPublicUrl(target) {
  if (!target || !/^https?:$/.test(target.protocol)) throw Object.assign(new Error("blocked"), { status: 400 });
  if (isPrivateHost(target.hostname)) throw Object.assign(new Error("blocked"), { status: 400 });
  const host = target.hostname.toLowerCase();
  const hit = dnsGuardCache.get(host);
  // Cache only failures: re-resolve allowed hosts so a rebinding DNS answer can
  // never reuse an old "public" result.
  if (hit && !hit.ok && Date.now() - hit.at < 60_000) {
    throw Object.assign(new Error("blocked"), { status: 400 });
  }
  let addrs = [];
  try {
    addrs = await lookup(target.hostname, { all: true, verbatim: true });
  } catch {
    dnsGuardCache.set(host, { at: Date.now(), ok: false });
    throw Object.assign(new Error("unresolvable"), { status: 400 });
  }
  const ok = addrs.length > 0 && !addrs.some((a) => isPrivateIp(a.address));
  dnsGuardCache.set(host, { at: Date.now(), ok });
  if (dnsGuardCache.size > 300) dnsGuardCache.clear();
  if (!ok) throw Object.assign(new Error("blocked"), { status: 400 });
  return true;
}

function requestOnce(target, headers, insecure = false) {
  return new Promise((resolve, reject) => {
    const lib = target.protocol === "https:" ? https : http;
    const req = lib.request(
      target,
      {
        method: "GET",
        headers,
        rejectUnauthorized: !insecure,
        timeout: 30000,
        agent: target.protocol === "https:" ? httpsAgent : httpAgent,
      },
      resolve,
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("upstream timeout")));
    req.end();
  });
}

function preferAudio(text) {
  const lines = text.split(/\r?\n/);
  const audio = lines.filter((l) => /^#EXT-X-MEDIA:TYPE=AUDIO/i.test(l));
  if (!audio.length) return text;
  let best = -1;
  let bestScore = 99;
  audio.forEach((l, i) => {
    const t = l.toLowerCase();
    const s = /language="ar"|name="arabic/.test(t) ? 0 : /language="en"|name="english/.test(t) ? 1 : 2;
    if (s < bestScore) { bestScore = s; best = i; }
  });
  if (best < 0 || bestScore >= 2) return text;
  return lines.map((l) => {
    if (!/^#EXT-X-MEDIA:TYPE=AUDIO/i.test(l)) return l;
    let out = l.replace(/DEFAULT=(YES|NO)/i, "DEFAULT=NO").replace(/AUTOSELECT=(YES|NO)/i, "AUTOSELECT=NO");
    if (l === audio[best]) out = out.replace(/DEFAULT=NO/i, "DEFAULT=YES").replace(/AUTOSELECT=NO/i, "AUTOSELECT=YES");
    return out;
  }).join("\n");
}

function proxyHlsText(text, base, referer) {
  const ref = encodeURIComponent(referer || `${base.protocol}//${base.hostname}/`);
  const wrap = (u) => {
    if (!u || /^(data|blob):/i.test(u) || u.startsWith("/api/stream?")) return u;
    let abs;
    try { abs = new URL(u, base).href; } catch { return u; }
    if (!/^https?:/i.test(abs)) return u;
    return `/api/stream?u=${encodeURIComponent(abs)}&r=${ref}`;
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith("#")) {
        if (/^#EXT-X-(?:KEY|MAP|MEDIA|I-FRAME-STREAM-INF|SESSION-DATA|PRELOAD-HINT)/i.test(t) && /URI="/i.test(t)) {
          return line.replace(/URI="([^"]+)"/i, (_, u) => `URI="${wrap(u)}"`);
        }
        return line;
      }
      return wrap(t);
    })
    .join("\n");
}

async function proxyFetch(req, res, target, headers) {
  let up;
  try {
    up = await fetch(target.href, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    return false;
  }
  const type = String(up.headers.get("content-type") || "");
  const isPlaylist = /mpegurl/i.test(type) || /\.(m3u8|txt)(\?|$)/i.test(target.pathname);
  if (isPlaylist) {
    const text = await up.text().catch(() => "");
    if (!text.includes("#EXTM3U")) return false;
    const finalUrl = (() => { try { return new URL(up.url || target.href); } catch { return target; } })();
    const body = preferAudio(proxyHlsText(text, finalUrl, headers.Referer));
    res.writeHead(200, {
      "Content-Type": "application/vnd.apple.mpegurl",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "Referrer-Policy": "no-referrer",
    });
    res.end(body);
    return true;
  }
  if (/^(text\/html|application\/xhtml|image\/)/i.test(type)) return false;
  if (!up.ok && up.status !== 206) return false;
  const pass = {};
  for (const key of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified"]) {
    const value = up.headers.get(key);
    if (value) pass[key] = value;
  }
  if (new URL(req.url || "/", "http://localhost").searchParams.get("dl") === "1") {
    const name = decodeURIComponent(target.pathname.split("/").pop() || "video.mp4").replace(/["\\]/g, "");
    pass["Content-Disposition"] = `attachment; filename="${name}"`;
  }
  res.writeHead(up.status || 200, {
    ...pass,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "Referrer-Policy": "no-referrer",
  });
  if (!up.body) {
    res.end();
    return true;
  }
  Readable.fromWeb(up.body).pipe(res);
  return true;
}

async function proxyStream(req, res, src) {
  let target;
  try { target = new URL(src); } catch { return json(res, 400, { error: "bad url" }); }
  try { await assertPublicUrl(target); } catch { return json(res, 400, { error: "blocked" }); }

  const headers = {
    "User-Agent": UA,
    Accept: "*/*",
    Referer:
      req.headers["x-referer"] ||
      new URL(req.url || "/", "http://localhost").searchParams.get("r") ||
      `${target.protocol}//${target.hostname}/`,
  };
  if (req.headers.range) headers.Range = req.headers.range;

  // Chrome asks for "bytes=N-" when sniffing large MP4s, and some CDNs answer by
  // streaming the whole remaining file (1+ GB). Cap open-ended ranges to a few MB
  // so the player gets a normal seekable chunk instead of a full-file download.
  if (/^bytes=\d+-$/.test(headers.Range)) {
    const start = Number(headers.Range.slice(6, -1));
    const CHUNK = 4 * 1024 * 1024;
    if (Number.isFinite(start) && start >= 0) headers.Range = `bytes=${start}-${start + CHUNK - 1}`;
  }

  // Some CDNs (egybestvid, streamwish mirrors) reject Node's TLS fingerprint
  // with a 403 HTML page while undici's fetch is accepted. Playlists always go
  // through fetch; other requests retry with fetch if the socket path is blocked.
  const looksPlaylist = /\.(m3u8|txt)(\?|$)/i.test(target.pathname);
  if (looksPlaylist) {
    // Fetch first: some hosts reject Node's TLS fingerprint. If fetch fails on
    // a certificate mismatch, fall through to requestOnce's insecure retry.
    if (await proxyFetch(req, res, target, headers)) return;
  }

  try {
    let upstream;
    try {
      upstream = await requestOnce(target, headers);
    } catch (err) {
      const code = String(err?.code || err?.message || "");
      if (/CERT|SSL|TLS|VERIFY|LEAF|SIGNATURE|SELF_SIGNED/i.test(code)) upstream = await requestOnce(target, headers, true);
      else throw err;
    }

    let hops = 0;
    while (upstream && [301, 302, 303, 307, 308].includes(upstream.statusCode) && upstream.headers.location && hops++ < 5) {
      upstream.resume();
      target = new URL(upstream.headers.location, target);
      try { await assertPublicUrl(target); } catch { return json(res, 400, { error: "blocked" }); }
      upstream = await requestOnce(target, headers, true);
    }

    // Never serve third-party HTML from the ABYSS origin: that turns the proxy
    // into a same-origin XSS surface.
    const upstreamType = String(upstream.headers["content-type"] || "");
    if (upstream.statusCode === 403 || /^(text\/html|application\/xhtml)/i.test(upstreamType)) {
      upstream.resume();
      if (await proxyFetch(req, res, target, headers)) return;
      if (upstream.statusCode === 403) return json(res, 502, { error: "upstream blocked" });
    }
    if (/^(text\/html|application\/xhtml)/i.test(upstreamType)) {
      upstream.resume();
      return json(res, 415, { error: "unsupported content" });
    }
    if (/^image\//i.test(upstreamType)) {
      upstream.resume();
      return json(res, 415, { error: "unsupported content" });
    }
    const typeOk = !upstreamType || /^(video\/|audio\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|mpegurl|mp4|octet-stream|dash\+xml)|binary\/octet-stream|text\/plain)/i.test(upstreamType);
    if (!typeOk) {
      upstream.resume();
      return json(res, 415, { error: "unsupported content" });
    }

    const pass = {};
    for (const k of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified"]) {
      const v = upstream.headers[k];
      if (v) pass[k] = v;
    }
    if (new URL(req.url || "/", "http://localhost").searchParams.get("dl") === "1") {
      const name = decodeURIComponent(target.pathname.split("/").pop() || "video.mp4").replace(/["\\]/g, "");
      pass["Content-Disposition"] = `attachment; filename="${name}"`;
    }

    // HLS playlists from hosters (vidmoly, streamruby, EarnVids .txt) point at
    // variant/segment URLs that do not send CORS headers. Rewrite every URI
    // through this proxy so hls.js keeps working and keeps the Referer.
    const ct = String(upstream.headers["content-type"] || "");
    const looksHls = /mpegurl/i.test(ct) || /\.(m3u8|txt)(\?|$)/i.test(target.pathname);
    if (looksHls && upstream.statusCode === 200) {
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      for await (const chunk of upstream) {
        total += chunk.length;
        if (total > 4 * 1024 * 1024) { tooLarge = true; break; }
        chunks.push(chunk);
      }
      if (tooLarge) {
        upstream.destroy();
        return json(res, 502, { error: "playlist too large" });
      }
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.includes("#EXTM3U")) {
        const body = preferAudio(proxyHlsText(text, target, headers.Referer));
        res.writeHead(200, {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Content-Length": Buffer.byteLength(body),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
          "Referrer-Policy": "no-referrer",
        });
        return res.end(body);
      }
      res.writeHead(upstream.statusCode || 200, {
        ...pass,
        "Content-Length": Buffer.byteLength(text),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "Referrer-Policy": "no-referrer",
      });
      return res.end(text);
    }

    res.writeHead(upstream.statusCode || 200, {
      ...pass,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "Referrer-Policy": "no-referrer",
    });
    upstream.pipe(res);
    upstream.on("error", () => res.destroy());
    req.on("close", () => upstream?.destroy());
  } catch {
    if (!res.headersSent) json(res, 502, { error: "upstream failed" });
    else res.end();
  }
}

function localSummary(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const parts = clean.split(/(?<=[.!?؟])\s+/).filter(Boolean);
  return parts.slice(0, 2).join(" ").slice(0, 320);
}

function srtToVtt(input) {
  const text = String(input || "").replace(/\r+/g, "").replace(/^\uFEFF/, "");
  const body = text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  const vtt = body.startsWith("WEBVTT") ? body : `WEBVTT\n\n${body}`;

  // Subtitles from the web often carry an ad cue (OpenSubtitles promo, …).
  const parts = vtt.split(/\n{2,}/);
  const head = parts.shift() || "WEBVTT";
  const keep = parts.filter((block) => !/osdb\.link|Open-SUBTITLES|Watch any video online|advertise your product|subscene\.com/i.test(block));
  return [head, ...keep].join("\n\n");
}

async function fetchText(url, headers = {}) {  const opts = { headers: { "User-Agent": UA, Accept: "*/*", ...headers } };
  try {
    const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(20000) });
    if (r.ok) return await r.text();
  } catch {}
  try {
    const res = await requestOnce(new URL(url), opts.headers, true);
    let data = "";
    res.setEncoding("utf8");
    for await (const chunk of res) data += chunk;
    return data;
  } catch {
    return "";
  }
}

async function fetchSubtitleText(url) {
  let target;
  try { target = new URL(url); } catch { return ""; }
  for (let hop = 0; hop < 4; hop++) {
    try { await assertPublicUrl(target); } catch { return ""; }
    let r;
    try {
      r = await fetch(target, {
        headers: { "User-Agent": UA, Accept: "*/*" },
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      return "";
    }
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.get("location")) {
      try { target = new URL(r.headers.get("location"), target); } catch { return ""; }
      continue;
    }
    if (!r.ok) return "";
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 3 * 1024 * 1024) return "";
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      try {
        return new TextDecoder("windows-1256").decode(buf);
      } catch {
        return buf.toString("utf8");
      }
    }
  }
  return "";
}

async function serveStatic(res, pathname) {
  let rel = pathname === "/" ? "index.html" : String(pathname).replace(/^[/\\]+/, "");
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.join(PUBLIC, rel);
  const inside = path.relative(PUBLIC, file);
  if (inside.startsWith("..") || path.isAbsolute(inside)) return notFound(res);
  try {
    const buf = await readFile(file);
    const ext = path.extname(file).toLowerCase();
    const immutable = [".css", ".js", ".woff2", ".png", ".jpg", ".webp", ".svg"].includes(ext) && !file.endsWith("sw.js");
    const cache = file.endsWith("sw.js")
      ? "no-cache"
      : [".html"].includes(ext)
        ? "no-cache"
        : immutable
          ? "public, max-age=31536000, immutable"
          : "public, max-age=600";
    return send(res, res.reqRef || null, 200, buf, MIME[ext] || "application/octet-stream", cache);
  } catch {
    notFound(res);
  }
}

function notFound(res) {
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("404");
}

async function readBody(req, limit = 8192) {
  let body = "";
  let tooLarge = false;
  for await (const c of req) {
    if (tooLarge) continue; // drain, keep the keep-alive connection healthy
    body += c;
    if (body.length > limit) {
      tooLarge = true;
      body = "";
    }
  }
  if (tooLarge) {
    const err = new Error("too large");
    err.status = 413;
    throw err;
  }
  try { return JSON.parse(body || "{}"); } catch { return {}; }
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

const busyCounts = new Map();
function guardBusy(res, key, max) {
  const n = busyCounts.get(key) || 0;
  if (n >= max) return false;
  busyCounts.set(key, n + 1);
  res.on("close", () => busyCounts.set(key, Math.max(0, (busyCounts.get(key) || 1) - 1)));
  return true;
}

const server = http.createServer(async (req, res) => {
  res.reqRef = req;
  if (!hostAllowed(req.headers.host)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("403 forbidden host");
  }
  let url;
  try {
    url = new URL(req.url || "/", "http://localhost");
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("400");
  }
  const p = url.pathname;
  if (req.method === "POST" && !sameOrigin(req)) return json(res, 403, { error: "origin" });

  if (p === "/" && typeof res.writeEarlyHints === "function") {
    try {
      res.writeEarlyHints({
        link: [
          "<https://wsrv.nl>; rel=preconnect",
          "<https://image.tmdb.org>; rel=preconnect",
          "<https://fonts.gstatic.com>; rel=preconnect",
        ],
      });
    } catch {}
  }

  try {
    if (p === "/api/read/image") {
      const raw = url.searchParams.get("url") || "";
      let target;
      try { target = new URL(raw); } catch { return json(res, 400, { error: "bad image url" }); }
      const host = target.hostname.toLowerCase();
      const allowed =
        /(^|\.)mangakatana\.com$/.test(host) ||
        /(^|\.)2xstorage\.com$/.test(host) || /(^|\.)appswat\.com$/.test(host) ||
        /(^|\.)mangadex\.org$/.test(host) || /(^|\.)mangadex\.network$/.test(host) || /(^|\.)mangalik\.net$/.test(host) ||
        /(^|\.)mangaleknet\.com$/.test(host) || /(^|\.)lekmanga\.online$/.test(host) || /(^|\.)lekmanga\.site$/.test(host) ||
        /(^|\.)manga-leko\.site$/.test(host) ||
        /(^|\.)mangalekpro\.com$/.test(host) || /(^|\.)manga-spark\.com$/.test(host) ||
        /(^|\.)like-manga\.net$/.test(host) ||
        /(^|\.)xoxocomic\.com$/.test(host) ||
        /(^|\.)weebcentral\.com$/.test(host) ||
        /(^|\.)compsci88\.com$/.test(host) ||
        /(^|\.)lastation\.us$/.test(host) ||
        /(^|\.)planeptune\.us$/.test(host) ||
        /(^|\.)novelphoenix\.com$/.test(host) ||
        /(^|\.)freewebnovel\.com$/.test(host) ||
        /(^|\.)novelfull\.com$/.test(host) ||
        /(^|\.)readnovelfull\.com$/.test(host) ||
        /(^|\.)novgo\.net$/.test(host) ||
        /(^|\.)comick\.(pictures|dev|io)$/.test(host) || /(^|\.)shamela\.ws$/.test(host) ||
        /(^|\.)gutenberg\.org$/.test(host);
      if (!allowed) return json(res, 403, { error: "image host not allowed" });
      const referer = host.includes("mangakatana") ? "https://mangakatana.com/" :
        host.includes("appswat") ? "https://appswat.com/" :
        host.includes("mangadex") ? "https://mangadex.org/" :
        host.includes("2xstorage") ? "https://www.mangagoku.com/" :
        // Keiyoushi Mangalek mirrors (covers/pages live on mangalek.<mirror> subdomains)
        host.includes("tempsolo") ? "https://mangaleknet.com/" :
        /(^|\.)(mangaleknet\.com|lekmanga\.online|lekmanga\.site|manga-leko\.site|like-manga\.net|mangalik\.net)$/.test(host) ? `https://${host.replace(/^mangalek\./, "")}/` :
        host.includes("manga-spark") ? "https://mangalekpro.com/" :
        host.includes("xoxocomic") ? "https://xoxocomic.com/" :
        host.includes("weebcentral") ? "https://weebcentral.com/" :
        host.includes("freewebnovel") ? "https://freewebnovel.com/" :
        host.includes("readnovelfull") ? "https://readnovelfull.com/" :
        host.includes("novelfull") ? "https://novelfull.com/" :
        host.includes("novgo") ? "https://novgo.net/" :
        host.includes("lastation") || host.includes("compsci88") || host.includes("planeptune") ? "https://weebcentral.com/" :
        host.includes("comick") ? "https://comick.io/" : "";
      const width = Math.max(0, Math.min(1600, Math.floor(Number(url.searchParams.get("w") || 0) || 0)));
      if (width && process.env.ABYSS_IMAGE_RESIZE !== "0") {
        try {
          const resized = await fetch(`${READER_SERVER_URL}/image`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: target.href, width, quality: 72, referer }),
            signal: AbortSignal.timeout(30000),
          });
          if (resized.ok && /^image\//.test(resized.headers.get("content-type") || "")) {
            const buffer = Buffer.from(await resized.arrayBuffer());
            res.writeHead(200, {
              "Content-Type": resized.headers.get("content-type") || "image/webp",
              "Content-Length": buffer.length,
              "Cache-Control": "public, max-age=604800, immutable",
              "X-Content-Type-Options": "nosniff",
            });
            return res.end(buffer);
          }
        } catch {}
      }
      // Direct fetch first; Cloudflare-walled hosts (XOXO, Manga Lek) 403 it,
      // so fall back to the reader worker, which fetches through the warm
      // Chrome helper's cleared session (tools/reader_server.py /image).
      const viaReaderWorker = async () => {
        const resized = await fetch(`${READER_SERVER_URL}/image`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: target.href, width: 1600, quality: 82, referer }),
          signal: AbortSignal.timeout(90000),
        });
        if (!resized.ok || !/^image\//.test(resized.headers.get("content-type") || "")) return false;
        const buffer = Buffer.from(await resized.arrayBuffer());
        res.writeHead(200, {
          "Content-Type": resized.headers.get("content-type") || "image/webp",
          "Content-Length": buffer.length,
          "Cache-Control": "public, max-age=604800, immutable",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(buffer);
        return true;
      };
      try {
        const upstream = await fetch(target.href, {
          headers: { "User-Agent": host.includes("mangadex") ? "ABYSS/2.1 (reader; contact: example@example.com)" : UA, ...(referer ? { Referer: referer } : {}) },
          signal: AbortSignal.timeout(30000),
        });
        if (!upstream.ok) {
          try { if (await viaReaderWorker()) return; } catch {}
          return json(res, 502, { error: "image unavailable" });
        }
        const type = upstream.headers.get("content-type") || "image/webp";
        const buffer = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(200, {
          "Content-Type": type,
          "Content-Length": buffer.length,
          "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(buffer);
      } catch (error) {
        try { if (await viaReaderWorker()) return; } catch {}
        console.error("reader image failed:", target.href, error?.name, error?.message);
        return json(res, 504, { error: "image timeout" });
      }
    }

    if (p === "/api/read/translate") {
      if (req.method !== "POST") return json(res, 405, { error: "use POST" });
      if (!NV_KEY) {
        return json(res, 503, {
          error: "translation_not_configured",
          message: "Translation is not configured on this server. Set NVIDIA_API_KEY and restart ABYSS.",
        });
      }
      const input = await readBody(req, 4096);
      const kind = String(input.kind || "").toLowerCase();
      const source = String(input.source || "").toLowerCase();
      const id = String(input.id || "").slice(0, 500);
      const chapter = String(input.chapter || "").slice(0, 200);
      const force = Boolean(input.force);
      if (kind !== "novel" || !TRANSLATABLE_SOURCES.has(source) || !id || !chapter) {
        return json(res, 400, { error: "unsupported_translation_source" });
      }
      const baseArgs = ["--kind", kind, "--source", source, "--lang", "en", "--page", "1"];
      const contentArgs = ["content", ...baseArgs, "--id", id, "--chapter", chapter];
      const content = await cachedReader(contentArgs.join("\u0001"), contentArgs, 120000);
      if (!content || content.error) {
        return json(res, 502, {
          error: "chapter_unavailable",
          message: content?.error || "The chapter could not be loaded from the source.",
        });
      }
      const blocks = normalizeBlocks(content);
      if (!blocks.length) return json(res, 422, { error: "empty_chapter" });
      const hashValue = sourceHash(blocks);
      const chapterKey = translationKey(kind, source, id, chapter);
      const criteria = {
        sourceHash: hashValue,
        targetLang: TRANSLATION_TARGET,
        model: NV_TRANSLATION_MODEL,
        promptVersion: TRANSLATION_PROMPT_VERSION,
      };
      const saved = await findSavedTranslation(TRANSLATION_DIR, chapterKey, criteria);
      if (saved && !force) {
        return json(res, 200, { ok: true, status: "complete", cached: true, translation: publicTranslation(saved) });
      }
      const infoArgs = ["info", ...baseArgs, "--id", id];
      const info = await cachedReader(infoArgs.join("\u0001"), infoArgs, 60000).catch(() => null);
      const job = startTranslationJob({
        kind, source, id, chapter,
        novelTitle: info?.title || content.novelTitle || "",
        chapterTitle: content.title || "",
        blocks,
        sourceHashValue: hashValue,
      });
      if (!job) return json(res, 503, { error: "translation_unavailable" });
      return json(res, 202, {
        ok: true,
        status: "running",
        jobId: job.id,
        progress: job.progress,
      });
    }

    if (p === "/api/read/translate/status") {
      if (req.method !== "GET") return json(res, 405, { error: "use GET" });
      const jobId = String(url.searchParams.get("jobId") || "");
      const job = translationJobs.get(jobId);
      if (!job) {
        return json(res, 404, {
          error: "translation_job_missing",
          message: "This translation job is no longer available. Try again.",
        });
      }
      if (job.status === "complete") {
        return json(res, 200, { ok: true, status: "complete", translation: job.translation, progress: job.progress });
      }
      if (job.status === "error") {
        return json(res, 200, { ok: false, status: "error", error: job.error, progress: job.progress });
      }
      return json(res, 200, { ok: true, status: "running", progress: job.progress });
    }

    if (p === "/api/read/translate-manga") {
      if (req.method !== "POST") return json(res, 405, { error: "use POST" });
      if (!NV_KEY) {
        return json(res, 503, {
          error: "translation_not_configured",
          message: "Translation is not configured on this server. Set NVIDIA_API_KEY and restart ABYSS.",
        });
      }
      if (!PYTHON || !existsSync(MANGA_OCR_SCRIPT)) return json(res, 503, { error: "ocr_unavailable" });
      const input = await readBody(req, 4096);
      const kind = String(input.kind || "").toLowerCase();
      const source = String(input.source || "").toLowerCase();
      const id = String(input.id || "").slice(0, 500);
      const chapter = String(input.chapter || "").slice(0, 200);
      const force = Boolean(input.force);
      const allowed = READER_SOURCES[kind];
      if ((kind !== "manga" && kind !== "comic") || !allowed?.has(source) || MANGA_ARABIC_SOURCES.has(source) || !id || !chapter) {
        return json(res, 400, { error: "unsupported_manga_translation_source" });
      }
      const baseArgs = ["--kind", kind, "--source", source, "--lang", "en", "--page", "1"];
      const contentArgs = ["content", ...baseArgs, "--id", id, "--chapter", chapter];
      const content = await cachedReader(contentArgs.join("\u0001"), contentArgs, 180000);
      if (!content || content.error) {
        return json(res, 502, { error: "chapter_unavailable", message: content?.error || "The chapter could not be loaded from the source." });
      }
      const allImages = (content.images || []).map(String).filter(Boolean);
      if (!allImages.length) return json(res, 422, { error: "no_pages", message: "This chapter has no page images to translate." });
      const truncated = allImages.length > MANGA_TR_MAX_PAGES;
      const images = allImages.slice(0, MANGA_TR_MAX_PAGES);
      const key = hashText(`${kind}\u0001${source}\u0001${id}\u0001${chapter}\u0001${images.length}\u0001${images[0]}`);
      const cacheFile = path.join(MANGA_TR_DIR, `${key.slice(0, 40)}.json`);
      const runningId = mangaTrRunning.get(key);
      const running = runningId ? mangaTrJobs.get(runningId) : null;
      if (running && running.status === "running") {
        return json(res, 202, { ok: true, status: "running", jobId: running.id, progress: running.progress });
      }
      if (!force) {
        try {
          const saved = JSON.parse(await readFile(cacheFile, "utf8"));
          if (saved?.status === "complete" && saved.letterVersion === MANGA_LETTER_VERSION && saved.trVersion === MANGA_TR_VERSION && saved.ocrEngine === MANGA_OCR_ENGINE) {
            return json(res, 200, { ok: true, status: "complete", cached: true, translation: saved });
          }
          // Older caches keep OCR, then leftover English is retried and pages are relettered.
          if (saved?.status === "complete" && saved.ocrEngine === MANGA_OCR_ENGINE && saved.trVersion === MANGA_TR_VERSION && Array.isArray(saved.pages)) {
            await mkdir(MANGA_TR_DIR, { recursive: true });
            const jobId = crypto.randomUUID();
            const jobFile = path.join(MANGA_TR_DIR, `${jobId}.job.json`);
            const pages = images.map((image, i) => ({
              page: i + 1,
              url: `http://127.0.0.1:${PORT}/api/read/image?url=${encodeURIComponent(image)}&w=1400`,
            }));
            await writeFile(jobFile, JSON.stringify({ pages }), "utf8");
            const needsRepair = saved.trVersion !== MANGA_TR_VERSION;
            const job = {
              id: jobId, key, cacheFile, jobFile, progressFile: path.join(MANGA_TR_DIR, `${jobId}.progress.json`),
              status: "running", phase: needsRepair ? "translate" : "letter",
              kind, source, idValue: id, chapter,
              title: saved.title || "", chapterTitle: saved.chapterTitle || "",
              truncated,
              progress: { phase: needsRepair ? "translate" : "letter", done: 0, total: saved.pages.length },
              result: null, error: null,
              createdAt: Date.now(), updatedAt: Date.now(),
            };
            mangaTrJobs.set(jobId, job);
            mangaTrRunning.set(key, jobId);
            (async () => {
              try {
                const leftoverBefore = (saved.pages || []).reduce((n, page) => n + (page.lines || []).filter(mangaLineNeedsFix).length, 0);
                const repaired = needsRepair ? await repairMangaPages(saved.pages, job) : saved.pages;
                const leftoverAfter = (repaired || []).reduce((n, page) => n + (page.lines || []).filter(mangaLineNeedsFix).length, 0);
                const ok = await letterMangaPages(job, repaired);
                const record = {
                  ...saved,
                  pages: repaired,
                  trVersion: (!needsRepair || leftoverAfter < leftoverBefore || leftoverAfter === 0) ? MANGA_TR_VERSION : (saved.trVersion || ""),
                  letterVersion: ok ? MANGA_LETTER_VERSION : "",
                  letterKey: ok ? key.slice(0, 40) : "",
                };
                await writeFile(cacheFile, JSON.stringify(record), "utf8");
                job.result = record;
                job.status = "complete";
              } catch (error) {
                job.status = "error";
                job.error = { code: "MANGA_LETTER_FAILED", message: String(error?.message || "Lettering failed.").slice(0, 300) };
              } finally {
                mangaTrRunning.delete(key);
                await clearMangaJobFiles(job);
                await sweepMangaTranslationCache(job.status === "complete" ? "complete" : "failed");
                setTimeout(() => mangaTrJobs.delete(jobId), 30 * 60 * 1000).unref?.();
              }
            })();
            return json(res, 202, { ok: true, status: "running", jobId, progress: job.progress });
          }
        } catch {}
      } else {
        await unlink(cacheFile).catch(() => {});
      }
      const infoArgs = ["info", ...baseArgs, "--id", id];
      const info = await cachedReader(infoArgs.join("\u0001"), infoArgs, 60000).catch(() => null);
      await mkdir(MANGA_TR_DIR, { recursive: true });
      const jobId = crypto.randomUUID();
      const jobFile = path.join(MANGA_TR_DIR, `${jobId}.job.json`);
      const progressFile = path.join(MANGA_TR_DIR, `${jobId}.progress.json`);
      const pages = images.map((image, i) => ({
        page: i + 1,
        url: `http://127.0.0.1:${PORT}/api/read/image?url=${encodeURIComponent(image)}&w=1400`,
      }));
      await writeFile(jobFile, JSON.stringify({ pages }), "utf8");
      const job = {
        id: jobId, key, cacheFile, jobFile, progressFile,
        status: "running", phase: "ocr",
        kind, source, idValue: id, chapter,
        title: info?.title || content.title || "",
        chapterTitle: content.title || "",
        truncated,
        progress: { phase: "ocr", done: 0, total: images.length },
        result: null, error: null,
        createdAt: Date.now(), updatedAt: Date.now(),
      };
      mangaTrJobs.set(jobId, job);
      mangaTrRunning.set(key, jobId);
      runMangaTrJob(job).catch(() => {});
      return json(res, 202, { ok: true, status: "running", jobId, progress: job.progress });
    }

    if (p === "/api/read/manga-letter") {
      if (req.method !== "GET") return json(res, 405, { error: "use GET" });
      const key = String(url.searchParams.get("key") || "");
      const page = Math.max(1, Math.min(200, Math.floor(Number(url.searchParams.get("page") || 0) || 0)));
      if (!/^[a-f0-9]{16,40}$/.test(key) || !page) return json(res, 400, { error: "bad letter request" });
      const file = path.join(MANGA_TR_DIR, key, `page-${String(page).padStart(3, "0")}.webp`);
      if (!file.startsWith(MANGA_TR_DIR) || !existsSync(file)) return json(res, 404, { error: "lettered page missing" });
      const buf = await readFile(file);
      res.writeHead(200, { "Content-Type": "image/webp", "Cache-Control": "public, max-age=86400" });
      res.end(buf);
      return;
    }

    if (p === "/api/read/translate-manga/status") {
      if (req.method !== "GET") return json(res, 405, { error: "use GET" });
      const job = mangaTrJobs.get(String(url.searchParams.get("jobId") || ""));
      if (!job) {
        return json(res, 404, { error: "translation_job_missing", message: "This translation job is no longer available. Try again." });
      }
      if (job.status === "complete") return json(res, 200, { ok: true, status: "complete", translation: job.result, progress: job.progress });
      if (job.status === "error") return json(res, 200, { ok: false, status: "error", error: job.error, progress: job.progress });
      return json(res, 200, { ok: true, status: "running", progress: job.progress });
    }

    if (p.startsWith("/api/read/")) {
      if (req.method !== "POST") return json(res, 405, { error: "use POST" });
      const input = await readBody(req, 4096);
      const kind = String(input.kind || "").toLowerCase();
      const source = String(input.source || "").toLowerCase();
      const allowed = READER_SOURCES[kind];
      if (!allowed || !allowed.has(source)) return json(res, 400, { error: "unknown reader source" });
      const id = String(input.id || "").slice(0, 500);
      const q = String(input.q || "").slice(0, 200);
      const chapter = String(input.chapter || "").slice(0, 200);
      const lang = String(input.lang || (kind === "classic" ? (source === "shamela" ? "ar" : "en") : "en")).slice(0, 8);
      const page = Math.max(1, Math.min(10000, Math.floor(Number(input.page || 1) || 1)));
      const base = ["--kind", kind, "--source", source, "--lang", lang, "--page", String(page)];
      let command = "";
      let extra = [];
      if (p === "/api/read/catalog") {
        command = "catalog"; extra = ["--list", String(input.list || "popular").slice(0, 20)];
      } else if (p === "/api/read/search") {
        if (!q) return json(res, 400, { error: "search q is required" });
        command = "search"; extra = ["--q", q];
      } else if (p === "/api/read/info") {
        if (!id) return json(res, 400, { error: "id is required" });
        command = "info"; extra = ["--id", id];
      } else if (p === "/api/read/chapters") {
        if (!id) return json(res, 400, { error: "id is required" });
        command = "chapters"; extra = ["--id", id];
      } else if (p === "/api/read/content") {
        if (!id || !chapter) return json(res, 400, { error: "id and chapter are required" });
        command = "content"; extra = ["--id", id, "--chapter", chapter];
      } else {
        return json(res, 404, { error: "unknown reader action" });
      }
      const args = [command, ...base, ...extra];
      const key = args.join("\u0001");
      const value = await cachedReader(key, args, command === "content" ? 180000 : 150000);
      if (!value) return json(res, 503, { error: "Reader service is unavailable" });
      if (value.error) return json(res, 502, { error: value.error });
      return json(res, 200, value, "no-store");
    }

    if (p === "/api/rows") {
      return json(res, 200, { rows: ALL_ROWS.map(({ id, type, group, title, note }) => ({ id, type, group, title, note })) }, "public, max-age=300, stale-while-revalidate=3600");
    }

    if (p === "/api/catalog") {
      const type = url.searchParams.get("type") === "series" ? "series" : "movie";
      const id = url.searchParams.get("id") || "";
      const skip = Math.max(0, Math.floor(Number(url.searchParams.get("skip") || 0) || 0));
      const row = ALL_ROWS.find((r) => r.id === id && (r.type === type || r.tmdb));
      if (!row) return json(res, 400, { error: "unknown catalog" });
      const items = (await fetchRowPage(row, skip)).filter((it) => !junkItem(it));
      remember(items, row.group);
      return json(res, 200, {
        items: items.map((it) => ({ ...publicItem(it), group: row.group, tmdb: it.tmdb || null })),
        skip,
        pageSize: items.length,
      }, "public, max-age=300, stale-while-revalidate=900");
    }

    if (p === "/api/library") {
      const group = ["world", "movie", "series", "anime"].includes(url.searchParams.get("group"))
        ? url.searchParams.get("group")
        : "world";
      const pageRaw = Math.max(1, Math.floor(Number(url.searchParams.get("page") || 1) || 1));
      if (pageRaw > 80) return json(res, 200, { items: [], page: 80, hasMore: false }, "public, max-age=60");
      const page = pageRaw;
      const genre = String(url.searchParams.get("genre") || "");
      const lang = String(url.searchParams.get("lang") || "");
      const sort = ["popular", "rating", "newest", "az"].includes(url.searchParams.get("sort"))
        ? url.searchParams.get("sort")
        : "popular";
      const decade = String(url.searchParams.get("decade") || "");
      let yearFrom = null;
      let yearTo = null;
      if (/^\d{4}$/.test(decade)) {
        yearFrom = Number(decade);
        yearTo = Number(decade);
      } else if (/^\d{4}s$/.test(decade)) {
        yearFrom = Number(decade.slice(0, 4));
        yearTo = yearFrom + 9;
      }

      if (group === "anime") {
        const sortMap = { popular: "POPULARITY_DESC", rating: "SCORE_DESC", newest: "START_DATE_DESC", az: "TITLE_ROMAJI" };
        const genreMap = {
          action: "Action", drama: "Drama", comedy: "Comedy", horror: "Horror", "sci-fi": "Sci-Fi",
          romance: "Romance", animation: "Animation", documentary: "Documentary", family: "Family",
          mystery: "Mystery", adventure: "Adventure", crime: "Crime", thriller: "Thriller", fantasy: "Fantasy",
        };
        const row = { id: "library", group: "anime", type: "series", anilist: { sort: sortMap[sort], genre: genreMap[genre] || null } };
        const items = await anilistPage(row, page);
        return json(res, 200, {
          items: items.map((it) => ({ ...publicItem(it), group: "anime", tmdb: null })),
          page,
          hasMore: page < 20 && items.length > 0,
        }, "public, max-age=300, stale-while-revalidate=900");
      }

      const typeParam = url.searchParams.get("type");
      const type = group === "movie" ? "movie" : group === "series" ? "series"
        : typeParam === "movie" ? "movie" : typeParam === "series" ? "series" : "any";
      const language = lang || "";
      const items = await tmdbFiltered({
        type,
        genres: genre ? [genre] : [],
        language,
        yearFrom,
        yearTo,
        pages: 1,
        startPage: page,
        sort,
      });
      remember(items, group);

      // Merge provider-native Arabic rows into every page, not just page 1, so the
      // library stays complete as the user scrolls. They are skipped when a
      // language filter is used because native rows rarely carry language data.
      let nativeItems = [];
      let nativeMore = false;
      if ((group === "movie" || group === "series") && (!lang || lang === "ar")) {
        try {
          const native = searchIndex.length
            ? { items: searchIndex.filter((it) => it._group === group || (it.groups || []).includes(group)) }
            : await browseGroup(group, 0);
          const words = genre ? (GENRES_AR[genre] || [genre]).map((w) => norm(w)) : [];
          const seenIds = new Set(items.map((it) => it.id));
          const seenNames = new Set(items.map((it) => itemKey(it)));
          const pool = (native.items || []).filter((it) => {
            if (!it?.id || seenIds.has(it.id)) return false;
            if (type !== "any" && it.type && it.type !== type) return false;
            if (words.length && (it.genres || []).length && !(it.genres || []).some((g) => words.some((w) => norm(g).includes(w)))) return false;
            if (yearFrom || yearTo) {
              const y = Number(String(it.year || "").match(/\d{4}/)?.[0] || 0);
              // Unknown year still shows: providers often omit dates.
              if (y && ((yearFrom && y < yearFrom) || (yearTo && y > yearTo))) return false;
            }
            const key = itemKey(it);
            if (seenNames.has(key)) return false;
            seenNames.add(key);
            seenIds.add(it.id);
            return true;
          });
          if (sort === "newest") {
            pool.sort((a, b) => Number(String(b.year || "").match(/\d{4}/)?.[0] || 0) - Number(String(a.year || "").match(/\d{4}/)?.[0] || 0));
          } else if (sort === "rating") {
            pool.sort((a, b) => Number(String(b.rating || "").replace(/[^\d.]/g, "")) - Number(String(a.rating || "").replace(/[^\d.]/g, "")));
          } else if (sort === "az") {
            pool.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "Guest"), "ar"));
          }
          const NATIVE_PER_PAGE = 20;
          const start = (page - 1) * NATIVE_PER_PAGE;
          nativeItems = pool.slice(start, start + NATIVE_PER_PAGE);
          nativeMore = pool.length > start + NATIVE_PER_PAGE;
        } catch {}
      }

      const merged = [];
      const seenMerged = new Set();
      for (const it of [
        ...items.map((it) => ({ ...publicItem(it), group, tmdb: it.tmdb || null })),
        ...nativeItems.map((it) => ({ ...it, group })),
      ]) {
        const key = itemKey(it);
        if (key && seenMerged.has(key)) continue;
        if (key) seenMerged.add(key);
        merged.push(it);
      }
      const allItems = merged;
      if (sort === "newest") {
        allItems.sort((a, b) => Number(String(b.year || "").match(/\d{4}/)?.[0] || 0) - Number(String(a.year || "").match(/\d{4}/)?.[0] || 0));
      } else if (sort === "rating") {
        allItems.sort((a, b) => Number(String(b.rating || "").replace(/[^\d.]/g, "")) - Number(String(a.rating || "").replace(/[^\d.]/g, "")));
      } else if (sort === "az") {
        allItems.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ar"));
      }
      return json(res, 200, {
        items: allItems,
        page,
        hasMore: page < 80 && (items.length > 0 || nativeMore),
      }, "public, max-age=300, stale-while-revalidate=900");
    }

    if (p === "/api/browse") {
      if (!guardBusy(res, "browse", 30)) return json(res, 429, { error: "busy" });
      const group = ["world", "movie", "series", "anime"].includes(url.searchParams.get("group"))
        ? url.searchParams.get("group")
        : "world";
      const page = Math.max(0, Math.floor(Number(url.searchParams.get("page") || 0) || 0));
      return json(res, 200, await browseGroup(group, page), "public, max-age=60, stale-while-revalidate=600");
    }

    if (p === "/api/item") {
      const id = url.searchParams.get("id") || "";
      const wantType = url.searchParams.get("type") || "";
      if (itemIndex.has(id)) return json(res, 200, { item: itemPayload(itemIndex.get(id)) }, "public, max-age=300, stale-while-revalidate=600");
      const malMatch = /^mal:(\d+)$/i.exec(id);
      const anilistMatch = /^anilist:(\d+)$/i.exec(id);
      if (malMatch || anilistMatch) {
        const media = await anilistMedia(malMatch ? { idMal: Number(malMatch[1]) } : { id: Number(anilistMatch[1]) });
        if (media) {
          const item = {
            id,
            mal: media.idMal,
            type: media.format === "MOVIE" ? "movie" : "series",
            name: media.title?.english || media.title?.romaji || media.title?.native || "",
            poster: media.coverImage?.extraLarge || media.coverImage?.large || "",
            background: media.bannerImage || media.coverImage?.extraLarge || "",
            description: String(media.description || "").replace(/<[^>]+>/g, "").slice(0, 700),
            releaseInfo: media.seasonYear ? String(media.seasonYear) : "",
            imdbRating: media.averageScore ? (media.averageScore / 10).toFixed(1) : "",
            genres: media.genres || [],
            lang: "ja",
            group: "anime",
          };
          remember([item], "anime");
          return json(res, 200, { item: itemPayload(item) }, "public, max-age=300, stale-while-revalidate=600");
        }
      }
      if (/^tt\d+$/i.test(id)) {
        const target = await resolveTmdbId(id, wantType === "series" ? "series" : "movie");
        if (target) {
          const world = await tmdbItemById(target.tmdb, target.media === "tv" ? "series" : "movie");
          if (world) {
            remember([world], "world");
            return json(res, 200, { item: { ...publicItem(world), group: "world", tmdb: world.tmdb } }, "public, max-age=300, stale-while-revalidate=600");
          }
        }
      }
      if (/^\d+$/.test(id)) {
        const first = wantType === "series" ? "series" : "movie";
        const second = first === "series" ? "movie" : "series";
        const world = (await tmdbItemById(id, first)) || (await tmdbItemById(id, second));
        if (world) {
          remember([world]);
          return json(res, 200, { item: { ...publicItem(world), group: "world", tmdb: world.tmdb } }, "public, max-age=300, stale-while-revalidate=600");
        }
      }
      const prefix = (/^([a-z0-9][a-z0-9-]*)_/i.exec(id) || [])[1]?.toLowerCase() || "";
      const nativeRows = prefix
        ? ROWS.filter((r) => r.id.toLowerCase().includes(prefix))
        : [];
      const scanRows = nativeRows.length ? nativeRows : ROWS.slice(0, 10);
      for (const row of scanRows) {
        for (const skip of nativeRows.length ? [0, PAGE] : [0]) {
          const items = await fetchRowPage(row, skip);
          remember(items, row.group);
          if (itemIndex.has(id)) return json(res, 200, { item: itemPayload(itemIndex.get(id)) }, "public, max-age=300, stale-while-revalidate=600");
        }
      }
      return json(res, 404, { error: "not found" });
    }

    if (p === "/api/suggest") {
      if (!guardBusy(res, "suggest", 20)) return json(res, 429, { error: "busy" });
      const raw = String(url.searchParams.get("q") || "").slice(0, 120);
      const q = normQuery(raw);
      if (q.length < 2) return json(res, 200, { items: [] }, "public, max-age=120");
      const suggestion = suggestCache.get(q);
      if (suggestion && Date.now() - suggestion.at < 5 * 60 * 1000) {
        return json(res, 200, suggestion.data, "public, max-age=120");
      }
      const tokens = indexTokens(q);
      const qc = q.replace(/\s+/g, "");
      const scored = [];
      for (const d of ensureSuggestDocs()) {
        const { it, n: t, alt } = d;
        let s = 0;
        if (t === q || alt === q) s = 6;
        else if (t.replace(/\s+/g, "") === qc || alt.replace(/\s+/g, "") === qc) s = 5;
        else if (t.startsWith(q) || alt.startsWith(q)) s = 4;
        else if (t.includes(q) || alt.includes(q)) s = 3;
        else if (tokens.length && tokensMatchText(`${t} ${alt}`, tokens)) s = 2;
        else if (d.key.includes(q)) s = 1;
        if (s) scored.push({ it, s });
      }
      scored.sort((a, b) => b.s - a.s || Number(b.it.popularity || 0) - Number(a.it.popularity || 0));
      const seenS = new Set();
      const picked = [];
      for (const { it } of scored) {
        const k = itemKey(it);
        if (seenS.has(k)) continue;
        seenS.add(k);
        picked.push(it);
        if (picked.length >= 8) break;
      }
      const data = {
        items: picked.map((it) => ({ ...publicItem(it), group: it._group || "world", tmdb: it.tmdb || null })),
      };
      suggestCache.set(q, { at: Date.now(), data });
      if (suggestCache.size > 500) suggestCache.delete(suggestCache.keys().next().value);
      return json(res, 200, data, "public, max-age=120");
    }

    if (p === "/api/search") {
      if (!guardBusy(res, "search", 40)) return json(res, 429, { error: "busy" });
      const raw = String(url.searchParams.get("q") || "").slice(0, 120);
      const q = normQuery(raw);
      if (q.length < 2) return json(res, 200, { items: [] });

      const ck = `s:${url.searchParams.toString()}`;
      const cachedSearch = searchCache.get(ck);
      if (cachedSearch && Date.now() - cachedSearch.at < 5 * 60 * 1000) {
        return json(res, 200, cachedSearch.data, "public, max-age=300");
      }

      const variants = searchVariants(raw);
      const cleanedQuery = String(raw)
        .split(/\s+/)
        .filter((w) => w && !STOP.has(norm(w)) && !/^(19|20)\d{2}$/.test(w))
        .join(" ");
      const typeQueries = [...new Set([raw, cleanedQuery].filter(Boolean))].slice(0, 2);
      const tokens = indexTokens(q);
      // Generic words ("مسلسل", "فيلم", "مترجم", years) should not dilute title
      // matching: "مسلسل الاختيار" must rank like "الاختيار".
      const qTitle = tokens.length ? tokens.join(" ") : q;
      const qTitleCompact = qTitle.replace(/\s+/g, "");
      let indexed = null;
      if (searchIndex.length) {
        const qc = q.replace(/\s+/g, "");
        const allIndexed = searchIndex.filter((it) => matchesIndex(it, q, tokens));
        const titleHit = (it) => {
          const t = norm(`${it.name || ""} ${it.original || ""}`);
          return t.includes(qTitle) || t.replace(/\s+/g, "").includes(qTitleCompact) || (tokens.length > 0 && tokensMatchText(t, tokens));
        };
        // Prefer title matches before capping: description-only matches are what
        // made broad queries ("الاختيار", "الهيبة") look like random noise.
        const strong = allIndexed.filter(titleHit);
        indexed = (strong.length ? strong : allIndexed).slice(0, 300);
      }
      const needImdb = (indexed?.length || 0) < 3 && q.length >= 3;
      const [worldLists, fallbackLocal, people, enLists, imdbLists] = await Promise.all([
        Promise.all([
          ...variants.map((v) => tmdbSearch(v, 1).catch(() => [])),
          ...typeQueries.flatMap((v) => [
            tmdbSearchType(v, "tv", 1).catch(() => []),
            tmdbSearchType(v, "movie", 1).catch(() => []),
          ]),
        ]),
        indexed === null ? searchRows(q, { maxRows: 10, timeoutMs: 1200 }).catch(() => []) : Promise.resolve([]),
        tmdbPersonSearch(raw).catch(() => []),
        // English titles give TMDB's real relevance order (localized results can
        // push spin-offs above the original show).
        Promise.all(typeQueries.flatMap((v) => [
          tmdbSearchType(v, "tv", 1, "en-US").catch(() => []),
          tmdbSearchType(v, "movie", 1, "en-US").catch(() => []),
        ])),
        needImdb ? cinemetaSearch(raw).catch(() => []) : Promise.resolve([]),
      ]);
      const imdbItems = imdbLists.flat();
      const english = enLists.flat();
      const enScore = new Map();
      const stripArticle = (t) => t.replace(/^(?:the|a|an|ال)\s+/, "");
      english.forEach((it, idx) => {
        const n = norm(it.name || "");
        const alt = norm(it.original || "");
        const qc = qTitleCompact;
        let s = 0;
        if (n === qTitle || alt === qTitle) s = 5;
        else if (stripArticle(n) === qTitle || stripArticle(alt) === qTitle) s = 5;
        else if (n.replace(/\s+/g, "") === qc || alt.replace(/\s+/g, "") === qc) s = 4.8;
        else if (n.startsWith(qTitle) || alt.startsWith(qTitle)) s = 3.5;
        else if (n.includes(qTitle) || alt.includes(qTitle)) s = 2;
        else if (tokens.length && tokensMatchText(`${n} ${alt}`, tokens)) s = 1;
        // TMDB's own order is a strong relevance signal: reward early ranks.
        if (s) s += Math.max(0, 20 - idx) * 0.03;
        if (s > (enScore.get(it.id) || 0)) enScore.set(it.id, s);
      });
      // Keep TMDB's own relevance order; the score sort below moves exact title
      // matches up without throwing away valid localized-title hits.
      const descriptiveQuery = /مسلسل|مسلسلات|افلام|أفلام|انمي|أنمي|تركي|هندي|كوري|عربي|اجنبي|أفضل|افضل|bollywood|hindi|turkish|korean|anime|drama|عشق/i.test(raw);
      let descIntent = null;
      const worldFinal = descriptiveQuery ? [] : worldLists.flat().slice(0, 24);
      // Actor queries: return their best-known titles alongside the person chip.
      const personCredits = people.length ? await tmdbPersonCredits(people[0].id).catch(() => []) : [];
      // Descriptive queries ("مسلسلات تركية", "أفضل أفلام 2025") are better served
      // by TMDB discovery than by title search.
      let discovered = [];
      if (descriptiveQuery) {
        descIntent = localParse(raw);
        const intent = descIntent;
        discovered = await tmdbFiltered({
          type: intent.type,
          genres: intent.genres,
          language: intent.language || "",
          yearFrom: intent.yearFrom,
          yearTo: intent.yearTo,
          pages: 1,
        }).catch(() => []);
      }
      const discoveredIds = new Set(discovered.map((x) => x.id));
      const discoveryBoost = descIntent?.language ? 5.5 : 2.6;
      let local = indexed !== null ? indexed : fallbackLocal;
      let localFromFallback = indexed === null;
      // Weak or empty index hits trigger a live row scan so brand-new titles are
      // found even before the next index rebuild.
      if (indexed !== null && !local.length) {
        const live = await searchRows(q, { maxRows: 10, timeoutMs: 1000 }).catch(() => []);
        const qc = q.replace(/\s+/g, "");
        const liveMatched = live.filter((it) => {
          const n = norm(it.name);
          return n.includes(q) || n.replace(/\s+/g, "").includes(qc) || norm(it.description).includes(q);
        });
        if (liveMatched.length) {
          const have = new Set(local.map((it) => it.id));
          local = [...local, ...liveMatched.filter((it) => !have.has(it.id))];
        }
        if (!local.length) localFromFallback = true;
      }

      const fType = url.searchParams.get("type") || "";
      const fYear = url.searchParams.get("year") || "";
      const fGenre = url.searchParams.get("genre") || "";

      const seen = new Set();
      const seenCanon = new Map();
      const qCompact = q.replace(/\s+/g, "");
      const canon = (it) => {
        const y = String(it.releaseInfo || it.year || "").slice(0, 4);
        const year = /^\d{4}$/.test(y) ? y : "";
        // Provider ids often list the same show as both "movie" and "series";
        // treat native items by title alone so those collapse into one card.
        // TMDB ids keep their type so a film and a series with one name survive.
        const isNative = !/^\d+$/.test(String(it.id || "")) && !/^tt\d+$/i.test(String(it.id || ""));
        const kind = isNative ? "native" : /series|tv/i.test(it.type || "") ? "series" : "movie";
        const base = `${kind}|${titleKey(it.name)}`;
        if (!base.endsWith("|")) {
          const years = seenCanon.get(base);
          if (!years) {
            seenCanon.set(base, [year]);
            return true;
          }
          // Missing year merges into the known title; different known years are
          // treated as distinct releases/seasons.
          if (!year || years.includes("") || years.includes(year)) return false;
          years.push(year);
        }
        return true;
      };
      const matchesQuery = (it) => {
        const n = norm(`${it.name || ""} ${it.original || ""}`);
        return n.includes(q) || n.replace(/\s+/g, "").includes(qCompact) || norm(it.description).includes(q) || tokensMatchText(n, tokens);
      };
      const relevance = (it) => {
        const n = norm(it.name);
        const alt = norm(it.original || "");
        const text = `${n} ${alt}`.trim();
        const n2 = n.replace(/^(?:the|a|an|ال)\s+/, "");
        const alt2 = alt.replace(/^(?:the|a|an|ال)\s+/, "");
        let s = 0;
        const qForms = qTitle && qTitle !== q ? [q, qTitle] : [q];
        const qcForms = [qCompact, qTitleCompact].filter((v, i, a) => v && a.indexOf(v) === i);
        if (qForms.includes(n) || qForms.includes(alt)) s = 5;
        else if (qForms.includes(n2) || qForms.includes(alt2)) s = 5;
        else if (qcForms.includes(n.replace(/\s+/g, "")) || qcForms.includes(alt.replace(/\s+/g, ""))) s = 4.8;
        else if (qForms.some((v) => n.startsWith(v) || alt.startsWith(v))) s = 3.2;
        else if (qForms.some((v) => n.includes(v) || alt.includes(v))) s = 1.8;
        else if (tokens.length && tokensMatchText(text, tokens)) s = 0.8;
        s = Math.max(s, enScore.get(it.id) || 0);
        if (s > 0) {
          if (!/^\d+$/.test(String(it.id || ""))) s += 0.15;
          if (it.year || it.releaseInfo) s += 0.25;
          if (it.poster) s += 0.1;
          if (it.rating) s += Math.min(Number(String(it.rating).replace(/[^\d.]/g, "")) / 20, 0.4);
          s += Math.min(Number(it.popularity || 0) / 2000, 1.2);
        }
        if (descriptiveQuery && discoveredIds.has(it.id)) s = Math.max(s, discoveryBoost);
        return s;
      };
      const localMatched = localFromFallback ? local.filter(matchesQuery) : local;
      const poolItems = [
        ...localMatched,
        ...personCredits,
        ...worldFinal,
        ...english.slice(0, 16),
        ...imdbItems.slice(0, 12),
        ...discovered.slice(0, 12),
      ]
        .filter((it) => (seen.has(it.id) ? false : seen.add(it.id)))
        .filter((it) => canon(it))
        .filter((it) => {
          if (fType === "movie" && it.type !== "movie") return false;
          if (fType === "series" && it.type !== "series") return false;
          if (fYear) {
            const y = String(it.releaseInfo || it.year || "");
            if (/^\d{4}s$/.test(fYear)) {
              if (!y.startsWith(fYear.slice(0, 3))) return false;
            } else if (!y.includes(fYear)) {
              return false;
            }
          }
          if (fGenre) {
            const words = (GENRES_AR[fGenre] || [fGenre]).map((w) => norm(w));
            if (!(it.genres || []).some((g) => words.some((w) => norm(g).includes(w)))) return false;
          }
          if (descriptiveQuery && descIntent) {
            if (descIntent.type === "series" && it.type !== "series") return false;
            if (descIntent.type === "movie" && it.type !== "movie") return false;
            if (descIntent.yearFrom) {
              const y = Number(String(it.releaseInfo || it.year || "").match(/\d{4}/)?.[0] || 0);
              if (y && (y < descIntent.yearFrom || y > (descIntent.yearTo || descIntent.yearFrom))) return false;
            }
          }
          return true;
        })
        .map((it) => ({ it, s: relevance(it) }));
      const hasPositive = poolItems.some((x) => x.s > 0);
      // If we have relevant titles, drop the rest (search noise). For actor queries
      // and descriptive intent, keep the extra rows. With no positive match at all,
      // keep only near-misses instead of arbitrary TMDB rows.
      const creditIds = new Set(personCredits.map((x) => x.id));
      const nearMiss = (it) => {
        const n = norm(`${it.name || ""} ${it.original || ""}`);
        return tokens.some((t) => t.length >= 3 && n.includes(t.slice(0, Math.max(3, t.length - 1))));
      };
      const ranked = descriptiveQuery
        ? poolItems
        : people.length
          ? poolItems.filter((x) => x.s > 0 || creditIds.has(x.it.id))
          : hasPositive ? poolItems.filter((x) => x.s > 0) : poolItems.filter((x) => nearMiss(x.it));
      const items = ranked
        .sort((a, b) => b.s - a.s)
        .slice(0, 80)
        .map(({ it }) => ({ ...publicItem(it), group: it._group || it.group || "world", tmdb: it.tmdb || null }));
      const debug = url.searchParams.get("dbg") === "1"
        ? ranked.slice(0, 15).map((x) => ({ id: x.it.id, s: x.s, name: x.it.name }))
        : undefined;

      remember(items);
      const data = { items, people, debug };
      searchCache.set(ck, { at: Date.now(), data });
      if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value);
      return json(res, 200, data, "public, max-age=300");
    }

    if (p === "/api/smart-search") {
      const q = String(url.searchParams.get("q") || "").slice(0, 120);
      if (!String(q).trim()) return json(res, 200, { engine: "local", parsed: null, items: [] });

      const sk = `sm:${norm(q)}`;
      const cachedSmart = smartCache.get(sk);
      if (cachedSmart && Date.now() - cachedSmart.at < 15 * 60 * 1000) {
        return json(res, 200, cachedSmart.data, "public, max-age=900");
      }

      const data = await smartSearch(q);
      const fType = url.searchParams.get("type") || "";
      const fYear = url.searchParams.get("year") || "";
      const fGenre = url.searchParams.get("genre") || "";
      if (fType || fYear || fGenre) {
        data.items = (data.items || []).filter((it) => {
          if (fType && it.type !== fType) return false;
          if (fYear) {
            const y = String(it.year || "");
            if (/^\d{4}s$/.test(fYear)) {
              if (!y.startsWith(fYear.slice(0, 3))) return false;
            } else if (!y.includes(fYear)) return false;
          }
          if (fGenre) {
            const words = (GENRES_AR[fGenre] || [fGenre]).map((w) => norm(w));
            if (!(it.genres || []).some((g) => words.some((w) => norm(g).includes(w)))) return false;
          }
          return true;
        });
      }
      smartCache.set(sk, { at: Date.now(), data });
      if (smartCache.size > 200) smartCache.delete(smartCache.keys().next().value);
      return json(res, 200, data, "public, max-age=900");
    }

    if (p === "/api/meta") {
      const id = url.searchParams.get("id") || "";
      const type = url.searchParams.get("type") || "movie";
      const name = url.searchParams.get("name") || "Guest";
      const malId = url.searchParams.get("mal") || "";
      const meta = await getMeta({ id, type, name, malId });
      return json(res, 200, { meta, engine: NV_KEY ? "nvidia-ready" : "offline" }, "public, max-age=600, stale-while-revalidate=3600");
    }

    if (p === "/api/similar") {
      const id = url.searchParams.get("id") || "";
      const type = url.searchParams.get("type") || "movie";
      const target = await resolveTmdbId(id, type);
      if (!target) return json(res, 200, { items: [] });

      let data = await fetchJson(
        `${TMDB}/${target.media}/${target.tmdb}/recommendations?api_key=${TMDB_KEY}&language=${TMDB_LANG}&page=1`,
        { ttl: META_TTL },
      );
      let results = data?.results || [];
      if (!results.length) {
        data = await fetchJson(
          `${TMDB}/${target.media}/${target.tmdb}/similar?api_key=${TMDB_KEY}&language=${TMDB_LANG}&page=1`,
          { ttl: META_TTL },
        );
        results = data?.results || [];
      }

      const items = results.map((r) => tmdbToItem(r, target.media)).filter(Boolean).slice(0, 18);
      remember(items);
      return json(res, 200, { items: items.map(publicItem) }, "public, max-age=3600, stale-while-revalidate=86400");
    }

    if (p === "/api/collection") {
      const id = url.searchParams.get("id") || "";
      const type = url.searchParams.get("type") || "movie";
      if (type !== "movie") return json(res, 200, { items: [], name: "" });

      const target = await resolveTmdbId(id, "movie");
      if (!target || target.media !== "movie") return json(res, 200, { items: [], name: "" });

      const details = await fetchJson(
        `${TMDB}/movie/${target.tmdb}?api_key=${TMDB_KEY}&language=${TMDB_LANG}`,
        { ttl: META_TTL },
      );
      const cid = details?.belongs_to_collection?.id;
      if (!cid) return json(res, 200, { items: [], name: "" });

      const c = await fetchJson(
        `${TMDB}/collection/${cid}?api_key=${TMDB_KEY}&language=${TMDB_LANG}`,
        { ttl: CATALOG_TTL },
      );
      const items = (c?.parts || [])
        .filter((x) => !x.adult)
        .sort((a, b) => String(a.release_date || "").localeCompare(String(b.release_date || "")))
        .map((x) => tmdbToItem(x, "movie"))
        .filter(Boolean)
        .slice(0, 20);

      remember(items);
      return json(res, 200, { name: c?.name || "", items: items.map(publicItem) }, "public, max-age=86400, stale-while-revalidate=604800");
    }

    if (p === "/api/videos") {
      const id = url.searchParams.get("id") || "";
      const type = url.searchParams.get("type") || "movie";
      const target = await resolveTmdbId(id, type);
      if (!target) return json(res, 200, { key: "" });

      for (const lang of [TMDB_LANG, "en-US"]) {
        const data = await fetchJson(
          `${TMDB}/${target.media}/${target.tmdb}/videos?api_key=${TMDB_KEY}&language=${lang}`,
          { ttl: META_TTL },
        );
        const list = (data?.results || []).filter((v) => v.site === "YouTube");
        const trailer =
          list.find((v) => v.type === "Trailer" && v.official) ||
          list.find((v) => v.type === "Trailer") ||
          list[0];
        if (trailer) {
          return json(res, 200, { key: trailer.key, name: trailer.name || "", site: trailer.site }, "public, max-age=86400");
        }
      }
      return json(res, 200, { key: "" }, "public, max-age=3600");
    }

    if (p === "/api/watch") {
      const id = url.searchParams.get("id") || "";
      const type = url.searchParams.get("type") || "movie";
      const region = (url.searchParams.get("region") || "EG").toUpperCase();
      const target = await resolveTmdbId(id, type);
      if (!target) return json(res, 200, { region, offers: [] });

      const data = await fetchJson(
        `${TMDB}/${target.media}/${target.tmdb}/watch/providers?api_key=${TMDB_KEY}`,
        { ttl: META_TTL },
      );
      const r = data?.results?.[region] || null;
      const map = (arr) =>
        (arr || []).map((p) => ({
          name: p.provider_name,
          logo: p.logo_path ? `${IMG}/w92${p.logo_path}` : "",
        }));

      return json(
        res,
        200,
        {
          region,
          link: r?.link || "",
          flatrate: map(r?.flatrate),
          rent: map(r?.rent),
          buy: map(r?.buy),
          free: map(r?.free),
        },
        "public, max-age=3600, stale-while-revalidate=86400",
      );
    }

    if (p === "/api/season") {
      const id = url.searchParams.get("id") || "";
      const season = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get("season") || 1) || 1)));
      const target = await resolveTmdbId(id, "series");
      if (!target) return json(res, 200, { seasons: 1, episodes: [] });

      const info = await fetchJson(
        `${TMDB}/tv/${target.tmdb}?api_key=${TMDB_KEY}&language=${TMDB_LANG}`,
        { ttl: META_TTL },
      );
      const data = await fetchJson(
        `${TMDB}/tv/${target.tmdb}/season/${season}?api_key=${TMDB_KEY}&language=${TMDB_LANG}`,
        { ttl: META_TTL },
      );
      const episodes = (data?.episodes || []).map((e) => ({
        number: e.episode_number,
        name: e.name || "",
        overview: e.overview || "",
        still: e.still_path ? `${IMG}/w300${e.still_path}` : "",
        air: e.air_date || "",
        runtime: e.runtime || null,
        rating: e.vote_average || null,
      }));

      return json(
        res,
        200,
        { seasons: info?.number_of_seasons || 1, season, episodes },
        "public, max-age=3600, stale-while-revalidate=86400",
      );
    }

    if (p === "/api/person") {
      const id = url.searchParams.get("id") || "";
      if (!/^\d+$/.test(id)) return json(res, 200, { person: null });
      const d = await fetchJson(
        `${TMDB}/person/${id}?api_key=${TMDB_KEY}&language=${TMDB_LANG}&append_to_response=combined_credits`,
        { ttl: META_TTL },
      );
      if (!d) return json(res, 200, { person: null });

      const credits = (d.combined_credits?.cast || [])
        .filter((c) => c.poster_path && (c.media_type === "movie" || c.media_type === "tv"))
        .filter((c) => !(c.genre_ids || []).some((g) => g === 10767 || g === 10763 || g === 10764))
        .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
        .slice(0, 30)
        .map((c) => ({
          id: String(c.id),
          type: c.media_type === "tv" ? "series" : "movie",
          name: c.title || c.name || "",
          poster: `${IMG}/w342${c.poster_path}`,
          year: String(c.release_date || c.first_air_date || "").slice(0, 4),
          character: c.character || "",
        }));

      return json(
        res,
        200,
        {
          person: {
            id,
            name: d.name || "",
            photo: d.profile_path ? `${IMG}/w342${d.profile_path}` : "",
            biography: d.biography || "",
            birthday: d.birthday || "",
            place: d.place_of_birth || "",
            known: d.known_for_department || "",
            credits,
          },
        },
        "public, max-age=3600, stale-while-revalidate=86400",
      );
    }

    if (p === "/api/recommend") {
      const ids = String(url.searchParams.get("ids") || "").split(",").filter(Boolean).slice(0, 5);
      const exclude = new Set(String(url.searchParams.get("exclude") || "").split(","));
      const type = url.searchParams.get("type") || "movie";

      const buckets = [];
      for (const id of ids) {
        const target = await resolveTmdbId(id, type);
        if (!target) continue;
        const d = await fetchJson(
          `${TMDB}/${target.media}/${target.tmdb}/recommendations?api_key=${TMDB_KEY}&language=${TMDB_LANG}&page=1`,
          { ttl: META_TTL },
        );
        for (const r of d?.results || []) {
          const item = tmdbToItem(r, target.media);
          if (item && !exclude.has(item.id)) buckets.push(item);
        }
      }

      const seen = new Set();
      const items = [];
      for (const it of buckets) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        items.push(it);
      }
      items.sort((a, b) => Number(b.imdbRating || 0) - Number(a.imdbRating || 0));
      remember(items);

      return json(res, 200, { items: items.slice(0, 18).map(publicItem) }, "public, max-age=1800, stale-while-revalidate=86400");
    }

    if (p === "/api/calendar") {
      const ids = String(url.searchParams.get("ids") || "").split(",").filter(Boolean).slice(0, 40);
      const out = [];

      for (const id of ids) {
        const target = await resolveTmdbId(id, "series");
        if (!target) continue;
        const d = await fetchJson(
          `${TMDB}/tv/${target.tmdb}?api_key=${TMDB_KEY}&language=${TMDB_LANG}`,
          { ttl: META_TTL },
        );
        const ne = d?.next_episode_to_air;
        if (!d || !ne) continue;
        out.push({
          id: String(target.tmdb),
          name: d.name || "",
          poster: d.poster_path ? `${IMG}/w342${d.poster_path}` : "",
          season: ne.season_number,
          episode: ne.episode_number,
          episodeName: ne.name || "",
          air: ne.air_date || "",
        });
      }

      out.sort((a, b) => String(a.air).localeCompare(String(b.air)));
      return json(res, 200, { items: out }, "public, max-age=1800, stale-while-revalidate=86400");
    }

    if (p === "/api/intro") {
      const mal = url.searchParams.get("mal") || "";
      const ep = url.searchParams.get("ep") || "1";
      const len = url.searchParams.get("len") || "";

      if (/^\d+$/.test(mal)) {
        const qs = new URLSearchParams();
        qs.append("types", "op");
        qs.append("types", "ed");
        if (len) qs.set("episodeLength", len);
        const d = await fetchJson(
          `https://api.aniskip.com/v2/skip-times/${encodeURIComponent(mal)}/${encodeURIComponent(ep)}?${qs}`,
          { ttl: META_TTL },
        );
        const find = (t) => (d?.results || []).find((r) => r.skipType === t);
        const op = find("op");
        const ed = find("ed");
        return json(res, 200, {
          skip: op ? { start: op.interval.startTime, end: op.interval.endTime } : null,
          credits: ed ? { start: ed.interval.startTime, end: ed.interval.endTime } : null,
        }, "public, max-age=86400");
      }

      // IntroDB: free, keyless timestamps for movies and TV (intro/recap/outro).
      const id = url.searchParams.get("id") || "";
      const type = url.searchParams.get("type") || "movie";
      if (!id) return json(res, 200, { segments: null });

      let imdb = /^tt\d+$/i.test(id) ? id : "";
      if (!imdb && /^\d+$/.test(id)) imdb = await imdbFromTmdb(id, type).catch(() => "");
      if (!imdb) return json(res, 200, { segments: null });

      const qs = new URLSearchParams({ imdb_id: imdb });
      if (type === "movie") qs.set("is_movie", "true");
      else {
        qs.set("season", String(Number(url.searchParams.get("s")) || 1));
        qs.set("episode", String(Number(url.searchParams.get("e")) || 1));
      }

      const d = await fetchJson(`https://api.introdb.app/segments?${qs}`, { ttl: META_TTL });
      const seg = (x) => (x && Number.isFinite(Number(x.start_sec)) ? { start: Number(x.start_sec), end: Number(x.end_sec) } : null);
      return json(res, 200, {
        segments: { intro: seg(d?.intro), recap: seg(d?.recap), outro: seg(d?.outro), postCredits: seg(d?.post_credits) },
        source: "introdb",
      }, "public, max-age=21600");
    }

    if (p === "/share") {
      const q = url.searchParams.get("text") || url.searchParams.get("url") || url.searchParams.get("title") || "";
      res.writeHead(302, { Location: `/#/search?q=${encodeURIComponent(q)}` });
      return res.end();
    }

    if (p === "/api/summarize" && req.method === "POST") {
      const body = await readBody(req);
      const text = String(body.text || "").slice(0, 4000);
      if (!text) return json(res, 400, { error: "empty" });

      const key = "sum:" + crypto.createHash("sha1").update(text).digest("hex");
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < 24 * 3600 * 1000) return json(res, 200, hit.data);

      const out = await nvChat(
        [
          { role: "system", content: "Summarize the title description in two short, clear sentences." },
          { role: "user", content: text },
        ],
        { maxTokens: 900, temperature: 0.3 },
      );

      const data = {
        summary: out ? out.trim() : localSummary(text),
        source: out ? "nvidia" : "local",
      };
      if (data.summary) cache.set(key, { at: Date.now(), data });
      return json(res, 200, data);
    }

    if (p === "/api/health") {
      return json(res, 200, { ok: true, uptime: Math.round(process.uptime()), node: process.version, searchIndex: searchIndex.length, searchIndexAt, searchIndexBuilding: !!searchIndexBuild }, "no-store");
    }

    if (p === "/api/net") {
      const port = Number(process.env.PORT) || 4321;
      const all = Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
        (list || [])
          .filter((i) => i.family === "IPv4" && !i.internal)
          .map((i) => ({ name, address: i.address })),
      );
      const virtual = (n) => /vEthernet|VMware|VirtualBox|Hyper-V|Loopback|Bluetooth|Docker/i.test(n);
      const rank = (n) => (/wi-?fi|wlan|ethernet/i.test(n) ? 0 : /tailscale/i.test(n) ? 2 : 1);
      const list = [...all].sort((a, b) => {
        const va = virtual(a.name) ? 1 : 0;
        const vb = virtual(b.name) ? 1 : 0;
        return va - vb || rank(a.name) - rank(b.name);
      });
      return json(res, 200, { port, addrs: list.map((i) => i.address), ifaces: list });
    }

    if (p === "/api/time") {
      return json(res, 200, { now: Date.now() }, "no-store");
    }

    if (p === "/api/sync") {
      let code = String(url.searchParams.get("code") || "");
      let body = null;
      if (req.method === "POST") {
        body = await readBody(req, 512 * 1024);
        if (!code) code = String(body?.code || "");
      }
      if (!SYNC_CODE_RE.test(code)) return json(res, 400, { error: "invalid code" });

      if (req.method === "GET") {
        const doc = await syncRead(code);
        return json(res, 200, doc ? { data: doc.data, updatedAt: doc.updatedAt } : { data: null }, "no-store");
      }

      if (req.method === "POST") {
        const raw = body?.data && typeof body.data === "object" ? body.data : {};
        const data = {
          progress: raw.progress && typeof raw.progress === "object" ? raw.progress : {},
          list: raw.list && typeof raw.list === "object" ? raw.list : {},
          recent: Array.isArray(raw.recent) ? raw.recent.slice(0, 12) : [],
        };
        if (Buffer.byteLength(JSON.stringify(data)) > 512 * 1024) {
          return json(res, 413, { error: "too large" });
        }
        const doc = { data, updatedAt: Date.now() };
        try {
          await syncWrite(code, doc);
        } catch (err) {
          return json(res, err?.status === 507 ? 507 : 500, { error: err?.status === 507 ? "sync limit" : "write failed" });
        }
        return json(res, 200, { ok: true, updatedAt: doc.updatedAt });
      }

      return json(res, 405, { error: "method" });
    }

    if (p === "/api/resolve" && req.method === "POST") {
      if (!guardBusy(res, "resolve", 12)) return json(res, 429, { error: "busy" });
      const payload = await readBody(req);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return json(res, 400, { error: "bad body" });
      const id = String(payload.id || "").slice(0, 600);
      const typeRaw = String(payload.type || "movie").slice(0, 20).toLowerCase();
      if (!["movie", "series", "anime", "tv"].includes(typeRaw)) return json(res, 400, { error: "bad type" });
      const type = typeRaw === "tv" ? "series" : typeRaw;
      if (!id) return json(res, 400, { error: "missing id" });
      const season = payload.season == null ? null : Number(payload.season);
      const episode = payload.episode == null ? null : Number(payload.episode);
      if (season != null && (!Number.isInteger(season) || season < 0 || season > 1000)) return json(res, 400, { error: "bad season" });
      if (episode != null && (!Number.isInteger(episode) || episode < 0 || episode > 1000)) return json(res, 400, { error: "bad episode" });
      const known = itemIndex.get(id);
      return json(res, 200, await resolveStreams({
        id, type,
        season,
        episode,
        anime: !!payload.anime,
        title: String(payload.name || payload.title || known?.name || "").slice(0, 300),
      }));
    }

    if (p === "/api/subs") {
      const id = url.searchParams.get("id") || "";
      const type = url.searchParams.get("type") || "movie";
      const season = url.searchParams.get("s");
      const episode = url.searchParams.get("e");
      const lang = url.searchParams.get("lang") || "ar";
      const subtitles = await searchSubtitles({ id, type, season, episode, lang });
      return json(res, 200, {
        subtitles,
        providers: { wyzie: !!WYZIE_KEY, opensubtitles: !!OPENSUBS_KEY, moviebox: true, opensubtitlesV3: true, yify: true },
      });
    }

    if (p === "/api/subs/yify") {
      const token = url.searchParams.get("t") || "";
      const hit = yifyTrackStore.get(token);
      if (!hit || Date.now() - hit.at > 6 * 3600 * 1000) return json(res, 404, { error: "expired" });
      res.writeHead(200, {
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      });
      return res.end(srtToVtt(hit.srt));
    }

    if (p === "/api/subs.vtt") {
      const src = url.searchParams.get("u") || "";
      if (!src) return json(res, 400, { error: "missing u" });
      let target;
      try { target = new URL(src); } catch { return json(res, 400, { error: "bad url" }); }
      if (!/^https?:$/.test(target.protocol) || isPrivateHost(target.hostname)) {
        return json(res, 400, { error: "blocked" });
      }
      const text = await fetchSubtitleText(src);
      if (!text) return json(res, 502, { error: "subtitle fetch failed" });
      res.writeHead(200, {
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      });
      return res.end(srtToVtt(text));
    }

    if (p === "/api/resolve/stream") {
      const id = String(url.searchParams.get("id") || "");
      const type = String(url.searchParams.get("type") || "movie");
      const season = url.searchParams.get("s") ? Number(url.searchParams.get("s")) : null;
      const episode = url.searchParams.get("e") ? Number(url.searchParams.get("e")) : null;
      const anime = url.searchParams.get("anime") === "1";
      const title = String(url.searchParams.get("name") || url.searchParams.get("title") || itemIndex.get(id)?.name || "");
      if (!id) return json(res, 400, { error: "missing id" });

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 5000\n\n");

      let closed = false;
      req.on("close", () => { closed = true; });
      const emit = (event, data) => {
        if (closed) return;
        try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { closed = true; }
      };

      const kind = (anime || type === "anime") ? "anime" : type === "movie" ? "movie" : "series";
      const cached = streamCacheGet({ id, type, season, episode, anime });
      emit("start", { total: (PROVIDERS[kind] || []).length, cached: !!cached });

      if (cached) {
        emit("streams", { streams: cached });
        emit("done", {});
        return res.end();
      }

      if (streamIsNegative({ id, type, season, episode, anime })) {
        emit("done", {});
        return res.end();
      }

      // A hover-prefetch may already be resolving this exact title.
      const pending = inflightStreams.get(streamKey({ id, type, season, episode, anime }));
      if (pending) {
        try {
          const result = await pending;
          if (result?.streams?.length) emit("streams", { streams: result.streams });
        } catch {}
        emit("done", {});
        return res.end();
      }

      const fresh = [];
      try {
        await runProviders({
          id, type, season, episode, anime, title,
          onBatch: (batch, all) => {
            fresh.length = 0;
            fresh.push(...all);
            emit("streams", { streams: batch });
          },
        });
      } catch {}
      streamCacheSet({ id, type, season, episode, anime }, fresh);

      emit("done", {});
      return res.end();
    }

    if (p === "/api/stream") {
      const src = url.searchParams.get("u");
      if (!src) return json(res, 400, { error: "missing u" });
      return proxyStream(req, res, src);
    }

    /* ---------------- parties ---------------- */

    if (p === "/api/party" && req.method === "POST") {
      const b = await readBody(req);
      const code = newCode();
      const party = {
        code,
        createdAt: Date.now(),
        title: String(b.title || "Watch party"),
        itemId: String(b.id || ""),
        type: String(b.type || "movie"),
        season: b.season ?? null,
        episode: b.episode ?? null,
        state: { playing: false, time: 0, at: Date.now(), by: "" },
        source: null,
        hostCid: null,
        control: "all",
        clients: new Set(),
        members: new Map(),
        rate: new Map(),
        chat: [],
      };
      if (parties.size > 100) return json(res, 429, { error: "too many rooms" });
      parties.set(code, party);
      return json(res, 200, { code, party: partySnapshot(party) });
    }

    const mParty = p.match(/^\/api\/party\/([A-Z0-9]{6})(\/events|\/state|\/chat|\/source|\/control)?$/);
    if (mParty) {
      const party = parties.get(mParty[1]);
      if (!party) return json(res, 404, { error: "no party" });
      const action = mParty[2] || "";

      if (action === "" && req.method === "GET") {
        return json(res, 200, { party: partySnapshot(party), chat: party.chat.slice(-50) });
      }

      if (action === "/events") {
        const name = (url.searchParams.get("name") || "Guest").slice(0, 24);
        const cid = url.searchParams.get("cid") || crypto.randomUUID();
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`retry: 3000\n\n`);
        party.clients.add(res);
        party.members.set(cid, { name, at: Date.now() });
        if (!party.hostCid) party.hostCid = cid;

        res.write(`event: hello\ndata: ${JSON.stringify({
          cid,
          host: cid === party.hostCid,
          now: Date.now(),
          party: partySnapshot(party),
          chat: party.chat.slice(-50),
        })}\n\n`);
        partySend(party, "presence", { members: party.members.size });

        req.on("close", () => {
          party.clients.delete(res);
          party.members.delete(cid);
          if (party.hostCid === cid) {
            const next = party.members.keys().next();
            party.hostCid = next.done ? null : next.value;
            partySend(party, "host", { hostCid: party.hostCid });
          }
          partySend(party, "presence", { members: party.members.size });
        });
        return;
      }

      if (action === "/state" && req.method === "POST") {
        const b = await readBody(req);
        if (party.control === "host" && (!b.cid || b.cid !== party.hostCid)) {
          return json(res, 403, { error: "host only" });
        }
        party.state = {
          playing: !!b.playing,
          time: Number(b.time) || 0,
          at: Date.now(),
          by: String(b.by || "").slice(0, 24),
          byCid: String(b.byCid || "").slice(0, 40),
        };
        partySend(party, "state", { ...party.state, now: Date.now() });
        return json(res, 200, { ok: true, state: party.state });
      }

      if (action === "/source" && req.method === "POST") {
        const b = await readBody(req);
        if (party.control === "host" && party.hostCid && (!b.byCid || b.byCid !== party.hostCid)) {
          return json(res, 403, { error: "host only" });
        }
        if (!b.url) return json(res, 400, { error: "empty" });
        party.source = {
          url: String(b.url).slice(0, 2000),
          ref: String(b.ref || "").slice(0, 600),
          provider: String(b.provider || "").slice(0, 40),
          quality: String(b.quality || "").slice(0, 12),
          type: String(b.type || "mp4").slice(0, 8),
          by: String(b.by || "").slice(0, 24),
          byCid: String(b.byCid || "").slice(0, 40),
          at: Date.now(),
        };
        partySend(party, "source", party.source);
        return json(res, 200, { ok: true });
      }

      if (action === "/control" && req.method === "POST") {
        const b = await readBody(req);
        if (party.hostCid && (!b.cid || b.cid !== party.hostCid)) {
          return json(res, 403, { error: "host only" });
        }
        party.control = b.mode === "host" ? "host" : "all";
        partySend(party, "control", { control: party.control });
        return json(res, 200, { ok: true, control: party.control });
      }

      if (action === "/chat" && req.method === "POST") {
        const b = await readBody(req);
        const text = String(b.text || "").slice(0, 400).trim();
        if (!text) return json(res, 400, { error: "empty" });

        const who = String(b.cid || b.name || "anon");
        const now = Date.now();
        const recent = (party.rate.get(who) || []).filter((t) => now - t < 5000);
        if (recent.length >= 6) return json(res, 429, { error: "slow down" });
        recent.push(now);
        party.rate.set(who, recent);

        const msg = { id: crypto.randomUUID(), name: String(b.name || "Guest").slice(0, 24), text, at: Date.now() };
        party.chat.push(msg);
        if (party.chat.length > 200) party.chat.shift();
        partySend(party, "chat", msg);
        return json(res, 200, { ok: true });
      }
    }

    if (p.startsWith("/api/")) return json(res, 404, { error: "no route" });
    if (p === "/sitemap.xml") {
      const proto = req.socket.encrypted ? "https" : "http";
      const host = String(req.headers.host || `localhost:${PORT}`).replace(/[^a-z0-9.:\-[\]]/gi, "");
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${proto}://${host}/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>\n</urlset>\n`;
      res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" });
      return res.end(xml);
    }

    let pathname = p;
    try { pathname = decodeURIComponent(p); } catch { return json(res, 400, { error: "bad path" }); }
    return serveStatic(res, pathname);
  } catch (err) {
    const status = Number(err?.status) || 500;
    if (status >= 500) console.error("[server]", err);
    if (!res.headersSent) json(res, status, { error: status === 413 ? "too large" : status === 400 ? "bad request" : "internal" });
    else res.end();
  }
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

const HOST = process.env.HOST || "0.0.0.0";
const LEK_SOLVER = path.join(__dirname, "tools", "lek_solver.py");
const LEK_HEALTH = `http://127.0.0.1:${process.env.ABYSS_LEK_PORT || 8790}/health`;
let lekSolverProc = null;

function spawnLekSolver() {
  try {
    const log = openSync(path.join(__dirname, "data", "lek-solver.log"), "a");
    lekSolverProc = spawn(PYTHON, [LEK_SOLVER], {
      cwd: __dirname,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      stdio: ["ignore", log, log],
      windowsHide: true,
    });
    lekSolverProc.on("error", () => {});
    lekSolverProc.on("exit", (code) => {
      if (code && !process.env.ABYSS_LEK_QUIET) console.log(`[lek] solver stopped (${code})`);
      lekSolverProc = null;
    });
    lekSolverProc.unref?.();
  } catch {}
}

function startLekSolver() {
  if (process.env.ABYSS_LEK === "0" || !PYTHON || !existsSync(LEK_SOLVER)) return;
  fetch(LEK_HEALTH, { signal: AbortSignal.timeout(1500) })
    .then((res) => res.json())
    .then((state) => { if (!state?.ready) spawnLekSolver(); })
    .catch(() => spawnLekSolver());
}

server.listen(PORT, HOST, () => {
  sweepMangaTranslationCache("startup").catch(() => {});
  const ifaces = Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    (list || []).filter((i) => i.family === "IPv4" && !i.internal).map((i) => ({ name, address: i.address })),
  );
  const lan = (ifaces.find((i) => /wi-?fi|wlan|ethernet/i.test(i.name) && !/vEthernet|VMware|VirtualBox|Hyper-V/i.test(i.name)) || ifaces[0])?.address;

  console.log(`\n  ABYSS  ·  http://localhost:${PORT}${lan && HOST !== "127.0.0.1" ? `  ·  LAN http://${lan}:${PORT}` : ""}`);
  console.log(`  listen: ${HOST}${HOST === "127.0.0.1" ? " (local only — set HOST=0.0.0.0 for watch parties)" : ""}`);
  console.log(`  NVIDIA smart search: ${NV_KEY ? "on" : "off (set NVIDIA_API_KEY)"}`);
  console.log(`  TMDB cast: ${TMDB_KEY ? "on" : "off"}`);
  console.log(`  python: ${PYTHON ? path.basename(PYTHON) : "off"}`);
  console.log(`  video sources: EgyDead, EgyBest\n`);

  // Warm only the lightweight suggestion index. The old browse warm-up fanned
  // out to ~60 upstream calls on 0.2 vCPU and is no longer on the main path.
  setTimeout(() => {
    try { ensureSuggestDocs(); } catch {}
  }, 300).unref?.();

  // Refresh the upstream store snapshots in the background, then rebuild the
  // index so newly added provider titles become searchable without a redeploy.
  const refreshStores = () => {
    refreshStoreSnapshots()
      .then(async (n) => {
        if (!n) return;
        console.log(`[store] refreshed ${n} snapshots`);
        searchIndexAt = 0;
        await buildSearchIndex().catch(() => {});
      })
      .catch(() => {});
  };
  setTimeout(refreshStores, 30 * 60 * 1000).unref?.();
  setInterval(refreshStores, 12 * 3600 * 1000).unref?.();

  // Build the full native/world search index in the background; search falls
  // back to per-row fetching until it is ready.
  if (!searchIndex.length || Date.now() - searchIndexAt > 6 * 3600 * 1000) {
    setTimeout(() => {
      buildSearchIndex()
        .then(() => console.log(`[search] index: ${searchIndex.length} items`))
        .catch(() => {});
    }, 45000).unref?.();
  }

  // Keep one Python reader process warm instead of spawning per request.
  if (process.env.ABYSS_READER_SERVER !== "0") {
    process.once("exit", () => { try { readerServerProc?.kill(); } catch {} });
    setTimeout(startReaderServer, 900).unref?.();
  }

  // Warm the Read shelves after the heavier boot work settles.
  setTimeout(() => { warmReadShelves().catch(() => {}); }, 75000).unref?.();

  // Warm the Manga Lek Chrome helper off the request path.
  if (process.env.ABYSS_LEK !== "0") setTimeout(startLekSolver, 1200).unref?.();
});











