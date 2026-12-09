#!/usr/bin/env python3
"""Persistent localhost worker for ABYSS reader requests.

server.mjs keeps this process warm and POSTs /call with the same fields the
one-shot CLI accepts. Keeping one Python process avoids spawning a fresh
interpreter for every shelf, chapter and translation lookup.
"""
from __future__ import annotations

import json
import os
import sys
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from reader_bridge import dispatch

HOST = "127.0.0.1"
PORT = int(os.environ.get("ABYSS_READER_PORT", "8792"))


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
        if self.path.split("?")[0] != "/call":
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


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    print(f"reader_server listening on {HOST}:{PORT}", file=sys.stderr, flush=True)
    Server((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
