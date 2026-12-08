#!/usr/bin/env python3
"""Extract playable streams from EgyDead with a real Chrome.

EgyDead's movie pages expose hoster links only after a POST, and those hosters
(StreamHG, EarnVids, Mixdrop, DoodStream) hide their media URL behind
obfuscated JavaScript. Plain HTTP clients cannot follow that, so this bridge
drives a real Chrome through nodriver, lets the hoster's own player fetch the
stream, and reads the resulting m3u8/mp4 URL from the network or the video tag.

Input (argv[1], JSON):
    {"title": "Inception", "type": "movie", "season": 1, "episode": 1}

Output (stdout, JSON):
    {"ok": true, "streams": [{"url": "...", "quality": "1080", "type": "hls",
     "referer": "https://hoster/...", "label": "StreamHG"}]}
"""
from __future__ import annotations

import asyncio
import contextlib
import http.cookiejar
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.parse import quote
import urllib.request

import msvcrt
import nodriver as uc

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")

BASE = "https://tv11.egydead.live"
ROOT = Path(__file__).resolve().parent.parent
PROFILE = ROOT / "data" / "chrome-profile"
LOCK = ROOT / "data" / ".chrome.lock"

MEDIA_RE = re.compile(r"\.(m3u8|mp4|txt)(\?|$)|/master\.(txt|m3u8)", re.I)
BAD_RE = re.compile(r"(cvt-|googlevideo|youtube|/ads?/|advert|\bpreview\b|\btrailer\b|pixibay|streamruby|cdnsync|tiktokcdn|ad-site)", re.I)


@contextlib.contextmanager
def profile_lock(timeout: float = 120.0):
    LOCK.parent.mkdir(parents=True, exist_ok=True)
    fh = open(LOCK, "a+b")
    start = time.time()
    try:
        while True:
            try:
                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.time() - start > timeout:
                    raise TimeoutError("chrome profile is busy")
                time.sleep(0.4)
        yield
    finally:
        with contextlib.suppress(Exception):
            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
        fh.close()


COOKIE_OUT = ROOT / "data" / "egydead.cookie"
UA_OUT = ROOT / "data" / "egydead.ua"


async def save_cookies(browser, page) -> None:
    """Export the current clearance so the Node fast path can use it."""
    try:
        cookies = await browser.cookies.get_all()
        jar = {}
        for c in cookies:
            domain = str(getattr(c, "domain", "") or "")
            if "egydead" in domain:
                jar[str(c.name)] = str(c.value or "")
        if not jar:
            return
        ua = await page.evaluate("navigator.userAgent")
        COOKIE_OUT.parent.mkdir(parents=True, exist_ok=True)
        COOKIE_OUT.write_text("; ".join(f"{k}={v}" for k, v in jar.items()), encoding="utf-8")
        UA_OUT.write_text(str(ua), encoding="utf-8")
    except Exception:
        pass


async def wait_for(page, expr: str, timeout: float = 25.0):
    """Poll a JS expression until it is truthy, then return it."""
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            last = await page.evaluate(expr)
        except Exception:
            last = None
        if last:
            return last
        await asyncio.sleep(0.6)
    return last


async def goto(page, url: str):
    """Navigate without waiting for ads/analytics; callers poll for content."""
    try:
        await page.evaluate(f"location.href = {json.dumps(url)}")
    except Exception:
        try:
            await page.get(url)
        except Exception:
            pass
    await asyncio.sleep(0.4)


def best_height(url: str, referer: str = "") -> str:
    """Read the HLS master and return its tallest variant (e.g. '720')."""
    try:
        req = urllib.request.Request(
            url, headers={"User-Agent": "Mozilla/5.0 Chrome/159.0.0.0", "Referer": referer}
        )
        text = urllib.request.urlopen(req, timeout=10).read().decode("utf-8", "replace")
    except Exception:
        return ""
    heights = [int(h) for h in re.findall(r"RESOLUTION=\d+x(\d+)", text)]
    return str(max(heights)) if heights else ""


def capture_media(tab, bucket: list[str]):
    def handler(event):
        try:
            url = str(event.response.url)
        except Exception:
            return
        if MEDIA_RE.search(url) and not BAD_RE.search(url) and url not in bucket:
            bucket.append(url)

    tab.add_handler(uc.cdp.network.ResponseReceived, handler)
    return handler


