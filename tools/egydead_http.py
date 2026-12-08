#!/usr/bin/env python3
"""Fast EgyDead resolver: curl_cffi + the saved Cloudflare clearance.

Only works for pages that expose the CDN1 player directly (most series and
some movies). The nodriver bridge remains the fallback for obfuscated hosters.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from urllib.parse import quote

from curl_cffi import requests

BASE = "https://tv11.egydead.live"
ROOT = Path(__file__).resolve().parent.parent
COOKIE_FILE = ROOT / "data" / "egydead.cookie"
UA_FILE = ROOT / "data" / "egydead.ua"
MEDIA_RE = re.compile(r"\.(m3u8|mp4|txt)(\?|$)|/master\.(txt|m3u8)", re.I)
BAD_RE = re.compile(r"(streamruby|cdnsync|tiktokcdn|ad-site|googlevideo|youtube|/ads?/)", re.I)


def read(path: Path, default: str = "") -> str:
    try:
        return path.read_text(encoding="utf-8").strip()
    except Exception:
        return default


def clean(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", str(text or ""))).strip()


def key(text: str) -> str:
    value = str(text or "").lower()
    value = re.sub(r"[\u064B-\u065F\u0670]", "", value)
    value = re.sub(r"[\u0623\u0625\u0622\u0671]", "\u0627", value)
    value = value.replace("\u0649", "\u064A").replace("\u0629", "\u0647")
    return re.sub(r"[^0-9a-z\u0600-\u06FF]+", " ", value).strip()


def make_session() -> requests.Session:
    session = requests.Session(impersonate="chrome131")
    session.headers.update(
        {
            "User-Agent": read(UA_FILE) or "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.0.0",
            "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
            "Accept-Language": "ar,en;q=0.8",
        }
    )
    cookie = read(COOKIE_FILE)
    for part in cookie.split(";"):
        if "=" not in part:
            continue
        name, value = part.split("=", 1)
        name = name.strip()
        value = value.strip()
        if not name:
            continue
        for domain in ("tv11.egydead.live", ".egydead.live"):
            try:
                session.cookies.set(name, value, domain=domain)
            except Exception:
                pass
    return session


def get(session: requests.Session, url: str, **kwargs):
    try:
        return session.get(url, timeout=12, **kwargs)
    except Exception:
        return None


def search(session: requests.Session, title: str, media_type: str) -> tuple[str, list[dict]]:
    res = get(session, f"{BASE}/?s={quote(title)}")
    if not res or res.status_code != 200:
        return "", []
    html = res.text
    links: list[dict] = []
    for block in re.findall(r'<li[^>]+class="[^"]*movieItem[^"]*"[^>]*>([\s\S]*?)</li>', html, re.I):
        href = (re.search(r'<a[^>]+href="(https://tv11\.egydead\.live/[^"]+)"', block, re.I) or [None, ""])[1]
        if not href:
            continue
        label = (re.search(r'<a[^>]+title="([^"]+)"', block, re.I) or [None, ""])[1]
        links.append({"href": href, "text": clean(label)})

    wanted = key(title)
    best, best_score = "", -1
    for item in links:
        href, label = item["href"], item["text"]
        if media_type == "movie" and re.search(r"/(serie|season|episode)/", href, re.I):
            continue
        if media_type == "series" and "/movie/" in href:
            continue
        text, slug = key(label), key(href.rstrip("/").split("/")[-1])
        score = 0
        if wanted and (wanted in text or wanted in slug):
            score = 60
        if slug.startswith(wanted):
            score += 15
        if media_type == "series" and "/serie/" in href:
            score += 25
        if score > best_score:
            best, best_score = href, score
    return best if best_score > 0 else "", links


def find_episode(links: list[dict], season: int, episode: int) -> str:
    pattern = re.compile(rf"-s0*{season}e0*{episode}/$", re.I)
    for item in links:
        if pattern.search(item["href"]):
            return item["href"]
    return ""


def iframe_url(session: requests.Session, page_url: str) -> str:
    res = get(session, page_url)
    if not res or res.status_code != 200:
        return ""
    html = res.text
    found = re.search(r'<iframe[^>]+src="(https?://[^"]+/iframe/[A-Za-z0-9]+)"', html, re.I)
    if found:
        return found.group(1)
    if not re.search(r'<form[^>]+method=["\']post["\']', html, re.I):
        return ""
    post = session.post(
        page_url,
        data={"View": "1"},
        headers={"Referer": page_url, "Content-Type": "application/x-www-form-urlencoded"},
        timeout=12,
    )
    if not post or post.status_code != 200:
        return ""
    found = re.search(r'<iframe[^>]+src="(https?://[^"]+/iframe/[A-Za-z0-9]+)"', post.text, re.I)
    if found:
        return found.group(1)
    found = re.search(r'data-link="(https?://[^"]+/iframe/[A-Za-z0-9]+)"', post.text, re.I)
    return found.group(1) if found else ""


def cdn1(session: requests.Session, iframe: str) -> list[dict]:
    res = get(session, iframe)
    if not res or res.status_code != 200:
        return []
    scripts = re.findall(r'<script[^>]*type="application/json"[^>]*>([\s\S]*?)</script>', res.text, re.I)
    if not scripts:
        return []
    try:
        page = json.loads(scripts[-1])
    except Exception:
        return []
    headers = {
        "X-Inertia": "true",
        "X-Inertia-Version": str(page.get("version") or ""),
        "X-Inertia-Partial-Component": "files/mirror/video",
        "X-Inertia-Partial-Data": "streams",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": iframe,
    }
    api = get(session, iframe, headers=headers)
    if not api or api.status_code != 200:
        return []
    try:
        items = api.json()["props"]["streams"]["data"]
    except Exception:
        return []

    preferred = ["vidmoly", "uqload", "streamwish", "doodstream", "voe", "mixdrop"]
    for item in items:
        try:
            height = str(item.get("resolution") or "").split("x")[1]
        except Exception:
            height = "1080"
        mirrors = sorted(
            item.get("mirrors") or [],
            key=lambda m: preferred.index(m.get("driver", "")) if m.get("driver") in preferred else 99,
        )
        for mirror in mirrors:
            link = str(mirror.get("link") or "")
            if link.startswith("//"):
                link = "https:" + link
            if not link.startswith("http") or BAD_RE.search(link):
                continue
            if MEDIA_RE.search(link):
                return [{"url": link, "quality": height, "type": "hls" if "m3u8" in link or "master.txt" in link else "mp4", "referer": iframe, "label": "CDN1"}]
            page_res = get(session, link, headers={"Referer": iframe})
            if not page_res or page_res.status_code != 200:
                continue
            master = re.search(r"https?://[^\"'\\\s]+(?:master\.m3u8|\.m3u8)[^\"'\\\s]*", page_res.text, re.I)
            if master and not BAD_RE.search(master.group(0)):
                return [{"url": master.group(0), "quality": height, "type": "hls", "referer": link, "label": "CDN1"}]
    return []


def server_links(session: requests.Session, page_url: str) -> tuple[list[str], str]:
    res = get(session, page_url)
    if not res or res.status_code != 200:
        return [], ""
    html = res.text
    links = re.findall(r'data-link="([^"]+)"', html)
    if not links and re.search(r'<form[^>]+method=["\']post["\']', html, re.I):
        post = session.post(
            page_url,
            data={"View": "1"},
            headers={"Referer": page_url, "Content-Type": "application/x-www-form-urlencoded"},
            timeout=12,
        )
        if post and post.status_code == 200:
            html = post.text
            links = re.findall(r'data-link="([^"]+)"', html)
    cleaned = []
    for link in links:
        if link.startswith("//"):
            link = "https:" + link
        if link.startswith("http") and not BAD_RE.search(link):
            cleaned.append(link)
    return cleaned, html


def unpack_dean_edwards(html: str) -> list[str]:
    urls: list[str] = []
    pattern = re.compile(
        r"eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)"
    )
    chars = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"

    def base(n: int, a: int) -> str:
        if n < a:
            return chars[n]
        return base(n // a, a) + chars[n % a]

    for match in pattern.finditer(html):
        packed, a, c, keys = match.group(1), int(match.group(2)), int(match.group(3)), match.group(4).split("|")

        def replace(m: re.Match) -> str:
            token = m.group(0)
            try:
                idx = int(token, a)
            except Exception:
                return token
            return keys[idx] if idx < len(keys) and keys[idx] else token

        decoded = re.sub(r"\b[0-9a-zA-Z]+\b", replace, packed)
        for url in re.findall(r"https?://[^\"'\\\s]+", decoded):
            if MEDIA_RE.search(url) and not BAD_RE.search(url) and url not in urls:
                urls.append(url)
    return urls


def hoster_stream(session: requests.Session, link: str) -> str:
    res = get(session, link)
    if not res or res.status_code != 200:
        return ""
    html = res.text
    if MEDIA_RE.search(link) and not BAD_RE.search(link):
        return link
    for url in re.findall(r"https?://[^\"'\\\s]+", html):
        if MEDIA_RE.search(url) and not BAD_RE.search(url):
            return url
    for url in unpack_dean_edwards(html):
        return url
    return ""


def main() -> int:
    payload = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    title = str(payload.get("title") or "").strip()
    media_type = "series" if payload.get("type") != "movie" else "movie"
    season = max(1, int(payload.get("season") or 1))
    episode = max(1, int(payload.get("episode") or 1))
    if not title:
        print(json.dumps({"ok": False, "error": "no title"}))
        return 1

    session = make_session()
    page, links = search(session, title, media_type)
    streams: list[dict] = []
    if page:
        if media_type == "series":
            direct_ep = find_episode(links, season, episode)
            if direct_ep:
                page = direct_ep
            else:
                res = get(session, page)
                html = res.text if res and res.status_code == 200 else ""
                season_url = next(
                    (h for h in re.findall(r'href="(https://tv11\.egydead\.live/season/[^"]+)"', html, re.I)
                     if re.search(rf"-s0*{season}/$", h, re.I)),
                    "",
                )
                if season_url:
                    sres = get(session, season_url)
                    shtml = sres.text if sres and sres.status_code == 200 else ""
                    ep_url = next(
                        (h for h in re.findall(r'href="(https://tv11\.egydead\.live/episode/[^"]+)"', shtml, re.I)
                         if re.search(rf"-s0*{season}e0*{episode}/$", h, re.I)),
                        "",
                    )
                    if ep_url:
                        page = ep_url
        servers, html = server_links(session, page)
        quality = "1080"
        qm = re.search(r"(\d{3,4})p", html)
        if qm and qm.group(1) in ("480", "720", "1080", "2160"):
            quality = qm.group(1)
        for link in servers[:4]:
            if "/iframe/" in link:
                streams = cdn1(session, link)
                if streams:
                    streams[0]["quality"] = streams[0].get("quality") or quality
                    break
                continue
            media = hoster_stream(session, link)
            if media:
                streams = [{
                    "url": media,
                    "quality": quality,
                    "type": "hls" if re.search(r"m3u8|master\.txt", media, re.I) else "mp4",
                    "referer": link,
                    "label": re.sub(r"^www\.", "", link.split("/")[2]),
                }]
                break

    print(json.dumps({"ok": bool(streams), "streams": streams}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
