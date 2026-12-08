/**
 * Vodu — Nuvio JS Provider
 * فودو — أفلام ومسلسلات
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

var DEFAULT_MAIN_URL = "https://movie.vodu.me";
var DEFAULT_TMDB_API_KEY = "8265bd1679663a7ea12ac168da84d2e8";
var PROVIDER_ID = "vodu";
var PROVIDER_NAME = "Vodu | فودو";
var USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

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

function stripTags(s) {
  return String(s || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

function fixUrl(url, base) {
  var u = String(url || "").trim().replace(/&amp;/g, "&");
  if (!u) return "";
  if (u.indexOf("//") === 0) return "https:" + u;
  if (/^https?:\/\//i.test(u)) return u;
  if (u.charAt(0) === "/") {
    try { return String(base).replace(/^https?:\/\/[^/]+/, "") + u; } catch (e) { return base.replace(/\/+$/, "") + u; }
  }
  return base.replace(/\/+$/, "") + "/" + u.replace(/^\/+/, "");
}

async function safeTextFetch(url, headers) {
  try {
    var res = await fetch(url, {
      headers: Object.assign({
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ar,en;q=0.8"
      }, headers || {})
    });
    if (!res || !res.ok) return null;
    return { text: await res.text(), url: res.url || url };
  } catch (e) {
    return null;
  }
}

async function safeJsonFetch(url) {
  try {
    var res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, "Accept": "application/json, text/plain, */*" }
    });
    if (!res || !res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function resolveTmdbTitles(rawId, mediaType) {
  var idStr = String(rawId || "").trim().replace(/^vodu_/, "");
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
  function add(t) { t = String(t || "").trim(); if (t && titles.indexOf(t) === -1) titles.push(t); }
  add(details.title || details.name);
  add(details.original_title || details.original_name);
  var trs = details.translations && details.translations.translations;
  if (Array.isArray(trs)) {
    for (var i = 0; i < trs.length; i++) {
      var tr = trs[i];
      if (!tr || !tr.data) continue;
      if (tr.iso_639_1 === "ar" || tr.iso_639_1 === "en" || tr.iso_639_1 === "tr") {
        add(tr.data.title || tr.data.name);
      }
    }
  }
  return titles;
}

function norm(s) {
  return String(s || "").toLowerCase().replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/[^\w\u0600-\u06ff]+/g, " ").replace(/\s+/g, " ").trim();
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
      if (hits > 0 && tokens.length) s = 500 + Math.floor(500 * hits / tokens.length);
    }
    if (s > best) best = s;
  }
  return best;
}

