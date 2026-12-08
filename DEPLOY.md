# Hosting ABYSS for free (2026)

ABYSS is a single Node process plus static files. What makes hosting hard is not
CPU: it is **long-lived SSE**, **video proxy bandwidth**, **in-memory parties**, and
the fact that some providers block datacenter IPs.

## TL;DR

| Option | Cost | Always on | Bandwidth | Fits ABYSS? |
|---|---|---|---|---|
| **Home PC + Cloudflare named tunnel** | $0 | only while PC is on | your upload | **best for personal use** |
| **Tailscale Funnel** from home | $0 | only while PC is on | unpublished caps | good for friends, beta |
| **Oracle Cloud Always Free** (Ampere A1) | $0 | yes | **10 TB/mo** | **best always-on free** |
| **Render free** | $0 | no (sleeps 15 min) | **5 GB/mo** | demo only |
| Fly.io | no free tier | yes | paid | ~$2/mo minimum |
| Railway | $1 credit/mo | no | paid | trial |
| Vercel / Netlify / Workers | $0 | n/a | n/a | **no** (no raw video proxy / SSE) |

**Bandwidth math:** 1080p ≈ 4 Mbps ≈ **1.8 GB per hour**; 720p ≈ 1.1 GB/h;
480p ≈ 0.55 GB/h. Render's 5 GB is 2–3 hours of 1080p for the whole month.
Oracle's 10 TB is ~5,500 hours. The server proxies the video, so the host pays
for it.

---

## Option 1 — your PC + a free tunnel (recommended)

Nothing moves; providers keep seeing your home IP (the one that works today).

### A. Cloudflare named tunnel (needs a domain on Cloudflare's free plan)

```powershell
winget install --id Cloudflare.cloudflared
cloudflared tunnel login
cloudflared tunnel create abyss
cloudflared tunnel route dns abyss abyss.example.com
```

`%USERPROFILE%\.cloudflared\config.yml`:

```yaml
tunnel: abyss
credentials-file: C:\Users\<you>\.cloudflared\<tunnel-id>.json
ingress:
  - hostname: abyss.example.com
    service: http://localhost:4321
  - service: http_status:404
```

```powershell
cloudflared tunnel run abyss
# install as a Windows service:
cloudflared service install
```

**Do not use `cloudflared tunnel --url ...` (Quick Tunnel): it has no SSE**, so
`/api/resolve/stream` and watch parties break. A named tunnel carries SSE fine.

### B. Tailscale Funnel (no domain, no router changes)

```powershell
tailscale funnel 4321
tailscale funnel status
```

You get `https://<machine>.<tailnet>.ts.net`. Free Personal plan, HTTPS included.
Funnel is beta, serves only ports 443/8443/10000 and has unpublished bandwidth
caps; fine for personal/friends, not a public site.

**Why this is the best free option:** the app already binds `0.0.0.0`, and
Cloudflare/Tailscale give you HTTPS, which the PWA, voice search and clipboard
need. Parties keep working because it is one always-on Node process.

---

## Option 2 — Oracle Cloud Always Free (always-on VM)

The only free tier with enough egress for video. As of mid-2026 new accounts get
**2 OCPU / 12 GB RAM** Ampere A1 (older accounts may still have 4/24),
**200 GB** block storage and **10 TB/month egress**, free forever. Card required.

1. Create a **VM.Standard.A1.Flex** instance, Ubuntu 24.04, 2 OCPU / 12 GB,
   reserve a public IPv4, download the SSH key.
2. OCI console → VCN → Security List: allow ingress TCP **80** and **443**.
3. SSH in and install Node 22:

```bash
sudo apt update && sudo apt install -y ca-certificates curl git
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

4. Copy the repo (git or `scp -r`), then:

```bash
cd abyss
printf 'TMDB_API_KEY=...\nNVIDIA_API_KEY=...\nHOST=0.0.0.0\nPORT=4321\n' > .env
sudo tee /etc/systemd/system/abyss.service >/dev/null <<'EOF'
[Unit]
Description=ABYSS
After=network.target

