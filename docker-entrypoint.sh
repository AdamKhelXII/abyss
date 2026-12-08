#!/bin/sh
set -eu

# Manga Lek's Cloudflare challenge only clears for a headed Chrome.  Run a
# virtual display so the browser can stay "headed" inside the container.
if command -v Xvfb >/dev/null 2>&1; then
  Xvfb :99 -screen 0 1280x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
  export DISPLAY=:99
fi

exec node server.mjs
