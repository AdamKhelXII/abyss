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
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote, urljoin, urlparse

import requests
from bs4 import BeautifulSoup, NavigableString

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
        "chapterPageSize": 100, "status": text_of(soup.select_one(".novel-status")),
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
        chapter_title = text_of(a.select_one(".chapter-title")) or text_of(a) or f"Chapter {number}"
        all_chapters.append({
            "id": number,
            "number": float(number) if "." in number else int(number),
            "title": chapter_title,
            "url": abs_url(NOVELPHOENIX, href),
        })
    for a in soup.select('a[href*="page="]'):
        match = re.search(r"page=(\d+)", a.get("href", ""))
        if match:
            total_pages = max(total_pages, int(match.group(1)))
    # The chapters page carries the true total as "3276 chapters" text; the
    # old .header-stats strong pick returned the per-page count (100).
    total_match = re.search(r"([\d,]+)\s+chapters\b", html, flags=re.I)
    if total_match:
        count = int(total_match.group(1).replace(",", ""))
    else:
        stat = soup.select_one(".header-stats strong")
        if stat:
            count = int(re.sub(r"[^\d]", "", text_of(stat)) or 0)
    return all_chapters, total_pages, count or len(all_chapters)


NOVEL_JUNK_CLASSES = {
    "chapternav", "box-notification", "report-container", "nf-ads",
    "box-notice", "sharethis-inline-share-buttons",
}
NOVEL_JUNK_TEXT = re.compile(
    r"^(?:if you find any errors|tip:\s*you can use|share to your friends|report$|chapter\s+\d+$|previous chapter|next chapter)",
    re.I,
)
NOVEL_SCENE = re.compile(r"^\s*(?:\*{3,}|-{3,}|—{3,}|◆{3,}|#{3,})\s*$")
NOVEL_SYSTEM = re.compile(r"^\s*(?:\[[^\]]+\]|【[^】]+】)\s*$")
NOVEL_LIST = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s+\S")
NOVEL_HEADING = re.compile(r"^\s*#{1,4}\s+\S")


def novel_inline_markup(node) -> str:
    parts = []
    for child in node.children:
        if isinstance(child, NavigableString):
            parts.append(str(child))
        elif child.name in ("strong", "b"):
            parts.append(f"**{novel_inline_markup(child)}**")
        elif child.name in ("em", "i"):
            parts.append(f"*{novel_inline_markup(child)}*")
        elif child.name == "br":
            parts.append("\n")
        else:
            parts.append(novel_inline_markup(child))
    value = "".join(parts).replace("\u00a0", " ")
    value = re.sub(r"[ \t]+", " ", value)
    value = re.sub(r" *\n *", "\n", value)
    return value.strip()


def novel_plain_text(value: str) -> str:
    value = re.sub(r"\*\*([^*]+)\*\*", r"\1", value or "")
    value = re.sub(r"\*([^*\n]+)\*", r"\1", value)
    return re.sub(r"\s+", " ", value).strip()


def novel_block_type(text: str) -> str:
    if NOVEL_SCENE.match(text):
        return "scene"
    if NOVEL_SYSTEM.match(text):
        return "system"
    if NOVEL_HEADING.match(text):
        return "heading"
    if NOVEL_LIST.match(text):
        return "list"
    return "paragraph"


def novelphoenix_content(slug_or_url: str, chapter):
    url = slug_or_url if str(slug_or_url).startswith("http") else f"{NOVELPHOENIX}/novel/{slug_or_url}/chapter-{chapter}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    body = soup.select_one("#chapter-container") or soup.select_one(".chapter-content")
    if not body:
        raise RuntimeError("Chapter text is unavailable")
    blocks = []
    for node in body.select("p"):
        if any(set(parent.get("class") or []) & NOVEL_JUNK_CLASSES for parent in node.parents):
            continue
        value = novel_inline_markup(node)
        if not value or NOVEL_JUNK_TEXT.match(value):
            continue
        kind = novel_block_type(value)
        blocks.append({"type": kind, "text": "" if kind == "scene" else value})
    if not blocks:
        raise RuntimeError("Chapter text is unavailable")
    paragraphs = [novel_plain_text(block["text"]) for block in blocks if block["type"] != "scene"]
    paragraphs = [p for p in paragraphs if p]
    title = text_of(soup.select_one("h1")) or f"Chapter {chapter}"
    # NovelPhoenix appends a word-count placeholder to chapter headings.
    title = re.sub(r"\s*\[\s*\.{3}\s*words?\s*\]\s*$", "", title, flags=re.I).strip()
    return {
        "kind": "novel", "source": "novelphoenix", "id": slug_or_url,
        "title": title, "chapter": chapter, "blocks": blocks,
        "paragraphs": paragraphs, "images": [],
    }


# ---------------------------------------------------------------------------
# More English novel sources: FreeWebNovel, NovelFull, ReadNovelFull, NOVGO
# ---------------------------------------------------------------------------

FREEWEBNOVEL = "https://freewebnovel.com"
NOVELFULL = "https://novelfull.com"
READNOVELFULL = "https://readnovelfull.com"
NOVGO = "https://novgo.net"

_NOVEL_CACHE: dict = {}


def _novel_cache(key, loader, ttl: int = 1800):
    hit = _NOVEL_CACHE.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    value = loader()
    if len(_NOVEL_CACHE) > 300:
        _NOVEL_CACHE.clear()
    _NOVEL_CACHE[key] = (time.time(), value)
    return value


def _novel_ajax(url, params=None):
    headers = {
        "User-Agent": BROWSER_UA,
        "X-Requested-With": "XMLHttpRequest",
        "Accept": "application/json, text/javascript, */*; q=0.01",
    }
    r = requests.get(url, headers=headers, params=params, timeout=TIMEOUT)
    r.raise_for_status()
    return r.json()


def _novel_slug(value, suffix: str = "") -> str:
    text = str(value or "").strip()
    if text.startswith(("http://", "https://")):
        text = urlparse(text).path
    slug = text.rstrip("/").split("/")[-1]
    if suffix and slug.endswith(suffix):
        slug = slug[: -len(suffix)]
    return slug


def _novel_heading_key(value) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip().lower()
    text = re.sub(r"^(?:chapter|ch\.?)\s*0*", "", text)
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


def _novel_blocks(body, title_lines=()):
    if body is None:
        raise RuntimeError("Chapter text is unavailable")
    skip = {
        re.sub(r"\s+", " ", str(line or "")).strip().lower()
        for line in title_lines if str(line or "").strip()
    }
    skip_keys = {_novel_heading_key(line) for line in skip} - {""}
    blocks = []
    for node in body.select("p"):
        if any(set(parent.get("class") or []) & NOVEL_JUNK_CLASSES for parent in node.parents):
            continue
        value = novel_inline_markup(node)
        if not value or NOVEL_JUNK_TEXT.match(value):
            continue
        flat = re.sub(r"\s+", " ", value).strip().lower()
        if flat in skip:
            continue
        # Some sites repeat the chapter heading as the first paragraph with
        # different punctuation ("Chapter 1 - X" vs "Chapter 1: X").
        if not blocks and _novel_heading_key(value) in skip_keys:
            continue
        kind = novel_block_type(value)
        if kind != "scene" and not re.search(r"[A-Za-z0-9\u0600-\u06FF]", value):
            continue
        blocks.append({"type": kind, "text": "" if kind == "scene" else value})
    if not blocks:
        raise RuntimeError("Chapter text is unavailable")
    paragraphs = [novel_plain_text(block["text"]) for block in blocks if block["type"] != "scene"]
    return blocks, [p for p in paragraphs if p]


def _chapter_rows(container, base: str):
    rows, seen = [], set()
    if container is None:
        return rows
    for a in container.select("a[href*='/chapter-']"):
        href = a.get("href", "")
        full = abs_url(base, href)
        if full in seen:
            continue
        match = re.search(r"/chapter-(\d+)", href)
        if not match:
            continue
        number = int(match.group(1))
        title = text_of(a.select_one(".chapter-text, .nchr-text")) or text_of(a) or a.get("title") or f"Chapter {number}"
        seen.add(full)
        rows.append({"id": str(number), "number": number, "title": title, "url": full})
    rows.sort(key=lambda row: row["number"])
    return rows


def _novel_list_cards(html: str, base: str, fix_cover=None):
    soup = BeautifulSoup(html, "html.parser")
    rows = [row for row in soup.select("#list-page .row") if row.select_one("h3 a") and row.select_one("img")]
    if not rows:
        rows = [row for row in soup.select(".list.list-truyen .row, .list.list-novel .row") if row.select_one("h3 a") and row.select_one("img")]
    items = []
    for row in rows:
        link = row.select_one("h3 a")
        href = link.get("href", "")
        slug = _novel_slug(href, ".html")
        if not slug:
            continue
        image = row.select_one("img.cover") or row.select_one("img")
        cover = abs_url(base, (image.get("src") or image.get("data-src") or "") if image else "")
        if fix_cover and cover:
            cover = fix_cover(cover)
        author = text_of(row.select_one(".author"))
        items.append({
            "id": slug, "title": text_of(link) or link.get("title", ""),
            "url": abs_url(base, href), "cover": cover, "author": author,
            "meta": author or "English web novel", "type": "Novel", "lang": "en",
        })
    return items


# ---- FreeWebNovel ---------------------------------------------------------

