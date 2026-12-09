/**
 * AKO Arabic addon (community.akotv.arabic.nuvio)
 * Resolves the addon's own catalog ids (ako_shooflive:movie~…, ako_…:series~…).
 * Returns direct MP4/HLS streams; the addon supplies required proxy headers.
 */
const BASE = "https://akotv.sweenyxq.me";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function qualityOf(name, url) {
  const m = String(name || "").match(/(\d{3,4})\s*p/i) || String(url || "").match(/(\d{3,4})p/i);
  return m ? m[1] : "";
}

async function getStreams(id, mediaType = "movie", season = null, episode = null) {
  const raw = String(id || "").replace(/^ako_/, "");
  if (!raw) return [];
  const isMovie = mediaType === "movie";
  let path;
  if (isMovie) {
    path = `/stream/movie/${encodeURIComponent(raw)}.json`;
  } else {
    const s = season || 1;
    const e = episode || 1;
    path = `/stream/series/${encodeURIComponent(`${raw}:${s}:${e}`)}.json`;
  }
  try {
    const res = await fetch(BASE + path, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(26000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const out = [];
    for (const s of data?.streams || []) {
      const url = String(s.url || "");
      if (!/^https?:/i.test(url)) continue;
      const name = String(s.name || "AKO");
      const headers = Object.assign(
        { "User-Agent": UA },
        s.headers || {},
        s.behaviorHints?.proxyHeaders?.request || {},
      );
      const isHls = /\[HLS\]|m3u8/i.test(name) || /\.m3u8(\?|$)/i.test(url);
      out.push({
        name,
        title: s.title || "",
        url,
        quality: qualityOf(name, url) || (isHls ? "HLS" : "HD"),
        type: isHls ? "hls" : "mp4",
        headers,
        provider: "ako",
      });
    }
    return out;
  } catch {
    return [];
  }
}

module.exports = { getStreams };
