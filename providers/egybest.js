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
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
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

const metaCache = new Map();

async function tmdbMeta(id, mediaType) {
  const clean = String(id || "").replace(/^(?:tmdb:|egybest:)/i, "").trim();
  const key = `${mediaType}|${clean}`;
  const cached = metaCache.get(key);
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.meta;
  const collect = (data) => ({
    title: data?.title || data?.name || "",
    original: data?.original_title || data?.original_name || "",
    arTitle: "",
    arOriginal: "",
    year: String(data?.release_date || data?.first_air_date || "").slice(0, 4),
  });
  let meta = null;
  try {
    if (/^tt\d+$/i.test(clean)) {
      const [en, ar] = await Promise.all(
        ["en-US", "ar-SA"].map((language) =>
          fetch(
            `${TMDB}/find/${encodeURIComponent(clean)}?api_key=${TMDB_KEY}&external_source=imdb_id&language=${language}`,
            { signal: AbortSignal.timeout(15000) },
          )
            .then((res) => res.json())
            .catch(() => ({})),
        ),
      );
      const hit = (mediaType === "movie" ? en.movie_results : en.tv_results)?.[0];
      const arHit = (mediaType === "movie" ? ar.movie_results : ar.tv_results)?.[0];
      if (hit) {
        meta = collect(hit);
        if (arHit) {
          meta.arTitle = arHit.title || arHit.name || "";
          meta.arOriginal = arHit.original_title || arHit.original_name || "";
        }
      }
    }
    if (!meta && /^\d+$/.test(clean)) {
      const kind = mediaType === "movie" ? "movie" : "tv";
      const [en, ar] = await Promise.all(
        ["en-US", "ar-SA"].map((language) =>
          fetch(`${TMDB}/${kind}/${clean}?api_key=${TMDB_KEY}&language=${language}`, {
            signal: AbortSignal.timeout(15000),
          })
            .then((res) => res.json())
            .catch(() => ({})),
        ),
      );
      if (en && (en.title || en.name)) {
        meta = collect(en);
        meta.arTitle = ar?.title || ar?.name || "";
        meta.arOriginal = ar?.original_title || ar?.original_name || "";
      }
    }
  } catch {}
  if (!meta) meta = { title: "", original: "", arTitle: "", arOriginal: "", year: "" };
  metaCache.set(key, { at: Date.now(), meta });
  if (metaCache.size > 200) metaCache.clear();
  return meta;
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

function parseCardLabel(label) {
  const cleaned = decodeEntities(label).replace(/\s+/g, " ").trim();
  const match = cleaned.match(
    /^(?:مسلسل|انمي|أنمي|برنامج|فيلم)\s+(.*?)(?:\s+الموسم\s+(\d{1,2}))?(?:\s+(\d{1,2}))?\s+الحلقة\s+(\d{1,4})/i,
  );
  if (match) {
    return {
      show: normalize(match[1]),
      season: Number(match[2] || match[3] || 1),
      episode: Number(match[4]),
    };
  }
  return { show: normalize(cleaned), season: 1, episode: 0 };
}

async function findPage(id, mediaType, season, episode, context = {}) {
  const direct = /^egybet_/i.test(String(id)) ? decodeSlug(id) : "";
  if (direct) {
    const url = `${BASE}/${encodeURIComponent(direct).replace(/%2F/g, "/")}/`;
    const html = await fetchText(url);
    if (html && /loadIframe|postPlayer|watch-servers-list/i.test(html)) return { url, html, label: direct };
  }

  let meta = await tmdbMeta(id, mediaType);
  const metaNames = [...new Set([meta.title, meta.original, meta.arTitle, meta.arOriginal].filter(Boolean))];
  if (!metaNames.length && context.title) {
    meta = { ...meta, title: String(context.title), original: "", arTitle: "", arOriginal: "" };
  }
  const year = meta.year || "";
  const names = [...new Set([meta.title, meta.original, meta.arTitle, meta.arOriginal].filter(Boolean))];
  const queries = [];
  for (const name of names) {
    const searchable = name.replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
    const phrase = normalize(name);
    if (!searchable) continue;
    if (mediaType !== "movie" && episode) {
      queries.push(`${searchable} الحلقة ${episode}`);
      if (season) queries.push(`${searchable} الموسم ${season} الحلقة ${episode}`);
    }
    queries.push(searchable);
    if (year) queries.push(`${searchable} ${year}`);
    if (phrase) queries.push(phrase);
  }
  const phrases = [];
  for (const name of names) {
    const phrase = normalize(name);
    if (phrase) phrases.push(phrase);
  }
  let best = null;
  let bestScore = -1;

  for (const query of [...new Set(queries)].slice(0, 12)) {
    const html = await fetchText(`${BASE}/?s=${encodeURIComponent(query)}`);
    if (!html) continue;
    const cards = parseSearch(html, BASE);
    if (process.env.EGYBEST_DEBUG) log("query", query, html.length, cards.length);
    for (const card of cards) {
      const haystack = normalize(`${card.label} ${decodeURIComponent(card.href)}`);
      const info = parseCardLabel(card.label);
      const show = info.show;
      let score = 0;
      const phrase = phrases.find(
        (value) => show === value || show.startsWith(`${value} `) || value.startsWith(`${show} `),
      );
      if (!phrase) continue;
      if (!haystack.includes(phrase)) continue;
      score += phrase.split(" ").length * 20;
      if (year && haystack.includes(year)) score += 20;
      const isSeriesCard = /مسلسل|الحلقة/.test(card.label) || /%d9%85%d8%b3%d9%84%d8%b3%d9%84/i.test(card.href);
      if (mediaType === "movie" && /فيلم/.test(card.label)) score += 20;
      if (mediaType === "movie" && /الحلقة/.test(card.label)) score -= 40;
      if (mediaType !== "movie" && isSeriesCard) score += 25;
      if (mediaType !== "movie" && episode) {
        if (info.episode !== Number(episode)) continue;
        score += 30;
        if (season) {
          if (info.season && info.season !== Number(season)) continue;
          if (!info.season && Number(season) > 1) continue;
        }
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
  if (process.env.EGYBEST_DEBUG) log("page", bestScore, best.label, best.href);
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
  const starts = [...html.matchAll(/eval\(function\(p,a,c,k,e,d\)/g)].map((match) => match.index);
  for (const start of starts) {
    const end = html.indexOf("</script>", start);
    const block = html.slice(start, end > start ? end : start + 30000);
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
  const kind = mediaType === "movie" ? "movie" : "series";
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
    if (process.env.EGYBEST_DEBUG) log("servers", servers.length, servers.slice(0, 3).join(" | "));

    const media = [];
    collectMedia(page.html, media);

    // The watch link carries the real embed as base64, so decode it directly
    // instead of loading one intermediate page per server.
    const embeds = [];
    const seenEmbeds = new Set();
    for (const server of servers) {
      const raw = (server.match(/[?&]url=([^&]+)/) || [])[1];
      let embed = "";
      if (raw) {
        for (const value of [raw, decodeURIComponent(raw)]) {
          try {
            const decoded = Buffer.from(value.replace(/%3D/gi, "="), "base64").toString("utf8");
            if (/^https?:\/\//i.test(decoded)) {
              embed = decoded;
              break;
            }
          } catch {}
        }
      }
      if (!embed) {
        try {
          const res = await fetch(server, {
            headers: { "User-Agent": UA, Referer: page.url, Accept: "text/html" },
            signal: AbortSignal.timeout(15000),
          });
          if (res.ok) {
            const watchHtml = await res.text();
            const encoded = (watchHtml.match(/let\s+encoded\s*=\s*["']([^"']+)["']/) || [])[1];
            if (encoded) embed = Buffer.from(encoded, "base64").toString("utf8");
            if (!embed) embed = (watchHtml.match(/<iframe[^>]+src=["']([^"']+)["']/i) || [])[1] || "";
          }
        } catch {}
      }
      if (!embed || !/^https?:/i.test(embed) || seenEmbeds.has(embed)) continue;
      seenEmbeds.add(embed);
      embeds.push({ server, embed });
    }

    const rank = (embed) =>
      /1vid\.|egybestvid\.|vidspeed\.|vidmoly\.|streamwish\./i.test(embed.split("/")[2] || "") ? 0 : 1;
    embeds.sort((a, b) => rank(a.embed) - rank(b.embed));

    for (const target of embeds.slice(0, 8)) {
      if (process.env.EGYBEST_DEBUG) log("embed", target.embed.slice(0, 60));
      await streamsFromEmbed(target.embed, media, target.server);
      if (media.length >= 4) break;
    }
    if (process.env.EGYBEST_DEBUG) log("media", media.length);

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
