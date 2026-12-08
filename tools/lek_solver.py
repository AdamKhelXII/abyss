#!/usr/bin/env python3
"""Manga Lek browser solver for ABYSS.

Manga Lek (mangalik.net) puts its manga, chapter-list and chapter pages behind
Cloudflare.  Plain HTTP clients are challenged, but a real Chrome window clears
the managed challenge in a few seconds.  This helper keeps one warm Chrome
session alive and exposes a tiny localhost API:

  GET  /health              -> {"ok":true,"ready":true}
  GET  /page?url=...        -> {"status":200,"url":"...","html":"..."}
  POST /fetch  {"url":...}  -> same, using a same-origin fetch from the warm tab

The reader bridge starts this process on demand and talks to it over
127.0.0.1:8790.  It is intentionally local-only.

Environment:
  ABYSS_LEK_PORT      port to listen on (default 8790)
  ABYSS_LEK_PROFILE   Chrome profile directory (default data/lek-profile)
  ABYSS_LEK_HEADLESS  "1" to run headless (Cloudflare usually rejects this)
  ABYSS_LEK_BROWSER   "chrome" (default) or "chromium"
"""
from __future__ import annotations

import json
import os
import queue
import sys
import threading
import time
import traceback
from concurrent.futures import Future
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent.parent
BASE = "https://mangalik.net"
PROFILE = Path(os.environ.get("ABYSS_LEK_PROFILE", ROOT / "data" / "lek-profile"))
PORT = int(os.environ.get("ABYSS_LEK_PORT", "8790"))
HEADLESS = os.environ.get("ABYSS_LEK_HEADLESS", "0") == "1"
BROWSER = os.environ.get("ABYSS_LEK_BROWSER", "chrome").strip().lower()
CHALLENGE_WORDS = (
    "just a moment", "un instant", "performing security", "verifying you are human",
    "access denied", "attention required",
)


def log(*parts):
    print(time.strftime("[%H:%M:%S]"), *parts, flush=True)


class SolverWorker(threading.Thread):
    """Owns the Playwright session; one request at a time."""

    def __init__(self) -> None:
        super().__init__(daemon=True, name="lek-solver")
        self.jobs: queue.Queue = queue.Queue()
        self.ready = threading.Event()
        self.page = None
        self.context = None
        self.playwright = None
        self.last_url = ""
        self.fatal = ""

    # -- lifecycle ---------------------------------------------------------
    def run(self) -> None:
        try:
            from playwright.sync_api import sync_playwright
        except Exception as exc:  # noqa: BLE001
            self.fatal = f"playwright is not installed: {exc}"
            log(self.fatal)
            self.ready.set()
            return

        PROFILE.mkdir(parents=True, exist_ok=True)
        try:
            self.playwright = sync_playwright().start()
            chrome_args = [
                "--disable-blink-features=AutomationControlled",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-dev-shm-usage",
                "--window-position=-2400,-2400",
            ]
            if os.name != "nt" and hasattr(os, "geteuid") and os.geteuid() == 0:
                # The production container runs as root; Chrome needs this.
                chrome_args += ["--no-sandbox", "--disable-setuid-sandbox"]
            options = dict(
                user_data_dir=str(PROFILE),
                headless=HEADLESS,
                viewport={"width": 1280, "height": 900},
                locale="en-US",
                timezone_id="Africa/Cairo",
                args=chrome_args,
            )
            if BROWSER == "chrome":
                options["channel"] = "chrome"
            try:
                self.context = self.playwright.chromium.launch_persistent_context(**options)
            except Exception:
                if "channel" not in options:
                    raise
                # Playwright's bundled Chromium is a fallback for machines
                # without Google Chrome installed.
                options.pop("channel", None)
                self.context = self.playwright.chromium.launch_persistent_context(**options)
            self.page = self.context.pages[0] if self.context.pages else self.context.new_page()
            self.page.set_default_timeout(60000)
            log("browser launched", BROWSER, "headless=" + str(HEADLESS))
            self.warm()
        except Exception as exc:  # noqa: BLE001
            self.fatal = f"browser failed to start: {exc}"
            log(self.fatal)
            log(traceback.format_exc())
        finally:
            self.ready.set()

        while True:
            job = self.jobs.get()
            if job is None:
                break
            future, kind, payload = job
            if future.set_running_or_notify_cancel():
                try:
                    if self.fatal:
                        raise RuntimeError(self.fatal)
                    if kind == "page":
                        future.set_result(self.fetch_page(payload["url"]))
                    elif kind == "fetch":
                        future.set_result(self.same_origin_fetch(payload))
                    elif kind == "health":
                        future.set_result(self.health())
                    else:
                        raise RuntimeError(f"unknown job {kind}")
                except Exception as exc:  # noqa: BLE001
                    log("job failed", kind, exc)
                    future.set_exception(exc)

        try:
            if self.context:
                self.context.close()
            if self.playwright:
                self.playwright.stop()
        except Exception:  # noqa: BLE001
            pass

    def warm(self) -> None:
        if not self.page:
            return
        log("warming up", BASE)
        try:
            self.page.goto(BASE + "/", wait_until="domcontentloaded", timeout=60000)
        except Exception as exc:  # noqa: BLE001
            log("warm goto", exc)
        self.wait_clear(45)
        try:
            log("ready:", self.page.title())
        except Exception:  # noqa: BLE001
            pass

    def wait_clear(self, seconds: int = 45) -> bool:
        deadline = time.time() + seconds
        attempt = 0
        while time.time() < deadline:
            try:
                title = (self.page.title() or "").lower()
            except Exception:  # noqa: BLE001
                title = ""
            if title and not any(word in title for word in CHALLENGE_WORDS):
                return True
            attempt += 1
            time.sleep(2)
            if attempt % 5 == 0:
                try:
                    self.page.reload(wait_until="domcontentloaded", timeout=60000)
                except Exception:  # noqa: BLE001
                    pass
        return False

    def ensure_tab(self) -> None:
        if not self.page or self.page.is_closed():
            self.page = self.context.new_page()
            self.page.set_default_timeout(60000)
        host = ""
        try:
            host = urlparse(self.page.url).hostname or ""
        except Exception:  # noqa: BLE001
            pass
        if "mangalik.net" not in host:
            try:
                self.page.goto(BASE + "/", wait_until="domcontentloaded", timeout=60000)
                self.wait_clear(30)
            except Exception:  # noqa: BLE001
                pass

    # -- operations --------------------------------------------------------
    def health(self) -> dict:
        title = ""
        try:
            title = self.page.title() if self.page else ""
        except Exception:  # noqa: BLE001
            pass
        return {"ok": True, "ready": bool(self.page) and not self.fatal, "title": title, "url": self.page.url if self.page else ""}

    def fetch_page(self, url: str) -> dict:
        self.ensure_tab()
        status = None
        try:
            response = self.page.goto(url, wait_until="domcontentloaded", timeout=90000)
            status = response.status if response else None
        except Exception as exc:  # noqa: BLE001
            log("goto", url, exc)
        self.wait_clear(50)
        html = self.page.content()
        if any(word in (self.page.title() or "").lower() for word in CHALLENGE_WORDS):
            # One more reload sometimes clears a stalled challenge.
            try:
                response = self.page.reload(wait_until="domcontentloaded", timeout=90000)
                status = response.status if response else status
                self.wait_clear(35)
                html = self.page.content()
            except Exception:  # noqa: BLE001
                pass
        self.last_url = self.page.url
        return {"status": status, "url": self.page.url, "html": html}

    def same_origin_fetch(self, payload: dict) -> dict:
        self.ensure_tab()
        url = payload["url"]
        method = (payload.get("method") or "GET").upper()
        form = payload.get("form") or {}
        script = """
        async ({url, method, form}) => {
          const options = {method, credentials: 'include', headers: {'X-Requested-With': 'XMLHttpRequest'}};
          if (method !== 'GET' && method !== 'HEAD') {
            options.headers['Content-Type'] = 'application/x-www-form-urlencoded';
            options.body = new URLSearchParams(form || {}).toString();
          }
          const response = await fetch(url, options);
          return {status: response.status, url: response.url, text: await response.text()};
        }
        """
        for attempt in range(2):
            try:
                result = self.page.evaluate(script, {"url": url, "method": method, "form": form})
                text = result.get("text") or ""
                lowered = text.lower()
                if "just a moment" in lowered or "performing security verification" in lowered:
                    if attempt == 0:
                        self.warm()
                        continue
                return {"status": result.get("status"), "url": result.get("url"), "html": text}
            except Exception as exc:  # noqa: BLE001
                if attempt == 0:
                    self.warm()
                    continue
                raise RuntimeError(f"browser fetch failed: {exc}") from exc
        return {"status": 0, "url": url, "html": ""}

    # -- dispatch ----------------------------------------------------------
    def submit(self, kind: str, payload: dict | None = None, timeout: int = 120) -> dict:
        future: Future = Future()
        self.jobs.put((future, kind, payload or {}))
        return future.result(timeout=timeout)


