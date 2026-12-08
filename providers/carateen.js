/**
 * Carateen — Nuvio JS Provider
 * كراتين — أفلام ومسلسلات وأنمي وكرتون
 *
 * Part of the 3rabi عربي Nuvio repository:
 * https://github.com/KerolesDawod/re-3arabi-nuvio
 *
 * Original CloudStream provider by Abodabodd:
 * https://github.com/Abodabodd/re-3arabi
 * Nuvio JS port by KerolesDawod.
 *
 * Compatible with NuvioTV and NuvioMobile (QuickJS).
 */

var DEFAULT_MAIN_URL = "https://carateen.tv";
var DEFAULT_TMDB_API_KEY = "8265bd1679663a7ea12ac168da84d2e8";
var PROVIDER_ID = "carateen";
var PROVIDER_NAME = "Carateen | كراتين";
var USER_AGENT = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
var AES_KEY = "7annaba3l_loves_crypto_safe_key!";

var CATALOG_CACHE = { sp: null, tg: null };

function getSettings() {
  var s = (typeof globalThis !== "undefined" && globalThis.SCRAPER_SETTINGS) ? globalThis.SCRAPER_SETTINGS : {};
  return s || {};
}

function getMainUrl() {
  var s = getSettings();
  var domain = (s.domain && String(s.domain).trim()) ? String(s.domain).trim() : DEFAULT_MAIN_URL;
  return domain.replace(/\/+$/, "");
}

function getTmdbKey() {
  if (typeof globalThis !== "undefined" && globalThis.TMDB_API_KEY && String(globalThis.TMDB_API_KEY).trim()) {
    return String(globalThis.TMDB_API_KEY).trim();
  }
  return DEFAULT_TMDB_API_KEY;
}

function getCryptoJS() {
  try {
    if (typeof CryptoJS !== "undefined" && CryptoJS) return CryptoJS;
  } catch (e) {}
  try {
    if (typeof require === "function") return require("crypto-js");
  } catch (e) {}
  return null;
}

function hexToBytes(hex) {
  var clean = String(hex || "").replace(/[^0-9a-fA-F]/g, "");
  if (clean.length % 2 !== 0) clean = "0" + clean;
  var out = new Uint8Array(clean.length / 2);
  for (var i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

function bytesToUtf8(bytes) {
  try {
    if (typeof TextDecoder !== "undefined") return new TextDecoder("utf-8").decode(bytes);
  } catch (e) {}
  var s = "";
  for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
}

async function aesDecryptHex(ivHex, dataHex) {
  var C = getCryptoJS();
  if (C && C.AES && C.enc) {
    var keyWA = C.enc.Utf8.parse(AES_KEY);
    var ivWA = C.enc.Hex.parse(String(ivHex || ""));
    var cipherWA = C.enc.Hex.parse(String(dataHex || ""));
    var params;
    if (C.lib && C.lib.CipherParams && C.lib.CipherParams.create) {
      params = C.lib.CipherParams.create({ ciphertext: cipherWA });
    } else {
      params = { ciphertext: cipherWA };
    }
    var decrypted = C.AES.decrypt(params, keyWA, {
      iv: ivWA,
      mode: C.mode && C.mode.CBC ? C.mode.CBC : undefined,
      padding: C.pad && C.pad.Pkcs7 ? C.pad.Pkcs7 : undefined
    });
    return decrypted.toString(C.enc.Utf8);
  }

  if (typeof crypto !== "undefined" && crypto.subtle) {
    var key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(AES_KEY),
      { name: "AES-CBC" },
      false,
      ["decrypt"]
    );
    var plain = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: hexToBytes(ivHex) },
      key,
      hexToBytes(dataHex)
    );
    return bytesToUtf8(new Uint8Array(plain));
  }
  throw new Error("No AES implementation available");
}

async function decodeResponse(text) {
  var raw = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!raw) return null;
  var parsed;
  try { parsed = JSON.parse(raw); } catch (e) { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;

  var iv = parsed.iv || parsed.IV;
  var encrypted = parsed.encryptedData || parsed.encrypted_data || parsed.data;
  if (!iv || !encrypted) return parsed;

  try {
    var plainText = await aesDecryptHex(iv, encrypted);
    var decoded = JSON.parse(String(plainText || "").replace(/^\uFEFF/, "").trim());
    return decoded;
  } catch (e) {
    console.error("[Carateen] AES decode failed: " + (e && e.message ? e.message : e));
    return null;
  }
}

async function apiFetch(path, options) {
  var opts = options || {};
  var headers = Object.assign({
    "User-Agent": USER_AGENT,
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "ar,en;q=0.8",
    "Referer": getMainUrl() + "/"
  }, opts.headers || {});
  try {
    var res = await fetch(getMainUrl() + path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body
    });
    if (!res || !res.ok) return null;
    var text = await res.text();
    return await decodeResponse(text);
  } catch (e) {
    return null;
  }
}

