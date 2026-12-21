#!/usr/bin/env python3
"""Persistent localhost worker for ABYSS reader requests.

server.mjs keeps this process warm and POSTs /call with the same fields the
one-shot CLI accepts. Keeping one Python process avoids spawning a fresh
interpreter for every shelf, chapter and translation lookup.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import requests

from reader_bridge import dispatch

try:
    from PIL import Image
except Exception:  # noqa: BLE001
    Image = None

HOST = "127.0.0.1"
PORT = int(os.environ.get("ABYSS_READER_PORT", "8792"))
ROOT = Path(__file__).resolve().parent.parent
IMAGE_CACHE = ROOT / "data" / "image-cache"
IMAGE_TTL = 7 * 86400
IMAGE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"


def prune_image_cache(max_bytes: int = 300 * 1024 * 1024):
    IMAGE_CACHE.mkdir(parents=True, exist_ok=True)
    now = time.time()
    entries = []
    total = 0
    for path in IMAGE_CACHE.glob("*.webp"):
        try:
            stat = path.stat()
            if now - stat.st_mtime > IMAGE_TTL:
                path.unlink(missing_ok=True)
                continue
            total += stat.st_size
            entries.append((stat.st_mtime, stat.st_size, path))
        except Exception:  # noqa: BLE001
            continue
    if total <= max_bytes:
        return
    entries.sort()
    for _mtime, size, path in entries:
        try:
            path.unlink(missing_ok=True)
            total -= size
        except Exception:  # noqa: BLE001
            pass
        if total <= max_bytes:
            break


class Handler(BaseHTTPRequestHandler):
    server_version = "ABYSS-Reader/1.0"

    def log_message(self, *_args):
        return

    def reply(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        if self.path.split("?")[0] == "/health":
            return self.reply(200, {"ok": True})
        return self.reply(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        path = self.path.split("?")[0]
        if path == "/image":
            return self.resize_image()
        if path != "/call":
            return self.reply(404, {"error": "not found"})
        try:
            length = min(int(self.headers.get("Content-Length") or 0), 65536)
            payload = json.loads((self.rfile.read(length) if length else b"{}").decode("utf-8") or "{}")
            value = dispatch(
                str(payload.get("command") or ""),
                kind=str(payload.get("kind") or ""),
                source=str(payload.get("source") or ""),
                q=str(payload.get("q") or ""),
                item_id=str(payload.get("item_id") or ""),
                chapter=str(payload.get("chapter") or ""),
                list_name=str(payload.get("list_name") or "popular"),
                lang=str(payload.get("lang") or "en"),
                page=int(payload.get("page") or 1),
            )
            return self.reply(200, {"ok": True, "value": value})
        except Exception as exc:  # noqa: BLE001
            print("reader_server:", exc, file=sys.stderr)
            print(traceback.format_exc(), file=sys.stderr)
            return self.reply(200, {"ok": False, "error": str(exc)})

    def resize_image(self):
        if Image is None:
            return self.reply(503, {"error": "pillow is not installed"})
        try:
            length = min(int(self.headers.get("Content-Length") or 0), 65536)
            payload = json.loads((self.rfile.read(length) if length else b"{}").decode("utf-8") or "{}")
            url = str(payload.get("url") or "")
            if not url.startswith(("http://", "https://")):
                return self.reply(400, {"error": "bad url"})
            width = max(32, min(1600, int(payload.get("width") or 0)))
            quality = max(40, min(90, int(payload.get("quality") or 72)))
            referer = str(payload.get("referer") or "")
            key = hashlib.sha1(f"{url}|{width}|{quality}".encode("utf-8")).hexdigest()
            out = IMAGE_CACHE / f"{key}.webp"
            if not (out.exists() and time.time() - out.stat().st_mtime < IMAGE_TTL):
                headers = {"User-Agent": IMAGE_UA, "Accept": "image/avif,image/webp,*/*"}
                if referer:
                    headers["Referer"] = referer
                content = None
                try:
                    upstream = requests.get(url, headers=headers, timeout=30)
                    upstream.raise_for_status()
                    content = upstream.content
                except Exception:
                    # Cloudflare-walled image hosts (XOXO, Manga Lek mirrors):
                    # fetch through the warm Chrome helper's cleared session.
                    solver = os.environ.get("ABYSS_LEK_SOLVER", "http://127.0.0.1:8790").rstrip("/")
                    data = requests.post(f"{solver}/binary", json={"url": url}, timeout=120).json()
                    if not data.get("base64"):
                        raise RuntimeError(data.get("error") or "image fetch failed")
                    import base64

                    content = base64.b64decode(data["base64"])
                image = Image.open(io.BytesIO(content))
                if width and image.width > width:
                    height = max(1, round(image.height * width / image.width))
                    image = image.resize((width, height), Image.Resampling.LANCZOS)
                if image.mode in ("RGBA", "LA", "P"):
                    image = image.convert("RGBA")
                else:
                    image = image.convert("RGB")
                IMAGE_CACHE.mkdir(parents=True, exist_ok=True)
                tmp = out.with_suffix(".tmp")
                image.save(tmp, "WEBP", quality=quality, method=4)
                tmp.replace(out)
                if len(list(IMAGE_CACHE.glob("*.webp"))) % 100 == 0:
                    prune_image_cache()
            data = out.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "image/webp")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=604800, immutable")
            self.end_headers()
            self.wfile.write(data)
        except Exception as exc:  # noqa: BLE001
            return self.reply(502, {"error": str(exc)})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    prune_image_cache()
    print(f"reader_server listening on {HOST}:{PORT}", file=sys.stderr, flush=True)
    Server((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
