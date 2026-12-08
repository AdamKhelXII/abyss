#!/usr/bin/env python3
"""Refresh the Cloudflare clearance cookie for EgyDead automatically.

EgyDead (tv11.egydead.live) is protected by Cloudflare's managed challenge.
Plain HTTP clients (fetch, curl_cffi) always get 403; a real Chrome passes in
about ten seconds. This tool drives a real Chrome through nodriver, waits for
the challenge, then saves the resulting cookies and User-Agent so the Node
server can call the site with a normal fetch.

Run manually:  .venv/Scripts/python tools/egydead_cookie.py
The server also runs it on demand when the cookie is missing or expired.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import msvcrt
import sys
import time
from pathlib import Path

import nodriver as uc

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")

BASE = "https://tv11.egydead.live/h2/"
ROOT = Path(__file__).resolve().parent.parent
PROFILE = ROOT / "data" / "chrome-profile"
COOKIE_OUT = ROOT / "data" / "egydead.cookie"
UA_OUT = ROOT / "data" / "egydead.ua"

WANT = {"cf_clearance", "__cf_bm", "cf_chl_2", "cf_chl_prog", "cf_chl_seq"}
LOCK = ROOT / "data" / ".chrome.lock"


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


async def refresh(timeout: float = 60.0) -> dict:
    with profile_lock():
        browser = await uc.start(
            headless=False,
            browser_args=[
                "--window-position=-32000,-32000",
                "--window-size=1280,900",
                "--disable-blink-features=AutomationControlled",
                "--no-first-run",
                "--no-default-browser-check",
            ],
            user_data_dir=str(PROFILE),
        )
        try:
            page = await browser.get(BASE, new_tab=True)
            started = time.time()
            passed = False
            while time.time() - started < timeout:
                await asyncio.sleep(2)
                try:
                    body = await page.evaluate(
                        "document.body ? document.body.innerText.slice(0,300) : ''"
                    )
                except Exception:
                    body = ""
                text = body or ""
                if text and "security verification" not in text.lower() and "just a moment" not in text.lower():
                    passed = True
                    break

            cookies = await browser.cookies.get_all()
            jar: dict[str, str] = {}
            for c in cookies:
                domain = str(getattr(c, "domain", "") or "")
                if "egydead" not in domain:
                    continue
                jar[str(c.name)] = str(c.value or "")

            ua = await page.evaluate("navigator.userAgent")
            if not passed or "cf_clearance" not in jar:
                return {"ok": False, "error": "challenge not passed", "cookies": sorted(jar), "ua": ua}

            COOKIE_OUT.parent.mkdir(parents=True, exist_ok=True)
            COOKIE_OUT.write_text("; ".join(f"{k}={v}" for k, v in jar.items()), encoding="utf-8")
            UA_OUT.write_text(str(ua), encoding="utf-8")
            return {"ok": True, "cookies": sorted(jar), "ua": ua, "seconds": round(time.time() - started, 1)}
        finally:
            try:
                browser.stop()
            except Exception:
                pass


def main() -> int:
    result = asyncio.run(refresh())
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
