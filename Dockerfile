# Standalone percollate-web image — plain source files, no extraction from
# percollate.sh. Regenerate with ../build-docker-dist.sh after editing the
# embedded sources in percollate.sh.

FROM node:24-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation \
 && rm -rf /var/lib/apt/lists/*

ENV PORT=8080 \
    OUTPUT_DIR=/var/lib/percollate \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    NO_SANDBOX=1 \
    PUPPETEER_SKIP_DOWNLOAD=true

WORKDIR /opt/percollate
COPY package.json ./
COPY server.js worker.js image-fetch.mjs ./
COPY public ./public

# npm install, then swap percollate's `import fetch from 'node-fetch'` line
# for our image-fetch.mjs wrapper (browser headers + Chromium retry).
RUN npm install --no-audit --no-fund \
 && grep -q "^import fetch from 'node-fetch';" node_modules/percollate/index.js \
 && sed -i "s#^import fetch from 'node-fetch';#import fetch from '../../image-fetch.mjs';#" node_modules/percollate/index.js \
 && useradd -r -m -d "$OUTPUT_DIR" -s /usr/sbin/nologin percollate \
 && mkdir -p "$OUTPUT_DIR" \
 && chown -R percollate:percollate /opt/percollate "$OUTPUT_DIR"

USER percollate
EXPOSE 8080
VOLUME ["/var/lib/percollate"]

CMD ["node", "server.js"]
