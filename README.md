# ABYSS

A streaming and reading browser for **worldwide** films, series, anime, novels,
manga, comics and classic literature — an English interface, Arabic-market sources,
AI search, self-hosted watch parties and a native reader.

No build step for the frontend: a Node HTTP server plus static HTML/CSS/JS, with
Python bridges for provider resolution and the reading library.

```bash
npm start                      # http://localhost:4321
PORT=8080 npm start
```

Node 18+ (tested on 22), Python 3.12 with `requests` and `beautifulsoup4` for the
reader bridge.

## Deploy

`DEPLOY.md` compares the free options (home tunnel, Oracle Always Free, Render
demo) and includes a `Dockerfile`, `render.yaml` and a systemd unit. The server
reports `GET /api/health` for uptime checks.

## Features

| | |
|---|---|
| **Search** | Arabic normalisation + spelling variants (بريكنج/بريكنغ), compact matching, instant autocomplete (260 ms debounce), recent searches, actor/person results, filters (type / year / decade / genre), NVIDIA smart mode |
| **Library** | Genre / decade / language / A-Z filters, rating/newest sort, infinite 60-card chunks, empty-filter recovery |
| **Discovery** | Similar titles, trailer modal, where-to-watch by country (TMDB + JustWatch), Top 10 rail, person pages, **TMDB collections (السلسلة)**, personalised «لأنك شاهدت», release calendar, instant summary (local, upgraded by on-device AI / NVIDIA) |
| **Library** | Profiles with PIN + kids filter, watchlist (قائمتي), continue watching, resume playback, progress bars, **opt-in cross-device sync (code, merges newest progress)** |
| **UI** | Command palette (`Ctrl/Cmd+K`), `?` shortcuts sheet, **Arabic voice search (ar-SA)**, **spatial navigation for remotes**, **PWA share target**, subtitle size/background controls, settings panel, watch-history page, **installable PWA**, season/episode browser with stills, RTL-first layout |
| **Playback** | progressive resolve, source preflight, stall/error failover to the next source then to an embed, autoplay next, PiP, **Media Session lock-screen controls**, **screen wake lock**, **skip intro/recap/credits via IntroDB (movies + TV) and AniSkip (anime)** with optional auto-skip, **HLS quality menu**, **playback speed**, HLS audio **and subtitle** track pickers, **keyless Arabic subtitles from MovieBox**, MP4 download |
| **Social** | watch parties: host role, **shared source** so everyone plays the same stream, host-only control toggle, SSE sync with drift correction, chat + presence (rate-limited), share sheet |

## Design

- RTL-first. Alexandria for display, IBM Plex Sans Arabic for text, one amber accent on a warm near-black ground.
- Home: poster-led hero (backdrop + poster + one primary action), a ranked Top 10 rail, a full-bleed **spotlight** band for a second editorial pick, then the catalog rails.
- Cards: 2:3 posters, play affordance on hover, progress bar, skeleton loading, and an ABYSS placeholder if a poster is missing.
- Pill buttons with hover lift and press states, amber focus rings, reduced-motion respected, one select style everywhere.
- Posters heal themselves: the edge CDN retries the original URL, then the app falls back to a branded placeholder; old watch entries with empty posters are repaired from `/api/item` on the next home visit.

## Catalog

| Layer | Source | Coverage |
|---|---|---|
| **Worldwide** | TMDB (`language=ar-SA`) | 54 rows: trending, popular, top rated, now playing, upcoming, TV, 17 movie genres, 7 TV genres, 14 countries, Arabic, documentary |
| **Arabic market** | Arabic-Nuvio addon catalog | 29 rows of Arabic and Turkish-dubbed titles |
| **Anime** | AniList GraphQL + Nuvio anime rows | 12 rows, 138 titles on page 1, playable via `mal:` ids |

Worldwide items use TMDB ids; providers and embed resolvers accept them directly.

## Providers

Tested against the full provider set; only these returned real streams from this
network, so the rest stay on disk but are no longer probed:

