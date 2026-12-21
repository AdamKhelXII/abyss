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
  if (img.closest(".manga-page")) return;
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

/* Inline on*="" handlers are blocked by the CSP (script-src 'self'), so small
   page actions go through data-action instead. */
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-action]");
  if (!el) return;
  if (el.dataset.action === "reload") location.reload();
  else if (el.dataset.action === "focus") document.getElementById(el.dataset.target || "")?.focus();
});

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

function removeRecent(q) {
  try { localStorage.setItem(pk("recent"), JSON.stringify(getRecent().filter((x) => x !== q))); } catch {}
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
      rating: item.rating || "",
      at: Date.now(),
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
  const kindLabel = item.type === "series" ? "Series" : item.type === "anime" ? "Anime" : "Movie";
  const clean = cleanTitle(item);
  const sub = [kindLabel, clean.year].filter(Boolean).join(" · ");
  return `
    <a class="card" href="#/title/${encodeURIComponent(item.id)}" data-card="${esc(item.id)}">
      <div class="card__img">
        ${rank ? `<span class="card__rank">${rank}</span>` : ""}
        <img src="${esc(poster)}" ${poster === "/favicon.svg" ? "" : posterSet(item)} alt="${esc(clean.name)}" loading="lazy" decoding="async" width="342" height="513"
             />
        ${rate && !rank ? `<span class="card__rate">${rate.toFixed(1)}</span>` : ""}
      </div>
      <div class="card__body">
        <p class="card__name" dir="auto">${esc(clean.name)}</p>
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
        <p class="card__sub">${p.type === "series" ? `S${p.season || 1} · E${p.episode || 1}` : pct ? `${pct}% watched` : "Start watching"}</p>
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
          ${moreHref ? `<a class="sect__more" href="${moreHref}">View all →</a>` : ""}
        </div>
        <div class="rail">${items.map(card).join("")}</div>
      </div>
    </section>`;
}

/* ---------------------------------------------------------- hero */

/* Size the backdrop to the screen: a phone was downloading the 1280px desktop image. */
function heroWidth() {
  const px = Math.min(window.innerWidth || 1280, 1920) * Math.min(window.devicePixelRatio || 1, 2);
  return [640, 960, 1280, 1920].find((w) => w >= px * 0.85) || 1920;
}

function setHeroImage(bg, item) {
  const candidates = [
    hi(item.background || "", "large"),
    hi(item.background || "", "medium"),
    hi(item.poster || "", "large"),
  ].filter(Boolean).map((u) => cdnImg(u, heroWidth(), 78));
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
    ${window.matchMedia("(min-width: 821px)").matches ? `<a class="hero__poster" href="#/title/${encodeURIComponent(item.id)}" aria-label="${esc(displayName(item.name))}">
      <img src="${esc(cdnImg(hi(posterOf(item), "large"), 460, 80))}" alt="${esc(displayName(item.name))}" width="460" height="690" loading="eager" fetchpriority="high" decoding="async" />
    </a>` : ""}`;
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
            <span class="spotlight__kicker">Spotlight</span>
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
          <a class="sect__more" href="#/sources">Full list →</a>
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
  rails.innerHTML = ["Top 10", "Trending movies", "Popular series", "New Arabic movies"].map((t) => `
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
          <div class="sect__head"><h2 class="sect__title">My list <span class="sect__note">Saved</span></h2><a class="sect__more" href="#/list">Open my list →</a></div>
          <div class="rail">${savedList.map((p) => card({ ...p, year: p.year })).join("")}</div>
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
            <a class="read-teaser__card" href="#/read?tab=comic"><span class="eyebrow">COMICS</span><strong>DC, Marvel & indie issues</strong><small>XOXO Comics · English</small></a>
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

  rails.innerHTML = [
    continueRail,
    listRail,
    `<div id="homeTop"></div>`,
    recRail,
    `<div id="homeShelvesA"></div>`,
    `<div id="homeSpot"></div>`,
    `<div id="homeShelvesB"></div>`,
    readRail,
    sourcesBand(),
  ].join("");

  renderShelves(document.getElementById("homeTop"), ["top10"]);
  const [firstShelves] = await Promise.all([
    renderShelves(document.getElementById("homeShelvesA"), ["trendingMovies", "popularSeries", "arabicMovies", "arabicSeries"]),
    renderShelves(document.getElementById("homeShelvesB"), ["animeNew", "ramadan", "korean", "turkishAr", "topMovies"]),
  ]);

  // One spotlight between the two groups: a title with real artwork and a synopsis.
  const spotItem = [...wTrend, ...firstShelves.flat()].find(
    (it) => it && it.id !== hero?.id && it.background && (it.description || "").length > 50,
  );
  const spotHost = document.getElementById("homeSpot");
  if (spotHost && spotItem) {
    spotHost.innerHTML = spotlightSection(spotItem);
    spotHost.querySelector("[data-spot]")?.addEventListener("click", () => stash(spotItem));
  }
}

/* ---------------------------------------------------------- shelves */

/* Rows are grouped by what they are, not by which site they came from. One shelf
   can merge several catalog rows; duplicates across sources are dropped. */
const SHELVES = {
  top10: { title: "Top 10", note: "This week", rows: [["world_trending", "movie"]], rank: true, limit: 10 },
  trendingMovies: { title: "Trending movies", note: "This week", rows: [["world_trending", "movie"]], only: "Movie", more: "#/browse/movie" },
  nowPlaying: { title: "In cinemas now", rows: [["world_now_playing", "movie"]] },
  popularMovies: { title: "Popular movies", rows: [["world_popular_movies", "movie"]], more: "#/browse/movie?view=all" },
  topMovies: { title: "Top rated movies", note: "All time", rows: [["world_top_movies", "movie"]], rank: true, limit: 20, more: "#/browse/movie?view=all&sort=rating" },
  upcoming: { title: "Coming soon", rows: [["world_upcoming", "movie"]] },
  indian: { title: "Indian cinema", rows: [["world_indian", "movie"]], more: "#/browse/movie?view=all&lang=hi" },
  arabicCinema: { title: "Arabic cinema", note: "Festival & international", rows: [["world_arabic_intl", "movie"]] },
  trendingSeries: { title: "Trending series", note: "This week", rows: [["world_trending", "movie"]], only: "Series", more: "#/browse/series" },
  popularSeries: { title: "Popular series", rows: [["world_popular_tv", "series"]], more: "#/browse/series" },
  airing: { title: "New episodes today", rows: [["world_airing_tv", "series"]] },
  topSeries: { title: "Top rated series", note: "All time", rows: [["world_top_tv", "series"]], rank: true, limit: 20, more: "#/browse/series?view=all&sort=rating" },
  korean: { title: "Korean drama", rows: [["world_korean", "series"]], more: "#/browse/series?view=all&lang=ko" },
  turkish: { title: "Turkish drama", rows: [["world_turkish", "series"]], more: "#/browse/series?view=all&lang=tr" },
  arabicMovies: {
    title: "New Arabic movies", more: "#/browse/arabic?view=all", script: "arabic",
    rows: [["arabic_latest_movies", "movie"], ["akwam_arabic_movies", "movie"], ["ako_arabic_movies", "movie"], ["src_aflaam_movies", "movie"], ["src_akwam_movies", "movie"], ["src_cinemana_movies", "movie"]],
  },
  subbedMovies: {
    title: "New with Arabic subtitles", note: "International films", script: "latin",
    rows: [["arabic_latest_movies", "movie"], ["src_aflaam_movies", "movie"], ["src_egybet_movies", "movie"], ["src_myseed_movies", "movie"], ["src_akwam_movies", "movie"]],
  },
  arabicSeries: {
    title: "New Arabic series", more: "#/browse/arabic?view=all&type=series", script: "arabic",
    rows: [["arabic_latest_series", "series"], ["akwam_arabic_series", "series"], ["ako_arabic_series", "series"], ["src_akwam_series", "series"], ["src_cinemana_series", "series"], ["src_aflaam_series", "series"]],
  },
  ramadan: {
    title: "Ramadan & Gulf drama", more: "#/browse/arabic",
    rows: [["alooy_arabic_ramadan", "series"], ["alooy_gulf_ramadan", "series"], ["ako_ramadan", "series"], ["src_shahidwbas_series", "series"]],
  },
  turkishAr: {
    title: "Turkish series", note: "Arabic subtitles", more: "#/browse/arabic",
    rows: [["src_3isk_series", "series"], ["src_krmzy_series", "series"], ["alooy_turkish_series", "series"], ["ako_turkish", "series"]],
  },
  asianAr: {
    title: "Asian drama", note: "Arabic subtitles",
    rows: [["src_aia2tv_series", "series"], ["src_qdrama_series", "series"], ["src_lodynet_series", "series"]],
  },
  arabicClassics: { title: "Arabic classics", note: "Golden age", rows: [["ako_classic_movies", "movie"]] },
  animeNew: {
    title: "New anime episodes", note: "Arabic subtitles", more: "#/browse/anime",
    rows: [["src_anim3rb_series", "series"], ["src_witanime_series", "series"], ["src_anime4up_series", "series"], ["src_animephoenix_series", "series"], ["src_animerco_series", "series"], ["ako_anime", "series"]],
  },
  animeTrending: { title: "Trending anime", note: "Worldwide", rows: [["anilist_trending", "series"]] },
  animePopular: { title: "Most popular anime", rows: [["anilist_popular", "series"]], more: "#/browse/anime?view=all" },
  animeTop: { title: "Top rated anime", note: "All time", rows: [["anilist_top", "series"]], rank: true, limit: 20, more: "#/browse/anime?view=all&sort=rating" },
  animeAction: { title: "Action anime", rows: [["anilist_action", "series"]], more: "#/browse/anime?view=all&genre=action" },
  animeRomance: { title: "Romance anime", rows: [["anilist_romance", "series"]], more: "#/browse/anime?view=all&genre=romance" },
  animeComedy: { title: "Comedy anime", rows: [["anilist_comedy", "series"]], more: "#/browse/anime?view=all&genre=comedy" },
  animeFantasy: { title: "Fantasy anime", rows: [["anilist_fantasy", "series"]], more: "#/browse/anime?view=all&genre=fantasy" },
  cartoons: {
    title: "Arabic-dubbed cartoons", note: "Classics",
    rows: [["krtoon_cartoon_network", "series"], ["krtoon_new_series", "series"], ["krtoon_classic_series", "series"], ["krtoon_classic_movies", "movie"]],
  },
};

function dedupeKey(it) {
  return `${cleanTitle(it).name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")}|${kindOf(it)}`;
}

async function loadShelf(def) {
  const lists = await Promise.all(def.rows.map(([id, type]) => getCatalog({ id, type })));
  // Interleave sources so one site doesn't fill the whole shelf.
  const merged = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) for (const list of lists) if (list[i]) merged.push(list[i]);
  const seen = new Set();
  return merged.filter((it) => {
    if (!it?.id || (def.only && kindOf(it) !== def.only)) return false;
    // Arabic sites also post subtitled Hollywood films: split them by title script.
    if (def.script === "arabic" && !ARABIC.test(displayName(it.name))) return false;
    if (def.script === "latin" && ARABIC.test(displayName(it.name))) return false;
    const k = dedupeKey(it);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, def.limit || 24);
}

function shelfHtml(def, items) {
  if (!items.length) return "";
  return `
    <section class="sect">
      <div class="wrap">
        <div class="sect__head">
          <h2 class="sect__title">${esc(def.title)} ${def.note ? `<span class="sect__note">${esc(def.note)}</span>` : ""}</h2>
          ${def.more ? `<a class="sect__more" href="${def.more}">See all →</a>` : ""}
        </div>
        <div class="rail">${items.map((it, i) => card(it, def.rank ? { rank: i + 1 } : {})).join("")}</div>
      </div>
    </section>`;
}

/* Paint skeletons for every shelf, then fill each as its rows arrive; empty shelves vanish. */
function renderShelves(host, keys) {
  host.innerHTML = keys.map((key, i) => {
    const def = SHELVES[key];
    return `<div data-shelf="${i}"><section class="sect"><div class="wrap"><div class="sect__head"><h2 class="sect__title">${esc(def.title)}</h2></div>${skeletonRail()}</div></section></div>`;
  }).join("");
  return Promise.all(keys.map(async (key, i) => {
    const slot = host.querySelector(`[data-shelf="${i}"]`);
    try {
      const items = await loadShelf(SHELVES[key]);
      items.forEach(remember);
      if (slot) slot.outerHTML = shelfHtml(SHELVES[key], items);
      return items;
    } catch {
      slot?.remove();
      return [];
    }
  }));
}

/* ---------------------------------------------------------- browse */

const GROUPS = {
  movie: {
    title: "Movies", lead: "New releases, all-time favourites and films from every country.",
    shelves: ["trendingMovies", "nowPlaying", "popularMovies", "topMovies", "upcoming", "indian", "arabicCinema"],
  },
  series: {
    title: "Series", lead: "What everyone is watching, what airs today, and the best shows ever made.",
    shelves: ["trendingSeries", "popularSeries", "airing", "topSeries", "korean", "turkish"],
  },
  arabic: {
    title: "Arabic", lead: "Arabic films and series, Ramadan drama, and Turkish and Asian series with Arabic subtitles.",
    shelves: ["arabicMovies", "arabicSeries", "ramadan", "turkishAr", "asianAr", "subbedMovies", "arabicClassics", "arabicCinema"],
  },
  anime: {
    title: "Anime", lead: "New episodes with Arabic subtitles, worldwide charts, and the classics.",
    shelves: ["animeNew", "animeTrending", "animePopular", "animeTop", "animeAction", "animeRomance", "animeComedy", "animeFantasy", "cartoons"],
  },
};

