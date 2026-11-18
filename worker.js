/*
 * Conversion worker — runs in a separate child process per job.
 *
 * Reads a job spec (JSON) from stdin:
 *   { id, format, urls, options }
 * where options.output is the absolute path to write to.
 *
 * Writes percollate's progress lines to stdout/stderr (captured as job logs by
 * the server) and finishes with a single JSON result line on stdout:
 *   {"ok":true}  or  {"ok":false,"error":"..."}
 *
 * Medium friend links (?sk=…) are fetched through Medium's JSON API and
 * converted from a local HTML copy, because the public page shows the
 * paywalled preview to non-browser clients.
 */
import * as percollate from 'percollate';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FORMATS = {
	pdf: percollate.pdf,
	epub: percollate.epub,
	html: percollate.html,
	md: percollate.md
};

let spec = '';

const BROWSER_UA =
	process.env.PERCOLLATE_USER_AGENT ||
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

/*
 * A Medium friend link (?sk=…) points at a story whose body is unlocked for
 * that share key. The public HTML is still the paywalled preview for plain
 * HTTP clients, but Medium's JSON API returns the complete body model:
 *   https://medium.com/_/api/posts/<postId>?sk=<shareKey>
 * Return the 12-character post id, or null when this is not a friend link.
 */
function mediumPostId(raw) {
	try {
		const url = new URL(raw);
		if (!url.searchParams.has('sk')) return null;
		const match =
			url.pathname.match(/-([0-9a-f]{12})\/?$/i) ||
			url.pathname.match(/\/([0-9a-f]{12})\/?$/i);
		return match ? match[1].toLowerCase() : null;
	} catch {
		return null;
	}
}

const MARKUP_TAGS = { 1: 'strong', 2: 'em', 3: 'a', 10: 'code' };