| Provider | What it returns | Time |
|---|---|---|
| **Akwam** | 9 MP4 renditions, Arabic hard-subs | ~4 s |
| **CimaCloud** | EgyBest HLS 1080p/720p, validated playability | ~3–5 s |
| **Alooy TV** | Turkish/Gulf/Arabic series, dubbed Arabic HLS (native ids) | ~1.2 s |
| **AKO Arabic** | 11 upstream Arabic sources (ShoofLive, ShoofVod, TXCima, KStarDima, ArabSeed…) 480p/320p MP4 + HLS | ~7–11 s |
| **Krtoon Zaman** | Arabic cartoons/anime: 2,293 series + 1,607 films, HLS/MP4 from Uqload | ~1–3 s |
| **Carateen** | Arabic movies/series/anime direct 1080p HLS (3rabi source) | ~0.5–1.7 s |
| **QDrama** | Asian drama HLS from its own watch pages | ~1.4–2.5 s |
| **ShahidWBas** | Ramadan series HLS from its own watch pages | ~0.6–2.2 s |
| **Asia2TV** | Asian drama HLS (native ids) | ~1–2 s |
| **Aflaam** | 3 MP4 renditions (movies) | ~7 s |
| **3isk** | 1080p HLS for Arabic series | ~1–2 s |
| **ani-cli-arabic** | Anime Slayer 720p/480p MP4, Stardima Arabic dub | ~8–12 s |
| **EgyDead** | HLS; curl_cffi fast path + real Chrome fallback | **~2–3 s** fast, 10–35 s Chrome fallback, cached |
| **VixSrc** (via FlixMomo) | signed HLS, multi-audio + subtitle renditions | ~0.3 s |
| **MovieBox** | **subtitles only** — real Arabic SRTs, keyless; `play-info` returns a 23 s decoy | ~1.8 s |