async def resolve(payload: dict) -> dict:
    title = str(payload.get("title") or "").strip()
    if not title:
        return {"ok": False, "error": "no title"}

    async with _locked_browser() as browser:
        search_url = f"{BASE}/?s={quote(title)}"
        page = await browser.get(search_url, new_tab=True)
        # Cloudflare interstitial: wait for the real search results.
        anchors_raw = await wait_for(
            page,
            """(() => {
              const out = [...document.querySelectorAll('li.movieItem a')].map(a => ({href: a.href, title: a.title || a.innerText}));
              return out.length ? JSON.stringify(out) : null;
            })()""",
            45,
        )
        anchors = json.loads(anchors_raw) if anchors_raw else None
        if not anchors:
            return {"ok": False, "error": "not found on EgyDead"}
        await save_cookies(browser, page)

        wanted = title.lower()
        anchors.sort(key=lambda a: (0 if wanted in (a.get("title") or "").lower() else 1))
        target = anchors[0].get("href") or ""
        page_url = target
        await goto(page, target)

        # Series: series page -> season page -> episode page.
        if str(payload.get("type") or "movie") != "movie":
            season = max(1, int(payload.get("season") or 1))
            episode = max(1, int(payload.get("episode") or 1))
            season_url = await wait_for(
                page,
                f"""(() => {{
                  const a = [...document.querySelectorAll('a[href*="/season/"]')]
                    .find(a => /-s0*{season}\\/$/.test(a.pathname));
                  return a ? a.href : null;
                }})()""",
                12,
            )
            if season_url:
                await goto(page, season_url)
            ep_url = await wait_for(
                page,
                f"""(() => {{
                  const a = [...document.querySelectorAll('a[href*="/episode/"]')]
                    .find(a => /-s0*{season}e0*{episode}\\/$/.test(a.pathname));
                  return a ? a.href : null;
                }})()""",
                12,
            )
            if ep_url:
                await goto(page, ep_url)

        # Movie/series page: the play button posts View=1 and injects servers.
        servers_raw = await wait_for(
            page,
            """(() => {
              const items = [...document.querySelectorAll('.serversList li[data-link]')];
              if (items.length) return JSON.stringify(items.map(li => ({link: li.dataset.link, label: li.innerText.trim()})));
              const f = document.querySelector('form input[name="View"]');
              if (f) { f.form.submit(); return null; }
              const ifr = document.querySelector('iframe[src*="/iframe/"]');
              return ifr ? JSON.stringify([{link: ifr.src, label: 'CDN'}]) : null;
            })()""",
            25,
        )
        servers = json.loads(servers_raw) if servers_raw else None
        if not servers:
            return {"ok": False, "error": "no servers"}
        if os.environ.get("EGY_DEBUG"):
            print("servers", json.dumps(servers, ensure_ascii=False), file=sys.stderr)

        html = await page.get_content()
        quality = "1080"
        m = re.search(r"(\d{3,4})p", html)
        if m and m.group(1) in ("480", "720", "1080", "2160"):
            quality = m.group(1)

        streams = []

        # CDN1 iframes resolve over HTTP and are instant; try them first.
        for server in servers[:4]:
            link = str(server.get("link") or "")
            if "/iframe/" not in link:
                continue
            url, media_ref = await cdn1_stream(link)
            if url:
                streams.append({
                    "url": url,
                    "quality": best_height(url, media_ref) or quality,
                    "type": "hls" if re.search(r"m3u8|master\.txt", url, re.I) else "mp4",
                    "referer": media_ref or link,
                    "label": server.get("label") or "CDN",
                })
                return {"ok": True, "streams": streams}

        # Hoster players are obfuscated JavaScript; race them in parallel and
        # take the first tab that actually requests a playlist.
        jobs = []
        for server in servers[:3]:
            link = str(server.get("link") or "")
            if link.startswith("http") and "/iframe/" not in link:
                jobs.append((server, link))

        task_map = {asyncio.create_task(hoster_media(browser, link)): (server, link) for server, link in jobs}
        if os.environ.get("EGY_DEBUG"):
            print("jobs", [l for _, l in jobs], file=sys.stderr)
        pending = set(task_map)
        deadline = time.time() + 15
        try:
            while pending and time.time() < deadline:
                done, still = await asyncio.wait(
                    pending, timeout=max(0.5, deadline - time.time()), return_when=asyncio.FIRST_COMPLETED
                )
                pending = still
                for task in done:
                    try:
                        media = task.result()
                    except Exception:
                        media = ""
                    if not media:
                        continue
                    server, link = task_map[task]
                    streams.append({
                        "url": media,
                        "quality": best_height(media, link) or quality,
                        "type": "hls" if re.search(r"m3u8|master\.txt", media, re.I) else "mp4",
                        "referer": link,
                        "label": server.get("label") or "",
                    })
                    return {"ok": True, "streams": streams}
        finally:
            for task in pending:
                task.cancel()

        return {"ok": False, "streams": []}


