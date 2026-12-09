/**
 * EgyBest — arabic movies and series from egybesttv.net.
 *
 * Search returns WordPress post cards (`a.postBlockCol`). A title page exposes
 * its players as base64 "watch" links; the real embed is either a direct HLS
 * file or a packed (Dean Edwards) player that we unpack locally.
 */
const BASE = "https://egybesttv.net";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const TMDB_KEY = "1c29a5198ee1854bd5eb45dbe8d17d92";
const TMDB = "https://api.themoviedb.org/3";
const MEDIA_RE = /https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mp4)[^\s"'<>\\]*/gi;
const BAD_RE = /(streamruby|cdnsync|tiktokcdn|ad-site|googlevideo|youtube|\/ads?\/|preview|trailer)/i;

const log = (...args) => console.log("[EgyBest]", ...args);
const memo = new Map();

function normalize(value) {
  return String(value || "")
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&")
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[\u0623\u0625\u0622\u0671]/g, "\u0627")
    .replace(/\u0649/g, "\u064A")
    .replace(/\u0629/g, "\u0647")
    .replace(/[^0-9a-z\u0600-\u06FF]+/g, " ")
    .trim();
}

function decodeEntities(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&#0?39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&#8211;/g, "–")
    .replace(/&#8217;/g, "'");
}

function decodeSlug(id) {
  const text = String(id || "").replace(/^egybet_/i, "");
  if (!text) return "";
  try {
    return decodeURIComponent(text.replace(/~([0-9a-f]{2})/gi, "%$1"));
  } catch {
    return text;
  }
}

async function fetchText(url, referer) {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "ar,en;q=0.8",
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return "";
    return await res.text();
  } catch {
    return "";
  }
}