Resolution is Arabic-first but speed-aware: **VixSrc + Akwam run together in the
first batch** (VixSrc answers in <0.5 s, Akwam's 1080p MP4 in ~4 s). EgyDead and
Aflaam run only as the second batch when the first did not produce enough.
Provider-native ids (`alooy_…`, `akwam_…`, `3isk_…`, `aia2tv_…`) go straight to their
own source. Results are cached for 6 minutes (EgyDead for 10) and a provider that
times out twice is benched for 10 minutes. Measured cold: **Dark Knight 1.3 s**,
**Arcane 2.4 s**, **Inception 4.5 s with 10 streams including Akwam 1080p**;
warm resolves are instant. Cinemana and CEE need an Iraqi network; the other
Arabic scrapers returned nothing at all. Hovering «شاهد الآن» on a title page
also warms the stream cache before the click.

Tested against **Game of Thrones, Breaking Bad and The Last of Us**: only
**Akwam, Alooy TV, 3isk, VixSrc** and **EgyDead** produced real series
streams, so the other **54 provider files were moved to `providers/_disabled/`**
(reversible) and removed from the runtime lists. TuktukCima "worked" but returned
IMDb trailers, not episodes, so it was disabled too.

## Read — novels, manga, comics & classics

ABYSS now has a native reading library at `#/read`, with no iframe and no external Folio app. Everything runs through ABYSS's own server and `tools/reader_bridge.py`.

- **Novels** — search, metadata, chapter lists and chapter text from NovelPhoenix.
- **Manga / manhwa** — Manga Lek (the deepest Arabic library), WeebCentral (large English library), MangaKakalot (120k-title index), MangaSwat (Arabic API) and MangaDex (multilingual fallback).
- **Comics** — XOXO Comics for Western comics (DC/Marvel/indie) plus MangaDex as a fallback.
- **Classics** — Project Gutenberg for public-domain world literature and Shamela for Arabic heritage books.
- **Manga Lek** — the deepest Arabic manga/manhwa catalog. Catalog and search use the site's open Madara endpoint; details, chapter lists and chapter pages use a warm Chrome helper (`tools/lek_solver.py`) that clears Cloudflare's managed challenge. Covers and page images are proxied with the Manga Lek referer.
- **Manga Lek helper** — the server starts `tools/lek_solver.py` automatically. It needs Playwright and Google Chrome (`pip install playwright`). It opens a real Chrome window (positioned off-screen) once, then reuses the session. Set `ABYSS_LEK=0` to disable it, or run `python tools/lek_solver.py` yourself.
- **Reader** — text reader with saved progress, or vertical manga reader with proxied page images. `tools/reader_server.py` keeps one Python worker warm for shelves and chapters; set `ABYSS_READER_SERVER=0` to fall back to one-shot processes.
- **Library** — `Continue reading` on the home page and `#/read`; progress is stored in the browser under `abyss:reading`.
- **Images** — page and cover images are proxied by `/api/read/image` with the correct referer, so hotlink protection and CORS do not break the reader. Add `&w=860` to have the reader worker resize and convert to WebP (cached in `data/image-cache`, 7 days). Set `ABYSS_IMAGE_RESIZE=0` to serve originals.
- **Build** — `npm run build:assets` regenerates `public/js/app.min.js` and `public/css/abyss.min.css`. Rebuild and bump `?v=` after editing the source files.

The old `#/novels` route redirects to `#/read`. The Folio Next.js app is no longer required.

### Manga Lek helper (local)

```bash
.venv/Scripts/pip install playwright
# Google Chrome must be installed for the best Cloudflare pass rate.
.venv/Scripts/python tools/lek_solver.py   # optional: the server starts it too
```

The helper keeps one warm browser tab on `mangalik.net`, serves it on
`127.0.0.1:8790`, and caches detail/chapter HTML in `data/lek-cache/`. The first
request can take ~20 seconds while Cloudflare clears; later requests are fast.

### Chapter translation (English → Arabic)

English NovelPhoenix chapters have a **ترجمة للعربية** button in the reader.
Translation runs in a background job on the server, so long chapters do not need
to hold one browser request open. The completed Arabic is stored under
`data/translations/` and reopening the chapter reuses it without another NVIDIA
call.

```bash
# .env (server-side only)
NVIDIA_API_KEY=nvapi-...
NVIDIA_TRANSLATION_MODEL=nvidia/nemotron-3-ultra-550b-a55b
```

- Requests go only to `https://integrate.api.nvidia.com/v1/chat/completions`;
  the key is never sent to the browser.
- The centralized prompt lives in `tools/translation.mjs` and is versioned with
  `TRANSLATION_PROMPT_VERSION`. Bump it when changing translation rules.
- The cache key includes the novel, chapter, source-content hash, target
  language, model and prompt version. A changed source or prompt starts a new
  translation; the old record stays until a replacement succeeds.
- Long chapters are split at paragraph boundaries, with a short previous
  segment as context. Truncated responses are retried in smaller pieces.
- If `NVIDIA_API_KEY` is missing, the endpoint returns a clear configuration
  error and the English reader remains untouched.
- Mount `data/` as a volume in production; otherwise translations are lost on
  redeploy like the rest of the app's local data.

## Addon integrations

ABYSS also consumes community Stremio/Nuvio addons directly, so their catalogs and
streams appear next to the native providers:

| Addon | What it adds |
|---|---|
| **AKO Arabic** (`akotv.sweenyxq.me`) | 11 Arabic sources; 6 catalog shelves (Arabic movies/series, Ramadan, Turkish, classics, anime); 320p/480p MP4 + HLS |
| **Krtoon Zaman** (`krtoonzaman.albranmaze7.workers.dev`) | 2,293 Arabic cartoon/anime series + 1,607 films; 1080p/720p/360p HLS |
| **Cinemeta** (`v3-cinemeta.strem.io`) | IMDb-only title fallback when the local index and TMDB are thin |
| **OpenSubtitles v3** (`opensubtitles-v3.strem.io`) | Keyless Arabic SRT for movies **and episodes** |
| **YIFY** (`yifysubtitles.ch`) | Keyless Arabic movie subtitles, ZIP → WebVTT |

Catalog items from AKO/Krtoon are prefixed (`ako_`, `krtoon_`) and resolved by their
own module, so they keep working even when the generic providers change.

## Subtitles

Arabic-subbed releases come from the Arabic providers themselves (Akwam ships
Arabic hard-subs), so playback does not depend on any subtitle API. For worldwide
titles, HLS sources expose their own subtitle renditions and the player lists them
in the «الترجمة» menu (Arabic auto-selected when present).

**Keyless Arabic subtitles:** MovieBox's guest API (`visitor-login` → signed
search → `resource/v2` → `get-ext-captions`) returns real Arabic SRTs for many
global titles, with no account. The files are often **Windows-1256**, so
`/api/subs.vtt` detects the encoding, decodes it to UTF-8 and strips the
OpenSubtitles ad cue before serving WebVTT. The player turns the Arabic track on
automatically. MovieBox's `play-info` video URLs are a deliberate 23-second
decoy, so only its subtitle endpoint is used.