def _fwn_cards(html: str):
    soup = BeautifulSoup(html, "html.parser")
    cards = soup.select(".col-content .li") or soup.select(".li")
    items = []
    for card in cards:
        link = card.select_one("h3 a") or card.select_one(".txt a[href^='/novel/']")
        if not link:
            continue
        href = link.get("href", "")
        slug = _novel_slug(href)
        if not slug:
            continue
        image = card.select_one(".pic img") or card.select_one("img")
        cover = abs_url(FREEWEBNOVEL, (image.get("src") or image.get("data-src") or "") if image else "")
        rating = text_of(card.select_one(".core > span"))
        genres = [text_of(a) for a in card.select(".core a[href*='/genre/']")][:3]
        meta = " · ".join(part for part in [rating, *genres] if part) or "English web novel"
        items.append({
            "id": slug, "title": text_of(link) or link.get("title", ""),
            "url": abs_url(FREEWEBNOVEL, href), "cover": cover, "author": "",
            "meta": meta, "type": "Novel", "lang": "en",
        })
    return items


def freewebnovel_search(q: str, page: int = 1):
    html = fetch(f"{FREEWEBNOVEL}/search", params={"keyword": q, "page": page})
    items = _fwn_cards(html)
    return {"items": items, "page": page, "hasMore": len(items) >= 20}


def freewebnovel_catalog(list_name: str, page: int = 1):
    paths = {"popular": "/sort/most-popular", "latest": "/sort/latest-release", "completed": "/sort/completed-novel"}
    url = FREEWEBNOVEL + paths.get(list_name, paths["popular"]) + (f"/{page}" if page > 1 else "")
    items = _fwn_cards(fetch(url))
    return {"items": items, "page": page, "hasMore": len(items) >= 20}


def _fwn_chapter_page(slug: str, page: int = 1):
    def load():
        data = _novel_ajax(f"{FREEWEBNOVEL}/novel/{slug}", {"ajax": "chapters", "page": page, "pageSize": 100})
        frag = BeautifulSoup(data.get("html") or "", "html.parser")
        return _chapter_rows(frag, FREEWEBNOVEL)
    return _novel_cache(("freewebnovel", slug, page), load)


def freewebnovel_info(slug_or_url: str, page: int = 1):
    slug = _novel_slug(slug_or_url)
    url = f"{FREEWEBNOVEL}/novel/{slug}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    book = {}
    for script in soup.select('script[type="application/ld+json"]'):
        try:
            payload = json.loads(script.string or "{}")
        except Exception:
            continue
        for row in (payload if isinstance(payload, list) else [payload]):
            if isinstance(row, dict) and row.get("@type") == "Book":
                book = row
    authors = book.get("author") or []
    if isinstance(authors, dict):
        authors = [authors]
    author = ", ".join(str(row.get("name", "")) for row in authors if isinstance(row, dict) and row.get("name"))
    author = author or text_of(soup.select_one(".m-imgtxt a[href*='/author/']"))
    genres = [str(g) for g in (book.get("genre") or []) if g]
    if not genres:
        genres = [text_of(a) for a in soup.select(".m-imgtxt a[href*='/genre/']")][:10]
    description = str(book.get("description") or "") or text_of(soup.select_one(".m-desc"))
    cover = book.get("image") or ""
    if isinstance(cover, dict):
        cover = cover.get("url") or ""
    if not cover:
        image = soup.select_one("meta[property='og:image']")
        cover = image.get("content", "") if image else ""
    holder = soup.select_one("#indexListPage")
    count = int(holder.get("data-total-chapters") or 0) if holder else 0
    meta_text = text_of(soup.select_one(".m-imgtxt"))
    status_match = re.search(r"\b(OnGoing|Ongoing|Completed|Hiatus|Dropped)\b", meta_text, re.I)
    status = status_match.group(1) if status_match else ""
    if status.lower() == "ongoing":
        status = "Ongoing"
    chapters = _fwn_chapter_page(slug, page)
    if not count:
        count = len(chapters)
    total_pages = max(1, (count + 99) // 100)
    title = str(book.get("name") or "") or text_of(soup.select_one("h1.tit")) or text_of(soup.select_one("h1"))
    return {
        "kind": "novel", "source": "freewebnovel", "id": slug, "title": title, "author": author,
        "cover": cover, "description": description, "genres": genres[:10], "url": url,
        "chapters": chapters, "chapterCount": count, "chapterPage": page,
        "chapterPages": max(total_pages, page), "chapterPageSize": 100, "status": status, "lang": "en",
    }


def freewebnovel_content(slug_or_url: str, chapter):
    slug = _novel_slug(slug_or_url)
    raw = str(chapter)
    if raw.startswith(("http://", "https://", "/")):
        url = abs_url(FREEWEBNOVEL, raw)
    else:
        url = f"{FREEWEBNOVEL}/novel/{slug}/chapter-{raw}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    body = soup.select_one("#article")
    title = text_of(soup.select_one("#article h4"))
    if not title:
        for script in soup.select('script[type="application/ld+json"]'):
            try:
                payload = json.loads(script.string or "{}")
            except Exception:
                continue
            for row in (payload if isinstance(payload, list) else [payload]):
                if isinstance(row, dict) and row.get("@type") == "Chapter":
                    title = str(row.get("name") or "")
        if not title and soup.title:
            head = soup.title.get_text(strip=True).split("|")[0]
            title = head.split(" - ")[-1].strip() if " - " in head else head.strip()
        if not title:
            title = f"Chapter {raw}"
    blocks, paragraphs = _novel_blocks(body, [title])
    return {
        "kind": "novel", "source": "freewebnovel", "id": slug, "title": title,
        "chapter": raw, "blocks": blocks, "paragraphs": paragraphs, "images": [],
    }


# ---- NovelFull ------------------------------------------------------------

def novelfull_search(q: str, page: int = 1):
    # NovelFull's site search is a single page (10 hits); it has no page 2.
    html = fetch(f"{NOVELFULL}/search", params={"keyword": q})
    items = _novel_list_cards(html, NOVELFULL)
    return {"items": items, "page": 1, "hasMore": False}


def novelfull_catalog(list_name: str, page: int = 1):
    paths = {"popular": "/most-popular", "latest": "/latest-release-novel", "completed": "/completed-novel"}
    url = NOVELFULL + paths.get(list_name, paths["popular"])
    items = _novel_list_cards(fetch(url, params={"page": page} if page > 1 else None), NOVELFULL)
    return {"items": items, "page": page, "hasMore": len(items) >= 20}


def _novelfull_chapter_page(slug: str, page: int = 1):
    def load():
        html = fetch(f"{NOVELFULL}/{slug}.html", params={"page": page} if page > 1 else None)
        soup = BeautifulSoup(html, "html.parser")
        nums = [int(m.group(1)) for a in soup.select("a[href*='page=']") if (m := re.search(r"page=(\d+)", a.get("href", "")))]
        total = max(nums) if nums else page
        if page > 1 and total <= page:
            total = _novelfull_chapter_page(slug, 1).get("pages") or page
        holder = soup.select_one("#list-chapter")
        return {"chapters": _chapter_rows(holder or soup, NOVELFULL), "pages": max(total, page)}
    return _novel_cache(("novelfull", slug, page), load)


def novelfull_chapters(slug: str, page: int = 1):
    data = _novelfull_chapter_page(_novel_slug(slug, ".html"), page)
    return {"chapters": data["chapters"], "page": page, "pages": data["pages"]}


def novelfull_info(slug_or_url: str, page: int = 1):
    slug = _novel_slug(slug_or_url, ".html")
    url = f"{NOVELFULL}/{slug}.html"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one(".book h3.title")) or text_of(soup.select_one("h3.title")) or text_of(soup.select_one("h1"))
    image = soup.select_one(".book img") or soup.select_one("img.cover")
    cover = abs_url(NOVELFULL, (image.get("src") or image.get("data-src") or "") if image else "")
    author = text_of(soup.select_one(".info a[href*='/author/']"))
    genres = [text_of(a) for a in soup.select(".info a[href*='/genre/']")][:10]
    status = text_of(soup.select_one(".info a[href*='/status/']"))
    description = text_of(soup.select_one(".desc-text"))
    first = _novelfull_chapter_page(slug, 1)
    pages = max(page, first.get("pages") or 1)
    per_page = len(first.get("chapters") or [])
    count = per_page
    if pages > 1:
        last_rows = len(_novelfull_chapter_page(slug, pages).get("chapters") or [])
        per_page = per_page or 50
        count = (pages - 1) * per_page + last_rows
    chapters = first.get("chapters") or []
    if page > 1:
        chapters = _novelfull_chapter_page(slug, page).get("chapters") or []
    return {
        "kind": "novel", "source": "novelfull", "id": slug, "title": title, "author": author,
        "cover": cover, "description": description, "genres": genres, "url": url,
        "chapters": chapters, "chapterCount": count, "chapterPage": page,
        "chapterPages": pages, "chapterPageSize": per_page or len(chapters) or 1,
        "status": status, "lang": "en",
    }