const GENRE_CHIPS = [["", "All"], ["action", "Action"], ["comedy", "Comedy"], ["drama", "Drama"], ["romance", "Romance"], ["thriller", "Thriller"], ["crime", "Crime"], ["horror", "Horror"], ["sci-fi", "Sci-Fi"], ["fantasy", "Fantasy"], ["mystery", "Mystery"], ["adventure", "Adventure"], ["animation", "Animation"], ["family", "Family"], ["documentary", "Documentary"]];

async function viewBrowse(group) {
  const meta = GROUPS[group] || GROUPS.movie;
  setPageMeta(meta.title, meta.lead);
  const isArabic = group === "arabic";
  const showYear = group !== "anime";
  const showLang = group !== "anime" && !isArabic;
  const urlParams = new URLSearchParams((location.hash.split("?")[1] || ""));
  const lib = {
    type: isArabic ? (urlParams.get("type") === "series" ? "series" : "movie") : "",
    genre: urlParams.get("genre") || "",
    decade: urlParams.get("decade") || "",
    lang: isArabic ? "ar" : (urlParams.get("lang") || ""),
    sort: urlParams.get("sort") || "popular",
  };
  // The Arabic page browses the movie or series library with Arabic as the language.
  const libGroup = () => (isArabic ? lib.type : group);
  const featured = !urlParams.get("view") && !urlParams.get("genre") && !urlParams.get("decade") && !urlParams.get("lang") && !urlParams.get("sort");
  const genreChips = GENRE_CHIPS.map(([v, l]) => {
    const on = !featured && lib.genre === v;
    return `<a class="chip${on ? " is-on" : ""}" href="#/browse/${group}?view=all${v ? `&genre=${v}` : ""}${isArabic && lib.type === "series" ? "&type=series" : ""}" data-genre="${v}"${on ? ' aria-current="true"' : ""}>${l}</a>`;
  }).join("");
  const head = `
      <header class="pagehead pagehead--hub">
        <h1>${esc(meta.title)}</h1>
        <p>${esc(meta.lead)}</p>
      </header>
      <nav class="hubtabs" aria-label="${esc(meta.title)} views">
        <a href="#/browse/${group}"${featured ? ' aria-current="page"' : ""}>Featured</a>
        <a href="#/browse/${group}?view=all"${featured ? "" : ' aria-current="page"'}>All titles</a>
        <a href="#/surprise${group === "anime" ? "/anime" : ""}" class="hubtabs__aside">Surprise me</a>
      </nav>
      <div class="genrechips" role="list" aria-label="Genres">${genreChips}</div>`;

  if (featured) {
    app.innerHTML = `<div class="wrap">${head}</div><div id="hubShelves" class="hubshelves"></div>`;
    await renderShelves(document.getElementById("hubShelves"), meta.shelves);
    return;
  }
  let page = 0;
  let loaded = 0;
  let queue = [];
  let loading = false;
  let finished = false;
  let loadToken = 0;
  const seen = new Set();
  const filtered = () => !!(lib.genre || lib.decade || (!isArabic && lib.lang) || lib.sort !== "popular");

  const options = (list, current = "") =>
    list.map(([value, label]) => `<option value="${value}"${value === current ? " selected" : ""}>${label}</option>`).join("");

  app.innerHTML = `
    <div class="wrap">
      ${head}
      <div class="librarybar">
        <div class="librarybar__row">
          ${isArabic ? `<div class="librarybar__types" id="libTypes">
            ${[["movie", "Movies"], ["series", "Series"]].map(([v, l]) => `<button class="chip${lib.type === v ? " is-on" : ""}" data-type="${v}" aria-pressed="${lib.type === v}" type="button">${l}</button>`).join("")}
          </div>` : ""}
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
        </div>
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
    document.querySelectorAll(".genrechips .chip").forEach((c) => {
      const on = c.dataset.genre === lib.genre;
      c.classList.toggle("is-on", on);
      if (on) c.setAttribute("aria-current", "true"); else c.removeAttribute("aria-current");
    });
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
    count.textContent = `${loaded}${queue.length || !finished ? "+" : ""} ${loaded === 1 ? "title" : "titles"}`;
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
        ? `/api/library?group=${libGroup()}&page=${page + 1}&type=${encodeURIComponent(lib.type)}&genre=${encodeURIComponent(lib.genre)}&decade=${encodeURIComponent(lib.decade)}&lang=${encodeURIComponent(lib.lang)}&sort=${encodeURIComponent(lib.sort)}`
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
          grid.innerHTML = `<div class="empty" style="grid-column:1/-1"><h2>No titles match these filters</h2><p>Try another genre or decade, or clear the filters.</p><button class="btn btn--ghost btn--sm" id="emptyClear">Clear filters</button></div>`;
          document.getElementById("emptyClear")?.addEventListener("click", () => {
            lib.genre = lib.decade = "";
            if (!isArabic) lib.lang = "";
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
    const params = new URLSearchParams({ view: "all" });
    for (const key of ["genre", "decade"]) if (lib[key]) params.set(key, lib[key]);
    if (!isArabic && lib.lang) params.set("lang", lib.lang);
    if (isArabic && lib.type === "series") params.set("type", "series");
    if (lib.sort !== "popular") params.set("sort", lib.sort);
    try {
      history.replaceState(null, "", `#/browse/${group}?${params}`);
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
  document.querySelectorAll(".genrechips .chip").forEach((chip) => {
    chip.addEventListener("click", (e) => {
      e.preventDefault();
      lib.genre = chip.dataset.genre;
      reload();
    });
  });
  bind("libDecade", "decade");
  bind("libLang", "lang");
  bind("libSort", "sort");
  document.querySelectorAll("#libTypes .chip").forEach((btn) => {
    btn.addEventListener("click", () => { lib.type = btn.dataset.type; syncUI(); reload(); });
  });
  clearBtn?.addEventListener("click", () => {
    lib.genre = lib.decade = "";
    if (!isArabic) lib.lang = "";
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
    year: params.get("year") || "",
    genre: params.get("genre") || "",
  };
  // Kind and sort are applied in the browser, so switching them is instant.
  const state = {
    kind: ["Movie", "Series", "Anime"].includes(params.get("kind")) ? params.get("kind") : "",
    sort: ["new", "top", "az"].includes(params.get("sort")) ? params.get("sort") : "",
  };
  const opts = (list, cur) => list.map(([v, l]) => `<option value="${v}"${v === cur ? " selected" : ""}>${l}</option>`).join("");

  app.innerHTML = `
    <div class="wrap searchpage">
      <header class="pagehead pagehead--search">
        <span class="eyebrow">${smart ? "Smart search" : "Search"}</span>
        <h1 dir="auto">${query ? `“${esc(query)}”` : "Search"}</h1>
        <p id="searchSummary">${query ? "Searching every catalog…" : "Type a title, an actor, or describe what you feel like watching."}</p>
      </header>
      <div class="searchbar">
        <div class="chips" id="kindTabs"></div>
        <div class="searchbar__tools">
          <label class="resultsbar__sort">Genre
            <select id="sGenre" class="region">${opts([["", "Any"], ...GENRE_CHIPS.slice(1)], filters.genre)}</select>
          </label>
          <label class="resultsbar__sort">Year
            <select id="sYear" class="region">${opts([["", "Any"], ["2026", "2026"], ["2025", "2025"], ["2020s", "2020s"], ["2010s", "2010s"], ["2000s", "2000s"], ["1990s", "1990s"]], filters.year)}</select>
          </label>
          <label class="resultsbar__sort">Sort
            <select id="sSort" class="region">${opts([["", "Best match"], ["new", "Newest"], ["top", "Top rated"], ["az", "A–Z"]], state.sort)}</select>
          </label>
        </div>
      </div>
      <div id="intents"></div>
      <div id="searchBody"><div class="grid">${Array.from({ length: 12 }, () => '<div class="sk sk--card" style="width:auto"></div>').join("")}</div></div>
    </div>`;

  const body = document.getElementById("searchBody");
  const summary = document.getElementById("searchSummary");
  const kindTabs = document.getElementById("kindTabs");
  const href = (next = {}) => searchHref(query, smart, { ...filters, ...state, ...next });
  for (const [id, key] of [["sGenre", "genre"], ["sYear", "year"]]) {
    document.getElementById(id).addEventListener("change", (e) => { location.hash = href({ [key]: e.target.value }); });
  }

  if (query.length < 2) {
    document.querySelector(".searchbar").hidden = true;
    body.innerHTML = `<div class="empty"><h2>Type at least 2 characters</h2><p>Try the original or English title.</p></div>`;
    return;
  }

  let items = [];
  let people = [];
  const yearOf = (it) => Number(String(cleanTitle(it).year || it.releaseInfo || "").slice(0, 4)) || 0;
  const sorters = {
    new: (a, b) => yearOf(b) - yearOf(a),
    top: (a, b) => (num(b.rating) || 0) - (num(a.rating) || 0),
    az: (a, b) => cleanTitle(a).name.localeCompare(cleanTitle(b).name),
  };
  const normal = (v) => String(v || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

  const topResult = (it) => {
    const c = cleanTitle(it);
    const rate = num(it.rating);
    const meta = [kindOf(it), c.year, rate ? `★ ${rate.toFixed(1)}` : "", englishGenres(it.genres || []).slice(0, 2).join(", ")].filter(Boolean);
    return `
      <a class="topresult" href="#/title/${encodeURIComponent(it.id)}" data-card="${esc(it.id)}">
        <span class="topresult__poster"><img src="${esc(posterSrc(it) || "/favicon.svg")}" alt="" loading="eager" decoding="async" /></span>
        <span class="topresult__copy">
          <span class="eyebrow">Top result</span>
          <strong dir="auto">${esc(c.name)}</strong>
          <span class="topresult__meta">${meta.map(esc).join(" · ")}</span>
          ${it.description ? `<span class="topresult__desc" dir="auto">${esc(it.description)}</span>` : ""}
          <span class="btn btn--sm">View details</span>
        </span>
      </a>`;
  };

  const paint = () => {
    const counts = { "": items.length, Movie: 0, Series: 0, Anime: 0 };
    items.forEach((it) => { counts[kindOf(it)] += 1; });
    if (state.kind && !counts[state.kind]) state.kind = "";
    kindTabs.innerHTML = [["", "All"], ["Movie", "Movies"], ["Series", "Series"], ["Anime", "Anime"]]
      .filter(([k]) => !k || counts[k])
      .map(([k, l]) => `<button class="chip${state.kind === k ? " is-on" : ""}" type="button" data-kind="${k}" aria-pressed="${state.kind === k}">${l} <span class="chip__n">${counts[k]}</span></button>`).join("");
    kindTabs.querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => {
      state.kind = b.dataset.kind;
      try { history.replaceState(null, "", href()); } catch {}
      paint();
    }));

    let shown = state.kind ? items.filter((it) => kindOf(it) === state.kind) : items;
    if (state.sort) shown = [...shown].sort(sorters[state.sort]);
    // A clear title match gets a feature card above the grid.
    const q = normal(query);
    const lead = !state.sort && shown[0] && [shown[0].name, shown[0].original, cleanTitle(shown[0]).name].some((n) => normal(n) === q || (q.length > 3 && normal(n).startsWith(q)))
      ? shown[0] : null;
    const rest = lead ? shown.slice(1) : shown;
    summary.textContent = `${items.length} ${items.length === 1 ? "title" : "titles"}${people.length ? ` and ${people.length} ${people.length === 1 ? "person" : "people"}` : ""}${items.length >= 80 ? " · showing the best matches" : ""}`;
    body.innerHTML = `${lead ? topResult(lead) : ""}${peopleRail(people)}${rest.length ? `<div class="grid">${rest.map(card).join("")}</div>` : ""}`;
  };

  document.getElementById("sSort").addEventListener("change", (e) => {
    state.sort = e.target.value;
    try { history.replaceState(null, "", href()); } catch {}
    if (items.length) paint();
  });

  try {
    const qs = new URLSearchParams({ q: query });
    if (filters.year) qs.set("year", filters.year);
    if (filters.genre) qs.set("genre", filters.genre);

    // Smart mode takes a few seconds: show plain results first, then upgrade.
    if (smart) {
      api(`/api/search?${qs}`).then((quick) => {
        if (body.dataset.smartDone) return;
        const quickItems = (quick.items || []).filter(kidSafe);
        if (!quickItems.length) return;
        quickItems.forEach(remember);
        items = quickItems;
        people = quick.people || [];
        paint();
        summary.textContent += " · smart ranking still working…";
      }).catch(() => {});
    }

    const data = smart ? await api(`/api/smart-search?${qs}`) : await api(`/api/search?${qs}`);
    body.dataset.smartDone = "1";
    if (smart) document.getElementById("intents").innerHTML = renderIntents(data);

    items = (data.items || []).filter(kidSafe);
    items.forEach(remember);
    people = data.people || [];
    if (!items.length) {
      const hasFilters = Boolean(filters.year || filters.genre);
      kindTabs.innerHTML = "";
      summary.textContent = people.length ? "No titles, but we found people with that name." : "Nothing found.";
      body.innerHTML = `${peopleRail(people)}
        <div class="empty">
          <h2>${people.length ? "No titles match" : `No results for “${esc(query)}”`}</h2>
          <p>${hasFilters ? "Clear the filters, or try another spelling of the name." : "Try the original or English name, an actor, or describe it with Smart search."}</p>
          <div class="empty__actions">
            ${hasFilters ? `<a class="btn btn--ghost btn--sm" href="${searchHref(query, smart, {})}">Clear filters</a>` : ""}
            ${smart ? "" : `<a class="btn btn--ghost btn--sm" href="${searchHref(query, true, {})}">Try Smart search</a>`}
            <a class="btn btn--ghost btn--sm" href="#/browse/movie">Browse movies</a>
          </div>
        </div>`;
      return;
    }
    paint();
  } catch {
    summary.textContent = "";
    body.innerHTML = `<div class="empty"><h2>Search failed</h2><p>Check the connection and try again.</p><button class="btn btn--ghost btn--sm" id="searchRetry" type="button" style="margin-top:12px">Try again</button></div>`;
    document.getElementById("searchRetry")?.addEventListener("click", () => route());
  }
}

