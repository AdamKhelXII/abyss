# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0
ENV ABYSS_LEK_BROWSER=chrome
ENV ABYSS_LEK_HEADLESS=0

# Python reader bridge, Xvfb and Google Chrome for the Manga Lek helper.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    python3 python3-pip ca-certificates wget xvfb \
    fonts-liberation fonts-noto-core fonts-noto-color-emoji \
  && wget -q -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
  && apt-get install -y --no-install-recommends /tmp/chrome.deb \
  && python3 -m pip install --break-system-packages --no-cache-dir requests beautifulsoup4 playwright pillow cryptography rapidocr-onnxruntime \
  && rm -rf /var/lib/apt/lists/* /tmp/chrome.deb

COPY package.json ./
COPY server.mjs ./
COPY providers ./providers
COPY public ./public
COPY tools ./tools
COPY docker-entrypoint.sh ./
COPY data/manga-index.json ./data/manga-index.json
COPY data/nuvio-store ./data/nuvio-store

RUN chmod +x docker-entrypoint.sh \
  && mkdir -p /app/data
VOLUME ["/app/data"]

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["./docker-entrypoint.sh"]