async def cdn1_stream(link: str) -> tuple[str, str]:
    """CDN1 (a1sgt2f54.sbs) exposes its mirrors through an Inertia partial."""
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    opener.addheaders = [("User-Agent", "Mozilla/5.0 Chrome/159.0.0.0")]
    try:
        html = opener.open(link, timeout=15).read().decode("utf-8", "replace")
    except Exception:
        return "", ""
    m = re.search(r'<script[^>]*type="application/json"[^>]*>([\s\S]*?)</script>', html)
    if not m:
        return "", ""
    try:
        data = json.loads(m.group(1))
    except Exception:
        return "", ""
    headers = {
        "X-Inertia": "true",
        "X-Inertia-Version": data.get("version", ""),
        "X-Inertia-Partial-Component": "files/mirror/video",
        "X-Inertia-Partial-Data": "streams",
        "User-Agent": "Mozilla/5.0 Chrome/159.0.0.0",
    }
    req = urllib.request.Request(link, headers=headers)
    try:
        body = opener.open(req, timeout=15).read().decode("utf-8", "replace")
        partial = json.loads(body)
    except Exception:
        return "", ""
    items = partial.get("props", {}).get("streams", {}).get("data", [])
    preferred = ["vidmoly", "uqload", "streamwish", "mixdrop", "doodstream", "voe", "streamruby"]
    for item in items:
        mirrors = sorted(
            item.get("mirrors", []),
            key=lambda mm: (preferred.index(mm.get("driver", "")) if mm.get("driver") in preferred else 99),
        )
        for mirror in mirrors:
            url = str(mirror.get("link") or "")
            if url.startswith("//"):
                url = "https:" + url
            if not url.startswith("http"):
                continue
            if os.environ.get("EGY_DEBUG"):
                print("mirror", mirror.get("driver"), url[:80], file=sys.stderr)
            if MEDIA_RE.search(url) and works(url, link):
                return url, link
            try:
                req = urllib.request.Request(
                    url, headers={"User-Agent": "Mozilla/5.0 Chrome/159.0.0.0", "Referer": link}
                )
                text = opener.open(req, timeout=10).read().decode("utf-8", "replace")
            except Exception:
                continue
            m2 = re.search(r"https?://[^\"'\\\s]+(?:master\.m3u8|\.m3u8)[^\"'\\\s]*", text, re.I)
            if m2 and works(m2.group(0), url):
                return m2.group(0), url
    return "", ""


def works(url: str, referer: str) -> bool:
    try:
        req = urllib.request.Request(
            url, headers={"User-Agent": "Mozilla/5.0 Chrome/159.0.0.0", "Referer": referer}
        )
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status == 200
    except Exception:
        return False


async def hoster_media(browser, link: str) -> str:
    bucket: list[str] = []
    tab = await browser.get("about:blank", new_tab=True)
    try:
        await tab.send(uc.cdp.network.enable())
        capture_media(tab, bucket)
        try:
            await asyncio.wait_for(tab.get(link), 15)
        except Exception:
            pass

        end = time.time() + 14
        while time.time() < end and not bucket:
            try:
                found = await tab.evaluate(
                    """(() => {
                      try {
                        if (typeof jwplayer === 'function') {
                          const pl = jwplayer().getPlaylist() || [];
                          for (const item of pl) {
                            const srcs = item.sources || [];
                            for (const s of srcs) {
                              if (s.file && /^https?:/i.test(s.file) && !/blob:/i.test(s.file)) return s.file;
                            }
                            if (item.file && /^https?:/i.test(item.file)) return item.file;
                          }
                        }
                      } catch (e) {}
                      const v = document.querySelector('video');
                      const urls = [];
                      if (v && v.currentSrc && /^https?:/i.test(v.currentSrc)) urls.push(v.currentSrc);
                      if (v && v.src && /^https?:/i.test(v.src)) urls.push(v.src);
                      urls.push(...[...document.querySelectorAll('video source')].map(s => s.src).filter(Boolean));
                      urls.push(...performance.getEntriesByType('resource').map(e => e.name));
                      return urls.find(u => /(\\.m3u8|\\.mp4|master\\.txt)(\\?|$)/i.test(u) && !/cvt-|googlevideo|youtube|trailer|pixibay/i.test(u)) || null;
                    })()"""
                )
            except Exception:
                found = None
            if found:
                return str(found)
            with contextlib.suppress(Exception):
                await tab.evaluate("(() => { const v = document.querySelector('video'); if (v) { v.muted = true; v.play().catch(() => {}); } })()")
            await asyncio.sleep(0.8)
        return bucket[0] if bucket else ""
    finally:
        with contextlib.suppress(Exception):
            await tab.close()


@contextlib.asynccontextmanager
async def _locked_browser():
    with profile_lock():
        browser = await uc.start(
            headless=False,
            browser_args=[
                "--window-position=-32000,-32000",
                "--window-size=1280,900",
                "--disable-blink-features=AutomationControlled",
                "--no-first-run",
                "--no-default-browser-check",
                "--autoplay-policy=no-user-gesture-required",
            ],
            user_data_dir=str(PROFILE),
        )
        try:
            yield browser
        finally:
            with contextlib.suppress(Exception):
                browser.stop()
            await asyncio.sleep(0.3)


def main() -> int:
    try:
        payload = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    except Exception:
        payload = {}
    try:
        result = asyncio.run(resolve(payload))
    except Exception as exc:
        result = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