async function tmdbMeta(id, mediaType) {
  const clean = String(id || "").replace(/^(?:tmdb:|egybest:)/i, "").trim();
  try {
    if (/^tt\d+$/i.test(clean)) {
      const res = await fetch(
        `${TMDB}/find/${encodeURIComponent(clean)}?api_key=${TMDB_KEY}&external_source=imdb_id&language=en-US`,
        { signal: AbortSignal.timeout(15000) },
      );
      const data = await res.json().catch(() => ({}));
      const hit = (mediaType === "movie" ? data.movie_results : data.tv_results)?.[0];
      if (hit) {
        return {
          title: hit.title || hit.name || "",
          original: hit.original_title || hit.original_name || "",
          year: String(hit.release_date || hit.first_air_date || "").slice(0, 4),
        };
      }
    }
    if (/^\d+$/.test(clean)) {
      const kind = mediaType === "movie" ? "movie" : "tv";
      const res = await fetch(`${TMDB}/${kind}/${clean}?api_key=${TMDB_KEY}&language=en-US`, {
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (data && (data.title || data.name)) {
        return {
          title: data.title || data.name || "",
          original: data.original_title || data.original_name || "",
          year: String(data.release_date || data.first_air_date || "").slice(0, 4),
        };
      }
    }
  } catch {}
  return { title: "", original: "", year: "" };
}

function parseSearch(html, base) {
  const cards = [];
  const tags = html.match(/<a\b[^>]*postBlockCol[^>]*>/gi) || [];
  for (const tag of tags) {
    const href = (tag.match(/href="([^"]+)"/i) || [])[1];
    const title = (tag.match(/title="([^"]*)"/i) || [])[1] || "";
    if (href) cards.push({ href, label: decodeEntities(title) });
  }
  return cards.map((card) => ({ ...card, href: new URL(card.href, base).toString() }));
}

async function findPage(id, mediaType, season, episode, context = {}) {
  const direct = decodeSlug(id);
  if (direct) {
    const url = `${BASE}/${encodeURIComponent(direct).replace(/%2F/g, "/")}/`;
    const html = await fetchText(url);
    if (html && /loadIframe|postPlayer|<title/i.test(html)) return { url, html, label: direct };
  }

  let meta = await tmdbMeta(id, mediaType);
  if (!meta.title && context.title) meta = { ...meta, title: String(context.title), original: "" };
  const year = meta.year || "";
  const names = [...new Set([meta.title, meta.original].filter(Boolean))];
  const queries = [];
  for (const name of names) {
    const searchable = name.replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
    const phrase = normalize(name);
    if (!searchable) continue;
    if (mediaType !== "movie" && episode) queries.push(`${searchable} ${year} الحلقة ${episode}`);
    if (year) queries.push(`${searchable} ${year}`);
    queries.push(searchable);
    if (phrase) queries.push(phrase);
  }
  const phrases = [];
  for (const name of names) {
    const phrase = normalize(name);
    if (phrase) phrases.push(year ? `${phrase} ${year}` : phrase);
    if (phrase) phrases.push(phrase);
  }
  let best = null;
  let bestScore = -1;

  for (const query of queries.slice(0, 6)) {
    const html = await fetchText(`${BASE}/?s=${encodeURIComponent(query)}`);
    if (!html) continue;
    const cards = parseSearch(html, BASE);
    for (const card of cards) {
      const haystack = normalize(`${card.label} ${decodeURIComponent(card.href)}`);
      let score = 0;
      const phrase = phrases.find((value) => haystack.includes(value));
      if (!phrase) continue;
      score += phrase.split(" ").length * 20;
      if (year && haystack.includes(year)) score += 20;
      const isSeriesCard = /مسلسل|الحلقة/.test(card.label) || /%d9%85%d8%b3%d9%84%d8%b3%d9%84/i.test(card.href);
      if (mediaType === "movie" && /فيلم/.test(card.label)) score += 20;
      if (mediaType === "movie" && /الحلقة/.test(card.label)) score -= 40;
      if (mediaType !== "movie" && isSeriesCard) score += 25;
      if (mediaType !== "movie" && episode) {
        if (new RegExp(`الحلقة\\s*${episode}(\\s|$)`).test(card.label)) score += 30;
        else continue;
      }
      if (score > bestScore) {
        best = card;
        bestScore = score;
      }
    }
    if (bestScore >= 80) break;
  }
  if (!best || bestScore < 40) return null;
  const html = await fetchText(best.href);
  if (!html) return null;
  return { url: best.href, html, label: best.label };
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

function collectMedia(raw, out) {
  const html = String(raw || "").replace(/\\\//g, "/");
  for (const match of html.matchAll(MEDIA_RE)) {
    const url = match[0];
    if (BAD_RE.test(url)) continue;
    if (!out.some((item) => item.url === url)) out.push({ url });
  }
  const blocks = html.match(/eval\(function\(p,a,c,k,e,d\)[\s\S]*?\)\s*\)/g) || [];
  for (const block of blocks) {
    const decoded = unpack(block);
    if (!decoded) continue;
    for (const match of decoded.matchAll(MEDIA_RE)) {
      const url = match[0];
      if (BAD_RE.test(url)) continue;
      if (!out.some((item) => item.url === url)) out.push({ url });
    }
  }
}

async function streamsFromEmbed(embedUrl, out, referer) {
  const html = await fetchText(embedUrl, referer);
  if (!html) return;
  collectMedia(html, out);
}

async function getStreams(id, mediaType = "movie", season = null, episode = null, context = {}) {
  // EgyBest's search returns episode pages only for the newest episodes, which
  // makes series matching unreliable. EgyDead covers series, so keep this
  // provider for movies.
  if (mediaType !== "movie") return [];
  const kind = "movie";
  const key = `${id}|${kind}|${season || 0}|${episode || 0}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.streams;

  try {
    const page = await findPage(id, kind, season, episode, context);
    if (!page) return [];

    const servers = [];
    for (const match of page.html.matchAll(/loadIframe\(this,\s*'([^']+)'\)/g)) {
      const url = decodeEntities(match[1]);
      if (!servers.includes(url)) servers.push(url);
    }
    for (const match of page.html.matchAll(/watch\/\?url=([A-Za-z0-9+/=%]+)/g)) {
      const url = `${BASE}/watch/?url=${match[1]}`;
      if (!servers.includes(url)) servers.push(url);
    }

    const media = [];
    collectMedia(page.html, media);

    for (const server of servers.slice(0, 6)) {
      let watchHtml = "";
      try {
        const res = await fetch(server, {
          headers: { "User-Agent": UA, Referer: page.url, Accept: "text/html" },
          signal: AbortSignal.timeout(15000),
        });
        if (res.ok) watchHtml = await res.text();
      } catch {}
      if (!watchHtml) continue;
      const encoded = (watchHtml.match(/let\s+encoded\s*=\s*["']([^"']+)["']/) || [])[1];
      let embed = "";
      if (encoded) {
        try {
          embed = Buffer.from(encoded, "base64").toString("utf8");
        } catch {}
      }
      if (!embed) embed = (watchHtml.match(/<iframe[^>]+src=["']([^"']+)["']/i) || [])[1] || "";
      if (!embed || !/^https?:/i.test(embed)) continue;
      await streamsFromEmbed(embed, media, server);
      if (media.length >= 4) break;
    }

    const streams = [];
    const seen = new Set();
    for (const item of media) {
      const type = /\.m3u8/i.test(item.url) ? "hls" : "mp4";
      const qualityText = `${item.url} ${page.label}`;
      const q = qualityText.match(/(\d{3,4})\s*[pP]/);
      const quality = q && Number(q[1]) >= 360 && Number(q[1]) <= 2160 ? q[1] : /1080|hd/i.test(qualityText) ? "1080" : "720";
      const dedupe = `${type}|${quality}|${item.url}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      streams.push({
        url: item.url,
        quality,
        type,
        provider: "egybest",
        headers: { Referer: page.url, "User-Agent": UA },
        subtitles: [],
        language: "ar",
        title: `Arabic · EgyBest ${quality}p`,
      });
    }

    memo.set(key, { at: Date.now(), streams });
    if (memo.size > 80) memo.clear();
    if (streams.length) log(`${kind} ${page.label.slice(0, 48)} -> ${streams.length}`);
    return streams;
  } catch (error) {
    log("failed", String(error?.message || error));
    return [];
  }
}

module.exports = { getStreams };
