const $ = id => document.getElementById(id);
const form = $('form');
const jobBox = $('job');
const downloads = $('downloads');
let pollTimer = null;

const formatSelect = $('format');
const kindleInput = $('opt_kindle');
const kindleLabel = kindleInput.closest('label');

/* The e-ink image pass only runs for EPUB output. */
function syncKindleOption() {
	const isEpub = formatSelect.value === 'epub';
	kindleInput.disabled = !isEpub;
	kindleLabel.classList.toggle('disabled', !isEpub);
	kindleLabel.title = isEpub
		? 'Resize and grayscale EPUB images for Kindle/e-ink screens'
		: 'Only applies to EPUB output';
}

formatSelect.addEventListener('change', syncKindleOption);
syncKindleOption();

/* A custom file name only applies to a single (merged) output file. */
const individualInput = $('opt_individual');
const filenameInput = $('filename');
individualInput.addEventListener('change', () => {
	filenameInput.disabled = individualInput.checked;
});

function setStatus(msg, isError = false) {
	const el = $('status');
	el.textContent = msg || '';
	el.classList.toggle('error', isError);
}

function parseUrls(text) {
	const seen = new Set();
	const out = [];
	for (const raw of text.split(/[\s,;]+/)) {
		const t = raw.trim();
		if (!t || seen.has(t)) continue;
		let u;
		try {
			u = new URL(t.startsWith('//') ? 'https:' + t : t);
		} catch {
			continue;
		}
		if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
		seen.add(t);
		out.push(u.href);
	}
	return out;
}

function headers() {
	const h = { 'Content-Type': 'application/json' };
	const token = $('token').value.trim();
	if (token) h['Authorization'] = 'Bearer ' + token;
	return h;
}

async function api(path, method, body) {
	const res = await fetch(path, {
		method,
		headers: headers(),
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
	return data;
}

function stateLabel(state) {
	return state === 'processing'
		? 'working'
		: state === 'done'
		? 'done'
		: state;
}

function renderJob(job) {
	$('jobTitle').textContent = `${stateLabel(job.state)} · ${job.format.toUpperCase()} · ${job.urls.length} URL(s)`;
	$('jobState').textContent = job.state === 'done' ? 'done' : job.state === 'error' ? 'error' : 'working';
	$('jobState').className = 'chip ' + job.state;
	$('log').textContent = job.logs.slice(-200).join('\n');
	if (job.state === 'done' && job.output) {
		downloads.innerHTML = '';
		const files = job.output.files || [job.output];
		for (const f of files) {
			const a = document.createElement('a');
			a.className = 'btn';
			a.href = f.url;
			a.download = f.filename;
			a.textContent = `Download ${f.filename} (${fmtBytes(f.bytes)})`;
			downloads.appendChild(a);
		}
		downloads.classList.remove('hidden');
		setStatus(`Finished in ${fmtSec(job.finishedAt - job.startedAt)}`);
		clearInterval(pollTimer);
	} else if (job.state === 'error') {
		downloads.classList.add('hidden');
		setStatus(job.error || 'Conversion failed', true);
		clearInterval(pollTimer);
	}
	jobBox.classList.remove('hidden');
	jobBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function fmtBytes(n) {
	if (n < 1024) return n + ' B';
	if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
	return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function fmtSec(ms) {
	const s = Math.round(ms / 1000);
	if (s < 60) return s + 's';
	return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
}

function poll(id) {
	pollTimer = setInterval(async () => {
		try {
			const { job } = await api(`/api/jobs/${id}`);
			renderJob(job);
		} catch (err) {
			clearInterval(pollTimer);
			setStatus(err.message, true);
		}
	}, 1300);
}

form.addEventListener('submit', async ev => {
	ev.preventDefault();
	const urls = parseUrls($('urls').value);
	if (!urls.length) {
		setStatus('Add at least one valid URL', true);
		return;
	}
	const options = {
		title: $('title').value.trim() || undefined,
		author: $('author').value.trim() || undefined,
		filename: $('filename').value.trim() || undefined,
		individual: $('opt_individual').checked,
		inline: $('opt_inline').checked,
		kindle: kindleInput.checked,
		toc: $('opt_toc').checked || undefined,
		hyphenate: $('opt_hyphenate').checked || undefined,
		amp: $('opt_amp').checked,
		css: $('css').value.trim() || undefined
	};
	clearInterval(pollTimer);
	setStatus('Submitting…');
	jobBox.classList.add('hidden');
	$('log').textContent = '';
	downloads.classList.add('hidden');
	downloads.innerHTML = '';
	try {
		const { job } = await api('/api/convert', 'POST', {
			format: $('format').value,
			urls,
			options
		});
		renderJob(job);
		poll(job.id);
	} catch (err) {
		setStatus(err.message, true);
	}
});
