#!/usr/bin/env python3
"""ABYSS reader bridge: novels, manga, comics and classics.

Run as a one-shot CLI from server.mjs:
  python tools/reader_bridge.py search --kind manga --source mangakakalot --q "one piece"
  python tools/reader_bridge.py info --kind manga --source mangakakalot --id one-piece
  python tools/reader_bridge.py chapters --kind manga --source mangakakalot --id one-piece
  python tools/reader_bridge.py content --kind manga --source mangakakalot --id one-piece --chapter 1155
  python tools/reader_bridge.py content --kind novel --source novelphoenix --id shadow-slave --chapter 1
  python tools/reader_bridge.py content --kind classic --source gutenberg --id 98 --chapter 3

Output is one JSON object on stdout.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote, urljoin, urlparse

import requests
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
DATA.mkdir(exist_ok=True)
BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
API_UA = "ABYSS/2.1 (reader; contact: example@example.com)"
JSON_HEADERS = {"User-Agent": API_UA, "Accept": "application/json"}
HTML_HEADERS = {"User-Agent": BROWSER_UA, "Accept-Language": "en,ar;q=0.8"}
TIMEOUT = 30


def fetch(url: str, *, headers=None, params=None, json_mode=False, retries=2, timeout=TIMEOUT):
    last = None
    for attempt in range(retries + 1):
        try:
            r = requests.get(url, headers=headers or HTML_HEADERS, params=params, timeout=timeout)
            if json_mode:
                if r.status_code >= 400:
                    raise RuntimeError(f"{url} returned HTTP {r.status_code}")
                return r.json()
            r.raise_for_status()
            return r.text
        except Exception as exc:  # noqa: BLE001
            last = exc
            if attempt < retries:
                time.sleep(0.6 * (attempt + 1))
    raise RuntimeError(str(last) if last else "request failed")


def post_form(url: str, data, *, headers=None, timeout=TIMEOUT):
    merged = {"User-Agent": BROWSER_UA, "X-Requested-With": "XMLHttpRequest"}
    merged.update(headers or {})
    r = requests.post(url, data=data, headers=merged, timeout=timeout)
    r.raise_for_status()
    return r.text


def text_of(node, default=""):
    return node.get_text(" ", strip=True) if node else default


def abs_url(base: str, href: str) -> str:
    return urljoin(base, href or "")


def paragraphs_from_html(html: str) -> list[str]:
    soup = BeautifulSoup(html, "html.parser")
    chunks = []
    for node in soup.select("p, h2, h3, li"):
        value = node.get_text(" ", strip=True)
        if value and len(value) > 1:
            chunks.append(value)
    if not chunks:
        value = soup.get_text("\n", strip=True)
        chunks = [line.strip() for line in value.splitlines() if line.strip()]
    return chunks


# ---------------------------------------------------------------------------
# Novels
# ---------------------------------------------------------------------------

NOVELPHOENIX = "https://novelphoenix.com"


def novelphoenix_search(q: str, page: int = 1):
    html = fetch(NOVELPHOENIX + "/search", params={"keyword": q, "type": "title", "page": page})
    soup = BeautifulSoup(html, "html.parser")
    items = []
    for card in soup.select("li.novel-item"):
        link = card.select_one('a[href^="/novel/"]')
        if not link:
            continue
        title = text_of(card.select_one(".novel-title")) or link.get("title", "")
        image = card.select_one("img[data-src],img[src]")
        cover = abs_url(NOVELPHOENIX, (image.get("data-src") or image.get("src") or "") if image else "")
        stats = [text_of(n) for n in card.select(".novel-stats span")]
        items.append({
            "id": urlparse(link.get("href")).path.rstrip("/").split("/")[-1],
            "title": title,
            "url": abs_url(NOVELPHOENIX, link.get("href")),
            "cover": cover,
            "author": "",
            "meta": " · ".join(s for s in stats if s),
            "type": "Novel",
        })
    return {"items": items, "page": page, "hasMore": len(items) >= 20}


def novelphoenix_info(id_or_url: str, page: int = 1):
    url = id_or_url if id_or_url.startswith("http") else f"{NOVELPHOENIX}/novel/{id_or_url}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one(".novel-info h1") or soup.select_one("h1"))
    author = text_of(soup.select_one('span[itemprop="author"]'))
    image = soup.select_one(".cover img")
    cover = abs_url(NOVELPHOENIX, (image.get("data-src") or image.get("src") or "") if image else "")
    desc = text_of(soup.select_one(".content"))
    genres = [text_of(a) for a in soup.select('.novel-genres a, a[href*="/genre/"]')][:10]
    slug = urlparse(url).path.rstrip("/").split("/")[-1]
    chapters, total_pages, count = novelphoenix_chapters(slug, page)
    return {
        "kind": "novel", "source": "novelphoenix", "id": slug, "title": title, "author": author,
        "cover": cover, "description": desc, "genres": genres, "url": url,
        "chapters": chapters, "chapterCount": count, "chapterPage": page, "chapterPages": total_pages,
        "status": text_of(soup.select_one(".novel-status")),
    }


def novelphoenix_chapters(slug: str, page: int = 1):
    all_chapters = []
    total_pages = page
    count = 0
    html = fetch(f"{NOVELPHOENIX}/novel/{slug}/chapters", params={"page": page} if page > 1 else None)
    soup = BeautifulSoup(html, "html.parser")
    for a in soup.select("ul.chapter-list li a"):
        href = a.get("href", "")
        match = re.search(r"/chapter-([\d.]+)", href)
        if not match:
            continue
        number = match.group(1)
        all_chapters.append({
            "id": number,
            "number": float(number) if "." in number else int(number),
            "title": text_of(a) or f"Chapter {number}",
            "url": abs_url(NOVELPHOENIX, href),
        })
    for a in soup.select('a[href*="page="]'):
        match = re.search(r"page=(\d+)", a.get("href", ""))
        if match:
            total_pages = max(total_pages, int(match.group(1)))
    stat = soup.select_one(".header-stats strong")
    if stat:
        count = int(re.sub(r"[^\d]", "", text_of(stat)) or 0)
    return all_chapters, total_pages, count or len(all_chapters)


def novelphoenix_content(slug_or_url: str, chapter):
    url = slug_or_url if str(slug_or_url).startswith("http") else f"{NOVELPHOENIX}/novel/{slug_or_url}/chapter-{chapter}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    body = soup.select_one("#chapter-container") or soup.select_one(".chapter-content")
    if not body:
        raise RuntimeError("Chapter text is unavailable")
    paragraphs = [text_of(p) for p in body.select("p") if text_of(p)]
    return {
        "kind": "novel", "source": "novelphoenix", "id": slug_or_url,
        "title": text_of(soup.select_one("h1")) or f"Chapter {chapter}",
        "chapter": chapter, "paragraphs": paragraphs, "images": [],
    }


# ---------------------------------------------------------------------------
# MangaSwat (Arabic API)
# ---------------------------------------------------------------------------

SWAT = "https://appswat.com/v2/api/v2"
SWAT_HEADERS = {"User-Agent": BROWSER_UA, "Accept": "application/json", "X-Requested-With": "XMLHttpRequest"}
SWAT_LABELS = {
    "مستمر": "Ongoing", "مكتمل": "Completed", "متوقف": "Hiatus", "ملغي": "Cancelled",
    "مانهوا كوري": "Korean manhwa", "مانجا يابانية": "Japanese manga", "مانهوا صيني": "Chinese manhua",
    "مانجا": "Manga", "مانهوا": "Manhwa", "مانهوا صينية": "Manhua",
}


def swat_label(value: str) -> str:
    return SWAT_LABELS.get((value or "").strip(), value or "")


def swat_search(q: str, page: int = 1, lang: str = "ar"):
    data = fetch(f"{SWAT}/series/", headers=SWAT_HEADERS, params={"search": q, "page_size": 24, "page": page}, json_mode=True)
    items = []
    for row in data.get("results", []):
        poster = row.get("poster") or {}
        genres = [g.get("name", "") for g in row.get("genres", [])][:4]
        items.append({
            "id": str(row.get("id") or ""),
            "title": row.get("title", ""),
            "url": f"https://appswat.com/series/{row.get('id')}/{row.get('slug', '')}",
            "cover": poster.get("medium") or poster.get("thumbnail") or "",
            "author": (row.get("author") or {}).get("name", "") if isinstance(row.get("author"), dict) else "",
            "meta": " · ".join(filter(None, [swat_label((row.get("type") or {}).get("name", "")), swat_label((row.get("status") or {}).get("name", "")), f"{row.get('views_count', 0):,} views"])),
            "type": "Manga",
            "genres": genres,
            "lang": "ar",
        })
    return {"items": items, "page": page, "hasMore": bool(data.get("next"))}


def swat_info(id_or_url: str):
    mid = re.search(r"/series/(\d+)", str(id_or_url))
    mid = mid.group(1) if mid else re.sub(r"\D", "", str(id_or_url))
    data = fetch(f"{SWAT}/series/{mid}/", headers=SWAT_HEADERS, json_mode=True)
    poster = data.get("poster") or {}
    chapters = swat_chapters(mid)
    return {
        "kind": "manga", "source": "mangaswat", "id": mid, "title": data.get("title", ""),
        "author": (data.get("author") or {}).get("name", "") if isinstance(data.get("author"), dict) else "",
        "cover": poster.get("medium") or poster.get("thumbnail") or "",
        "description": data.get("story", ""), "genres": [g.get("name", "") for g in data.get("genres", [])],
        "status": swat_label((data.get("status") or {}).get("name", "")), "type": swat_label((data.get("type") or {}).get("name", "")),
        "url": f"https://appswat.com/series/{mid}/", "chapters": chapters,
        "chapterCount": len(chapters),
    }


def swat_chapters(mid: str):
    chapters = []
    page = 1
    while page <= 30:
        data = fetch(f"{SWAT}/series/{mid}/chapters/", headers=SWAT_HEADERS,
                     params={"order_by": "-order", "page_size": 200, "page": page}, json_mode=True)
        rows = data.get("results", [])
        if not rows:
            break
        for row in rows:
            chapters.append({
                "id": str(row.get("id")),
                "number": row.get("chapter") or str(len(chapters) + 1),
                "title": row.get("title") or f"Chapter {row.get('chapter', '')}",
                "url": f"https://appswat.com/chapter/{row.get('id')}",
            })
        if not data.get("next"):
            break
        page += 1
    chapters.reverse()
    return chapters


def swat_content(mid: str, chapter):
    data = fetch(f"{SWAT}/chapters/{chapter}/", headers=SWAT_HEADERS, json_mode=True)
    images = [row.get("image", "") for row in sorted(data.get("images", []), key=lambda x: x.get("order", 0))]
    return {
        "kind": "manga", "source": "mangaswat", "id": mid, "chapter": chapter,
        "title": data.get("title") or f"Chapter {chapter}", "paragraphs": [], "images": images,
    }


# ---------------------------------------------------------------------------
# Mangakakalot (English, sitemap search + JSON chapters)
# ---------------------------------------------------------------------------

KAKA = "https://www.mangakakalot.art"
KAKA_READ = "https://www.mangagoku.com"
KAKA_INDEX = DATA / "manga-index.json"


def build_kaka_index(force=False):
    if KAKA_INDEX.exists() and not force and time.time() - KAKA_INDEX.stat().st_mtime < 7 * 86400:
        return json.loads(KAKA_INDEX.read_text("utf-8"))
    index = []
    try:
        root = fetch(f"{KAKA}/sitemap.xml")
        maps = re.findall(r"<loc>([^<]+sitemap-comic-[^<]+)</loc>", root)
        for sm in maps:
            xml = fetch(sm)
            for slug in re.findall(r"<loc>https://www\.mangakakalot\.art/manga/([^<]+)</loc>", xml):
                index.append({"s": slug, "t": slug.replace("-", " ").replace("_", " ").title()})
    except Exception:
        pass
    if index:
        KAKA_INDEX.write_text(json.dumps(index, ensure_ascii=False, separators=(",", ":")), "utf-8")
    return index


def kaka_search(q: str, page: int = 1):
    index = build_kaka_index()
    norm = lambda s: re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()
    words = [w for w in norm(q).split() if w]
    scored = []
    slug_q = re.sub(r"[^a-z0-9]+", "-", q.lower()).strip("-")
    for row in index:
        title = row["t"]
        low = title.lower()
        score = 0
        if row["s"] == slug_q:
            score = 100
        elif norm(title) == norm(q):
            score = 90
        elif all(word in low for word in words):
            score = 60 + min(20, len(words))
        elif any(word in low for word in words):
            score = 20
        if score:
            scored.append((score, row))
    scored.sort(key=lambda x: (-x[0], x[1]["t"]))
    total = len(scored)
    start = (page - 1) * 24
    items = [{
        "id": row["s"], "title": row["t"], "url": f"{KAKA}/manga/{row['s']}",
        "cover": "", "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en",
    } for _, row in scored[start:start + 24]]
    if not items and page == 1:
        items = [{
            "id": slug_q, "title": q, "url": f"{KAKA}/manga/{slug_q}",
            "cover": "", "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en",
        }]
    return {"items": items, "page": page, "hasMore": start + 24 < total, "total": total}


def kaka_info(id_or_url: str):
    slug = urlparse(str(id_or_url)).path.rstrip("/").split("/")[-1] if str(id_or_url).startswith("http") else str(id_or_url)
    url = f"{KAKA}/manga/{slug}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one(".manga-info-top h1") or soup.select_one("h1")) or slug.replace("-", " ").title()
    image = soup.select_one(".manga-info-pic img")
    cover = abs_url(KAKA, (image.get("src") or image.get("data-src") or "") if image else "")
    info = text_of(soup.select_one(".manga-info-content"))
    author = ""
    status = ""
    genres = []
    for row in soup.select(".manga-info-content li"):
        value = text_of(row)
        if value.lower().startswith("author"):
            author = value.split(":", 1)[-1].strip()
        if value.lower().startswith("status"):
            status = value.split(":", 1)[-1].strip()
        if value.lower().startswith("genres"):
            genres = [g.strip() for g in value.split(":", 1)[-1].split(",") if g.strip()]
    desc = text_of(soup.select_one(".manga-summary")) or text_of(soup.select_one(".description")) or ""
    if not desc:
        meta = soup.select_one("meta[name='description']")
        candidate = (meta.get("content") or "").strip() if meta else ""
        desc = "" if re.match(r"^(Dive in|Read )", candidate, re.I) else candidate
    chapters = kaka_chapters(slug)
    return {
        "kind": "manga", "source": "mangakakalot", "id": slug, "title": title, "author": author,
        "cover": cover, "description": desc or info[:900], "genres": genres, "status": status,
        "type": "Manga", "url": url, "chapters": chapters, "chapterCount": len(chapters), "lang": "en",
    }


def kaka_chapters(slug: str):
    data = fetch(f"{KAKA}/api/manga/{slug}/chapters", headers=JSON_HEADERS,
                 params={"limit": 5000}, json_mode=True)
    rows = (data.get("data") or {}).get("chapters") or []
    chapters = []
    for row in rows:
        chapters.append({
            "id": row.get("chapter_slug"),
            "number": row.get("chapter_num"),
            "title": row.get("chapter_name") or row.get("chapter_slug"),
            "url": f"{KAKA_READ}/manga/{slug}/{row.get('chapter_slug')}",
        })
    chapters.reverse()
    return chapters


def kaka_content(slug: str, chapter):
    url = chapter if str(chapter).startswith("http") else f"{KAKA_READ}/manga/{slug}/{chapter}"
    html = fetch(url)
    images = re.findall(r'<img[^>]+src="(https://img-r[^"]+?\.(?:webp|jpg|jpeg|png))"', html)
    if not images:
        images = re.findall(r'https://img-r[0-9.]+2xstorage\.com/[^"\\ ]+?\.(?:webp|jpg|jpeg|png)', html)
    seen = []
    for image in images:
        if image not in seen:
            seen.append(image)
    number = re.sub(r"^chapter-", "", str(chapter)).replace("-", ".")
    return {
        "kind": "manga", "source": "mangakakalot", "id": slug, "chapter": chapter,
        "title": f"Chapter {number}", "paragraphs": [], "images": seen,
    }


# ---------------------------------------------------------------------------
# MangaDex (multilingual, big library, comics)
# ---------------------------------------------------------------------------

MD = "https://api.mangadex.org"


def md_search(q: str, page: int = 1, lang: str = "en"):
    params = [("title", q), ("limit", "24"), ("offset", str((page - 1) * 24)), ("includes[]", "cover_art"),
              ("availableTranslatedLanguage[]", lang), ("contentRating[]", "safe"), ("contentRating[]", "suggestive")]
    data = fetch(f"{MD}/manga", headers=JSON_HEADERS, params=params, json_mode=True)
    items = []
    for row in data.get("data", []):
        attrs = row.get("attributes") or {}
        titles = attrs.get("title") or {}
        title = titles.get(lang) or titles.get("en") or next(iter(titles.values()), "")
        cover = ""
        for rel in row.get("relationships", []):
            if rel.get("type") == "cover_art":
                cover = f"https://uploads.mangadex.org/covers/{row['id']}/{rel.get('attributes', {}).get('fileName', '')}"
        items.append({
            "id": row.get("id"), "title": title, "url": f"https://mangadex.org/title/{row.get('id')}",
            "cover": cover, "author": "", "type": "Comic" if attrs.get("originalLanguage") == "en" else "Manga",
            "meta": " · ".join(filter(None, [attrs.get("originalLanguage", "").upper(), attrs.get("status", ""), attrs.get("year") and str(attrs.get("year"))])),
            "lang": lang,
        })
    return {"items": items, "page": page, "hasMore": len(items) >= 24, "total": data.get("total", 0)}


def md_info(id_or_url: str, lang: str = "en"):
    mid = str(id_or_url).rstrip("/").split("/")[-1]
    data = fetch(f"{MD}/manga/{mid}", headers=JSON_HEADERS, params={"includes[]": ["cover_art", "author", "artist"]}, json_mode=True)
    row = data.get("data") or {}
    attrs = row.get("attributes") or {}
    titles = attrs.get("title") or {}
    title = titles.get(lang) or titles.get("en") or next(iter(titles.values()), "")
    cover = ""
    author = ""
    for rel in row.get("relationships", []):
        if rel.get("type") == "cover_art":
            cover = f"https://uploads.mangadex.org/covers/{mid}/{rel.get('attributes', {}).get('fileName', '')}"
        if rel.get("type") == "author":
            author = rel.get("attributes", {}).get("name", "")
    desc = (attrs.get("description") or {}).get(lang) or (attrs.get("description") or {}).get("en") or ""
    chapters = md_chapters(mid, lang)
    return {
        "kind": "manga", "source": "mangadex", "id": mid, "title": title, "author": author,
        "cover": cover, "description": desc, "genres": [t.get("attributes", {}).get("name", "") for t in attrs.get("tags", [])][:8],
        "status": attrs.get("status", ""), "type": "Comic" if attrs.get("originalLanguage") == "en" else "Manga",
        "url": f"https://mangadex.org/title/{mid}", "chapters": chapters, "chapterCount": len(chapters), "lang": lang,
    }


def md_chapters(mid: str, lang: str = "en"):
    params = [("translatedLanguage[]", lang), ("order[chapter]", "asc"), ("limit", "500"),
              ("includes[]", "scanlation_group")]
    data = fetch(f"{MD}/manga/{mid}/feed", headers=JSON_HEADERS, params=params, json_mode=True)
    chapters = []
    for row in data.get("data", []):
        attrs = row.get("attributes") or {}
        chapters.append({
            "id": row.get("id"), "number": attrs.get("chapter") or "", "title": attrs.get("title") or f"Chapter {attrs.get('chapter', '')}",
            "url": f"https://mangadex.org/chapter/{row.get('id')}", "pages": attrs.get("pages", 0), "external": attrs.get("externalUrl") or "",
        })
    return chapters


def md_content(mid: str, chapter):
    data = fetch(f"{MD}/at-home/server/{chapter}", headers=JSON_HEADERS, json_mode=True)
    base = data.get("baseUrl", "")
    chapter_data = data.get("chapter") or {}
    files = chapter_data.get("data") or []
    images = [f"{base}/data/{chapter_data.get('hash', '')}/{name}" for name in files]
    return {"kind": "manga", "source": "mangadex", "id": mid, "chapter": chapter, "title": "", "paragraphs": [], "images": images}


# ---------------------------------------------------------------------------
# Manga Lek (Arabic chapter posts via WordPress REST)
# ---------------------------------------------------------------------------

LEK = "https://mangalekpro.com"


def lek_image(html: str) -> str:
    match = re.search(r'<img[^>]+src="([^"]+\.(?:webp|jpg|jpeg|png))"', html or "", re.I)
    return match.group(1) if match else ""


def lek_clean(value: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", value or "")).strip()


def mangalek_search(q: str, page: int = 1):
    data = fetch(f"{LEK}/wp-json/wp/v2/posts", headers=JSON_HEADERS,
                 params={"search": q, "per_page": 8, "page": page, "_embed": 1}, json_mode=True)
    items = []
    for post in data if isinstance(data, list) else []:
        title = lek_clean((post.get("title") or {}).get("rendered", ""))
        content = (post.get("content") or {}).get("rendered", "")
        items.append({
            "id": str(post.get("id")), "title": title, "url": post.get("link", ""),
            "cover": lek_image(content), "author": "", "meta": "Manga Lek · Arabic chapter",
            "type": "Manga", "lang": "ar",
        })
    return {"items": items, "page": page, "hasMore": len(items) >= 24}


def mangalek_info(id_or_url: str):
    post_id = re.sub(r"\D", "", str(id_or_url))
    post = fetch(f"{LEK}/wp-json/wp/v2/posts/{post_id}?_embed=1", headers=JSON_HEADERS, json_mode=True)
    title = lek_clean((post.get("title") or {}).get("rendered", ""))
    content = (post.get("content") or {}).get("rendered", "")
    images = re.findall(r'<img[^>]+src="([^"]+\.(?:webp|jpg|jpeg|png))"', content, re.I)
    chapter = {"id": str(post.get("id")), "number": "", "title": title, "url": post.get("link", "")}
    return {
        "kind": "manga", "source": "mangalek", "id": str(post.get("id")), "title": title, "author": "",
        "cover": images[0] if images else "", "description": lek_clean(content)[:700], "genres": [],
        "status": "", "type": "Manga", "url": post.get("link", ""), "chapters": [chapter],
        "chapterCount": 1, "lang": "ar", "images": images,
    }


def mangalek_content(id_or_url: str, chapter):
    info = mangalek_info(id_or_url)
    return {"kind": "manga", "source": "mangalek", "id": info["id"], "chapter": chapter,
            "title": info["title"], "paragraphs": [], "images": info.get("images", [])}


# ---------------------------------------------------------------------------
# XOXO Comics (Western comics, WPComics)
# ---------------------------------------------------------------------------

XOXO = "https://xoxocomic.com"


def xoxo_search(q: str, page: int = 1):
    html = fetch(f"{XOXO}/search-comic", headers=HTML_HEADERS, params={"keyword": q})
    soup = BeautifulSoup(html, "html.parser")
    items = []
    for card in soup.select(".items .item, .item"):
        link = card.select_one("a[href*='/comic/']")
        if not link:
            continue
        href = link.get("href", "")
        if href.rstrip("/").count("/") < 4:
            continue
        title = (link.get("title") or text_of(card.select_one(".box_text")) or text_of(link)).replace(" Comic", "").strip()
        image = card.select_one("img[data-original],img[src]")
        cover = (image.get("data-original") or image.get("src") or "") if image else ""
        if cover.startswith("data:"):
            cover = ""
        slug = urlparse(href).path.rstrip("/").split("/")[-1]
        items.append({
            "id": slug, "title": title, "url": href, "cover": cover, "author": "",
            "meta": "Comic · English", "type": "Comic", "lang": "en",
        })
    seen = set()
    items = [item for item in items if not (item["id"] in seen or seen.add(item["id"]))]
    return {"items": items[:24], "page": page, "hasMore": len(items) > 24}


def xoxo_info(id_or_url: str):
    slug = urlparse(str(id_or_url)).path.rstrip("/").split("/")[-1] if str(id_or_url).startswith("http") else str(id_or_url)
    url = f"{XOXO}/comic/{slug}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one(".title-detail")).removesuffix(" Comic").strip() or slug.replace("-", " ").title()
    image = soup.select_one(".col-image img") or soup.select_one(".detail-info img")
    cover = (image.get("src") or image.get("data-original") or "") if image else ""
    desc_node = soup.select_one("meta[property='og:description']") or soup.select_one("meta[name='description']")
    chapters = []
    for link in soup.select("#nt_listchapter li .chapter a, #nt_listchapter li a[href*='/issue-']"):
        href = link.get("href", "")
        match = re.search(r"/(issue-[^/]+|tpb[^/]*)/?$", href.rstrip("/"))
        chapters.append({
            "id": match.group(1) if match else urlparse(href).path.rstrip("/").split("/")[-1],
            "number": re.sub(r"[^\d.]", "", (match.group(1) if match else "")) or "",
            "title": text_of(link), "url": href,
        })
    chapters.reverse()
    return {
        "kind": "comic", "source": "xoxocomics", "id": slug, "title": title, "author": "",
        "cover": cover, "description": (desc_node.get("content", "") if desc_node else "").strip(),
        "genres": ["Comics"], "status": "", "type": "Comic", "url": url,
        "chapters": chapters, "chapterCount": len(chapters), "lang": "en",
    }


def xoxo_chapters(slug: str):
    return xoxo_info(slug)["chapters"]


def xoxo_content(slug: str, chapter):
    chapter = str(chapter)
    base = chapter if chapter.startswith("http") else f"{XOXO}/comic/{slug}/{chapter}"
    first = fetch(base)
    soup = BeautifulSoup(first, "html.parser")
    pages = []
    image = soup.select_one(".page-chapter img[data-original], .page-chapter img[src], #page_1 img")
    if image:
        pages.append(image.get("data-original") or image.get("src"))
    links = []
    for link in soup.select("a[href]"):
        href = link.get("href", "")
        if href.startswith(base.rstrip("/") + "/"):
            links.append(href)
    numbers = sorted({int(re.search(r"/(\d+)$", href).group(1)) for href in links if re.search(r"/(\d+)$", href)})
    total_node = soup.select_one(".total-pages")
    total_match = re.search(r"(\d+)", text_of(total_node)) if total_node else None
    max_page = int(total_match.group(1)) if total_match else (max(numbers) if numbers else 1)
    if max_page > 1:
        def page_images(number):
            html = fetch(f"{base.rstrip('/')}/{number}")
            page_soup = BeautifulSoup(html, "html.parser")
            img = page_soup.select_one(".page-chapter img[data-original], .page-chapter img[src]")
            return (img.get("data-original") or img.get("src")) if img else ""
        with ThreadPoolExecutor(max_workers=6) as pool:
            pages += [url for url in pool.map(page_images, range(2, max_page + 1)) if url]
    title = text_of(soup.select_one("h1")) or f"{slug} - {chapter}"
    return {"kind": "comic", "source": "xoxocomics", "id": slug, "chapter": chapter,
            "title": title, "paragraphs": [], "images": [url for url in pages if url]}


# ---------------------------------------------------------------------------
# WeebCentral (large English manga/manhwa library)
# ---------------------------------------------------------------------------

WEEB = "https://weebcentral.com"


def weeb_parse_cards(document):
    items = []
    for link in document.select("article > section > a"):
        href = link.get("href", "")
        match = re.search(r"/series/([^/]+)/([^/?#]+)", href)
        if not match:
            continue
        image = link.select_one("img")
        title_node = link.select_one("div:not([class]):last-child")
        items.append({
            "id": f"{match.group(1)}/{match.group(2)}",
            "title": (title_node.get_text(" ", strip=True) if title_node else match.group(2).replace("-", " ")).strip(),
            "url": href,
            "cover": (image.get("src") or image.get("data-src") or "") if image else "",
            "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en",
        })
    return items


def weeb_search(q: str, page: int = 1):
    params = {"text": q, "limit": 32, "offset": (page - 1) * 32, "display_mode": "Full Display", "sort": "Popularity"}
    html = fetch(f"{WEEB}/search/data", headers=HTML_HEADERS, params=params)
    soup = BeautifulSoup(html, "html.parser")
    return {"items": weeb_parse_cards(soup), "page": page, "hasMore": bool(soup.select_one("button"))}


def weeb_catalog(list_name: str, page: int = 1):
    sort = "Latest Updates" if list_name == "latest" else "Popularity"
    params = {"limit": 32, "offset": (page - 1) * 32, "display_mode": "Full Display", "sort": sort}
    html = fetch(f"{WEEB}/search/data", headers=HTML_HEADERS, params=params)
    soup = BeautifulSoup(html, "html.parser")
    return {"items": weeb_parse_cards(soup), "page": page, "hasMore": bool(soup.select_one("button"))}


def weeb_info(id_or_url: str):
    path = str(id_or_url)
    if path.startswith("http"):
        path = urlparse(path).path
    if not path.startswith("/series/"):
        parts = path.strip("/").split("/")
        path = "/series/" + "/".join(parts[-2:]) if len(parts) >= 2 else "/series/" + path.strip("/")
    parts = path.strip("/").split("/")
    series_id = parts[1] if len(parts) > 1 else parts[-1]
    slug = parts[2] if len(parts) > 2 else ""
    url = WEEB + path
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one("h1")) or slug.replace("-", " ")
    image = soup.select_one("section[x-data] img")
    cover = (image.get("src") or image.get("data-src") or "") if image else ""
    desc = ""
    for li in soup.select("li"):
        label = text_of(li.select_one("strong"))
        if "Description" in label:
            desc = text_of(li.select_one("p")) or li.get_text(" ", strip=True).replace(label, "", 1).strip()
            break
    chapters = []
    chapter_html = fetch(f"{WEEB}/series/{series_id}/full-chapter-list")
    chapter_soup = BeautifulSoup(chapter_html, "html.parser")
    rows = chapter_soup.select("div[x-data] > a")
    for index, link in enumerate(rows):
        chapter_title = text_of(link.select_one("span.flex > span")) or text_of(link)
        href = link.get("href", "")
        number_match = re.search(r"(?:chapter[-/]?)([\d.]+)", href, re.I) or re.search(r"([\d.]+)", chapter_title)
        chapters.append({
            "id": href, "number": number_match.group(1) if number_match else str(index + 1),
            "title": chapter_title, "url": href,
        })
    chapters.reverse()
    return {
        "kind": "manga", "source": "weebcentral", "id": f"{series_id}/{slug}", "title": title, "author": "",
        "cover": cover, "description": desc, "genres": ["Manga"], "status": "", "type": "Manga",
        "url": url, "chapters": chapters, "chapterCount": len(chapters), "lang": "en",
    }


def weeb_content(id_or_url: str, chapter):
    chapter_url = chapter if str(chapter).startswith("http") else WEEB + "/" + str(chapter).lstrip("/")
    html = fetch(chapter_url.rstrip("/") + "/images", headers=HTML_HEADERS,
                 params={"is_prev": "False", "reading_style": "long_strip"})
    soup = BeautifulSoup(html, "html.parser")
    images = []
    for image in soup.select("#chapter-images img, section[x-data~=scroll] > img, img[alt^='Page']"):
        src = image.get("src") or image.get("data-src")
        if src:
            images.append(src)
    return {"kind": "manga", "source": "weebcentral", "id": id_or_url, "chapter": chapter,
            "title": "", "paragraphs": [], "images": images}


# ---------------------------------------------------------------------------
# Catalog browsing
# ---------------------------------------------------------------------------

def catalog(source: str, list_name: str, page: int = 1, lang: str = "en"):
    if source == "weebcentral":
        return weeb_catalog(list_name, page)
    if source == "mangaswat":
        endpoint = "series/releases/" if list_name == "latest" else "series/"
        params = {"page_size": 24, "page": page}
        if list_name != "latest":
            params["order_by"] = "-followers_count"
        data = fetch(f"{SWAT}/{endpoint}", headers=SWAT_HEADERS, params=params, json_mode=True)
        items = []
        for row in data.get("results", []):
            poster = row.get("poster") or {}
            items.append({
                "id": str(row.get("id")), "title": row.get("title", ""),
                "url": f"https://appswat.com/series/{row.get('id')}/{row.get('slug', '')}",
                "cover": poster.get("medium") or poster.get("thumbnail") or "",
                "author": "", "meta": "Manhwa · العربية", "type": "Manga", "lang": "ar",
            })
        return {"items": items, "page": page, "hasMore": bool(data.get("next"))}
    if source == "mangadex":
        orders = {
            "latest": ("order[latestUploadedChapter]", "desc"),
            "popular": ("order[followedCount]", "desc"),
            "rating": ("order[rating]", "desc"),
        }
        params = [("limit", "24"), ("offset", str((page - 1) * 24)), ("includes[]", "cover_art"),
                  ("availableTranslatedLanguage[]", lang), ("contentRating[]", "safe"), ("contentRating[]", "suggestive")]
        if list_name in orders:
            params.append(orders[list_name])
        for original, key in (("manga", "ja"), ("manhwa", "ko"), ("manhua", "zh"), ("comics", "en")):
            if list_name == original:
                params.append(("originalLanguage[]", key))
        data = fetch(f"{MD}/manga", headers=JSON_HEADERS, params=params, json_mode=True)
        items = []
        for row in data.get("data", []):
            attrs = row.get("attributes") or {}
            titles = attrs.get("title") or {}
            title = titles.get(lang) or titles.get("en") or next(iter(titles.values()), "")
            cover = ""
            for rel in row.get("relationships", []):
                if rel.get("type") == "cover_art":
                    cover = f"https://uploads.mangadex.org/covers/{row['id']}/{rel.get('attributes', {}).get('fileName', '')}"
            items.append({
                "id": row.get("id"), "title": title, "url": f"https://mangadex.org/title/{row.get('id')}",
                "cover": cover, "author": "", "type": "Comic" if attrs.get("originalLanguage") == "en" else "Manga",
                "meta": f"{attrs.get('originalLanguage', '').upper()} · {attrs.get('status', '')}", "lang": lang,
            })
        return {"items": items, "page": page, "hasMore": len(items) >= 24}
    if source == "xoxocomics":
        sort = {"popular": "views", "latest": "updated"}.get(list_name, "")
        params = {"page": page}
        if sort:
            params["sort"] = sort
        html = fetch(f"{XOXO}/comic-list", headers=HTML_HEADERS, params=params)
        soup = BeautifulSoup(html, "html.parser")
        items = []
        for card in (soup.select(".items .item") or soup.select(".box_tootip")):
            link = card.select_one("a[href*='/comic/']")
            if not link:
                continue
            href = link.get("href", "")
            slug = urlparse(href).path.rstrip("/").split("/")[-1]
            image = card.select_one("img[data-original],img[src]")
            cover = (image.get("data-original") or image.get("src") or "") if image else ""
            if cover.startswith("data:"):
                cover = ""
            title = text_of(card.select_one(".title")) or (link.get("title") or text_of(link))
            items.append({"id": slug, "title": title.replace(" Comic", "").strip(),
                          "url": href, "cover": cover, "author": "", "meta": "Comic · English", "type": "Comic", "lang": "en"})
        return {"items": items[:24], "page": page, "hasMore": len(items) >= 24}
    if source == "mangakakalot":
        index = build_kaka_index()
        start = (page - 1) * 24
        rows = index[start:start + 24]
        return {"items": [{"id": r["s"], "title": r["t"], "url": f"{KAKA}/manga/{r['s']}", "cover": "",
                           "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en"} for r in rows],
                "page": page, "hasMore": start + 24 < len(index), "total": len(index)}
    raise ValueError("Unknown catalog source")

# ---------------------------------------------------------------------------
# Classics — Project Gutenberg (English) and Shamela (Arabic)
# ---------------------------------------------------------------------------

GUTENBERG = "https://www.gutenberg.org"


def gutenberg_search(q: str, page: int = 1):
    html = fetch(f"{GUTENBERG}/ebooks/search/", params={"query": q, "submit_search": "Search", "start_index": (page - 1) * 25})
    soup = BeautifulSoup(html, "html.parser")
    items = []
    for li in soup.select("li.booklink"):
        link = li.select_one("a[href^='/ebooks/']")
        if not link:
            continue
        title = text_of(li.select_one(".title")) or text_of(link)
        author = text_of(li.select_one(".subtitle"))
        image = li.select_one("img")
        items.append({
            "id": re.sub(r"\D", "", link.get("href", "")), "title": title, "author": author,
            "url": abs_url(GUTENBERG, link.get("href")), "cover": abs_url(GUTENBERG, image.get("src", "")) if image else "",
            "type": "Classic", "meta": "Public domain · English", "lang": "en",
        })
    return {"items": items, "page": page, "hasMore": len(items) >= 20}


GB_CACHE = DATA / "gutenberg"

def gutenberg_text(book_id: str) -> str:
    GB_CACHE.mkdir(exist_ok=True)
    path = GB_CACHE / f"{book_id}.txt"
    if path.exists() and time.time() - path.stat().st_mtime < 30 * 86400:
        return path.read_text("utf-8", errors="replace")
    text = fetch(f"{GUTENBERG}/cache/epub/{book_id}/pg{book_id}.txt", timeout=60)
    text = text.replace("\r\n", "\n")
    marker = re.search(r"(?s)\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK.*?\*\*\*", text)
    if marker:
        text = text[marker.end():]
    else:
        lines = text.splitlines()
        start = 0
        for index, line in enumerate(lines):
            if re.match(r"^\s*(Title:|Author:|Release date:|Language:|Credits:|Most recently updated:|Other information)", line, re.I):
                start = index + 1
        text = "\n".join(lines[start:])
    end = re.search(r"(?s)\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK.*", text)
    if end:
        text = text[:end.start()]
    text = re.sub(r"\n{4,}", "\n\n\n", text).strip()
    path.write_text(text, "utf-8")
    return text


def split_gutenberg(text: str):
    lines = text.splitlines()
    starts = []
    pattern = re.compile(r"^\s*(CHAPTER|STAVE|BOOK|PART|ACT|SCENE|SECTION)\s+([IVXLCDM]+|\d+|[A-Z][A-Za-z ]{0,40})\b")
    for index, line in enumerate(lines):
        if pattern.match(line) and len(line.strip()) < 120:
            starts.append(index)
    if len(starts) < 2:
        # Split very long books into readable chunks so the reader never hangs.
        chunks = []
        size = 18000
        for pos in range(0, len(text), size):
            chunks.append((f"Part {len(chunks) + 1}", text[pos:pos + size]))
        return chunks
    chapters = []
    for pos, start in enumerate(starts):
        end = starts[pos + 1] if pos + 1 < len(starts) else len(lines)
        title = lines[start].strip()
        body = "\n".join(lines[start:end]).strip()
        if len(body) > 300:
            chapters.append((title, body))
    return chapters or [("Part 1", text)]


def gutenberg_info(book_id: str):
    html = fetch(f"{GUTENBERG}/ebooks/{book_id}")
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one("h1")) or f"Book {book_id}"
    author = text_of(soup.select_one("a[rel='marcrel:aut']")) or text_of(soup.select_one(".biblio a"))
    desc = text_of(soup.select_one("div.summary-text")) or text_of(soup.select_one("meta[name='description']"))
    image = soup.select_one("img.cover-thumb")
    text = gutenberg_text(book_id)
    chapters = []
    for index, (chapter_title, body) in enumerate(split_gutenberg(text), start=1):
        chapters.append({"id": str(index), "number": index, "title": chapter_title, "url": ""})
    return {
        "kind": "classic", "source": "gutenberg", "id": str(book_id), "title": title, "author": author,
        "cover": abs_url(GUTENBERG, image.get("src", "")) if image else "", "description": desc,
        "genres": ["Classic literature"], "url": f"{GUTENBERG}/ebooks/{book_id}", "chapters": chapters,
        "chapterCount": len(chapters), "lang": "en",
    }


def gutenberg_content(book_id: str, chapter):
    parts = split_gutenberg(gutenberg_text(book_id))
    index = max(0, min(len(parts) - 1, int(chapter or 1) - 1))
    title, body = parts[index]
    paragraphs = []
    for block in re.split(r"\n\s*\n", body):
        value = " ".join(line.strip() for line in block.splitlines() if line.strip())
        if value:
            paragraphs.append(value)
    if paragraphs and paragraphs[0].strip().lower() == title.strip().lower():
        paragraphs = paragraphs[1:]
    return {"kind": "classic", "source": "gutenberg", "id": str(book_id), "chapter": index + 1,
            "title": title, "paragraphs": paragraphs, "images": []}


SHAMELA = "https://shamela.ws"


def shamela_search(q: str, page: int = 1):
    data = fetch(f"{SHAMELA}/ajax/book/", headers={"User-Agent": BROWSER_UA, "X-Requested-With": "XMLHttpRequest", "Accept": "application/json"},
                 params={"term": q}, json_mode=True)
    rows = (((data.get("results") or {}).get("items")) or [])[:24]
    items = [{
        "id": str(row.get("id")), "title": row.get("text", ""), "author": "", "cover": "",
        "url": f"{SHAMELA}/book/{row.get('id')}", "type": "Classic", "meta": "Arabic heritage · Shamela", "lang": "ar",
    } for row in rows]
    return {"items": items, "page": page, "hasMore": False}


def shamela_info(book_id: str):
    url = f"{SHAMELA}/book/{book_id}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one("h1")) or text_of(soup.select_one("meta[property='og:title']")) or f"Book {book_id}"
    author = text_of(soup.select_one("a[href^='/author/']"))
    desc = text_of(soup.select_one(".nass"))[:1200]
    chapters = []
    seen = set()
    for a in soup.select(f".betaka-index a[href*='/book/{book_id}/']"):
        href = a.get("href", "")
        match = re.search(rf"/book/{book_id}/(\d+)", href)
        if not match or match.group(1) in seen:
            continue
        seen.add(match.group(1))
        chapters.append({"id": match.group(1), "number": int(match.group(1)), "title": text_of(a), "url": abs_url(SHAMELA, href)})
    if not chapters:
        chapters = [{"id": "1", "number": 1, "title": "Beginning", "url": f"{url}/1"}]
    return {
        "kind": "classic", "source": "shamela", "id": str(book_id), "title": title, "author": author, "cover": "",
        "description": desc, "genres": ["Arabic heritage"], "url": url, "chapters": chapters,
        "chapterCount": len(chapters), "lang": "ar",
    }


def shamela_content(book_id: str, chapter):
    url = f"{SHAMELA}/book/{book_id}/{chapter}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    body = soup.select_one(".nass") or soup.select_one("article")
    if not body:
        raise RuntimeError("Page text is unavailable")
    paragraphs = [text_of(p) for p in body.select("p") if text_of(p)]
    if not paragraphs:
        paragraphs = [line.strip() for line in body.get_text("\n", strip=True).splitlines() if line.strip()]
    return {"kind": "classic", "source": "shamela", "id": str(book_id), "chapter": chapter,
            "title": text_of(soup.select_one("h1")) or f"Page {chapter}", "paragraphs": paragraphs, "images": []}


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["search", "info", "chapters", "content", "catalog"])
    parser.add_argument("--kind", default="")
    parser.add_argument("--source", default="")
    parser.add_argument("--q", default="")
    parser.add_argument("--id", default="")
    parser.add_argument("--chapter", default="")
    parser.add_argument("--list", default="popular")
    parser.add_argument("--lang", default="en")
    parser.add_argument("--page", type=int, default=1)
    args = parser.parse_args()
    source = args.source
    command = args.command
    if command == "catalog":
        result = catalog(source, args.list, args.page, args.lang)
    elif command == "search":
        kind = args.kind or ("classic" if source in {"gutenberg", "shamela"} else "manga")
        if source == "novelphoenix" or kind == "novel":
            result = novelphoenix_search(args.q, args.page)
        elif source == "mangaswat":
            result = swat_search(args.q, args.page, args.lang)
        elif source == "mangalek":
            result = mangalek_search(args.q, args.page)
        elif source == "xoxocomics":
            result = xoxo_search(args.q, args.page)
        elif source == "weebcentral":
            result = weeb_search(args.q, args.page)
        elif source == "mangadex":
            result = md_search(args.q, args.page, args.lang)
        elif source == "gutenberg":
            result = gutenberg_search(args.q, args.page)
        elif source == "shamela":
            result = shamela_search(args.q, args.page)
        else:
            result = kaka_search(args.q, args.page)
    elif command == "info":
        if source == "novelphoenix":
            result = novelphoenix_info(args.id, args.page)
        elif source == "mangaswat":
            result = swat_info(args.id)
        elif source == "mangalek":
            result = mangalek_info(args.id)
        elif source == "xoxocomics":
            result = xoxo_info(args.id)
        elif source == "weebcentral":
            result = weeb_info(args.id)
        elif source == "mangadex":
            result = md_info(args.id, args.lang)
        elif source == "gutenberg":
            result = gutenberg_info(args.id)
        elif source == "shamela":
            result = shamela_info(args.id)
        else:
            result = kaka_info(args.id)
    elif command == "chapters":
        if source == "novelphoenix":
            chapters, pages, count = novelphoenix_chapters(args.id, args.page)
            result = {"chapters": chapters, "page": args.page, "pages": pages, "chapterCount": count}
        elif source == "mangaswat":
            result = {"chapters": swat_chapters(args.id)}
        elif source == "mangalek":
            result = {"chapters": mangalek_info(args.id)["chapters"]}
        elif source == "xoxocomics":
            result = {"chapters": xoxo_chapters(args.id)}
        elif source == "weebcentral":
            result = {"chapters": weeb_info(args.id)["chapters"]}
        elif source == "mangadex":
            result = {"chapters": md_chapters(args.id, args.lang)}
        elif source == "gutenberg":
            result = {"chapters": gutenberg_info(args.id)["chapters"]}
        elif source == "shamela":
            result = {"chapters": shamela_info(args.id)["chapters"]}
        else:
            result = {"chapters": kaka_chapters(args.id)}
    else:
        if source == "novelphoenix":
            result = novelphoenix_content(args.id, args.chapter)
        elif source == "mangaswat":
            result = swat_content(args.id, args.chapter)
        elif source == "mangalek":
            result = mangalek_content(args.id, args.chapter)
        elif source == "xoxocomics":
            result = xoxo_content(args.id, args.chapter)
        elif source == "weebcentral":
            result = weeb_content(args.id, args.chapter)
        elif source == "mangadex":
            result = md_content(args.id, args.chapter)
        elif source == "gutenberg":
            result = gutenberg_content(args.id, args.chapter)
        elif source == "shamela":
            result = shamela_content(args.id, args.chapter)
        else:
            result = kaka_content(args.id, args.chapter)
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
        sys.exit(1)