def novelfull_content(slug_or_url: str, chapter):
    slug = _novel_slug(slug_or_url, ".html")
    raw = str(chapter)
    if raw.startswith(("http://", "https://", "/")):
        url = abs_url(NOVELFULL, raw)
    else:
        digits = re.search(r"\d+", raw)
        number = int(digits.group(0)) if digits else 0
        page = max(1, (number + 49) // 50)

        def find():
            for candidate in (page, page - 1, page + 1):
                if candidate < 1:
                    continue
                for row in _novelfull_chapter_page(slug, candidate).get("chapters", []):
                    if row["number"] == number or row["id"] == str(number):
                        return row["url"]
            return ""

        url = _novel_cache(("novelfull-url", slug, number), find)
        if not url:
            raise RuntimeError("Chapter not found")
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    body = soup.select_one("#chapter-content")
    title = text_of(soup.select_one(".chapter-title, h2")) or text_of(soup.select_one("#chapter-content h3")) or f"Chapter {raw}"
    # NovelFull sometimes prints only "Chapter N" in the heading and puts the
    # real chapter title as a bold first paragraph inside the chapter body.
    first_p = body.select_one("p") if body else None
    headline = novel_plain_text(novel_inline_markup(first_p)) if first_p else ""
    if headline and re.match(r"(?i)^chapter\s+\d+\b", headline):
        heading_only = re.fullmatch(r"(?i)chapter\s+\d+", title.strip()) is not None
        if heading_only or _novel_heading_key(headline) == _novel_heading_key(title):
            title = headline
    blocks, paragraphs = _novel_blocks(body, [title])
    return {
        "kind": "novel", "source": "novelfull", "id": slug, "title": title,
        "chapter": raw, "blocks": blocks, "paragraphs": paragraphs, "images": [],
    }


# ---- ReadNovelFull --------------------------------------------------------

def _rn_cover(url: str) -> str:
    return url.replace("/thumb/t-200x89/", "/thumb/t-300x439/")


def readnovelfull_search(q: str, page: int = 1):
    html = fetch(f"{READNOVELFULL}/novel-list/search", params={"keyword": q, "page": page})
    items = _novel_list_cards(html, READNOVELFULL, _rn_cover)
    return {"items": items, "page": page, "hasMore": len(items) >= 20}


def readnovelfull_catalog(list_name: str, page: int = 1):
    paths = {
        "popular": "/novel-list/most-popular-novel", "latest": "/novel-list/latest-release-novel",
        "hot": "/novel-list/hot-novel", "completed": "/novel-list/completed-novel",
    }
    url = READNOVELFULL + paths.get(list_name, paths["popular"])
    items = _novel_list_cards(fetch(url, params={"page": page} if page > 1 else None), READNOVELFULL, _rn_cover)
    return {"items": items, "page": page, "hasMore": len(items) >= 20}


def readnovelfull_chapters(slug_or_url: str):
    slug = _novel_slug(slug_or_url, ".html")

    def load():
        soup = BeautifulSoup(fetch(f"{READNOVELFULL}/{slug}.html"), "html.parser")
        holder = soup.select_one("[data-novel-id]")
        novel_id = holder.get("data-novel-id") if holder else ""
        rows = []
        if novel_id:
            archive = fetch(f"{READNOVELFULL}/ajax/chapter-archive", params={"novelId": novel_id})
            rows = _chapter_rows(BeautifulSoup(archive, "html.parser"), READNOVELFULL)
        if not rows:
            rows = _chapter_rows(soup, READNOVELFULL)
        return rows

    return _novel_cache(("readnovelfull", slug), load, ttl=3600)


def readnovelfull_info(slug_or_url: str, page: int = 1):
    slug = _novel_slug(slug_or_url, ".html")
    url = f"{READNOVELFULL}/{slug}.html"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one("h1")) or text_of(soup.select_one("h3.title"))
    image = soup.select_one("img.cover") or soup.select_one(".book img")
    cover = abs_url(READNOVELFULL, (image.get("src") or image.get("data-src") or "") if image else "")
    author = text_of(soup.select_one(".info a[href*='/authors/']"))
    genres = [text_of(a) for a in soup.select(".info a[href*='/genres/']")][:10]
    status = text_of(soup.select_one(".info a[href*='/novel-list/']"))
    description = text_of(soup.select_one("#tab-description")) or text_of(soup.select_one(".desc-text"))
    chapters = readnovelfull_chapters(slug)
    return {
        "kind": "novel", "source": "readnovelfull", "id": slug, "title": title, "author": author,
        "cover": cover, "description": description, "genres": genres, "url": url,
        "chapters": chapters, "chapterCount": len(chapters), "chapterPage": 1,
        "chapterPages": 1, "chapterPageSize": max(1, len(chapters)), "status": status, "lang": "en",
    }


def readnovelfull_content(slug_or_url: str, chapter):
    slug = _novel_slug(slug_or_url, ".html")
    raw = str(chapter)
    if raw.startswith(("http://", "https://", "/")):
        url = abs_url(READNOVELFULL, raw)
    else:
        digits = re.search(r"\d+", raw)
        number = int(digits.group(0)) if digits else 0
        row = next((c for c in readnovelfull_chapters(slug) if c["number"] == number or c["id"] == str(number)), None)
        if not row:
            raise RuntimeError("Chapter not found")
        url = row["url"]
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    body = soup.select_one("#chr-content")
    title = text_of(soup.select_one("h2")) or text_of(soup.select_one("#chr-content h3")) or f"Chapter {raw}"
    blocks, paragraphs = _novel_blocks(body, [title])
    return {
        "kind": "novel", "source": "readnovelfull", "id": slug, "title": title,
        "chapter": raw, "blocks": blocks, "paragraphs": paragraphs, "images": [],
    }


# ---- NOVGO ----------------------------------------------------------------

def _novgo_cards(html: str):
    soup = BeautifulSoup(html, "html.parser")
    items = []
    for card in soup.select(".col-content .li"):
        link = card.select_one("h3 a")
        if not link:
            continue
        href = link.get("href", "")
        slug = _novel_slug(href, ".html")
        if not slug:
            continue
        image = card.select_one("img")
        cover = abs_url(NOVGO, (image.get("src") or image.get("data-src") or "") if image else "")
        rating = text_of(card.select_one(".core > span"))
        genres = [text_of(a) for a in card.select(".core a[href*='/genre/']")][:3]
        meta = " · ".join(part for part in [rating, *genres] if part) or "English web novel"
        items.append({
            "id": slug, "title": text_of(link) or link.get("title", ""),
            "url": abs_url(NOVGO, href), "cover": cover, "author": "",
            "meta": meta, "type": "Novel", "lang": "en",
        })
    return items


def novgo_search(q: str, page: int = 1):
    items = _novgo_cards(fetch(f"{NOVGO}/search", params={"keyword": q, "page": page}))
    return {"items": items, "page": page, "hasMore": len(items) >= 20}


def novgo_catalog(list_name: str, page: int = 1):
    paths = {"popular": "/most-popular", "latest": "/latest-release-novel", "completed": "/completed-novel"}
    url = NOVGO + paths.get(list_name, paths["popular"])
    items = _novgo_cards(fetch(url, params={"page": page} if page > 1 else None))
    return {"items": items, "page": page, "hasMore": len(items) >= 20}


def _novgo_chapter_page(slug: str, page: int = 1):
    def load():
        html = fetch(f"{NOVGO}/{slug}.html", params={"page": page} if page > 1 else None)
        soup = BeautifulSoup(html, "html.parser")
        holder = soup.select_one("#list-chapter") or soup.select_one(".list-chapter")
        rows = _chapter_rows(holder or soup, NOVGO)
        meta = {
            "pages": int(holder.get("data-total-page") or 0) if holder else 0,
            "count": int(holder.get("data-total-chapters") or 0) if holder else 0,
            "page_size": int(holder.get("data-page-size") or 0) if holder else 0,
        }
        if not meta["pages"]:
            nums = [int(m.group(1)) for a in soup.select("a[href*='page=']") if (m := re.search(r"page=(\d+)", a.get("href", "")))]
            meta["pages"] = max([page, *nums])
        return {"chapters": rows, **meta}
    return _novel_cache(("novgo", slug, page), load)


def novgo_chapters(slug: str, page: int = 1):
    slug = _novel_slug(slug, ".html")
    data = _novgo_chapter_page(slug, page)
    pages = data.get("pages") or 0
    if not pages and page > 1:
        pages = _novgo_chapter_page(slug, 1).get("pages") or page
    return {"chapters": data["chapters"], "page": page, "pages": pages or page}


def novgo_info(slug_or_url: str, page: int = 1):
    slug = _novel_slug(slug_or_url, ".html")
    url = f"{NOVGO}/{slug}.html"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one("h1.tit")) or text_of(soup.select_one("div.tit"))
    image = soup.select_one("meta[property='og:image']")
    cover = image.get("content", "") if image else ""
    if not cover:
        img = soup.select_one(".m-imgtxt img, .m-book1 img")
        cover = abs_url(NOVGO, (img.get("src") or img.get("data-src") or "") if img else "")
    author = text_of(soup.select_one(".m-imgtxt a[href*='/author/']"))
    genres = [text_of(a) for a in soup.select(".m-imgtxt a[href*='/genre/']")][:10]
    status = ""
    for item in soup.select(".m-imgtxt .item"):
        label = item.select_one("[title]")
        if label and (label.get("title") or "").strip().lower() == "status":
            status = text_of(item.select_one(".right")) or text_of(item)
            break
    description = text_of(soup.select_one("#novel-summary-inner")) or text_of(soup.select_one(".m-desc .txt .inner")) or text_of(soup.select_one(".m-desc"))
    first = _novgo_chapter_page(slug, 1)
    pages = max(1, first.get("pages") or 1)
    count = first.get("count") or len(first.get("chapters") or [])
    per_page = first.get("page_size") or len(first.get("chapters") or []) or 50
    chapters = first.get("chapters") or []
    if page > 1:
        chapters = _novgo_chapter_page(slug, page).get("chapters") or []
    return {
        "kind": "novel", "source": "novgo", "id": slug, "title": title, "author": author, "cover": cover,
        "description": description, "genres": genres, "url": url, "chapters": chapters,
        "chapterCount": count, "chapterPage": page, "chapterPages": pages,
        "chapterPageSize": per_page, "status": status, "lang": "en",
    }


