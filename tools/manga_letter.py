#!/usr/bin/env python3
"""Erase English lettering and typeset Arabic back into the same bubbles.

Usage: python manga_letter.py JOB.json
JOB.json:
{
  "outDir": "...",
  "pages": [{"page": 1, "url": "http://127.0.0.1:4321/api/read/image?...",
             "lines": [{"en": "...", "ar": "...", "box": {"x":0,"y":0,"w":0,"h":0}}]}]
}
Writes page-001.webp ... and prints {"ok": true, "pages": [{"page":1,"file":"page-001.webp"}]}

Pipeline:
- skip watermarks, page numbers, and OCR junk
- find the speech bubble around each text box, and reject a grow that leaks into the page
- erase every ink pixel inside that bubble, so a line OCR missed still disappears
- if there is no bubble, inpaint only the ink inside the text box
- merge blocks that share one bubble, then fit shaped Arabic inside the bubble
"""
import json
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np
import requests
from PIL import Image, ImageDraw, ImageFont

try:
    import arabic_reshaper
    from bidi.algorithm import get_display
except ImportError:
    arabic_reshaper = None
    get_display = None

HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ABYSS-LETTER/2.0"}
FONT_CANDIDATES = [
    r"C:\Windows\Fonts\tahomabd.ttf",
    r"C:\Windows\Fonts\segoeuib.ttf",
    r"C:\Windows\Fonts\arialbd.ttf",
    r"C:\Windows\Fonts\tahoma.ttf",
    "/usr/share/fonts/truetype/noto/NotoNaskhArabic-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
WATERMARK = re.compile(
    r"(mangareader|mangakakalot|manganato|webtoon|fanfox|readmanga|qiscans|qiscan|\.org\b|\.net\b|ader\.net|ngar)",
    re.I,
)


def font_path():
    for path in FONT_CANDIDATES:
        if os.path.isfile(path):
            return path
    return None


def shape(text):
    text = str(text or "").strip()
    if not text:
        return ""
    if arabic_reshaper and get_display:
        return get_display(arabic_reshaper.reshape(text))
    return text


def fetch(url):
    r = requests.get(url, headers=HEADERS, timeout=120)
    r.raise_for_status()
    return r.content


def box_px(box, w, h, pad=2):
    x0 = int(float(box.get("x") or 0) * w) - pad
    y0 = int(float(box.get("y") or 0) * h) - pad
    x1 = int((float(box.get("x") or 0) + float(box.get("w") or 0)) * w) + pad
    y1 = int((float(box.get("y") or 0) + float(box.get("h") or 0)) * h) + pad
    return max(0, x0), max(0, y0), min(w, x1), min(h, y1)


def skip_line(line):
    """Return 'keep' to leave the original pixels, 'erase' to clean junk, or '' to letter."""
    en = str(line.get("en") or "").strip()
    ar = str(line.get("ar") or "").strip()
    letters = re.sub(r"[^A-Za-z0-9\u0600-\u06FF]", "", en)
    if (WATERMARK.search(en) or WATERMARK.search(ar)) and len(letters) < 28:
        return "keep"
    if re.fullmatch(r"\d{1,3}", en):
        return "keep"
    letters = re.sub(r"[^A-Za-z0-9\u0600-\u06FF]", "", en)
    if not ar or len(letters) <= 1:
        return "erase"
    return ""


def _component_at(binary, cx, cy):
    h, w = binary.shape
    if not (0 <= cx < w and 0 <= cy < h) or binary[cy, cx] == 0:
        # nearest fill pixel
        ys, xs = np.where(binary > 0)
        if len(xs) == 0:
            return None
        i = int(np.argmin((xs - cx) ** 2 + (ys - cy) ** 2))
        nx, ny = int(xs[i]), int(ys[i])
        if (nx - cx) ** 2 + (ny - cy) ** 2 > 40 ** 2:
            return None
        cx, cy = nx, ny
    n, labels = cv2.connectedComponents(binary, connectivity=4)
    lab = int(labels[cy, cx])
    if lab == 0:
        return None
    return labels == lab


def detect_bubble(gray, x0, y0, x1, y1, scale=1.3):
    """Return the speech-bubble interior, or None.

    Dark outline pixels are a barrier. The fill grows from inside the text box
    and is rejected if it reaches the search window, which means the outline
    leaked into the page or the next panel.
    """
    h, w = gray.shape
    bw, bh = max(1, x1 - x0), max(1, y1 - y0)
    pad_x = min(int(w * 0.42), max(20, int(bw * scale)))
    pad_y = min(int(h * 0.32), max(20, int(bh * scale)))
    sx0, sy0 = max(0, x0 - pad_x), max(0, y0 - pad_y)
    sx1, sy1 = min(w, x1 + pad_x), min(h, y1 + pad_y)
    roi = gray[sy0:sy1, sx0:sx1]
    box = gray[y0:y1, x0:x1]
    if roi.size == 0 or box.size == 0:
        return None
    light = float(np.median(box)) >= 128
    barrier = ((roi < 168) if light else (roi > 90)).astype(np.uint8) * 255
    barrier = cv2.dilate(barrier, np.ones((3, 3), np.uint8), iterations=1)
    walk = np.where(barrier > 0, 0, 255).astype(np.uint8)
    sub = walk[y0 - sy0:y1 - sy0, x0 - sx0:x1 - sx0]
    ys, xs = np.where(sub > 0)
    if len(xs) == 0:
        return None
    cy = int(ys[len(ys) // 2]) + (y0 - sy0)
    cx = int(xs[len(xs) // 2]) + (x0 - sx0)
    filled = walk.copy()
    ff_mask = np.zeros((filled.shape[0] + 2, filled.shape[1] + 2), np.uint8)
    cv2.floodFill(filled, ff_mask, (cx, cy), 128)
    local = filled == 128
    area = int(local.sum())
    if area < 8:
        return None
    touches = bool(local[0, :].any() or local[-1, :].any() or local[:, 0].any() or local[:, -1].any())
    if touches and scale < 2.6:
        return detect_bubble(gray, x0, y0, x1, y1, scale + 0.7)
    if touches:
        return None
    if area < bw * bh * 0.35 or area > bw * bh * 8 or area > 0.18 * h * w:
        return None
    # The flood walks only the fill, so letters are holes. Close them so the
    # mask covers the whole bubble interior, including the ink we need to erase.
    closed = cv2.morphologyEx(local.astype(np.uint8) * 255, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8), iterations=2)
    # Fill remaining letter holes: anything enclosed by the bubble belongs to it.
    flood = closed.copy()
    cv2.floodFill(flood, np.zeros((flood.shape[0] + 2, flood.shape[1] + 2), np.uint8), (0, 0), 128)
    holes = flood == 0
    closed[holes] = 255
    mask = np.zeros((h, w), dtype=bool)
    mask[sy0:sy1, sx0:sx1] = closed > 0
    fill = float(np.median(gray[mask])) if np.any(mask) else (240.0 if light else 20.0)
    return {"mask": mask, "light": light, "fill": fill}


def erase_bubble(bgr, bubble):
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    mask = bubble["mask"]
    interior = cv2.erode(mask.astype(np.uint8), np.ones((3, 3), np.uint8), iterations=2) > 0
    if int(interior.sum()) < 8:
        interior = mask
    fill = bubble["fill"]
    if bubble["light"]:
        ink = (gray < fill - 26) & interior
    else:
        ink = (gray > fill + 26) & interior
    if int(ink.sum()) == 0:
        return
    ink_u8 = cv2.dilate(ink.astype(np.uint8) * 255, np.ones((3, 3), np.uint8), iterations=1)
    ink = (ink_u8 > 0) & interior
    color = np.median(bgr[interior & ~ink].reshape(-1, 3), axis=0) if np.any(interior & ~ink) else np.median(bgr[interior].reshape(-1, 3), axis=0)
    bgr[ink] = color


def erase_box_ink(bgr, x0, y0, x1, y1):
    """Inpaint ink inside a text box without painting a white rectangle."""
    if x1 - x0 < 4 or y1 - y0 < 4:
        return
    # Grow a little so anti-aliased edges and a missed descender are covered,
    # but stay close to the OCR box so panel art is not eaten.
    h, w = bgr.shape[:2]
    pad_x = min(10, max(3, int((x1 - x0) * 0.10)))
    pad_y = min(18, max(4, int((y1 - y0) * 0.32)))
    x0, y0 = max(0, x0 - pad_x), max(0, y0 - pad_y)
    x1, y1 = min(w, x1 + pad_x), min(h, y1 + pad_y)
    roi = bgr[y0:y1, x0:x1]
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    med = float(np.median(gray))
    if med >= 128:
        ink = gray < med - 24
    else:
        ink = gray > med + 24
    if int(ink.sum()) == 0:
        return
    mask = cv2.dilate(ink.astype(np.uint8) * 255, np.ones((3, 3), np.uint8), iterations=1)
    # Drop outline fragments that run along the box edge.
    mask[0, :] = 0
    mask[-1, :] = 0
    mask[:, 0] = 0
    mask[:, -1] = 0
    if int(mask.sum()) == 0:
        return
    bgr[y0:y1, x0:x1] = cv2.inpaint(roi, mask, 3, cv2.INPAINT_TELEA)


def erase_nearby_ink(bgr, x0, y0, x1, y1):
    """Erase text-sized ink just outside the OCR box, without touching artwork."""
    h, w = bgr.shape[:2]
    gap_x = max(6, int((x1 - x0) * 0.2))
    gap_y = max(8, int((y1 - y0) * 0.45))
    sx0, sy0 = max(0, x0 - gap_x), max(0, y0 - gap_y)
    sx1, sy1 = min(w, x1 + gap_x), min(h, y1 + gap_y)
    roi = bgr[sy0:sy1, sx0:sx1]
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    med = float(np.median(gray))
    ink = (gray < med - 28) if med >= 128 else (gray > med + 28)
    ink_u8 = ink.astype(np.uint8) * 255
    n, labels, stats, _ = cv2.connectedComponentsWithStats(ink_u8, connectivity=8)
    keep = np.zeros_like(ink_u8)
    box_area = max(1, (x1 - x0) * (y1 - y0))
    for i in range(1, n):
        x, y, cw, ch, area = stats[i]
        if area < 8 or area > box_area * 0.8:
            continue
        if cw > (x1 - x0) * 1.3 or ch > (y1 - y0) * 0.9:
            continue
        # Component in page coords.
        cx0, cy0, cx1, cy1 = sx0 + x, sy0 + y, sx0 + x + cw, sy0 + y + ch
        gap = max(0, x0 - cx1, cx0 - x1, y0 - cy1, cy0 - y1)
        if gap <= 10:
            keep[labels == i] = 255
    if int(keep.sum()) == 0:
        return
    keep = cv2.dilate(keep, np.ones((3, 3), np.uint8), iterations=1)
    bgr[sy0:sy1, sx0:sx1] = cv2.inpaint(roi, keep, 3, cv2.INPAINT_TELEA)


def wrap_lines(text, font, max_w, draw):
    words = str(text).split()
    if not words:
        return []
    lines, cur = [], ""
    for word in words:
        trial = word if not cur else f"{cur} {word}"
        if draw.textlength(shape(trial), font=font) <= max_w or not cur:
            cur = trial
        else:
            lines.append(cur)
            cur = word
    if cur:
        lines.append(cur)
    return lines


def measure(draw, text, font):
    shown = shape(text)
    bbox = draw.textbbox((0, 0), shown, font=font, stroke_width=1)
    return shown, bbox, bbox[2] - bbox[0], bbox[3] - bbox[1]


def fit_text(draw, text, box_w, box_h, path):
    max_size = max(10, min(32, int(box_h * 0.34)))
    min_size = 8
    pad = max(3, int(min(box_w, box_h) * 0.06))
    inner_w = max(8, box_w - pad * 2)
    inner_h = max(8, box_h - pad * 2)
    chosen = None
    for size in range(max_size, min_size - 1, -1):
        font = ImageFont.truetype(path, size)
        lines = wrap_lines(text, font, inner_w, draw)
        if not lines:
            continue
        heights, widths = [], []
        for line in lines:
            _, _, tw, th = measure(draw, line, font)
            widths.append(tw)
            heights.append(th)
        gap = max(1, int(size * 0.16))
        total_h = sum(heights) + gap * (len(lines) - 1)
        if max(widths) <= inner_w and total_h <= inner_h:
            chosen = (font, lines, heights, gap, total_h)
            break
    if chosen:
        return chosen
    font = ImageFont.truetype(path, min_size)
    lines = wrap_lines(text, font, inner_w, draw) or [text]
    heights = [measure(draw, line, font)[3] for line in lines]
    gap = 1
    return font, lines, heights, gap, sum(heights) + gap * (len(lines) - 1)


def paint_text(pil, text, x0, y0, x1, y1, path, fill, stroke):
    overlay = pil.copy()
    draw = ImageDraw.Draw(overlay)
    font, lines, heights, gap, total_h = fit_text(draw, text, x1 - x0, y1 - y0, path)
    y = y0 + max(0, ((y1 - y0) - total_h) // 2)
    for line, lh in zip(lines, heights):
        shown, bbox, tw, th = measure(draw, line, font)
        x = x0 + max(0, ((x1 - x0) - tw) // 2) - bbox[0]
        draw.text((x, y - bbox[1]), shown, font=font, fill=fill, stroke_width=1, stroke_fill=stroke)
        y += lh + gap
    # Keep Arabic inside the bubble even when a long line still wants to spill.
    pil.paste(overlay.crop((x0, y0, x1, y1)), (x0, y0))


def bubble_box(mask, inset=0.16):
    ys, xs = np.where(mask)
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    dx = max(2, int((x1 - x0) * inset))
    dy = max(2, int((y1 - y0) * inset))
    return x0 + dx, y0 + dy, x1 - dx, y1 - dy


def iou_masks(a, b):
    inter = np.logical_and(a, b).sum()
    if inter == 0:
        return 0.0
    union = np.logical_or(a, b).sum()
    return float(inter) / float(union or 1)


def letter_page(bgr, lines, path):
    h, w = bgr.shape[:2]
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    items = []
    for line in lines or []:
        action = skip_line(line)
        box = line.get("box") or {}
        x0, y0, x1, y1 = box_px(box, w, h)
        if x1 - x0 < 4 or y1 - y0 < 4:
            continue
        if action == "keep":
            continue
        if action == "erase":
            erase_box_ink(bgr, x0, y0, x1, y1)
            continue
        bubble = detect_bubble(gray, x0, y0, x1, y1)
        items.append({
            "ar": str(line.get("ar") or "").strip(),
            "box": (x0, y0, x1, y1),
            "bubble": bubble,
            "y": y0,
        })

    # A bubble that swallowed a neighbouring line is two bubbles stuck together.
    for item in items:
        bubble = item["bubble"]
        if bubble is None:
            continue
        x0, y0, x1, y1 = item["box"]
        for other in items:
            if other is item:
                continue
            ox0, oy0, ox1, oy1 = other["box"]
            overlap = min(x1, ox1) - max(x0, ox0) > 0 and min(y1, oy1) - max(y0, oy0) > 0
            if overlap:
                continue
            cx, cy = (ox0 + ox1) // 2, (oy0 + oy1) // 2
            if 0 <= cy < h and 0 <= cx < w and bubble["mask"][cy, cx]:
                item["bubble"] = None
                break

    # Merge blocks that landed in the same bubble so the Arabic is typeset once.
    groups = []
    for item in items:
        placed = False
        if item["bubble"] is not None:
            for group in groups:
                if group["bubble"] is None:
                    continue
                if iou_masks(item["bubble"]["mask"], group["bubble"]["mask"]) > 0.75:
                    group["items"].append(item)
                    placed = True
                    break
        if not placed:
            groups.append({"bubble": item["bubble"], "items": [item]})

    jobs = []
    for group in groups:
        group["items"].sort(key=lambda it: it["y"])
        text = " ".join(it["ar"] for it in group["items"] if it["ar"])
        if not text:
            continue
        bubble = group["bubble"]
        if bubble is not None:
            erase_bubble(bgr, bubble)
            bx0, by0, bx1, by1 = bubble_box(bubble["mask"])
            # Erase uses the whole bubble, but Arabic stays near the original
            # lettering so a tall bubble mask cannot push text over the outline.
            ox0 = min(it["box"][0] for it in group["items"])
            oy0 = min(it["box"][1] for it in group["items"])
            ox1 = max(it["box"][2] for it in group["items"])
            oy1 = max(it["box"][3] for it in group["items"])
            pad_x = 4
            pad_y = 3
            x0 = max(bx0, ox0 - pad_x)
            y0 = max(by0, oy0 - pad_y)
            x1 = min(bx1, ox1 + pad_x)
            y1 = min(by1, oy1 + pad_y)
            light = bubble["light"]
        else:
            x0 = min(it["box"][0] for it in group["items"])
            y0 = min(it["box"][1] for it in group["items"])
            x1 = max(it["box"][2] for it in group["items"])
            y1 = max(it["box"][3] for it in group["items"])
            erase_box_ink(bgr, x0, y0, x1, y1)
            sample = bgr[min(h - 1, (y0 + y1) // 2), min(w - 1, (x0 + x1) // 2)]
            light = (0.114 * sample[0] + 0.587 * sample[1] + 0.299 * sample[2]) > 140
        if x1 - x0 < 8 or y1 - y0 < 8:
            continue
        jobs.append((text, x0, y0, x1, y1, light))

    pil = Image.fromarray(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB))
    for text, x0, y0, x1, y1, light in jobs:
        fill = (18, 18, 18) if light else (245, 245, 245)
        stroke = (245, 245, 245) if light else (12, 12, 12)
        paint_text(pil, text, x0, y0, x1, y1, path, fill, stroke)
    return pil


def main():
    job_path = sys.argv[1]
    with open(job_path, "r", encoding="utf-8") as fh:
        job = json.load(fh)
    out_dir = job["outDir"]
    os.makedirs(out_dir, exist_ok=True)
    path = font_path()
    if not path:
        print(json.dumps({"ok": False, "error": "no Arabic-capable font found"}))
        return
    pages = job.get("pages") or []

    def letter_one(entry):
        page_no = int(entry.get("page") or 0)
        name = f"page-{page_no:03d}.webp"
        dest = os.path.join(out_dir, name)
        try:
            raw = entry.get("_raw") or fetch(entry["url"])
            arr = np.frombuffer(raw, dtype=np.uint8)
            bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
            if bgr is None:
                raise RuntimeError("decode failed")
            pil = letter_page(bgr, entry.get("lines") or [], path)
            pil.save(dest, "WEBP", quality=88, method=2)
            return {"page": page_no, "file": name}
        except Exception as exc:
            print(f"page {page_no} letter failed: {exc}", file=sys.stderr)
            return None

    def fetch_one(entry):
        try:
            entry["_raw"] = fetch(entry["url"])
        except Exception as exc:
            entry["_raw"] = None
            print(f"page {entry.get('page')} download failed: {exc}", file=sys.stderr)
        return entry

    if pages:
        with ThreadPoolExecutor(max_workers=min(8, len(pages))) as pool:
            pages = list(pool.map(fetch_one, pages))
        workers = min(4, max(1, len(pages)))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            written = [row for row in pool.map(letter_one, pages) if row]
    else:
        written = []
    print(json.dumps({"ok": True, "pages": written}))


if __name__ == "__main__":
    main()
