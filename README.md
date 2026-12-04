# percollate-proxmox

<img width="900" height="1097" alt="image" src="https://github.com/user-attachments/assets/78d9f655-4833-4e60-9fe0-71cb675eed1a" />

[Percollate](https://github.com/danburzo/percollate) is a command-line tool
that grabs web pages from (one or more) URLs and bundles them into a
well-formatted **EPUB, PDF, HTML, or Markdown** document. This repository adds a
web UI on top of it, so the same conversions can be triggered from the browser
(`http://<host>:8080`) instead of typing CLI commands.

Single-file installer for percollate with the web UI (this repository). It
creates a Debian 13 LXC on Proxmox VE and installs the app **bare-metal** (no
Docker): system Chromium, Node.js, npm, and a systemd service. The web server
and worker run directly on the LXC from `/opt/percollate` and expose the UI on
port 8080.

`percollate.sh` is **fully self-contained** — nothing is downloaded from your
GitHub: the install fragment *and* the entire `web-ui/` (server.js, worker.js,
`public/`) are embedded in the script and written out at install/update time.
The only network dependency for "obtaining a version" is the official
`danburzo/percollate` GitHub API, read at install time.

This build also adds three worker-level improvements:

- **Readable output names** — generated files are renamed after the article
  title (spaces become `-`) instead of keeping the internal job id.
- **Medium friend links** — URLs containing a Medium `?sk=` share key are
  fetched through Medium's article API, so non-members get the full story
  instead of the paywalled preview.
- **Kindle-friendly EPUB images** — every EPUB is normalized for strict
  e-reader engines (KOReader/crengine): image formats are sniffed from bytes
  and corrected, `<picture>`/srcset blocks become plain `<img>` tags, broken
  downloads are dropped, and the OPF manifest is regenerated from the actual
  archive contents. The **Optimized for Kindle** checkbox (on by default)
  additionally shrinks images to fit a Paperwhite screen, grayscales them,
  and re-encodes everything as baseline JPEG.
- **Robust image fetching** — CDNs that block plain HTTP clients (e.g.
  Cloudflare-fronted `miro.medium.com`) get browser headers, and blocked image
  downloads are retried through the installed Chromium.

## Usage

```sh
# on the Proxmox VE host
var_os='debian' bash -c "$(curl -fsSL https://raw.githubusercontent.com/danielhanaj/percollate_proxmox/refs/heads/main/percollate.sh)"
```

Choose Default or Advanced, wait for the build, then open
`http://<lxc-ip>:8080`.

To update later: open the container's console in the Proxmox GUI and run the
same `bash -c "$(wget -qLO - ...)"` command with the **newest** `percollate.sh`
— it shows the **Update** menu, which refreshes the embedded web-ui files,
re-reads the latest percollate release, runs `npm install`, and restarts.

## Frontend (Vue UI)

The interface is built with **Vue 3 + Vite**, using plain JavaScript and custom CSS.
It presents the same conversion workflow as before, with a modern card layout,
responsive mobile/desktop view, visible conversion options, progress indication,
collapsible log output, and per-file download links.

Sources live in `ui/`, with an npm lockfile for reproducible tooling. After
editing them, run:

```sh
bash build-ui.sh
```

That command (`build-ui.sh`):
1. installs the locked frontend tooling with `npm ci`;
2. compiles Vue SFCs into `ui-dist/app.js` (IIFE, production mode), `style.css`,
   `index.html`, and favicon;
3. embeds those files identically in both install/update branches of
   `percollate.sh`, then packs the install fragment with gzip + Base64;
4. regenerates `docker-dist/` and the downloadable standalone archive.

The last packing step matters: the community-scripts engine invokes the
`percollate-install.sh` fragment as a single `bash -c` argument, and the
default Linux argv limit of 131,072 bytes would otherwise fail before the
actual installation starts (as an exit-126 "cannot execute" error). The packed
argument stays around **67 KB**, while the bootstrap inside the container
expands it back to the full installer.

The complete Vue bundle is approximately **74 KB (29 KB gzipped)**, including
all UI code. The Node service has **no frontend runtime dependency** and no
frontend CDN requests — Vue is bundled into static files served like before.
Development-only Vite tooling is used at build time, not shipped as a server
runtime dependency. A measured **390×844 Android** viewport has no horizontal
overflow. The generation helper does not add any Vue packages to the
application's production `node_modules`.

**Important:** build with `build-ui.sh` after changing `App.vue`, components,
CSS, or the Vite config — do not hand-edit the generated `ui-dist` assets or the
embedded production copies.

## Docker (local / non-Proxmox deployment)

The same stack also ships as a Dockerfile for local machines or any container
host — a single container is the whole deployment:

```sh
docker compose up -d --build          # then open http://localhost:8080
```

The build extracts the web-ui sources from `percollate.sh`, so both deployment
styles share one source of truth. See **[DOCKER.md](DOCKER.md)** for the full
build-process description, configuration variables, update procedure and
troubleshooting.

A standalone, Proxmox-free package with plain extracted sources lives in
`docker-dist/` (regenerate it with `bash build-docker-dist.sh` after changing
`percollate.sh`) — useful for handing the Docker deployment to someone who
shouldn't need the installer script.

## How it works

- **On the Proxmox host** the script bootstraps the community-scripts engine
  (`community-scripts/core`), materializes the embedded install fragment into a
  temp `COMMUNITY_SCRIPTS_ROOT`, and calls `build_container` — the engine reads
  `install/percollate-install.sh` from disk instead of the network and runs it
  inside the new LXC. The default engine banner only exists for apps whose
  header the core project generated, so `percollate.sh` overrides `header_info()`
  with embedded ASCII art (the banner text lives in `build-percollate.sh`).
- **Inside the LXC** the install fragment: installs deps + Node 24, creates the
  `percollate` user, writes the web-ui files into `/opt/percollate`, queries the
  official GitHub API for the latest percollate release and pins
  `"percollate": "<version>"` in a generated `package.json`, runs `npm install`,
  and installs + starts the systemd unit.
- **Re-run inside the LXC** the same script detects the container and offers
  **Update** (`_percollate_write_ui` + `_percollate_setup_package` +
  `systemctl restart`).
- Helpers used from the engine: `update_os`, `setup_nodejs`, `motd_ssh`,
  `customize`, `cleanup_lxc`, `msg_*`. No Docker anywhere — this aligns with the
  community-scripts policy *"We do NOT use Docker for our installation scripts."*

## Output names

After percollate produces a file, the worker renames it after the article title
instead of leaving the job id in the name:

- accents are folded and quotes removed
- runs of spaces/punctuation become a single `-`
- names are truncated to 80 characters
- `-2`, `-3`, … are appended when the name already exists in
  `/var/lib/percollate`

For a multi-URL job without a user-supplied title, the first article's title is
used and `-and-N-more` is appended (the EPUB's internal metadata title stays
"Untitled" — that's what Calibre shows — since percollate has no bundle title).
With `--individual`, each file uses its own article title. You can also set an
explicit **File name** in the web UI (or `"filename"` in the API options) — for
a multi-URL single-file job it sets both the disk name *and* the EPUB metadata
title (unless an explicit **Title** is given, which always wins for metadata).
File name is ignored for individual files, which keep their own titles.

## Medium friend links

A Medium friend link carries a share key in the query string:

```
https://blog.example.com/some-story-4974cb0cf661?sk=b6a...
```

Plain HTTP clients (including percollate's `node-fetch`) receive Medium's
paywalled preview for these URLs. The worker recognizes the `?sk=` parameter,
extracts the 12-character post id, and requests the unlocked article from
Medium's JSON API:

```
https://medium.com/_/api/posts/<postId>?sk=<shareKey>
```

It converts the returned body model (paragraphs, headings, images, links,
quotes, code blocks, and lists) into a minimal HTML document, then lets
percollate format that document. The original URL is used as the base URL so
relative links still resolve.

This does not bypass Medium's paywall: the `sk` value is the author-issued
friend key, and Medium returns the full body only while that key is valid.

If the share key is expired or revoked, or the API cannot be reached, the
worker logs the reason and falls back to percollate's normal direct fetch.

## Robust image fetching

At install/update time the installer also patches percollate's `singleImgToFigure()`
enhancement: it no longer replaces whole section headings with an image-only
`<figure>` when an `<h2>`/`<h3>` contains a decorative icon beside its text.
Decorative heading icons with an empty `alt` attribute are removed (only when
they appear inside an `h1`–`h6`), while meaningful images and normal standalone
figures are preserved, so article heading names remain clean and readable.

percollate talks to image CDNs like a plain HTTP client, and some hosts don't
like that: `miro.medium.com` and other Cloudflare-fronted servers answer its
default `percollate/<version>` user agent and `Accept: */*` either with a WebP
conversion stored under a `.jpeg` name or with an **HTML challenge page** that
ends up inside the EPUB as a broken image.

At install/update time the installer swaps percollate's single
`import fetch from 'node-fetch'` line for `/opt/percollate/image-fetch.mjs`, a
wrapper around `node-fetch` that:

- sends a browser user agent (overriding percollate's default, which is what
  gets blocked; `PERCOLLATE_USER_AGENT` env still wins);
- sends a browser-style `Accept: image/avif,…` header for image URLs;
- retries image URLs answered with `text/html` inside the installed Chromium,
  whose TLS fingerprint passes CDN bot checks; bytes are magic-sniffed before
  being accepted.

Whatever still fails to decode as an image is dropped from the EPUB (with its
referencing markup and manifest item) and reported in the job log.

## Kindle / e-ink image optimization

Every EPUB job runs a DOM-first normalization pass, so readers that take the
package literally (KOReader's crengine in particular — Calibre forgives all of
it, which hides these bugs) get valid output:

1. **Byte-sniffing** — each image is probed with `sharp`; the real format wins
   over the file name (e.g. WebP bytes under `.jpeg`, percollate's extensionless
   `.image` placeholders, SVGs that crengine cannot render at all). Mismatches
   are re-encoded as baseline JPEG; valid JPEG/PNG/GIF files stay byte-identical.
   Referenced SVGs are always rasterized (even when the resulting JPEG is
   larger) because KOReader's crengine cannot render standalone SVG resources;
   they are capped at the e-reader bounds, in colour in normal mode and
   grayscale in Kindle mode.
2. **Markup normalization** — inline `<svg>` diagrams are rasterized into
   ordinary EPUB image entries. If an extracted diagram lost its paint/styles
   and would otherwise render as solid black shapes, an outline fallback keeps
   its labels and structure readable. `<picture>`/`<source srcset>` blocks
   (Medium emits these) are rewritten as a plain `<img>` of the largest
   decodable variant, because crengine does not evaluate srcset selection.
3. **Garbage removal** — bytes that are not images at all (e.g. HTML block
   pages) are dropped along with their referencing tags.
4. **Pruning + manifest regen** — the srcset variants percollate downloads but
   the article never uses are removed, and the OPF manifest's image `<item>`
   entries are regenerated from the final archive contents, so the manifest can
   never disagree with the zip.
5. **Reader-friendly typography** — percollate's print stylesheet pins `html`
   to an absolute `font-size: 12pt`, which blocks the reader's own font-size
   control when embedded styles are enabled (the reason KOReader users disable
   embedded styles per book). That declaration is rewritten to a relative
   `100%`, so zoom works normally while all other book styling is kept.

When **Optimized for Kindle** is ticked (default), the same pass additionally
shrink-resizes images to 1200×1600 (a Kindle Paperwhite 11th gen screen is
1236×1648; KOReader shows a tapped image full-screen, so anything larger is
wasted bytes), flattens transparency onto white, converts to 8-bit grayscale,
and re-encodes as baseline JPEG at quality 82 — but only if that wins size.

Untick it to keep colour and the original resolution (only format correctness
is enforced). The checkbox is disabled when the format is not EPUB, and API
callers can pass `"kindle": false` in the options object to get the same
behaviour. Rendering statistics appear in the job log
(`EPUB: converted N image(s)…, dropped N undecodable, pruned N unused variant(s)`).

Tune the limits in the systemd unit
(`/etc/systemd/system/percollate.service`) and restart:

| Variable | Default | Meaning |
| --- | --- | --- |
| `EPUB_IMAGE_MAX_WIDTH` | `1200` | Max width in pixels (never upscales) |
| `EPUB_IMAGE_MAX_HEIGHT` | `1600` | Max height in pixels |
| `EPUB_IMAGE_QUALITY` | `82` | JPEG quality (1–100) |

```sh
systemctl daemon-reload && systemctl restart percollate
```

The feature relies on the `sharp` and `jszip` npm packages, which the installer
adds to `package.json`, and on `jsdom` (already present as percollate's own
dependency) for the markup pass. PDF, HTML, and Markdown output are not affected.

## Native stack

| Component  | Choice | Why |
| ---------- | ------ | --- |
| OS         | Debian 13 (trixie) | system `chromium` tracks the upstream 15x line via stable/security updates — matches the verified Docker pair |
| percollate | latest release from `danburzo/percollate` GitHub API | single source of truth for the version; pinned into `package.json` at install |
| Node.js    | 24 (via `setup_nodejs`) | ESM server/worker, puppeteer 25 needs Node ≥18 |
| Browser    | system `chromium` apt package | no userland Chrome download (~150 MB saved) |
| puppeteer  | forced to **25.10.0** via npm `overrides` (same trick as the Docker `resolutions`) | percollate pins puppeteer 19.x; 25.x drives the trixie Chromium |
| Service    | `percollate.service` (systemd, user `percollate`) | auto-start, restart-on-failure, no Docker |

The runtime equals the Docker image's `NO_SANDBOX=1` mode (verified working,
including the two-URL EPUB case): unprivileged LXCs block user namespaces, so
`NO_SANDBOX=1` passes `--no-sandbox` to Chromium. Output files land in
`/var/lib/percollate` under their article-derived names and are streamed back
through the web UI.

## Regenerating the installer

`percollate.sh` is generated — the embedded web-ui files appear twice (install
fragment + update helper) and are emitted from a single source so they cannot
drift. If you change anything under `web-ui/`, regenerate:

```sh
bash proxmox-lxc/build-percollate.sh   # rewrites proxmox-lxc/percollate.sh
```

Don't hand-edit the embedded blocks in `percollate.sh`; edit `web-ui/` and the
fragment/helper scaffolding in `build-percollate.sh`, then re-run.

The title-based filenames and Medium friend-link handling live in the embedded
`worker.js` block. If you regenerate from `web-ui/`, port those changes to
`web-ui/worker.js` first; otherwise the regenerated installer will overwrite
them.

## Layout

```
proxmox-lxc/
├── LICENSE               # MIT
├── README.md
├── build-percollate.sh   # dev-time: assembles percollate.sh from web-ui/
├── percollate.sh         # the whole installer (host + install fragment +
│                         #   embedded web-ui sources) — the only file you run
├── Dockerfile            # bare-metal container build: extracts the embedded
│                         #   sources from percollate.sh (stage 1) and runs the
│                         #   same Node-24 + Chromium stack (stage 2)
├── docker-compose.yml    # convenience wrapper; one service is the whole stack
├── build-docker-dist.sh  # regenerates docker-dist/ from percollate.sh
├── build-ui.sh           # compiles Vue and synchronizes frontend artifacts
├── scripts/
│   └── embed-frontend.py # embeds compiled UI into both shell-script branches
├── ui/                   # Vue 3 SFC source, Vite config and npm lockfile
├── ui-dist/              # generated static production frontend
├── docker-dist/          # standalone Docker package (plain sources, own
│                         #   Dockerfile + compose) — regenerated, never edited
└── DOCKER.md             # Docker deployment & build-process documentation
```

The runtime only needs `percollate.sh`; `build-percollate.sh` and `web-ui/` are
development-time files used to regenerate it. The Docker build pulls the same
embedded sources out of `percollate.sh`, so LXC and container can never drift.

## Notes

- LXC defaults: 2 vCPU, 3072 MB RAM, 12 GB disk (headless Chromium dominates).
- If the GitHub API is unreachable at install time (or returns a non-`x.y.z`
  tag), the version falls back to `4.3.0`.
- If a future Debian release drops Chromium below ~145, bump the `overrides`
  puppeteer version in `build-percollate.sh` to the matching line of
  https://pptr.dev/chromium-versions and regenerate.
- Inside the embedded fragment use `${APPLICATION}` (exported by the engine from
  the host `APP` variable) — plain `$APP` is unbound there and aborts the
  install under `set -u`.
- Medium friend links need a valid, unexpired `sk` key. Expired links still
  convert, but only the public preview is available.
- Friend-link API requests are tried with Node's built-in `fetch`; if
  Cloudflare rejects that request, the worker retries inside the installed
  Chromium. Both paths use the same browser user agent as normal conversions.