def novgo_content(slug_or_url: str, chapter):
    slug = _novel_slug(slug_or_url, ".html")
    raw = str(chapter)
    if raw.startswith(("http://", "https://", "/")):
        url = abs_url(NOVGO, raw)
    else:
        digits = re.search(r"\d+", raw)
        number = int(digits.group(0)) if digits else 0
        page_size = _novgo_chapter_page(slug, 1).get("page_size") or 50
        page = max(1, (number + page_size - 1) // page_size)

        def find():
            for candidate in (page, page - 1, page + 1):
                if candidate < 1:
                    continue
                for row in _novgo_chapter_page(slug, candidate).get("chapters", []):
                    if row["number"] == number or row["id"] == str(number):
                        return row["url"]
            return ""

        url = _novel_cache(("novgo-url", slug, number), find)
        if not url:
            raise RuntimeError("Chapter not found")
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    body = soup.select_one("#chapter-content")
    title = text_of(soup.select_one("h1.chapter")) or text_of(soup.select_one("#chapter-content h1, #chapter-content h2")) or f"Chapter {raw}"
    blocks, paragraphs = _novel_blocks(body, [title])
    return {
        "kind": "novel", "source": "novgo", "id": slug, "title": title,
        "chapter": raw, "blocks": blocks, "paragraphs": paragraphs, "images": [],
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
        "cover": f"https://img-r1.2xstorage.com/thumb/{row['s']}.webp", "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en",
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
    # The feed caps at 500/request; long series (One Piece etc.) were silently
    # truncated.  Page through with offset until `total` is covered.
    chapters = []
    offset = 0
    while offset < 10000:
        params = [("translatedLanguage[]", lang), ("order[chapter]", "asc"), ("limit", "500"),
                  ("offset", str(offset)), ("includes[]", "scanlation_group")]
        data = fetch(f"{MD}/manga/{mid}/feed", headers=JSON_HEADERS, params=params, json_mode=True)
        rows = data.get("data", [])
        if not rows:
            break
        for row in rows:
            attrs = row.get("attributes") or {}
            # External chapters (MangaPlus, WebNovel, …) have no pages on
            # MangaDex: /at-home/server 404s for them, so listing them gave
            # readers chapters that always failed. Only keep hosted ones.
            if attrs.get("externalUrl"):
                continue
            chapters.append({
                "id": row.get("id"), "number": attrs.get("chapter") or "", "title": attrs.get("title") or f"Chapter {attrs.get('chapter', '')}",
                "url": f"https://mangadex.org/chapter/{row.get('id')}", "pages": attrs.get("pages", 0), "external": "",
            })
        offset += len(rows)
        if offset >= (data.get("total") or 0):
            break
    return chapters


def md_content(mid: str, chapter):
    try:
        data = fetch(f"{MD}/at-home/server/{chapter}", headers=JSON_HEADERS, json_mode=True)
    except RuntimeError as exc:
        raise RuntimeError(
            "This chapter is not hosted on MangaDex (external publisher chapter). Try another source for this title."
        ) from exc
    base = data.get("baseUrl", "")
    chapter_data = data.get("chapter") or {}
    files = chapter_data.get("data") or []
    if not files:
        raise RuntimeError("This chapter has no hosted pages on MangaDex. Try another source for this title.")
    images = [f"{base}/data/{chapter_data.get('hash', '')}/{name}" for name in files]
    return {"kind": "manga", "source": "mangadex", "id": mid, "chapter": chapter, "title": "", "paragraphs": [], "images": images}


# ---------------------------------------------------------------------------
# MangaKatana (English) — ported from Keiyoushi src/en/mangakatana
# (plain HTML: /page/N?search=, /manga/page/N popular, /page/N latest,
# chapter pages carry a `var <name>=[...]` image array next to data-src)
# ---------------------------------------------------------------------------

KATANA = "https://mangakatana.com"


def _katana_doc(url: str):
    """Return (soup, final_url); the site answers empty searches with 404."""
    try:
        r = requests.get(url, headers=HTML_HEADERS, timeout=TIMEOUT)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(str(exc)) from exc
    if r.status_code == 404:
        return BeautifulSoup("", "html.parser"), r.url
    r.raise_for_status()
    return BeautifulSoup(r.text, "html.parser"), r.url


def _katana_items(soup):
    items = []
    for card in soup.select("div#book_list > div.item"):
        link = card.select_one("div.text > h3 > a") or card.select_one("h3 a")
        if not link:
            continue
        href = abs_url(KATANA, link.get("href", ""))
        slug = urlparse(href).path.rstrip("/").split("/")[-1]
        image = card.select_one("img")
        items.append({
            "id": slug, "title": text_of(link) or slug.replace("-", " ").title(),
            "url": href, "cover": abs_url(KATANA, (image.get("src") or image.get("data-src") or "") if image else ""),
            "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en",
        })
    return items


def katana_search(q: str, page: int = 1):
    soup, final = _katana_doc(f"{KATANA}/page/{page}?search={quote(q)}&search_by=book_name")
    path = urlparse(final).path
    # A single hit redirects straight to the manga page (Keiyoushi behaviour).
    if path.startswith("/manga/") and "/page/" not in path and soup.select_one("h1.heading"):
        slug = path.rstrip("/").split("/")[-1]
        return {"items": [{
            "id": slug, "title": text_of(soup.select_one("h1.heading")),
            "url": final, "cover": "", "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en",
        }], "page": page, "hasMore": False}
    items = _katana_items(soup)
    return {"items": items, "page": page, "hasMore": bool(soup.select_one("a.next.page-numbers"))}


def katana_catalog(list_name: str, page: int = 1):
    url = f"{KATANA}/manga/page/{page}" if list_name == "popular" else f"{KATANA}/page/{page}"
    soup, _ = _katana_doc(url)
    items = _katana_items(soup)
    return {"items": items, "page": page, "hasMore": bool(soup.select_one("a.next.page-numbers")) or len(items) >= 20}


def katana_info(id_or_url: str):
    slug = urlparse(str(id_or_url)).path.rstrip("/").split("/")[-1] if str(id_or_url).startswith("http") else str(id_or_url).strip("/")
    url = f"{KATANA}/manga/{slug}"
    soup, _ = _katana_doc(url)
    title = text_of(soup.select_one("h1.heading")) or slug.replace("-", " ").title()
    image = soup.select_one("div.media div.cover img")
    cover = abs_url(KATANA, (image.get("src") or "") if image else "")
    desc = text_of(soup.select_one(".summary > p")) or text_of(soup.select_one(".summary"))
    alt = text_of(soup.select_one(".alt_name"))
    if alt:
        desc = (desc + f"\n\nAlternative names: {alt}").strip()
    status = text_of(soup.select_one(".value.status"))
    chapters = []
    for row in soup.select("tr:has(.chapter)"):
        link = row.select_one("a[href]")
        if not link:
            continue
        href = abs_url(KATANA, link.get("href", ""))
        chapter_path = urlparse(href).path.strip("/")
        label = text_of(link)
        number_match = re.search(r"(\d+(?:\.\d+)?)", label)
        chapters.append({
            "id": chapter_path, "number": number_match.group(1) if number_match else "",
            "title": label or "Chapter", "url": href,
            "date": text_of(row.select_one(".update_time")),
        })
    chapters.reverse()
    return {
        "kind": "manga", "source": "mangakatana", "id": slug, "title": title,
        "author": ", ".join(filter(None, [text_of(a) for a in soup.select(".author")])),
        "cover": cover, "description": desc,
        "genres": [text_of(a) for a in soup.select(".genres > a") if text_of(a)],
        "status": status, "type": "Manga", "url": url,
        "chapters": chapters, "chapterCount": len(chapters), "lang": "en",
    }


def katana_content(id_or_url: str, chapter):
    chapter = str(chapter)
    url = chapter if chapter.startswith("http") else f"{KATANA}/{chapter.lstrip('/')}"
    if not chapter.startswith("http") and not chapter.startswith("manga/"):
        slug = urlparse(str(id_or_url)).path.rstrip("/").split("/")[-1] if str(id_or_url).startswith("http") else str(id_or_url)
        url = f"{KATANA}/manga/{slug}/{chapter}"
    soup, final = _katana_doc(url)
    script = ""
    for node in soup.select("script"):
        data = node.get_text() or ""
        if "data-src" in data:
            script = data
            break
    images = []
    name_match = re.search(r"data-src['\"],\s*(\w+)", script)
    if name_match:
        array_match = re.search(rf"var {name_match.group(1)}=\[([^\]]*)]", script)
        if array_match:
            images = re.findall(r"'([^']+)'", array_match.group(1))
    if not images:
        images = [img.get("data-src") or img.get("src") or "" for img in soup.select(".page img, #page img, .reading-content img")]
        images = [i for i in images if i and not i.startswith("data:")]
    return {
        "kind": "manga", "source": "mangakatana", "id": str(id_or_url), "chapter": chapter,
        "title": text_of(soup.select_one("h1")) or "Chapter", "paragraphs": [],
        "images": list(dict.fromkeys(abs_url(KATANA, i) for i in images if i)),
    }


# ---------------------------------------------------------------------------
# MangaNato (English) — Keiyoushi mangabox family (src/en/manganelo mirrors
# include manganato.gg).  Same backend shape as MangaKakalot: sitemap index
# for search, /api/manga/<slug>/chapters, 2xstorage page images.
# ---------------------------------------------------------------------------

NATO = "https://www.manganato.gg"
# MangaNato mirrors the same catalog as Mangakakalot, so share the shipped
# index instead of duplicating an 8 MB file in the repo and Docker image.
NATO_INDEX = KAKA_INDEX


def build_nato_index(force=False):
    if NATO_INDEX.exists() and not force and time.time() - NATO_INDEX.stat().st_mtime < 7 * 86400:
        return json.loads(NATO_INDEX.read_text("utf-8"))
    index = []
    try:
        root = fetch(f"{NATO}/sitemap.xml")
        maps = re.findall(r"<loc>([^<]+sitemap-comic-[^<]+)</loc>", root)
        for sm in maps:
            xml = fetch(sm)
            for slug in re.findall(r"<loc>https://www\.manganato\.gg/manga/([^<]+)</loc>", xml):
                index.append({"s": slug, "t": slug.replace("-", " ").replace("_", " ").title()})
    except Exception:  # noqa: BLE001
        pass
    if index:
        NATO_INDEX.write_text(json.dumps(index, ensure_ascii=False, separators=(",", ":")), "utf-8")
    return index


def _nato_scored_search(index, q: str, page: int = 1):
    norm = lambda s: re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()
    words = [w for w in norm(q).split() if w]
    slug_q = re.sub(r"[^a-z0-9]+", "-", q.lower()).strip("-")
    scored = []
    for row in index:
        title, low = row["t"], row["t"].lower()
        score = 0
        if row["s"] == slug_q:
            score = 100
        elif norm(title) == norm(q):
            score = 90
        elif all(w in low for w in words):
            score = 60 + min(20, len(words))
        elif any(w in low for w in words):
            score = 20
        if score:
            scored.append((score, row))
    scored.sort(key=lambda x: (-x[0], x[1]["t"]))
    return scored


def nato_search(q: str, page: int = 1):
    scored = _nato_scored_search(build_nato_index(), q, page)
    start = (page - 1) * 24
    items = [{
        "id": row["s"], "title": row["t"], "url": f"{NATO}/manga/{row['s']}",
        "cover": f"https://img-r1.2xstorage.com/thumb/{row['s']}.webp",
        "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en",
    } for _, row in scored[start:start + 24]]
    if not items and page == 1 and q.strip():
        slug_q = re.sub(r"[^a-z0-9]+", "-", q.lower()).strip("-")
        items = [{"id": slug_q, "title": q, "url": f"{NATO}/manga/{slug_q}", "cover": "",
                  "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en"}]
    return {"items": items, "page": page, "hasMore": start + 24 < len(scored), "total": len(scored)}


def nato_catalog(list_name: str, page: int = 1):
    if list_name in ("popular", "latest"):
        path = "hot-manga" if list_name == "popular" else "latest-manga"
        html = fetch(f"{NATO}/manga-list/{path}", params={"page": page})
        soup = BeautifulSoup(html, "html.parser")
        items, seen = [], set()
        for link in soup.select("a[href*='/manga/']"):
            href = abs_url(NATO, link.get("href", ""))
            match = re.search(r"/manga/([^/?#]+)/?$", urlparse(href).path)
            if not match or match.group(1) in seen:
                continue
            seen.add(match.group(1))
            slug = match.group(1)
            card = link.find_parent(["div", "li"]) or link
            image = card.select_one("img") if hasattr(card, "select_one") else None
            cover = (image.get("src") or image.get("data-src") or "") if image else ""
            items.append({
                "id": slug, "title": (link.get("title") or text_of(link) or slug.replace("-", " ").title()).strip(),
                "url": href, "cover": cover or f"https://img-r1.2xstorage.com/thumb/{slug}.webp",
                "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en",
            })
        return {"items": items[:24], "page": page, "hasMore": len(items) >= 24}
    index = build_nato_index()
    start = (page - 1) * 24
    rows = index[start:start + 24]
    return {"items": [{"id": r["s"], "title": r["t"], "url": f"{NATO}/manga/{r['s']}",
                       "cover": f"https://img-r1.2xstorage.com/thumb/{r['s']}.webp",
                       "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en"} for r in rows],
            "page": page, "hasMore": start + 24 < len(index), "total": len(index)}


def nato_info(id_or_url: str):
    slug = urlparse(str(id_or_url)).path.rstrip("/").split("/")[-1] if str(id_or_url).startswith("http") else str(id_or_url)
    url = f"{NATO}/manga/{slug}"
    html = fetch(url)
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one("h1")) or slug.replace("-", " ").title()
    og_image = soup.select_one("meta[property='og:image']")
    cover = og_image.get("content", "") if og_image else f"https://img-r1.2xstorage.com/thumb/{slug}.webp"
    desc_node = soup.select_one(".description, .manga-summary, .summary, [class*=description]")
    desc = text_of(desc_node)
    if not desc:
        meta = soup.select_one("meta[name='description']")
        desc = (meta.get("content") or "") if meta else ""
    genres = list(dict.fromkeys(re.findall(r"/genre/([a-z0-9\-]+)", html)))[:10]
    genres = [g.replace("-", " ").title() for g in genres]
    data = fetch(f"{NATO}/api/manga/{slug}/chapters", headers=JSON_HEADERS, params={"limit": 5000}, json_mode=True)
    rows = (data.get("data") or {}).get("chapters") or []
    chapters = [{
        "id": row.get("chapter_slug"), "number": row.get("chapter_num"),
        "title": row.get("chapter_name") or row.get("chapter_slug"),
        "url": f"{NATO}/manga/{slug}/{row.get('chapter_slug')}",
    } for row in rows]
    chapters.reverse()
    return {
        "kind": "manga", "source": "manganato", "id": slug, "title": title, "author": "",
        "cover": cover, "description": desc, "genres": genres, "status": "",
        "type": "Manga", "url": url, "chapters": chapters, "chapterCount": len(chapters), "lang": "en",
    }


def nato_content(slug: str, chapter):
    slug = urlparse(str(slug)).path.rstrip("/").split("/")[-1] if str(slug).startswith("http") else str(slug)
    url = chapter if str(chapter).startswith("http") else f"{NATO}/manga/{slug}/{chapter}"
    html = fetch(url)
    images = re.findall(r"https://[a-z0-9\-]+\.2xstorage\.com/[^\s\"'\\]+?\.(?:webp|jpg|jpeg|png)", html)
    images = [i for i in dict.fromkeys(images) if "/thumb/" not in i]
    number = re.sub(r"^chapter-", "", str(chapter)).replace("-", ".")
    return {
        "kind": "manga", "source": "manganato", "id": slug, "chapter": chapter,
        "title": f"Chapter {number}", "paragraphs": [], "images": images,
    }


# ---------------------------------------------------------------------------
# Manga Lek — Arabic manga and manhwa
#
# Ported from the Keiyoushi (Tachiyomi/Mihon) Mangalek extension
# (keiyoushi/extensions-source: src/ar/mangalek, Madara multisrc,
# chapterMode=MangaAjax, filterNonMangaItems=false).  Keiyoushi answers the
# Imunify360 WebShield check in-client; Abyss's warm Chrome helper
# (tools/lek_solver.py) clears that plus Cloudflare, so no WebShield port is
# needed here.  Catalog and search use Madara's open admin-ajax endpoint.
# Details, chapter lists and chapter pages sit behind Cloudflare, so the
# Chrome helper fetches those and the results are cached on disk.
# ---------------------------------------------------------------------------

# Keiyoushi `baseUrl { mirrors(...) }`, in order, plus the legacy domain
# (mangalik.net now redirects to mangaleknet.com).  ABYSS_LEK_BASE overrides.
LEK_BASES = [
    "https://mangaleknet.com",
    "https://lekmanga.online",
    "https://like-manga.net",
    "https://lekmanga.site",
    "https://manga-leko.site",
    "https://mangalik.net",
]
if os.environ.get("ABYSS_LEK_BASE"):
    LEK_BASES.insert(0, os.environ["ABYSS_LEK_BASE"].rstrip("/"))
LEK = LEK_BASES[0]
_lek_base = LEK  # last mirror that answered the Madara ajax endpoint
LEK_SOLVER = os.environ.get("ABYSS_LEK_SOLVER", "http://127.0.0.1:8790").rstrip("/")
LEK_CACHE = DATA / "lek-cache"
LEK_CACHE.mkdir(exist_ok=True)
LEK_XHR = {
    "User-Agent": BROWSER_UA,
    "Accept": "text/html, */*; q=0.01",
    "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
    "X-Requested-With": "XMLHttpRequest",
    "Referer": f"{LEK}/",
}


def lek_clean(value: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", value or "")).strip()


def lek_slug(id_or_url: str) -> str:
    value = str(id_or_url or "").strip()
    parsed = urlparse(value if value.startswith("http") else f"{LEK}/{value.lstrip('/')}")
    match = re.search(r"/manga/([^/?#]+)", parsed.path)
    if match:
        return match.group(1)
    return parsed.path.strip("/").split("/")[-1] or value.strip("/")


def lek_url(id_or_url: str) -> str:
    value = str(id_or_url or "").strip()
    if value.startswith("http"):
        return value
    if value.isdigit():
        return f"{LEK}/?p={value}"
    return f"{LEK}/manga/{lek_slug(value)}/"


def lek_cache_get(name: str, ttl: int):
    path = LEK_CACHE / name
    try:
        if path.exists() and time.time() - path.stat().st_mtime < ttl:
            return json.loads(path.read_text("utf-8"))
    except Exception:  # noqa: BLE001
        return None
    return None


def lek_cache_put(name: str, value):
    try:
        (LEK_CACHE / name).write_text(json.dumps(value, ensure_ascii=False), "utf-8")
    except Exception:  # noqa: BLE001
        pass


def _lek_solver_health(wait: float = 1.0):
    try:
        response = requests.get(f"{LEK_SOLVER}/health", timeout=wait)
        if response.ok:
            return response.json()
    except Exception:  # noqa: BLE001
        return None
    return None


def lek_solver_ready() -> bool:
    state = _lek_solver_health(1.5)
    return bool(state and state.get("ready"))


def _lek_spawn_solver():
    import subprocess

    log_path = DATA / "lek-solver.log"
    log_file = open(log_path, "ab", buffering=0)  # noqa: SIM115
    kwargs = {"cwd": str(ROOT), "stdin": subprocess.DEVNULL, "stdout": log_file, "stderr": log_file}
    if os.name == "nt":
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
        try:
            subprocess.Popen([sys.executable, str(ROOT / "tools" / "lek_solver.py")],
                             creationflags=flags | 0x01000000, **kwargs)
            return
        except OSError:
            kwargs["creationflags"] = flags
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen([sys.executable, str(ROOT / "tools" / "lek_solver.py")], **kwargs)


def ensure_lek_solver(timeout: int = 100):
    """Start the warm Chrome helper if it is not already listening."""
    if os.environ.get("ABYSS_LEK") == "0":
        raise RuntimeError("Manga Lek is disabled on this server (ABYSS_LEK=0).")
    if lek_solver_ready():
        return
    state = _lek_solver_health(0.8)
    if state is None:
        # Nothing is listening; launch one. A second racing launch just exits
        # when the port is already taken, which is harmless.
        try:
            _lek_spawn_solver()
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"Manga Lek browser helper could not start: {exc}") from exc
    deadline = time.time() + timeout
    while time.time() < deadline:
        state = _lek_solver_health(1.5)
        if state and state.get("ready"):
            return
        if state and state.get("fatal"):
            raise RuntimeError(f"Manga Lek browser helper failed: {state.get('fatal')}")
        time.sleep(2)
    raise RuntimeError(
        "Manga Lek needs its Chrome helper. Run 'python tools/lek_solver.py' "
        "and try again; the first start can take 20 seconds."
    )


def lek_solver_call(path: str, payload: dict | None = None, method: str = "GET", timeout: int = 180):
    ensure_lek_solver()
    url = f"{LEK_SOLVER}{path}"
    try:
        if method == "POST":
            response = requests.post(url, json=payload or {}, timeout=timeout)
        else:
            response = requests.get(url, params=payload or {}, timeout=timeout)
        data = response.json()
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"Manga Lek browser helper did not answer: {exc}") from exc
    if not response.ok:
        raise RuntimeError(data.get("error") or f"Manga Lek helper returned HTTP {response.status_code}")
    return data


