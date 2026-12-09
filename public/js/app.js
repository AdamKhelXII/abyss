/* ============================================================
   ABYSS — client
   Hash routing, no framework.
   ============================================================ */

const app = document.getElementById("app");
const navLinks = document.querySelector(".nav__links");
const navMenu = document.getElementById("navMenu");
const mobileSearch = document.getElementById("mobileSearch");
const searchForm = document.getElementById("searchForm");
const searchInput = document.getElementById("q");
const smartToggle = document.getElementById("smartToggle");

const rowsCache = new Map();
const itemCache = new Map();
let rowsPromise = null;
let smartMode = localStorage.getItem("abyss:smart") === "1";
let browseObserver = null;

/* ---------------------------------------------------------- utils */

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const num = (v) => {
  const n = Number(String(v).replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : "";
};

const hi = (url, size) =>
  url ? String(url).replace(/\/(small|medium|large|original)\//, `/${size}/`) : "";

const ARABIC = /[\u0600-\u06FF]/;

function englishGenres(genres) {
  return [...new Set((genres || [])
    .flatMap((genre) => String(genre).split(/\s*[|·]\s*/))
    .map((genre) => genre.trim())
    .filter((genre) => /[A-Za-z]/.test(genre)))];
}
const DEFAULT_TITLE = document.title;

function setPageMeta(title, desc) {
  document.title = title ? `${title} — ABYSS` : DEFAULT_TITLE;
  const d = document.querySelector('meta[name="description"]');
  if (d && desc) d.setAttribute("content", String(desc).replace(/\s+/g, " ").slice(0, 160));
  const og = document.querySelector('meta[property="og:title"]');
  if (og) og.setAttribute("content", document.title);
}

function posterOf(item) {
  let p = item?.poster || "";
  // TMDB sometimes returns a bare file path ("/abc.jpg") — make it absolute.
  if (p && p.startsWith("/") && /\.(jpe?g|png|webp)$/i.test(p)) p = `https://image.tmdb.org/t/p/w500${p}`;
  const id = /^tt\d+$/i.test(item?.id || "") ? item.id : "";
  if (id && /shabakaty|cinemana/i.test(p)) return `https://images.metahub.space/poster/medium/${id}/img`;
  return p || item?.background || "";
}

/* Free edge image CDN (wsrv.nl): resize + WebP + Cloudflare cache. */
function cdnImg(url, w = 342, q = 70) {
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) return /^\/(?!\/)/.test(url) ? url : "";
  if (/anilist\.co|3iskk\.xyz|shahidwbas\.tv|bflixcdn\.xyz/i.test(url)) return url;
  if (typeof localStorage !== "undefined" && localStorage.getItem("abyss:noimg") === "1") return url;
  const u = new URL("https://wsrv.nl/");
  u.searchParams.set("url", url);
  u.searchParams.set("w", String(w));
  u.searchParams.set("output", "webp");
  u.searchParams.set("q", String(q));
  u.searchParams.set("n", "-1");
  return u.toString();
}

/* Poster failed: retry the raw origin once (wsrv can miss), then show a placeholder. */
function imgFail(img) {
  if (!img || img.dataset.fallback === "done") return;
  const src = img.currentSrc || img.src || "";
  if (!img.dataset.fallback && /wsrv\.nl/.test(src)) {
    try {
      const orig = new URL(src).searchParams.get("url");
      if (orig) {
        img.dataset.fallback = "raw";
        img.removeAttribute("srcset");
        img.src = orig;
        return;
      }
    } catch {}
  }
  img.dataset.fallback = "done";
  const box = img.closest(".card__img, .detail__poster, .histrow__poster, .calcard__poster, .castcard__ph, .poster") || img.parentElement;
  if (box) box.classList.add("is-empty");
  img.remove();
  if (box?.classList.contains("manga-pages") && !box.querySelector("img")) {
    const source = box.dataset.source || "";
    box.innerHTML = `<div class="empty"><h2>Pages blocked</h2><p>This issue's image host refused the request.</p>${source ? `<a class="btn btn--ghost" href="${esc(source)}" target="_blank" rel="noopener">Open source</a>` : ""}</div>`;
  }
}

document.addEventListener("error", (e) => {
  const el = e.target;
  if (el && el.tagName === "IMG") imgFail(el);
}, true);
window.imgFail = imgFail;

function posterSrc(item) {
  const p = posterOf(item);
  const raw = /image\.tmdb\.org/.test(p) ? p.replace(/\/w\d+\//, "/w342/") : hi(p, "medium");
  return cdnImg(raw, 342, 70);
}

function posterSet(item) {
  const p = posterOf(item);
  if (!/image\.tmdb\.org/.test(p)) return "";
  const w = (n) => cdnImg(p.replace(/\/w\d+\//, `/w${n}/`), n, 65);
  return `srcset="${w(185)} 185w, ${w(342)} 342w" sizes="(max-width: 720px) 45vw, 200px"`;
}

/* ---------- profiles ---------- */

const PROFILES_KEY = "abyss:profiles";
const ACTIVE_KEY = "abyss:profile";

function getProfiles() {
  try {
    const list = JSON.parse(localStorage.getItem(PROFILES_KEY) || "[]");
    if (Array.isArray(list) && list.length) return list;
  } catch {}
  return [{ id: "default", name: "Default", avatar: "🎬", pin: "" }];
}

function activeProfile() {
  const list = getProfiles();
  const id = localStorage.getItem(ACTIVE_KEY);
  return list.find((p) => p.id === id) || list[0];
}

function setActiveProfile(id) {
  try { localStorage.setItem(ACTIVE_KEY, id); } catch {}
}

function saveProfiles(list) {
  try { localStorage.setItem(PROFILES_KEY, JSON.stringify(list)); } catch {}
}

function pk(base) {
  return `abyss:${activeProfile().id}:${base}`;
}

const KIDS_BLOCK = /horror|thriller|crime|war|Horror|Crime|Thriller|war/i;

function kidSafe(item) {
  const profile = activeProfile();
  if (!profile?.kids) return true;
  const text = `${(item.genres || []).join(" ")} ${item.name || ""}`;
  return !KIDS_BLOCK.test(text) && !/erotic|adult|romance|reality|dating|nudity|fifty shades|sex\/life|love island|nymphomaniac|the idol|365 days|Romance|Romance|Emotional|Temptation|Temptation|Adults|Reality|Fifty Faces|Fifty shades/i.test(text);
}

function migrateLegacy() {
  const map = { "abyss:progress": "progress", "abyss:recent": "recent", "abyss:list": "list" };
  for (const [oldKey, base] of Object.entries(map)) {
    try {
      const old = localStorage.getItem(oldKey);
      if (old && !localStorage.getItem(pk(base))) localStorage.setItem(pk(base), old);
    } catch {}
  }
}

/* ---------- watch progress (continue watching + resume) ---------- */

function readProgress() {
  try {
    return JSON.parse(localStorage.getItem(pk("progress")) || "{}") || {};
  } catch {
    return {};
  }
}

function saveProgress(entry) {
  if (!entry?.id) return;
  try {
    const all = readProgress();
    all[entry.id] = { ...(all[entry.id] || {}), ...entry, at: Date.now() };
    const trimmed = Object.values(all)
      .sort((a, b) => (b.at || 0) - (a.at || 0))
      .slice(0, 60);
    const next = {};
    for (const p of trimmed) next[p.id] = p;
    localStorage.setItem(pk("progress"), JSON.stringify(next));
  } catch {}
}

function progressFor(id) {
  return readProgress()[id] || null;
}

/* ---------- recent searches + watchlist ---------- */

function getRecent() {
  try {
    return JSON.parse(localStorage.getItem(pk("recent")) || "[]");
  } catch {
    return [];
  }
}

function addRecent(q) {
  const query = String(q || "").trim();
  if (!query) return;
  const list = getRecent().filter((x) => x !== query);
  list.unshift(query);
  try { localStorage.setItem(pk("recent"), JSON.stringify(list.slice(0, 8))); } catch {}
}

function getList() {
  try {
    return JSON.parse(localStorage.getItem(pk("list")) || "{}");
  } catch {
    return {};
  }
}

/* ---------- cross-device sync (self-hosted, opt-in code) ---------- */

const SYNC_KEY = "abyss:syncCode";
const syncState = { last: "", at: 0, timer: null };

function syncCode() {
  try { return localStorage.getItem(SYNC_KEY) || ""; } catch { return ""; }
}

function setSyncCode(code) {
  try {
    if (code) localStorage.setItem(SYNC_KEY, code);
    else localStorage.removeItem(SYNC_KEY);
  } catch {}
}

function newSyncCode() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "ABYSS-";
  for (let i = 0; i < 8; i++) s += abc[Math.floor(Math.random() * abc.length)];
  return s;
}

function syncCollect() {
  return { progress: readProgress(), list: getList(), recent: getRecent() };
}

function syncMerge(remote, local) {
  const progress = { ...(remote.progress || {}) };
  for (const [id, entry] of Object.entries(local.progress || {})) {
    const cur = progress[id];
    if (!cur || (entry.at || 0) >= (cur.at || 0)) progress[id] = { ...cur, ...entry };
  }
  const list = { ...(remote.list || {}), ...(local.list || {}) };
  const recent = [...new Set([...(local.recent || []), ...(remote.recent || [])])].slice(0, 8);
  return { progress, list, recent };
}

function syncApply(data) {
  if (!data) return;
  if (data.progress && typeof data.progress === "object") writeProgress(data.progress);
  if (data.list && typeof data.list === "object") {
    try { localStorage.setItem(pk("list"), JSON.stringify(data.list)); } catch {}
  }
  if (Array.isArray(data.recent)) {
    try { localStorage.setItem(pk("recent"), JSON.stringify(data.recent)); } catch {}
  }
}

async function syncNow(force = false) {
  const code = syncCode();
  if (!code) return false;
  try {
    const remoteRes = await api(`/api/sync?code=${encodeURIComponent(code)}`);
    if (remoteRes?.data) syncApply(syncMerge(remoteRes.data, syncCollect()));

    const current = syncCollect();
    const json = JSON.stringify(current);
    if (force || json !== syncState.last) {
      await api("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, data: current }),
      });
      syncState.last = json;
    }
    syncState.at = Date.now();
    if (typeof paintSyncBox === "function") paintSyncBox();
    return true;
  } catch {
    return false;
  }
}

function syncStart() {
  if (!syncCode()) return;
  setTimeout(() => syncNow(false), 1200);
  clearInterval(syncState.timer);
  syncState.timer = setInterval(() => { if (!document.hidden) syncNow(false); }, 60000);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden && syncCode()) syncNow(false);
});

/* Old entries (party player, direct watch links) can have an empty poster or an id as name. */
async function healSavedPosters() {
  const prog = readProgress();
  const list = getList();
  const broken = [...Object.values(prog), ...Object.values(list)]
    .filter((x) => x && x.id && (!x.poster || x.name === x.id))
    .slice(0, 8);
  if (!broken.length) return;

  const items = await Promise.all(
    broken.map((x) => api(`/api/item?id=${encodeURIComponent(x.id)}`).then((d) => d.item).catch(() => null)),
  );

  let changed = false;
  items.forEach((it, i) => {
    if (!it) return;
    const p = posterOf(it);
    const id = broken[i].id;
    for (const box of [prog, list]) {
      if (!box[id]) continue;
      if (!box[id].poster && p) { box[id].poster = p; changed = true; }
      if (box[id].name === id && it.name) { box[id].name = it.name; changed = true; }
    }
  });

  if (changed) {
    writeProgress(prog);
    try { localStorage.setItem(pk("list"), JSON.stringify(list)); } catch {}
  }
}

function inList(id) {
  return !!getList()[id];
}

function toggleList(item) {
  if (!item?.id) return false;
  const list = getList();
  if (list[item.id]) delete list[item.id];
  else {
    list[item.id] = {
      id: item.id,
      name: item.name,
      poster: posterOf(item),
      background: item.background || "",
      type: item.type,
      group: item.group || "",
      year: item.year || "",
    };
  }
  try { localStorage.setItem(pk("list"), JSON.stringify(list)); } catch {}
  return !!list[item.id];
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

function toast(text) {
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function legacyCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch {}
  ta.remove();
  return ok;
}

function getRows() {
  if (!rowsPromise) rowsPromise = api("/api/rows").then((d) => d.rows).catch(() => []);
  return rowsPromise;
}

function remember(item) {
  if (item?.id) itemCache.set(item.id, item);
}

function stash(item) {
  remember(item);
  try { sessionStorage.setItem(`abyss:item:${item.id}`, JSON.stringify(item)); } catch {}
}

function unstash(id) {
  if (itemCache.has(id)) return itemCache.get(id);
  try {
    const raw = sessionStorage.getItem(`abyss:item:${id}`);
    if (raw) {
      const item = JSON.parse(raw);
      remember(item);
      return item;
    }
  } catch {}
  return null;
}

const prefetchCache = new Set();
function prefetchStream(id, type, season, episode, name, anime) {
  const key = `${type}:${anime ? 1 : 0}:${id}:${season || 0}:${episode || 0}`;
  if (prefetchCache.has(key)) return;
  prefetchCache.add(key);
  api("/api/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id,
      type,
      season: season ?? null,
      episode: episode ?? null,
      name: name || "",
      anime: !!anime,
    }),
  }).catch(() => {});
}

function pickHero(pool) {
  let best = null;
  let bestScore = -1;
  for (const it of pool) {
    if (!it?.background && !it?.poster) continue;
    let score = 0;
    if (/images\.metahub\.space/.test(it.background || "")) score += 5;
    if (/image\.tmdb\.org/.test(it.background || "")) score += 5;
    if (/live\.metahub\.space/.test(it.background || "")) score -= 3;
    if (ARABIC.test(it.name || "")) score += 3;
    const r = Number(num(it.rating));
    if (r) score += r / 3;
    if ((it.description || "").length > 140) score += 2;
    const L = (it.name || "").length;
    if (L > 0 && L < 42) score += 1.5;
    if (it.type === "movie") score += 1;
    if (score > bestScore) { bestScore = score; best = it; }
  }
  return best || pool[0] || null;
}

/* ---------------------------------------------------------- catalog */

async function getCatalog(row) {
  const key = `${row.type}:${row.id}`;
  if (rowsCache.has(key)) return rowsCache.get(key);
  try {
    const data = await api(`/api/catalog?type=${row.type}&id=${encodeURIComponent(row.id)}&skip=0`);
    const items = (data.items || []).filter(kidSafe);
    items.forEach(remember);
    rowsCache.set(key, items);
    return items;
  } catch {
    rowsCache.set(key, []);
    return [];
  }
}

/* ---------------------------------------------------------- pieces */

function sourceLabel(id) {
  const s = String(id || "");
  if (/^\d+$/.test(s) || /^tt\d+$/.test(s)) return "";
  const prefix = (s.match(/^([a-z0-9-]+)_/i) || [])[1]?.toLowerCase() || "";
  const map = {
    akwam: "Akwam", ako: "AKO", krtoon: "Classic Cartoons", carateen: "Cartoons", alooy: "Alwy", aia2tv: "Asia2TV", qdrama: "Q-Drama", shahidwbas: "Shahid",
    cimacloud: "CimaCloud", flixmomo: "VixSrc", "3isk": "3isk", aflaam: "Movies",
    egydead: "EgyDead", cinemana: "Cinemana", moviesdrive: "MoviesDrive", bollyflix: "Bollyflix",
    moviesmod: "Moviesmod", myseed: "MySeed", egybet: "EGYBET", krmzy: "Crimson", lodynet: "LodyNet",
    tuniflix: "TuniFlix", tuktukcima: "TukTuk", "5tv": "5TV", aflamstream: "AflamStream",
  };
  return map[prefix] || "";
}

function displayName(value) {
  const name = String(value || "").trim();
  const parts = name.split(/\s*[|•·—–]\s*/).filter(Boolean);
  if (parts.length > 1) {
    const latin = parts.find((part) => /[A-Za-z]/.test(part) && !/[\u0600-\u06FF]/.test(part));
    if (latin) return latin.trim();
  }
  return name;
}

function card(item, opts = {}) {
  const rank = opts && opts.rank ? opts.rank : 0;
  const rate = num(item.rating);
  const poster = posterSrc(item) || "/favicon.svg";
  const source = sourceLabel(item.id);
  const kindLabel = item.type === "series" ? "Series" : item.type === "anime" ? "Anime" : "Movie";
  const sub = [kindLabel, item.year].filter(Boolean).join(" · ");
  return `
    <a class="card" href="#/title/${encodeURIComponent(item.id)}" data-card="${esc(item.id)}">
      <div class="card__img">
        ${rank ? `<span class="card__rank">${rank}</span>` : ""}
        <img src="${esc(poster)}" ${poster === "/favicon.svg" ? "" : posterSet(item)} alt="${esc(displayName(item.name))}" loading="lazy" decoding="async" width="342" height="513"
             />
        ${rate && !rank ? `<span class="card__rate">${rate.toFixed(1)}</span>` : ""}
        ${source ? `<span class="card__src">${esc(source)}</span>` : ""}
      </div>
      <div class="card__body">
        <p class="card__name" dir="auto">${esc(displayName(item.name))}</p>
        <p class="card__sub"><bdi dir="ltr">${esc(sub)}</bdi></p>
      </div>
    </a>`;
}

function progressCard(p) {
  const pct = p.d ? Math.min(100, Math.round((p.t / p.d) * 100)) : 0;
  const q = new URLSearchParams({ type: p.type || "movie" });
  if (p.type === "series") {
    q.set("s", p.season || 1);
    q.set("e", p.episode || 1);
  }
  return `
    <a class="card" href="#/watch/${encodeURIComponent(p.id)}?${q}" data-card="${esc(p.id)}">
      <div class="card__img">
        <img src="${esc(cdnImg(posterOf(p), 342, 70))}" alt="${esc(displayName(p.name || ""))}" loading="lazy" decoding="async" width="342" height="513"
             />
        ${pct ? `<span class="card__bar"><i style="width:${pct}%"></i></span>` : ""}
      </div>
      <div class="card__body">
        <p class="card__name">${esc(displayName(p.name || ""))}</p>
        <p class="card__sub">${p.type === "series" ? `S${p.season || 1} · E${p.episode || 1}` : `${pct}%`}</p>
      </div>
    </a>`;
}

function skeletonRail(n = 7) {
  return `<div class="rail">${Array.from({ length: n }, () => '<div class="sk sk--card"></div>').join("")}</div>`;
}

function railSection(title, note, items, moreHref) {
  if (!items.length) return "";  return `
    <section class="sect">
      <div class="wrap">
        <div class="sect__head">
          <h2 class="sect__title">${esc(title)} ${note ? `<span class="sect__note">${esc(note)}</span>` : ""}</h2>
          ${moreHref ? `<a class="sect__more" href="${moreHref}">View all ←</a>` : ""}
        </div>
        <div class="rail">${items.map(card).join("")}</div>
      </div>
    </section>`;
}

/* ---------------------------------------------------------- hero */

function setHeroImage(bg, item) {
  const candidates = [
    hi(item.background || "", "large"),
    hi(item.background || "", "medium"),
    hi(item.poster || "", "large"),
  ].filter(Boolean).map((u) => cdnImg(u, 1280, 78));
  let i = 0;
  const tryNext = () => {
    if (i >= candidates.length) return;
    const url = candidates[i++];
    const probe = new Image();
    probe.fetchPriority = "high";
    probe.onload = () => {
      if (probe.naturalWidth >= 400) bg.style.setProperty("--img", `url('${url.replace(/'/g, "%27")}')`);
      else tryNext();
    };
    probe.onerror = tryNext;
    probe.src = url;
  };
  tryNext();
}

function paintHero(item) {
  const bg = document.querySelector(".hero__bg");
  const content = document.querySelector(".hero__in");
  if (!bg || !content) return;
  setHeroImage(bg, item);
  const rate = num(item.rating);
  const heroGenres = englishGenres(item.genres).slice(0, 3);
  const watchHref = `#/watch/${encodeURIComponent(item.id)}?type=${encodeURIComponent(item.type || "movie")}`;
  content.innerHTML = `
    <div class="hero__copy">
      <span class="hero__kicker">Featured today</span>
      <h1>${esc(displayName(item.name))}</h1>
      <div class="hero__meta">
        ${item.year ? `<b>${esc(item.year)}</b>` : ""}
        ${rate ? `<span class="hero__star">★ ${rate.toFixed(1)}</span>` : ""}
        ${heroGenres.map((g) => `<span>${esc(g)}</span>`).join("")}
      </div>
      <p dir="auto">${esc(item.description || "Watch now on ABYSS.")}</p>
      <div class="hero__actions">
        <a class="btn" href="${watchHref}" data-hero="${esc(item.id)}">Watch now</a>
        <a class="btn btn--ghost" href="#/title/${encodeURIComponent(item.id)}">Details</a>
      </div>
    </div>
    <a class="hero__poster" href="#/title/${encodeURIComponent(item.id)}" aria-label="${esc(displayName(item.name))}">
      <img src="${esc(cdnImg(hi(posterOf(item), "large"), 460, 80))}" alt="${esc(displayName(item.name))}" width="460" height="690" loading="eager" fetchpriority="high" decoding="async" />
    </a>`;
  content.setAttribute("data-enter", "1");
  const btn = content.querySelector("[data-hero]");
  if (btn) {
    btn.addEventListener("click", () => stash(item));
    btn.addEventListener("pointerenter", () => prefetchStream(item.id, item.type || "movie", 1, 1, item.name, item.group === "anime" || item.type === "anime"), { once: true });
    btn.addEventListener("pointerdown", () => prefetchStream(item.id, item.type || "movie", 1, 1, item.name, item.group === "anime" || item.type === "anime"), { once: true });
  }
}

function spotlightSection(item) {
  if (!item) return "";
  const bg = item.background || posterOf(item);
  if (!bg) return "";
  const watchHref = `#/watch/${encodeURIComponent(item.id)}?type=${encodeURIComponent(item.type || "movie")}`;
  return `
    <section class="spotlight">
      <div class="wrap">
        <div class="spotlight__in" style="--img:url('${esc(cdnImg(hi(bg, "large"), 1440, 72))}')">
          <div class="spotlight__copy">
            <span class="spotlight__kicker">Select ABYSS</span>
            <h2>${esc(displayName(item.name))}</h2>
            <p dir="auto">${esc(item.description || "Watch now on ABYSS.")}</p>
            <div class="spotlight__actions">
              <a class="btn" href="${watchHref}" data-spot="${esc(item.id)}">Watch now</a>
              <span class="spotlight__meta">${item.year ? esc(item.year) : ""}${num(item.rating) ? ` · ★ ${num(item.rating).toFixed(1)}` : ""}</span>
            </div>
          </div>
        </div>
      </div>
    </section>`;
}

function sourcesBand() {
  return `
    <section class="sect">
      <div class="wrap">
        <div class="sect__head">
          <h2 class="sect__title">Content sources <span class="sect__note">Sources</span></h2>
          <a class="sect__more" href="#/sources">Full list ←</a>
        </div>
        <div class="srcgrid">
          ${[
            ["EgyDead", "Arabic · Films & series"], ["EgyBest", "Arabic · Films"],
            ["ani-cli", "Anime · Direct HLS"], ["NVIDIA NIM", "Smart search"],
          ].map(([n, t]) => `<div class="srcitem"><b>${n}</b><span>${t}</span></div>`).join("")}
        </div>
      </div>
    </section>`;
}

/* ---------------------------------------------------------- home */