WORKER: SolverWorker | None = None


def worker() -> SolverWorker:
    global WORKER
    if WORKER is None:
        WORKER = SolverWorker()
        WORKER.start()
    return WORKER


class Handler(BaseHTTPRequestHandler):
    server_version = "ABYSS-LekSolver/1.0"

    def log_message(self, fmt, *args):  # noqa: D401
        log("http", fmt % args)

    def reply(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        parsed = urlparse(self.path)
        try:
            if parsed.path == "/health":
                ready = worker().ready.wait(1)
                state = worker()
                return self.reply(200, {
                    "ok": not state.fatal,
                    "ready": bool(ready and not state.fatal),
                    "fatal": state.fatal,
                })
            if parsed.path == "/page":
                url = (parse_qs(parsed.query).get("url") or [""])[0]
                if not url.startswith("https://mangalik.net/"):
                    return self.reply(400, {"error": "mangalik.net URL required"})
                return self.reply(200, worker().submit("page", {"url": url}, timeout=180))
            return self.reply(404, {"error": "not found"})
        except Exception as exc:  # noqa: BLE001
            return self.reply(502, {"error": str(exc)})

    def do_POST(self):  # noqa: N802
        parsed = urlparse(self.path)
        try:
            length = min(int(self.headers.get("Content-Length") or 0), 65536)
            raw = self.rfile.read(length) if length else b"{}"
            payload = json.loads(raw.decode("utf-8") or "{}")
            if parsed.path == "/fetch":
                url = str(payload.get("url") or "")
                if not url.startswith("https://mangalik.net/"):
                    return self.reply(400, {"error": "mangalik.net URL required"})
                return self.reply(200, worker().submit("fetch", payload, timeout=180))
            if parsed.path == "/shutdown":
                return self.reply(200, {"ok": True})
            return self.reply(404, {"error": "not found"})
        except Exception as exc:  # noqa: BLE001
            return self.reply(502, {"error": str(exc)})


def main() -> None:
    worker()
    log("listening on", f"127.0.0.1:{PORT}")
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    main()