def _lek_archive(payload: dict, page: int):
    # Madara.ajaxList (Keiyoushi Madara.kt): madara_load_more, page-1, 25/page
    # in the extension; Abyss shelves page at 24, kept for the UI grid.
    form = {
        "action": "madara_load_more",
        "page": str(max(0, page - 1)),
        "template": "madara-core/content/content-archive",
        "vars[paged]": "1",
        "vars[template]": "archive",
        "vars[posts_per_page]": "24",
        "vars[post_type]": "wp-manga",
        "vars[post_status]": "publish",
        "vars[manga_archives_item_layout]": "big_thumbnail",
    }
    form.update(payload)
    global _lek_base
    last_exc = None
    for base in dict.fromkeys([_lek_base, *LEK_BASES]):
        try:
            response = requests.post(
                f"{base}/wp-admin/admin-ajax.php", data=form,
                headers={**LEK_XHR, "Referer": f"{base}/"}, timeout=TIMEOUT,
            )
            response.raise_for_status()
            lowered = response.text.lower()
            if "just a moment" in lowered or "wsidchk" in lowered:
                continue  # challenged mirror; try the next one
            _lek_base = base
            return response.text
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
    raise RuntimeError(str(last_exc) if last_exc else "Manga Lek mirrors unavailable")


def _lek_archive_items(html: str):
    soup = BeautifulSoup(html, "html.parser")
    items = []
    for card in soup.select("div.page-item-detail"):
        holder = card.select_one("[data-post-id]")
        link = card.select_one("h3 a") or card.select_one("a[href*='/manga/']")
        if not link:
            continue
        href = abs_url(LEK, link.get("href", ""))
        slug = lek_slug(href)
        if not slug:
            continue
        title = (text_of(link) or link.get("title") or slug.replace("-", " ")).strip()
        image = card.select_one("img")
        cover = ""
        if image:
            cover = image.get("data-src") or image.get("src") or ""
            if cover.startswith("data:"):
                cover = image.get("data-src") or ""
        latest = []
        for anchor in card.select("a[href*='/manga/']"):
            chapter_href = abs_url(LEK, anchor.get("href", ""))
            match = re.search(r"/manga/[^/]+/(\d+(?:\.\d+)?)/?$", chapter_href)
            if not match:
                continue
            latest.append({
                "id": match.group(1), "number": match.group(1),
                "title": f"Chapter {match.group(1)}", "url": chapter_href,
            })
        items.append({
            "id": slug, "title": title, "url": href, "cover": cover, "author": "",
            "meta": "Manga Lek · العربية", "type": "Manga", "lang": "ar",
            "latest": latest[:3], "postId": holder.get("data-post-id") if holder else "",
        })
    return items