async function viewHome() {
  setPageMeta("");
  app.innerHTML = `
    <section class="hero" aria-label="Featured">
      <div class="hero__bg"></div>
      <div class="hero__scrim"></div>
      <div class="wrap">
        <div class="hero__in">
          <span class="hero__kicker">ABYSS · Streaming browser</span>
          <h1>The whole world. One deep library.</h1>
          <p>Anime, movies and series from every corner of the world — smart search, cast details and watch parties in one place.</p>
          <div class="hero__actions" data-enter="2">
            <a class="btn" href="#/browse/movie">Browse movies</a>
            <a class="btn btn--ghost" href="#/browse/anime">Explore anime</a>
          </div>
        </div>
      </div>
    </section>
    <div id="homeRails"></div>`;

  // Repeat visits paint the remembered hero instantly, then refresh it.
  try {
    const cached = JSON.parse(localStorage.getItem("abyss:hero") || "null");
    if (cached && cached.id) paintHero(cached);
  } catch {}

  const rails = document.getElementById("homeRails");
  rails.innerHTML = ["Trending worldwide", "Popular worldwide movies", "Global series", "Korean", "New movies"].map((t) => `
    <section class="sect"><div class="wrap">
      <div class="sect__head"><h2 class="sect__title">${t}</h2></div>
      ${skeletonRail()}
    </div></section>`).join("");

  const rows = await getRows();
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  const pick = (id, fallbackType = "movie") => byId[id] || { id, type: fallbackType, title: id, note: "" };

  // Paint the hero from the two priority catalogs, then collect the rails.
  const [wTrend, wMovies] = await Promise.all([
    getCatalog(pick("world_trending")),
    getCatalog(pick("world_popular_movies")),
  ]);
  const hero = pickHero([...wTrend, ...wMovies].slice(0, 90));
  if (hero) {
    paintHero(hero);
    try {
      const slim = {
        id: hero.id, name: hero.name, type: hero.type, group: hero.group,
        poster: hero.poster, background: hero.background, year: hero.year,
        rating: hero.rating, genres: hero.genres, description: hero.description,
      };
      localStorage.setItem("abyss:hero", JSON.stringify(slim));
    } catch {}
  }

  const [wTv, wTop, wKorean, wTurkish, latestMovies, latestSeries, anime, trending, akwam, cinemana] = await Promise.all([
    getCatalog(pick("world_popular_tv", "series")),
    getCatalog(pick("world_top_movies")),
    getCatalog(pick("world_korean", "series")),
    getCatalog(pick("world_turkish", "series")),
    getCatalog(pick("arabic_latest_movies")),
    getCatalog(pick("arabic_latest_series", "series")),
    getCatalog(pick("src_anim3rb_series", "series")),
    getCatalog(pick("arabic_trending_now")),
    getCatalog(pick("src_akwam_movies")),
    getCatalog(pick("src_cinemana_movies")),
  ]);

  healSavedPosters().catch(() => {});
  const progress = Object.values(readProgress())
    .filter((p) => !(p.d && p.t >= p.d - 10))
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, 12);
  for (const p of progress) {
    try {
      sessionStorage.setItem(
        `abyss:item:${p.id}`,
        JSON.stringify({ id: p.id, name: p.name, poster: p.poster, background: p.poster, type: p.type, group: p.type === "series" ? "series" : "movie" }),
      );
    } catch {}
  }
  const continueRail = progress.length
    ? `<section class="sect">
        <div class="wrap">
          <div class="sect__head"><h2 class="sect__title">Continue watching <span class="sect__note">Resume</span></h2></div>
          <div class="rail">${progress.map(progressCard).join("")}</div>
        </div>
      </section>`
    : "";

  const savedList = Object.values(getList()).slice(0, 18);
  for (const p of savedList) {
    try {
      sessionStorage.setItem(
        `abyss:item:${p.id}`,
        JSON.stringify({ id: p.id, name: p.name, poster: p.poster, background: p.background || p.poster, type: p.type, group: p.group || "" }),
      );
    } catch {}
  }
  const listRail = savedList.length
    ? `<section class="sect">
        <div class="wrap">
          <div class="sect__head"><h2 class="sect__title">My list <span class="sect__note">Saved</span></h2></div>
          <div class="rail">${savedList.map((p) => card({ ...p, year: p.year })).join("")}</div>
        </div>
      </section>`
    : "";

  const topRail = wTop.length
    ? `<section class="sect">
        <div class="wrap">
          <div class="sect__head"><h2 class="sect__title">Top 10 <span class="sect__note">This week</span></h2></div>
          <div class="rail">${wTop.slice(0, 10).map((it, i) => card(it, { rank: i + 1 })).join("")}</div>
        </div>
      </section>`
    : "";

  const readShelfItems = Object.values(readShelf()).filter((item) => item?.id && item?.kind).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 14);
  const readRail = readShelfItems.length
    ? `<section class="sect">
        <div class="wrap">
          <div class="sect__head"><h2 class="sect__title">Continue reading <span class="sect__note">Books & manga</span></h2><a class="sect__more" href="#/read">Open library →</a></div>
          <div class="read-rail">${readShelfItems.map(readCard).join("")}</div>
        </div>
      </section>`
    : `<section class="sect">
        <div class="wrap">
          <div class="sect__head"><h2 class="sect__title">Read next <span class="sect__note">Novels & manga</span></h2><a class="sect__more" href="#/read">Explore the library →</a></div>
          <div class="read-teaser">
            <a class="read-teaser__card" href="#/read?tab=novel"><span class="eyebrow">NOVELS</span><strong>Web novels, chapter by chapter</strong><small>NovelPhoenix · English</small></a>
            <a class="read-teaser__card" href="#/read?tab=manga"><span class="eyebrow">MANGA</span><strong>Manga, manhwa and manhua</strong><small>Manga Lek · MangaKakalot · MangaDex</small></a>
            <a class="read-teaser__card" href="#/read?tab=classic"><span class="eyebrow">CLASSICS</span><strong>Public-domain literature</strong><small>Project Gutenberg · Shamela</small></a>
          </div>
        </div>
      </section>`;

  const followed = [...Object.values(readProgress()), ...Object.values(getList())];
  const movieIds = [...new Set(followed.filter((x) => x.type !== "series").map((x) => x.id))].slice(0, 4);
  const seriesIds = [...new Set(followed.filter((x) => x.type === "series").map((x) => x.id))].slice(0, 4);
  const excluded = followed.map((x) => x.id).join(",");

  let recs = [];
  if (movieIds.length || seriesIds.length) {
    const [rm, rs] = await Promise.all([
      movieIds.length
        ? api(`/api/recommend?ids=${movieIds.join(",")}&type=movie&exclude=${excluded}`).then((d) => d.items || []).catch(() => [])
        : [],
      seriesIds.length
        ? api(`/api/recommend?ids=${seriesIds.join(",")}&type=series&exclude=${excluded}`).then((d) => d.items || []).catch(() => [])
        : [],
    ]);
    recs = [...rm, ...rs].filter(kidSafe).slice(0, 18);
    recs.forEach(remember);
  }
  const recRail = recs.length
    ? `<section class="sect">
        <div class="wrap">
          <div class="sect__head"><h2 class="sect__title">Because you watched <span class="sect__note">Picks</span></h2></div>
          <div class="rail">${recs.map((it) => card(it)).join("")}</div>
        </div>
      </section>`
    : "";

  const spotItem = [...trending, ...latestMovies, ...wTop, ...latestSeries].find(
    (it) => it && it.id !== hero?.id && it.background && (it.description || "").length > 50,
  );
  const spotBlock = spotItem ? spotlightSection(spotItem) : "";

  rails.innerHTML = [
    listRail,
    continueRail,
    readRail,
    topRail,
    recRail,
    spotBlock,
    railSection("Trending worldwide", "Global", wTrend.slice(0, 18), "#/browse/world"),
    railSection("Popular worldwide movies", "Popular", wMovies.slice(0, 18), "#/browse/world"),
    railSection("Global series", "Series", wTv.slice(0, 18), "#/browse/world"),
    railSection("Korean", "Korea", wKorean.slice(0, 18), "#/browse/world"),
    railSection("Turkish", "Türkiye", wTurkish.slice(0, 18), "#/browse/world"),
    railSection("New Arabic movies", "Arabic", latestMovies.slice(0, 18), "#/browse/movie"),
    railSection("New Arabic series", "Arabic", latestSeries.slice(0, 18), "#/browse/series"),
    railSection("Anime", "Subtitled", anime.slice(0, 18), "#/browse/anime"),
    railSection("Trending in Arabic", "Trending", trending.slice(0, 18), "#/browse/movie"),
    railSection("Arabic movies", "Arabic", akwam.slice(0, 18), "#/browse/movie"),
    sourcesBand(),
  ].join("");

  rails.querySelector(".spotlight [data-spot]")?.addEventListener("click", () => {
    if (spotItem) stash(spotItem);
  });
}

/* ---------------------------------------------------------- browse */

const GROUPS = {
  world: { title: "Global", lead: "Movies and series from around the world, with rich metadata and subtitles." },
  movie: { title: "Arabic movies", lead: "Arabic and international movies from Arabic sources." },
  series: { title: "Arabic series", lead: "Arabic, Turkish and Asian series, with new episodes." },
  anime: { title: "Anime", lead: "Subtitled anime from Anime3rb, Anime4Up, WitAnime and more." },
};

async function viewBrowse(group) {
  const meta = GROUPS[group] || GROUPS.movie;
  setPageMeta(meta.title, meta.lead);
  const isWorld = group === "world";
  const showYear = group !== "anime";
  const showLang = group !== "anime";
  const urlParams = new URLSearchParams((location.hash.split("?")[1] || ""));
  const lib = {
    type: urlParams.get("type") || "",
    genre: urlParams.get("genre") || "",
    decade: urlParams.get("decade") || "",
    lang: urlParams.get("lang") || "",
    sort: urlParams.get("sort") || "popular",
  };
  let page = 0;
  let loaded = 0;
  let queue = [];
  let loading = false;
  let finished = false;
  let loadToken = 0;
  const seen = new Set();
  const filtered = () => !!(lib.type || lib.genre || lib.decade || lib.lang || lib.sort !== "popular");

  const options = (list, current = "") =>
    list.map(([value, label]) => `<option value="${value}"${value === current ? " selected" : ""}>${label}</option>`).join("");

  app.innerHTML = `
    <div class="wrap">
      <header class="pagehead">
        <h1>${esc(meta.title)}</h1>
        <p>${esc(meta.lead)}</p>
      </header>
      <div class="librarybar">
        <div class="librarybar__row">
          <label class="field"><span>Genre</span><select class="region" id="libGenre">
            ${options([["", "All"], ["action", "Action"], ["drama", "Drama"], ["comedy", "Comedy"], ["horror", "Horror"], ["sci-fi", "Sci-Fi"], ["romance", "Romance"], ["animation", "Animation"], ["documentary", "Documentary"], ["family", "Family"], ["mystery", "Mystery"], ["adventure", "Adventure"], ["crime", "Crime"], ["thriller", "Thriller"], ["fantasy", "Fantasy"]], lib.genre)}
          </select></label>
          ${showYear ? `<label class="field"><span>Decade</span><select class="region" id="libDecade">
            ${options([["", "All"], ["2026", "2026"], ["2020s", "2020s"], ["2010s", "2010s"], ["2000s", "2000s"], ["1990s", "1990s"], ["1980s", "1980s"]], lib.decade)}
          </select></label>` : ""}
          ${showLang ? `<label class="field"><span>Language</span><select class="region" id="libLang">
            ${options([["", "All"], ["ar", "Arabic"], ["en", "English"], ["tr", "Turkish"], ["ko", "Korean"], ["hi", "Hindi"], ["ja", "Japanese"], ["es", "Spanish"], ["fr", "French"], ["it", "Italian"], ["de", "German"]], lib.lang)}
          </select></label>` : ""}
          <label class="field"><span>Sort</span><select class="region" id="libSort">
            ${options([["popular", "Trending"], ["newest", "Latest"], ["rating", "Top rated"], ["az", "A–Z"]], lib.sort)}
          </select></label>
          <button class="btn btn--ghost btn--sm" id="libClear" hidden>Clear filters</button>
          <span class="librarybar__hint">Filter library</span>
        </div>
        ${isWorld ? `<div class="librarybar__types" id="libTypes">
          ${[["", "All"], ["movie", "Movies"], ["series", "Series"]].map(([v, l]) => `<button class="chip${lib.type === v ? " is-on" : ""}" data-type="${v}" aria-pressed="${lib.type === v}">${l}</button>`).join("")}
        </div>` : ""}
      </div>
      <div class="sect__head" style="margin-top:10px">
        <h2 class="sect__title" id="browseCount">…</h2>
        <span class="sect__more" id="browseHint"></span>
      </div>
      <div class="grid" id="browseGrid"></div>
      <div class="more"><button class="btn btn--ghost" id="moreBtn" disabled>Load more</button></div>
    </div>`;

  const grid = document.getElementById("browseGrid");
  const count = document.getElementById("browseCount");
  const hint = document.getElementById("browseHint");
  const moreBtn = document.getElementById("moreBtn");
  const clearBtn = document.getElementById("libClear");

  const syncUI = () => {
    if (clearBtn) clearBtn.hidden = !filtered();
    const g = document.getElementById("libGenre");
    if (g) g.value = lib.genre;
    const d = document.getElementById("libDecade");
    if (d) d.value = lib.decade;
    const l = document.getElementById("libLang");
    if (l) l.value = lib.lang;
    const s = document.getElementById("libSort");
    if (s) s.value = lib.sort;
    document.querySelectorAll("#libTypes .chip").forEach((b) => {
      b.classList.toggle("is-on", b.dataset.type === lib.type);
      b.setAttribute("aria-pressed", String(b.dataset.type === lib.type));
    });
  };

  const renderChunk = () => {
    const slice = queue.splice(0, 60);
    if (!slice.length) return false;
    loaded += slice.length;
    grid.insertAdjacentHTML("beforeend", slice.map(card).join(""));
    count.textContent = filtered() ? `${loaded} ${loaded === 1 ? "result" : "results"}` : `${loaded} ${loaded === 1 ? "title" : "titles"}`;
    if (queue.length) {
      hint.textContent = "Scroll or tap for more";
      moreBtn.style.display = "";
      moreBtn.disabled = false;
      moreBtn.textContent = "Load more";
    } else if (finished) {
      hint.textContent = "End of list";
      moreBtn.style.display = "none";
    } else {
      hint.textContent = "More available";
      moreBtn.style.display = "";
      moreBtn.disabled = false;
      moreBtn.textContent = "Load more";
    }
    return true;
  };

  const loadPage = async (token = loadToken) => {
    if (loading || finished) return;
    loading = true;
    moreBtn.disabled = true;
    moreBtn.textContent = "Loading…";
    // The library endpoint returns a focused 40-item page. The old aggregate
    // browse call fanned out to every provider and sent 500 KB+ per page.
    const useLib = true;
    try {
      const url = useLib
        ? `/api/library?group=${group}&page=${page + 1}&type=${encodeURIComponent(lib.type)}&genre=${encodeURIComponent(lib.genre)}&decade=${encodeURIComponent(lib.decade)}&lang=${encodeURIComponent(lib.lang)}&sort=${encodeURIComponent(lib.sort)}`
        : `/api/browse?group=${group}&page=${page}`;
      const data = await api(url);
      if (token !== loadToken) return;
      const items = (data.items || []).filter(kidSafe).filter((it) => (seen.has(it.id) ? false : seen.add(it.id)));
      items.forEach(remember);
      queue.push(...items);
      finished = !data.hasMore;
      page += 1;
      loading = false;
      const rendered = renderChunk();
      if (!rendered) {
        if (finished) {
          // The final page can be empty (filters with 1–3 results). Never wipe
          // cards that are already on screen.
          if (loaded > 0) {
            hint.textContent = "End of list";
            moreBtn.style.display = "none";
            return;
          }
          count.textContent = useLib ? "0 results" : "0 titles";
          hint.textContent = "";
          moreBtn.style.display = "none";
          grid.innerHTML = `<div class="empty" style="grid-column:1/-1"><h2>No results with these filters</h2><p>Try a different category or node, or clear filters to view the full library.</p><button class="btn btn--ghost btn--sm" id="emptyClear">Clear filters</button></div>`;
          document.getElementById("emptyClear")?.addEventListener("click", () => {
            lib.type = lib.genre = lib.decade = lib.lang = "";
            lib.sort = "popular";
            syncUI();
            reload();
          });
        } else {
          return loadPage();
        }
      }
      if (!finished && !queue.length) {
        const last = grid.lastElementChild;
        if (last && last.getBoundingClientRect().bottom < window.innerHeight + 900) {
          setTimeout(() => { if (!loading && !finished && !queue.length) advance(); }, 80);
        }
      }
    } catch {
      loading = false;
      moreBtn.textContent = "Couldn't load. Try again.";
      moreBtn.disabled = false;
    }
  };

  const advance = () => {
    if (loading) return;
    if (queue.length) return renderChunk();
    if (!finished) return loadPage();
  };

  const reload = async () => {
    loadToken += 1;
    const token = loadToken;
    page = 0;
    loaded = 0;
    queue = [];
    loading = false;
    finished = false;
    seen.clear();
    syncUI();
    const params = new URLSearchParams();
    for (const key of ["type", "genre", "decade", "lang"]) if (lib[key]) params.set(key, lib[key]);
    if (lib.sort !== "popular") params.set("sort", lib.sort);
    try {
      history.replaceState(null, "", `#/browse/${group}${params.toString() ? `?${params}` : ""}`);
    } catch {}
    window.scrollTo({ top: 0, behavior: "smooth" });
    grid.innerHTML = Array.from({ length: 12 }, () => '<div class="sk sk--card" style="width:auto"></div>').join("");
    count.textContent = "…";
    hint.textContent = "";
    moreBtn.style.display = "";
    moreBtn.disabled = true;
    moreBtn.textContent = "Load more";
    await loadPage(token);
    grid.querySelectorAll(".sk").forEach((n) => n.remove());
  };

  const bind = (id, key) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", () => { lib[key] = el.value; reload(); });
  };
  bind("libGenre", "genre");
  bind("libDecade", "decade");
  bind("libLang", "lang");
  bind("libSort", "sort");
  document.querySelectorAll("#libTypes .chip").forEach((btn) => {
    btn.addEventListener("click", () => { lib.type = btn.dataset.type; syncUI(); reload(); });
  });
  clearBtn?.addEventListener("click", () => {
    lib.type = lib.genre = lib.decade = lib.lang = "";
    lib.sort = "popular";
    syncUI();
    reload();
  });
  moreBtn.addEventListener("click", advance);
  await reload();

  if (browseObserver) browseObserver.disconnect();
  const sentinel = document.createElement("div");
  sentinel.style.height = "1px";
  sentinel.setAttribute("aria-hidden", "true");
  grid.after(sentinel);
  browseObserver = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      if (moreBtn.style.display === "none") return;
      if (moreBtn.textContent.includes("Loading")) return;
      advance();
    },
    { rootMargin: "900px 0px" },
  );
  browseObserver.observe(sentinel);
}

/* ---------------------------------------------------------- search */

function peopleRail(people) {
  if (!Array.isArray(people) || !people.length) return "";
  people = people.filter((person, index, list) => list.findIndex((item) =>
    item.id === person.id || (item.name || "").toLowerCase() === (person.name || "").toLowerCase()) === index);
  return `<div class="peopleRail"><span class="peopleRail__label">People</span>${people.map((p) => `
    <a class="personChip" href="#/person/${encodeURIComponent(p.id)}">
      ${p.profile ? `<img src="${esc(p.profile)}" alt="" loading="lazy" />` : `<span class="personChip__ph">${esc((p.name || "?").slice(0, 1))}</span>`}
      <span>${esc(p.name || "")}</span>
    </a>`).join("")}</div>`;
}

async function viewSearch(q, smart = false, params = new URLSearchParams()) {
  const query = (q || "").trim();
  if (searchInput) searchInput.value = query;
  setPageMeta(query ? `Search: ${query}` : "Search", query ? `Search results for ${query} in ABYSS` : "Search the catalog ABYSS");
  const filters = {
    type: params.get("type") || "",
    year: params.get("year") || "",
    genre: params.get("genre") || "",
  };

  const chip = (k, v, label) =>
    `<button class="chip${filters[k] === v ? " is-on" : ""}" data-k="${k}" data-v="${v}" type="button" aria-pressed="${filters[k] === v}">${label}</button>`;

  app.innerHTML = `
    <div class="wrap">
      <header class="pagehead">
        <h1>${smart ? "Smart search" : "Search results"}</h1>
        <p>${query ? `Results for “${esc(query)}”` : "Type a title at the top."}</p>
      </header>
      <div class="filters">
        <div class="filters__row"><span class="filters__label">Type</span>
          ${chip("type", "", "All")}${chip("type", "movie", "Movies")}${chip("type", "series", "Series")}
        </div>
        <div class="filters__row"><span class="filters__label">Year</span>
          ${chip("year", "", "All")}${chip("year", "2026", "2026")}${chip("year", "2025", "2025")}${chip("year", "2020s", "2020s")}${chip("year", "2010s", "2010s")}
        </div>
        <div class="filters__row"><span class="filters__label">Genre</span>
          ${chip("genre", "", "All")}${chip("genre", "action", "Action")}${chip("genre", "drama", "Drama")}${chip("genre", "comedy", "Comedy")}${chip("genre", "horror", "Horror")}${chip("genre", "sci-fi", "Sci-Fi")}
        </div>
      </div>
      <div id="intents"></div>
      <div id="searchBody">${skeletonRail(8)}</div>
    </div>`;

  app.querySelectorAll(".chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.k;
      const value = btn.dataset.v;
      const next = { ...filters, [key]: filters[key] === value ? "" : value };
      location.hash = searchHref(query, smart, next);
    });
  });

  const body = document.getElementById("searchBody");
  if (query.length < 2) {
    body.innerHTML = `<div class="empty"><h2>Type at least 2 characters</h2><p>Try the original or English title.</p></div>`;
    return;
  }

  try {
    const qs = new URLSearchParams({ q: query });
    if (filters.type) qs.set("type", filters.type);
    if (filters.year) qs.set("year", filters.year);
    if (filters.genre) qs.set("genre", filters.genre);

    // Smart mode takes a few seconds; show plain results immediately, then upgrade.
    if (smart) {
      api(`/api/search?${qs}`).then((quick) => {
        if (body.dataset.smartDone) return;
        const quickItems = (quick.items || []).filter(kidSafe);
        if (!quickItems.length) return;
        quickItems.forEach(remember);
        body.innerHTML = `<p class="hint" style="margin-bottom:12px">Early results — Ranked smartly…</p><div class="grid">${quickItems.map(card).join("")}</div>`;
      }).catch(() => {});
    }

    const data = smart
      ? await api(`/api/smart-search?${qs}`)
      : await api(`/api/search?${qs}`);
    body.dataset.smartDone = "1";

    if (smart) document.getElementById("intents").innerHTML = renderIntents(data);

    const items = (data.items || []).filter(kidSafe);
    items.forEach(remember);
    const people = data.people || [];
    const peopleHtml = peopleRail(people);
    if (!items.length) {
      const hasFilters = Boolean(filters.type || filters.year || filters.genre);
      body.innerHTML = `${peopleHtml}
        <div class="empty">
          <h2>${people.length ? "No titles — But we found a person" : `No results for «${esc(query)}»`}</h2>
          <p>${hasFilters ? "Try Clear Filters or another form of the name." : "Try the original or English name, or browse by category."}</p>
          <div class="empty__actions">
            ${hasFilters ? `<button class="btn btn--ghost btn--sm" id="searchReset" type="button">Clear filters</button>` : ""}
            <a class="btn btn--ghost btn--sm" href="#/browse/world">Browse global</a>
            <a class="btn btn--ghost btn--sm" href="#/browse/anime">Explore anime</a>
          </div>
        </div>`;
      document.getElementById("searchReset")?.addEventListener("click", () => {
        location.hash = searchHref(query, smart, {});
      });
      return;
    }
    const countText = `${items.length} ${items.length === 1 ? "result" : "results"}${items.length >= 80 ? " · Top results" : ""}${people.length ? ` · ${people.length} ${people.length === 1 ? "person" : "people"}` : ""}`;
    body.innerHTML = `${peopleHtml}<p class="hint" style="margin-bottom:12px">${countText}</p><div class="grid">${items.map(card).join("")}</div>`;
  } catch {
    body.innerHTML = `<div class="empty"><h2>Search failed</h2><p>Check the connection and try again.</p><button class="btn btn--ghost btn--sm" id="searchRetry" type="button" style="margin-top:12px">Try again</button></div>`;
    document.getElementById("searchRetry")?.addEventListener("click", () => route());
  }
}