function searchHref(q, smart, filters) {
  const p = new URLSearchParams({ q });
  if (smart) p.set("smart", "1");
  for (const k of ["kind", "year", "genre", "sort"]) if (filters[k]) p.set(k, filters[k]);
  return `#/search?${p.toString()}`;
}

function renderIntents(data) {
  const p = data.parsed || {};
  const chips = [];
  (p.titles || []).slice(0, 3).forEach((t) => chips.push(["Title", t]));
  if (p.person) chips.push(["Person", p.person]);
  if (p.type && p.type !== "any") chips.push(["Type", p.type]);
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
              <small>${esc(ep.air || "")}${ep.runtime ? ` · ${ep.runtime} min` : ""}</small>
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
    ? `<a class="sect__more" href="${esc(d.link)}" target="_blank" rel="noopener">Details on JustWatch →</a>`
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
  let started = false;

  const qualityKey = `abyss:q:${id}`;
  const keyOf = (s) => `${s.provider}|${s.quality}|${s.type}`;
  const remembered = localStorage.getItem(qualityKey);

  const PNAME = { egydead: "EgyDead", egybest: "EgyBest", anicli: "ani-cli Arabic" };
  const PRANK = { egydead: 0, egybest: 1, anicli: 2 };
  let list = [];

  const render = (autoplay = false) => {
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
    if (!groups.length) return;

    hint.textContent = `${list.length} ${list.length === 1 ? "direct link" : "direct links"}`;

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
      play(list[i]);
      try { localStorage.setItem(qualityKey, keyOf(list[i])); } catch {}
      started = true;
      if (fromUser) btn.scrollIntoView({ block: "nearest" });
    };

    box.querySelectorAll(".source").forEach((btn) => {
      btn.addEventListener("click", () => activate(btn));
    });

    if (keep) {
      const same = box.querySelector(`.source[data-kind="${keep.split(":")[0]}"][data-i="${keep.split(":")[1]}"]`);
      if (same) { same.setAttribute("aria-pressed", "true"); return; }
    }

    if (autoplay && !started && list.length) {
      const memIdx = list.findIndex((s) => keyOf(s) === remembered);
      const idx = memIdx >= 0 ? memIdx : 0;
      const btn = box.querySelector(`.source[data-kind="direct"][data-i="${idx}"]`);
      if (btn) activate(btn, false);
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
    if (!next) return;
    stalled.add(next.dataset.i);
    toast("Source is slow — Trying another source…");
    next.click();
  });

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
        render(!started);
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
    render(!started);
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
        render(!started);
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
        <input id="pPin" placeholder="PIN (optional)" inputmode="numeric" maxlength="4" />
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
      <div class="setting"><span>Backup<small class="setting__hint">List, history, profiles and settings as one file</small></span>
        <span class="setting__pair">
          <button class="btn btn--ghost btn--sm" id="exportData" type="button">Export</button>
          <label class="btn btn--ghost btn--sm" for="importData">Import</label>
          <input id="importData" type="file" accept="application/json,.json" class="sr" />
        </span>
      </div>
      <div class="setting"><span>Pages</span>
        <span class="settings-links"><a href="#/list">My list</a> · <a href="#/history">History</a> · <a href="#/calendar">Calendar</a> · <a href="#/sources">Sources</a></span>
      </div>
    </div>`;

  let close = () => el.remove();
  close = wireDialog(el);
  el.addEventListener("click", (e) => { if (e.target === el) close(); });
  el.querySelector(".modal__close").addEventListener("click", close);

  el.querySelector("#exportData").addEventListener("click", exportData);
  el.querySelector("#importData").addEventListener("change", (e) => importData(e.target.files?.[0]));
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
    return `<div class="empty"><h2>History is empty</h2><p>Start watching for any title to appear here.</p><a class="btn" href="#/browse/movie" style="margin-top:14px">Browse</a></div>`;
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
      <input id="paletteInput" placeholder="Search or type a command… (Esc to close)" autocomplete="off" />
      <div class="palette__list" id="paletteList"></div>
    </div>`;
  document.body.appendChild(el);

  const input = el.querySelector("#paletteInput");
  const list = el.querySelector("#paletteList");
  const commands = [
    { label: "Home", hint: "Go to", href: "#/" },
    { label: "My list", hint: "Go to", href: "#/list" },
    { label: "Surprise me", hint: "Random pick", href: "#/surprise" },
    { label: "Surprise me with anime", hint: "Random pick", href: "#/surprise/anime" },
    { label: "Movies", hint: "Browse", href: "#/browse/movie" },
    { label: "Series", hint: "Browse", href: "#/browse/series" },
    { label: "Arabic", hint: "Browse", href: "#/browse/arabic" },
    { label: "Anime", hint: "Browse", href: "#/browse/anime" },
    { label: "Read", hint: "Library", href: "#/read" },
    { label: "Calendar", hint: "Go to", href: "#/calendar" },
    { label: "Watch history", hint: "Go to", href: "#/history" },
    { label: "Settings", hint: "Open", run: () => openSettings() },
    { label: "Profiles", hint: "Open", run: () => openProfiles() },
    { label: "Keyboard shortcuts", hint: "Open", run: () => openShortcuts() },
    { label: "Sources", hint: "Go to", href: "#/sources" },
  ];
  let items = [];
  let idx = -1;

  const render = (rows) => {
    items = rows;
    idx = -1;
    list.innerHTML = rows.map((r, i) => r.label
      ? `<button class="suggest__row suggest__row--cmd" data-i="${i}" type="button"><span><b>${esc(r.label)}</b></span><small>${esc(r.hint || "")}</small></button>`
      : `<button class="suggest__row" data-i="${i}" type="button">
           <i class="suggest__thumb"><img src="${esc(cdnImg(posterOf(r), 92, 60))}" alt="" loading="lazy" /></i>
           <span><b dir="auto">${esc(displayName(r.name))}</b><small>${esc([kindOf(r), r.year].filter(Boolean).join(" · "))}</small></span>
         </button>`).join("");
    list.querySelectorAll(".suggest__row").forEach((b) => {
      b.addEventListener("click", () => choose(Number(b.dataset.i)));
    });
  };

  const choose = (i) => {
    const it = items[i];
    if (!it) return;
    el.remove();
    if (it.run) it.run();
    else if (it.href) location.hash = it.href;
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
    const lower = q.toLowerCase();
    const matched = commands.filter((c) => c.label.toLowerCase().includes(lower));
    if (q.length < 2) return render(q ? matched : commands);
    render(matched);
    timer = setTimeout(async () => {
      try {
        const d = await api(`/api/suggest?q=${encodeURIComponent(q)}`);
        if (input.value.trim() !== q) return;
        let titles = (d.items || []).filter(kidSafe);
        // A command matched: only keep titles that really contain the text.
        if (matched.length) titles = titles.filter((it) => `${it.name} ${it.original || ""}`.toLowerCase().includes(lower));
        render([...matched, ...titles.slice(0, 8)]);
      } catch {}
    }, 140);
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
    list.querySelectorAll(".suggest__row").forEach((b, i) => {
      b.classList.toggle("is-active", i === idx);
      if (i === idx) b.scrollIntoView({ block: "nearest" });
    });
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
          <h1 class="party__title">${esc(p.title)}</h1>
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
            <p>${p.type === "series" && p.season && p.episode ? `Season ${esc(p.season)} · Episode ${esc(p.episode)} · ` : ""}Playback is synced for everyone</p>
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
            ${list.map(([, name, tag, href]) => href
              ? `<a class="srcitem" href="${esc(href)}" target="_blank" rel="noopener"><b>${esc(name)}</b><span>${esc(tag)}</span></a>`
              : `<div class="srcitem"><b>${esc(name)}</b><span>${esc(tag)}</span></div>`).join("")}
          </div>
        </section>`).join("")}
    </div>`;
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
const READ_TABS = [["all", "Everything"], ["novel", "Novels"], ["manga", "Manga"], ["comic", "Comics"]];
const READ_SOURCES = [
  { id: "mangalek", kind: "manga", name: "Manga Lek", mark: "ML", lang: "ar", label: "The full Arabic library", blurb: "Arabic manga and manhwa with one of the deepest catalogs and complete chapter lists.", lists: [["popular", "Popular"], ["latest", "Latest"]] },
  { id: "weebcentral", kind: "manga", name: "WeebCentral", mark: "WC", lang: "en", label: "Manga, manhwa & manhua", blurb: "A massive English catalog with long chapter lists and long-strip pages.", lists: [["popular", "Popular"], ["latest", "Latest"]] },
  { id: "mangakakalot", kind: "manga", name: "MangaKakalot", mark: "MK", lang: "en", label: "120k+ titles", blurb: "Huge English catalog; browse the full A–Z index or search any title.", lists: [["all", "All titles"]] },
  { id: "mangakatana", kind: "manga", name: "MangaKatana", mark: "KT", lang: "en", label: "Big English library", blurb: "Deep English catalog with long complete chapter lists.", lists: [["popular", "Popular"], ["latest", "Latest"]] },
  { id: "manganato", kind: "manga", name: "MangaNato", mark: "MN", lang: "en", label: "Huge catalogue", blurb: "Manganato mirror with a massive index and full chapters.", lists: [["popular", "Popular"], ["latest", "Latest"], ["all", "All titles"]] },
  { id: "mangadex", kind: "manga", name: "MangaDex", mark: "MD", lang: "en", label: "Multilingual", blurb: "Manga, manhwa, manhua and comics from the largest open catalog.", lists: [["popular", "Popular"], ["latest", "Latest"]] },
  { id: "mangaswat", kind: "manga", name: "MangaSwat", mark: "MS", lang: "ar", label: "Arabic manhwa", blurb: "Arabic manhwa and manga with full page images.", lists: [["popular", "Popular"], ["latest", "Latest"]] },
  { id: "xoxocomics", kind: "comic", name: "XOXO Comics", mark: "XO", lang: "en", label: "DC · Marvel · indie", blurb: "Western comics, issues and full page readers.", lists: [["popular", "Popular"], ["latest", "Latest"], ["all", "All comics"]] },
  { id: "novelphoenix", kind: "novel", name: "NovelPhoenix", mark: "NP", lang: "en", label: "Web novels A–Z", blurb: "English web novels with full chapter text, browsable start to finish.", lists: [["all", "All novels"]] },
  { id: "novelfull", kind: "novel", name: "NovelFull", mark: "NF", lang: "en", label: "Web novels A–Z", blurb: "A deep English web-novel catalog — xianxia, fantasy and system stories with long chapter lists.", lists: [["popular", "Popular"], ["latest", "Latest"], ["completed", "Completed"]] },
  { id: "readnovelfull", kind: "novel", name: "ReadNovelFull", mark: "RN", lang: "en", label: "Full chapter archives", blurb: "English web novels with complete chapter archives from chapter 1 to the latest release.", lists: [["popular", "Popular"], ["latest", "Latest"], ["hot", "Hot"], ["completed", "Completed"]] },
  { id: "novgo", kind: "novel", name: "NOVGO", mark: "NG", lang: "en", label: "Web novels A–Z", blurb: "English web novels with fast chapter lists and full chapter text.", lists: [["popular", "Popular"], ["latest", "Latest"], ["completed", "Completed"]] },
  { id: "freewebnovel", kind: "novel", name: "FreeWebNovel", mark: "FW", lang: "en", label: "Free web novels", blurb: "English web novels across fantasy, xianxia and system stories with full chapter text.", lists: [["popular", "Popular"], ["latest", "Latest"], ["completed", "Completed"]] },
];
const readSourceMeta = (id) => READ_SOURCES.find((source) => source.id === id) || null;
const READ_SOURCE_NAMES = {
  novelphoenix: "NovelPhoenix",
  novelfull: "NovelFull",
  readnovelfull: "ReadNovelFull",
  novgo: "NOVGO",
  freewebnovel: "FreeWebNovel",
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
  return `${fallback}<img src="${readImage(item.cover, 342)}" alt="${esc(item.title || "")}" loading="lazy" decoding="async" />`;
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
        // Browser-backed sources (Manga Lek, XOXO) can take a minute on a
        // cold Cloudflare clearance; 45s aborted them mid-warm-up.
        signal: AbortSignal.timeout(action === "info" || action === "content" ? 150000 : 90000),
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

function readSearchJob(kind, source, q, lang = "en", page = 1) {
  return readerCall("search", { kind, source, q, lang, page }).then((data) => (data.items || []).map((item) => ({
    ...item, kind, source, lang: item.lang || lang,
  }))).catch(() => []);
}

async function readSearch(q, tab = "all", page = 1) {
  const jobs = [];
  if (tab === "all" || tab === "novel") {
    jobs.push(readSearchJob("novel", "novelphoenix", q, "en", page));
    jobs.push(readSearchJob("novel", "novelfull", q, "en", page));
    jobs.push(readSearchJob("novel", "readnovelfull", q, "en", page));
    jobs.push(readSearchJob("novel", "novgo", q, "en", page));
    jobs.push(readSearchJob("novel", "freewebnovel", q, "en", page));
  }
  if (tab === "all" || tab === "manga") {
    jobs.push(readSearchJob("manga", "mangalek", q, "ar", page));
    jobs.push(readSearchJob("manga", "mangaswat", q, "ar", page));
    jobs.push(readSearchJob("manga", "mangakakalot", q, "en", page));
    jobs.push(readSearchJob("manga", "mangakatana", q, "en", page));
    jobs.push(readSearchJob("manga", "manganato", q, "en", page));
    jobs.push(readSearchJob("manga", "mangadex", q, "en", page));
    jobs.push(readSearchJob("manga", "weebcentral", q, "en", page));
  }
  // Comics belong in "Everything" too: searching "batman" used to find none.
  if (tab === "all" || tab === "comic") {
    jobs.push(readSearchJob("comic", "xoxocomics", q, "en", page));
    jobs.push(readSearchJob("comic", "mangadex", q, "en", page));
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
  // Exact/prefix matches first, then the shorter (closer) title, then A-Z.
  // The old comparator `(a.kind === "manga" ? -1 : 1)` ignored `b` entirely
  // and produced arbitrary ordering.
  return seenResults.sort((a, b) =>
    rank(a) - rank(b) ||
    String(a.title || "").length - String(b.title || "").length ||
    String(a.title || "").localeCompare(String(b.title || "")));
}

const READ_SOURCE_SECTIONS = [
  { kind: "novel", title: "Novels" },
  { kind: "manga", title: "Manga · Manhwa · Webtoons" },
  { kind: "comic", title: "Comics" },
];

// Source picker: a quiet top bar under the hub header. Grouped by kind
// (Novels / Manga·Manhwa·Webtoons / Comics); each source is one chip with a
// small accent square, name and language. Shown on the hub and source pages.
function readSourceBar(activeSource = "", tab = "all") {
  const groups = READ_SOURCE_SECTIONS
    .filter((section) => tab === "all" || section.kind === tab)
    .map((section) => {
      const sources = READ_SOURCES.filter((source) => source.kind === section.kind);
      if (!sources.length) return "";
      return `<span class="rsb__group"><span class="rsb__label">${esc(section.title)}</span>${sources.map((source) => `<a class="rsb__chip${source.id === activeSource ? " is-on" : ""}" data-source="${source.id}" href="#/read/browse?source=${source.id}&list=${source.lists[0][0]}" aria-label="Browse ${esc(source.name)}"><span class="rsb__dot" aria-hidden="true"></span>${esc(source.name)}<span class="rsb__lang">${source.lang.toUpperCase()}</span></a>`).join("")}</span>`;
    })
    .filter(Boolean)
    .join('<span class="rsb__sep" aria-hidden="true"></span>');
  return `<nav class="read-sourcebar" aria-label="Pick a source to browse">${groups}</nav>`;
}

async function viewRead(params = new URLSearchParams()) {
  const tab = READ_TABS.some(([id]) => id === params.get("tab")) ? params.get("tab") : "all";
  const q = (params.get("q") || "").trim();
  const shelf = Object.values(readShelf()).sort((a, b) => (b.at || 0) - (a.at || 0));
  setPageMeta(q ? `Read: ${q}` : "Read", "Novels, manga, manhwa and comics on ABYSS");
  document.body.classList.remove("is-novels");

  app.innerHTML = `
    <div class="wrap read-hub">
      <header class="pagehead read-head">
        <span class="eyebrow">ABYSS READS</span>
        <h1>${q ? `Results for “${esc(q)}”` : "Stories live beyond the screen."}</h1>
        <p>${q ? "Search across novels, manga, manhwa and comics." : "A native library for web novels, manga, manhwa and comics — built into ABYSS."}</p>
        <form class="read-search" id="readSearchForm" role="search">
          <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M16.5 16.5 21 21" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
          <input id="readQ" name="q" value="${esc(q)}" placeholder="Search titles, authors, series…" autocomplete="off" />
          <button class="btn btn--sm" type="submit">Search</button>
        </form>
        <nav class="read-tabs" aria-label="Reading categories">${READ_TABS.map(([id, label]) => `<a href="#/read?tab=${id}${q ? `&q=${encodeURIComponent(q)}` : ""}" class="${tab === id ? "is-on" : ""}">${label}</a>`).join("")}</nav>
        <p class="read-stats"><strong>${READ_SOURCES.length}</strong> sources <span aria-hidden="true">·</span> <strong>120k+</strong> manga titles <span aria-hidden="true">·</span> novels & comics</p>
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
    let searchPage = 1;
    let allItems = await readSearch(q, tab, searchPage);
    const renderSearch = () => {
      body.innerHTML = allItems.length
        ? `<p class="read-count">${allItems.length} ${allItems.length === 1 ? "title" : "titles"} found</p><div class="read-grid">${allItems.map(readCard).join("")}</div>
           <nav class="read-pager"><span></span><button class="btn btn--ghost btn--sm" type="button" id="readMoreBtn">Load more results</button><span></span></nav>`
        : `<div class="empty"><h2>No stories found</h2><p>Try another spelling, an original title, or a different shelf.</p><button class="btn btn--ghost" type="button" data-action="focus" data-target="readQ">Search again</button></div>`;
      const more = document.getElementById("readMoreBtn");
      if (more) more.addEventListener("click", async () => {
        more.disabled = true;
        more.textContent = "Searching…";
        searchPage += 1;
        const next = await readSearch(q, tab, searchPage);
        const known = new Set(allItems.map((item) => `${item.kind}:${item.source}:${item.id}`));
        const fresh = next.filter((item) => !known.has(`${item.kind}:${item.source}:${item.id}`));
        if (!fresh.length) { more.textContent = "No more results"; return; }
        allItems = [...allItems, ...fresh];
        renderSearch();
      });
    };
    renderSearch();
    return;
  }

  const continueItems = shelf.map((entry) => ({ ...entry, kind: entry.kind || "novel" }));
  const continueSection = continueItems.length ? readShelfSection("Continue reading", "Your shelf", continueItems) : "";
  body.innerHTML = `${readSourceBar("", tab)}${continueSection}<div id="readShelves"></div>`;

  const shelfJobs = [
    { kind: "manga", title: "Manga to binge", note: "One Piece · English", job: readSearchJob("manga", "mangakakalot", "one piece", "en") },
    { kind: "manga", title: "More English manga", note: "MangaKatana & MangaNato", job: Promise.all([readSearchJob("manga", "mangakatana", "one piece", "en"), readSearchJob("manga", "manganato", "one piece", "en")]).then((groups) => groups.flat()) },
    { kind: "manga", title: "The Arabic library", note: "Manga Lek · العربية", job: readSearchJob("manga", "mangalek", "solo", "ar") },
    { kind: "manga", title: "Arabic manhwa", note: "MangaSwat · العربية", job: readSearchJob("manga", "mangaswat", "solo", "ar") },
    { kind: "comic", title: "Comics", note: "XOXO Comics · DC & Marvel", job: readSearchJob("comic", "xoxocomics", "batman", "en") },
    { kind: "novel", title: "Web novels", note: "NovelPhoenix & NovelFull", job: Promise.all([readSearchJob("novel", "novelphoenix", "shadow", "en"), readSearchJob("novel", "novelfull", "shadow", "en")]).then((groups) => groups.flat()) },
    { kind: "novel", title: "More web novels", note: "ReadNovelFull · NOVGO · FreeWebNovel", job: Promise.all([readSearchJob("novel", "readnovelfull", "shadow", "en"), readSearchJob("novel", "novgo", "shadow", "en"), readSearchJob("novel", "freewebnovel", "shadow", "en")]).then((groups) => groups.flat()) },
  ].filter((definition) => tab === "all" || definition.kind === tab);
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
  const q = (params.get("q") || "").trim();
  setPageMeta(q ? `${meta.name}: ${q}` : `${meta.name} catalog`, meta.blurb);
  const base = `#/read/browse?source=${source}&list=${list}`;
  app.innerHTML = `<div class="wrap read-hub">
    <header class="pagehead read-head">
      <a class="reader-back" href="#/read">← All sources</a>
      <span class="eyebrow">${esc(meta.lang.toUpperCase())} · ${esc(meta.kind.toUpperCase())}</span>
      <h1>${esc(meta.name)}</h1>
      <p>${esc(meta.blurb)}</p>
      <form class="read-search" id="sourceSearchForm" role="search">
        <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M16.5 16.5 21 21" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        <input id="sourceQ" name="q" value="${esc(q)}" placeholder="Search in ${esc(meta.name)}…" autocomplete="off" />
        <button class="btn btn--sm" type="submit">Search</button>
        ${q ? `<a class="btn btn--ghost btn--sm" href="${base}">Clear</a>` : ""}
      </form>
      <nav class="read-tabs" aria-label="${esc(meta.name)} lists">${meta.lists.map(([id, label]) => `<a href="#/read/browse?source=${source}&list=${id}${q ? `&q=${encodeURIComponent(q)}` : ""}" class="${list === id ? "is-on" : ""}">${label}</a>`).join("")}</nav>
    </header>
    ${readSourceBar(source)}
    <div id="sourceBody"><div class="read-loading"><span class="spinner"></span><p>${q ? `Searching ${esc(meta.name)}…` : `Loading ${esc(meta.name)}…`}</p></div></div>
  </div>`;
  document.getElementById("sourceSearchForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const value = document.getElementById("sourceQ").value.trim();
    location.hash = value ? `#/read/browse?source=${source}&list=${list}&q=${encodeURIComponent(value)}` : base;
  });
  const host = document.getElementById("sourceBody");

  if (q) {
    let searchPage = 1;
    let allItems = await readSearchJob(meta.kind, source, q, meta.lang, searchPage);
    const renderSearch = () => {
      host.innerHTML = allItems.length
        ? `<p class="read-count">${allItems.length} ${allItems.length === 1 ? "title" : "titles"} in ${esc(meta.name)} for “${esc(q)}”</p><div class="read-grid">${allItems.map(readCard).join("")}</div>
           <nav class="read-pager"><span></span><button class="btn btn--ghost btn--sm" type="button" id="sourceMoreBtn">Load more results</button><span></span></nav>`
        : `<div class="empty"><h2>Nothing in ${esc(meta.name)} matches “${esc(q)}”</h2><p>Try another spelling, or search every source at once.</p><a class="btn btn--ghost" href="#/read?tab=${meta.kind}&q=${encodeURIComponent(q)}">Search all sources</a></div>`;
      const more = document.getElementById("sourceMoreBtn");
      if (more) more.addEventListener("click", async () => {
        more.disabled = true;
        more.textContent = "Searching…";
        searchPage += 1;
        const next = await readSearchJob(meta.kind, source, q, meta.lang, searchPage);
        const known = new Set(allItems.map((item) => `${item.kind}:${item.source}:${item.id}`));
        const fresh = next.filter((item) => !known.has(`${item.kind}:${item.source}:${item.id}`));
        if (!fresh.length) { more.textContent = "No more results"; return; }
        allItems = [...allItems, ...fresh];
        renderSearch();
      });
    };
    renderSearch();
    return;
  }

  let data;
  try {
    data = await readerCall("catalog", { kind: meta.kind, source, list, page, lang: meta.lang });
  } catch (error) {
    host.innerHTML = `<div class="empty"><h2>Couldn't load this catalog</h2><p>${esc(error.message)}</p><a class="btn btn--ghost" href="#/read">Back to Read</a></div>`;
    return;
  }
  const items = (data.items || []).map((item) => ({ ...item, kind: meta.kind, source, lang: item.lang || meta.lang }));
  host.innerHTML = `
    ${items.length ? `<p class="read-count">Page ${page} · ${items.length} titles</p><div class="read-grid">${items.map(readCard).join("")}</div>` : `<div class="empty"><h2>No titles on this page</h2><p>Try another list or go back a page.</p></div>`}
    <nav class="read-pager" aria-label="Catalog pages">
      ${page > 1 ? `<a class="btn btn--ghost btn--sm" href="${base}&page=${page - 1}">← Previous</a>` : "<span></span>"}
      <span>Page ${page}</span>
      ${data.hasMore && items.length ? `<a class="btn btn--sm" href="${base}&page=${page + 1}">Next →</a>` : "<span></span>"}
    </nav>`;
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
  let chapters = info.chapters || [];
  const partial = Boolean(info.partial);
  const first = chapters[0];
  const saved = readShelf()[readProgressKey({ kind: info.kind, source, id: info.id })];
  const savedInList = saved?.chapter && chapters.some((c) => String(c.id) === String(saved.chapter));
  const savedBeyondList = saved?.chapter && info.chapterPages > 1 && /^\d+$/.test(String(saved.chapter)) && Number(saved.chapter) <= Number(info.chapterCount || 0);
  const continueChapter = savedInList || savedBeyondList ? saved.chapter : first?.id;
  const label = info.kind === "manga" || info.kind === "comic" ? "Manga" : info.kind === "classic" ? "Classic" : "Novel";
  const readerPart = info.kind === "manga" || info.kind === "comic" ? "view" : "chapter";
  const readLink = (chapter) => `#/read/${readerPart}?kind=${encodeURIComponent(info.kind)}&source=${encodeURIComponent(source)}&id=${encodeURIComponent(info.id)}&chapter=${encodeURIComponent(chapter)}`;
  const startChapter = chapters.find((c) => String(c.id) === String(continueChapter)) || first;
  const startExternal = source !== "mangalek" && Boolean(startChapter?.external);
  const startHref = startExternal ? startChapter.external : readLink(continueChapter);
  setPageMeta(info.title, info.description || `${info.title} on ABYSS`);
  app.innerHTML = `
    <article class="read-detail">
      <div class="read-detail__bg" style="--img:url('${esc(readImage(info.cover, 720))}')"></div>
      <div class="wrap read-detail__in">
        <div class="read-detail__cover"><span class="read-detail__fallback">${esc(readInitials(info.title))}</span>${info.cover ? `<img src="${readImage(info.cover, 420)}" alt="${esc(info.title)}" />` : ""}</div>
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
      <div class="chapter-list-read" id="chapterList">${chapters.map((chapter) => chapterRowHtml(chapter)).join("")}</div>
      ${chapters.length === 0 ? `<div class="empty"><h2>No chapters available</h2><p>Try another source or open the original page.</p></div>` : ""}
      ${info.chapterPages > 1 ? `<nav class="read-pager"><span></span><button class="btn btn--ghost btn--sm" type="button" id="moreChaptersBtn">Load more chapters</button><span></span></nav>` : ""}
    </section>`;
  function chapterRowHtml(chapter) {
    const external = source !== "mangalek" && Boolean(chapter.external);
    const href = external ? chapter.external : readLink(chapter.id);
    return `<a href="${esc(href)}"${external ? ' target="_blank" rel="noopener"' : ""} data-title="${esc(String(chapter.title || chapter.number).toLowerCase())}">
        <span class="chapter-list-read__num">${esc(String(chapter.number ?? ""))}</span>
        <span dir="auto">${esc(chapter.title || `Chapter ${chapter.number}`)}${external ? " ↗" : ""}</span>
        ${saved?.chapter && String(saved.chapter) === String(chapter.id) ? '<small class="is-reading">Reading</small>' : ""}
      </a>`;
  }
  // NovelPhoenix info returns one chapter page (100); fetch the rest on demand
  // so long novels (1000+ chapters) are fully browsable, not truncated.
  const moreChaptersBtn = document.getElementById("moreChaptersBtn");
  if (moreChaptersBtn) {
    let nextChapterPage = (info.chapterPage || 1) + 1;
    moreChaptersBtn.addEventListener("click", async () => {
      moreChaptersBtn.disabled = true;
      moreChaptersBtn.textContent = "Loading chapters…";
      try {
        const lang = params.get("lang") || (source === "shamela" || source === "mangaswat" || source === "mangalek" ? "ar" : "en");
        const data = await readerCall("chapters", { kind: info.kind, source, id: info.id, page: nextChapterPage, lang });
        const fresh = (data.chapters || []).filter((c) => !chapters.some((row) => String(row.id) === String(c.id)));
        chapters = [...chapters, ...fresh];
        document.getElementById("chapterList")?.insertAdjacentHTML("beforeend", fresh.map((chapter) => chapterRowHtml(chapter)).join(""));
        nextChapterPage += 1;
        if (nextChapterPage > (info.chapterPages || 1) || !fresh.length) { moreChaptersBtn.remove(); return; }
        moreChaptersBtn.textContent = `Load more chapters (${chapters.length} of ${info.chapterCount || "…"})`;
      } catch { moreChaptersBtn.textContent = "Couldn't load — try again"; }
      moreChaptersBtn.disabled = false;
    });
  }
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

function wireChapterTranslation({ content, source, id, chapter, displayTitle }) {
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

  const cacheKey = `abyss:tr:v3:${source}:${id}:${chapter}:ar`;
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
      const data = await readerCall("translate", { kind: "novel", source, id, chapter, force });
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

function wireMangaTranslation({ kind, source, id, chapter }) {
  const btn = document.getElementById("mangaTrBtn");
  const redo = document.getElementById("mangaTrRedo");
  const orig = document.getElementById("mangaTrOrig");
  const status = document.getElementById("mangaTrStatus");
  if (!btn || !status) return;
  let showingOriginal = false;
  status.lang = "ar";
  let busy = false;
  let applied = false;

  const setStatus = (text, isError = false) => {
    status.textContent = text || "";
    status.classList.toggle("is-error", Boolean(isError));
  };
  const setBusy = (value) => {
    busy = value;
    btn.disabled = value;
    if (redo) redo.disabled = value;
  };

  const cacheKey = `abyss:mtr:v6:${kind}:${source}:${id}:${chapter}`;
  const readCache = () => {
    try {
      const value = JSON.parse(localStorage.getItem(cacheKey) || "null");
      return value && Array.isArray(value.pages) && value.trVersion === "ar-manga-v6" && String(value.letterVersion || "").startsWith("bubble-v4") ? value : null;
    } catch { return null; }
  };
  const saveCache = (record) => {
    try { localStorage.setItem(cacheKey, JSON.stringify(record)); } catch {}
  };

  const apply = (record) => {
    const lettered = Boolean(record.letterKey) && String(record.letterVersion || "").startsWith("bubble-v4");
    let shown = 0;
    document.querySelectorAll(".manga-page img").forEach((img, index) => {
      if (!img.dataset.orig) img.dataset.orig = img.getAttribute("src") || "";
      if (lettered) {
        img.dataset.letter = `/api/read/manga-letter?key=${encodeURIComponent(record.letterKey)}&page=${index + 1}&v=${encodeURIComponent(`${record.letterVersion || "bubble-v4"}-${record.trVersion || "ar-manga-v6"}`)}`;
        img.src = img.dataset.letter;
      }
    });
    for (const page of record.pages || []) {
      const host = document.querySelector(`[data-tr-page="${page.page}"]`);
      if (!host) continue;
      // Lettered pages already carry the Arabic inside the bubbles.
      if (lettered) { host.hidden = true; shown += (page.lines || []).filter((line) => line.ar).length; continue; }
      const lines = (page.lines || []).filter((line) => line.ar);
      if (!lines.length) { host.hidden = true; continue; }
      host.innerHTML = lines.map((line) => `<p>${esc(line.ar)}</p>`).join("");
      host.hidden = false;
      shown += lines.length;
    }
    applied = true;
    btn.hidden = true;
    if (redo) redo.hidden = false;
    if (orig) {
      orig.hidden = !lettered;
      showingOriginal = false;
      orig.textContent = "عرض الأصل";
    }
    if (!shown) setStatus("لم يتم العثور على حوار قابل للترجمة في هذا الفصل.", true);
  };

  const progressText = (progress) => {
    if (!progress) return "جارٍ تجهيز الترجمة…";
    if (progress.phase === "ocr") return `جارٍ قراءة نص الصفحات (OCR)… ${progress.done || 0} من ${progress.total || "?"} صفحة`;
    if (progress.phase === "translate") return `جارٍ ترجمة الحوار إلى العربية… ${progress.done || 0} من ${progress.total || "?"} سطر`;
    if (progress.phase === "letter") return `جارٍ وضع العربية داخل الفقاعات… ${progress.done || 0} من ${progress.total || "?"} صفحة`;
    return "جارٍ تجهيز الترجمة…";
  };

  const poll = async (jobId) => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < 20 * 60 * 1000) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const response = await fetch(`/api/read/translate-manga/status?jobId=${encodeURIComponent(jobId)}`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "تعذر متابعة الترجمة. حاول مرة أخرى.");
      if (data.status === "complete" && data.translation) return data.translation;
      if (data.status === "error") throw new Error(data.error?.message || "تعذرت الترجمة. حاول مرة أخرى.");
      setStatus(progressText(data.progress));
    }
    throw new Error("استغرقت الترجمة وقتاً أطول من المتوقع. يمكنك المحاولة مرة أخرى.");
  };

  const run = async (force = false) => {
    if (busy) return;
    if (!force) {
      const saved = readCache();
      if (saved) { apply(saved); setStatus("تم تحميل الترجمة المحفوظة."); return; }
    }
    setBusy(true);
    setStatus("جارٍ بدء الترجمة… فصل كامل قد يستغرق بضع دقائق (قراءة الصفحات ثم الترجمة).");
    try {
      const response = await fetch("/api/read/translate-manga", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, source, id, chapter, force }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "تعذرت الترجمة. حاول مرة أخرى.");
      const record = data.status === "complete" && data.translation ? data.translation : await poll(data.jobId);
      saveCache(record);
      apply(record);
      setStatus(data.cached ? "تم تحميل الترجمة المحفوظة." : "اكتملت ترجمة الفصل.");
      setTimeout(() => { if (!busy) setStatus(""); }, 4000);
    } catch (error) {
      setStatus(error?.message || "تعذرت الترجمة. حاول مرة أخرى.", true);
      if (!applied) btn.textContent = "إعادة المحاولة";
    } finally {
      setBusy(false);
    }
  };

  btn.addEventListener("click", () => run(false));
  if (redo) redo.addEventListener("click", () => run(true));
  if (orig) orig.addEventListener("click", () => {
    showingOriginal = !showingOriginal;
    document.querySelectorAll(".manga-page img").forEach((img) => {
      if (showingOriginal && img.dataset.orig) img.src = img.dataset.orig;
      else if (!showingOriginal && img.dataset.letter) img.src = img.dataset.letter;
    });
    orig.textContent = showingOriginal ? "عرض الترجمة" : "عرض الأصل";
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
  let chapters = info?.chapters || [];
  const lang = params.get("lang") || (source === "shamela" || source === "mangaswat" || source === "mangalek" ? "ar" : "en");
  const totalChapterPages = Math.max(1, Number(info?.chapterPages) || 1);
  const chapterPageSize = Math.max(0, Number(info?.chapterPageSize) || 0);
  const moreChapterPages = totalChapterPages > 1;
  const fetchedChapterPages = new Set([Number(info?.chapterPage) || 1]);
  const mergeChapters = (rows) => {
    let added = false;
    for (const row of rows || []) {
      if (!chapters.some((c) => String(c.id) === String(row.id))) { chapters.push(row); added = true; }
    }
    if (added && chapters.every((row) => Number.isFinite(Number(row.number ?? row.id)))) {
      chapters.sort((a, b) => Number(a.number ?? a.id) - Number(b.number ?? b.id));
    }
    return added;
  };
  const pullChapterPages = async (pages) => {
    const wanted = [...new Set(pages)].filter((p) => p >= 1 && p <= totalChapterPages && !fetchedChapterPages.has(p));
    for (let i = 0; i < wanted.length; i += 6) {
      const batch = wanted.slice(i, i + 6);
      batch.forEach((p) => fetchedChapterPages.add(p));
      const results = await Promise.all(batch.map((page) => readerCall("chapters", { kind, source, id, page, lang })
        .then((data) => data?.chapters || [])
        .catch(() => { fetchedChapterPages.delete(page); return []; })));
      results.forEach(mergeChapters);
    }
  };
  // Info carries chapter page 1 only. For long novels jump straight to the
  // page that should hold this chapter (plus its neighbours) instead of
  // walking every page from the start; fall back to a scan if numbering
  // does not line up with the page size.
  const chapterNeighborsReady = () => {
    const row = chapters.find((item) => String(item.id) === String(chapter));
    if (!row) return false;
    const at = chapters.indexOf(row);
    if (at > 0 && at < chapters.length - 1) return true;
    const number = Number(row.number ?? row.id);
    if (!Number.isFinite(number)) return at > 0 && at < chapters.length - 1;
    const known = chapters.map((item) => Number(item.number ?? item.id));
    const first = Math.min(...known);
    const total = Number(info?.chapterCount) || 0;
    const prevReady = at > 0 || number <= first || number <= 1;
    const nextReady = at < chapters.length - 1 || (total > 0 && number >= total);
    return prevReady && nextReady;
  };
  if (moreChapterPages && !chapterNeighborsReady()) {
    const chapterNumber = Number(chapter);
    if (chapterPageSize && /^\d+(?:\.\d+)?$/.test(String(chapter)) && Number.isFinite(chapterNumber) && chapterNumber > 0) {
      const estimate = Math.max(1, Math.min(totalChapterPages, Math.ceil(chapterNumber / chapterPageSize)));
      await pullChapterPages([estimate - 1, estimate, estimate + 1]);
    }
    let scanPage = 2;
    while (moreChapterPages && !chapterNeighborsReady() && scanPage <= totalChapterPages) {
      const batch = [];
      while (scanPage <= totalChapterPages && batch.length < 6) {
        if (!fetchedChapterPages.has(scanPage)) batch.push(scanPage);
        scanPage += 1;
      }
      if (!batch.length) break;
      const before = fetchedChapterPages.size;
      await pullChapterPages(batch);
      if (fetchedChapterPages.size === before) break;
    }
  }
  let nextChapterPage = 2;
  while (nextChapterPage <= totalChapterPages && fetchedChapterPages.has(nextChapterPage)) nextChapterPage += 1;
  const index = chapters.findIndex((row) => String(row.id) === String(chapter));
  const numericChapters = chapters.length > 0 && chapters.every((row) => Number.isFinite(Number(row.number ?? row.id)));
  const currentNumber = index >= 0 ? Number(chapters[index].number ?? chapters[index].id) : NaN;
  let prev = index > 0 ? chapters[index - 1] : null;
  let next = index >= 0 && index < chapters.length - 1 ? chapters[index + 1] : null;
  if (index >= 0 && numericChapters && Number.isFinite(currentNumber)) {
    if (!prev) {
      const earlier = chapters.filter((row) => Number(row.number ?? row.id) < currentNumber);
      if (earlier.length) prev = earlier[earlier.length - 1];
    }
    if (!next) {
      const later = chapters.filter((row) => Number(row.number ?? row.id) > currentNumber);
      if (later.length) next = later[0];
    }
  }
  const detailHref = `#/read/${kind === "manga" || kind === "comic" ? "manga" : "book"}?kind=${encodeURIComponent(kind)}&source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`;
  const chapterHref = (row) => `#/read/${kind === "manga" || kind === "comic" ? "view" : "chapter"}?kind=${encodeURIComponent(kind)}&source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}&chapter=${encodeURIComponent(row.id)}`;
  rememberRead({
    kind, source, id, title: info?.title || content.title || "Untitled", cover: info?.cover || "",
    chapter, chapterTitle: content.title || `Chapter ${chapter}`, total: info?.chapterCount || chapters.length,
  });
  const isManga = kind === "manga" || kind === "comic";
  const isNovel = kind === "novel";
  const canTranslateManga = isManga && !["mangalek", "mangaswat"].includes(source) && (content.images || []).length > 0;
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
      <div class="reader-chrome">
      <header class="reader-top wrap">
        <a class="reader-back" href="${detailHref}">← Back to ${isManga ? "series" : "book"}</a>
        <div class="reader-top__title"><span>${esc(info?.title || content.title || "")}</span><strong>${esc(displayTitle || `Chapter ${chapter}`)}</strong></div>
        <div class="reader-nav">${prev ? `<a href="${chapterHref(prev)}">Previous</a>` : ""}${next ? `<a href="${chapterHref(next)}">Next</a>` : ""}</div>
      </header>
      <div class="reader-progress" id="readerProgress" aria-hidden="true"><i></i></div>
      <div class="reader-bar wrap" id="readerBar">
        ${isManga ? `
          <button type="button" data-reader-mode="strip">Webtoon</button>
          <button type="button" data-reader-mode="page">Page</button>
          <button type="button" data-reader-width="comfort">Comfort</button>
          <button type="button" data-reader-width="wide">Wide</button>
          <button type="button" data-reader-width="full">Full</button>
          <button type="button" id="readerFit">Fit height</button>
          <button type="button" id="readerGap">Gaps</button>
          <label class="reader-bright">Light <input id="readerBright" type="range" min="55" max="100" step="5" aria-label="Page brightness" /></label>` : `
          <button type="button" id="readerFontDown" aria-label="Smaller text">A−</button>
          <button type="button" id="readerFontUp" aria-label="Larger text">A+</button>
          <button type="button" id="readerLeading">Spacing</button>
          <button type="button" id="readerTheme">Paper</button>`}
        <button type="button" id="readerAuto">Auto</button>
        <button type="button" id="readerChaptersBtn">Chapters</button>
        <button type="button" id="readerImmersive">Focus</button>
        ${isManga ? `<label class="reader-bar__count">Page <input class="reader-pagejump" id="readerPageJump" inputmode="numeric" aria-label="Jump to page" /> <span id="readerPageCount">/ ${pages.length}</span></label>` : `<span class="reader-bar__count" id="readerPageCount">0%</span>`}
      </div>
      </div>
      <div class="reader-chapters-scrim" id="readerChaptersScrim" hidden></div>
      <aside class="reader-chapters" id="readerChapters" hidden>
        <div class="reader-chapters__head"><strong>Chapters</strong><button type="button" id="readerChaptersClose">Close</button></div>
        <input id="readerChapterFilter" placeholder="Filter chapters…" aria-label="Filter chapters" />
        <div class="reader-chapters__list">${chapters.map((row) => `<a href="${chapterHref(row)}" data-title="${esc(`${row.title || ""} ${row.number || ""} ${row.id}`.toLowerCase())}" class="${String(row.id) === String(chapter) ? "is-current" : ""}"><span dir="auto">${esc(row.title || `Chapter ${row.number || row.id}`)}</span><small>${esc(String(row.number ?? ""))}</small></a>`).join("")}</div>
      </aside>
      <button class="reader-exit" id="readerExit" type="button" hidden>Show controls</button>
      ${isManga ? `${canTranslateManga ? `<div class="reader-tools reader-tools--manga wrap" id="mangaTrTools">
        <div class="reader-tools__actions">
          <button class="btn btn--ghost btn--sm" id="mangaTrBtn" type="button" lang="ar">ترجمة الفصل إلى العربية</button>
          <button class="text-link" id="mangaTrRedo" type="button" lang="ar" hidden>إعادة الترجمة</button>
          <button class="text-link" id="mangaTrOrig" type="button" lang="ar" hidden>عرض الأصل</button>
        </div>
        <p class="reader-tools__status" id="mangaTrStatus" role="status" aria-live="polite"></p>
      </div>` : ""}<div class="manga-pages" data-source="${esc(info?.url || "")}">${pages.map((image, i) => `<figure class="manga-page"><img src="${readImage(image, 1400)}" alt="Page ${i + 1}" loading="${i < 2 ? "eager" : "lazy"}" decoding="async" /><figcaption class="manga-tr" data-tr-page="${i + 1}" lang="ar" dir="rtl" hidden></figcaption></figure>`).join("") || `<div class="empty"><h2>No pages returned</h2><p>This chapter may only be available on the publisher's site.</p>${info?.url ? `<a class="btn btn--ghost" href="${esc(info.url)}" target="_blank" rel="noopener">Open source</a>` : ""}</div>`}</div>` :
        `<article class="reader-body wrap"><h1>${esc(displayTitle || `Chapter ${chapter}`)}</h1>${translationTools}<div id="chapterView" class="reader-prose" lang="en" dir="ltr">${readChapterHtml(content)}</div></article>`}
      <footer class="reader-bottom wrap">
        ${prev ? `<a class="btn btn--ghost btn--sm" href="${chapterHref(prev)}">← Previous</a>` : "<span></span>"}
        <a class="text-link" href="${detailHref}">All chapters</a>
        ${next ? `<a class="btn btn--sm" href="${chapterHref(next)}">Next →</a>` : "<span></span>"}
      </footer>
    </div>`;
  if (isNovel) wireChapterTranslation({ content, source, id, chapter, displayTitle });
  if (canTranslateManga) wireMangaTranslation({ kind, source, id, chapter });
  wireReader({ kind, source, id, chapter, isManga, pages: pages.length, prev, next, chapterHref });
  // NovelPhoenix pages are small (100); keep pre-filling its chapter drawer
  // in the background. Other novel sources page 50-100 at a time and can
  // have 60+ pages — don't hammer them with 60 sequential requests here.
  if (source === "novelphoenix" && totalChapterPages >= nextChapterPage) {
    fillReaderChapterList({ kind, source, id, lang, chapter, chapterHref, startPage: nextChapterPage, totalPages: totalChapterPages });
  }
  if (next) {
    const warmNext = () => {
      readerCall("content", { kind, source, id, chapter: next.id, lang }).catch(() => {});
    };
    if (window.requestIdleCallback) window.requestIdleCallback(warmNext, { timeout: 1200 });
    else setTimeout(warmNext, 700);
  }
}

const READER_PREFS = "abyss:reader:v1";
const READER_POS = "abyss:reader-pos:v1";
let readerKeyHandler = null;
let readerScrollHandler = null;
let readerAutoTimer = 0;

function readerPrefs() {
  const defaults = {
    width: "full", gap: false, font: 0, mode: "strip", fit: "width",
    bright: 100, auto: false, leading: 0, theme: "night", webtoon: true,
  };
  try {
    const stored = JSON.parse(localStorage.getItem(READER_PREFS) || "{}");
    if (!stored.webtoon) {
      const migrated = { ...defaults, ...stored, width: "full", gap: false, mode: stored.mode === "page" ? "page" : "strip", webtoon: true };
      localStorage.setItem(READER_PREFS, JSON.stringify(migrated));
      return migrated;
    }
    return { ...defaults, ...stored };
  } catch {
    return defaults;
  }
}

function saveReaderPrefs(prefs) {
  localStorage.setItem(READER_PREFS, JSON.stringify(prefs));
}

function applyReaderPrefs(prefs) {
  document.body.classList.toggle("reader-wide", prefs.width === "wide");
  document.body.classList.toggle("reader-full", prefs.width === "full");
  document.body.classList.toggle("reader-gap", Boolean(prefs.gap));
  document.body.classList.toggle("reader-paged", prefs.mode === "page");
  document.body.classList.toggle("reader-fit-height", prefs.fit === "height");
  document.body.classList.toggle("reader-paper", prefs.theme === "paper");
  document.body.classList.remove("reader-font-1", "reader-font-2", "reader-font-n1", "reader-lead-tight", "reader-lead-loose");
  if (prefs.font === 1) document.body.classList.add("reader-font-1");
  if (prefs.font >= 2) document.body.classList.add("reader-font-2");
  if (prefs.font < 0) document.body.classList.add("reader-font-n1");
  if (prefs.leading < 0) document.body.classList.add("reader-lead-tight");
  if (prefs.leading > 0) document.body.classList.add("reader-lead-loose");
  document.documentElement.style.setProperty("--reader-bright", String(Math.max(0.55, Math.min(1, (Number(prefs.bright) || 100) / 100))));
  document.querySelectorAll("[data-reader-width]").forEach((btn) => btn.classList.toggle("is-on", btn.dataset.readerWidth === prefs.width));
  document.querySelectorAll("[data-reader-mode]").forEach((btn) => btn.classList.toggle("is-on", btn.dataset.readerMode === prefs.mode));
  document.getElementById("readerGap")?.classList.toggle("is-on", Boolean(prefs.gap));
  document.getElementById("readerFit")?.classList.toggle("is-on", prefs.fit === "height");
  document.getElementById("readerAuto")?.classList.toggle("is-on", Boolean(prefs.auto));
  document.getElementById("readerTheme")?.classList.toggle("is-on", prefs.theme === "paper");
  document.getElementById("readerLeading")?.classList.toggle("is-on", Boolean(prefs.leading));
  const bright = document.getElementById("readerBright");
  if (bright) bright.value = String(prefs.bright || 100);
  document.querySelector(".manga-pages")?.classList.toggle("is-paged", prefs.mode === "page");
}

function readerPosKey(kind, source, id, chapter) {
  return `${kind}:${source}:${id}:${chapter}`;
}

function readerChapterLink(row, chapter, chapterHref) {
  return `<a href="${chapterHref(row)}" data-title="${esc(`${row.title || ""} ${row.number || ""} ${row.id}`.toLowerCase())}" class="${String(row.id) === String(chapter) ? "is-current" : ""}"><span dir="auto">${esc(row.title || `Chapter ${row.number || row.id}`)}</span><small>${esc(String(row.number ?? ""))}</small></a>`;
}

async function fillReaderChapterList({ kind, source, id, lang, chapter, chapterHref, startPage, totalPages }) {
  const list = document.querySelector("#readerChapters .reader-chapters__list");
  if (!list || !totalPages) return;
  const seen = new Set([...list.querySelectorAll("a")].map((link) => link.getAttribute("href")));
  for (let page = startPage; page <= totalPages; page += 1) {
    if (!document.querySelector(".reader-shell")) return;
    try {
      const data = await readerCall("chapters", { kind, source, id, page, lang });
      for (const row of data.chapters || []) {
        const href = chapterHref(row);
        if (seen.has(href)) continue;
        seen.add(href);
        list.insertAdjacentHTML("beforeend", readerChapterLink(row, chapter, chapterHref));
      }
      document.getElementById("readerChapterFilter")?.dispatchEvent(new Event("input"));
    } catch { break; }
  }
}

function wireReader({ kind, source, id, chapter, isManga, pages, prev, next, chapterHref }) {
  document.body.classList.add("is-reading");
  const prefs = readerPrefs();
  applyReaderPrefs(prefs);
  const posKey = readerPosKey(kind, source, id, chapter);
  let savedRatio = 0;
  try {
    const raw = JSON.parse(localStorage.getItem(READER_POS) || "{}")[posKey];
    const value = typeof raw === "number" ? raw : Number(raw?.r || 0);
    savedRatio = value > 0 && value <= 1 ? value : 0;
  } catch {}

  const setImmersive = (on) => {
    document.body.classList.toggle("is-immersive", on);
    const exit = document.getElementById("readerExit");
    if (exit) exit.hidden = !on;
  };

  let pageIndex = Math.max(1, Math.round((savedRatio || 0) * Math.max(pages - 1, 1)) + (savedRatio > 0.01 ? 0 : 1));
  if (savedRatio <= 0.01) pageIndex = 1;
  const pageFigures = () => [...document.querySelectorAll(".manga-page")];
  const showPaged = (num) => {
    const figures = pageFigures();
    if (!figures.length) return;
    pageIndex = Math.max(1, Math.min(figures.length, num));
    figures.forEach((figure, index) => figure.classList.toggle("is-active", index === pageIndex - 1));
    const img = figures[pageIndex - 1]?.querySelector("img");
    if (img) img.loading = "eager";
    const ahead = figures[pageIndex]?.querySelector("img");
    if (ahead) ahead.loading = "eager";
    window.scrollTo({ top: 0, behavior: "auto" });
  };
  const syncMode = () => {
    applyReaderPrefs(prefs);
    if (isManga && prefs.mode === "page") showPaged(pageIndex);
  };

  document.querySelectorAll("[data-reader-width]").forEach((btn) => {
    btn.addEventListener("click", () => {
      prefs.width = btn.dataset.readerWidth;
      saveReaderPrefs(prefs);
      applyReaderPrefs(prefs);
    });
  });
  document.querySelectorAll("[data-reader-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (prefs.mode !== "page") pageIndex = Number(document.getElementById("readerPageJump")?.value || 1);
      prefs.mode = btn.dataset.readerMode;
      if (prefs.mode === "page") {
        clearInterval(readerAutoTimer);
        readerAutoTimer = 0;
      }
      saveReaderPrefs(prefs);
      syncMode();
      if (prefs.mode !== "page") goToPage(pageIndex);
    });
  });
  document.getElementById("readerGap")?.addEventListener("click", () => {
    prefs.gap = !prefs.gap;
    saveReaderPrefs(prefs);
    applyReaderPrefs(prefs);
  });
  document.getElementById("readerFit")?.addEventListener("click", () => {
    prefs.fit = prefs.fit === "height" ? "width" : "height";
    saveReaderPrefs(prefs);
    applyReaderPrefs(prefs);
  });
  document.getElementById("readerBright")?.addEventListener("input", (event) => {
    prefs.bright = Number(event.target.value) || 100;
    saveReaderPrefs(prefs);
    applyReaderPrefs(prefs);
  });
  document.getElementById("readerFontDown")?.addEventListener("click", () => {
    prefs.font = Math.max(-1, (prefs.font || 0) - 1);
    saveReaderPrefs(prefs);
    applyReaderPrefs(prefs);
  });
  document.getElementById("readerFontUp")?.addEventListener("click", () => {
    prefs.font = Math.min(2, (prefs.font || 0) + 1);
    saveReaderPrefs(prefs);
    applyReaderPrefs(prefs);
  });
  document.getElementById("readerLeading")?.addEventListener("click", () => {
    prefs.leading = prefs.leading === 1 ? -1 : prefs.leading === -1 ? 0 : 1;
    saveReaderPrefs(prefs);
    applyReaderPrefs(prefs);
  });
  document.getElementById("readerTheme")?.addEventListener("click", () => {
    prefs.theme = prefs.theme === "paper" ? "night" : "paper";
    saveReaderPrefs(prefs);
    applyReaderPrefs(prefs);
  });

  const panel = document.getElementById("readerChapters");
  const scrim = document.getElementById("readerChaptersScrim");
  const openPanel = (on) => {
    if (panel) panel.hidden = !on;
    if (scrim) scrim.hidden = !on;
    if (on) panel?.querySelector("a.is-current")?.scrollIntoView({ block: "center" });
  };
  document.getElementById("readerChaptersBtn")?.addEventListener("click", () => openPanel(panel?.hidden));
  document.getElementById("readerChaptersClose")?.addEventListener("click", () => openPanel(false));
  scrim?.addEventListener("click", () => openPanel(false));
  document.getElementById("readerChapterFilter")?.addEventListener("input", (event) => {
    const q = event.target.value.trim().toLowerCase();
    panel?.querySelectorAll("a").forEach((link) => { link.hidden = Boolean(q) && !link.dataset.title.includes(q); });
  });
  document.getElementById("readerImmersive")?.addEventListener("click", () => setImmersive(true));
  document.getElementById("readerExit")?.addEventListener("click", () => setImmersive(false));

  const jump = document.getElementById("readerPageJump");
  const goToPage = (num) => {
    if (prefs.mode === "page") {
      showPaged(num);
      paintPage();
      return;
    }
    const page = document.querySelectorAll(".manga-pages img")[num - 1];
    if (page) page.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const stopAuto = () => {
    prefs.auto = false;
    clearInterval(readerAutoTimer);
    readerAutoTimer = 0;
    saveReaderPrefs(prefs);
    applyReaderPrefs(prefs);
  };
  const startAuto = () => {
    clearInterval(readerAutoTimer);
    if (!prefs.auto || (isManga && prefs.mode === "page")) return;
    readerAutoTimer = setInterval(() => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      if (window.scrollY >= max - 2) {
        stopAuto();
        return;
      }
      window.scrollBy({ top: 2, behavior: "auto" });
    }, 30);
  };
  document.getElementById("readerAuto")?.addEventListener("click", () => {
    prefs.auto = !prefs.auto;
    saveReaderPrefs(prefs);
    applyReaderPrefs(prefs);
    if (prefs.auto) startAuto();
    else stopAuto();
  });
  document.querySelector(".manga-pages")?.addEventListener("click", (event) => {
    if (prefs.mode !== "page" || event.target.closest("button, a")) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const goingNext = event.clientX > rect.left + rect.width / 2;
    goToPage(pageIndex + (goingNext ? 1 : -1));
  });
  window.addEventListener("wheel", () => { if (prefs.auto) stopAuto(); }, { passive: true });
  jump?.addEventListener("change", () => {
    const num = Math.max(1, Math.min(pages, Math.floor(Number(jump.value) || 1)));
    jump.value = String(num);
    goToPage(num);
  });

  const showRetry = (img) => {
    const host = img.closest(".manga-page") || img.parentElement;
    if (!host || host.querySelector(".manga-retry")) return;
    img.hidden = true;
    const box = document.createElement("div");
    box.className = "manga-retry";
    box.innerHTML = `<span>This page failed to load.</span><button type="button">Retry</button>`;
    box.querySelector("button").addEventListener("click", () => {
      box.remove();
      img.hidden = false;
      const url = new URL(img.currentSrc || img.src, location.origin);
      url.searchParams.set("retry", String(Date.now()));
      img.src = url.pathname + url.search;
    });
    host.appendChild(box);
  };
  document.querySelectorAll(".manga-pages img").forEach((img) => {
    img.addEventListener("error", () => showRetry(img));
    if (img.complete && img.naturalWidth === 0) showRetry(img);
  });

  const paintPage = () => {
    const count = document.getElementById("readerPageCount");
    if (!isManga) {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const pct = max > 0 ? Math.round((window.scrollY / max) * 100) : 0;
      if (count) count.textContent = `${pct}%`;
      return;
    }
    const imgs = [...document.querySelectorAll(".manga-pages img")];
    if (!imgs.length) return;
    let current = 1;
    if (prefs.mode === "page") current = pageIndex;
    else {
      imgs.forEach((img, index) => {
        const rect = img.getBoundingClientRect();
        if (rect.height < 8) return;
        if (rect.top < window.innerHeight * 0.45) current = index + 1;
      });
      pageIndex = current;
    }
    if (count) count.textContent = `/ ${imgs.length}`;
    if (jump && document.activeElement !== jump) jump.value = String(current);
  };

  let saveTimer = 0;
  let restoring = savedRatio > 0.01;
  const onScroll = () => {
    paintPage();
    if (restoring) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        const max = document.documentElement.scrollHeight - window.innerHeight;
        const all = JSON.parse(localStorage.getItem(READER_POS) || "{}");
        const ratio = prefs.mode === "page"
          ? (pages > 1 ? (pageIndex - 1) / (pages - 1) : 0)
          : (max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0);
        all[posKey] = { r: ratio };
        const keys = Object.keys(all);
        if (keys.length > 80) delete all[keys[0]];
        localStorage.setItem(READER_POS, JSON.stringify(all));
      } catch {}
    }, 250);
  };
  if (readerScrollHandler) window.removeEventListener("scroll", readerScrollHandler);
  readerScrollHandler = onScroll;
  window.addEventListener("scroll", onScroll, { passive: true });

  if (readerKeyHandler) document.removeEventListener("keydown", readerKeyHandler);
  readerKeyHandler = (event) => {
    if (!document.querySelector(".reader-shell")) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target?.closest?.("input, textarea, select, [contenteditable]")) return;
    if (event.key === "Escape") {
      if (document.body.classList.contains("is-immersive")) setImmersive(false);
      else openPanel(false);
      return;
    }
    if (event.key === "f" || event.key === "F") {
      event.preventDefault();
      setImmersive(!document.body.classList.contains("is-immersive"));
      return;
    }
    if (event.key === "c" || event.key === "C") {
      event.preventDefault();
      openPanel(panel?.hidden);
      return;
    }
    if (event.key === " " && !event.shiftKey) {
      if (event.target?.closest?.("button, a")) return;
      event.preventDefault();
      if (prefs.mode === "page") goToPage(pageIndex + 1);
      else window.scrollBy({ top: Math.round(window.innerHeight * 0.9), behavior: "smooth" });
      return;
    }
    if (prefs.mode === "page" && (event.key === "ArrowDown" || event.key === "ArrowRight")) {
      event.preventDefault();
      goToPage(pageIndex + 1);
      return;
    }
    if (prefs.mode === "page" && (event.key === "ArrowUp" || event.key === "ArrowLeft")) {
      event.preventDefault();
      goToPage(pageIndex - 1);
      return;
    }
    if ((event.key === "ArrowRight" || event.key === "n") && next) {
      event.preventDefault();
      location.hash = chapterHref(next);
    }
    if ((event.key === "ArrowLeft" || event.key === "p") && prev) {
      event.preventDefault();
      location.hash = chapterHref(prev);
    }
  };
  document.addEventListener("keydown", readerKeyHandler);

  const applyRatio = () => {
    if (isManga && prefs.mode === "page") {
      showPaged(savedRatio > 0.01 ? Math.round(savedRatio * Math.max(pages - 1, 1)) + 1 : 1);
      paintPage();
      return;
    }
    const max = document.documentElement.scrollHeight - window.innerHeight;
    if (savedRatio > 0.01 && max > 0) window.scrollTo({ top: Math.round(max * savedRatio), behavior: "auto" });
    else window.scrollTo({ top: 0, behavior: "auto" });
    paintPage();
  };
  const stopRestore = () => { restoring = false; };
  window.addEventListener("wheel", stopRestore, { once: true, passive: true });
  window.addEventListener("touchstart", stopRestore, { once: true, passive: true });
  window.addEventListener("keydown", stopRestore, { once: true });
  requestAnimationFrame(() => requestAnimationFrame(applyRatio));
  document.querySelectorAll(".manga-pages img").forEach((img) => {
    img.addEventListener("load", () => {
      if (restoring) applyRatio();
      else paintPage();
    }, { once: true });
  });
  setTimeout(() => { restoring = false; paintPage(); }, 1800);
  if (isManga && prefs.mode === "page") showPaged(pageIndex);
  if (prefs.auto) startAuto();
  document.querySelectorAll(".manga-pages img").forEach((img, index) => {
    if (index < 4) img.loading = "eager";
  });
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

/* ---------------------------------------------------------- my list */

function viewList(params = new URLSearchParams()) {
  setPageMeta("My list", "Everything you saved on ABYSS");
  const kind = ["movie", "series", "anime"].includes(params.get("kind")) ? params.get("kind") : "";
  const sort = ["title", "year", "rating"].includes(params.get("sort")) ? params.get("sort") : "added";
  const all = Object.values(getList()).map((it, i) => ({ ...it, at: it.at || i }));
  const kindKey = (it) => kindOf(it).toLowerCase();
  const items = all
    .filter((it) => !kind || kindKey(it) === kind)
    .sort({
      added: (a, b) => b.at - a.at,
      title: (a, b) => displayName(a.name).localeCompare(displayName(b.name)),
      year: (a, b) => (Number(b.year) || 0) - (Number(a.year) || 0),
      rating: (a, b) => (num(b.rating) || 0) - (num(a.rating) || 0),
    }[sort]);
  const count = (k) => all.filter((it) => !k || kindKey(it) === k).length;
  const href = (next) => {
    const q = new URLSearchParams();
    const v = { kind, sort, ...next };
    if (v.kind) q.set("kind", v.kind);
    if (v.sort && v.sort !== "added") q.set("sort", v.sort);
    return `#/list${q.toString() ? `?${q}` : ""}`;
  };
  const tab = (k, label) => (k && !count(k) && kind !== k) ? "" : `<a class="chip${kind === k ? " is-on" : ""}" href="${href({ kind: k })}"${kind === k ? ' aria-current="true"' : ""}>${label} <span class="chip__n">${count(k)}</span></a>`;

  app.innerHTML = `
    <div class="wrap">
      <header class="pagehead">
        <h1>My list</h1>
        <p>${all.length ? `${all.length} saved ${all.length === 1 ? "title" : "titles"}. Saved on this device${syncCode() ? " and synced" : ""}.` : "Save titles with “Add to list” and they land here."}</p>
      </header>
      ${all.length ? `
        <div class="resultsbar">
          <div class="chips">${tab("", "All")}${tab("movie", "Movies")}${tab("series", "Series")}${tab("anime", "Anime")}</div>
          <label class="resultsbar__sort">Sort
            <select id="listSort" class="region">
              ${[["added", "Recently added"], ["title", "Title A–Z"], ["year", "Newest"], ["rating", "Top rated"]]
                .map(([v, l]) => `<option value="${v}"${v === sort ? " selected" : ""}>${l}</option>`).join("")}
            </select>
          </label>
        </div>
        ${items.length
          ? `<div class="grid">${items.map((it) => `<div class="listcell">${card(it)}<button class="listcell__remove" type="button" data-id="${esc(it.id)}" aria-label="Remove ${esc(displayName(it.name))} from my list">Remove</button></div>`).join("")}</div>`
          : `<div class="empty"><h2>Nothing here yet</h2><p>No ${esc(kind)} titles in your list.</p></div>`}`
      : `<div class="empty">
          <h2>Your list is empty</h2>
          <p>Open any title and press “Add to list”. Can’t decide? Let ABYSS pick.</p>
          <div class="empty__actions">
            <a class="btn" href="#/surprise">Surprise me</a>
            <a class="btn btn--ghost" href="#/browse/movie">Browse movies</a>
          </div>
        </div>`}
    </div>`;

  document.getElementById("listSort")?.addEventListener("change", (e) => { location.hash = href({ sort: e.target.value }); });
  app.querySelectorAll(".listcell__remove").forEach((btn) => {
    btn.addEventListener("click", () => {
      const it = getList()[btn.dataset.id];
      if (!it) return;
      toggleList(it);
      btn.closest(".listcell").remove();
      toast(`Removed ${displayName(it.name)}`);
      syncNow?.();
      if (!Object.keys(getList()).length) viewList(params);
    });
  });
}

/* ---------------------------------------------------------- surprise */

/* Pick a well-rated title at random and open it. #/surprise or #/surprise/anime.
   Draws only from curated, already-cached charts (TMDB top/popular, AniList),
   never from raw discovery pages, which carry adult documentaries. */
const SURPRISE_ROWS = {
  world: [["world_top_movies", "movie"], ["world_popular_movies", "movie"], ["world_top_tv", "series"], ["world_popular_tv", "series"], ["world_trending", "movie"]],
  anime: [["anilist_popular", "series"], ["anilist_top", "series"], ["anilist_trending", "series"]],
};
const ADULT_WORDS = /\b(x-rated|porn|erotic|adult stars|sex)\b/i;

async function surpriseMe(group = "") {
  const g = group === "anime" ? "anime" : "world";
  app.innerHTML = `<div class="wrap"><div class="read-loading"><span class="spinner"></span><p>Finding something good…</p></div></div>`;
  try {
    const lists = await Promise.all(SURPRISE_ROWS[g].map(([id, type]) => getCatalog({ id, type })));
    const seen = new Set(Object.keys(readProgress()));
    const pool = lists.flat().filter((it) => it.id && posterOf(it) && !seen.has(it.id) && !ADULT_WORDS.test(`${it.name} ${it.description || ""}`));
    const good = pool.filter((it) => (num(it.rating) || 0) >= 7);
    const from = good.length ? good : pool;
    const pick = from[Math.floor(Math.random() * from.length)];
    if (!pick) throw new Error("empty");
    stash(pick);
    location.replace(`#/title/${encodeURIComponent(pick.id)}`);
  } catch {
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Couldn’t pick a title</h2><p>The catalog didn’t answer. Try again in a moment.</p><div class="empty__actions"><a class="btn" href="#/surprise/${g}">Try again</a><a class="btn btn--ghost" href="#/">Home</a></div></div></div>`;
  }
}

/* ---------------------------------------------------------- backup */

function exportData() {
  const data = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith("abyss")) data[k] = localStorage.getItem(k);
  }
  const blob = new Blob([JSON.stringify({ app: "abyss", version: 1, at: new Date().toISOString(), data }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `abyss-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  toast("Backup saved");
}

function importData(file) {
  if (!file) return;
  file.text().then((text) => {
    const parsed = JSON.parse(text);
    if (parsed?.app !== "abyss" || typeof parsed.data !== "object") throw new Error("bad file");
    let n = 0;
    for (const [k, v] of Object.entries(parsed.data)) {
      if (!/^abyss[:\w-]*/.test(k) || typeof v !== "string" || v.length > 2_000_000) continue;
      localStorage.setItem(k, v);
      n += 1;
    }
    toast(`Restored ${n} settings`);
    setTimeout(() => location.reload(), 700);
  }).catch(() => toast("That file isn’t an ABYSS backup"));
}

function openShortcuts() {
  if (document.getElementById("shortcuts")) return;
  const rows = [
    ["Ctrl / ⌘ + K", "Command palette"],
    ["/", "Search titles"],
    ["Space", "Play / pause"],
    ["← / →", "Back / forward 10 seconds"],
    ["F", "Fullscreen"],
    ["M", "Mute"],
    ["P", "Picture in picture"],
    ["N", "Next episode"],
    ["← / →", "Previous / next chapter in the reader"],
    ["C", "Chapter list"],
    ["F", "Focus mode in the reader"],
    ["↑ / ↓", "Previous / next page in page mode"],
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
  document.body.classList.remove("is-novels", "is-reading", "is-immersive", "reader-wide", "reader-full", "reader-gap", "reader-font-1", "reader-font-2", "reader-font-n1", "reader-paged", "reader-fit-height", "reader-paper", "reader-lead-tight", "reader-lead-loose");
  document.documentElement.style.removeProperty("--reader-bright");
  clearInterval(readerAutoTimer);
  readerAutoTimer = 0;
  if (readerKeyHandler) {
    document.removeEventListener("keydown", readerKeyHandler);
    readerKeyHandler = null;
  }
  if (readerScrollHandler) {
    window.removeEventListener("scroll", readerScrollHandler);
    readerScrollHandler = null;
  }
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
      // "Global" was folded into Movies and Series.
      if (arg === "world") { location.replace(`#/browse/movie${location.hash.includes("?") ? `?${location.hash.split("?")[1]}` : ""}`); return; }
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
    if (head === "list") { setActiveNav("list"); return viewList(params); }
    if (head === "surprise") { setActiveNav(""); return await surpriseMe(arg); }
    if (head === "about") { setActiveNav(""); return await viewAbout(); }

    setActiveNav("home");
    await viewHome();
  } catch (err) {
    console.error(err);
    app.innerHTML = `<div class="wrap"><div class="empty"><h2>Something went wrong</h2><p>${esc(err?.message || err)}</p><div class="read-detail__actions" style="justify-content:center;margin-top:16px"><button class="btn btn--sm" type="button" data-action="reload">Try again</button><a class="btn btn--ghost btn--sm" href="#/">Back home</a></div></div></div>`;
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
const suggestMemo = new Map();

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
    b.setAttribute("aria-selected", String(i === suggestIndex));
  });
  if (suggestIndex >= 0) {
    searchInput.setAttribute("aria-activedescendant", `sug-${suggestIndex}`);
    suggestBox.querySelector(`#sug-${suggestIndex}`)?.scrollIntoView({ block: "nearest" });
  } else searchInput.removeAttribute("aria-activedescendant");
}

function bindSuggest() {
  suggestBox?.querySelectorAll(".suggest__row").forEach((btn) => {
    btn.addEventListener("click", () => chooseSuggest(Number(btn.dataset.i)));
  });
  suggestBox?.querySelectorAll(".suggest__del").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      removeRecent(btn.dataset.q);
      renderRecent();
      searchInput.focus();
    });
  });
  suggestBox?.querySelector(".suggest__clear")?.addEventListener("click", (e) => {
    e.stopPropagation();
    try { localStorage.setItem(pk("recent"), "[]"); } catch {}
    closeSuggest();
    searchInput.focus();
  });
}

