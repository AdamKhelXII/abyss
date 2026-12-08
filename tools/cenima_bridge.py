#!/usr/bin/env python3
"""JSON bridge to cenima-cli (github.com/np4abdou1/cenima-cli) for ABYSS.

cenima-cli is a terminal TUI; this wraps its scraper in a small JSON CLI so the
Node server can use the real provider code instead of a re-implementation.

Usage:
  python tools/cenima_bridge.py search  --query "tenet" [--limit 8]
  python tools/cenima_bridge.py resolve --url "..." [--season 1 --episode 2]
  python tools/cenima_bridge.py resolve --query "from" --season 1 --episode 1
"""

import argparse
import json
import re
import sys


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.flush()


def norm(s):
    return re.sub(r"[^\w\u0600-\u06FF]+", " ", str(s or "").lower()).strip()


def pick_best(results, query):
    q = norm(query)
    best, best_score = None, -1
    for r in results:
        t = norm(r.get("title"))
        if not t:
            continue
        score = 0
        if t == q:
            score = 100
        elif t.startswith(q):
            score = 80
        elif q and q in t:
            score = 60
        else:
            score = len(set(q.split()) & set(t.split())) * 10
        if score > best_score:
            best, best_score = r, score
    return best if best_score > 0 else (results[0] if results else None)


def find_episode(scraper, series_url, season, episode):
    """Return the episode URL for a season/episode pair, or None."""
    try:
        details = scraper.get_show_details(series_url) or {}
    except Exception:
        details = {}

    seasons = details.get("seasons") if isinstance(details, dict) else None
    if not seasons:
        return None

    chosen = None
    for s in seasons:
        num = s.get("number") or s.get("season") or s.get("season_number")
        if num is not None and int(num) == int(season):
            chosen = s
            break
    if chosen is None:
        chosen = seasons[0]

    try:
        eps = scraper.fetch_season_episodes(chosen) or []
    except Exception:
        eps = chosen.get("episodes") or []

    for ep in eps:
        num = ep.get("number") or ep.get("episode") or ep.get("episode_number")
        if num is not None:
            try:
                if int(float(num)) == int(episode):
                    return ep.get("url")
            except Exception:
                continue

    if eps:
        return eps[0].get("url")
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["search", "resolve", "status"])
    ap.add_argument("--query", default="")
    ap.add_argument("--url", default="")
    ap.add_argument("--season", type=int, default=None)
    ap.add_argument("--episode", type=int, default=None)
    ap.add_argument("--limit", type=int, default=8)
    args = ap.parse_args()

    try:
        import cenima  # noqa: F401
        from cenima.scraper import TopCinemaScraper
    except Exception as exc:
        emit({"ok": False, "error": "cenima not installed: %s" % exc})
        return

    if args.action == "status":
        emit({"ok": True, "version": getattr(cenima, "__version__", "")})
        return

    try:
        scraper = TopCinemaScraper()
    except Exception as exc:
        emit({"ok": False, "error": "init: %s" % exc})
        return

    try:
        if args.action == "search":
            results = scraper.search(args.query) or []
            emit({"ok": True, "results": results[: args.limit]})
            return

        url = args.url.strip()
        if not url:
            results = scraper.search(args.query) or []
            best = pick_best(results, args.query)
            if not best:
                emit({"ok": False, "error": "no match"})
                return
            url = best.get("url", "")

        if args.season is not None and args.episode is not None:
            ep_url = find_episode(scraper, url, args.season, args.episode)
            if ep_url:
                url = ep_url

        servers = scraper.get_servers("", url) or []
        streams = []
        for srv in servers[:6]:
            embed = srv.get("embed_url")
            if not embed:
                continue
            try:
                stream = scraper.vidtube_processor.extract(embed)
            except Exception:
                stream = None
            if not stream:
                continue
            streams.append(
                {
                    "url": str(stream),
                    "referer": getattr(stream, "referer", "") or url,
                    "server": srv.get("name", ""),
                }
            )

        emit({"ok": True, "url": url, "servers": servers, "streams": streams})
    except Exception as exc:
        emit({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})


if __name__ == "__main__":
    main()