**OpenSubtitles v3 (new):** the keyless Stremio addon
`opensubtitles-v3.strem.io/subtitles/{movie|series}/{tt…[:s:e]}.json` returns Arabic
SRTs for both films and episodes. Verified: Breaking Bad S1E1 → 2 Arabic tracks in
~50 ms, served as WebVTT through `/api/subs.vtt`.

**YIFY fallback (new):** for movies, `yifysubtitles.ch/movie-imdb/<tt>` is fetched
keylessly with a browser UA, the first Arabic release is downloaded as a ZIP,
extracted in-process (`zlib.inflateRawSync`) and served as WebVTT from
`/api/subs/yify?t=…`. Verified: Inception (`tt1375666`) returns a 106 KB Arabic
VTT in ~0.8 s. This covers movies even when MovieBox has no Arabic track.

Optional external subtitle search (silent when no key is set):

```
WYZIE_API_KEY=...            # sub.wyzie.io — free key, 1,000 req/day
OPENSUBTITLES_API_KEY=...    # api.opensubtitles.com fallback
OPENSUBTITLES_USER=...
OPENSUBTITLES_PASS=...
```

`GET /api/subs` resolves Arabic tracks by IMDb/TMDB id (season/episode aware).
`GET /api/subs.vtt` converts SRT → WebVTT on the fly and proxies the file, so the
browser can attach it as a `<track>` even when the subtitle host blocks CORS.
The UI never asks for a key: without one, sources and HLS tracks carry the subtitles.

## Performance

- Home paints in **~360 ms** (FCP, local) after trimming font weights and lazy-rendering rails below the fold (`content-visibility`).
- Stream resolution is **prefetched from the title page** on hover, focus or 2.5 s idle; the watch page then finds the 6-minute cache. Measured: **111 ms** from click to sources after a prefetch; cold, the first direct stream lands in **0.5–2 s** and a full list in **2–9 s**.
- Browse paints **60 cards at a time** and loads the next chunk on scroll; native shelves continue with TMDB discovery after their catalogs run out, and the last page no longer advertises a phantom "more".
- Duplicate provider/TMDB cards are merged by normalized title + year; episode feeds (QDrama, ShahidWBas, 3isk latest) are collapsed to one card per series instead of leaking episodes into browse.
- Release tags (`WEB-DL`, `AMZN`, `Prime`, `480p`, `NETFLIX`, leading فيلم/مسلسل) are stripped from display titles.
- The search index crawls every native row plus 3 pages of each TMDB row into `data/search-index.json`, and imports the upstream Nuvio **store snapshots** (`data/nuvio-store/`, 49 catalogs; ~27k unique titles) so provider shelves are not limited to the published 50-item pages. Rebuilt every 6 h or on start.
- Library rows that exist beyond the addon (Akwam Arabic, Alooy Gulf/Arabic/Turkish, AflamStream series, MoviesDrive, Bollyflix, Moviesmod) are served locally from those snapshots.
- Search ranks by Arabic/English/original title, folds Latin accents (ı, ş, ğ, ü) and Arabic hamza/ة/ى variants, strips filler words (`مترجم`, years) for TMDB, and queries `search/tv` + `search/movie` alongside `search/multi`.
- IntroDB skip timestamps are cached with the metadata; the skip button appears within a second of the segment starting.
- Identical resolves are deduplicated in flight; empty results are cached for 45 s so a retry is instant.
- Search is cached 5 min (773 ms → **4 ms**) and smart search 15 min (7 s → **14 ms**); most title queries answer in **30–300 ms** from the index.
- Subtitles start loading in parallel with the stream and are cached 30 min (3.2 s → **13 ms**).
- Provider health shortens the Akwam priority window after repeated timeouts; Akwam and VixSrc run in parallel so a slow Arabic scraper no longer blocks playback.
- `/api/stream` rejects loopback/LAN/redirect SSRF targets, blocks HTML/image responses from the ABYSS origin, retries CDNs with incomplete TLS chains, and caps open-ended MP4 ranges at 4 MB.
- Request Host is allowlisted to localhost/private/LAN addresses (blocks DNS rebinding), cross-origin CORS headers are no longer sent, media playlists are capped at 4 MB, search/suggest/resolve have concurrency guards, and posters must be http(s) with no quote/control characters.
- Local provider ids whose scraper is dead fall back to Akwam/EgyDead by title for at most 8 seconds; watch-page ids (QDrama/ShahidWBas) never receive a season/episode argument.

## Cross-device sync (اختياري)