function searchHref(q, smart, filters) {
  const p = new URLSearchParams({ q });
  if (smart) p.set("smart", "1");
  for (const k of ["type", "year", "genre"]) if (filters[k]) p.set(k, filters[k]);
  return `#/search?${p.toString()}`;
}

function renderIntents(data) {
  const p = data.parsed || {};
  const chips = [];
  if (p.type && p.type !== "any") chips.push(["Genre", p.type]);
  if (p.language) chips.push(["Language", p.language]);
  (p.genres || []).forEach((g) => chips.push(["Genre", g]));
  if (p.yearFrom) chips.push(["after", String(p.yearFrom)]);
  if (p.yearTo && p.yearTo !== p.yearFrom) chips.push(["before", String(p.yearTo)]);
  (p.keywords || []).forEach((k) => chips.push(["Word", k]));
  const engine = data.engine === "nvidia" ? "NVIDIA NIM" : "Local engine";
  return `
    <div class="intents">
      ${chips.map(([k, v]) => `<span class="intent">${esc(k)}: <b>${esc(v)}</b></span>`).join("")}
      ${data.relaxed ? '<span class="intent">Widen search</span>' : ""}
      <span class="engine">· ${esc(engine)}</span>
    </div>`;
}

/* ---------------------------------------------------------- title */

async function viewTitle(id) {
  let item = unstash(id);
  if (!item || !item.description || !item.genres?.length) {
    try {
      const d = await api(`/api/item?id=${encodeURIComponent(id)}`);
      if (d?.item) {
        item = { ...(item || {}), ...d.item };
        remember(item);
      }
    } catch {}
  }
  if (!item) {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Title not found</h2><p>Open it from Browse so we can load its details.</p><a class="btn" href="#/browse/movie" style="margin-top:18px">Browse</a></div></div>`;
    return;
  }
  if (!kidSafe(item)) {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Not available in the kids profile</h2><p>This title isn't available in the kids profile.</p><a class="btn" href="#/browse/movie" style="margin-top:18px">Back</a></div></div>`;
    return;
  }

  setPageMeta(item.name, item.description || `${item.name} on ABYSS`);
  const isSeries = item.type === "series";
  const isAnime = item.group === "anime";
  const rate = num(item.rating);
  const bg = cdnImg(hi(item.background || posterOf(item), "large"), 1280, 75).replace(/'/g, "%27");
  app.innerHTML = `
    <article class="detail">
      <div class="detail__bg" style="--img:url('${esc(bg || item.background || "")}')"></div>
      <div class="wrap">
        <div class="detail__in">
          <div class="detail__poster">
            <img src="${esc(cdnImg(hi(posterOf(item), "large"), 500, 75))}" alt="${esc(displayName(item.name))}" width="500" height="750" fetchpriority="high" />
          </div>
          <div>
            <h1>${esc(displayName(item.name))}</h1>
            <div class="detail__meta">
              ${item.year ? `<span>${esc(item.year)}</span>` : ""}
              ${rate ? `<span class="pill">★ ${rate.toFixed(1)}</span>` : ""}
              <span class="pill">${isAnime ? "Anime" : isSeries ? "Series" : "Movie"}</span>
              ${item.group === "world" ? '<span class="pill">Global</span>' : ""}
              ${englishGenres(item.genres).slice(0, 4).map((g) => `<span class="pill">${esc(g)}</span>`).join("")}
            </div>
            <p class="detail__desc" dir="auto">${esc(item.description || "There is no description available for this title.")}</p>
            <button class="linkbtn" id="sumBtn" hidden>Quick summary ✨</button>
            <div class="ai-summary" id="aiSummary" hidden></div>
            <div class="crewline" id="crewline"></div>
            <div class="detail__actions">
              <button class="btn" id="watchBtn">Watch now</button>
              <button class="btn btn--ghost" id="partyBtn">Watch party</button>
              <button class="btn btn--ghost" id="listBtn" aria-pressed="false">Add to list</button>
              <button class="btn btn--ghost" id="trailerBtn" hidden>Trailer</button>
              <button class="btn btn--ghost" id="shareBtn">Share</button>
            </div>
          </div>
        </div>

        ${isSeries ? `
        <section class="episodes" id="episodesSection">
          <div class="sect__head">
            <h2 class="sect__title">Episodes <span class="sect__note">Seasons</span></h2>
            <select id="seasonSel" class="region" aria-label="Season"></select>
          </div>
          <div class="epgrid" id="epGrid"></div>
        </section>` : ""}

        <section class="sect" id="collectionSection" hidden>
          <div class="sect__head">
            <h2 class="sect__title" id="collectionTitle">Series</h2>
          </div>
          <div class="rail" id="collectionRail"></div>
        </section>

        <section class="sect" id="castSection" hidden>
          <div class="sect__head">
            <h2 class="sect__title">Cast & characters <span class="sect__note" id="castSource"></span></h2>
            <span class="sect__more" id="castCount"></span>
          </div>
          <div class="cast" id="castRail"></div>
        </section>

        <section class="sect sect--tight" id="watchSection" hidden>
          <div class="sect__head">
            <h2 class="sect__title">Where to watch <span class="sect__note">Available on</span></h2>
            <select id="regionSel" class="region" aria-label="Country"></select>
          </div>
          <div class="providers" id="providers"></div>
        </section>

        <section class="sect" id="similarSection" hidden>
          <div class="sect__head">
            <h2 class="sect__title">More like this <span class="sect__note">Suggestions</span></h2>
          </div>
          <div class="rail" id="similarRail"></div>
        </section>
      </div>
    </article>`;

  const go = (s, e, party = false) => {
    const p = new URLSearchParams({ type: item.type });
    if (isSeries) { p.set("s", s); p.set("e", e); }
    if (party) return startParty(item, s, e);
    location.hash = `#/watch/${encodeURIComponent(item.id)}?${p}`;
  };

  document.getElementById("watchBtn").addEventListener("click", () => go(1, 1));
  const watchBtnEl = document.getElementById("watchBtn");
  const warm = () => prefetchStream(item.id, item.type || "movie", 1, 1, item.name, item.group === "anime" || item.type === "anime");
  watchBtnEl.addEventListener("pointerenter", warm, { once: true });
  watchBtnEl.addEventListener("pointerdown", warm, { once: true });
  // If the visitor stays on the page, resolve in the background so the click is instant.
  setTimeout(() => { if (!document.hidden) warm(); }, 2500);
  document.getElementById("partyBtn").addEventListener("click", () => {
    const sel = document.getElementById("seasonSel");
    const s = sel ? Number(sel.value) || 1 : 1;
    go(s, 1, true);
  });

  if (isSeries) initEpisodes(item);
  else initCollection(item);

  loadCast(item, isSeries);
  initExtras(item, isSeries);
}

async function initEpisodes(item) {
  const sel = document.getElementById("seasonSel");
  const grid = document.getElementById("epGrid");
  if (!sel || !grid) return;

  const load = async (season) => {
    grid.innerHTML = `<div class="sk" style="height:96px;border-radius:12px"></div>`;
    try {
      const d = await api(`/api/season?id=${encodeURIComponent(item.id)}&season=${season}`);
      const episodes = d.episodes || [];

      if (!sel.options.length) {
        const total = Math.max(1, Number(d.seasons) || 1);
        sel.innerHTML = Array.from({ length: total }, (_, i) => `<option value="${i + 1}">Season ${i + 1}</option>`).join("");
        sel.value = String(season);
      }

      const saved = progressFor(item.id);
      const watched = saved && Number(saved.season) === Number(season) ? Number(saved.episode) : 0;

      grid.innerHTML = episodes.length
        ? episodes.map((ep) => `
          <button class="epcard${ep.number === watched ? " is-seen" : ""}" data-s="${season}" data-e="${ep.number}" type="button">
            <span class="epcard__still">
              ${ep.still ? `<img src="${esc(cdnImg(ep.still, 300, 65))}" alt="" loading="lazy" />` : ""}
              <b>${ep.number}</b>
            </span>
            <span class="epcard__body">
              <b>${esc(ep.name || `Episode ${ep.number}`)}</b>
              <small>${esc(ep.air || "")}${ep.runtime ? ` · ${ep.runtime}D` : ""}</small>
            </span>
          </button>`).join("")
        : `<p class="hint">No episodes available for this season.</p>`;
    } catch {
      grid.innerHTML = `<p class="hint">Unable to load episodes.</p>`;
    }
  };

  sel.addEventListener("change", () => load(Number(sel.value)));
  grid.addEventListener("click", (e) => {
    const btn = e.target.closest(".epcard");
    if (!btn) return;
    location.hash = `#/watch/${encodeURIComponent(item.id)}?type=series&s=${btn.dataset.s}&e=${btn.dataset.e}`;
  });

  await load(1);
}

async function initCollection(item) {
  if (!item || item.type === "series" || !/^\d+$/.test(String(item.id))) return;
  try {
    const d = await api(`/api/collection?id=${encodeURIComponent(item.id)}&type=movie`);
    const parts = (d.items || []).filter((x) => String(x.id) !== String(item.id));
    if (!parts.length) return;

    const sec = document.getElementById("collectionSection");
    const title = document.getElementById("collectionTitle");
    const rail = document.getElementById("collectionRail");
    if (!sec || !rail) return;

    if (title && d.name) title.innerHTML = `Series <span class="sect__note">${esc(d.name)}</span>`;
    rail.innerHTML = parts.map((x) => card(x)).join("");
    sec.hidden = false;
    parts.forEach(remember);
  } catch {}
}

async function initExtras(item, isSeries) {
  const listBtn = document.getElementById("listBtn");
  if (listBtn) {
    const apply = () => {
      const on = inList(item.id);
      listBtn.textContent = on ? "In my list ✓" : "Add to list";
      listBtn.setAttribute("aria-pressed", String(on));
    };
    apply();
    listBtn.addEventListener("click", () => {
      const on = toggleList(item);
      apply();
      toast(on ? "Added to your list" : "Removed from your list");
    });
  }

  const sumBtn = document.getElementById("sumBtn");
  if (sumBtn && (item.description || "").length > 180) {
    sumBtn.hidden = false;
    sumBtn.addEventListener("click", async () => {
      sumBtn.remove();

      const box = document.getElementById("aiSummary");
      const show = (text) => {
        if (!box || !text) return;
        box.hidden = false;
        box.textContent = text;
      };

      // Instant extractive summary, no network.
      const clean = String(item.description || "").replace(/\s+/g, " ").trim();
      const local = clean.split(/(?<=[.!??])\s+/).filter(Boolean).slice(0, 2).join(" ").slice(0, 320);
      show(local);

      let ai = "";
      try {
        const LM = window.LanguageModel || window.ai?.languageModel;
        if (LM?.availability) {
          const availability = await LM.availability();
          if (availability === "available") {
            const withTimeout = (promise, ms) =>
              Promise.race([
                promise,
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
              ]);
            const session = await withTimeout(
              LM.create({ initialPrompts: [{ role: "system", content: "Summarize it in two short sentences." }] }),
              4000,
            );
            ai = String(await withTimeout(session.prompt(item.description), 8000)).trim();
          }
        }
      } catch {}

      if (ai) return show(ai);

      try {
        const d = await api("/api/summarize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: item.description }),
          signal: AbortSignal.timeout(10000),
        });
        if (d.summary && d.source === "nvidia") show(d.summary);
      } catch {}
    });
  }

  document.getElementById("shareBtn")?.addEventListener("click", async () => {
    const url = location.href;
    try {
      if (navigator.share) await navigator.share({ title: item.name, url });
      else {
        await navigator.clipboard.writeText(url);
        toast("Link copied");
      }
    } catch {
      try {
        legacyCopy(url);
        toast("Link copied");
      } catch {
        toast("Couldn't copy the link");
      }
    }
  });

  api(`/api/videos?id=${encodeURIComponent(item.id)}&type=${encodeURIComponent(item.type)}`)
    .then((d) => {
      if (!d?.key) return;
      const btn = document.getElementById("trailerBtn");
      if (!btn) return;
      btn.hidden = false;
      btn.addEventListener("click", () => openTrailer(d.key, item.name));
    })
    .catch(() => {});

  const sel = document.getElementById("regionSel");
  if (sel) {
    const regions = [["EG", "Egypt"], ["SA", "Saudi Arabia"], ["AE", "UAE"], ["US", "USA"], ["GB", "UK"]];
    sel.innerHTML = regions.map(([c, n]) => `<option value="${c}">${n}</option>`).join("");
    const saved = localStorage.getItem("abyss:region") || "EG";
    if (regions.some(([c]) => c === saved)) sel.value = saved;

    const load = async () => {
      const region = sel.value;
      try { localStorage.setItem("abyss:region", region); } catch {}
      try {
        const d = await api(`/api/watch?id=${encodeURIComponent(item.id)}&type=${encodeURIComponent(item.type)}&region=${region}`);
        renderWatch(d);
      } catch {}
    };
    sel.addEventListener("change", load);
    load();
  }

  api(`/api/similar?id=${encodeURIComponent(item.id)}&type=${encodeURIComponent(item.type)}`)
    .then((d) => {
      const items = (d.items || []).filter((x) => x.id !== item.id && kidSafe(x));
      if (!items.length) return;
      items.forEach(remember);
      const sec = document.getElementById("similarSection");
      if (!sec) return;
      sec.hidden = false;
      document.getElementById("similarRail").innerHTML = items.map(card).join("");
    })
    .catch(() => {});
}

function renderWatch(d) {
  const box = document.getElementById("providers");
  const sec = document.getElementById("watchSection");
  if (!box || !sec) return;

  const row = (label, list) => {
    if (!Array.isArray(list) || !list.length) return "";
    return `<div class="provrow"><span class="provrow__label">${label}</span>
      ${list.map((p) => `<span class="prov" title="${esc(p.name)}">${p.logo ? `<img src="${esc(p.logo)}" alt="${esc(p.name)}" loading="lazy" />` : esc(p.name)}</span>`).join("")}
    </div>`;
  };

  const html =
    row("Subscription", d.flatrate) + row("Rent", d.rent) + row("Buy", d.buy) + row("Free", d.free);

  if (!html) { sec.hidden = true; return; }
  sec.hidden = false;
  box.innerHTML = html + (d.link
    ? `<a class="sect__more" href="${esc(d.link)}" target="_blank" rel="noopener">Details on JustWatch ←</a>`
    : "");
}

function wireDialog(el) {
  const prev = document.activeElement;
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  const focusables = () =>
    [...el.querySelectorAll('button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')]
      .filter((x) => x.offsetParent !== null);
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "Tab") return;
    const list = focusables();
    if (!list.length) return;
    const i = list.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) {
      e.preventDefault();
      list[list.length - 1].focus();
    } else if (!e.shiftKey && i === list.length - 1) {
      e.preventDefault();
      list[0].focus();
    }
  };
  const close = () => {
    document.removeEventListener("keydown", onKey);
    document.body.style.overflow = prevOverflow;
    el.remove();
    prev?.focus?.();
  };
  document.addEventListener("keydown", onKey);
  setTimeout(() => focusables()[0]?.focus(), 0);
  return close;
}

function openTrailer(key, title) {
  const el = document.createElement("div");
  el.className = "modal";
  el.innerHTML = `
    <div class="modal__box" role="dialog" aria-modal="true" aria-label="${esc(title || "Trailer")}">
      <button class="modal__close" aria-label="Close">✕</button>
      <iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(key)}?autoplay=1&rel=0"
        title="${esc(title || "")}" allow="autoplay; fullscreen; encrypted-media" allowfullscreen></iframe>
    </div>`;
  let close = () => el.remove();
  close = wireDialog(el);
  el.addEventListener("click", (e) => { if (e.target === el) close(); });
  el.querySelector(".modal__close").addEventListener("click", close);
  document.addEventListener("keydown", function onKey(e) {
    if (e.key === "Escape") { close(); document.removeEventListener("keydown", onKey); }
  });
  document.body.appendChild(el);
}

async function loadCast(item, isSeries) {
  try {
    const mal = String(item.id).startsWith("mal:") ? String(item.id).slice(4) : "";
    const metaType = item.group === "anime" ? "anime" : item.type;
    const url = `/api/meta?id=${encodeURIComponent(item.id)}&type=${encodeURIComponent(metaType)}` +
      `&name=${encodeURIComponent(item.name)}&mal=${encodeURIComponent(mal)}`;
    const data = await api(url);
    const meta = data.meta;
    if (!meta) return;

    const cast = (meta.cast || []).filter((c) => c.name);
    if (!cast.length) return;

    const section = document.getElementById("castSection");
    const rail = document.getElementById("castRail");
    if (!section || !rail) return;

    section.hidden = false;
    document.getElementById("castSource").textContent = meta.source || "";
    document.getElementById("castCount").textContent = `${cast.length} Name`;

    if (meta.keyPeople?.length) {
      document.getElementById("crewline").innerHTML =
        `<b>${isSeries ? "Director/Production" : "Director"}:</b> ${esc(meta.keyPeople.join(", "))}`;
    }

    rail.innerHTML = cast.map(castCard).join("");
  } catch {}
}

function castCard(c) {
  const initial = esc((c.name || "?").trim().charAt(0));
  const img = c.photo
    ? `<img class="castcard__ph" src="${esc(cdnImg(c.photo, 120, 70))}" alt="${esc(c.name)}" loading="lazy" />`
    : "";
  const inner = `
      <div class="castcard__ph-wrap">
        <div class="castcard__ph is-empty">${initial}</div>
        ${img}
      </div>
      <p class="castcard__name">${esc(c.name)}</p>
      <p class="castcard__role">${esc(c.character || "")}</p>`;
  return c.id
    ? `<a class="castcard" href="#/person/${encodeURIComponent(c.id)}">${inner}</a>`
    : `<div class="castcard">${inner}</div>`;
}

/* ---------------------------------------------------------- watch */

let hls = null;
let introInterval = null;
let creditsInterval = null;

function ensureHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (window.__hlsPromise) return window.__hlsPromise;
  window.__hlsPromise = new Promise((resolve) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/hls.js@1.7.4/dist/hls.min.js";
    s.defer = true;
    s.onload = () => resolve(window.Hls || null);
    s.onerror = () => resolve(null);
    document.head.appendChild(s);
  });
  return window.__hlsPromise;
}

