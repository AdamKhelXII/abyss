#!/usr/bin/env python3
"""OCR manga/comic pages -> dialogue blocks for Arabic translation.

Usage: python manga_ocr.py JOB.json PROGRESS.json
JOB.json: {"pages": [{"page": 1, "url": "http://127.0.0.1:4321/api/read/image?..."}]}
Progress is written to PROGRESS.json after every page.
Final result JSON is printed on stdout:
{"ok": true, "engine": "rapidocr-v6-tiny", "pages": [{"page": n,
  "blocks": [{"text": str, "x": 0..1, "y": 0..1, "w": 0..1, "h": 0..1, "score": 0..1}]}]}
Coordinates are normalized to the page size so the UI can overlay later.
"""
import json
import os
import statistics
import sys
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, as_completed

import requests

HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ABYSS-OCR/1.0"}


def fetch_image(url):
    r = requests.get(url, headers=HEADERS, timeout=120)
    r.raise_for_status()
    return r.content


def rect_of(box):
    xs = [float(p[0]) for p in box]
    ys = [float(p[1]) for p in box]
    return min(xs), min(ys), max(xs), max(ys)


def cluster_blocks(fragments, page_w, page_h):
    """Merge OCR line fragments into bubble-ish paragraph blocks.

    Fragments stacked vertically with a small gap and overlapping x ranges
    belong to the same speech bubble; each fragment becomes one line.
    """
    frags = []
    for box, text, score in fragments:
        text = (text or "").strip()
        if not text or float(score) < 0.45:
            continue
        x0, y0, x1, y1 = rect_of(box)
        if x1 - x0 < 4 or y1 - y0 < 4:
            continue
        frags.append({
            "text": text, "x0": x0, "y0": y0, "x1": x1, "y1": y1,
            "score": float(score),
        })
    if not frags:
        return []
    heights = [f["y1"] - f["y0"] for f in frags]
    line_h = statistics.median(heights) or 18
    frags.sort(key=lambda f: (f["y0"], f["x0"]))
    blocks = []
    for f in frags:
        placed = False
        for b in blocks:
            gap = f["y0"] - b["y1"]
            overlap = min(f["x1"], b["x1"]) - max(f["x0"], b["x0"])
            width = max(f["x1"] - f["x0"], b["x1"] - b["x0"], 1)
            if -0.4 * line_h <= gap <= 1.1 * line_h and overlap > 0.25 * width:
                b["lines"].append(f)
                b["x0"] = min(b["x0"], f["x0"])
                b["x1"] = max(b["x1"], f["x1"])
                b["y1"] = max(b["y1"], f["y1"])
                placed = True
                break
        if not placed:
            blocks.append({"lines": [f], "x0": f["x0"], "y0": f["y0"], "x1": f["x1"], "y1": f["y1"]})
    out = []
    for b in blocks:
        lines = sorted(b["lines"], key=lambda f: (f["y0"], f["x0"]))
        text = " ".join(f["text"] for f in lines)
        # Drop pure noise: single short fragments with no letters/digits.
        if len(text) < 2 and not any(ch.isalnum() for ch in text):
            continue
        out.append({
            "text": text,
            "x": round(b["x0"] / page_w, 4),
            "y": round(b["y0"] / page_h, 4),
            "w": round((b["x1"] - b["x0"]) / page_w, 4),
            "h": round((b["y1"] - b["y0"]) / page_h, 4),
            "yc": (b["y0"] + b["y1"]) / 2 / page_h,
            "xc": (b["x0"] + b["x1"]) / 2 / page_w,
            "score": round(sum(f["score"] for f in lines) / len(lines), 3),
        })
    # Reading order: horizontal bands top->bottom, right->left inside a band
    # (manga order). Band height ~ 3 median block heights, at least 9% of page.
    if out:
        band_h = max(0.09, statistics.median([b["h"] for b in out]) * 3)
        out.sort(key=lambda b: (int(b["yc"] / band_h), -b["xc"], b["yc"]))
        for b in out:
            b.pop("yc", None)
            b.pop("xc", None)
    return out


