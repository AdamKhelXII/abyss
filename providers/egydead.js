/**
 * EgyDead — arabic movies and series (egydead.ca public API).
 *
 * The old tv10/tv11 hosts sit behind a Cloudflare managed challenge and needed
 * a real Chrome. egydead.ca exposes the same library through a public JSON API
 * protected only by a Laravel XSRF cookie, so this provider is pure HTTP.
 */
const BASE = "https://egydead.ca";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const TMDB_KEY = "1c29a5198ee1854bd5eb45dbe8d17d92";
const TMDB = "https://api.themoviedb.org/3";
const MEDIA_RE = /https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mp4)[^\s"'<>\\]*/gi;
const BAD_RE = /(streamruby|cdnsync|tiktokcdn|ad-site|googlevideo|youtube|\/ads?\/|preview|trailer)/i;

const log = (...args) => console.log("[EgyDead]", ...args);

let session = null;
let sessionAt = 0;

function decodeEntities(value) {
  return String(value || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function normalize(value) {
  return decodeEntities(value)
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[\u0623\u0625\u0622\u0671]/g, "\u0627")
    .replace(/\u0649/g, "\u064A")
    .replace(/\u0629/g, "\u0647")
    .replace(/[^0-9a-z\u0600-\u06FF]+/g, " ")
    .trim();
}

async function getSession(force = false) {
  if (!force && session && Date.now() - sessionAt < 20 * 60 * 1000) return session;
  const res = await fetch(`${BASE}/`, {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`egydead session ${res.status}`);
  const jar = {};
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const cookie of cookies) {
    const pair = cookie.split(";")[0];
    const at = pair.indexOf("=");
    if (at > 0) jar[pair.slice(0, at)] = pair.slice(at + 1);
  }
  session = {
    cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "),
    xsrf: decodeURIComponent(jar["XSRF-TOKEN"] || ""),
  };
  sessionAt = Date.now();
  return session;
}

async function api(path, tries = 2) {
  for (let i = 0; i < tries; i += 1) {
    let current;
    try {
      current = await getSession(i > 0);
    } catch {
      return null;
    }
    let res;
    try {
      res = await fetch(`${BASE}${path}`, {
        headers: {
          "User-Agent": UA,
          Accept: "application/json",
          "X-XSRF-TOKEN": current.xsrf,
          "X-Requested-With": "XMLHttpRequest",
          Cookie: current.cookie,
          Referer: `${BASE}/`,
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      return null;
    }
    if (res.status === 401 || res.status === 419 || res.status === 403) {
      session = null;
      continue;
    }
    if (!res.ok) return null;
    return res.json().catch(() => null);
  }
  return null;
}

const metaCache = new Map();

async function tmdbMeta(id, mediaType) {
  const key = `${mediaType}|${id}`;
  const cached = metaCache.get(key);
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.meta;
  const clean = String(id || "").replace(/^(?:tmdb:|egydead:)/i, "").trim();
  const apiKey = TMDB_KEY;
  const collect = (data) => ({
    title: data?.title || data?.name || "",
    original: data?.original_title || data?.original_name || "",
    arTitle: "",
    arOriginal: "",
    year: String(data?.release_date || data?.first_air_date || "").slice(0, 4),
    tmdbId: String(data?.id || ""),
    imdbId: "",
  });
  let meta = null;
  try {
    if (/^tt\d+$/i.test(clean)) {
      const [en, ar] = await Promise.all(
        ["en-US", "ar-SA"].map((language) =>
          fetch(
            `${TMDB}/find/${encodeURIComponent(clean)}?api_key=${apiKey}&external_source=imdb_id&language=${language}`,
            { signal: AbortSignal.timeout(15000) },
          )
            .then((res) => res.json())
            .catch(() => ({})),
        ),
      );
      const hit = (mediaType === "movie" ? en.movie_results : en.tv_results)?.[0];
      const arHit = (mediaType === "movie" ? ar.movie_results : ar.tv_results)?.[0];
      if (hit) {
        meta = collect({ ...hit, id: hit.id });
        if (arHit) {
          meta.arTitle = arHit.title || arHit.name || "";
          meta.arOriginal = arHit.original_title || arHit.original_name || "";
        }
        meta.imdbId = clean;
      }
    }
    if (!meta && /^\d+$/.test(clean)) {
      const kind = mediaType === "movie" ? "movie" : "tv";
      const [en, ar] = await Promise.all(
        ["en-US", "ar-SA"].map((language) =>
          fetch(`${TMDB}/${kind}/${clean}?api_key=${apiKey}&language=${language}`, {
            signal: AbortSignal.timeout(15000),
          })
            .then((res) => res.json())
            .catch(() => ({})),
        ),
      );
      if (en && (en.title || en.name)) {
        meta = collect({ ...en, id: en.id || clean });
        meta.arTitle = ar?.title || ar?.name || "";
        meta.arOriginal = ar?.original_title || ar?.original_name || "";
      }
    }
  } catch {}
  if (!meta) {
    meta = {
      title: "",
      original: "",
      arTitle: "",
      arOriginal: "",
      year: "",
      tmdbId: /^\d+$/.test(clean) ? clean : "",
      imdbId: /^tt\d+$/.test(clean) ? clean : "",
    };
  }
  metaCache.set(key, { at: Date.now(), meta });
  if (metaCache.size > 200) metaCache.clear();
  return meta;
}

async function search(query) {
  if (!query) return [];
  const data = await api(`/api/v1/search/${encodeURIComponent(query)}?loader=searchPage`);
  return (data?.results || []).filter((row) => row && row.id && (row.model_type === "title" || row.type === "movie" || row.name));
}

function metaNames(meta) {
  return [...new Set([meta.title, meta.original, meta.arTitle, meta.arOriginal].filter(Boolean))];
}

function variants(name) {
  const out = new Set();
  const base = String(name || "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  if (base) out.add(base);
  const stripped = base
    .replace(/^(مسلسل|فيلم|برنامج|انمي|أنمي)\s+/i, "")
    .replace(/\s+(مدبلج|مدبلجة|مترجم|مترجمة|كامل)$/i, "")
    .trim();
  if (stripped) out.add(stripped);
  return [...out];
}

function pickTitle(results, meta, mediaType) {
  if (!Array.isArray(results) || !results.length) return null;
  const wanted = metaNames(meta).map(normalize).filter(Boolean);
  const wantedYear = String(meta.year || "");
  const imdb = String(meta.imdbId || "");
  const tmdb = String(meta.tmdbId || "");
  let best = null;
  let bestScore = -1;
  for (const row of results) {
    if (!row?.id) continue;
    const isSeries = Boolean(row.is_series) || row.type === "tv" || row.type === "series";
    let score = 0;
    if (tmdb && String(row.tmdb_id || "") === tmdb) score += 120;
    if (imdb && String(row.imdb_id || "") === imdb) score += 120;
    const name = normalize(row.name);
    for (const phrase of wanted) {
      if (name.includes(phrase)) score = Math.max(score, 60 + phrase.split(" ").length * 10);
    }
    if (wantedYear && String(row.year || "").slice(0, 4) === wantedYear) score += 25;
    if (mediaType === "movie" && !isSeries) score += 20;
    if (mediaType !== "movie" && isSeries) score += 30;
    if (isSeries && mediaType === "movie") score -= 40;
    if (score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  return bestScore >= 40 || (tmdb && best) ? best : null;
}

async function findTitle(id, mediaType, season, episode, context = {}) {
  let meta = await tmdbMeta(id, mediaType);
  if (!metaNames(meta).length && context.title) {
    meta = { ...meta, title: String(context.title), original: "", arTitle: "", arOriginal: "" };
  }
  const names = metaNames(meta);
  if (!names.length) return null;
  const year = meta.year || "";
  const queries = [];
  for (const name of names) {
    for (const variant of variants(name)) {
      queries.push(variant);
      if (year) queries.push(`${variant} ${year}`);
    }
  }
  for (const query of [...new Set(queries)]) {
    const results = await search(query);
    const hit = pickTitle(results, meta, mediaType);
    if (hit) return hit;
  }
  return null;
}

async function videosFor(title, mediaType, season, episode) {
  if (mediaType === "movie") {
    const id = title.primary_video?.id;
    if (id) return [{ id }];
    const detail = await api(`/api/v1/titles/${title.id}`);
    if (detail?.title?.primary_video?.id) return [{ id: detail.title.primary_video.id }];
    return [];
  }
  const seasonNumber = Math.max(1, Number(season) || 1);
  const episodeNumber = Math.max(1, Number(episode) || 1);
  const data = await api(`/api/v1/titles/${title.id}/seasons/${seasonNumber}`);
  const list = data?.episodes?.data || [];
  const row =
    list.find((item) => Number(item.episode_number) === episodeNumber) ||
    list.find((item) => Number(item.episode_number) === 1);
  if (row?.primary_video?.id) return [{ id: row.primary_video.id }];
  return [];
}

function unpack(evalText) {
  try {
    const match = String(evalText).match(
      /}\s*\(\s*(['"])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])([\s\S]*?)\5\.split\(['"]\|['"]\)/,
    );
    if (!match) return null;
    const payload = match[2];
    const radix = parseInt(match[3], 10);
    const count = parseInt(match[4], 10);
    const words = match[6].split("|");
    const chars = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const toBase = (num, base) => {
      if (num === 0) return "0";
      let out = "";
      let n = num;
      while (n > 0) {
        out = chars[n % base] + out;
        n = Math.floor(n / base);
      }
      return out;
    };
    const dict = {};
    for (let i = 0; i < count; i += 1) {
      const key = toBase(i, radix);
      dict[key] = i < words.length && words[i] ? words[i] : key;
    }
    return payload.replace(/\b\w+\b/g, (word) => (dict[word] !== undefined ? dict[word] : word));
  } catch {
    return null;
  }
}

function collectMedia(html, out) {
  const text = String(html || "").replace(/\\\//g, "/");
  for (const match of text.matchAll(MEDIA_RE)) {
    const url = match[0];
    if (BAD_RE.test(url)) continue;
    if (!out.some((item) => item.url === url)) out.push({ url });
  }
  const packed = text.match(/eval\(function\(p,a,c,k,e,d\)[\s\S]*?\)\s*\)/g) || [];
  for (const block of packed) {
    const decoded = unpack(block);
    if (!decoded) continue;
    for (const match of decoded.matchAll(MEDIA_RE)) {
      const url = match[0];
      if (BAD_RE.test(url)) continue;
      if (!out.some((item) => item.url === url)) out.push({ url });
    }
  }
}

function qualityOf(url, hinted) {
  const text = `${hinted || ""} ${url || ""}`;
  const match = text.match(/(\d{3,4})\s*[pP]?/);
  if (match) {
    const value = Number(match[1]);
    if (value >= 360 && value <= 2160) return String(value);
  }
  if (/hd|1080/i.test(text)) return "1080";
  return "720";
}

async function streamsFromSource(src, referer, out) {
  if (!src || !/^https?:/i.test(src)) return;
  if (/\.(m3u8|mp4)(\?|$)/i.test(src) && !BAD_RE.test(src)) {
    out.push({
      url: src,
      quality: qualityOf(src, ""),
      type: /\.m3u8/i.test(src) ? "hls" : "mp4",
      referer,
      label: "EgyDead",
    });
    return;
  }
  let res;
  try {
    res = await fetch(src, {
      headers: { "User-Agent": UA, Referer: referer || `${BASE}/`, Accept: "text/html,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return;
  }
  if (!res.ok) return;
  const html = await res.text().catch(() => "");
  const found = [];
  collectMedia(html, found);
  for (const media of found) {
    out.push({
      url: media.url,
      quality: qualityOf(media.url, ""),
      type: /\.m3u8/i.test(media.url) ? "hls" : "mp4",
      referer: src,
      label: "EgyDead",
    });
  }
}

async function getStreams(id, mediaType = "movie", season = null, episode = null, context = {}) {
  const kind = mediaType === "movie" ? "movie" : "series";
  try {
    const title = await findTitle(id, kind, season, episode, context);
    if (!title) return [];
    const videos = await videosFor(title, kind, season, episode);
    if (!videos.length) return [];
    const out = [];
    for (const video of videos.slice(0, 3)) {
      const data = await api(`/api/v1/videos/${video.id}`);
      const src = data?.video?.src;
      if (!src) continue;
      const referer = kind === "movie" ? `${BASE}/titles/${title.id}` : `${BASE}/watch/${video.id}`;
      await streamsFromSource(src, referer, out);
      if (out.length >= 4) break;
    }
    const unique = [];
    const seen = new Set();
    for (const item of out) {
      const key = `${item.type}|${item.quality}|${item.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({
        url: item.url,
        quality: item.quality,
        type: item.type,
        provider: "egydead",
        headers: { Referer: item.referer || `${BASE}/`, "User-Agent": UA },
        subtitles: [],
        language: "ar",
        title: `Arabic · EgyDead ${item.quality}p`,
      });
    }
    if (unique.length) log(`${kind} ${title.name} -> ${unique.length}`);
    return unique;
  } catch (error) {
    log("failed", String(error?.message || error));
    return [];
  }
}

module.exports = { getStreams };
