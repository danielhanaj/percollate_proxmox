/*
 * fetch wrapper installed for percollate: _percollate_setup_package replaces
 * percollate's `import fetch from 'node-fetch'` with this module (one line).
 *
 * Why: percollate talks to image CDNs like a plain HTTP client — its own
 * "percollate/<version>" UA and Accept * / * get blocked or side-tracked by
 * Cloudflare-fronted hosts (miro.medium.com & co.), which answer with WebP
 * variants under ".jpeg" URLs or even HTML challenge pages stored as images.
 *
 * This wrapper:
 *   - sends a browser User-Agent (percollate's default UA is replaced; an
 *     explicit PERCOLLATE_USER_AGENT env override wins);
 *   - adds a browser-style Accept header for image URLs;
 *   - retries image URLs answered with text/html through Chromium, whose
 *     TLS fingerprint and header set pass CDN bot checks.
 * Whatever still fails to decode as an image is dropped by the EPUB builder.
 */
import fetch from 'node-fetch';
import { Headers, Response } from 'node-fetch';

const BROWSER_UA =
	process.env.PERCOLLATE_USER_AGENT ||
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const IMAGE_URL_RE = /\.(?:jpe?g|png|gif|webp|avif|bmp|tiff?|svg)(?:[?#].*)?$/i;
const IMAGE_ACCEPT = 'image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8';

/* First-bytes magic sniffing for image buffers. */
function sniffImageMime(buf) {
	const head = buf.toString('latin1', 0, 64);
	if (head.startsWith('\xFF\xD8\xFF')) return 'image/jpeg';
	if (head.startsWith('\x89PNG\r\n\x1A\n')) return 'image/png';
	if (/^GIF8[79]a/.test(head)) return 'image/gif';
	if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
	if (head.slice(4, 8) === 'ftyp') return 'image/avif'; // AVIF/HEIC family container
	if (head.startsWith('BM')) return 'image/bmp';
	if (/^(?:II\x2A\x00|MM\x00\x2A)/.test(head)) return 'image/tiff';
	if (/^\s*(?:<\?xml[^>]*>\s*)?<svg/i.test(head)) return 'image/svg+xml';
	return null;
}

let browser = null;
async function browserInstance() {
	if (!browser) {
		const { default: puppeteer } = await import('puppeteer');
		const args = ['--disable-dev-shm-usage'];
		if (process.env.NO_SANDBOX === '1') {
			args.push('--no-sandbox', '--disable-setuid-sandbox');
		}
		browser = await puppeteer.launch({
			headless: true,
			executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
			args
		});
		// workers exit right after a job; don't orphan Chromium
		process.on('exit', () => browser && browser.process()?.kill());
	}
	return browser;
}

export default async function percollateFetch(input, init = {}) {
	const url = typeof input === 'string' ? input : input.url;
	const isImage = IMAGE_URL_RE.test(url || '');
	const headers = new Headers(init.headers || undefined);
	const ua = headers.get('user-agent') || '';
	if (!ua || /^percollate\//i.test(ua)) headers.set('user-agent', BROWSER_UA);
	if (isImage && !headers.has('accept')) headers.set('accept', IMAGE_ACCEPT);
	const response = await fetch(url, { ...init, headers });
	if (!isImage) return response;
	const type = (response.headers.get('content-type') || '').toLowerCase();
	if (type.startsWith('image/') || (response.ok && !type.startsWith('text/'))) {
		return response;
	}
	// Blocked image fetch (e.g. Cloudflare challenge page): retry in Chromium.
	process.stderr.write(
		`Image fetch blocked (HTTP ${response.status}, ${type || 'no content-type'}), retrying in Chromium: ${url}\n`
	);
	try {
		const page = await (await browserInstance()).newPage();
		try {
			const r = await page.goto(url, {
				waitUntil: 'domcontentloaded',
				timeout: 60_000
			});
			const body = r ? Buffer.from(await r.buffer()) : null;
			const mime = body && sniffImageMime(body);
			if (mime) {
				process.stderr.write('Chromium retry succeeded\n');
				return new Response(body, {
					status: 200,
					headers: { 'content-type': mime }
				});
			}
		} finally {
			await page.close();
		}
	} catch (err) {
		process.stderr.write(`Chromium retry failed (${err.message}): ${url}\n`);
	}
	return response;
}