async function viewWatch(id, params) {
  const hlsReady = ensureHls();
  let item = unstash(id);
  if (!item) {
    try {
      const wantType = params.get("type") || "";
      const d = await api(`/api/item?id=${encodeURIComponent(id)}${wantType ? `&type=${encodeURIComponent(wantType)}` : ""}`);
      item = d.item;
      remember(item);
    } catch {}
  }
  if (!item) {
    const saved = progressFor(id);
    if (saved?.name && saved.name !== id) {
      item = { id, name: saved.name, poster: saved.poster, type: saved.type, group: saved.type === "series" ? "series" : "movie" };
    }
  }
  if (item && !kidSafe(item)) {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Not available in the kids profile</h2><p>This title isn't available in the kids profile.</p><a class="btn" href="#/browse/movie" style="margin-top:18px">Back</a></div></div>`;
    return;
  }
  if (!item && !/^(\d+|tt\d+|mal:\d+|anilist:\d+|[a-z][a-z0-9-]*_)/i.test(String(id))) {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Title not found</h2><p>Check the link or start from Browse.</p><a class="btn" href="#/browse/movie" style="margin-top:18px">Browse</a></div></div>`;
    return;
  }
  const type = params.get("type") || item?.type || "movie";
  const isSeries = type === "series";
  const sNum = Number.parseInt(params.get("s") || "", 10);
  const eNum = Number.parseInt(params.get("e") || "", 10);
  const season = isSeries ? (Number.isFinite(sNum) ? sNum : 1) : null;
  const episode = isSeries ? (Number.isFinite(eNum) ? eNum : 1) : null;
  const title = item?.name || id;
  setPageMeta(`Watch ${title}`, `Watch ${title} on ABYSS — Direct sources and Arabic translation.`);
  const isAnime = item?.group === "anime" || type === "anime" || params.get("anime") === "1";
  const nextHref = isSeries
    ? `#/watch/${encodeURIComponent(id)}?type=series&s=${season}&e=${episode + 1}`
    : "";

  const autonext = localStorage.getItem("abyss:autonext") !== "0";
  window.__abyss = { id, type, season, episode, name: title, poster: item?.poster || "", next: nextHref };

  // Warm the subtitle lookup in parallel with stream resolution.
  api(`/api/subs?id=${encodeURIComponent(id)}&type=${encodeURIComponent(type)}&s=${encodeURIComponent(season || 1)}&e=${encodeURIComponent(episode || 1)}&lang=ar`).catch(() => {});

  app.innerHTML = `
    <div class="wrap watch">
      <div class="watch__grid">
        <div>
          <div class="player" id="player" style="background-image:url('${esc(posterSrc(item || {}) || "")}');background-size:cover;background-position:center">
            <div class="player__empty" id="playerState">
              <div class="spinner"></div>
              <strong>Trying sources…</strong>
              <span>The first working link starts immediately, and the rest arrive sequentially.</span>
            </div>
          </div>
          <div class="watch__title">
            <h1>${esc(title)}</h1>
            <p>${season && episode ? `Season ${esc(season)} · Episode ${esc(episode)}` : type === "movie" ? "Movie" : ""}</p>
            <div class="watch__row">
              <button class="btn btn--ghost btn--sm" id="partyBtn">Watch party</button>
              ${nextHref ? `<a class="btn btn--ghost btn--sm" id="nextEpBtn" href="${nextHref}">Next episode</a>
              <button class="btn btn--ghost btn--sm" id="autoNextBtn" aria-pressed="${autonext}">Up next</button>` : ""}
              <button class="btn btn--ghost btn--sm" id="pipBtn">Picture in picture</button>
              <button class="btn btn--ghost btn--sm" id="skipIntroBtn" hidden>Skip intro</button>
              <button class="btn btn--ghost btn--sm" id="skipCreditsBtn" hidden>Skip outro</button>
              <select id="audioSel" class="region" hidden aria-label="Audio"></select>
              <select id="subSel" class="region" hidden aria-label="Subtitles"></select>
              <select id="videoSel" class="region" hidden aria-label="Quality"></select>
              <select id="speedSel" class="region" aria-label="Playback speed">
                <option value="0.75">0.75×</option>
                <option value="1">1×</option>
                <option value="1.25">1.25×</option>
                <option value="1.5">1.5×</option>
                <option value="2">2×</option>
              </select>
              <a class="btn btn--ghost btn--sm" id="downloadBtn" hidden>Download</a>
              <span class="engine" id="subBadge"></span>
            </div>
          </div>
        </div>

        <aside class="watch__side">
          <h2>Sources</h2>
          <p class="hint" id="srcHint">Connecting…</p>
          <div class="sources" id="sources"></div>
        </aside>
      </div>
    </div>`;

  document.getElementById("partyBtn").addEventListener("click", () => {
    startParty(item || { id, name: title, type }, season, episode);
  });
  document.getElementById("pipBtn").addEventListener("click", () => {
    const v = document.getElementById("video");
    if (v) togglePip(v);
  });
  const autoBtn = document.getElementById("autoNextBtn");
  if (autoBtn) {
    autoBtn.addEventListener("click", () => {
      const on = autoBtn.getAttribute("aria-pressed") !== "true";
      autoBtn.setAttribute("aria-pressed", String(on));
      localStorage.setItem("abyss:autonext", on ? "1" : "0");
      toast(on ? "Autoplay on" : "Autoplay off");
    });
  }

  const hint = document.getElementById("srcHint");
  const box = document.getElementById("sources");
  let streams = [];
  let embeds = [];
  let started = false;

  const qualityKey = `abyss:q:${id}`;
  const keyOf = (s) => `${s.provider}|${s.quality}|${s.type}`;
  const remembered = localStorage.getItem(qualityKey);

  const PNAME = { egydead: "EgyDead", egybest: "EgyBest", anicli: "ani-cli Arabic", flixmomo: "FlixMomo", cimacloud: "CimaCloud", krtoon: "Classic Cartoons", cinemana: "Cinemana" };
  const PRANK = { akwam: 0, aflaam: 1, flixmomo: 2 };
  let list = [];
  let autoEmbed = false;
  let userPicked = false;

  const render = (autoplay = false, allowEmbed = false) => {
    if (!hint || !box) return;

    // Sort by quality, then by the Arabic-first provider order, then collapse
    // identical provider/quality/type rows (Akwam alone returns 9 files).
    streams.sort((a, b) =>
      Number(b.quality) - Number(a.quality) ||
      (PRANK[a.provider] ?? 9) - (PRANK[b.provider] ?? 9),
    );
    list = [];
    const seenKey = new Set();
    for (const s of streams) {
      const k = keyOf(s);
      if (seenKey.has(k)) continue;
      seenKey.add(k);
      list.push(s);
    }

    const groups = [];
    if (list.length) {
      groups.push({
        title: "Direct links",
        items: list.map((s, i) => ({
          kind: "direct", i,
          label: `${s.quality}p · ${String(s.type).toUpperCase()}`,
          sub: PNAME[s.provider] || s.provider,
          subs: (s.subtitles || []).length > 0,
          best: i === 0,
        })),
      });
    }
    if (embeds.length) {
      groups.push({
        title: "Alternative players",
        items: embeds.map((e, i) => ({ kind: "embed", i, label: e.name, sub: "iframe", subs: false })),
      });
    }

    if (!groups.length) return;

    hint.textContent = embeds.length
      ? `${list.length} ${list.length === 1 ? "direct link" : "direct links"} · ${embeds.length} in alternative players`
      : `${list.length} ${list.length === 1 ? "direct link" : "direct links"}`;

    // Preserve the current selection across progressive re-renders.
    const pressed = box.querySelector('.source[aria-pressed="true"]');
    const keep = pressed ? `${pressed.dataset.kind}:${pressed.dataset.i}` : null;

    box.innerHTML = groups.map((g) => `
      <div class="srcgroup">
        <h3>${esc(g.title)}</h3>
        ${g.items.map((it) => `
          <button class="source" data-kind="${it.kind}" data-i="${it.i}" aria-pressed="false">
            <span class="source__main">
              <span class="source__q">${esc(it.label)}</span>
              <span class="source__p">${esc(it.sub)}</span>
            </span>
            ${it.best ? '<span class="source__best">Best quality</span>' : ""}
            ${it.subs ? '<span class="source__lang">Subtitled</span>' : ""}
          </button>`).join("")}
      </div>`).join("");

    const activate = (btn, fromUser = true) => {
      box.querySelectorAll(".source").forEach((b) => b.setAttribute("aria-pressed", "false"));
      btn.setAttribute("aria-pressed", "true");
      const i = Number(btn.dataset.i);
      if (fromUser) userPicked = true;
      if (btn.dataset.kind === "embed") {
        autoEmbed = !fromUser;
        playEmbed(embeds[i]);
      } else {
        autoEmbed = false;
        play(list[i]);
        try { localStorage.setItem(qualityKey, keyOf(list[i])); } catch {}
      }
      started = true;
      if (fromUser) btn.scrollIntoView({ block: "nearest" });
    };

    box.querySelectorAll(".source").forEach((btn) => {
      btn.addEventListener("click", () => activate(btn));
    });

    // If an embed was started automatically by the 9 s rescue, upgrade to a
    // direct stream as soon as one arrives (unless the user picked the embed).
    const currentBtn = box.querySelector('.source[aria-pressed="true"]');
    if (currentBtn?.dataset.kind === "embed" && autoEmbed && !userPicked && list.length) {
      const memIdx = list.findIndex((s) => keyOf(s) === remembered);
      const directBtn = box.querySelector(`.source[data-kind="direct"][data-i="${memIdx >= 0 ? memIdx : 0}"]`);
      if (directBtn && !stalled.has(directBtn.dataset.i)) {
        activate(directBtn, false);
        return;
      }
    }

    if (keep) {
      const same = box.querySelector(`.source[data-kind="${keep.split(":")[0]}"][data-i="${keep.split(":")[1]}"]`);
      if (same) { same.setAttribute("aria-pressed", "true"); return; }
    }

    if (autoplay && !started) {
      if (list.length) {
        const memIdx = list.findIndex((s) => keyOf(s) === remembered);
        const idx = memIdx >= 0 ? memIdx : 0;
        const btn = box.querySelector(`.source[data-kind="direct"][data-i="${idx}"]`);
        if (btn) activate(btn, false);
      } else if (allowEmbed) {
        const btn = box.querySelector('.source[data-kind="embed"]');
        if (btn) activate(btn, false);
      }
    }
  };

  await hlsReady;
  const qs = new URLSearchParams({ id, type, s: season || 1, e: episode || 1, name: title });
  if (isAnime) qs.set("anime", "1");

  // Auto-failover when the chosen source stalls.
  const stalled = new Set();
  document.getElementById("player")?.addEventListener("abyss:stall", () => {
    const buttons = [...box.querySelectorAll('.source[data-kind="direct"]')];
    const next = buttons.find((b) => b.getAttribute("aria-pressed") !== "true" && !stalled.has(b.dataset.i));
    if (!next) {
      // Every direct source failed — fall back to the first working embed.
      const emb = box.querySelector('.source[data-kind="embed"]');
      if (emb && !stalled.has("embed")) {
        stalled.add("embed");
        toast("Direct sources aren't responding — Opening an alternative player");
        emb.click();
      }
      return;
    }
    stalled.add(next.dataset.i);
    toast("Source is slow — Trying another source…");
    next.click();
  });

  api(`/api/embeds?id=${encodeURIComponent(id)}&type=${encodeURIComponent(type)}&s=${encodeURIComponent(season || 1)}&e=${encodeURIComponent(episode || 1)}`)
    .then((d) => {
      embeds = d.embeds || [];
      if (embeds.length) render(false);
    })
    .catch(() => {});

  // Progressive resolution: play the first working stream instead of waiting for all.
  const es = new EventSource(`/api/resolve/stream?${qs}`);

  // If the SSE stays silent (all providers slow), ask the blocking endpoint once.
  const rescue = setTimeout(() => {
    if (started || streams.length) return;
    api("/api/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, type, season: season ? Number(season) : null, episode: episode ? Number(episode) : null, name: title, anime: isAnime }),
    })
      .then((r) => {
        const seen = new Set(streams.map((s) => s.url));
        for (const s of r.streams || []) if (!seen.has(s.url)) { seen.add(s.url); streams.push(s); }
        render(!started, false);
      })
      .catch(() => {});
  }, 9000);
  es.addEventListener("start", (ev) => {
    try { hint.textContent = `Trying ${JSON.parse(ev.data).total} source…`; } catch {}
  });
  es.addEventListener("streams", (ev) => {
    try {
      const batch = JSON.parse(ev.data).streams || [];
      const seen = new Set(streams.map((s) => s.url));
      for (const s of batch) if (!seen.has(s.url)) { seen.add(s.url); streams.push(s); }
      if (streams.length) clearTimeout(rescue);
      render(!started);
    } catch {}
  });
  es.addEventListener("done", () => {
    clearTimeout(rescue);
    es.close();
    if (!streams.length) {
      const p = document.getElementById("player");
      const seriesView = type === "series" || type === "anime";
      if (p) {
        p.innerHTML = seriesView
          ? `<div class="player__empty"><strong>Episode not available</strong><span>This episode isn't on EgyDead or EgyBest. Try another season or episode.</span></div>`
          : `<div class="player__empty"><strong>Film not available</strong><span>This film isn't on EgyDead or EgyBest yet.</span></div>`;
      }
      hint.textContent = seriesView
        ? "No stream for this episode — try another season or episode."
        : "No stream for this film on EgyDead/EgyBest.";
      return;
    }
    render(!started, !started);
  });
  es.onerror = () => {
    es.close();
    if (started) return;
    api("/api/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id, type,
        season: season ? Number(season) : null,
        episode: episode ? Number(episode) : null,
      }),
    })
      .then((r) => {
        const seen = new Set(streams.map((s) => s.url));
        for (const s of r.streams || []) if (!seen.has(s.url)) { seen.add(s.url); streams.push(s); }
        render(!started, !started);
      })
      .catch(() => {});
  };
}

let wakeLock = null;

async function acquireWakeLock() {
  try {
    if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
  } catch {}
}

function releaseWakeLock() {
  try { wakeLock?.release(); } catch {}
  wakeLock = null;
}

document.addEventListener("visibilitychange", () => {
  const v = document.getElementById("video");
  if (!v) return;
  if (document.hidden) releaseWakeLock();
  else if (!v.paused) acquireWakeLock();
});

/* Lock-screen / media-key controls + OS artwork. */
function setupMediaSession(video) {
  if (!("mediaSession" in navigator)) return;
  const ctx = window.__abyss || {};

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: ctx.name || "ABYSS",
      artist: ctx.type === "series" ? `S${ctx.season || 1} · E${ctx.episode || 1}` : "ABYSS",
      album: "ABYSS",
      artwork: ctx.poster
        ? [{ src: cdnImg(ctx.poster, 512, 75), sizes: "512x512", type: "image/webp" }]
        : [],
    });
  } catch {}

  const set = (action, handler) => {
    try { navigator.mediaSession.setActionHandler(action, handler); } catch {}
  };

  set("play", () => video.play().catch(() => {}));
  set("pause", () => video.pause());
  set("seekbackward", (d) => { video.currentTime = Math.max(0, video.currentTime - (d?.seekOffset || 10)); });
  set("seekforward", (d) => { video.currentTime = Math.min(video.duration || 1e9, video.currentTime + (d?.seekOffset || 10)); });
  set("seekto", (d) => { if (d?.seekTime != null) video.currentTime = d.seekTime; });
  set("enterpictureinpicture", () => togglePip(video));
  set("nexttrack", ctx.next ? () => { location.hash = ctx.next; } : null);

  const sync = () => {
    try { navigator.mediaSession.playbackState = video.paused ? "paused" : "playing"; } catch {}
  };
  video.addEventListener("play", sync);
  video.addEventListener("pause", sync);

  if ("setPositionState" in navigator.mediaSession) {
    video.addEventListener("timeupdate", () => {
      if (!video.duration) return;
      try {
        navigator.mediaSession.setPositionState({
          duration: video.duration,
          position: Math.min(video.currentTime, video.duration),
          playbackRate: video.playbackRate || 1,
        });
      } catch {}
    });
  }

  video.addEventListener("play", acquireWakeLock);
  video.addEventListener("pause", releaseWakeLock);
  video.addEventListener("ended", releaseWakeLock);
}

function play(stream) {
  const player = document.getElementById("player");
  const ref = stream.headers?.Referer || stream.headers?.referer || "";
  const url = `/api/stream?u=${encodeURIComponent(stream.url)}&r=${encodeURIComponent(ref)}`;
  // Warm the origin before the media element asks for bytes.
  try {
    const origin = new URL(stream.url).origin;
    if (!document.querySelector(`link[rel="preconnect"][href="${origin}"]`)) {
      const link = document.createElement("link");
      link.rel = "preconnect";
      link.href = origin;
      link.crossOrigin = "anonymous";
      document.head.appendChild(link);
    }
  } catch {}

  const isHls = /\.m3u8(\?|$)/i.test(stream.url) || stream.type === "hls";

  // Preload the master playlist so the player finds it already in cache.
  if (isHls) {
    try {
      const link = document.createElement("link");
      link.rel = "preload";
      link.as = "fetch";
      link.crossOrigin = "anonymous";
      link.href = url;
      document.head.appendChild(link);
    } catch {}
  }

  player.innerHTML = `<video id="video" controls playsinline preload="auto" autoplay></video>`;
  const video = document.getElementById("video");

  for (const sub of stream.subtitles || []) {
    const track = document.createElement("track");
    track.kind = "subtitles";
    track.label = sub.label || "Arabic";
    track.srclang = (sub.lang || "ar").slice(0, 2);
    track.src = `/api/stream?u=${encodeURIComponent(sub.url)}`;
    video.appendChild(track);
  }

  if (hls) { try { hls.destroy(); } catch {} hls = null; }
  introInterval = null;

  const dlBtn = document.getElementById("downloadBtn");
  if (dlBtn) {
    const isMp4 = /\.mp4(\?|$)/i.test(stream.url) || stream.type === "mp4";
    if (isMp4) {
      dlBtn.hidden = false;
      dlBtn.href = `${url}&dl=1`;
      dlBtn.setAttribute("download", "");
    } else {
      dlBtn.hidden = true;
    }
  }

  if (isHls && window.Hls && window.Hls.isSupported()) {
    // Prime ABR with the bandwidth measured in the last session.
    let estimate = 0;
    try { estimate = Number(localStorage.getItem("abyss:bw")) || 0; } catch {}

    hls = new window.Hls({
      enableWorker: true,
      lowLatencyMode: false,
      capLevelToPlayerSize: true,
      subtitleDisplay: false,
      startLevel: estimate ? -1 : 0,
      testBandwidth: !estimate,
      abrEwmaDefaultEstimate: estimate || 800000,
      startFragPrefetch: true,
      maxStarvationDelay: 4,
      maxLoadingDelay: 4,
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      backBufferLength: 90,
      manifestLoadingTimeOut: 15000,
      fragLoadingTimeOut: 45000,
      fragLoadingMaxRetry: 4,
      appendTimeout: 30000,
      handleMpegTsVideoIntegrityErrors: "skip",
    });

    let lastBw = 0;
    const saveBw = () => {
      if (Date.now() - lastBw < 10000) return;
      lastBw = Date.now();
      try { localStorage.setItem("abyss:bw", String(Math.round(hls.bandwidthEstimate || 0))); } catch {}
    };
    hls.on(window.Hls.Events.FRAG_BUFFERED, saveBw);
    hls.on(window.Hls.Events.LEVEL_SWITCHED, saveBw);

    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.ERROR, (_e, data) => { if (data?.fatal) failPlayback(); });

    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      const sel = document.getElementById("audioSel");
      if (sel) {
        const tracks = hls.audioTracks || [];
        if (tracks.length < 2) sel.hidden = true;
        else {
          sel.hidden = false;
          sel.innerHTML = tracks
            .map((tr, i) => `<option value="${i}">${esc(tr.name || tr.lang || `Audio ${i + 1}`)}</option>`)
            .join("");
          // Arabic first, then English; VixSrc defaults to the first track (often Italian).
          let audioIdx = 0;
          let bestScore = 99;
          tracks.forEach((tr, i) => {
            const t = `${tr.lang || ""} ${tr.name || ""}`;
            const score = /^(ar|ara)\b/i.test(t) || /\u0639\u0631\u0628/.test(t) ? 0 : /^(en|eng)\b/i.test(t) || /english/i.test(t) ? 1 : 2;
            if (score < bestScore) { bestScore = score; audioIdx = i; }
          });
          hls.audioTrack = audioIdx;
          sel.value = String(audioIdx);
          sel.onchange = () => { hls.audioTrack = Number(sel.value); };
        }
      }

      // HLS subtitle renditions (VixSrc ships many) — auto-select Arabic when present.
      const subSel = document.getElementById("subSel");
      if (subSel) {
        const subs = hls.subtitleTracks || [];
        if (!subs.length) subSel.hidden = true;
        else {
          subSel.hidden = false;
          subSel.innerHTML =
            `<option value="-1">No subtitles</option>` +
            subs.map((tr, i) => `<option value="${i}">${esc(tr.name || tr.lang || `Subtitles ${i + 1}`)}</option>`).join("");
          const ar = subs.findIndex((tr) => /^(ar|ara)\b/i.test(tr.lang || "") || /Arabs/.test(tr.name || ""));
          hls.subtitleTrack = ar >= 0 ? ar : -1;
          if (ar >= 0) {
            for (const t of video.textTracks || []) if (t.mode === "showing") t.mode = "disabled";
          }
          subSel.value = String(ar >= 0 ? ar : -1);
          subSel.onchange = () => { hls.subtitleTrack = Number(subSel.value); };
        }
      }

      // Reflect the real master resolution instead of the provider's claim.
      const maxH = Math.max(0, ...(hls.levels || []).map((l) => Number(l.height) || 0));
      if (maxH) {
        stream.quality = String(maxH);
        const activeQ = document.querySelector('.source[aria-pressed="true"] .source__q');
        if (activeQ) activeQ.textContent = `${maxH}p · HLS`;
      }

      // Video quality (HLS levels) - auto by default.
      const vsel = document.getElementById("videoSel");
      if (vsel) {
        const levels = hls.levels || [];
        if (levels.length < 2) vsel.hidden = true;
        else {
          vsel.hidden = false;
          vsel.innerHTML =
            `<option value="-1">Auto</option>` +
            levels.map((l, i) => `<option value="${i}">${l.height ? `${l.height}p` : `${Math.round((l.bitrate || 0) / 1000)}k`}</option>`).join("");
          vsel.value = hls.autoLevelEnabled ? "-1" : String(hls.currentLevel);
          vsel.onchange = () => { hls.currentLevel = Number(vsel.value); };
        }
      }
    });
  } else {
    const vsel = document.getElementById("videoSel");
    if (vsel) vsel.hidden = true;
    video.src = url;
  }

  const speedSel = document.getElementById("speedSel");
  const savedSpeed = Number(localStorage.getItem("abyss:speed")) || 1;
  video.playbackRate = savedSpeed;
  if (speedSel) {
    speedSel.value = String(savedSpeed);
    speedSel.onchange = () => {
      const rate = Number(speedSel.value) || 1;
      video.playbackRate = rate;
      try { localStorage.setItem("abyss:speed", String(rate)); } catch {}
    };
  }

  video.play().catch(() => {
    // Browser blocked audible autoplay: start muted and let the user unmute.
    video.muted = true;
    video.play().catch(() => {});
    if (!video.dataset.mutedNotice) {
      video.dataset.mutedNotice = "1";
      toast("Playback started muted — Tap the sound icon");
    }
  });
  video.addEventListener("error", () => {
    failPlayback();
    try { player.dispatchEvent(new CustomEvent("abyss:stall", { bubbles: true })); } catch {}
  }, { once: true });
  setupMediaSession(video);

  // Netflix-style resilience: if a source stalls, the page tries the next one.
  const stallTimer = setTimeout(() => {
    if (video.readyState < 1) {
      try { player.dispatchEvent(new CustomEvent("abyss:stall", { bubbles: true })); } catch {}
    }
  }, isHls ? 16000 : 7000);
  const clearStall = () => clearTimeout(stallTimer);
  video.addEventListener("loadedmetadata", clearStall, { once: true });
  video.addEventListener("error", clearStall, { once: true });

  attachSubtitles(video);
  bindPlayback(video);
  return video;
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/* Probe the first few sources with a 1-byte range request and take the fastest. */
async function fastestStreams(streams) {
  const candidates = streams.slice(0, 4);
  if (candidates.length < 2) return streams[0];

  const probe = (s) =>
    new Promise((resolve) => {
      const ctrl = new AbortController();
      const started = performance.now();
      const timer = setTimeout(() => { ctrl.abort(); resolve(null); }, 1800);
      const ref = s.headers?.Referer || s.headers?.referer || "";
      fetch(`/api/stream?u=${encodeURIComponent(s.url)}&r=${encodeURIComponent(ref)}`, {
        headers: { Range: "bytes=0-1" },
        signal: ctrl.signal,
      })
        .then((r) => {
          clearTimeout(timer);
          resolve(r.ok || r.status === 206 ? { s, ms: performance.now() - started } : null);
        })
        .catch(() => {
          clearTimeout(timer);
          resolve(null);
        });
    });

  const results = (await Promise.all(candidates.map(probe))).filter(Boolean);
  const ok = new Set(results.map((r) => r.s));
  // Quality order wins; the race only filters out dead links.
  for (const s of candidates) if (ok.has(s)) return s;
  return streams[0];
}

function togglePip(video) {
  try {
    if (document.pictureInPictureElement) document.exitPictureInPicture();
    else if (video?.requestPictureInPicture) video.requestPictureInPicture();
  } catch {}
}

function bindPlayback(video) {
  const ctx = window.__abyss;
  if (!video) return;

  if (ctx?.id) {
    const saved = progressFor(ctx.id);
    const sameEp =
      saved &&
      (saved.season || 0) === Number(ctx.season || 0) &&
      (saved.episode || 0) === Number(ctx.episode || 0);

    if (sameEp && saved.t > 30) {
      let resumed = false;
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (resumed) return;
          resumed = true;
          if (saved.t < (video.duration || Infinity) - 20) {
            video.currentTime = saved.t;
            toast(`Resume from ${fmtTime(saved.t)}`);
          }
        },
        { once: true },
      );
    }
  }

  let last = 0;
  const save = () => {
    if (!ctx?.id || !video.duration) return;
    const known = itemCache.get(String(ctx.id)) || unstash(ctx.id);
    saveProgress({
      id: ctx.id,
      name: ctx.name || known?.name,
      poster: ctx.poster || posterOf(known || {}),
      type: ctx.type,
      season: ctx.season ?? null,
      episode: ctx.episode ?? null,
      t: video.currentTime,
      d: video.duration,
    });
  };

  video.addEventListener("timeupdate", () => {
    if (Date.now() - last < 5000) return;
    last = Date.now();
    save();
  });
  video.addEventListener("pause", save);
  video.addEventListener("ended", save);

  let warmed = false;
  video.addEventListener("timeupdate", () => {
    if (warmed || !ctx?.next || !video.duration) return;
    if (video.currentTime < video.duration * 0.8) return;
    warmed = true;
    prewarmNext(ctx.next);
  });

  video.addEventListener("ended", () => {
    if (ctx?.next && localStorage.getItem("abyss:autonext") !== "0") showNextCountdown(ctx.next);
  });

  const introBtn = document.getElementById("skipIntroBtn");
  const creditsBtn = document.getElementById("skipCreditsBtn");
  let autoSkipped = false;

  if (ctx?.id) {
    video.addEventListener("loadedmetadata", () => {
      const isAnime = String(ctx.id).startsWith("mal:");
      const qs = isAnime
        ? new URLSearchParams({ mal: String(ctx.id).slice(4), ep: String(ctx.episode || 1), len: String(Math.round(video.duration || 0)) })
        : new URLSearchParams({ id: ctx.id, type: ctx.type || "movie", s: String(ctx.season || 1), e: String(ctx.episode || 1) });

      api(`/api/intro?${qs}`)
        .then((d) => {
          introInterval = d?.skip || d?.segments?.intro || d?.segments?.recap || null;
          creditsInterval = d?.credits || d?.segments?.outro || null;
        })
        .catch(() => {});
    }, { once: true });
  }

  video.addEventListener("timeupdate", () => {
    if (!introBtn || !creditsBtn) return;
    const t = video.currentTime;
    const d = video.duration || 0;

    if (!autoSkipped && introInterval && localStorage.getItem("abyss:autoskipIntro") === "1" && t >= introInterval.start && t < introInterval.end) {
      autoSkipped = true;
      video.currentTime = introInterval.end;
      toast("Intro skipped");
    }

    if (introInterval && t >= introInterval.start - 0.5 && t < introInterval.end) {
      introBtn.hidden = false;
      introBtn.onclick = () => { video.currentTime = introInterval.end; };
    } else {
      introBtn.hidden = true;
    }

    const credits = creditsInterval || (d ? { start: d - 90, end: d } : null);
    if (credits && t >= credits.start - 0.5 && t < credits.end) {
      creditsBtn.hidden = false;
      creditsBtn.onclick = () => { video.currentTime = Math.max(0, credits.end - 0.3); };
    } else {
      creditsBtn.hidden = true;
    }
  });
}