function escapeHtml(value) {
	return String(value == null ? '' : value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function escapeAttr(value) {
	return escapeHtml(value).replace(/'/g, '&#39;');
}

function openMarkup(markup) {
	if (markup.tag === 'a') {
		return `<a href="${escapeAttr(safeHref(markup.href))}">`;
	}
	return `<${markup.tag}>`;
}

function safeHref(value) {
	const href = String(value || '').trim();
	if (!href) return '#';
	if (
		/^(https?:)?\/\//i.test(href) ||
		href.startsWith('/') ||
		href.startsWith('#') ||
		href.startsWith('mailto:')
	) {
		return href;
	}
	return '#';
}

function prepareMarkups(text, markups) {
	const max = text.length;
	return (markups || [])
		.map((raw, order) => {
			const type = Number(raw && raw.type);
			const tag = MARKUP_TAGS[type];
			if (!tag) return null;
			let start = Number(raw.start);
			let end = Number(raw.end);
			if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
			start = Math.max(0, Math.min(max, start));
			end = Math.max(0, Math.min(max, end));
			if (end <= start) return null;
			return { type, tag, start, end, order, href: raw.href };
		})
		.filter(Boolean);
}

/* Apply Medium inline markups (bold/italic/link/code) to a paragraph's text. */
function renderMarkedText(text, markups, from = 0, to = text.length) {
	const candidates = markups.filter(m => m.start >= from && m.end <= to);
	const contains = (outer, inner) =>
		outer !== inner &&
		outer.start <= inner.start &&
		outer.end >= inner.end &&
		(outer.start < inner.start ||
			outer.end > inner.end ||
			(outer.start === inner.start && outer.end === inner.end && outer.order < inner.order));
	const tops = candidates.filter(m => !candidates.some(o => contains(o, m)));
	tops.sort((a, b) => a.start - b.start || b.end - a.end);
	let out = '';
	let pos = from;
	for (const markup of tops) {
		if (markup.start < pos) continue;
		out += escapeHtml(text.slice(pos, markup.start));
		out += openMarkup(markup);
		out += renderMarkedText(
			text,
			candidates.filter(
				m => m !== markup && m.start >= markup.start && m.end <= markup.end
			),
			markup.start,
			markup.end
		);
		out += `</${markup.tag}>`;
		pos = markup.end;
	}
	out += escapeHtml(text.slice(pos, to));
	return out;
}

function renderParagraph(paragraph) {
	const text = String((paragraph && paragraph.text) || '');
	const markups = prepareMarkups(text, paragraph && paragraph.markups);
	const inner = () => renderMarkedText(text, markups);
	switch (Number(paragraph && paragraph.type)) {
		case 4: {
			const metadata = (paragraph && paragraph.metadata) || {};
			const id = metadata.id;
			if (!id) return '';
			const src = /^https?:\/\//i.test(id)
				? id
				: `https://miro.medium.com/v2/resize:fit:1400/${id}`;
			const alt = metadata.alt || '';
			return `<figure><img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" /></figure>\n`;
		}
		case 3:
			return text.trim() ? `<h2>${inner()}</h2>\n` : '';
		case 13:
			return text.trim() ? `<h3>${inner()}</h3>\n` : '';
		case 6:
			return text.trim() ? `<blockquote>${inner()}</blockquote>\n` : '';
		case 8:
			return text.trim() ? `<pre><code>${escapeHtml(text)}</code></pre>\n` : '';
		case 9:
			return text.trim() ? `<ul><li>${inner()}</li></ul>\n` : '';
		case 10:
		case 14:
			return text.trim() ? `<ol><li>${inner()}</li></ol>\n` : '';
		case 7:
			return '<hr />\n';
		default:
			return text.trim() ? `<p>${inner()}</p>\n` : '';
	}
}

function renderMediumBody(post, paragraphs) {
	const title = String(post.title || '').trim();
	const subtitle = String((post.content && post.content.subtitle) || '').trim();
	let skippedTitle = false;
	let skippedSubtitle = false;
	const blocks = [];
	let list = null;

	const flushList = () => {
		if (list) {
			blocks.push(`<${list.tag}>${list.items.join('')}</${list.tag}>\n`);
			list = null;
		}
	};

	for (const paragraph of paragraphs) {
		const text = String((paragraph && paragraph.text) || '').trim();
		if (
			!skippedTitle &&
			title &&
			Number(paragraph && paragraph.type) === 3 &&
			text === title
		) {
			skippedTitle = true;
			continue;
		}
		if (!skippedSubtitle && subtitle && text === subtitle) {
			skippedSubtitle = true;
			continue;
		}

		// Medium emits one paragraph per list item; merge consecutive items
		// so the reader gets a single <ul>/<ol> instead of many tiny lists.
		const type = Number(paragraph && paragraph.type);
		const tag = type === 9 ? 'ul' : type === 10 || type === 14 ? 'ol' : null;
		if (tag) {
			if (list && list.tag !== tag) flushList();
			if (!list) list = { tag, items: [] };
			if (text) {
				const markups = prepareMarkups(
					String(paragraph.text || ''),
					paragraph.markups
				);
				list.items.push(
					`<li>${renderMarkedText(String(paragraph.text || ''), markups)}</li>`
				);
			}
			continue;
		}

		flushList();
		const block = renderParagraph(paragraph);
		if (block) blocks.push(block);
	}
	flushList();
	return blocks.join('');
}

function renderMediumPage(post, paragraphs, sourceUrl) {
	const title = String(post.title || 'Medium article').trim();
	const subtitle = String((post.content && post.content.subtitle) || '').trim();
	const rawPublished = Number(post.firstPublishedAt || post.latestPublishedAt || 0);
	const publishedAt =
		Number.isFinite(rawPublished) && rawPublished > 0
			? rawPublished < 1e12
				? rawPublished * 1000
				: rawPublished
			: 0;
	const published = publishedAt ? new Date(publishedAt).toISOString() : '';
	const lines = [
		'<!doctype html>',
		'<html>',
		'<head>',
		'\t<meta charset="utf-8" />',
		`\t<title>${escapeHtml(title)}</title>`,
		`\t<meta property="og:title" content="${escapeAttr(title)}" />`,
		`\t<meta property="og:url" content="${escapeAttr(sourceUrl)}" />`
	];
	if (subtitle) {
		lines.push(`\t<meta property="og:description" content="${escapeAttr(subtitle)}" />`);
	}
	if (published) {
		lines.push(
			`\t<meta property="article:published_time" content="${escapeAttr(published)}" />`
		);
	}
	lines.push(
		'</head>',
		'<body>',
		'\t<article>',
		`\t\t<h1>${escapeHtml(title)}</h1>`,
		subtitle
			? `\t\t<p class="subtitle"><strong>${escapeHtml(subtitle)}</strong></p>`
			: '',
		renderMediumBody(post, paragraphs),
		'\t</article>',
		'</body>',
		'</html>',
		''
	);
	return lines.filter(line => line !== '').join('\n');
}

/* Fetch the unlocked body model from Medium's API, then cache it as HTML. */
async function fetchMediumText(url) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 45_000);
	let response;
	try {
		response = await fetch(url, {
			headers: {
				'user-agent': BROWSER_UA,
				accept: 'application/json, text/plain, */*',
				'accept-language': 'en-US,en;q=0.9',
				referer: 'https://medium.com/'
			},
			redirect: 'follow',
			signal: controller.signal
		});
	} finally {
		clearTimeout(timer);
	}
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}`);
	}
	return response.text();
}

/*
 * Cloudflare sometimes rejects Node's TLS fingerprint even when the container
 * can reach Medium. Chromium is already installed for PDF rendering, so retry
 * the API request there and read the raw response body.
 */
async function fetchMediumTextWithBrowser(url, options) {
	const { default: puppeteer } = await import('puppeteer');
	const args = ['--disable-dev-shm-usage'];
	if (options && options.sandbox === false) {
		args.push('--no-sandbox', '--disable-setuid-sandbox');
	}
	const browser = await puppeteer.launch({
		headless: true,
		executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
		args
	});
	try {
		const page = await browser.newPage();
		await page.setUserAgent(BROWSER_UA);
		await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });

		// Preferred: navigate straight to the API and read the response.
		try {
			const response = await page.goto(url, {
				waitUntil: 'domcontentloaded',
				timeout: 60_000
			});
			if (response) {
				const body = await response.text();
				if (body.includes('"payload"')) return body;
			}
		} catch {
			// Fall through to the in-page request below.
		}

		// Some Cloudflare setups reject a direct navigation to /_/api but
		// allow the site itself. Load medium.com first, then request the API
		// from that page so cookies and Referer match a normal browser.
		await page
			.goto('https://medium.com/', {
				waitUntil: 'domcontentloaded',
				timeout: 60_000
			})
			.catch(() => {});
		return await page.evaluate(async api => {
			const response = await fetch(api, {
				headers: { accept: 'application/json' },
				credentials: 'include'
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			return response.text();
		}, url);
	} finally {
		await browser.close().catch(() => {});
	}
}

function parseMediumPost(body) {
	// Medium prefixes the JSON with a JSON-hijacking guard: ])}while(1);</x>
	const start = body.indexOf('{');
	if (start < 0) throw new Error('unexpected response');
	const data = JSON.parse(body.slice(start));
	const post = data && data.payload && data.payload.value;
	if (!post) throw new Error('unexpected response');
	if (post.isLockedPreviewOnly) {
		throw new Error('friend link is locked or has expired');
	}
	const paragraphs =
		post.content &&
		post.content.bodyModel &&
		post.content.bodyModel.paragraphs;
	if (!Array.isArray(paragraphs) || paragraphs.length === 0) {
		throw new Error('no article body');
	}
	return post;
}

async function fetchMediumPost(raw, options) {
	const id = mediumPostId(raw);
	const shareKey = new URL(raw).searchParams.get('sk');
	const api = `https://medium.com/_/api/posts/${id}?sk=${encodeURIComponent(shareKey)}`;

	let post;
	try {
		post = parseMediumPost(await fetchMediumText(api));
	} catch (err) {
		if (/locked or has expired/.test(err.message)) throw err;
		process.stderr.write(
			`Medium API request failed (${err.message}); retrying in Chromium\n`
		);
		post = parseMediumPost(await fetchMediumTextWithBrowser(api, options));
	}

	const paragraphs = post.content.bodyModel.paragraphs;
	const html = renderMediumPage(post, paragraphs, raw);
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'percollate-'));
	const file = path.join(dir, 'page.html');
	await fs.promises.writeFile(file, html);
	return { file, dir, url: raw };
}

