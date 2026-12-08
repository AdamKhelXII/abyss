#!/usr/bin/env python3
"""JSON bridge to ani-cli-arabic's provider engine (anime_slayer, stardima, ...)."""
from __future__ import annotations

import json
import re
import sys
from dataclasses import asdict, is_dataclass


def dump(obj):
    if is_dataclass(obj):
        return asdict(obj)
    if hasattr(obj, "__dict__"):
        return {k: v for k, v in obj.__dict__.items() if not k.startswith("_")}
    return obj


def norm(text: str) -> str:
    return re.sub(r"[^\w\u0600-\u06FF]+", " ", str(text or "").lower()).strip()


def title_of(item) -> str:
    for key in ("title_en", "title_ar", "title_romaji"):
        value = getattr(item, key, "") or ""
        if value:
            return value
    return ""


def pick(results, query: str):
    wanted = norm(query)
    best = None
    best_score = -1
    for item in results:
        names = [norm(title_of(item)), norm(getattr(item, "title_ar", ""))]
        score = 0
        for name in names:
            if not name:
                continue
            if name == wanted:
                score = max(score, 100)
            elif name.startswith(wanted) or wanted.startswith(name):
                score = max(score, 70)
            elif wanted in name or name in wanted:
                score = max(score, 50)
        if getattr(item, "type", "") in ("TV", "ONA"):
            score += 4
        if score > best_score:
            best_score = score
            best = item
    return best or results[0]


def main() -> int:
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "usage: streams <title> <episode> [provider]"}), flush=True)
        return 2

    command = sys.argv[1]
    title = sys.argv[2]
    episode = sys.argv[3] if len(sys.argv) > 3 else "1"
    provider_id = sys.argv[4] if len(sys.argv) > 4 else "anime_slayer"
    movie = "--movie" in sys.argv

    from src.providers.manager import ProviderManager

    provider = ProviderManager.get_provider(provider_id)
    results = provider.search_anime(title) or []
    if not results:
        print(json.dumps({"ok": True, "provider": provider_id, "streams": [], "reason": "no results"}), flush=True)
        return 0

    anime = pick(results, title)
    anime_id = getattr(anime, "id", None)
    episodes = provider.get_episodes(anime_id) or []
    if not episodes:
        print(json.dumps({"ok": True, "provider": provider_id, "streams": [], "reason": "no episodes"}), flush=True)
        return 0

    if movie:
        selected = episodes[0]
    else:
        selected = next(
            (
                e
                for e in episodes
                if str(getattr(e, "number", "")) == str(episode)
                or str(getattr(e, "display_num", "")) == str(episode)
            ),
            episodes[0],
        )

    streams = provider.get_episode_streams(selected) or []
    out = []
    for stream in streams:
        data = dump(stream)
        url = data.get("direct_url") or data.get("url") or ""
        if not url or not str(url).startswith("http"):
            continue
        res = str(data.get("res") or data.get("server_key") or "").lower()
        quality = res.replace("p", "") if res[:1].isdigit() else "HD"
        ext = str(data.get("ext") or "mp4").lower()
        headers = data.get("headers") if isinstance(data.get("headers"), dict) else {}
        out.append(
            {
                "url": url,
                "quality": quality,
                "type": "hls" if ext in ("m3u8", "hls") else "mp4",
                "headers": headers,
                "language": "ar" if "ar" in str(data.get("audio_lang") or "").lower() else "",
                "label": data.get("name") or "",
            }
        )

    payload = {
        "ok": True,
        "provider": provider_id,
        "anime": {"id": anime_id, "title": title_of(anime), "type": getattr(anime, "type", "")},
        "episode": str(getattr(selected, "number", episode)),
        "episodes": len(episodes),
        "streams": out,
    }
    print(json.dumps(payload, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": str(exc)[:200]}), flush=True)
        sys.exit(1)
