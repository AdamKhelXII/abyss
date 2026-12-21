/* ABYSS service worker: app shell, catalog SWR, image cache. */
const VERSION = "abyss-v116";
const IMAGE_CACHE = "abyss-img-v1";
const API_CACHE = "abyss-api-v1";
const ASSET_CACHE = "abyss-asset-v1";
const FONT_CACHE = "abyss-font-v1";
const SHELL = ["/", "/favicon.svg", "/icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll(SHELL))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => ![VERSION, IMAGE_CACHE, API_CACHE, ASSET_CACHE, FONT_CACHE].includes(k)).map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

const lastTrim = new Map();
async function trim(name, max) {
  const now = Date.now();
  if (now - (lastTrim.get(name) || 0) < 30000) return;
  lastTrim.set(name, now);
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length <= max) return;
  for (const k of keys.slice(0, keys.length - max)) await cache.delete(k);
}

async function safePut(cacheName, request, response) {
  try {
    if (!response || response.status !== 200 || response.type === "opaque") {
      if (response?.type === "opaque") {
        const cache = await caches.open(cacheName);
        await cache.put(request, response);
      }
      return;
    }
    const cache = await caches.open(cacheName);
    await cache.put(request, response.clone());
  } catch {}
}

async function staleWhileRevalidate(request, cacheName, max, maxAgeMs = 45000) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) {
    const date = Date.parse(cached.headers.get("date") || "");
    if (Number.isFinite(date) && Date.now() - date < maxAgeMs) return cached;
  }
  const network = fetch(request)
    .then((res) => {
      if (res && res.ok) {
        safePut(cacheName, request, res.clone());
        trim(cacheName, max);
      }
      return res;
    })
    .catch(() => cached);
  return cached || network;
}

async function cacheFirst(request, cacheName, max) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const res = await fetch(request);
    if (res && (res.ok || res.type === "opaque")) {
      safePut(cacheName, request, res.clone());
      trim(cacheName, max);
    }
    return res;
  } catch {
    return cached || Response.error();
  }
}

async function networkFirst(request) {
  try {
    const res = await fetch(request);
    if (res && res.ok) safePut(VERSION, request, res.clone());
    return res;
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    if (request.mode === "navigate") return caches.match("/");
    throw new Error("offline");
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  if (req.mode === "navigate" && url.pathname === "/share") {
    const q = url.searchParams.get("text") || url.searchParams.get("url") || url.searchParams.get("title") || "";
    event.respondWith(Response.redirect(`/#/search?q=${encodeURIComponent(q)}`, 303));
    return;
  }

  if (url.pathname === "/api/stream" || url.pathname === "/api/subs.vtt" ||
      url.pathname === "/api/resolve" || url.pathname === "/api/resolve/stream") {
    return;
  }

  if (url.origin !== self.location.origin) {
    // Web fonts: the files never change, the stylesheet rarely does.
    if (url.hostname === "fonts.gstatic.com") { event.respondWith(cacheFirst(req, FONT_CACHE, 40)); return; }
    if (url.hostname === "fonts.googleapis.com") { event.respondWith(staleWhileRevalidate(req, FONT_CACHE, 40, 864e5)); return; }
    if (req.destination === "image") event.respondWith(cacheFirst(req, IMAGE_CACHE, 400));
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    if (/^\/api\/(rows|catalog|browse|item|meta|subs)$/.test(url.pathname)) {
      event.respondWith(staleWhileRevalidate(req, API_CACHE, 200, 120000));
    }
    return;
  }

  if (req.destination === "image") {
    event.respondWith(cacheFirst(req, IMAGE_CACHE, 400));
    return;
  }

  if (url.pathname.startsWith("/css/") || url.pathname.startsWith("/js/") || url.pathname === "/favicon.svg") {
    event.respondWith(url.search ? cacheFirst(req, ASSET_CACHE, 80) : networkFirst(req));
    return;
  }

  if (req.mode === "navigate") event.respondWith(networkFirst(req));
});