async function safeJsonFetch(url) {
  try {
    var res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "application/json, text/plain, */*"
      }
    });
    if (!res || !res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function resolveTmdbTitles(rawId, mediaType) {
  var idStr = String(rawId || "").trim().replace(/^carateen_/, "");
  var normalizedType = String(mediaType || "movie").toLowerCase() === "movie" ? "movie" : "tv";
  var key = getTmdbKey();
  var cleanId = idStr.replace(/^(?:tmdb:|movie:|series:|tv:)/i, "").split(":")[0].trim();
  var tmdbId = null;

  if (/^tt\d+$/i.test(cleanId)) {
    var findData = await safeJsonFetch("https://api.themoviedb.org/3/find/" + encodeURIComponent(cleanId) + "?api_key=" + key + "&external_source=imdb_id");
    if (findData) {
      var list = normalizedType === "movie"
        ? (findData.movie_results && findData.movie_results.length ? findData.movie_results : findData.tv_results)
        : (findData.tv_results && findData.tv_results.length ? findData.tv_results : findData.movie_results);
      if (list && list.length) tmdbId = String(list[0].id);
    }
  } else if (/^\d+$/.test(cleanId)) {
    tmdbId = cleanId;
  }
  if (!tmdbId) return [];

  var details = await safeJsonFetch("https://api.themoviedb.org/3/" + normalizedType + "/" + tmdbId + "?api_key=" + key + "&append_to_response=translations");
  if (!details) return [];

  var titles = [];
  function add(t) {
    t = String(t || "").trim();
    if (t && titles.indexOf(t) === -1) titles.push(t);
  }
  add(details.title || details.name);
  add(details.original_title || details.original_name);
  var translations = details.translations && details.translations.translations;
  if (Array.isArray(translations)) {
    for (var i = 0; i < translations.length; i++) {
      var tr = translations[i];
      if (!tr || !tr.data) continue;
      if (tr.iso_639_1 === "ar" || tr.iso_639_1 === "en" || tr.iso_639_1 === "tr") {
        add(tr.data.title || tr.data.name);
      }
    }
  }
  return titles;
}

function norm(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[^\w\u0600-\u06ff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreTitle(candidate, wanted) {
  var c = norm(candidate);
  if (!c) return 0;
  var best = 0;
  for (var i = 0; i < wanted.length; i++) {
    var w = wanted[i];
    if (!w) continue;
    var s = 0;
    if (c === w) s = 5000 + w.length;
    else if (c.indexOf(w) !== -1) s = 3000 + w.length;
    else if (w.indexOf(c) !== -1 && c.length > 3) s = 1500 + c.length;
    else {
      var tokens = w.split(" ").filter(function (x) { return x.length > 2; });
      var hits = 0;
      for (var t = 0; t < tokens.length; t++) if (c.indexOf(tokens[t]) !== -1) hits++;
      if (hits > 0 && tokens.length > 0) s = 500 + Math.floor(500 * hits / tokens.length);
    }
    if (s > best) best = s;
  }
  return best;
}

async function getCatalog(kind) {
  if (CATALOG_CACHE[kind]) return CATALOG_CACHE[kind];
  var path = kind === "sp" ? "/api/sp/tvshows" : "/api/tvshows";
  var data = await apiFetch(path);
  var list = Array.isArray(data) ? data : [];
  if (list.length) CATALOG_CACHE[kind] = list;
  return list;
}

function showTitle(show, kind) {
  return kind === "sp" ? (show.name || show.title || "") : (show.title || show.name || "");
}

function showId(show) {
  return String(show.id != null ? show.id : (show._id || ""));
}

function showIsMovie(show, kind) {
  if (kind === "sp") return String(show.is_movie) === "1";
  return String(show.episodes_count) === "1";
}

async function findShow(kind, titles) {
  var list = await getCatalog(kind);
  var wanted = titles.map(norm).filter(function (x) { return x.length > 1; });
  var best = null;
  var bestScore = 0;
  for (var i = 0; i < list.length; i++) {
    var show = list[i];
    if (!show) continue;
    var s = scoreTitle(showTitle(show, kind), wanted);
    if (s > bestScore) {
      bestScore = s;
      best = show;
    }
  }
  if (!best || bestScore < 500) return null;
  return { show: best, kind: kind, score: bestScore };
}

async function fetchEpisodes(kind, id) {
  var path = kind === "sp"
    ? "/api/sp/episodes?id=" + encodeURIComponent(id)
    : "/api/episodes?id=" + encodeURIComponent(id);
  var data = await apiFetch(path);
  return Array.isArray(data) ? data : [];
}

async function getEpisodeLink(kind, episodeId, showId) {
  if (kind === "sp") {
    var data = await apiFetch("/api/sp/episode/link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ episodeId: episodeId })
    });
    return data && (data.link || data.url || data.streamUrl) ? (data.link || data.url || data.streamUrl) : null;
  }
  var data2 = await apiFetch("/api/episode?episodeId=" + encodeURIComponent(episodeId) + "&showId=" + encodeURIComponent(showId));
  return data2 && (data2.streamUrl || data2.link || data2.url) ? (data2.streamUrl || data2.link || data2.url) : null;
}

function normalizeStreamUrl(url) {
  var u = String(url || "").replace(/\\\//g, "/").trim();
  if (!u) return "";
  if (u.indexOf("//") === 0) return "https:" + u;
  return u;
}

async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    var idParts = String(tmdbId || "").split(":");
    if (idParts.length >= 3) {
      if (season == null && /^\d+$/.test(idParts[1])) season = parseInt(idParts[1], 10);
      if (episode == null && /^\d+$/.test(idParts[2])) episode = parseInt(idParts[2], 10);
      tmdbId = idParts[0];
    }

    var titles = await resolveTmdbTitles(tmdbId, mediaType);
    if (!titles.length) return [];

    var match = await findShow("sp", titles);
    if (!match) match = await findShow("tg", titles);
    if (!match) return [];

    var kind = match.kind;
    var show = match.show;
    var id = showId(show);
    if (!id) return [];

    var targetEpisodes = [];
    if (showIsMovie(show, kind) || String(mediaType || "").toLowerCase() === "movie") {
      var movieEps = await fetchEpisodes(kind, id);
      if (!movieEps.length) return [];
      targetEpisodes = [movieEps[0]];
    } else {
      var eps = await fetchEpisodes(kind, id);
      if (!eps.length) return [];
      var wantEp = parseInt(episode, 10);
      if (isNaN(wantEp)) wantEp = 1;
      var wantSeason = parseInt(season, 10);
      if (isNaN(wantSeason)) wantSeason = 1;

      for (var i = 0; i < eps.length; i++) {
        var ep = eps[i];
        var epNum = parseInt(kind === "sp" ? ep.number : ep.order_id, 10);
        if (epNum === wantEp) {
          if (kind === "sp") {
            var arc = String(ep.season || "");
            var sm = arc.match(/(\d+)/);
            if (sm && parseInt(sm[1], 10) !== wantSeason && eps.length > wantEp) continue;
          }
          targetEpisodes.push(ep);
          break;
        }
      }
      if (!targetEpisodes.length) {
        for (var j = 0; j < eps.length; j++) {
          var n = parseInt(kind === "sp" ? eps[j].number : eps[j].order_id, 10);
          if (n === wantEp) { targetEpisodes.push(eps[j]); break; }
        }
      }
      if (!targetEpisodes.length) return [];
    }

    var streams = [];
    var seen = {};
    for (var t = 0; t < targetEpisodes.length; t++) {
      var target = targetEpisodes[t];
      var epId = kind === "sp"
        ? (target.slug || target.id)
        : target.id;
      if (!epId) continue;
      var url = await getEpisodeLink(kind, epId, id);
      url = normalizeStreamUrl(url);
      if (!url || seen[url]) continue;
      seen[url] = true;

      var isHls = url.indexOf(".m3u8") !== -1;
      var label = kind === "sp"
        ? (target.pref || target.title || ("حلقة " + (target.number || "")))
        : (target.title || ("حلقة " + (target.order_id || "")));

      streams.push({
        name: PROVIDER_NAME + " - " + (isHls ? "HLS" : "MP4"),
        title: PROVIDER_NAME + " • " + label,
        url: url,
        quality: "1080p",
        language: "ar",
        provider: PROVIDER_ID,
        type: isHls ? "hls" : "mp4",
        headers: {
          "User-Agent": USER_AGENT,
          "Referer": getMainUrl() + "/"
        },
        subtitles: []
      });
    }
    return streams;
  } catch (err) {
    console.error("[Carateen] getStreams error: " + (err && err.message ? err.message : err));
    return [];
  }
}

function onSettings() {
  return [
    { type: "header", label: "Carateen | كراتين Settings" },
    {
      type: "text",
      key: "domain",
      label: "Base URL",
      placeholder: DEFAULT_MAIN_URL,
      defaultValue: DEFAULT_MAIN_URL
    }
  ];
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams: getStreams, onSettings: onSettings };
}
if (typeof globalThis !== "undefined") {
  globalThis.getStreams = getStreams;
  globalThis.onSettings = onSettings;
}