/* Resolve the next episode in the background so it starts instantly. */
function prewarmNext(href) {
  try {
    const raw = String(href).replace(/^#\/?/, "");
    const [path, query] = raw.split("?");
    const id = decodeURIComponent(path.split("/")[1] || "");
    const q = new URLSearchParams(query || "");
    const url = `/api/resolve/stream?id=${encodeURIComponent(id)}&type=${encodeURIComponent(q.get("type") || "series")}&s=${q.get("s") || 1}&e=${q.get("e") || 1}`;
    const es = new EventSource(url);
    const stop = () => es.close();
    es.addEventListener("streams", stop);
    es.addEventListener("done", stop);
    setTimeout(stop, 8000);
  } catch {}
}

function showNextCountdown(href) {
  const player = document.getElementById("player");
  if (!player || document.getElementById("nextup")) return;

  let n = 8;
  const el = document.createElement("div");
  el.id = "nextup";
  el.className = "nextup";

  const render = () => {
    el.innerHTML = `
      <span>Next episode in ${n}</span>
      <a class="btn btn--sm" href="${href}">Watch now</a>
      <button class="btn btn--ghost btn--sm" id="nextCancel">Cancel</button>`;
    el.querySelector("#nextCancel").onclick = () => {
      clearInterval(timer);
      el.remove();
    };
  };

  render();
  player.appendChild(el);

  const timer = setInterval(() => {
    n -= 1;
    if (n <= 0) {
      clearInterval(timer);
      location.hash = href;
      return;
    }
    render();
  }, 1000);
}

async function attachSubtitles(video) {
  const ctx = window.__abyss;
  if (!ctx?.id || !video) return;
  try {
    const qs = new URLSearchParams({
      id: ctx.id,
      type: ctx.type,
      s: ctx.season || 1,
      e: ctx.episode || 1,
      lang: "ar",
    });
    const data = await api(`/api/subs?${qs}`);
    const subs = data.subtitles || [];

    video.querySelectorAll("track").forEach((t) => t.remove());
    subs.slice(0, 4).forEach((s, i) => {
      const track = document.createElement("track");
      track.kind = "subtitles";
      track.label = s.label || "Arabic";
      track.srclang = "ar";
      track.src = `/api/subs.vtt?u=${encodeURIComponent(s.url)}`;
      if (i === 0) track.default = true;
      video.appendChild(track);
    });

    // Dynamically added tracks stay disabled until their mode is set explicitly,
    // and HLS.js can reset them when its own renditions arrive.
    const enableArabic = () => {
      for (const tt of video.textTracks) {
        if (tt.kind === "subtitles" && /^ar/i.test(tt.language || "")) tt.mode = "showing";
      }
    };
    [200, 1200, 3500].forEach((ms) => setTimeout(enableArabic, ms));

    const badge = document.getElementById("subBadge");
    if (badge) {
      badge.textContent = subs.length ? `Arabic subtitles: ${subs.length}` : "";
    }
  } catch {}
}

function playEmbed(embed) {
  const player = document.getElementById("player");
  if (!player || !embed) return;
  if (hls) { try { hls.destroy(); } catch {} hls = null; }
  player.innerHTML = `<iframe src="${esc(embed.url)}" title="${esc(embed.name)}" allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen referrerpolicy="origin" loading="eager"></iframe>`;
}

function failPlayback() {
  const player = document.getElementById("player");
  if (!player) return;
  player.innerHTML = `<div class="player__empty"><strong>This source won't play</strong><span>Try another source from the list.</span></div>`;
}

/* ---------------------------------------------------------- profiles UI */

const profileBtn = document.getElementById("profileBtn");

function paintProfile() {
  const av = activeProfile().avatar || "";
  if (profileBtn && av && av !== "🎬") profileBtn.textContent = av;
}

function openProfiles() {
  const list = getProfiles();
  const active = activeProfile();
  const el = document.createElement("div");
  el.className = "modal";
  el.innerHTML = `
    <div class="modal__panel" role="dialog" aria-modal="true" aria-label="Profiles">
      <div class="panel__head">
        <h2>Profiles</h2>
        <button class="modal__close" aria-label="Close" style="position:static">✕</button>
      </div>
      <div class="profiles">
        ${list.map((p) => `
          <button class="profile__row${p.id === active.id ? " is-on" : ""}" data-id="${esc(p.id)}" type="button">
            <span class="profile__avatar">${esc(p.avatar || "🎬")}</span>
            <span>${esc(p.name)}</span>
            ${p.id === active.id ? "<small>Current</small>" : ""}
            ${list.length > 1 && p.id !== "default" ? `<span class="profile__del" data-del="${esc(p.id)}" title="Delete">✕</span>` : ""}
          </button>`).join("")}
      </div>
      <form class="profile__new" id="profileNew">
        <input id="pName" placeholder="Profile name" maxlength="20" required />
        <select id="pAvatar" aria-label="Avatar"><option>🎬</option><option>👨‍👩‍👧‍👦</option><option>🧒</option><option>⭐</option><option>🌙</option></select>
        <input id="pPin" placeholder="PIN (Optional)" inputmode="numeric" maxlength="4" />
        <label class="profile__kids"><input type="checkbox" id="pKids" /> Family</label>
        <button class="btn btn--sm" type="submit">Add</button>
      </form>
    </div>`;

  let close = () => el.remove();
  close = wireDialog(el);
  el.addEventListener("click", (e) => { if (e.target === el) close(); });
  el.querySelector(".modal__close").addEventListener("click", close);

  el.querySelectorAll(".profile__row").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.dataset.del) return;
      const p = getProfiles().find((x) => x.id === row.dataset.id);
      if (!p) return;
      if (p.pin) {
        const pin = window.prompt("Enter PIN for this profile");
        if (pin === null) return;
        if (pin.trim() !== p.pin) return toast("PIN Invalid");
      }
      setActiveProfile(p.id);
      location.reload();
    });
  });

  el.querySelectorAll("[data-del]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.dataset.del;
      saveProfiles(getProfiles().filter((p) => p.id !== id));
      if (active.id === id) setActiveProfile("default");
      location.reload();
    });
  });

  el.querySelector("#profileNew").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = el.querySelector("#pName").value.trim();
    if (!name) return;
    const id = "p" + Date.now().toString(36);
    const next = getProfiles();
    next.push({
      id,
      name,
      avatar: el.querySelector("#pAvatar").value,
      pin: el.querySelector("#pPin").value.trim().slice(0, 4),
      kids: !!el.querySelector("#pKids")?.checked,
    });
    saveProfiles(next);
    setActiveProfile(id);
    location.reload();
  });

  document.body.appendChild(el);
}

profileBtn?.addEventListener("click", openProfiles);

/* ---------------------------------------------------------- settings */

const settingsBtn = document.getElementById("settingsBtn");
let deferredPrompt = null;

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
});

function openSettings() {
  const region = localStorage.getItem("abyss:region") || "EG";
  const autonext = localStorage.getItem("abyss:autonext") !== "0";
  const cdnOn = localStorage.getItem("abyss:noimg") !== "1";

  const el = document.createElement("div");
  el.className = "modal";
  el.innerHTML = `
    <div class="modal__panel" role="dialog" aria-modal="true" aria-label="Settings">
      <div class="panel__head">
        <h2>Settings</h2>
        <button class="modal__close" style="position:static" aria-label="Close">✕</button>
      </div>
      <label class="setting"><span>Country (Where to watch)</span>
        <select id="setRegion" class="region">
          ${[["EG", "Egypt"], ["SA", "Saudi Arabia"], ["AE", "UAE"], ["US", "USA"], ["GB", "UK"]]
            .map(([c, n]) => `<option value="${c}"${c === region ? " selected" : ""}>${n}</option>`)
            .join("")}
        </select>
      </label>
      <label class="setting"><span>Autoplay next episode</span><input type="checkbox" id="setAuto" ${autonext ? "checked" : ""} /></label>
      <label class="setting"><span>Skip intros automatically</span><input type="checkbox" id="setAutoIntro" ${localStorage.getItem("abyss:autoskipIntro") === "1" ? "checked" : ""} /></label>
      <div class="setting setting--sync">
        <span>Cross-device sync</span>
        <div id="syncBox" class="sync-box"></div>
      </div>
      <label class="setting"><span>Artwork via CDN (Fastest)</span><input type="checkbox" id="setImg" ${cdnOn ? "checked" : ""} /></label>
      <label class="setting"><span>Subtitle size</span>
        <select id="setCueSize" class="region">
          ${[["90", "Small"], ["110", "Medium"], ["130", "Large"]]
            .map(([v, l]) => `<option value="${v}"${(localStorage.getItem("abyss:cueSize") || "110") === v ? " selected" : ""}>${l}</option>`)
            .join("")}
        </select>
      </label>
      <label class="setting"><span>Subtitle background</span>
        <select id="setCueBg" class="region">
          ${[["0", "No"], ["0.6", "Light"], ["0.85", "Bold"]]
            .map(([v, l]) => `<option value="${v}"${(localStorage.getItem("abyss:cueBg") || "0.6") === v ? " selected" : ""}>${l}</option>`)
            .join("")}
        </select>
      </label>
      <div class="setting"><span>Install</span>
        <button class="btn btn--sm" id="installBtn" ${deferredPrompt ? "" : "disabled"}>Install app</button>
      </div>
      <div class="setting"><span>Shortcuts</span>
        <button class="btn btn--ghost btn--sm" id="showShortcuts">View</button>
      </div>
      <div class="setting"><span>Watch history</span>
        <button class="btn btn--ghost btn--sm" id="clearHistory">Clear</button>
      </div>
      <div class="setting"><span>My list</span>
        <button class="btn btn--ghost btn--sm" id="clearList">Clear</button>
      </div>
      <div class="setting"><span>Pages</span>
        <span class="settings-links"><a href="#/history">History</a> · <a href="#/calendar">Calendar</a> · <a href="#/sources">Sources</a></span>
      </div>
    </div>`;

  let close = () => el.remove();
  close = wireDialog(el);
  el.addEventListener("click", (e) => { if (e.target === el) close(); });
  el.querySelector(".modal__close").addEventListener("click", close);

  el.querySelector("#setRegion").addEventListener("change", (e) => {
    localStorage.setItem("abyss:region", e.target.value);
    toast("Country updated");
  });
  el.querySelector("#setAuto").addEventListener("change", (e) => {
    localStorage.setItem("abyss:autonext", e.target.checked ? "1" : "0");
  });
  el.querySelector("#setAutoIntro").addEventListener("change", (e) => {
    localStorage.setItem("abyss:autoskipIntro", e.target.checked ? "1" : "0");
    toast(e.target.checked ? "Intro will be skipped automatically" : "Auto-skip off");
  });
  el.querySelector("#setImg").addEventListener("change", (e) => {
    localStorage.setItem("abyss:noimg", e.target.checked ? "0" : "1");
    toast("Applies after a reload");
  });
  el.querySelector("#setCueSize").addEventListener("change", (e) => {
    localStorage.setItem("abyss:cueSize", e.target.value);
    applyCueStyle();
  });
  el.querySelector("#setCueBg").addEventListener("change", (e) => {
    localStorage.setItem("abyss:cueBg", e.target.value);
    applyCueStyle();
  });
  el.querySelector("#installBtn").addEventListener("click", async () => {
    if (!deferredPrompt) return toast("Install isn't available in this browser");
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    close();
  });
  el.querySelector("#showShortcuts").addEventListener("click", () => { close(); openShortcuts(); });
  el.querySelector("#clearHistory").addEventListener("click", () => {
    if (!confirm("Clear watch history?")) return;
    localStorage.removeItem(pk("progress"));
    toast("History cleared");
    close();
  });
  el.querySelector("#clearList").addEventListener("click", () => {
    if (!confirm("Clear your list?")) return;
    localStorage.removeItem(pk("list"));
    toast("List cleared");
    close();
  });

  document.body.appendChild(el);
  paintSyncBox();
}

function paintSyncBox() {
  const box = document.getElementById("syncBox");
  if (!box) return;
  const code = syncCode();

  if (!code) {
    box.innerHTML = `
      <input id="syncCodeInput" class="region" placeholder="Sync code" maxlength="32" style="flex:1 1 150px" />
      <button class="btn btn--sm btn--ghost" id="syncNew">Create code</button>
      <button class="btn btn--sm" id="syncLink">Connect</button>`;
    box.querySelector("#syncNew").onclick = async () => {
      const next = newSyncCode();
      setSyncCode(next);
      await syncNow(true);
      paintSyncBox();
      toast(`Sync code: ${next}`);
    };
    box.querySelector("#syncLink").onclick = async () => {
      const input = box.querySelector("#syncCodeInput");
      const next = (input?.value || "").trim();
      if (!/^[A-Za-z0-9_-]{6,32}$/.test(next)) return toast("Invalid code");
      setSyncCode(next);
      const ok = await syncNow(true);
      paintSyncBox();
      toast(ok ? "Sync connected" : "Connection failed");
    };
    return;
  }

  const at = syncState.at
    ? new Date(syncState.at).toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" })
    : "—";
  box.innerHTML = `
    <code class="sync-code">${esc(code)}</code>
    <button class="btn btn--sm btn--ghost" id="syncCopy">Copy</button>
    <button class="btn btn--sm" id="syncNowBtn">Sync</button>
    <button class="btn btn--sm btn--ghost" id="syncOff">Cancel</button>
    <small class="sync-status">Last sync: ${at}</small>`;

  box.querySelector("#syncCopy").onclick = async () => {
    let ok = false;
    try {
      await Promise.race([
        navigator.clipboard.writeText(code).then(() => { ok = true; }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 700)),
      ]);
    } catch {}
    if (!ok) ok = legacyCopy(code);
    toast(ok ? "Sync code copied" : code);
  };
  box.querySelector("#syncNowBtn").onclick = async () => {
    const ok = await syncNow(true);
    paintSyncBox();
    toast(ok ? "Synced" : "Sync failed");
  };
  box.querySelector("#syncOff").onclick = () => {
    setSyncCode("");
    syncState.last = "";
    paintSyncBox();
    toast("Sync stopped");
  };
}

settingsBtn?.addEventListener("click", openSettings);

function applyCueStyle() {  const size = localStorage.getItem("abyss:cueSize") || "110";
  const bg = localStorage.getItem("abyss:cueBg") || "0.6";
  let style = document.getElementById("cueStyle");
  if (!style) {
    style = document.createElement("style");
    style.id = "cueStyle";
    document.head.appendChild(style);
  }
  style.textContent = `video::cue { font-size: ${size}%; color: #fff; background: rgba(0, 0, 0, ${bg}); }`;
}

/* ---------------------------------------------------------- history */

function writeProgress(all) {
  try { localStorage.setItem(pk("progress"), JSON.stringify(all)); } catch {}
}

function viewHistory() {
  setPageMeta("Watch history", "Continue watching on ABYSS");
  const entries = Object.values(readProgress()).sort((a, b) => (b.at || 0) - (a.at || 0));

  app.innerHTML = `
    <div class="wrap">
      <header class="pagehead">
        <h1>Watch history</h1>
        <p>${entries.length} ${entries.length === 1 ? "title" : "titles"} in your history.</p>
      </header>
      <div class="sect__head">
        <h2 class="sect__title">Latest</h2>
        <button class="btn btn--ghost btn--sm" id="clearAll" ${entries.length ? "" : "hidden"}>Clear all</button>
      </div>
      <div class="history" id="historyList">${renderHistory(entries)}</div>
    </div>`;

  const list = document.getElementById("historyList");
  const clearAll = document.getElementById("clearAll");

  const bindRows = () => {
    list.querySelectorAll("[data-rm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const all = readProgress();
        delete all[btn.dataset.rm];
        writeProgress(all);
        toast("Removed from history");
        rerender();
      });
    });
  };

  const rerender = () => {
    const next = Object.values(readProgress()).sort((a, b) => (b.at || 0) - (a.at || 0));
    list.innerHTML = renderHistory(next);
    if (clearAll) clearAll.hidden = !next.length;
    bindRows();
  };

  clearAll?.addEventListener("click", () => {
    if (!confirm("Clear all watch history?")) return;
    localStorage.removeItem(pk("progress"));
    toast("History cleared");
    rerender();
  });

  bindRows();
}

function renderHistory(entries) {
  if (!entries.length) {
    return `<div class="empty"><h2>History is empty</h2><p>Start watching for any title to appear here.</p><a class="btn" href="#/browse/world" style="margin-top:14px">Browse</a></div>`;
  }
  return entries.map((p) => {
    const pct = p.d ? Math.min(100, Math.round(((p.t || 0) / p.d) * 100)) : 0;
    const q = new URLSearchParams({ type: p.type || "movie" });
    if (p.type === "series") {
      q.set("s", p.season || 1);
      q.set("e", p.episode || 1);
    }
    const href = `#/watch/${encodeURIComponent(p.id)}?${q.toString()}`;
    return `
      <div class="histrow">
        <a class="histrow__poster" href="${href}">
          ${p.poster ? `<img src="${esc(cdnImg(p.poster, 185, 65))}" alt="" loading="lazy" />` : ""}
        </a>
        <div class="histrow__body">
          <a class="histrow__name" href="${href}">${esc(displayName(p.name || p.id))}</a>
          <small>${p.type === "series" ? `S${p.season || 1} · E${p.episode || 1}` : ""}${pct ? ` · ${pct}%` : ""}</small>
          <div class="histrow__bar"><i style="width:${pct}%"></i></div>
        </div>
        <button class="btn btn--ghost btn--sm" data-rm="${esc(p.id)}" type="button">Remove</button>
      </div>`;
  }).join("");
}

async function viewPerson(id) {
  setPageMeta("Person", "Cast & characters on ABYSS");
  app.innerHTML = `<div class="wrap"><header class="pagehead"><h1>…</h1></header><div>${skeletonRail(8)}</div></div>`;
  try {
    const d = await api(`/api/person?id=${encodeURIComponent(id)}`);
    const p = d.person;
    if (!p) {
      app.innerHTML = `<div class="wrap"><div class="empty"><h2>Person not found</h2><a class="btn" href="#/" style="margin-top:16px">Home</a></div></div>`;
      return;
    }
    const credits = p.credits || [];
    credits.forEach(remember);
    app.innerHTML = `
      <div class="wrap">
        <div class="person">
          <div class="person__photo">${p.photo ? `<img src="${esc(cdnImg(p.photo, 342, 75))}" alt="${esc(p.name)}" />` : `<span class="person__monogram" aria-hidden="true">${esc((p.name || "?").slice(0, 1))}</span>`}</div>
          <div>
            <h1 class="person__name">${esc(p.name)}</h1>
            <div class="detail__meta">
              ${p.known ? `<span class="pill">${esc(p.known)}</span>` : ""}
              ${p.birthday ? `<span>${esc(p.birthday)}</span>` : ""}
              ${p.place ? `<span>${esc(p.place)}</span>` : ""}
            </div>
            ${p.biography ? `<p class="detail__desc">${esc((p.biography || "").slice(0, 700))}</p>` : ""}
          </div>
        </div>
        ${credits.length ? `<section class="sect">
          <div class="sect__head">
            <h2 class="sect__title">Known for <span class="sect__note">Credits</span></h2>
            <span class="sect__more">${credits.length}</span>
          </div>
          <div class="grid">${credits.map((c) => card(c)).join("")}</div>
        </section>` : `<div class="empty"><h2>No credits yet</h2><p>This person is listed in the catalog, but no titles are linked to them.</p><a class="btn btn--ghost" href="#/search" style="margin-top:16px">Back to search</a></div>`}
      </div>`;
  } catch {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Couldn't load</h2></div></div>`;
  }
}

/* ---------------------------------------------------------- command palette */

function openPalette() {
  if (document.getElementById("palette")) return;
  const el = document.createElement("div");
  el.id = "palette";
  el.className = "modal";
  el.innerHTML = `
    <div class="modal__panel palette">
      <input id="paletteInput" placeholder="Search or type a command… (Esc To close)" autocomplete="off" />
      <div class="palette__list" id="paletteList"></div>
    </div>`;
  document.body.appendChild(el);

  const input = el.querySelector("#paletteInput");
  const list = el.querySelector("#paletteList");
  const commands = [
    { label: "Global", href: "#/browse/world" },
    { label: "Arabic movies", href: "#/browse/movie" },
    { label: "Arabic series", href: "#/browse/series" },
    { label: "Anime", href: "#/browse/anime" },
    { label: "Home / My list", href: "#/" },
    { label: "Sources", href: "#/sources" },
  ];
  let items = [];
  let idx = -1;

  const render = (rows) => {
    items = rows;
    idx = -1;
    list.innerHTML = rows.map((r, i) => r.href
      ? `<button class="suggest__row" data-i="${i}" type="button"><span><b>${esc(r.label)}</b></span></button>`
      : `<button class="suggest__row" data-i="${i}" type="button">
           <img src="${esc(cdnImg(posterOf(r), 92, 60))}" alt="" loading="lazy" />
           <span><b>${esc(r.name)}</b><small>${esc(r.year || "")}</small></span>
         </button>`).join("");
    list.querySelectorAll(".suggest__row").forEach((b) => {
      b.addEventListener("click", () => choose(Number(b.dataset.i)));
    });
  };

  const choose = (i) => {
    const it = items[i];
    if (!it) return;
    el.remove();
    if (it.href) location.hash = it.href;
    else {
      stash(it);
      location.hash = `#/title/${encodeURIComponent(it.id)}`;
    }
  };

  render(commands);

  let timer = null;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) return render(commands);
    timer = setTimeout(async () => {
      try {
        const d = await api(`/api/search?q=${encodeURIComponent(q)}`);
        render([...(d.items || []).slice(0, 8), ...commands.filter((c) => c.label.includes(q))]);
      } catch {}
    }, 200);
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length) idx = (idx + 1) % items.length;
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length) idx = (idx - 1 + items.length) % items.length;
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (idx >= 0) choose(idx);
      else if (input.value.trim()) {
        const q = input.value.trim();
        addRecent(q);
        el.remove();
        location.hash = `#/search?q=${encodeURIComponent(q)}`;
      }
    } else if (e.key === "Escape") {
      el.remove();
    }
    list.querySelectorAll(".suggest__row").forEach((b, i) => b.classList.toggle("is-active", i === idx));
  });

  el.addEventListener("click", (e) => { if (e.target === el) el.remove(); });
  setTimeout(() => input.focus(), 30);
}