def lek_catalog(list_name: str, page: int = 1):
    sorts = {
        "popular": {"vars[orderby]": "meta_value_num", "vars[meta_key]": "_wp_manga_views", "vars[order]": "DESC"},
        "latest": {"vars[orderby]": "meta_value_num", "vars[meta_key]": "_latest_update", "vars[order]": "DESC"},
        "all": {"vars[orderby]": "date", "vars[order]": "DESC"},
    }
    html = _lek_archive(sorts.get(list_name, sorts["popular"]), page)
    items = _lek_archive_items(html)
    return {"items": items, "page": page, "hasMore": len(items) >= 24}


def mangalek_search(q: str, page: int = 1):
    items = []
    # Exact-slug probe: titles are often filed under an Arabic title/slug, so
    # a plain text search for "one piece" surfaced only spin-offs and missed
    # the main series (slug "one-piece"). WP can query wp-manga by slug.
    slug_probe = re.sub(r"[^a-z0-9]+", "-", q.lower()).strip("-")
    if page == 1 and len(slug_probe) >= 3:
        try:
            items += _lek_archive_items(_lek_archive({"vars[name]": slug_probe}, 1))
        except Exception:  # noqa: BLE001
            pass
    seen_probe = {item["id"] for item in items}
    items += [item for item in _lek_archive_items(_lek_archive({"vars[s]": q}, page)) if item["id"] not in seen_probe]
    # Keiyoushi getSearchMangaList also searches WP Manga's alternative-name
    # meta (_wp_manga_alternative LIKE q) and dedupes by url; titles are often
    # filed under their English/alt name only.
    try:
        alt = _lek_archive_items(_lek_archive({
            "vars[meta_query][alternative][key]": "_wp_manga_alternative",
            "vars[meta_query][alternative][value]": q,
            "vars[meta_query][alternative][compare]": "LIKE",
        }, page))
        seen = {item["id"] for item in items}
        items += [item for item in alt if item["id"] not in seen]
    except Exception:  # noqa: BLE001
        pass
    return {"items": items, "page": page, "hasMore": len(items) >= 24}


def _lek_chapter_number(value: str) -> float:
    match = re.search(r"(\d+(?:\.\d+)?)", str(value or ""))
    return float(match.group(1)) if match else 0.0


def _lek_sort_chapters(chapters):
    unique = {}
    for chapter in chapters:
        unique[str(chapter["id"])] = chapter
    return sorted(unique.values(), key=lambda row: _lek_chapter_number(row.get("number") or row.get("id")))


def _lek_parse_detail(html: str, url: str):
    soup = BeautifulSoup(html, "html.parser")
    title = text_of(soup.select_one("div.post-title h1")) or text_of(soup.select_one("h1"))
    image = soup.select_one("div.summary_image img")
    cover = ""
    if image:
        cover = image.get("data-src") or image.get("src") or ""
        if cover.startswith("data:"):
            cover = ""
    description = text_of(soup.select_one(".description-summary")) or text_of(
        soup.select_one("div.description-summary div.summary__content, div.summary_content div.post-content_item > h5 + div")
    )
    genres = [text_of(node) for node in soup.select(".genres-content a")]
    # Madara.mangaDetailsSelectorAuthor / Artist (Keiyoushi MadaraBase.kt)
    author = ", ".join(filter(None, [text_of(n) for n in soup.select("div.author-content > a, div.manga-authors > a")]))
    artist = ", ".join(filter(None, [text_of(n) for n in soup.select("div.artist-content > a")]))
    status = ""
    for row in soup.select(".post-status .post-content_item"):
        heading = text_of(row.select_one(".summary-heading"))
        if heading and ("الحالة" in heading or "status" in heading.lower()):
            status = text_of(row.select_one(".summary-content"))
            break
    return {
        "title": title, "cover": cover, "description": description,
        "genres": [g for g in genres if g], "status": status,
        "author": ", ".join(filter(None, [author, artist])),
    }