function parseCards(html, baseUrl) {
  var cards = [];
  var re = /<a\b[^>]*href=["']([^"']*\/item\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var url = fixUrl(m[1], baseUrl);
    var block = m[2];
    var title = stripTags((block.match(/<p[^>]*class=["'][^"']*truncate[^"']*["'][^>]*>([\s\S]*?)<\/p>/i) || [,""])[1]);
    if (!title) title = stripTags((block.match(/<p[^>]*>([\s\S]*?)<\/p>/i) || [,""])[1]);
    var poster = (block.match(/<img[^>]*src=["']([^"']+)["']/i) || [,""])[1];
    var chip = stripTags((block.match(/<span[^>]*class=["'][^"']*ui-chip[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) || [,""])[1]);
    if (!title || !url) continue;
    cards.push({
      title: title,
      url: url,
      poster: poster ? fixUrl(poster, baseUrl) : null,
      isSeries: /series|مسلسل/i.test(chip) || /\/series\//i.test(url)
    });
  }
  return cards;
}

async function searchTitles(titles) {
  var base = getMainUrl();
  var best = null;
  var bestScore = 0;
  var seen = {};
  for (var i = 0; i < Math.min(titles.length, 3); i++) {
    var q = titles[i];
    if (!q) continue;
    var url = base + "/search?q=" + encodeURIComponent(q) + "&sort=newest&sortBy=adddate&sortType=desc&p=1";
    var res = await safeTextFetch(url, { Referer: base + "/" });
    if (!res || !res.text) continue;
    var cards = parseCards(res.text, res.url || base);
    for (var j = 0; j < cards.length; j++) {
      var card = cards[j];
      if (seen[card.url]) continue;
      seen[card.url] = true;
      var score = scoreTitle(card.title, titles.map(norm));
      if (score > bestScore) {
        bestScore = score;
        best = card;
      }
    }
  }
  if (!best || bestScore < 500) return null;
  return best;
}

function parseEpisodes(html, baseUrl) {
  var episodes = [];
  var panelRe = /<div\b[^>]*id=["']seasonPanel_(\d+)["'][^>]*>([\s\S]*?)<\/div>\s*(?=<div\b[^>]*id=["']seasonPanel_|$)/gi;
  var pm;
  var index = 0;
  while ((pm = panelRe.exec(html)) !== null) {
    var season = parseInt(pm[1], 10) || (index + 1);
    var panel = pm[2];
    var linkRe = /<a\b[^>]*href=["']([^"']*\/play\/episode\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    var lm;
    var epIndex = 0;
    while ((lm = linkRe.exec(panel)) !== null) {
      epIndex++;
      var title = stripTags((lm[2].match(/<p[^>]*class=["'][^"']*font-semibold[^"']*["'][^>]*>([\s\S]*?)<\/p>/i) || [,""])[1]);
      episodes.push({
        url: fixUrl(lm[1], baseUrl),
        title: title || ("الحلقة " + epIndex),
        season: season,
        episode: epIndex
      });
    }
    index++;
  }
  return episodes;
}

function cleanJson(raw) {
  return String(raw || "").replace(/\\\//g, "/").replace(/&quot;/g, '"').replace(/&amp;/g, "&").trim();
}

function parsePlayPage(html, pageUrl) {
  var streams = [];
  var subtitles = [];

  var qMatch = html.match(/const\s+qualitiesRaw\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (qMatch) {
    try {
      var qualities = JSON.parse(cleanJson(qMatch[1]));
      for (var label in qualities) {
        if (!Object.prototype.hasOwnProperty.call(qualities, label)) continue;
        var item = qualities[label] || {};
        var url = item.url ? cleanJson(item.url) : "";
        if (!url) continue;
        var q = parseInt(String(label).replace(/[^0-9]/g, ""), 10);
        if (isNaN(q) || q < 144) q = 720;
        streams.push({
          url: url,
          quality: q + "p",
          type: /\.m3u8(?:\?|$)/i.test(url) ? "hls" : "mp4",
          label: "Vodu " + q + "p"
        });
      }
    } catch (e) {}
  }

  if (!streams.length) {
    var fMatch = html.match(/const\s+fallbackUrl\s*=\s*"([^"]+)"/);
    if (fMatch) {
      var furl = cleanJson(fMatch[1]);
      if (furl) streams.push({
        url: furl,
        quality: "720p",
        type: /\.m3u8(?:\?|$)/i.test(furl) ? "hls" : "mp4",
        label: "Vodu Standard"
      });
    }
  }

  var sMatch = html.match(/const\s+subtitlesRaw\s*=\s*(\[[\s\S]*?\])\s*;/);
  if (sMatch) {
    try {
      var subs = JSON.parse(cleanJson(sMatch[1]));
      if (Array.isArray(subs)) {
        for (var i = 0; i < subs.length; i++) {
          var sub = subs[i] || {};
          var su = cleanJson(sub.path || sub.url || "");
          if (!su) continue;
          subtitles.push({
            lang: sub.label || sub.lang_code || "Arabic",
            url: su
          });
        }
      }
    } catch (e) {}
  }

  return { streams: streams, subtitles: subtitles };
}

function isSeriesPage(html, url) {
  if (/\/series\//i.test(url)) return true;
  if (/id=["']seasonTabs["']|id=["']seasonPanel_\d+["']/i.test(html)) return true;
  return /<span[^>]*class=["'][^"']*ui-chip[^"']*["'][^>]*>[^<]*Series/i.test(html);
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
    var card = await searchTitles(titles);
    if (!card) return [];

    var base = getMainUrl();
    var page = await safeTextFetch(card.url, { Referer: base + "/" });
    if (!page || !page.text) return [];
    var pageHtml = page.text;
    var pageUrl = page.url || card.url;
    var playUrl = card.url;

    if (isSeriesPage(pageHtml, pageUrl) || String(mediaType || "").toLowerCase() === "tv") {
      var eps = parseEpisodes(pageHtml, pageUrl);
      if (!eps.length) return [];
      var wantEp = parseInt(episode, 10);
      if (isNaN(wantEp)) wantEp = 1;
      var wantSeason = parseInt(season, 10);
      if (isNaN(wantSeason)) wantSeason = 1;
      var chosen = null;
      for (var i = 0; i < eps.length; i++) {
        if (eps[i].season === wantSeason && eps[i].episode === wantEp) { chosen = eps[i]; break; }
      }
      if (!chosen) {
        for (var j = 0; j < eps.length; j++) if (eps[j].episode === wantEp) { chosen = eps[j]; break; }
      }
      if (!chosen) return [];
      playUrl = chosen.url;
    } else {
      var playMatch = pageHtml.match(/<a\b[^>]*href=["']([^"']*\/play\/[^"']+)["']/i);
      playUrl = playMatch ? fixUrl(playMatch[1], pageUrl) : card.url.replace("/item/", "/play/");
    }

    var playRes = await safeTextFetch(playUrl, { Referer: pageUrl });
    if (!playRes || !playRes.text) return [];
    var parsed = parsePlayPage(playRes.text, playRes.url || playUrl);
    if (!parsed.streams.length) return [];

    var streams = [];
    var seen = {};
    for (var k = 0; k < parsed.streams.length; k++) {
      var item = parsed.streams[k];
      if (!item.url || seen[item.url]) continue;
      seen[item.url] = true;
      streams.push({
        name: PROVIDER_NAME + " - " + item.quality,
        title: PROVIDER_NAME + " • " + (item.type === "hls" ? "HLS" : "MP4"),
        url: item.url,
        quality: item.quality,
        language: "ar",
        provider: PROVIDER_ID,
        type: item.type,
        headers: {
          "User-Agent": USER_AGENT,
          "Referer": base + "/"
        },
        subtitles: parsed.subtitles
      });
    }
    return streams;
  } catch (err) {
    console.error("[Vodu] getStreams error: " + (err && err.message ? err.message : err));
    return [];
  }
}

function onSettings() {
  return [
    { type: "header", label: "Vodu | فودو Settings" },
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
