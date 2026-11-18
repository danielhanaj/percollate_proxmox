# Docker deployment & build

Bare-metal container build of the percollate web UI — the same stack the
Proxmox LXC gets (Node 24 on Debian 13 trixie + system Chromium + the same
embedded `server.js` / `worker.js` / `image-fetch.mjs` / `public/`), without
any Proxmox machinery.

## Quick start

```sh
docker compose up -d --build
# open http://localhost:8080
```

or without compose:

```sh
docker build -t percollate-web .
docker run -d --name percollate -p 8080:8080 -v percollate-out:/var/lib/percollate percollate-web
```

Converted files land in `/var/lib/percollate` (the named volume
`percollate-out`) and are served back through the web UI; they expire
`CLEANUP_TTL_MINUTES` (default 60) after a job finishes.

## How the build works

```
percollate.sh ──extract──► stage 1 (debian:trixie-slim)
                              │  the Dockerfile (stage 1) pulls the 7 embedded
                              │  web-ui files out of the heredocs and writes
                              │  package.json with the latest percollate
                              │  release pinned (same as the LXC installer)
                              ▼
                       /opt/percollate ──copy──► stage 2 (node:24-trixie-slim)
                                                   + apt chromium + fonts
                                                   + npm install
                                                   + node-fetch import swap
                                                   + unprivileged user
```

- **`percollate.sh` stays the single source of truth.** Stage 1 runs an
  inline BuildKit heredoc step, which extracts `server.js`, `worker.js`,
  `image-fetch.mjs` and `public/*` directly from the heredoc blocks inside
  `percollate.sh`. Editing the script and rebuilding is all it takes — there
  are no duplicated source files to keep in sync. Extraction fails loudly if
  the heredoc markers ever change. (Requires BuildKit heredoc support, the
  default in Docker ≥ 23.)
- **Version lock:** `package.json` is generated with the newest percollate
  release read from the GitHub API at build time (fallback `4.3.0`), plus the
  `sharp`/`jszip` additions and the puppeteer `25.10.0` override — identical
  to what `_percollate_setup_package` produces inside the LXC.
- **Import swap:** after `npm install`, percollate's one-line
  `import fetch from 'node-fetch'` is replaced by `../../image-fetch.mjs`
  (guarded `sed`, same as the LXC update path). That wrapper sends browser
  headers and retries CDN-blocked image fetches through Chromium.
- **Runtime:** `node server.js` as the unprivileged `percollate` user;
  `NO_SANDBOX=1` (containers can't use Chromium's user-namespace sandbox by
  default), `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium` — no browser
  download happens at all.

### Updating an existing Docker deployment

Rebuild with the newest `percollate.sh`:

```sh
docker compose up -d --build --force-recreate
```

The old container is replaced; the volume with generated files survives (files
older than the cleanup TTL are swept by the app itself anyway).

## Configuration (environment)

Set these in `docker-compose.yml` (commented defaults included) or with `-e`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP listen port (inside container) |
| `OUTPUT_DIR` | `/var/lib/percollate` | where converted files are written |
| `MAX_CONCURRENT` | `2` | parallel conversion workers |
| `WORKER_TIMEOUT_SECONDS` | `300` | hard kill for one conversion |
| `CLEANUP_TTL_MINUTES` | `60` | output files expire after this |
| `API_TOKEN` | unset | when set, `/api/*` needs `Authorization: Bearer …` |
| `ALLOWED_ORIGINS` | unset | comma-separated host allowlist for input URLs |
| `NO_SANDBOX` | `1` | `--no-sandbox` for Chromium (required in containers) |
| `PERCOLLATE_USER_AGENT` | Chrome UA | overrides the browser user agent |
| `EPUB_IMAGE_MAX_WIDTH` / `EPUB_IMAGE_MAX_HEIGHT` | `1200` / `1600` | Kindle-mode image bounds |
| `EPUB_IMAGE_QUALITY` | `82` | Kindle-mode JPEG quality (1–100) |

## Troubleshooting

- **Images appear as small squares in e-readers** — see the main README's
  "Kindle / e-ink image optimization" section; the conversion log line
  (`EPUB: converted …, dropped N undecodable …`) tells you what the pipeline
  did. `dropped` entries mean the CDN refused to serve those images even to
  Chromium.
- **Host behind a proxy:** Chromium honors the proxy env (`HTTP(S)_PROXY`)
  injected into the container by the Docker daemon/client — that proxy also
  applies to the CDN-retry path. If the proxy blocks intra-host or external
  fetches, extend `NO_PROXY` accordingly.
- **Health check:** `curl http://localhost:8080/api/health` reports the
  percollate version, worker concurrency and queue depth.
- **Logs:** `docker logs percollate` shows the API server; per-job conversion
  logs are available in the UI's job view (and the `/api/jobs/<id>` endpoint).
- **Rebuild determinism:** the build is not reproducible bit-for-bit (the
  percollate version is read live); commit the generated `package.json`
  somewhere if you need exact rebuilds.

## Standalone distribution (`docker-dist/`)

For handing the Docker deployment to someone without the installer script, the
repo carries `docker-dist/`: the same application as plain extracted source
files with a simplified single-stage Dockerfile (plain `COPY` instead of the
heredoc extraction). It is a **generated artifact** — refresh it after changing
the embedded sources in `percollate.sh`:

```sh
bash build-docker-dist.sh && git add docker-dist percollate-web-docker-dist.tar.gz
```

The generator also emits `percollate-web-docker-dist.tar.gz` at the repo root
— a single downloadable file containing the package under a top-level
`percollate-web/` folder:

```sh
tar -xzf percollate-web-docker-dist.tar.gz
cd percollate-web && docker compose up -d --build
```

Both Docker flavors produce the same application image; only their packaging
differs.