def _lek_parse_chapters(html: str):
    soup = BeautifulSoup(html, "html.parser")
    chapters = []
    for row in soup.select("li.wp-manga-chapter"):
        link = row.select_one("a[href*='/manga/']")
        if not link:
            continue
        href = abs_url(LEK, link.get("href", ""))
        match = re.search(r"/manga/[^/]+/([^/?#]+)/?$", href)
        if not match:
            continue
        segment = match.group(1)
        label = text_of(link) or segment
        number_match = re.search(r"(\d+(?:\.\d+)?)", label) or re.search(r"(\d+(?:\.\d+)?)", segment)
        number = number_match.group(1) if number_match else segment
        chapters.append({
            "id": segment, "number": number, "title": f"Chapter {number}",
            "url": href, "date": text_of(row.select_one("span.chapter-release-date")),
        })
    return _lek_sort_chapters(chapters)


def _lek_fallback_item(slug: str):
    title = slug.replace("-", " ").strip()
    try:
        for item in mangalek_search(title, 1)["items"]:
            if lek_slug(item["url"]) == slug:
                return item
    except Exception:  # noqa: BLE001
        pass
    return None


def mangalek_info(id_or_url: str, lang: str = "ar"):
    url = lek_url(id_or_url)
    slug = lek_slug(url) if "/manga/" in url else ""
    cache_name = f"info-{slug or re.sub(r'[^A-Za-z0-9]+', '-', url).strip('-')}.json"
    cached = lek_cache_get(cache_name, 3600)
    if cached and cached.get("chapters") and not cached.get("partial") and not any(ch.get("external") for ch in cached.get("chapters") or []):
        return cached
    stale = None
    try:
        stale_path = LEK_CACHE / cache_name
        if stale_path.exists():
            stale = json.loads(stale_path.read_text("utf-8"))
    except Exception:  # noqa: BLE001
        stale = None

    details = {"title": "", "cover": "", "description": "", "genres": [], "status": "", "author": ""}
    last_error = None
    for attempt in range(3):
        try:
            page = lek_solver_call("/page", {"url": url}, timeout=180)
            html = page.get("html") or ""
            if not html:
                raise RuntimeError("empty page")
            final_url = page.get("url") or url
            if "/manga/" in final_url:
                slug = lek_slug(final_url)
            parsed = _lek_parse_detail(html, final_url)
            if parsed.get("title"):
                details = parsed
                break
            last_error = RuntimeError("the detail page was blocked")
        except Exception as exc:  # noqa: BLE001
            last_error = exc
        time.sleep(1.2)
    if not slug:
        raise RuntimeError("could not resolve the title")

    chapters = []
    for attempt in range(3):
        try:
            chapters_html = lek_solver_call(
                "/fetch",
                {"url": f"{LEK}/manga/{slug}/ajax/chapters/", "method": "POST", "form": {}},
                method="POST", timeout=180,
            ).get("html") or ""
            chapters = _lek_parse_chapters(chapters_html)
            if chapters:
                break
            last_error = RuntimeError("no chapters returned")
        except Exception as exc:  # noqa: BLE001
            last_error = exc
        time.sleep(1.2)

    partial = False
    if not chapters and stale and stale.get("chapters") and not stale.get("partial") and not any(ch.get("external") for ch in stale.get("chapters") or []):
        return stale
    if not chapters:
        fallback = _lek_fallback_item(slug)
        # Keep these inside the Abyss reader. The chapter loader can still
        # fetch pages even when the detail page failed once.
        chapters = []
        for chapter in (fallback or {}).get("latest") or []:
            row = {key: value for key, value in chapter.items() if key != "external"}
            if row.get("id"):
                chapters.append(row)
        partial = bool(chapters)
        if fallback and not details.get("title"):
            details["title"] = fallback.get("title") or ""
            details["cover"] = fallback.get("cover") or ""
    if not chapters:
        raise RuntimeError(f"Manga Lek could not load this title: {last_error or 'no chapters'}")

    info = {
        "kind": "manga", "source": "mangalek", "id": slug,
        "title": details.get("title") or slug.replace("-", " ").title(),
        "author": details.get("author", ""), "cover": details.get("cover") or "",
        "description": details.get("description") or "",
        "genres": details.get("genres") or [], "status": details.get("status") or "", "type": "Manga",
        "url": f"{LEK}/manga/{slug}/", "chapters": chapters, "chapterCount": len(chapters), "lang": lang,
    }
    if partial:
        info["partial"] = True
    else:
        lek_cache_put(cache_name, info)
    return info


def mangalek_chapters(id_or_url: str):
    return mangalek_info(id_or_url)["chapters"]


def _lek_protector_images(soup) -> list[str]:
    """Keiyoushi Madara.parsePages: #chapter-protector-data AES-CBC pages."""
    protector = soup.select_one("#chapter-protector-data")
    if not protector:
        return []
    script = protector.get("src") or ""
    if script.startswith("data:text/javascript;base64,"):
        import base64

        script = base64.b64decode(script.split(",", 1)[1]).decode("utf-8", "replace")
    else:
        script = protector.get_text() or script
    password_match = re.search(r"wpmangaprotectornonce='([^']+)'", script)
    data_match = re.search(r"chapter_data='([^']+)'", script)
    if not password_match or not data_match:
        return []
    try:
        import base64
        import hashlib

        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

        payload = json.loads(data_match.group(1).replace("\\/", "/"))
        salt = bytes.fromhex(payload["s"])
        password = password_match.group(1).encode()
        # OpenSSL EVP_BytesToKey (MD5) to 32-byte key + 16-byte IV, as in Keiyoushi.
        derived, previous = b"", b""
        while len(derived) < 48:
            previous = hashlib.md5(previous + password + salt).digest()
            derived += previous
        cipher = Cipher(algorithms.AES(derived[:32]), modes.CBC(derived[32:48]))
        decryptor = cipher.decryptor()
        raw = decryptor.update(base64.b64decode(payload["ct"])) + decryptor.finalize()
        raw = raw[: -raw[-1]]  # PKCS7
        return json.loads(json.loads(raw.decode("utf-8")))
    except Exception:  # noqa: BLE001
        return []


def _lek_extract_images(html: str):
    soup = BeautifulSoup(html, "html.parser")
    protected = _lek_protector_images(soup)
    if protected:
        return list(dict.fromkeys(protected))
    # Madara.pageListParseSelector (Keiyoushi MadaraBase.kt)
    nodes = soup.select(
        "div.page-break img, li.blocks-gallery-item img, "
        ".reading-content .text-left img, .reading-content img"
    )
    images = []
    for node in nodes:
        src = ""
        for attr in ("data-src", "data-lazy-src", "data-lzl-src", "data-cfsrc", "data-manga-src", "src"):
            if node.get(attr):
                src = node.get(attr)
                break
        if not src or src.startswith("data:"):
            continue
        if src.startswith("//"):
            src = "https:" + src
        src = abs_url(LEK, src)
        if "mangalek.png" in src or src.rstrip("/") == LEK:
            continue
        images.append(src)
    # Preserve page order while dropping duplicates.
    return list(dict.fromkeys(images))


def mangalek_content(id_or_url: str, chapter):
    slug = lek_slug(id_or_url)
    segment = str(chapter or "").strip()
    match = re.search(r"/manga/[^/]+/([^/?#]+)/?$", segment)
    if match:
        segment = match.group(1)
    if not segment:
        raise RuntimeError("chapter is required")
    chapter_url = f"{LEK}/manga/{slug}/{segment}/"
    cache_name = f"chapter-{slug}-{re.sub(r'[^A-Za-z0-9._-]+', '_', segment)}.json"
    cached = lek_cache_get(cache_name, 7200)
    if cached:
        return cached

    html = ""
    try:
        html = lek_solver_call(
            "/fetch", {"url": chapter_url, "method": "GET"}, method="POST", timeout=180,
        ).get("html") or ""
    except Exception:  # noqa: BLE001
        html = ""
    if not html or "reading-content" not in html:
        html = lek_solver_call("/page", {"url": chapter_url}, timeout=180).get("html") or ""
    images = _lek_extract_images(html)
    if not images:
        raise RuntimeError("This chapter did not return page images.")
    result = {
        "kind": "manga", "source": "mangalek", "id": slug, "chapter": segment,
        "title": f"Chapter {segment}", "paragraphs": [], "images": images,
    }
    lek_cache_put(cache_name, result)
    return result


# ---------------------------------------------------------------------------
# XOXO Comics (Western comics, WPComics)
# ---------------------------------------------------------------------------

XOXO = "https://xoxocomic.com"
_xoxo_blocked_at = 0.0


def xoxo_html(url: str, params=None) -> str:
    """XOXO sits behind Cloudflare like Manga Lek: plain HTTP first, then the
    warm Chrome helper (tools/lek_solver.py) on its xoxocomic.com origin."""
    global _xoxo_blocked_at
    if params:
        from urllib.parse import urlencode

        url = url + ("&" if "?" in url else "?") + urlencode(params)
    if time.time() - _xoxo_blocked_at > 600:
        try:
            html = fetch(url, retries=0)
            if "just a moment" not in html.lower():
                return html
        except Exception:  # noqa: BLE001
            pass
        _xoxo_blocked_at = time.time()
    html = ""
    try:
        data = lek_solver_call("/fetch", {"url": url, "method": "GET"}, method="POST", timeout=180)
        html = data.get("html") or ""
    except Exception:  # noqa: BLE001
        html = ""
    if not html or "just a moment" in html.lower():
        html = lek_solver_call("/page", {"url": url}, timeout=180).get("html") or ""
    if not html:
        raise RuntimeError("XOXO Comics did not return a page")
    return html