/* ---------------------------------------------------------- party */

function myName() {
  let n = localStorage.getItem("abyss:name");
  if (!n) {
    n = "Guest " + String(Math.floor(1000 + Math.random() * 9000));
    localStorage.setItem("abyss:name", n);
  }
  return n;
}

async function startParty(item, season, episode) {
  try {
    const res = await api("/api/party", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: item?.name || "Watch party",
        id: item?.id || "",
        type: item?.type || "movie",
        season: season ? Number(season) : null,
        episode: episode ? Number(episode) : null,
      }),
    });
    location.hash = `#/party/${res.code}`;
  } catch {
    toast("Couldn't start the watch party");
  }
}

async function viewParty(code) {
  let info;
  try {
    info = await api(`/api/party/${code}`);
  } catch {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Watch party not found</h2><p>It has expired or the link is invalid.</p><a class="btn" href="#/" style="margin-top:16px">Home</a></div></div>`;
    return;
  }

  const p = info.party;
  const item = unstash(p.itemId) || { id: p.itemId, name: p.title, type: p.type };

  app.innerHTML = `
    <div class="wrap party">
      <div class="party__head">
        <div>
          <span class="party__eyebrow">Watch party</span>
          <div class="party__meta">
            <span class="party__code">${esc(code)}</span>
            <span><span class="dot"></span> <span id="members">1</span> watching</span>
            <span class="engine" id="syncBadge"></span>
            <span class="engine" id="subBadge"></span>
          </div>
          <h1 style="font-family:var(--display);font-size:clamp(1.2rem,2.4vw,1.8rem);margin:6px 0 0">${esc(p.title)}</h1>
        </div>
        <div class="watch__row">
          <button class="btn btn--ghost btn--sm" id="copyLink">Copy watch party link</button>
          <button class="btn btn--ghost btn--sm" id="controlBtn" hidden>Control: Everyone</button>
        </div>
      </div>

      <div class="party__grid">
        <div>
          <div class="party__stage">
            <div class="player" id="player">
              <div class="player__empty" id="playerState">
                <div class="spinner"></div>
                <strong>Preparing the watch party…</strong>
                <span>Finding a source — playback will sync for everyone.</span>
              </div>
            </div>
            <button class="btn party__join" id="joinBtn" hidden>Tap to join playback</button>
          </div>
          <div class="watch__title">
            <p>${p.season && p.episode ? `Season ${esc(p.season)} · Episode ${esc(p.episode)} · ` : ""}Playback is synced for everyone</p>
          </div>
        </div>

        <aside class="chat">
          <div class="chat__head">
            <h2>Chat</h2>
            <input id="myname" value="${esc(myName())}" aria-label="Your name" style="width:110px;background:var(--ground);border:1px solid var(--line-strong);border-radius:8px;color:var(--ink);padding:5px 8px;font-size:.78rem" />
          </div>
          <div class="chat__log" id="chatLog"><p class="chat__empty" id="chatEmpty">No messages yet — say hello.</p></div>
          <form class="chat__form" id="chatForm">
            <label class="sr" for="chatText">Message</label>
            <input id="chatText" placeholder="Write a message…" autocomplete="off" maxlength="400" />
            <button class="btn btn--sm" type="submit">Send</button>
          </form>
        </aside>
      </div>
    </div>`;

  document.getElementById("copyLink").addEventListener("click", async () => {
    let url = location.href;
    let lan = false;
    if (["localhost", "127.0.0.1", "::1"].includes(location.hostname)) {
      try {
        const net = await api("/api/net");
        if (net.addrs?.length) {
          url = `http://${net.addrs[0]}:${net.port}/#/party/${code}`;
          lan = true;
        }
      } catch {}
    }
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await Promise.race([
          navigator.clipboard.writeText(url).then(() => { ok = true; }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 800)),
        ]);
      }
    } catch {}
    if (!ok) ok = legacyCopy(url);

    toast(ok ? (lan ? "Copied the LAN link — Share it with anyone on the same Wi-Fi" : "Watch party link copied") : url);
  });

  const log = document.getElementById("chatLog");
  const addMsg = (m, mine) => {
    document.getElementById("chatEmpty")?.remove();
    const el = document.createElement("div");
    el.className = "msg" + (mine ? " msg--me" : "");
    if (m.id) el.dataset.id = m.id;
    el.innerHTML = `<div class="msg__who">${esc(m.name)}</div><div class="msg__body">${esc(m.text)}</div>`;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
  };
  const addSys = (text) => {
    const el = document.createElement("div");
    el.className = "chat__sys";
    el.textContent = text;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
  };

  (info.chat || []).forEach((m) => addMsg(m, m.name === myName()));

  document.getElementById("chatForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("chatText");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    const name = document.getElementById("myname").value.trim() || myName();
    localStorage.setItem("abyss:name", name);
    await fetch(`/api/party/${code}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, text, cid }),
    }).catch(() => {});
  });

  // --- shared room state -------------------------------------------------
  const cid = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
  let isHost = false;
  let started = false;
  let currentUrl = "";
  let currentSource = null;
  let activeVideo = null;
  let tickTimer = null;
  let applying = false;
  let lastSent = 0;
  let controlMode = p.control || "all";

  const playerState = document.getElementById("playerState");
  const controlBtn = document.getElementById("controlBtn");
  const joinBtn = document.getElementById("joinBtn");

  joinBtn?.addEventListener("click", async () => {
    joinBtn.hidden = true;
    joinBtn.dataset.mode = "join";
    if (activeVideo) activeVideo.muted = false;
    try { await activeVideo?.play(); } catch {}
  });

  const hideJoin = () => {
    if (joinBtn && joinBtn.dataset.mode !== "unmute") joinBtn.hidden = true;
  };

  const askJoin = async () => {
    if (!joinBtn) return;
    // Muted autoplay is allowed everywhere — join silently, then ask to unmute.
    try {
      if (activeVideo) {
        activeVideo.muted = true;
        await activeVideo.play();
        joinBtn.textContent = "Unmute";
        joinBtn.dataset.mode = "unmute";
      }
    } catch {}
    joinBtn.hidden = false;
  };

  const updateControlUI = () => {
    if (!controlBtn) return;
    controlBtn.hidden = !isHost;
    controlBtn.textContent = controlMode === "host" ? "Control: Host" : "Control: Everyone";
  };

  const broadcastSource = () => {
    if (!isHost || !currentSource) return;
    fetch(`/api/party/${code}/source`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...currentSource, by: myName(), byCid: cid }),
    }).catch(() => {});
  };

  const playSource = (src) => {
    if (!src?.url || src.url === currentUrl) return;
    currentUrl = src.url;
    currentSource = src;
    const knownParty = itemCache.get(String(p.itemId)) || unstash(p.itemId);
    window.__abyss = {
      id: p.itemId,
      type: p.type,
      season: p.season,
      episode: p.episode,
      name: p.title,
      poster: posterOf(knownParty || {}),
    };

    const video = play({
      url: src.url,
      quality: src.quality || "HD",
      type: src.type || "mp4",
      provider: src.provider || "party",
      headers: { Referer: src.ref || "" },
      subtitles: [],
    });
    if (!video) return;

    activeVideo = video;
    started = true;

    video.addEventListener("play", pushState);
    video.addEventListener("pause", pushState);
    video.addEventListener("seeked", pushState);
    video.addEventListener("ended", pushState);
    video.addEventListener("playing", hideJoin);
    clearInterval(tickTimer);
    tickTimer = setInterval(() => { if (!video.paused) pushState(); }, 5000);

    if (isHost) broadcastSource();
    applyState();
  };

  const resolveAndPlay = async () => {
    if (started) return;
    try {
      const r = await api("/api/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: p.itemId, type: p.type, season: p.season, episode: p.episode }),
      });
      const streams = r.streams || [];
      if (!streams.length) {
        playerState.innerHTML = `<strong>No direct link</strong><span>Watch parties need a direct stream; alternative players don't sync.</span>`;
        return;
      }
      const s = streams[0];
      playSource({
        url: s.url,
        ref: s.headers?.Referer || s.headers?.referer || "",
        provider: s.provider,
        quality: s.quality,
        type: s.type,
      });
    } catch {}
  };

  function pushState() {
    if (applying || !activeVideo) return;
    if (controlMode === "host" && !isHost) return;
    const now = Date.now();
    if (now < suppressUntil || now - lastSent < 250) return;
    lastSent = now;

    const sent = { playing: !activeVideo.paused, time: activeVideo.currentTime, by: myName(), byCid: cid };
    // Adopt our own change immediately, otherwise the drift loop fights it.
    roomState = { ...sent, at: now };
    stateAt = now;

    fetch(`/api/party/${code}/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sent),
    }).catch(() => {});
  }

  function applyState() {
    if (!activeVideo) return;
    applying = true;
    const wantPlay = !!roomState?.playing;
    if (wantPlay && activeVideo.paused) {
      activeVideo
        .play()
        .then(hideJoin)
        .catch(askJoin);
    }
    if (!wantPlay && !activeVideo.paused) activeVideo.pause();
    const diff = expectedTime() - activeVideo.currentTime;
    if (Math.abs(diff) > 0.9) {
      suppressUntil = Date.now() + 1500;
      activeVideo.currentTime = expectedTime();
      activeVideo.playbackRate = 1;
    } else if (Math.abs(diff) > 0.25) {
      activeVideo.playbackRate = diff > 0 ? 1.06 : 0.94;
      clearTimeout(rateTimer);
      rateTimer = setTimeout(() => { if (activeVideo) activeVideo.playbackRate = 1; }, 2500);
    }
    setTimeout(() => { applying = false; }, 600);
  }

  let roomState = info.party.state;
  let stateAt = Date.now();
  let rateTimer = null;
  let suppressUntil = 0;

  /* No clock sync: the room clock starts when a state message arrives here. */
  function expectedTime() {
    if (!roomState) return activeVideo?.currentTime || 0;
    const base = Number(roomState.time) || 0;
    if (!roomState.playing) return base;
    return base + Math.max(0, (Date.now() - stateAt) / 1000);
  }

  /* Three-tier correction: hard seek > 1.5 s, rate nudge 250 ms–1.5 s, ignore below. */
  function correctDrift(force = false) {
    if (!activeVideo || !roomState) return;
    if (activeVideo.seeking) return;

    const target = expectedTime();
    const diff = target - activeVideo.currentTime;
    if (joinBtn && !activeVideo.paused) hideJoin();
    const badge = document.getElementById("syncBadge");
    if (badge) {
      badge.textContent = activeVideo.paused
        ? "Off"
        : Math.abs(diff) < 0.25
          ? "Synced"
          : `±${(Math.abs(diff)).toFixed(1)}Th`;
    }

    if (activeVideo.paused) return;
    if (activeVideo.readyState < 2) return;

    if (Math.abs(diff) > 0.9 || force) {
      suppressUntil = Date.now() + 1500;
      activeVideo.currentTime = target;
      activeVideo.playbackRate = 1;
      clearTimeout(rateTimer);
      return;
    }
    if (Math.abs(diff) > 0.25) {
      activeVideo.playbackRate = diff > 0 ? 1.06 : 0.94;
      clearTimeout(rateTimer);
      rateTimer = setTimeout(() => { if (activeVideo) activeVideo.playbackRate = 1; }, 2500);
    }
  }

  setInterval(() => {
    if (!activeVideo || !roomState?.playing || applying) return;
    correctDrift(false);
  }, 2000);

  const es = new EventSource(`/api/party/${code}/events?name=${encodeURIComponent(myName())}&cid=${cid}`);

  es.addEventListener("hello", (ev) => {
    const d = JSON.parse(ev.data);
    isHost = !!d.host;
    controlMode = d.party.control || "all";
    roomState = d.party.state;
    stateAt = Date.now();
    updateControlUI();

    (d.chat || []).forEach((m) => {
      if (!log.querySelector(`[data-id="${m.id}"]`)) addMsg(m, m.name === myName());
    });

    if (d.party.source) playSource(d.party.source);
    else resolveAndPlay();
  });

  es.addEventListener("state", (ev) => {
    const s = JSON.parse(ev.data);
    roomState = s;
    stateAt = Date.now();
    if (s.byCid === cid) return;
    applyState();
  });

  es.addEventListener("source", (ev) => {
    const src = JSON.parse(ev.data);
    if (src.byCid === cid) return;
    playSource(src);
  });

  es.addEventListener("control", (ev) => {
    try { controlMode = JSON.parse(ev.data).control || "all"; } catch {}
    updateControlUI();
  });

  es.addEventListener("host", (ev) => {
    try {
      const d = JSON.parse(ev.data);
      isHost = d.hostCid === cid;
      updateControlUI();
      if (isHost) {
        toast("You're hosting the party");
        broadcastSource();
      }
    } catch {}
  });

  es.addEventListener("chat", (ev) => {
    const m = JSON.parse(ev.data);
    addMsg(m, m.name === myName());
  });

  es.addEventListener("presence", (ev) => {
    const d = JSON.parse(ev.data);
    const el = document.getElementById("members");
    if (el) el.textContent = d.members;
  });

  controlBtn?.addEventListener("click", async () => {
    const next = controlMode === "host" ? "all" : "host";
    try {
      const r = await fetch(`/api/party/${code}/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cid, mode: next }),
      });
      if (r.ok) {
        controlMode = next;
        updateControlUI();
        toast(next === "host" ? "Host controls only" : "Everyone can control");
      }
    } catch {}
  });

  window.addEventListener("beforeunload", () => {
    clearInterval(tickTimer);
    es.close();
  });
}

/* ---------------------------------------------------------- sources & about */

const SOURCES = {
  "Live content": [
    ["egydead", "EgyDead", "Arabic films & series · HLS · Largest library"],
    ["egybest", "EgyBest", "Arabic films · HLS · Deep catalog"],
    ["anicli", "ani-cli-arabic", "Anime · Anime Slayer / Stardima"],
  ],
  "Data": [
    ["tmdb", "TMDB", "Global catalog · Cast & crew", "https://www.themoviedb.org"],
    ["anilist", "AniList", "Anime catalog", "https://anilist.co"],
    ["jikan", "Jikan (MAL)", "Anime characters", "https://jikan.moe"],
    ["tvmaze", "TVmaze", "Series cast", "https://www.tvmaze.com/api"],
    ["nvidia", "NVIDIA NIM", "Smart search & summaries", "https://build.nvidia.com"],
    ["introdb", "IntroDB", "Skip intro & outro · No key", "https://introdb.app"],
  ],
  "Subtitles": [
    ["moviebox", "MovieBox", "Automatic subtitles · no key"],
  ],
  "Built with": [
    ["nuvio", "Arabic-Nuvio", "Catalog data", "https://github.com/SafaaSalam/Arabic-Nuvio"],
    ["anicliar", "ani-cli-arabic", "Arabic anime", "https://github.com/np4abdou1/ani-cli-arabic"],
  ],
};

async function viewSources() {
  setPageMeta("Sources", "Every source ABYSS can search, in the order it tries them.");
  app.innerHTML = `
    <div class="wrap">
      <header class="pagehead">
        <h1>Sources</h1>
        <p>Every source ABYSS can search, in the order it tries them.</p>
      </header>
      ${Object.entries(SOURCES).map(([group, list]) => `
        <section class="sect sect--tight">
          <div class="sect__head"><h2 class="sect__title">${esc(group)}</h2></div>
          <div class="srcgrid">
            ${list.map(([id, name, tag, href]) => href
              ? `<a class="srcitem" ${id === "cenima" ? 'id="src-cenima"' : ""} href="${esc(href)}" target="_blank" rel="noopener"><b>${esc(name)}</b><span>${esc(tag)}</span></a>`
              : `<div class="srcitem" ${id === "cenima" ? 'id="src-cenima"' : ""}><b>${esc(name)}</b><span>${esc(tag)}</span></div>`).join("")}
          </div>
        </section>`).join("")}
    </div>`;

  api("/api/cenima/status")
    .then((d) => {
      const el = document.getElementById("src-cenima");
      const tag = el?.querySelector("span");
      if (!tag) return;
      tag.textContent = d.available ? `Ready · v${d.version || "?"}` : "Not configured";
    })
    .catch(() => {});
}

async function viewAbout() {
  setPageMeta("About ABYSS", "One home for anime, movies and series");
  app.innerHTML = `
    <div class="wrap">
      <header class="pagehead">
        <h1>About ABYSS</h1>
        <p>One home for anime, movies and series.</p>
      </header>
      <div class="sect" style="max-width:74ch">
        <p>ABYSS doesn't host any video files. It is a browsing and search layer over third-party catalogs and providers, and only shows the links they return.</p>
        <p>Catalog metadata comes from TMDB, Jikan and TVmaze. Smart search uses NVIDIA NIM when a key is configured, and falls back to a local engine when it isn't.</p>
        <p>Watch parties sync playback between browsers and need a direct stream link, not an embedded player.</p>
        <p>For personal use only. You are responsible for how you use any stream or download.</p>
        <a class="btn btn--ghost" href="#/" style="margin-top:14px">Back</a>
      </div>
    </div>`;
}

/* ---------------------------------------------------------- read hub */

const READ_KEY = "abyss:reading";
const READ_TABS = [["all", "Everything"], ["novel", "Novels"], ["manga", "Manga"], ["comic", "Comics"], ["classic", "Classics"]];
const READ_SOURCES = [
  { id: "mangalek", kind: "manga", name: "Manga Lek", mark: "ML", lang: "ar", label: "The full Arabic library", blurb: "Arabic manga and manhwa with one of the deepest catalogs and complete chapter lists.", lists: [["popular", "Popular"], ["latest", "Latest"]] },
  { id: "weebcentral", kind: "manga", name: "WeebCentral", mark: "WC", lang: "en", label: "Manga, manhwa & manhua", blurb: "A massive English catalog with long chapter lists and long-strip pages.", lists: [["popular", "Popular"], ["latest", "Latest"]] },
  { id: "mangakakalot", kind: "manga", name: "MangaKakalot", mark: "MK", lang: "en", label: "120k+ titles", blurb: "Huge English catalog; browse the full A–Z index or search any title.", lists: [["all", "All titles"]] },
  { id: "mangadex", kind: "manga", name: "MangaDex", mark: "MD", lang: "en", label: "Multilingual", blurb: "Manga, manhwa, manhua and comics from the largest open catalog.", lists: [["popular", "Popular"], ["latest", "Latest"], ["manga", "Manga"], ["manhwa", "Manhwa"], ["manhua", "Manhua"], ["comics", "Comics"]] },
  { id: "mangaswat", kind: "manga", name: "MangaSwat", mark: "MS", lang: "ar", label: "Arabic manhwa", blurb: "Arabic manhwa and manga with full page images.", lists: [["popular", "Popular"], ["latest", "Latest"]] },
  { id: "xoxocomics", kind: "comic", name: "XOXO Comics", mark: "XO", lang: "en", label: "DC · Marvel · indie", blurb: "Western comics, issues and full page readers.", lists: [["popular", "Popular"], ["latest", "Latest"], ["all", "All comics"]] },
];
const readSourceMeta = (id) => READ_SOURCES.find((source) => source.id === id) || null;
const READ_SOURCE_NAMES = {
  novelphoenix: "NovelPhoenix",
  gutenberg: "Project Gutenberg",
  shamela: "Shamela",
};
const readSourceName = (id) => readSourceMeta(id)?.name || READ_SOURCE_NAMES[id] || id;
const readCount = (value, singular, plural) => `${Number(value || 0).toLocaleString()} ${Number(value) === 1 ? singular : plural}`;

function readImage(url, width = 0) {
  if (!url) return "";
  const size = width ? `&w=${Math.round(width)}` : "";
  return `/api/read/image?url=${encodeURIComponent(url)}${size}`;
}

function readHue(title) {
  let hash = 0;
  for (const ch of String(title || "")) hash = (hash * 31 + ch.codePointAt(0)) % 360;
  return hash;
}