Settings → «المزامنة بين الأجهزة» → create a code (`ABYSS-XXXXXXXX`) and enter the
same code on another device. Progress, watchlist and recent searches are stored in
`data/sync/<code>.json` on the server; progress merges by newest timestamp, lists
merge as a union. No account and no cloud — the code is the only secret. Auto-sync
runs at start, every 60 s and when the tab is hidden.

## Anime (ani-cli-arabic)

Anime is resolved by [ani-cli-arabic](https://github.com/np4abdou1/ani-cli-arabic)'s
own provider engine through `tools/anime_bridge.py`:

```bash
.venv/Scripts/pip install ani-cli-arabic
```

It tries **Anime Slayer** (720p/480p MP4, Arabic-subbed) then **Stardima**
(Arabic dub), returning real direct files instead of iframes. The bridge is
cached for 10 minutes. `anicli` is tried first for every anime title, then VixSrc.

## EgyDead (Cloudflare, automatic)

`https://tv11.egydead.live` is behind Cloudflare's managed challenge. A **fresh
`cf_clearance` + curl_cffi (Chrome TLS impersonation)** can read the site and the
CDN1/hoster players directly; ABYSS uses that as a **2–3 s fast path**. When a
page needs real JS (StreamHG, some movie hosters), it falls back to **nodriver**
with a persistent Chrome profile in `data/chrome-profile`.

- `tools/egydead_http.py`: curl_cffi search → page (`POST View=1`) → series/season/episode
  → CDN1 Inertia `props.streams` or unpacked hoster JS (EarnVids/vidmoly) → HLS
- `tools/egydead_bridge.py`: real Chrome fallback; exports the fresh cookie/UA so
  the next request can use the fast path again
- the first HLS master wins; the URL is cached for 10 min

Install once:

```bash
.venv/Scripts/pip install nodriver curl_cffi
```

Run either path alone:

```bash
.venv/Scripts/python tools/egydead_http.py '{"title":"Inception","type":"movie"}'
.venv/Scripts/python tools/egydead_bridge.py '{"title":"Inception","type":"movie"}'
.venv/Scripts/python tools/egydead_http.py '{"title":"Breaking Bad","type":"series","season":1,"episode":1}'
```

The Cloudflare cookie is stored by Chrome inside `data/chrome-profile`; run
`python tools/egydead_cookie.py` to refresh it if the profile is ever removed.
The first run opens a real Chrome window (moved off-screen); later runs reuse the
warm profile. HLS playlists from vidmoly/streamruby are rewritten through
`/api/stream`, because their child playlists do not send CORS headers.

Without nodriver (for example in a plain Docker image) the provider falls back to
the cookie-only HTTP path and is skipped when no `data/egydead.cookie` exists.

## Watch together (سهرة)
`#/party/CODE` plays one film or episode for everyone at the same second.

- **One source for all** — only the first viewer resolves; the exact stream URL is
  broadcast, so every guest plays the same file, quality and audio track.
- **Clock-free sync** — the room clock starts when a state message arrives, so
  device clock skew is irrelevant. Drift is corrected in two tiers: playback-rate
  nudge (±6%) between 250 ms and 0.9 s, hard seek above 0.9 s, 2 s poll.
- **Host role** — first joiner owns the room, can lock controls to host-only;
  host transfers automatically when they leave.
- **Late joiners** get the source and timestamp in the join handshake, then a
  «اضغط للانضمام» button if the browser blocks autoplay.
- Chat is rate-limited (6 msgs / 5 s), presence live, Empty rooms expire after 6 h.
- Verified end-to-end on two clients: **0.08 s apart** mid-playback, pause/seek
  propagated, zero console errors.

Inviting people (they must be able to reach your server):

```bash
# same Wi-Fi — the «نسخ رابط السهرة» button swaps localhost for the LAN IP
http://192.168.1.x:4321/#/party/CODE

# remote, free
tailscale serve 4321
cloudflared tunnel --url http://localhost:4321
```

The server proxies the video, so guests do not need provider accounts or a VPN to
the providers. Only direct streams (mp4/HLS) can be synchronised — iframe embeds
are cross-origin and stay as a fallback outside parties.

## AI search

```
NVIDIA_API_KEY=nvapi-...     # build.nvidia.com, free ~40 RPM
NVIDIA_CHAT_MODEL=nvidia/nemotron-3-ultra-550b-a55b
NVIDIA_EMBED_MODEL=nvidia/nemotron-3.5-embed-8b
```

Tested working with the key in `.env`. **Nemotron 3 Ultra 550B** is the default —
fastest of the tested models (~3.4 s) and returns valid JSON; fallbacks are
`nemotron-3.5-lightning-30b-a3b` then `kimi-k3.1-pro` (slower, reasoning-heavy).

A chat model turns the query into filters (`keywords`, `type`, `genres`,
`language`, `yearFrom/To`, `sort`), then TMDB discover + embeddings rerank the
results. «فيلم كوري رعب» → `horror + ko`, «اكشن امريكي» → `action + en`.
Without a key a local parser does the same thing; with a bad key it degrades
silently to that parser.

```bash
TMDB_API_KEY=...             # optional; falls back to the public demo key
TMDB_LANG=ar-SA
```

## cenima-cli (optional real resolver)

[cenima-cli](https://github.com/np4abdou1/cenima-cli) is the movies/series/anime
counterpart to ani-cli-arabic (TopCinema, Arabic subs). Instead of re-implementing
its scraper, ABYSS runs its real Python code through `tools/cenima_bridge.py`.

```bash
python -m venv .venv
.venv/Scripts/pip install "git+https://github.com/np4abdou1/cenima-cli.git"
# server auto-detects .venv/Scripts/python.exe, or set CENIMA_PYTHON
```

| Endpoint | Purpose |
|---|---|
| `GET /api/cenima/status` | installed? version |
| `GET /api/cenima/search?q=` | its search, as JSON |
| `/api/resolve` | appends its streams when direct links < 3 |

The bridge emits JSON (`search`, `resolve`, `status`), so the Node server never
needs to import Python. If the site is rate-limiting (HTTP 429) the bridge
returns zero results and the other providers carry the request.

## Cast & characters

- **TMDB** `credits` — cast, character names, director/creator (Arabic locale)
- **Jikan (MAL)** — anime characters + voice actors
- **TVmaze** — series fallback

## Watch parties

SSE room state (`play`, `pause`, `seek`), chat and presence, with 1.5 s drift
correction and echo guards. In-memory, 6 h TTL. Direct streams only — iframe
players are cross-origin and cannot be synchronised.

For voice/video or hundreds of viewers: LiveKit (self-hosted WebRTC SFU) or
PartyKit / Cloudflare Durable Objects for room state.

## API

| Endpoint | Purpose |
|---|---|
| `GET /api/rows` | 117 row definitions (world + Arabic + anime) |
| `GET /api/browse?group=world\|movie\|series\|anime&page=` | merged paged grid |
| `GET /api/library?group=&genre=&decade=&lang=&sort=&type=&page=` | filtered TMDB/AniList library + native provider titles |
| `GET /api/catalog?type=&id=&skip=` | one row page |
| `GET /api/search?q=` | persistent index (~4k titles) + TMDB multi/tv/movie search |
| `GET /api/smart-search?q=` | parsed intent + ranked results |
| `GET /api/item?id=` | metadata (TMDB numeric or IMDb) |
| `GET /api/meta?id=&type=&name=` | cast, crew, genres, runtime |
| `GET /api/subs?…` | Arabic subtitle tracks |
| `GET /api/subs.vtt?u=` | SRT → WebVTT proxy |
| `POST /api/resolve` | `{id,type,season,episode}` → streams |
| `GET /api/embeds?…` | 8 iframe fallbacks (VidSrc family) |
| `GET /api/stream?u=&r=` | media proxy (Range, Referer, expired-cert retry) |
| `POST /api/party` · `/events` · `/state` · `/chat` | watch party |

## Sources

**Streams:** Cinemana, CEE, Akwam, FaselHD, MyCima, Shahid4u, CimaNow, WeCima,
EgyDead, Aflaam, Top Cinema, CimaClub, TukTukCima, TuniFlix, FlixMomo, QFilm,
EGYBET, MySeed, AflamStream, CimaTN, 5TV, Oscar TV, ShahidWBas, CimaLight,
QDrama, LodyNet, Krmzy, Eseek, Asia2TV, Anime3rb, Anime4Up, WitAnime, Animerco,
AnimeWitcher, Anime Phoenix, AnimeRift, Bristege … plus VidSrc / VidLink /
VidSrc XYZ / 2Embed / EmbedSU / VidSync / CineSrc / LordFlix.

**Metadata:** TMDB, Jikan, TVmaze.
**Subtitles:** Wyzie Subs, OpenSubtitles.
**AI:** NVIDIA NIM.

### Open-source tools this builds on / credits

| Tool | Stack | Notes |
|---|---|---|
| [luffy](https://github.com/DemonKingSwarn/luffy) | Go | Cinejoy resolver, movies & TV |
| [mov-cli](https://github.com/mov-cli/mov-cli) | Python | plugin scraper framework |
| [cine-cli](https://github.com/4shil/cine-cli) | Node | TMDB + embed providers (source of the embed list) |
| [kunai](https://github.com/KitsuneKode/kunai) | TypeScript | anime/movies/TV terminal UI |
| [MovieBox-TUI](https://github.com/mesamirh/MovieBox-Tui) | Rust | multi-provider TUI |
| [octopus](https://github.com/Wraient/octopus) | Go | vadapav API client |
| [ani-cli](https://github.com/pystardust/ani-cli) | Shell | anime |
| [ani-cli-arabic](https://github.com/np4abdou1/ani-cli-arabic) | Python | Arabic anime sources |
| [Arabic-Nuvio](https://github.com/SafaaSalam/Arabic-Nuvio) | JS | catalog + Arabic providers |

## Structure

```
server.mjs              API, TMDB catalog, subtitles, SSE parties, proxy
providers/              59 Arabic-Nuvio provider modules (25bd4f38, CommonJS)
public/
  index.html
  css/abyss.css
  js/app.js
```

## Performance

- **Brotli / zstd / gzip** with `ETag`/`304`; `/api/rows` 9.9 KB → **1.7 KB**; hashed assets `immutable`.
- **wsrv.nl image CDN**: posters resized + WebP + Cloudflare edge cache, `srcset` w185/w342/w500.
- **Service worker**: app shell, catalog APIs (stale-while-revalidate), image cache (400 entries); offline shell.
- **Source preflight**: the player probes the first 4 direct links with a 1-byte range request and plays the fastest.
- **Instant start**: `preconnect` to the stream origin + `preload` of the HLS manifest, `preload="auto"`, and a poster/blur backdrop instead of a bare spinner.
- **ABR priming**: last session's measured bandwidth is reused (`abrEwmaDefaultEstimate`), `startFragPrefetch`, `startLevel 0` on first visit → first frame sooner.
- **Stall watchdog**: a source that gives no metadata in 7 s is dropped and the next one is tried automatically.
- **Autoplay next** with an 8 s countdown, plus background resolution of the next episode at 80 %.
- **Progressive resolve** (SSE, per-provider emission): first playable source ~3 s.
- **Warm-up** of world/anime/movie rows on boot; **103 Early Hints** with preconnects; keep-alive upstream agents.
- Grid cards use `content-visibility: auto`; hover prefetch of title metadata.

### Tools evaluated (2026)

| Tool | Verdict |
|---|---|
| `wsrv.nl` / weserv/images | **adopted** — free, no key, WebP + Cloudflare edge |
| hls.js (~17k★) | **kept** — lightest HLS engine, tuned ABR |
| Shaka Player (~8.2k★) | DASH+DRM only; overkill here |
| Vidstack / Media Chrome / Plyr | merging into Video.js 10; Vidstack is security-only until 2028 — **not adopted** |
| Speculation Rules API | prerender not usable with hash routing; hover prefetch implemented manually |
| Service Worker SWR | **adopted** |

## QoL

- Continue watching shelf + resume from the last position.
- Next-episode button, quality/source memory per title.
- Picture-in-picture, keyboard shortcuts (`space`, `←/→`, `f`, `m`, `p`, `n`).
- Infinite scroll on browse, hover prefetch of title metadata.

## Known limits

- **Cinemana / CEE** only answer Iraqi (Earthlink) networks.
- **Anime providers** return 403 to plain Node `fetch` behind Cloudflare on many
  networks; embed players cover playback.
- Some media CDNs serve **expired certificates**; the proxy retries those
  without verification (media only).
- The default TMDB key is a public demo key — set `TMDB_API_KEY` for production.
- Parties are in-memory and expire after 6 hours.

## Legal

ABYSS hosts nothing. It indexes third-party catalogs and plays links those
providers return. Streaming or downloading copyrighted material may be illegal
where you live; personal, self-hosted use only.






