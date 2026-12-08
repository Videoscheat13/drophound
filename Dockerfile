FROM node:22-bookworm-slim

# Debian's Chromium includes the H.264 codec Twitch streams need. Xvfb gives it a
# virtual screen so it runs as a normal (non-headless) browser.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium xvfb xauth fonts-liberation fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public

RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 CHROME_PATH=/usr/bin/chromium
VOLUME /data
EXPOSE 8080

USER node
HEALTHCHECK --interval=60s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["xvfb-run", "-a", "-s", "-screen 0 1280x720x24", "node", "src/server.js"]