/* Wrap the part of a title that matches the query in <mark>. Escapes everything. */
function markMatch(text, query) {
  const value = String(text || "");
  const q = String(query || "").trim();
  if (!q) return esc(value);
  const at = value.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return esc(value);
  return `${esc(value.slice(0, at))}<mark>${esc(value.slice(at, at + q.length))}</mark>${esc(value.slice(at + q.length))}`;
}

/* Scraped catalogs append junk to names ("Interstellar 2014 مترجم", "(2016) Movie").
   Strip it for display and pull a missing year out of the name. */
function cleanTitle(it) {
  const original = displayName(it.name);
  let year = String(it.year || "");
  let name = original
    .replace(/\s+(?:english\s+)?(?:movie|film)\s*$/i, "")
    .replace(/\s+(?:مترجم|مترجمة|مدبلج|مدبلجة|اون لاين|أون لاين|كامل|كاملة|HD)(?=\s|$)/g, "");
  const junk = name !== original;
  // "(2016)" is always metadata; a bare trailing year only when junk followed it
  // or it repeats the known year ("Blade Runner 2049" keeps its number).
  name = name.replace(/\s*[([]((?:19|20)\d{2})[)\]]/, (m, y) => { year = year || y; return " "; });
  name = name.replace(/\s+((?:19|20)\d{2})\s*$/, (m, y) => {
    if (!junk && y !== year) return m;
    year = year || y;
    return "";
  });
  name = name.replace(/\s{2,}/g, " ").trim();
  return { name: name || original, year };
}

