/**
 * Krtoon Zaman (كرتون زمان) — Arabic cartoons/anime addon.
 * Resolves its own catalog ids (krtoon_stardima:…, krtoon_tt…, krtoon_tmdb:…)
 * to direct HLS/MP4 streams.
 */
const BASE = "https://krtoonzaman.albranmaze7.workers.dev";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
function asciiDigits(s) {
  return String(s || "").replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)));
}

function qualityOf(name, url) {
  const txt = asciiDigits(name) + " " + String(url || "");
  const m = txt.match(/(\d{3,4})\s*p/i);
  return m ? m[1] : "";
}

async function getStreams(id, mediaType = "movie", season = null, episode = null) {
  let raw = String(id || "").replace(/^krtoon_/, "");
  if (!raw) return [];
  const isMovie = mediaType === "movie";
  // StarDima-style ids expose the whole series and reject the :s:e suffix; TT/TMDB
  // ids need the episode suffix to pick the right episode.
  const seriesId = /^(?:stardima|dimatoon|jcseries|jcartoon)[:\-]/i.test(raw);
  if (!isMovie && !seriesId) raw = `${raw}:${season || 1}:${episode || 1}`;
  try {
    const res = await fetch(`${BASE}/stream/${isMovie ? "movie" : "series"}/${encodeURIComponent(raw)}.json`, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(18000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const out = [];
    for (const s of data?.streams || []) {
      const url = String(s.url || "");
      // Keep only direct media links; /proxy/embed pages are HTML.
      if (!/^https?:/i.test(url) || !/\.(m3u8|mp4)(\?|$)/i.test(url)) continue;
      const headers = Object.assign(
        { "User-Agent": UA },
        s.headers || {},
        s.behaviorHints?.proxyHeaders?.request || {},
      );
      const isHls = /\.m3u8(\?|$)/i.test(url);
      out.push({
        name: String(s.name || "Krtoon"),
        title: s.title || "",
        url,
        quality: qualityOf(s.name, url) || (isHls ? "HLS" : "HD"),
        type: isHls ? "hls" : "mp4",
        headers,
        provider: "krtoon",
      });
    }
    return out;
  } catch {
    return [];
  }
}

module.exports = { getStreams };