[Service]
WorkingDirectory=/home/ubuntu/abyss
ExecStart=/usr/bin/node server.mjs
EnvironmentFile=/home/ubuntu/abyss/.env
Restart=always
User=ubuntu

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now abyss
curl -s localhost:4321/api/health
```

5. HTTPS with Caddy:

```bash
sudo apt install -y caddy
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
abyss.example.com {
  reverse_proxy 127.0.0.1:4321
}
EOF
sudo systemctl reload caddy
```

**Caveats:** A1 capacity errors are common (try another availability domain or
1 OCPU); Oracle may reclaim idle Always Free resources; datacenter IPs are
sometimes blocked by Arabic providers — test `/api/resolve` after deploying. If
blocked, run it at home behind the tunnel instead.

---

## Option 3 — Render free (demo only)

The repo ships `render.yaml`; connect the repo and Render builds it. Free is
**512 MB / 0.1 CPU / 750 h/month**, sleeps after 15 min idle, and since April
2026 the Hobby workspace has **5 GB bandwidth** (then $0.15/GB). SSE works while
awake, but a spin-down kills parties; 5 GB is a few hours of video. Good for a
public demo, not for daily watching.

Set the keys in the dashboard (the `render.yaml` marks them `sync: false`).

## What not to use

- **Vercel / Netlify**: serverless functions cap execution and do not proxy long
  video streams.
- **Cloudflare Workers/Pages**: would need a full rewrite (no `node:http`), and
  free Workers are not a video CDN.
- **Fly.io**: no permanent free tier since 2024; $1 credit for 7 days, then a
  $5/month plan with a card.
- **Railway**: $1/month free credit, effectively a trial.
- **Koyeb**: free Starter was withdrawn/closed to new users in 2026 (verify
  before signing up).

## Before you expose it

- Keep `.env` out of the image and the repo; set secrets as env vars. The
  included `.dockerignore` already excludes `.env`.
- The app has **no login**. Anyone with the URL can use it and open party rooms.
  For private use put **Cloudflare Access** in front, or keep it on Tailscale
  (not Funnel) and share only with your tailnet.
- Parties, stream cache and subtitle cache are **in memory**: a restart ends
  rooms. Cross-device progress is stored in `data/sync/` — mount that folder as a
  volume on Docker/Paas or it is lost on redeploy.
- The Python reader bridge (novels, manga, classics) is installed in the Docker image with `requests` and `beautifulsoup4`. The optional `cenima` and anime bridges still require extra packages.
  The **anime bridge** also needs `.venv` + `pip install ani-cli-arabic`; a plain
  Docker deploy has no anime direct sources (embeds still work).
- **Manga Lek** needs Playwright and Google Chrome. The image installs Chrome and
  `xvfb`; `docker-entrypoint.sh` starts a virtual display so the helper can run a
  headed browser. Give the service at least **1 GB RAM**. If Chrome cannot clear
  Cloudflare from the host IP, the source reports a friendly error and the rest
  of the library keeps working; set `ABYSS_LEK=0` to skip it entirely.
- **EgyDead** needs a real Chrome driven by `nodriver` (`pip install nodriver`)
  plus its persistent profile. A plain Docker image has no browser, so EgyDead is
  skipped there; on a desktop install it works automatically.
- Free tiers may suspend streaming traffic; Cloudflare's terms discourage serving
  video through the free CDN. Use a small VPS if this becomes daily use.

## Health check

`GET /api/health` returns `{ ok, uptime, node }` — use it for Render, systemd or
an uptime monitor.

## Moving the folio.dynv6.net domain to ABYSS (Northflank)

The DNS name is a CNAME to Northflank:

`www.folio.dynv6.net` → `www.folio.dynv6.net.looe-tbxg.dns.northflank.app`

Deploy ABYSS as the replacement service:

1. Open <https://app.northflank.com>, project **looe-tbxg**.
2. Create a **Service → Build from Git** using `https://github.com/AdamKhelXII/abyss`, branch `main`, Dockerfile build.
3. Port **8080**, health check `/api/health`, one instance.
4. Add env vars: `TMDB_API_KEY`, `NVIDIA_API_KEY` (also enables chapter translation), optional `NVIDIA_TRANSLATION_MODEL`, `TMDB_LANG=en-US`, `PORT=8080`, and `ABYSS_PUBLIC_HOSTS=www.folio.dynv6.net` (comma-separate multiple domains). PaaS `*.code.run` / `*.northflank.app` hosts are allowed automatically.
5. Deploy and wait for `https://<service>.northflank.app/api/health` → `{"ok":true}`.
6. In the old Folio service, remove the custom domain `www.folio.dynv6.net`.
7. In the new ABYSS service, add the custom domain `www.folio.dynv6.net`.
8. Delete the old Folio service after the domain resolves to ABYSS.
9. Keep the dynv6 DNS record as-is; it already points at Northflank.

The ABYSS Dockerfile installs Python 3, `requests`, `beautifulsoup4`, Playwright, Google Chrome and Xvfb, so the native reader and the Manga Lek helper work in production. Allow ~1 GB RAM for the first Manga Lek request while Chrome warms up.

## Current deployment (December 2026)

- Service **abyss** in the Northflank project, Europe-West, `nf-compute-20`
  (`0.2 vCPU / 512 MB`).
- `https://www.folio.dynv6.net` maps to **abyss:8080**, health `/api/health`.
- The old `folio-web` and `folio-source` services are deleted.
- The free 512 MB plan runs `ABYSS_LEK=0`: Manga Lek catalog, search and covers
  work, and detail pages link the latest chapters directly to Manga Lek. The
  full in-app Manga Lek reader needs a 1 GB+ compute plan so Chrome can stay
  warm alongside Node; remove `ABYSS_LEK` after upgrading.
- Add `NVIDIA_API_KEY` to the **abyss** service environment to enable chapter
  translation. Translation cache lives in `data/translations/`; mount `data/` as
  a volume (or accept that it resets on redeploy).