function kindOf(it) {
  if (it.group === "anime" || it.type === "anime") return "Anime";
  return it.type === "series" ? "Series" : "Movie";
}

function renderRecent() {
  const recent = getRecent();
  if (!suggestBox || !recent.length) return closeSuggest();
  suggestItems = recent.map((q) => ({ query: q }));
  suggestIndex = -1;
  searchInput.removeAttribute("aria-activedescendant");
  suggestBox.innerHTML =
    `<div class="suggest__label"><span>Recent searches</span><button class="suggest__clear" type="button">Clear</button></div>` +
    recent.map((q, i) => `<div class="suggest__item">
        <button class="suggest__row suggest__row--q" id="sug-${i}" role="option" aria-selected="false" data-i="${i}" type="button">
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 2"/></svg>
          <span>${esc(q)}</span>
        </button>
        <button class="suggest__del" type="button" data-q="${esc(q)}" aria-label="Remove ${esc(q)} from recent searches">✕</button>
      </div>`).join("");
  suggestBox.hidden = false;
  searchInput.setAttribute("aria-expanded", "true");
  bindSuggest();
}

function renderSuggest(items, query = "") {
  if (!suggestBox) return;
  if (!items.length && !query.trim()) return closeSuggest();
  suggestQuery = query || searchInput.value.trim();
  // Several catalogs carry the same title: keep the first of each name + kind.
  const seen = new Set();
  const titles = items.filter((it) => {
    const k = `${cleanTitle(it).name.toLowerCase()}|${kindOf(it)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, suggestQuery ? 6 : 8);
  suggestItems = suggestQuery ? [...titles, { query: suggestQuery, all: true }] : titles;
  suggestIndex = -1;
  searchInput.removeAttribute("aria-activedescendant");
  const rowAttrs = (i) => `id="sug-${i}" role="option" aria-selected="false" data-i="${i}" type="button"`;
  suggestBox.innerHTML =
    (titles.length ? `<div class="suggest__label"><span>Titles</span><kbd>↑ ↓ Enter</kbd></div>` : `<div class="suggest__label"><span>No quick matches</span></div>`) +
    suggestItems.map((it, i) => it.all
      ? `<button class="suggest__row suggest__row--q suggest__row--all" ${rowAttrs(i)}>
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M16.5 16.5 21 21" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
          <span>See all results for “${esc(it.query)}”</span>
        </button>`
      : `<button class="suggest__row" ${rowAttrs(i)}>
          <i class="suggest__thumb"><img src="${esc(cdnImg(posterOf(it), 92, 60))}" alt="" loading="lazy" /></i>
          <span><b dir="auto">${markMatch(cleanTitle(it).name, suggestQuery)}</b><small>${esc([kindOf(it), cleanTitle(it).year, it.original && String(it.original).toLowerCase() !== String(it.name).toLowerCase() && !ARABIC.test(it.original) ? it.original : ""].filter(Boolean).join(" · "))}</small></span>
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
  const key = query.toLowerCase();
  // Typing back over a query you already saw answers instantly.
  if (suggestMemo.has(key)) return renderSuggest(suggestMemo.get(key), query);
  suggestTimer = setTimeout(async () => {
    try {
      const d = await api(`/api/suggest?q=${encodeURIComponent(query)}`);
      const items = (d.items || []).filter(kidSafe);
      suggestMemo.set(key, items);
      if (suggestMemo.size > 120) suggestMemo.delete(suggestMemo.keys().next().value);
      if (seq !== suggestSeq || searchInput.value.trim() !== query) return;
      renderSuggest(items, query);
    } catch {}
  }, 160);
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
  if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    if (getComputedStyle(searchForm).display === "none") {
      document.body.classList.add("search-open");
      mobileSearch?.setAttribute("aria-expanded", "true");
    }
    searchInput.focus();
    searchInput.select();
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