async function removeDirs(dirs) {
	for (const dir of dirs) {
		await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/*
 * EPUB image post-processing.
 *
 * Why this exists: ebook readers like KOReader/crengine take an EPUB
 * literally — every image must exist, be declared with its real MIME type,
 * and be referenced with plain markup. percollate breaks all three when a
 * site serves WebP bytes under .jpeg URLs, HTML block pages stored as
 * "images", or Medium-style <picture srcset> blocks (crengine cannot
 * evaluate srcset selection). Calibre forgives all of that, which makes
 * these bugs invisible anywhere but the e-reader.
 *
 * The EPUB is therefore rebuilt DOM-first (no regex markup surgery):
 *   1. Every image entry is sniffed with sharp — bytes, not file names.
 *   2. XHTML is parsed with jsdom: <picture> blocks become a plain <img>
 *      using the last usable variant (Medium puts WebP first, the JPEG
 *      fallback last); <img> tags referencing missing/undecodable files
 *      are removed.
 *   3. Referenced images whose real format mismatches their name/type
 *      (WebP-as-.jpeg, ".image" placeholders, SVG in crengine) are
 *      re-encoded as baseline JPEG. Kindle mode additionally resizes
 *      (never upscale) and grayscales for e-ink.
 *   4. Unreferenced download variants are pruned, and the OPF manifest's
 *      image items are REGENERATED from the final archive contents, so the
 *      manifest can never disagree with the zip again.
 *
 * Tune with EPUB_IMAGE_MAX_WIDTH / EPUB_IMAGE_MAX_HEIGHT / EPUB_IMAGE_QUALITY.
 */
const IMAGE_MAX_WIDTH = positiveInt(process.env.EPUB_IMAGE_MAX_WIDTH, 1200);
const IMAGE_MAX_HEIGHT = positiveInt(process.env.EPUB_IMAGE_MAX_HEIGHT, 1600);
const IMAGE_QUALITY = clamp(positiveInt(process.env.EPUB_IMAGE_QUALITY, 82), 1, 100);
const IMAGE_FILE_RE = /\.(?:jpe?g|png|gif|webp|bmp|tiff?|avif|svg|image)$/i;
const XHTML_FILE_RE = /\.(?:xhtml|html)$/i;

function positiveInt(value, fallback) {
	const n = Number.parseInt(value, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

function clamp(n, min, max) {
	return Math.min(max, Math.max(min, n));
}

const MIME_BY_EXT = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	gif: 'image/gif',
	webp: 'image/webp',
	svg: 'image/svg+xml'
};

/* Extension -> sharp metadata format name, for mismatch detection. */
const FORMAT_BY_EXT = {
	jpg: 'jpeg',
	jpeg: 'jpeg',
	png: 'png',
	gif: 'gif',
	webp: 'webp',
	avif: 'avif',
	svg: 'svg',
	tif: 'tiff',
	tiff: 'tiff'
	// ".image" placeholders intentionally absent: format unknown by name
};

/*
 * percollate's print stylesheet pins `html` to an absolute pt/px font size.
 * KOReader/crengine honors embedded styles, so the reader's own font-size
 * control then barely works — text stays tiny unless the user disables
 * embedded styles per book. Replace that one declaration with relative 100%
 * so reader zoom applies while all other book styling is preserved.
 */
function relaxFixedFontSize(text) {
	return text.replace(
		/\b(html\s*\{[^}]*?)font-size:\s*[\d.]+(?:pt|px)\s*;/,
		'$1font-size: 100%;'
	);
}

/* Re-encode image bytes as baseline JPEG; flattens alpha channels. */
async function encodeJpeg(sharp, buffer, format, kindle) {
	const pipeline = sharp(buffer, format === 'svg' ? { density: 300 } : undefined)
		.rotate()
		.flatten({ background: '#ffffff' });
	if (kindle) {
		pipeline
			.resize({
				width: IMAGE_MAX_WIDTH,
				height: IMAGE_MAX_HEIGHT,
				fit: 'inside',
				withoutEnlargement: true
			})
			.greyscale()
			.toColourspace('b-w');
	}
	return pipeline
		.jpeg({ quality: kindle ? IMAGE_QUALITY : 92, progressive: false })
		.toBuffer();
}

async function optimizeEpub(file, kindle) {
	let sharp, JSZip, JSDOM;
	try {
		({ default: sharp } = await import('sharp'));
		({ default: JSZip } = await import('jszip'));
		({ JSDOM } = await import('jsdom'));
	} catch (err) {
		process.stderr.write(`Image processing skipped (${err.message})\n`);
		return;
	}

	let zip;
	try {
		zip = await JSZip.loadAsync(await fs.promises.readFile(file));
	} catch (err) {
		process.stderr.write(`Image processing skipped (${err.message})\n`);
		return;
	}

	const names = Object.keys(zip.files);
	const isImageEntry = name => !zip.files[name].dir && IMAGE_FILE_RE.test(name);

	// 1. Sniff every image: bytes first, never file names.
	const sniffed = new Map(); // name -> null | { format, buffer }
	for (const name of names) {
		if (!isImageEntry(name)) continue;
		const buffer = await zip.files[name].async('nodebuffer');
		let format = null;
		try {
			format = (await sharp(buffer).metadata()).format;
		} catch {
			/* not an image at all: HTML block page, corrupt data, … */
		}
		sniffed.set(name, format ? { format, buffer } : null);
	}

	// 2. Normalize markup and find which images are actually referenced.
	const docs = new Map(); // xhtml name -> parsed JSDOM
	const referenced = new Set();
	let picturesFixed = 0;
	let refsRemoved = 0;
	for (const name of names) {
		if (zip.files[name].dir || !XHTML_FILE_RE.test(name)) continue;
		const dom = new JSDOM(
			(await zip.files[name].async('nodebuffer')).toString('utf8')
		);
		const doc = dom.window.document;
		const basedir = path.posix.dirname(name);
		const localState = v => {
			if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('#')) return null; // external/anchor
			const target = path.posix.normalize(path.posix.join(basedir, v));
			if (!sniffed.has(target)) return { target, ok: false };
			return { target, ok: sniffed.get(target) !== null };
		};

		for (const picture of [...doc.querySelectorAll('picture')]) {
			const candidates = [];
			for (const el of picture.querySelectorAll(
				'source[srcset], img[srcset], img[src]'
			)) {
				const raw = el.getAttribute('srcset') || el.getAttribute('src');
				const entries = raw
					.split(',')
					.map(s => s.trim().split(/\s+/)[0])
					.filter(Boolean);
				if (entries.length) candidates.push(entries[entries.length - 1]);
			}
			let chosen = null;
			for (let i = candidates.length - 1; i >= 0 && !chosen; i--) {
				const state = localState(candidates[i]);
				if (state && state.ok) chosen = candidates[i];
			}
			if (chosen) {
				const img = doc.createElement('img');
				img.setAttribute('src', chosen);
				img.setAttribute('alt', '');
				picture.replaceWith(img);
			} else {
				picture.remove();
				refsRemoved++;
			}
			picturesFixed++;
		}

		for (const img of [...doc.querySelectorAll('img')]) {
			img.removeAttribute('srcset'); // src is authoritative after normalization
			const src = img.getAttribute('src');
			if (!src) {
				img.remove();
				refsRemoved++;
				continue;
			}
			const state = localState(src);
			if (!state) continue; // external image URL: leave alone
			if (!state.ok) {
				img.remove();
				refsRemoved++;
				continue;
			}
			referenced.add(state.target);
		}
		docs.set(name, dom);
	}

	// 3. Convert referenced images whose bytes mismatch their name/type;
	//    in Kindle mode also resize+grayscale (only when it wins size).
	const rewrites = new Map(); // old zip name -> new zip name
	const convertedData = new Map(); // new zip name -> bytes
	let converted = 0;
	for (const name of referenced) {
		const info = sniffed.get(name);
		if (!info) continue;
		const { format, buffer } = info;
		const ext = name.split('.').pop().toLowerCase();
		const declaredFormat = FORMAT_BY_EXT[ext] || null;
		const mismatch = declaredFormat !== format;
		if (!kindle && !mismatch) continue;
		const output = await encodeJpeg(sharp, buffer, format, kindle);
		if (kindle && !mismatch && output.length >= buffer.length) continue;
		const newName = name.replace(IMAGE_FILE_RE, '.jpg');
		convertedData.set(newName, output);
		rewrites.set(name, newName);
		converted++;
	}

	// Apply renames to the markup.
	for (const [name, dom] of docs) {
		const basedir = path.posix.dirname(name);
		for (const img of dom.window.document.querySelectorAll('img[src]')) {
			const src = img.getAttribute('src');
			if (/^[a-z][a-z0-9+.-]*:/i.test(src)) continue;
			const target = path.posix.normalize(path.posix.join(basedir, src));
			const renamed = rewrites.get(target);
			if (!renamed) continue;
			const oldBase = path.posix.basename(target);
			if (!src.endsWith(oldBase)) continue;
			img.setAttribute(
				'src',
				src.slice(0, src.length - oldBase.length) + path.posix.basename(renamed)
			);
		}
	}

	// 4. Classify image entries; regenerate manifest items from the zip.
	const dropped = new Set(); // undecodable originals
	const pruned = new Set(); // downloaded but unreferenced variants
	const finalImages = []; // zip names of kept images (post-rename)
	for (const name of names) {
		if (!isImageEntry(name)) continue;
		if (path.posix.basename(name) === 'cover.png') {
			finalImages.push(name);
			continue;
		}
		if (sniffed.get(name) === null) dropped.add(name);
		else if (!referenced.has(name)) pruned.add(name);
		else finalImages.push(rewrites.get(name) || name);
	}

	const opfTexts = new Map(); // opf name -> regenerated text
	for (const name of names) {
		if (zip.files[name].dir || !/\.opf$/i.test(name)) continue;
		const dom = new JSDOM(await zip.files[name].async('string'), {
			contentType: 'text/xml'
		});
		const manifest = dom.window.document.querySelector('manifest');
		if (!manifest) continue;
		// percollate image items carry rr-* hrefs; drop them all…
		for (const item of [...manifest.querySelectorAll('item')]) {
			const href = item.getAttribute('href') || '';
			const base = href.split('/').pop();
			if (/^rr-/i.test(base) && IMAGE_FILE_RE.test(base)) item.remove();
		}
		// …and rebuild from the final archive contents (manifest = ground truth).
		for (const finalName of finalImages) {
			const base = path.posix.basename(finalName);
			if (!/^rr-/i.test(base)) continue;
			const ext = base.split('.').pop().toLowerCase();
			const item = dom.window.document.createElement('item');
			item.setAttribute('id', base.replace(/[^a-z0-9]/gi, ''));
			item.setAttribute('href', base);
			item.setAttribute('media-type', MIME_BY_EXT[ext] || 'image/jpeg');
			manifest.appendChild(item);
		}
		opfTexts.set(
			name,
			'<?xml version="1.0" encoding="UTF-8"?>\n' + dom.serialize()
		);
	}

	// Relax percollate's absolute pt/px root font size so reader zoom works.
	const cssTexts = new Map();
	let cssRelaxed = false;
	for (const name of names) {
		if (zip.files[name].dir || !/\.css$/i.test(name)) continue;
		const text = (await zip.files[name].async('nodebuffer')).toString('utf8');
		const relaxed = relaxFixedFontSize(text);
		if (relaxed !== text) {
			cssTexts.set(name, relaxed);
			cssRelaxed = true;
		}
	}

	const changed =
		cssRelaxed ||
		converted > 0 ||
		picturesFixed > 0 ||
		refsRemoved > 0 ||
		dropped.size > 0 ||
		pruned.size > 0;
	const parts = [];
	if (converted)
		parts.push(
			`converted ${converted} image(s)` +
				(kindle
					? ` for e-ink (max ${IMAGE_MAX_WIDTH}x${IMAGE_MAX_HEIGHT}, q${IMAGE_QUALITY})`
					: ' (normalized formats)')
		);
	if (picturesFixed) parts.push(`normalized ${picturesFixed} picture block(s)`);
	if (cssRelaxed) parts.push('made font sizing relative');
	if (refsRemoved) parts.push(`removed ${refsRemoved} broken reference(s)`);
	if (dropped.size) parts.push(`dropped ${dropped.size} undecodable image(s)`);
	if (pruned.size) parts.push(`pruned ${pruned.size} unused variant(s)`);
	process.stderr.write(`EPUB: ${parts.join(', ') || 'nothing to fix'}\n`);
	if (!changed) return;

	// Repack.
	const out = new JSZip();
	const mimetype = zip.files.mimetype
		? await zip.files.mimetype.async('string')
		: 'application/epub+zip';
	// EPUB requires `mimetype` first and uncompressed.
	out.file('mimetype', mimetype, { compression: 'STORE' });

	const renamedSources = new Set(rewrites.keys());
	const packOpts = stored =>
		stored
			? { compression: 'STORE' }
			: { compression: 'DEFLATE', compressionOptions: { level: 9 } };
	for (const name of names) {
		const entry = zip.files[name];
		if (name === 'mimetype') continue;
		if (entry.dir) {
			out.folder(name);
			continue;
		}
		if (dropped.has(name) || pruned.has(name) || renamedSources.has(name)) continue;
		if (docs.has(name)) {
			out.file(name, docs.get(name).serialize(), packOpts(false));
			continue;
		}
		if (opfTexts.has(name)) {
			out.file(name, opfTexts.get(name), packOpts(false));
			continue;
		}
		if (cssTexts.has(name)) {
			out.file(name, cssTexts.get(name), packOpts(false));
			continue;
		}
		out.file(name, await entry.async('nodebuffer'), packOpts(IMAGE_FILE_RE.test(name)));
	}
	for (const [name, data] of convertedData) {
		out.file(name, data, packOpts(true));
	}

	await fs.promises.writeFile(file, await out.generateAsync({ type: 'nodebuffer' }));
}

async function optimizeEpubOutputs(job, kindle) {
	const ext = path.extname(job.options.output);
	const dir = path.dirname(job.options.output);
	const base = path.basename(job.options.output, ext);
	let files;
	if (job.options.individual) {
		const prefix = `${base}-`;
		files = fs
			.readdirSync(dir)
			.filter(f => f.startsWith(prefix) && f.endsWith(ext))
			.map(f => path.join(dir, f));
	} else {
		files = [job.options.output];
	}
	for (const file of files) {
		try {
			await optimizeEpub(file, kindle);
		} catch (err) {
			process.stderr.write(
				`Image processing failed for ${path.basename(file)}: ${err.message}\n`
			);
		}
	}
}

/*
 * Turn an article title into a file name: strip accents, drop quotes, and
 * replace every run of other characters (spaces included) with a single "-".
 * "Don’t Panic: A Guide" becomes "Dont-Panic-A-Guide".
 */
function slugifyTitle(raw) {
	return String(raw || '')
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/['’`]/g, '')
		.replace(/[^A-Za-z0-9]+/g, '-')
		.replace(/-{2,}/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80)
		.replace(/-+$/, '');
}

/* Append -2, -3, … when a file with that name is already in the directory. */
function uniqueName(dir, base, ext) {
	let name = `${base}${ext}`;
	let n = 2;
	while (fs.existsSync(path.join(dir, name))) {
		name = `${base}-${n}${ext}`;
		n += 1;
	}
	return name;
}

/*
 * percollate is told to write "<job-id>.<ext>" ("<job-id>-<slug>.<ext>" for
 * individual files). After it has run we know the article title(s), so rename
 * the output after the title and report the final name back to the server.
 */
function renameOutput(job, result) {
	const ext = path.extname(job.options.output);
	const dir = path.dirname(job.options.output);
	const jobBase = path.basename(job.options.output, ext);
	const items = result?.items || [];
	const fallback = [path.basename(job.options.output)];

	if (job.options.individual) {
		const prefix = `${jobBase}-`;
		const renamed = fs
			.readdirSync(dir)
			.filter(f => f.startsWith(prefix) && f.endsWith(ext))
			.map(f => {
				const base = path.basename(f, ext).slice(prefix.length);
				const target = uniqueName(dir, slugifyTitle(base) || jobBase, ext);
				fs.renameSync(path.join(dir, f), path.join(dir, target));
				return target;
			});
		return renamed.length ? renamed : fallback;
	}

	let base = slugifyTitle(job.options.filename || job.options.title || items[0]?.title);
	if (!base) {
		base = jobBase;
	} else if (items.length > 1 && !job.options.filename && !job.options.title) {
		base += `-and-${items.length - 1}-more`;
	}

	const source = path.join(dir, path.basename(job.options.output));
	if (fs.existsSync(source)) {
		const filename = uniqueName(dir, base, ext);
		fs.renameSync(source, path.join(dir, filename));
		return [filename];
	}
	return fallback;
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
	spec += chunk;
});
process.stdin.on('end', async () => {
	const tempDirs = [];
	try {
		const job = JSON.parse(spec);
		const fn = FORMATS[job.format];
		if (!fn) throw new Error(`Unknown format: ${job.format}`);

		// Medium friend links (?sk=…) unlock the story through Medium's own
		// JSON API. Build a local HTML copy from that response so percollate
		// sees the full article instead of the paywalled preview.
		const urls = [...job.urls];
		const preferredUrls = [];
		for (let i = 0; i < urls.length; i++) {
			if (!mediumPostId(urls[i])) continue;
			process.stderr.write(`Fetching Medium friend link: ${urls[i]}\n`);
			try {
				const fetched = await fetchMediumPost(urls[i], job.options);
				urls[i] = fetched.file;
				preferredUrls[i] = fetched.url;
				tempDirs.push(fetched.dir);
				process.stderr.write('Friend link unlocked via Medium API\n');
			} catch (err) {
				process.stderr.write(
					`Friend-link fetch failed (${err.message}); using direct fetch\n`
				);
			}
		}

		const runOptions = { ...job.options };
		// A custom file name doubles as the bundle title — otherwise multi-URL
		// EPUBs get percollate's default "Untitled" in their metadata.
		// (Single-URL jobs and --individual files keep their own article titles.)
		if (
			!runOptions.title &&
			job.options.filename &&
			job.urls.length > 1 &&
			!job.options.individual
		) {
			runOptions.title = job.options.filename;
		}
		delete runOptions.filename; // our own key, not a percollate option
		// percollate uses options.url[i] as the base URL when the input is a
		// local file, so relative images/links still resolve to the article.
		if (preferredUrls.some(Boolean)) runOptions.url = preferredUrls;

		const result = await fn(urls, runOptions);
		// EPUBs are always normalized (format mismatches, undecodable entries);
		// the Kindle option additionally resizes and grayscales for e-ink.
		if (job.format === 'epub') await optimizeEpubOutputs(job, job.options.kindle !== false);
		const filenames = renameOutput(job, result);
		await removeDirs(tempDirs);
		process.stderr.write(`Saved as: ${filenames.join(', ')}\n`);
		process.stdout.write(
			`\n${JSON.stringify({ ok: true, filename: filenames[0], filenames })}\n`
		);
		process.exit(0);
	} catch (err) {
		await removeDirs(tempDirs);
		const msg = String((err && err.stack) || err || 'Unknown error');
		process.stdout.write(`\n{"ok":false,"error":${JSON.stringify(msg)}}\n`);
		process.exit(1);
	}
});