function readInitials(title) {
  const words = String(title || "").replace(/[^A-Za-z0-9\u0600-\u06FF ]+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
  return (words[0] || "?").slice(0, 2).toUpperCase();
}

function readCover(item) {
  const fallback = `<span class="read-card__fallback" aria-hidden="true" style="--h:${readHue(item.title)}">${esc(readInitials(item.title))}</span>`;
  if (!item.cover) return fallback;
  return `${fallback}<img src="${readImage(item.cover, 342)}" alt="${esc(item.title || "")}" loading="lazy" decoding="async" onerror="this.remove()" />`;
}

const readerMemo = new Map();
const readerInflight = new Map();

async function readerCall(action, payload) {
  const memoable = action !== "translate" && action !== "status";
  const key = memoable ? `${action}\u0001${JSON.stringify(payload || {})}` : "";
  if (memoable) {
    const hit = readerMemo.get(key);
    if (hit && Date.now() - hit.at < (action === "content" ? 300000 : 120000)) return hit.value;
    const running = readerInflight.get(key);
    if (running) return running;
  }
  const task = (async () => {
    let res;
    try {
      res = await fetch(`/api/read/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(45000),
      });
    } catch {
      throw new Error("The library is taking too long to respond. Check your connection and try again.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Reader request failed");
    if (memoable) {
      if (readerMemo.size > 40) readerMemo.clear();
      if (!data.error) readerMemo.set(key, { at: Date.now(), value: data });
    }
    return data;
  })();
  if (memoable) {
    readerInflight.set(key, task);
    task.then(() => readerInflight.delete(key), () => readerInflight.delete(key));
  }
  return task;
}

function readShelf() {
  try { return JSON.parse(localStorage.getItem(READ_KEY) || "{}") || {}; } catch { return {}; }
}

function readProgressKey(item) {
  return `${item.kind || "novel"}:${item.source || ""}:${item.id || ""}`;
}

function rememberRead(item) {
  if (!item?.id) return;
  const shelf = readShelf();
  shelf[readProgressKey(item)] = { ...item, at: Date.now() };
  const entries = Object.entries(shelf).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, 40);
  localStorage.setItem(READ_KEY, JSON.stringify(Object.fromEntries(entries)));
}

function readHref(item) {
  const kind = item.kind || "novel";
  const q = new URLSearchParams({ kind, source: item.source || "", id: String(item.id || "") });
  return kind === "manga" || kind === "comic" ? `#/read/manga?${q}` : `#/read/book?${q}`;
}

function readCard(item) {
  const type = item.kind === "manga" || item.kind === "comic" ? (item.type || "Manga") : (item.kind === "classic" ? "Classic" : "Novel");
  const source = item.source || "";
  return `<a class="read-card" href="${readHref(item)}" aria-label="${esc(displayName(item.title))}">
    <span class="read-card__cover">${readCover(item)}
      <span class="read-card__tag" aria-hidden="true">${esc(type)}</span>${item.lang && item.lang !== "en" ? `<span class="read-card__lang" aria-hidden="true">${esc(item.lang.toUpperCase())}</span>` : ""}</span>
    <strong dir="auto">${esc(displayName(item.title))}</strong>
    <small dir="auto">${esc(item.chapter ? `Chapter ${item.chapter}` : item.author || item.meta || source)}</small>
  </a>`;
}

function readShelfSection(title, note, items) {
  return `<section class="sect read-shelf">
    <div class="sect__head"><h2 class="sect__title">${esc(title)} <span class="sect__note">${esc(note)}</span></h2></div>
    <div class="read-rail${items.length === 1 ? " read-rail--single" : ""}">${items.slice(0, 16).map(readCard).join("")}</div>
  </section>`;
}

function readShelfSkeleton(title, note, id) {
  return `<section class="sect read-shelf" id="${id}">
    <div class="sect__head"><h2 class="sect__title">${esc(title)} <span class="sect__note">${esc(note)}</span></h2></div>
    <div class="read-rail">${Array.from({ length: 6 }, () => '<div class="sk sk--card"></div>').join("")}</div>
  </section>`;
}

function readSearchJob(kind, source, q, lang = "en") {
  return readerCall("search", { kind, source, q, lang, page: 1 }).then((data) => (data.items || []).map((item) => ({
    ...item, kind, source, lang: item.lang || lang,
  }))).catch(() => []);
}

async function readSearch(q, tab = "all") {
  const jobs = [];
  if (tab === "all" || tab === "novel") jobs.push(readSearchJob("novel", "novelphoenix", q, "en"));
  if (tab === "all" || tab === "manga") {
    jobs.push(readSearchJob("manga", "mangalek", q, "ar"));
    jobs.push(readSearchJob("manga", "mangaswat", q, "ar"));
    jobs.push(readSearchJob("manga", "mangakakalot", q, "en"));
    jobs.push(readSearchJob("manga", "mangadex", q, "en"));
    jobs.push(readSearchJob("manga", "weebcentral", q, "en"));
  }
  if (tab === "comic") jobs.push(readSearchJob("comic", "xoxocomics", q, "en"));
  if (tab === "comic") jobs.push(readSearchJob("comic", "mangadex", q, "en"));
  if (tab === "all" || tab === "classic") {
    jobs.push(readSearchJob("classic", "gutenberg", q, "en"));
    if (/[\u0600-\u06FF]/.test(q)) jobs.push(readSearchJob("classic", "shamela", q, "ar"));
  }
  const results = await Promise.all(jobs);
  const seen = new Set();
  const seenResults = results.flat().filter((item) => {
    const key = `${item.kind}:${item.source}:${item.id}`;
    if (!item.id || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const needle = q.toLowerCase().trim();
  const rank = (item) => {
    const title = String(item.title || "").toLowerCase().trim();
    if (title === needle) return 0;
    if (title.startsWith(needle)) return 1;
    if (title.includes(needle)) return 2;
    return 3;
  };
  return seenResults.sort((a, b) => rank(a) - rank(b) || (a.kind === "manga" ? -1 : 1));
}

async function viewRead(params = new URLSearchParams()) {
  const tab = READ_TABS.some(([id]) => id === params.get("tab")) ? params.get("tab") : "all";
  const q = (params.get("q") || "").trim();
  const shelf = Object.values(readShelf()).sort((a, b) => (b.at || 0) - (a.at || 0));
  setPageMeta(q ? `Read: ${q}` : "Read", "Novels, manga, manhwa, comics and classics on ABYSS");
  document.body.classList.remove("is-novels");

  app.innerHTML = `
    <div class="wrap read-hub">
      <header class="pagehead read-head">
        <span class="eyebrow">ABYSS READS</span>
        <h1>${q ? `Results for “${esc(q)}”` : "Stories live beyond the screen."}</h1>
        <p>${q ? "Search across novels, manga, manhwa, comics and public-domain classics." : "A native library for web novels, manga, manhwa, comics and classic literature — built into ABYSS."}</p>
        <form class="read-search" id="readSearchForm" role="search">
          <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M16.5 16.5 21 21" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
          <input id="readQ" name="q" value="${esc(q)}" placeholder="Search titles, authors, series…" autocomplete="off" />
          <button class="btn btn--sm" type="submit">Search</button>
        </form>
        <nav class="read-tabs" aria-label="Reading categories">${READ_TABS.map(([id, label]) => `<a href="#/read?tab=${id}${q ? `&q=${encodeURIComponent(q)}` : ""}" class="${tab === id ? "is-on" : ""}">${label}</a>`).join("")}</nav>
        <p class="read-stats"><strong>${READ_SOURCES.length}</strong> sources <span aria-hidden="true">·</span> <strong>120k+</strong> manga titles <span aria-hidden="true">·</span> novels, comics & classics</p>
      </header>
      <div id="readBody"><div class="read-loading"><span class="spinner"></span><p>Opening the library…</p></div></div>
    </div>`;

  document.getElementById("readSearchForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const value = document.getElementById("readQ").value.trim();
    location.hash = `#/read?tab=${tab}${value ? `&q=${encodeURIComponent(value)}` : ""}`;
  });

  const body = document.getElementById("readBody");
  if (q) {
    body.innerHTML = `<div class="read-loading"><span class="spinner"></span><p>Searching every shelf…</p></div>`;
    const items = await readSearch(q, tab);
    body.innerHTML = items.length
      ? `<p class="read-count">${items.length} ${items.length === 1 ? "title" : "titles"} found</p><div class="read-grid">${items.map(readCard).join("")}</div>`
      : `<div class="empty"><h2>No stories found</h2><p>Try another spelling, an original title, or a different shelf.</p><button class="btn btn--ghost" onclick="document.getElementById('readQ').focus()">Search again</button></div>`;
    return;
  }

  const sourceCards = `<section class="sect read-sources">
    <div class="sect__head"><h2 class="sect__title">Browse the library <span class="sect__note">Sources</span></h2></div>
    <div class="read-source-grid">${READ_SOURCES.map((source) => `
      <a class="read-source" data-source="${source.id}" href="#/read/browse?source=${source.id}&list=${source.lists[0][0]}" aria-label="Browse ${esc(source.name)} catalog">
        <span class="read-source__top"><span class="read-source__brand"><span class="read-source__mark" aria-hidden="true">${esc(source.mark || readInitials(source.name))}</span><span class="read-source__name">${esc(source.name)}</span></span><span class="read-source__lang">${source.lang.toUpperCase()}</span></span>
        <strong>${esc(source.label)}</strong>
        <small>${esc(source.blurb)}</small>
        <span class="read-source__go">Browse ${source.lists[0][1].toLowerCase()} →</span>
      </a>`).join("")}</div>
  </section>`;

  const continueItems = shelf.map((entry) => ({ ...entry, kind: entry.kind || "novel" }));
  const continueSection = continueItems.length ? readShelfSection("Continue reading", "Your shelf", continueItems) : "";
  body.innerHTML = continueSection + sourceCards + `<div id="readShelves"></div>`;

  const shelfJobs = [
    { title: "Manga to binge", note: "One Piece · English", job: readSearchJob("manga", "mangakakalot", "one piece", "en") },
    { title: "The Arabic library", note: "Manga Lek · العربية", job: readSearchJob("manga", "mangalek", "solo", "ar") },
    { title: "Arabic manhwa", note: "MangaSwat · العربية", job: readSearchJob("manga", "mangaswat", "solo", "ar") },
    { title: "Comics", note: "XOXO Comics · DC & Marvel", job: readSearchJob("comic", "xoxocomics", "batman", "en") },
    { title: "Web novels", note: "NovelPhoenix", job: readSearchJob("novel", "novelphoenix", "shadow", "en") },
    { title: "Classics, free forever", note: "Project Gutenberg", job: readSearchJob("classic", "gutenberg", "christmas carol", "en") },
    { title: "من التراث العربي", note: "المكتبة الشاملة", job: readSearchJob("classic", "shamela", "كليلة", "ar") },
  ];
  const shelvesHost = document.getElementById("readShelves");
  shelfJobs.forEach((definition, index) => {
    const slotId = `readShelfSlot${index}`;
    shelvesHost.insertAdjacentHTML("beforeend", readShelfSkeleton(definition.title, definition.note, slotId));
    definition.job.then((items) => {
      const slot = document.getElementById(slotId);
      if (!slot) return;
      if (items.length) slot.outerHTML = readShelfSection(definition.title, definition.note, items);
      else slot.remove();
    });
  });
}

async function viewReadBrowse(params) {
  const source = params.get("source") || "weebcentral";
  const meta = readSourceMeta(source);
  if (!meta) { location.hash = "#/read"; return; }
  const list = meta.lists.some(([id]) => id === params.get("list")) ? params.get("list") : meta.lists[0][0];
  const page = Math.max(1, Number(params.get("page") || 1) || 1);
  setPageMeta(`${meta.name} catalog`, meta.blurb);
  app.innerHTML = `<div class="wrap read-hub"><div class="read-loading"><span class="spinner"></span><p>Loading ${esc(meta.name)}…</p></div></div>`;
  let data;
  try {
    data = await readerCall("catalog", { kind: meta.kind, source, list, page, lang: meta.lang });
  } catch (error) {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Couldn't load this catalog</h2><p>${esc(error.message)}</p><a class="btn btn--ghost" href="#/read">Back to Read</a></div></div>`;
    return;
  }
  const items = (data.items || []).map((item) => ({ ...item, kind: meta.kind, source, lang: item.lang || meta.lang }));
  const base = `#/read/browse?source=${source}&list=${list}`;
  app.innerHTML = `<div class="wrap read-hub">
    <header class="pagehead read-head">
      <a class="reader-back" href="#/read">← All sources</a>
      <span class="eyebrow">${esc(meta.lang.toUpperCase())} · ${esc(meta.kind.toUpperCase())}</span>
      <h1>${esc(meta.name)}</h1>
      <p>${esc(meta.blurb)}</p>
      <nav class="read-tabs" aria-label="${esc(meta.name)} lists">${meta.lists.map(([id, label]) => `<a href="#/read/browse?source=${source}&list=${id}" class="${list === id ? "is-on" : ""}">${label}</a>`).join("")}</nav>
    </header>
    ${items.length ? `<p class="read-count">Page ${page} · ${items.length} titles</p><div class="read-grid">${items.map(readCard).join("")}</div>` : `<div class="empty"><h2>No titles on this page</h2><p>Try another list or go back a page.</p></div>`}
    <nav class="read-pager" aria-label="Catalog pages">
      ${page > 1 ? `<a class="btn btn--ghost btn--sm" href="${base}&page=${page - 1}">← Previous</a>` : "<span></span>"}
      <span>Page ${page}</span>
      ${data.hasMore && items.length ? `<a class="btn btn--sm" href="${base}&page=${page + 1}">Next →</a>` : "<span></span>"}
    </nav>
  </div>`;
}

async function viewReadDetail(params) {
  const kind = params.get("kind") || "novel";
  const source = params.get("source") || (kind === "classic" ? "gutenberg" : kind === "manga" ? "mangakakalot" : "novelphoenix");
  const id = params.get("id") || "";
  if (!id) { location.hash = "#/read"; return; }
  setPageMeta("Reading", "ABYSS reader");
  app.innerHTML = `<div class="wrap read-detail-page"><div class="read-loading"><span class="spinner"></span><p>Loading the book…</p></div></div>`;
  let info;
  try {
    info = await readerCall("info", { kind, source, id, lang: params.get("lang") || (source === "shamela" || source === "mangaswat" || source === "mangalek" ? "ar" : "en") });
  } catch (error) {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Couldn't open this title</h2><p>${esc(error.message)}</p><a class="btn btn--ghost" href="#/read">Back to Read</a></div></div>`;
    return;
  }
  const chapters = info.chapters || [];
  const partial = Boolean(info.partial);
  const first = chapters[0];
  const saved = readShelf()[readProgressKey({ kind: info.kind, source, id: info.id })];
  const continueChapter = saved?.chapter && chapters.some((c) => String(c.id) === String(saved.chapter)) ? saved.chapter : first?.id;
  const label = info.kind === "manga" || info.kind === "comic" ? "Manga" : info.kind === "classic" ? "Classic" : "Novel";
  const readerPart = info.kind === "manga" || info.kind === "comic" ? "view" : "chapter";
  const readLink = (chapter) => `#/read/${readerPart}?kind=${encodeURIComponent(info.kind)}&source=${encodeURIComponent(source)}&id=${encodeURIComponent(info.id)}&chapter=${encodeURIComponent(chapter)}`;
  const startChapter = chapters.find((c) => String(c.id) === String(continueChapter)) || first;
  const startExternal = Boolean(startChapter?.external);
  const startHref = startExternal ? startChapter.external : readLink(continueChapter);
  setPageMeta(info.title, info.description || `${info.title} on ABYSS`);
  app.innerHTML = `
    <article class="read-detail">
      <div class="read-detail__bg" style="--img:url('${esc(readImage(info.cover, 720))}')"></div>
      <div class="wrap read-detail__in">
        <div class="read-detail__cover"><span class="read-detail__fallback">${esc(readInitials(info.title))}</span>${info.cover ? `<img src="${readImage(info.cover, 420)}" alt="${esc(info.title)}" onerror="this.remove()" />` : ""}</div>
        <div class="read-detail__copy">
          <span class="eyebrow">${esc(label)} · ${esc(readSourceName(source))}</span>
          <h1 dir="auto">${esc(info.title)}</h1>
          <div class="detail__meta">
            ${info.author ? `<span class="pill">${esc(info.author)}</span>` : ""}
            ${info.status ? `<span>${esc(info.status)}</span>` : ""}
            ${info.chapterCount && !partial ? `<span>${readCount(info.chapterCount, "chapter", "chapters")}</span>` : ""}
            ${info.lang ? `<span>${esc(info.lang.toUpperCase())}</span>` : ""}
          </div>
          ${info.description ? `<p class="read-detail__desc" dir="auto">${esc(info.description)}</p>` : ""}
          ${(info.genres || []).length ? `<div class="read-genres">${info.genres.slice(0, 8).map((g) => `<span>${esc(g)}</span>`).join("")}</div>` : ""}
          <div class="read-detail__actions">
            ${continueChapter ? `<a class="btn" href="${esc(startHref)}"${startExternal ? ' target="_blank" rel="noopener"' : ""}>${startExternal ? `Read on ${esc(readSourceName(source))}` : saved ? "Continue reading" : "Start reading"}${startExternal ? " ↗" : ""}</a>` : ""}
            <a class="btn btn--ghost" href="#/read">Back to library</a>
            ${info.url ? `<a class="btn btn--ghost" href="${esc(info.url)}" target="_blank" rel="noopener">Source</a>` : ""}
          </div>
        </div>
      </div>
    </article>
    <section class="wrap read-chapters">
      <div class="read-chapters__head">
        <div><span class="eyebrow">CHAPTERS</span><h2>${chapters.length ? (partial ? "Latest chapters" : readCount(info.chapterCount || chapters.length, "chapter", "chapters")) : "No chapters yet"}</h2></div>
        <input id="chapterFilter" placeholder="Filter chapters…" aria-label="Filter chapters" />
      </div>
      <div class="chapter-list-read" id="chapterList">${chapters.map((chapter) => {
        const href = chapter.external || readLink(chapter.id);
        const external = Boolean(chapter.external);
        return `<a href="${esc(href)}"${external ? ' target="_blank" rel="noopener"' : ""} data-title="${esc(String(chapter.title || chapter.number).toLowerCase())}">
        <span class="chapter-list-read__num">${esc(String(chapter.number ?? ""))}</span>
        <span dir="auto">${esc(chapter.title || `Chapter ${chapter.number}`)}${external ? " ↗" : ""}</span>
        ${saved?.chapter && String(saved.chapter) === String(chapter.id) ? '<small class="is-reading">Reading</small>' : ""}
      </a>`; }).join("")}</div>
      ${chapters.length === 0 ? `<div class="empty"><h2>No chapters available</h2><p>Try another source or open the original page.</p></div>` : ""}
    </section>`;
  const filter = document.getElementById("chapterFilter");
  filter?.addEventListener("input", () => {
    const value = filter.value.trim().toLowerCase();
    document.querySelectorAll("#chapterList a").forEach((row) => {
      row.hidden = value && !row.dataset.title.includes(value);
    });
  });
  if (startChapter && !startExternal && continueChapter) {
    const warm = () => {
      const lang = params.get("lang") || (source === "shamela" || source === "mangaswat" || source === "mangalek" ? "ar" : "en");
      readerCall("content", { kind: info.kind, source, id: info.id, chapter: continueChapter, lang }).catch(() => {});
    };
    if (window.requestIdleCallback) window.requestIdleCallback(warm, { timeout: 1500 });
    else setTimeout(warm, 800);
  }
}

function cleanChapterTitle(title, novelTitle) {
  let value = String(title || "").trim();
  const novel = String(novelTitle || "").trim();
  if (novel) {
    const escaped = novel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    value = value.replace(new RegExp(`^${escaped}\\s*[-–—:|]\\s*`, "i"), "");
  }
  value = value.replace(/^Chapter\s+([\d.]+)\s*[-–—:|]\s*/i, "Chapter $1 · ");
  return value || String(title || "");
}

function readInlineHtml(value) {
  let html = esc(value);
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,؛،!?])/g, "$1<em>$2</em>");
  html = html.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,؛،!?])/g, "$1<em>$2</em>");
  return html;
}

function readBlockHtml(block) {
  const type = block?.type || "paragraph";
  const raw = String(block?.text || "");
  if (type === "scene") return '<hr class="reader-scene" />';
  if (type === "system") return `<div class="reader-system">${readInlineHtml(raw)}</div>`;
  if (type === "heading") return `<h2 class="reader-heading">${readInlineHtml(raw.replace(/^#{1,4}\s+/, ""))}</h2>`;
  if (type === "list") {
    const match = raw.match(/^\s*(\d+[.)]|[-*•])\s+(.*)$/u);
    if (match) return `<p class="reader-list-item"><span class="reader-list-mark">${esc(match[1])}</span> ${readInlineHtml(match[2])}</p>`;
    return `<p class="reader-list-item">${readInlineHtml(raw)}</p>`;
  }
  if (type === "quote") return `<blockquote>${readInlineHtml(raw)}</blockquote>`;
  return `<p>${readInlineHtml(raw)}</p>`;
}

function readChapterBlocks(content) {
  if (Array.isArray(content?.blocks) && content.blocks.length) return content.blocks;
  return (content?.paragraphs || []).map((text) => ({ type: "paragraph", text }));
}

function readChapterHtml(content) {
  return readChapterBlocks(content).map(readBlockHtml).join("");
}

function wireChapterTranslation({ content, id, chapter, displayTitle }) {
  const tools = document.getElementById("readerTools");
  const viewHost = document.getElementById("chapterView");
  const heading = document.querySelector(".reader-body h1");
  const translateBtn = document.getElementById("translateBtn");
  const retranslateBtn = document.getElementById("retranslateBtn");
  const langToggle = document.getElementById("langToggle");
  const status = document.getElementById("translateStatus");
  if (!tools || !viewHost || !translateBtn || !retranslateBtn || !langToggle || !status) return;
  status.lang = "ar";

  let translation = null;
  let view = "en";
  let busy = false;

  const setStatus = (text, isError = false) => {
    status.textContent = text || "";
    status.classList.toggle("is-error", Boolean(isError));
  };

  const chapterNumber = (() => {
    const match = String(content?.title || "").match(/(?:chapter|ch\.?)\s*([\d.]+)/i);
    return match ? match[1] : "";
  })();

  const render = () => {
    const arabic = view === "ar" && translation;
    viewHost.className = `reader-prose${arabic ? " reader-prose--ar" : ""}`;
    viewHost.lang = arabic ? "ar" : "en";
    viewHost.dir = arabic ? "rtl" : "ltr";
    viewHost.innerHTML = arabic ? readChapterHtml(translation) : readChapterHtml(content);
    if (heading) {
      heading.classList.toggle("is-ar", Boolean(arabic && chapterNumber));
      heading.lang = arabic ? "ar" : "en";
      heading.dir = arabic ? "rtl" : "ltr";
      if (arabic && chapterNumber) {
        heading.innerHTML = `${esc(`الفصل ${chapterNumber}`)}<span class="reader-title-en" lang="en" dir="ltr">${esc(displayTitle || content.title || "")}</span>`;
      } else {
        heading.textContent = displayTitle || content.title || "";
      }
    }
    langToggle.querySelectorAll("button").forEach((button) => {
      const on = button.dataset.lang === view;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-pressed", String(on));
    });
  };

  const setBusy = (value) => {
    busy = value;
    translateBtn.disabled = value;
    retranslateBtn.disabled = value;
    tools.setAttribute("aria-busy", String(value));
  };

  const cacheKey = `abyss:tr:v2:${id}:${chapter}:ar`;
  const readCache = () => {
    try {
      const value = JSON.parse(localStorage.getItem(cacheKey) || "null");
      return value && Array.isArray(value.blocks) ? value : null;
    } catch { return null; }
  };
  const saveCache = (record) => {
    try {
      localStorage.setItem(cacheKey, JSON.stringify(record));
    } catch {
      try {
        const keys = Object.keys(localStorage).filter((k) => k.startsWith("abyss:tr:"));
        keys.slice(0, Math.ceil(keys.length / 2)).forEach((k) => localStorage.removeItem(k));
        localStorage.setItem(cacheKey, JSON.stringify(record));
      } catch {}
    }
  };

  const applyTranslation = (record, cached = false) => {
    translation = record;
    view = "ar";
    render();
    saveCache(record);
    translateBtn.hidden = true;
    retranslateBtn.hidden = false;
    langToggle.hidden = false;
    const doneText = cached ? "تم تحميل الترجمة المحفوظة." : "تمت الترجمة.";
    setStatus(doneText);
    setTimeout(() => { if (status.textContent === doneText) setStatus(""); }, 3200);
  };

  const poll = async (jobId) => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < 12 * 60 * 1000) {
      await new Promise((resolve) => setTimeout(resolve, 1600));
      const response = await fetch(`/api/read/translate/status?jobId=${encodeURIComponent(jobId)}`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "تعذر متابعة الترجمة. حاول مرة أخرى.");
      if (data.status === "complete" && data.translation) {
        applyTranslation(data.translation, false);
        return;
      }
      if (data.status === "error") throw new Error(data.error?.message || "تعذرت الترجمة. حاول مرة أخرى.");
      if (data.progress?.total > 1) {
        setStatus(`جارٍ ترجمة الفصل… الجزء ${data.progress.done || 1} من ${data.progress.total}.`);
      }
    }
    throw new Error("استغرقت الترجمة وقتاً أطول من المتوقع. يمكنك المحاولة مرة أخرى.");
  };

  const translate = async (force = false) => {
    if (busy) return;
    if (!force) {
      const saved = readCache();
      if (saved) {
        applyTranslation(saved, true);
        return;
      }
    }
    setBusy(true);
    setStatus(force && translation ? "جارٍ تحديث الترجمة…" : "جارٍ ترجمة الفصل… قد يستغرق دقيقة أو أكثر.");
    try {
      const data = await readerCall("translate", { kind: "novel", source: "novelphoenix", id, chapter, force });
      if (data.status === "complete" && data.translation) {
        applyTranslation(data.translation, Boolean(data.cached));
        return;
      }
      if (data.jobId) {
        await poll(data.jobId);
        return;
      }
      throw new Error("لم يبدأ طلب الترجمة. حاول مرة أخرى.");
    } catch (error) {
      const message = error?.message || "تعذرت الترجمة. حاول مرة أخرى.";
      setStatus(translation ? `${message} النسخة السابقة محفوظة.` : message, true);
      translateBtn.hidden = Boolean(translation);
      if (!translation) translateBtn.textContent = "إعادة المحاولة";
    } finally {
      setBusy(false);
    }
  };

  translateBtn.addEventListener("click", () => translate(false));
  retranslateBtn.addEventListener("click", () => translate(true));
  langToggle.querySelectorAll("button").forEach((button) => {
    button.addEventListener("click", () => {
      if (!translation) return;
      view = button.dataset.lang === "ar" ? "ar" : "en";
      render();
    });
  });
}