def xoxo_search(q: str, page: int = 1):
    html = xoxo_html(f"{XOXO}/search-comic", params={"keyword": q})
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
    html = xoxo_html(url)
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
    first = xoxo_html(base)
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
            html = xoxo_html(f"{base.rstrip('/')}/{number}")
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
    items = weeb_parse_cards(soup)
    # WeebCentral returns spin-offs before the main series; float exact and
    # prefix title matches to the top so "one piece" finds One Piece first.
    norm = lambda s: re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()
    nq = norm(q)
    items.sort(key=lambda it: 0 if norm(it["title"]) == nq else 1 if norm(it["title"]).startswith(nq) else 2)
    return {"items": items, "page": page, "hasMore": bool(soup.select_one("button"))}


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
    if source == "mangakatana":
        return katana_catalog(list_name, page)
    if source == "manganato":
        return nato_catalog(list_name, page)
    if source == "novelphoenix":
        # No dedicated browse page; the site's empty-keyword search is its
        # full A-Z listing, paged.
        return novelphoenix_search("", page)
    if source == "freewebnovel":
        return freewebnovel_catalog(list_name, page)
    if source == "novelfull":
        return novelfull_catalog(list_name, page)
    if source == "readnovelfull":
        return readnovelfull_catalog(list_name, page)
    if source == "novgo":
        return novgo_catalog(list_name, page)
    if source == "gutenberg":
        sort = "release_date" if list_name == "latest" else "downloads"
        html = fetch(f"{GUTENBERG}/ebooks/search/", params={"query": "", "sort_order": sort, "start_index": (page - 1) * 25})
        soup = BeautifulSoup(html, "html.parser")
        items = []
        for li in soup.select("li.booklink"):
            link = li.select_one("a[href^='/ebooks/']")
            if not link:
                continue
            image = li.select_one("img")
            items.append({
                "id": re.sub(r"\D", "", link.get("href", "")), "title": text_of(li.select_one(".title")) or text_of(link),
                "author": text_of(li.select_one(".subtitle")), "url": abs_url(GUTENBERG, link.get("href")),
                "cover": abs_url(GUTENBERG, image.get("src", "")) if image else "",
                "type": "Classic", "meta": "Public domain · English", "lang": "en",
            })
        return {"items": items, "page": page, "hasMore": len(items) >= 25}
    if source == "weebcentral":
        return weeb_catalog(list_name, page)
    if source == "mangalek":
        return lek_catalog(list_name, page)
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
        html = xoxo_html(f"{XOXO}/comic-list", params=params)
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
        return {"items": [{"id": r["s"], "title": r["t"], "url": f"{KAKA}/manga/{r['s']}", "cover": f"https://img-r1.2xstorage.com/thumb/{r['s']}.webp",
                           "author": "", "meta": "Manga · English", "type": "Manga", "lang": "en"} for r in rows],
                "page": page, "hasMore": start + 24 < len(index), "total": len(index)}
    if source == "shamela":
        # Shamela has no JSON browse endpoint; its homepage lists the newest
        # books and category pages list a whole section. Parse book links
        # and page through them locally (24/page).
        url = f"{SHAMELA}/" if list_name == "latest" else f"{SHAMELA}/category/1"
        soup = BeautifulSoup(fetch(url), "html.parser")
        seen, all_items = set(), []
        for link in soup.select("a[href*='/book/']"):
            match = re.search(r"/book/(\d+)", link.get("href", ""))
            title = text_of(link)
            if not match or match.group(1) in seen or not title:
                continue
            seen.add(match.group(1))
            all_items.append({
                "id": match.group(1), "title": title, "author": "",
                "url": f"{SHAMELA}/book/{match.group(1)}", "cover": "",
                "type": "Classic", "meta": "Arabic heritage · Shamela", "lang": "ar",
            })
        start = (page - 1) * 24
        return {"items": all_items[start:start + 24], "page": page,
                "hasMore": start + 24 < len(all_items), "total": len(all_items)}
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


def _split_long_paragraphs(paragraphs, limit: int = 700):
    """Shamela serves a whole book page as 1-3 giant <p> blocks; split them on
    sentence ends so the reader gets readable paragraphs."""
    out = []
    for para in paragraphs:
        if len(para) <= limit:
            out.append(para)
            continue
        parts = re.split(r"(?<=[.۔!?؟])\s+", para)
        current = ""
        for part in parts:
            if current and len(current) + len(part) > limit:
                out.append(current.strip())
                current = part
            else:
                current = f"{current} {part}".strip()
        if current.strip():
            out.append(current.strip())
    return out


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
            "title": text_of(soup.select_one("h1")) or f"Page {chapter}", "paragraphs": _split_long_paragraphs(paragraphs), "images": []}


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def dispatch(command, *, kind="", source="", q="", item_id="", chapter="", list_name="popular", lang="en", page=1):
    """Run one reader request. Used by the CLI and by tools/reader_server.py."""
    if command == "catalog":
        return catalog(source, list_name, page, lang)
    if command == "search":
        kind = kind or ("classic" if source in {"gutenberg", "shamela"} else "manga")
        if source == "freewebnovel":
            return freewebnovel_search(q, page)
        if source == "novelfull":
            return novelfull_search(q, page)
        if source == "readnovelfull":
            return readnovelfull_search(q, page)
        if source == "novgo":
            return novgo_search(q, page)
        if source == "novelphoenix" or kind == "novel":
            return novelphoenix_search(q, page)
        if source == "mangaswat":
            return swat_search(q, page, lang)
        if source == "mangakatana":
            return katana_search(q, page)
        if source == "manganato":
            return nato_search(q, page)
        if source == "mangalek":
            return mangalek_search(q, page)
        if source == "xoxocomics":
            return xoxo_search(q, page)
        if source == "weebcentral":
            return weeb_search(q, page)
        if source == "mangadex":
            return md_search(q, page, lang)
        if source == "gutenberg":
            return gutenberg_search(q, page)
        if source == "shamela":
            return shamela_search(q, page)
        return kaka_search(q, page)
    if command == "info":
        if source == "freewebnovel":
            return freewebnovel_info(item_id, page)
        if source == "novelfull":
            return novelfull_info(item_id, page)
        if source == "readnovelfull":
            return readnovelfull_info(item_id, page)
        if source == "novgo":
            return novgo_info(item_id, page)
        if source == "novelphoenix":
            return novelphoenix_info(item_id, page)
        if source == "mangaswat":
            return swat_info(item_id)
        if source == "mangakatana":
            return katana_info(item_id)
        if source == "manganato":
            return nato_info(item_id)
        if source == "mangalek":
            return mangalek_info(item_id)
        if source == "xoxocomics":
            return xoxo_info(item_id)
        if source == "weebcentral":
            return weeb_info(item_id)
        if source == "mangadex":
            return md_info(item_id, lang)
        if source == "gutenberg":
            return gutenberg_info(item_id)
        if source == "shamela":
            return shamela_info(item_id)
        return kaka_info(item_id)
    if command == "chapters":
        if source == "freewebnovel":
            rows = _fwn_chapter_page(_novel_slug(item_id), page)
            return {"chapters": rows, "page": page, "chapterCount": len(rows)}
        if source == "novelfull":
            return novelfull_chapters(item_id, page)
        if source == "readnovelfull":
            rows = readnovelfull_chapters(item_id)
            return {"chapters": rows, "page": 1, "pages": 1, "chapterCount": len(rows)}
        if source == "novgo":
            return novgo_chapters(item_id, page)
        if source == "novelphoenix":
            chapters, pages, count = novelphoenix_chapters(item_id, page)
            return {"chapters": chapters, "page": page, "pages": pages, "chapterCount": count}
        if source == "mangaswat":
            return {"chapters": swat_chapters(item_id)}
        if source == "mangakatana":
            return {"chapters": katana_info(item_id)["chapters"]}
        if source == "manganato":
            return {"chapters": nato_info(item_id)["chapters"]}
        if source == "mangalek":
            return {"chapters": mangalek_info(item_id)["chapters"]}
        if source == "xoxocomics":
            return {"chapters": xoxo_chapters(item_id)}
        if source == "weebcentral":
            return {"chapters": weeb_info(item_id)["chapters"]}
        if source == "mangadex":
            return {"chapters": md_chapters(item_id, lang)}
        if source == "gutenberg":
            return {"chapters": gutenberg_info(item_id)["chapters"]}
        if source == "shamela":
            return {"chapters": shamela_info(item_id)["chapters"]}
        return {"chapters": kaka_chapters(item_id)}
    if source == "freewebnovel":
        return freewebnovel_content(item_id, chapter)
    if source == "novelfull":
        return novelfull_content(item_id, chapter)
    if source == "readnovelfull":
        return readnovelfull_content(item_id, chapter)
    if source == "novgo":
        return novgo_content(item_id, chapter)
    if source == "novelphoenix":
        return novelphoenix_content(item_id, chapter)
    if source == "mangaswat":
        return swat_content(item_id, chapter)
    if source == "mangakatana":
        return katana_content(item_id, chapter)
    if source == "manganato":
        return nato_content(item_id, chapter)
    if source == "mangalek":
        return mangalek_content(item_id, chapter)
    if source == "xoxocomics":
        return xoxo_content(item_id, chapter)
    if source == "weebcentral":
        return weeb_content(item_id, chapter)
    if source == "mangadex":
        return md_content(item_id, chapter)
    if source == "gutenberg":
        return gutenberg_content(item_id, chapter)
    if source == "shamela":
        return shamela_content(item_id, chapter)
    return kaka_content(item_id, chapter)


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
    result = dispatch(
        args.command,
        kind=args.kind, source=args.source, q=args.q, item_id=args.id,
        chapter=args.chapter, list_name=args.list, lang=args.lang, page=args.page,
    )
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
        sys.exit(1)