_ENGINE = None
OCR_ENGINE = "rapidocr-v6-tiny"


def init_ocr_worker():
    global _ENGINE
    from rapidocr import ModelType, RapidOCR
    # PP-OCRv6 tiny is ~4–6x faster than the old PP-OCRv4 CPU engine on this
    # machine and keeps English word spaces. Angle classification is skipped
    # because manga dialogue is upright.
    threads = 1 if os.environ.get("ABYSS_OCR_POOL") == "1" else max(1, (os.cpu_count() or 2) // 2)
    _ENGINE = RapidOCR(params={
        "Global.log_level": "error",
        "Global.use_cls": False,
        "Det.model_type": ModelType.TINY,
        "Rec.model_type": ModelType.TINY,
        "EngineConfig.onnxruntime.intra_op_num_threads": threads,
    })


def ocr_fragments(result):
    if result is None or getattr(result, "boxes", None) is None:
        return []
    fragments = []
    txts = result.txts or ()
    scores = result.scores or ()
    for idx, box in enumerate(result.boxes):
        text = txts[idx] if idx < len(txts) else ""
        score = scores[idx] if idx < len(scores) else 0
        fragments.append((box, text, score))
    return fragments


def ocr_page(payload):
    page_no, raw = payload
    blocks = []
    try:
        if isinstance(raw, Exception):
            raise raw
        import numpy as np
        import cv2
        img = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
        if img is not None:
            h, w = img.shape[:2]
            result = _ENGINE(img, use_cls=False)
            fragments = ocr_fragments(result)
            if fragments:
                blocks = cluster_blocks(fragments, w, h)
    except Exception as exc:  # keep going: one bad page must not kill a chapter
        print(f"page {page_no} failed: {exc}", file=sys.stderr)
    return {"page": page_no, "blocks": blocks}


def prefetch_pages(pages_in):
    def one(entry):
        try:
            return fetch_image(entry["url"])
        except Exception as exc:
            return exc
    workers = min(8, max(1, len(pages_in)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(one, pages_in))


def main():
    job_path, progress_path = sys.argv[1], sys.argv[2]
    with open(job_path, "r", encoding="utf-8") as fh:
        job = json.load(fh)
    pages_in = job.get("pages") or []

    def write_progress(done, total, phase="ocr"):
        tmp = progress_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"done": done, "total": total, "phase": phase}, fh)
        os.replace(tmp, progress_path)

    write_progress(0, len(pages_in))
    raws = prefetch_pages(pages_in)
    payloads = [(int(entry.get("page") or idx + 1), raws[idx]) for idx, entry in enumerate(pages_in)]
    workers = 1 if len(payloads) < 4 else min(4, max(2, (os.cpu_count() or 2) // 2))
    if workers > 1:
        os.environ["ABYSS_OCR_POOL"] = "1"
    pages_out = [None] * len(payloads)
    if workers == 1:
        init_ocr_worker()
        for idx, payload in enumerate(payloads):
            pages_out[idx] = ocr_page(payload)
            write_progress(idx + 1, len(pages_in))
    else:
        done = 0
        try:
            with ProcessPoolExecutor(max_workers=workers, initializer=init_ocr_worker) as pool:
                futures = {pool.submit(ocr_page, payload): idx for idx, payload in enumerate(payloads)}
                for future in as_completed(futures, timeout=180):
                    idx = futures[future]
                    pages_out[idx] = future.result()
                    done += 1
                    write_progress(done, len(pages_in))
        except Exception as exc:
            print(f"ocr pool failed: {exc}", file=sys.stderr)
        missing = [idx for idx, page in enumerate(pages_out) if page is None]
        if missing:
            init_ocr_worker()
            for idx in missing:
                pages_out[idx] = ocr_page(payloads[idx])
                done = sum(1 for page in pages_out if page is not None)
                write_progress(done, len(pages_in))
    write_progress(len(pages_in), len(pages_in), "done")
    print(json.dumps({"ok": True, "engine": OCR_ENGINE, "pages": pages_out}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)[:500]}), flush=True)
        sys.exit(1)