async function viewReadContent(params) {
  const kind = params.get("kind") || "novel";
  const source = params.get("source") || (kind === "classic" ? "gutenberg" : "novelphoenix");
  const id = params.get("id") || "";
  const chapter = params.get("chapter") || "";
  if (!id || !chapter) { location.hash = "#/read"; return; }
  setPageMeta("Reading", "ABYSS reader");
  app.innerHTML = `<div class="read-reader read-reader--loading"><div class="read-loading"><span class="spinner"></span><p>Opening the chapter…</p></div></div>`;
  let info, content;
  try {
    [info, content] = await Promise.all([
      readerCall("info", { kind, source, id, lang: params.get("lang") || (source === "shamela" || source === "mangaswat" || source === "mangalek" ? "ar" : "en") }).catch(() => null),
      readerCall("content", { kind, source, id, chapter, lang: params.get("lang") || (source === "shamela" || source === "mangaswat" || source === "mangalek" ? "ar" : "en") }),
    ]);
  } catch (error) {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Couldn't load this chapter</h2><p>${esc(error.message)}</p><a class="btn btn--ghost" href="#/read">Back to Read</a></div></div>`;
    return;
  }
  const chapters = info?.chapters || [];
  const index = chapters.findIndex((row) => String(row.id) === String(chapter));
  const prev = index > 0 ? chapters[index - 1] : null;
  const next = index >= 0 && index < chapters.length - 1 ? chapters[index + 1] : null;
  const detailHref = `#/read/${kind === "manga" || kind === "comic" ? "manga" : "book"}?kind=${encodeURIComponent(kind)}&source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`;
  const chapterHref = (row) => `#/read/${kind === "manga" || kind === "comic" ? "view" : "chapter"}?kind=${encodeURIComponent(kind)}&source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}&chapter=${encodeURIComponent(row.id)}`;
  rememberRead({
    kind, source, id, title: info?.title || content.title || "Untitled", cover: info?.cover || "",
    chapter, chapterTitle: content.title || `Chapter ${chapter}`, total: info?.chapterCount || chapters.length,
  });
  const isManga = kind === "manga" || kind === "comic";
  const isNovel = kind === "novel" && source === "novelphoenix";
  const pages = content.images || [];
  const displayTitle = cleanChapterTitle(content.title, info?.title);
  const translationTools = isNovel ? `
    <div class="reader-tools" id="readerTools">
      <div class="reader-tools__actions">
        <button class="btn btn--ghost btn--sm" id="translateBtn" type="button" lang="ar">ترجمة للعربية</button>
        <div class="reader-lang" id="langToggle" hidden>
          <button type="button" data-lang="en" class="is-on" aria-pressed="true">English</button>
          <button type="button" data-lang="ar" lang="ar" aria-pressed="false">العربية</button>
        </div>
        <button class="text-link" id="retranslateBtn" type="button" lang="ar" hidden>إعادة الترجمة</button>
      </div>
      <p class="reader-tools__status" id="translateStatus" role="status" aria-live="polite"></p>
    </div>` : "";
  app.innerHTML = `
    <div class="reader-shell">
      <header class="reader-top wrap">
        <a class="reader-back" href="${detailHref}">← Back to ${isManga ? "series" : "book"}</a>
        <div class="reader-top__title"><span>${esc(info?.title || content.title || "")}</span><strong>${esc(displayTitle || `Chapter ${chapter}`)}</strong></div>
        <div class="reader-nav">${prev ? `<a href="${chapterHref(prev)}">Previous</a>` : ""}${next ? `<a href="${chapterHref(next)}">Next</a>` : ""}</div>
      </header>
      <div class="reader-progress" id="readerProgress" aria-hidden="true"><i></i></div>
      ${isManga ? `<div class="manga-pages" data-source="${esc(info?.url || "")}">${pages.map((image, i) => `<img src="${readImage(image, 860)}" alt="Page ${i + 1}" loading="${i < 2 ? "eager" : "lazy"}" decoding="async" />`).join("") || `<div class="empty"><h2>No pages returned</h2><p>This chapter may only be available on the publisher's site.</p>${info?.url ? `<a class="btn btn--ghost" href="${esc(info.url)}" target="_blank" rel="noopener">Open source</a>` : ""}</div>`}</div>` :
        `<article class="reader-body wrap"><h1>${esc(displayTitle || `Chapter ${chapter}`)}</h1>${translationTools}<div id="chapterView" class="reader-prose" lang="en" dir="ltr">${readChapterHtml(content)}</div></article>`}
      <footer class="reader-bottom wrap">
        ${prev ? `<a class="btn btn--ghost btn--sm" href="${chapterHref(prev)}">← Previous</a>` : "<span></span>"}
        <a class="text-link" href="${detailHref}">All chapters</a>
        ${next ? `<a class="btn btn--sm" href="${chapterHref(next)}">Next →</a>` : "<span></span>"}
      </footer>
    </div>`;
  if (isNovel) wireChapterTranslation({ content, id, chapter, displayTitle });
  window.scrollTo({ top: 0, behavior: "auto" });
  if (next && !isManga) {
    const warmNext = () => {
      const lang = params.get("lang") || (source === "shamela" || source === "mangaswat" || source === "mangalek" ? "ar" : "en");
      readerCall("content", { kind, source, id, chapter: next.id, lang }).catch(() => {});
    };
    if (window.requestIdleCallback) window.requestIdleCallback(warmNext, { timeout: 1200 });
    else setTimeout(warmNext, 700);
  }
}

async function viewCalendar() {
  setPageMeta("Calendar", "Upcoming episodes from your series on ABYSS");
  app.innerHTML = `
    <div class="wrap">
      <header class="pagehead">
        <h1>Calendar</h1>
        <p>Upcoming episodes of your list and history series.</p>
      </header>
      <div id="calBody">${skeletonRail(4)}</div>
    </div>`;

  const body = document.getElementById("calBody");
  const followed = [...Object.values(readProgress()), ...Object.values(getList())];
  const ids = [...new Set(followed.filter((x) => x.type === "series").map((x) => x.id))];

  if (!ids.length) {
    body.innerHTML = `
      <div class="empty">
        <h2>No saved series</h2>
        <p>Add a series to your list or start watching it to appear here.</p>
        <a class="btn" href="#/browse/series" style="margin-top:14px">Browse series</a>
      </div>`;
    return;
  }

  try {
    const d = await api(`/api/calendar?ids=${ids.slice(0, 40).join(",")}`);
    const items = d.items || [];
    if (!items.length) {
      body.innerHTML = `<div class="empty"><h2>No upcoming episodes</h2><p>The archived series does not have upcoming dates at this time.</p></div>`;
      return;
    }
    body.innerHTML = `<div class="calgrid">${items.map((it) => `
      <a class="calcard" href="#/watch/${encodeURIComponent(it.id)}?type=series&s=${it.season}&e=${it.episode}">
        <span class="calcard__poster">${it.poster ? `<img src="${esc(cdnImg(it.poster, 185, 65))}" alt="" loading="lazy" />` : ""}</span>
        <span class="calcard__body">
          <b>${esc(displayName(it.name))}</b>
          <small>${esc(it.air || "Coming soon")} · S${it.season}E${it.episode}</small>
          <em>${esc(it.episodeName || "")}</em>
        </span>
      </a>`).join("")}</div>`;
  } catch {
    body.innerHTML = `<div class="empty"><h2>Couldn't load</h2></div>`;
  }
}

function openShortcuts() {
  if (document.getElementById("shortcuts")) return;
  const rows = [
    ["Ctrl / ⌘ + K", "Command palette"],
    ["Space", "employment / Off"],
    ["← / →", "presentation / 10 second delay"],
    ["F", "Fullscreen"],
    ["M", "Mute"],
    ["P", "Picture in picture"],
    ["N", "Next episode"],
    ["?", "This list"],
    ["Esc", "Close"],
  ];
  const el = document.createElement("div");
  el.id = "shortcuts";
  el.className = "modal";
  el.innerHTML = `
    <div class="modal__panel" role="dialog" aria-modal="true" aria-label="Shortcuts">
      <div class="panel__head"><h2>Shortcuts</h2><button class="modal__close" style="position:static" aria-label="Close">✕</button></div>
      <div class="shortcuts">
        ${rows.map(([k, v]) => `<div class="shortcut"><kbd>${esc(k)}</kbd><span>${esc(v)}</span></div>`).join("")}
      </div>
    </div>`;
  let close = () => el.remove();
  close = wireDialog(el);
  el.addEventListener("click", (e) => { if (e.target === el) close(); });
  el.querySelector(".modal__close").addEventListener("click", close);
  document.body.appendChild(el);
}

/* ---------------------------------------------------------- router */

function setActiveNav(section) {
  document.querySelectorAll("[data-nav]").forEach((a) => {
    if (a.dataset.nav === section) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
}

function parseHash() {
  const raw = location.hash.replace(/^#/, "") || "/";
  const [pathPart, queryPart] = raw.split("?");
  const parts = pathPart.split("/").filter(Boolean);
  return { parts, params: new URLSearchParams(queryPart || "") };
}

async function route() {
  closeMenu();
  document.body.classList.remove("is-novels");
  clearTimeout(suggestTimer);
  suggestSeq += 1;
  closeSuggest();
  if (browseObserver) { browseObserver.disconnect(); browseObserver = null; }
  const { parts, params } = parseHash();
  if (parts[0] !== "search" && searchInput) searchInput.value = "";
  window.scrollTo({ top: 0, behavior: "auto" });

  try {
    if (!parts.length) { setActiveNav("home"); return await viewHome(); }
    const [head, arg] = parts;

    if (head === "browse") {
      const group = GROUPS[arg] ? arg : "movie";
      setActiveNav(group);
      return await viewBrowse(group);
    }
    if (head === "read") {
      setActiveNav("read");
      if (arg === "book" || arg === "manga" || arg === "classic") return await viewReadDetail(params);
      if (arg === "browse") return await viewReadBrowse(params);
      if (arg === "chapter" || arg === "view") return await viewReadContent(params);
      return await viewRead(params);
    }
    if (head === "novels") {
      location.replace("#/read");
      return;
    }
    if (head === "search") {
      setActiveNav("");
      return await viewSearch(params.get("q") || "", params.get("smart") === "1" || smartMode, params);
    }
    if (head === "title") { setActiveNav(""); return await viewTitle(decodeURIComponent(arg || "")); }
    if (head === "watch") { setActiveNav(""); return await viewWatch(decodeURIComponent(arg || ""), params); }
    if (head === "party") { setActiveNav(""); return await viewParty(decodeURIComponent(arg || "")); }
    if (head === "person") { setActiveNav(""); return await viewPerson(decodeURIComponent(arg || "")); }
    if (head === "sources") { setActiveNav(""); return await viewSources(); }
    if (head === "calendar") { setActiveNav("calendar"); return await viewCalendar(); }
    if (head === "history") { setActiveNav(""); return await viewHistory(); }
    if (head === "about") { setActiveNav(""); return await viewAbout(); }

    setActiveNav("home");
    await viewHome();
  } catch (err) {
    console.error(err);
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Something went wrong</h2><p>${esc(err?.message || err)}</p><div class="read-detail__actions" style="justify-content:center;margin-top:16px"><button class="btn btn--sm" type="button" onclick="location.reload()">Try again</button><a class="btn btn--ghost btn--sm" href="#/">Back home</a></div></div></div>`;
  }
}

/* ---------------------------------------------------------- events */

document.addEventListener("click", (e) => {
  const cardEl = e.target.closest("[data-card]");
  if (cardEl) {
    const item = itemCache.get(cardEl.dataset.card);
    if (item) stash(item);
  }
  if (e.target.closest(".nav__links a")) closeMenu();
});

/* ---------- search suggestions ---------- */

const suggestBox = document.getElementById("suggest");
let suggestTimer = null;
let suggestSeq = 0;
let suggestItems = [];
let suggestQuery = "";
let suggestIndex = -1;

function closeSuggest() {
  if (!suggestBox) return;
  suggestBox.hidden = true;
  searchInput.setAttribute("aria-expanded", "false");
  suggestItems = [];
  suggestIndex = -1;
}

function markSuggest() {
  suggestBox?.querySelectorAll(".suggest__row").forEach((b, i) => {
    b.classList.toggle("is-active", i === suggestIndex);
  });
}

function bindSuggest() {
  suggestBox?.querySelectorAll(".suggest__row").forEach((btn) => {
    btn.addEventListener("click", () => chooseSuggest(Number(btn.dataset.i)));
  });
}

function renderRecent() {
  const recent = getRecent();
  if (!suggestBox || !recent.length) return closeSuggest();
  suggestItems = recent.map((q) => ({ query: q }));
  suggestIndex = -1;
  suggestBox.innerHTML =
    `<div class="suggest__label">Recent searches</div>` +
    recent.map((q, i) => `<button class="suggest__row suggest__row--q" data-i="${i}" type="button">${esc(q)}</button>`).join("");
  suggestBox.hidden = false;
  searchInput.setAttribute("aria-expanded", "true");
  bindSuggest();
}

function renderSuggest(items, query = "") {
  if (!suggestBox) return;
  if (!items.length && !query.trim()) return closeSuggest();
  suggestQuery = query || searchInput.value.trim();
  const titles = items.slice(0, suggestQuery ? 6 : 8);
  suggestItems = suggestQuery ? [{ query: suggestQuery, all: true }, ...titles] : titles;
  suggestIndex = -1;
  suggestBox.innerHTML =
    `${titles.length ? `<div class="suggest__label">Title</div>` : ""}` +
    suggestItems.map((it, i) => it.all
      ? `<button class="suggest__row suggest__row--q" data-i="${i}" type="button">Show all results «${esc(it.query)}»</button>`
      : `<button class="suggest__row" data-i="${i}" type="button">
          <img src="${esc(cdnImg(posterOf(it), 92, 60))}" alt="" loading="lazy" />
          <span><b>${esc(displayName(it.name))}</b><small>${esc([it.year, it.original && String(it.original).toLowerCase() !== String(it.name).toLowerCase() ? it.original : ""].filter(Boolean).join(" · "))}</small></span>
        </button>`).join("");
  suggestBox.hidden = false;
  searchInput.setAttribute("aria-expanded", "true");
  bindSuggest();
}

function chooseSuggest(i) {
  const it = suggestItems[i];
  if (!it) return;
  if (it.query) {
    searchInput.value = it.query;
    addRecent(it.query);
    searchInput.blur();
    location.hash = smartMode
      ? `#/search?q=${encodeURIComponent(it.query)}&smart=1`
      : `#/search?q=${encodeURIComponent(it.query)}`;
  } else {
    stash(it);
    location.hash = `#/title/${encodeURIComponent(it.id)}`;
  }
  closeSuggest();
}

searchInput.addEventListener("input", () => {
  clearTimeout(suggestTimer);
  suggestSeq += 1;
  const seq = suggestSeq;
  const query = searchInput.value.trim();
  if (query.length < 2) return renderRecent();
  suggestTimer = setTimeout(async () => {
    try {
      const d = await api(`/api/suggest?q=${encodeURIComponent(query)}`);
      if (seq !== suggestSeq || searchInput.value.trim() !== query) return;
      renderSuggest(d.items || [], query);
    } catch {}
  }, 200);
});

searchInput.addEventListener("focus", () => {
  if (searchInput.value.trim().length < 2) renderRecent();
});

searchInput.addEventListener("keydown", (e) => {
  if (!suggestBox || suggestBox.hidden) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!suggestItems.length) return;
    suggestIndex = e.key === "ArrowDown"
      ? (suggestIndex + 1) % suggestItems.length
      : (suggestIndex - 1 + suggestItems.length) % suggestItems.length;
    markSuggest();
  } else if (e.key === "Enter" && suggestIndex >= 0) {
    e.preventDefault();
    chooseSuggest(suggestIndex);
  } else if (e.key === "Escape") {
    e.preventDefault();
    const keep = searchInput.value;
    closeSuggest();
    // Chromium's search input still clears itself after Escape; restore the query.
    setTimeout(() => { if (!searchInput.value) searchInput.value = keep; closeSuggest(); }, 0);
  }
});

document.addEventListener("click", (e) => {
  if (!e.target.closest(".search")) closeSuggest();
});

/* ---------- voice search (ar-SA) ---------- */

const micBtn = document.getElementById("micBtn");
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

if (micBtn) {
  if (!SpeechRec) {
    micBtn.hidden = true;
  } else {
    let recognition = null;

    micBtn.addEventListener("click", () => {
      if (recognition) {
        try { recognition.stop(); } catch {}
        return;
      }

      recognition = new SpeechRec();
      recognition.lang = "ar-SA";
      recognition.interimResults = false;
      recognition.continuous = false;
      recognition.maxAlternatives = 1;
      micBtn.classList.add("is-listening");

      recognition.onresult = (ev) => {
        const text = String(ev.results?.[0]?.[0]?.transcript || "").trim();
        if (!text) return;
        searchInput.value = text;
        addRecent(text);
        closeSuggest();
        location.hash = smartMode
          ? `#/search?q=${encodeURIComponent(text)}&smart=1`
          : `#/search?q=${encodeURIComponent(text)}`;
      };
      recognition.onerror = () => toast("Voice not recognized");
      recognition.onend = () => {
        micBtn.classList.remove("is-listening");
        recognition = null;
      };

      try {
        recognition.start();
      } catch {
        micBtn.classList.remove("is-listening");
        recognition = null;
      }
    });
  }
}

/* ---------- spatial navigation (cards, TV remotes) ---------- */

document.addEventListener("keydown", (e) => {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
  if (document.getElementById("video")) return;

  const active = document.activeElement;
  if (!(active instanceof Element) || !active.matches(".rail .card, .grid .card")) return;

  const cards = [...document.querySelectorAll(".rail .card, .grid .card")].filter((c) => c.offsetParent !== null);
  if (cards.length < 2) return;

  e.preventDefault();

  const rect = active.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  let best = null;
  let bestScore = Infinity;

  for (const candidate of cards) {
    if (candidate === active) continue;
    const cr = candidate.getBoundingClientRect();
    const dx = cr.left + cr.width / 2 - cx;
    const dy = cr.top + cr.height / 2 - cy;

    const forward =
      (e.key === "ArrowRight" && dx > 4) ||
      (e.key === "ArrowLeft" && dx < -4) ||
      (e.key === "ArrowDown" && dy > 4) ||
      (e.key === "ArrowUp" && dy < -4);
    if (!forward) continue;

    const horizontal = e.key === "ArrowRight" || e.key === "ArrowLeft";
    const score = horizontal ? Math.abs(dx) + Math.abs(dy) * 2 : Math.abs(dy) + Math.abs(dx) * 2;
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  if (best) best.focus();
});

searchForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const q = searchInput.value.trim();
  if (!q) return;
  clearTimeout(suggestTimer);
  suggestSeq += 1;
  addRecent(q);
  closeSuggest();
  searchInput.blur();
  location.hash = smartMode
    ? `#/search?q=${encodeURIComponent(q)}&smart=1`
    : `#/search?q=${encodeURIComponent(q)}`;
});

smartToggle.addEventListener("click", () => {
  smartMode = !smartMode;
  smartToggle.setAttribute("aria-pressed", String(smartMode));
  localStorage.setItem("abyss:smart", smartMode ? "1" : "0");
  toast(smartMode ? "Smart search on" : "Smart search off");
});

const mobileNav = () => window.matchMedia("(max-width: 1080px)").matches;
const syncNavInert = () => {
  navLinks.inert = mobileNav() && navLinks.dataset.open !== "true";
};

navMenu.addEventListener("click", () => {
  const open = navLinks.dataset.open === "true";
  const next = !open;
  navLinks.dataset.open = String(next);
  navMenu.setAttribute("aria-expanded", String(next));
  navLinks.inert = mobileNav() && !next;
});
mobileSearch?.addEventListener("click", () => {
  const open = !document.body.classList.contains("search-open");
  document.body.classList.toggle("search-open", open);
  mobileSearch.setAttribute("aria-expanded", String(open));
  if (open) setTimeout(() => searchInput.focus(), 30);
});
function closeSearch() {
  document.body.classList.remove("search-open");
  mobileSearch?.setAttribute("aria-expanded", "false");
}

function closeMenu() {
  navLinks.dataset.open = "false";
  navMenu.setAttribute("aria-expanded", "false");
  navLinks.inert = mobileNav();
  closeSearch();
}
syncNavInert();
window.addEventListener("resize", syncNavInert);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && navLinks.dataset.open === "true") closeMenu();
  if (e.key === "Escape" && document.body.classList.contains("search-open")) closeSearch();
});
document.addEventListener("click", (e) => {
  if (navLinks.dataset.open === "true" && !e.target.closest(".nav")) closeMenu();
  if (document.body.classList.contains("search-open") && !e.target.closest(".nav")) closeSearch();
});

/* Player shortcuts: space, ←/→ seek, f fullscreen, m mute, p PiP, n next episode. */
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openPalette();
    return;
  }
  if (e.target.closest("input, textarea, select, [contenteditable]")) return;
  if (e.key === "?") {
    e.preventDefault();
    openShortcuts();
    return;
  }
  const v = document.getElementById("video");
  if (!v) return;
  switch (e.key.toLowerCase()) {
    case " ":
      e.preventDefault();
      v.paused ? v.play().catch(() => {}) : v.pause();
      break;
    case "arrowright":
      e.preventDefault();
      v.currentTime = Math.min(v.duration || 1e9, v.currentTime + 10);
      break;
    case "arrowleft":
      e.preventDefault();
      v.currentTime = Math.max(0, v.currentTime - 10);
      break;
    case "f":
      document.getElementById("player")?.requestFullscreen?.();
      break;
    case "m":
      v.muted = !v.muted;
      break;
    case "p":
      togglePip(v);
      break;
    case "n":
      document.getElementById("nextEpBtn")?.click();
      break;
  }
});

/* Prefetch item metadata on hover so the title page opens instantly. */
const prefetched = new Set();
document.addEventListener("pointerover", (e) => {
  const a = e.target.closest("[data-card]");
  if (!a) return;
  const cid = a.dataset.card;
  if (!cid || prefetched.has(cid) || itemCache.has(cid)) return;
  prefetched.add(cid);
  fetch(`/api/item?id=${encodeURIComponent(cid)}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d?.item) remember(d.item); })
    .catch(() => {});
});

window.addEventListener("hashchange", route);

/* init */
smartToggle.setAttribute("aria-pressed", String(smartMode));

migrateLegacy();
paintProfile();
applyCueStyle();
syncStart();

let readerProgressFrame = 0;
function paintReaderProgress() {
  const bar = document.querySelector("#readerProgress i");
  if (!bar) return;
  const max = document.documentElement.scrollHeight - window.innerHeight;
  const progress = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
  bar.style.transform = `scaleX(${progress})`;
}
document.addEventListener("scroll", () => {
  if (!document.getElementById("readerProgress") || readerProgressFrame) return;
  readerProgressFrame = requestAnimationFrame(() => {
    readerProgressFrame = 0;
    paintReaderProgress();
  });
}, { passive: true });
window.addEventListener("resize", paintReaderProgress);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

route();











