'use strict';

/**
 * LandPortal Assistant — popup controller.
 *
 * Parses the CSV here (the file input lives in this document), normalises rows
 * to { apn, owner, address }, then hands them to background.js. This file never
 * touches chrome.storage directly.
 */

const el = {
  connDot: document.getElementById('connDot'),
  connLabel: document.getElementById('connLabel'),
  connHost: document.getElementById('connHost'),
  recheckBtn: document.getElementById('recheckBtn'),
  uploadBtn: document.getElementById('uploadBtn'),
  fileInput: document.getElementById('fileInput'),
  fileName: document.getElementById('fileName'),
  mapping: document.getElementById('mapping'),
  total: document.getElementById('total'),
  processed: document.getElementById('processed'),
  remaining: document.getElementById('remaining'),
  statusDot: document.getElementById('statusDot'),
  statusText: document.getElementById('statusText'),
  startBtn: document.getElementById('startBtn'),
  pauseBtn: document.getElementById('pauseBtn'),
  resumeBtn: document.getElementById('resumeBtn'),
  dlDelete: document.getElementById('dlDelete'),
  dlCommercial: document.getElementById('dlCommercial'),
  dlKeep: document.getElementById('dlKeep'),
  cDelete: document.getElementById('cDelete'),
  cCommercial: document.getElementById('cCommercial'),
  cKeep: document.getElementById('cKeep'),
  unresolved: document.getElementById('unresolved'),
  nowApn: document.getElementById('nowApn'),
  nowState: document.getElementById('nowState'),
  resetBtn: document.getElementById('resetBtn')
};

let lastState = null;
let lastConnection = { connected: false, dot: 'idle', label: 'Checking…', host: '' };

/* ---------------------------------------------------------------- header map
 * Exports label these columns inconsistently, so match a list of known aliases
 * rather than one hardcoded name. The chosen columns are printed in the popup
 * so a wrong match is visible immediately instead of silent.
 */
const ALIASES = {
  apn: ['apn', 'parcel number', 'parcel no', 'parcel id', 'parcelid', 'strap',
        'strap number', 'account number', 'parcel', 'assessors parcel number'],
  owner: ['owner names', 'owner name s', 'owner name', 'owner 1 full name',
          'mail names', 'owner full name', 'owner'],
  address: ['property address', 'parcel full address', 'site address',
            'situs address', 'parcel address', 'property full address', 'address']
};

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function pickColumn(headers, aliases) {
  const normed = headers.map((h) => ({ raw: h, key: norm(h) }));
  for (const alias of aliases) {
    const hit = normed.find((h) => h.key === alias);
    if (hit) return hit.raw;
  }
  for (const alias of aliases) {
    const hit = normed.find((h) => h.key.includes(alias));
    if (hit) return hit.raw;
  }
  return null;
}

/* ------------------------------------------------------------------ helpers */

function send(type, payload) {
  return chrome.runtime.sendMessage({ type, payload }).catch((err) => ({
    ok: false,
    error: String((err && err.message) || err)
  }));
}

function setStatus(text, state, tone) {
  el.statusText.textContent = text;
  el.statusDot.dataset.state = state || 'idle';
  if (tone) el.statusText.dataset.tone = tone;
  else delete el.statusText.dataset.tone;
}

function renderConnection(conn) {
  lastConnection = conn || lastConnection;
  el.connDot.dataset.state = lastConnection.dot || 'idle';
  el.connLabel.textContent = lastConnection.label || '—';
  el.connHost.textContent = lastConnection.host || '';
  applyButtonState();
}

function applyButtonState() {
  if (!lastState) return;
  const { total, processed, isRunning, isPaused } = lastState.meta;
  const loaded = lastState.properties.length > 0;
  const connected = Boolean(lastConnection.connected);

  el.total.textContent = String(total);
  el.processed.textContent = String(processed);
  el.remaining.textContent = String(Math.max(0, total - processed));

  // Start additionally requires a live LandPortal tab; pause/resume do not,
  // so a run can always be halted even if the tab has wandered off-site.
  el.startBtn.disabled = !loaded || isRunning || !connected;
  el.pauseBtn.disabled = !loaded || !isRunning || isPaused;
  el.resumeBtn.disabled = !loaded || !isRunning || !isPaused;
}

function render(state, conn) {
  lastState = state;
  renderExports(state);
  if (conn) lastConnection = conn;
  applyButtonState();

  const { total, processed, currentIndex, isRunning, isPaused } = state.meta;
  const loaded = state.properties.length > 0;

  if (!loaded) {
    setStatus('Load a CSV to begin.', 'idle');
  } else if (isPaused) {
    setStatus(`Paused at row ${currentIndex + 1} of ${total}.`, 'paused');
  } else if (isRunning) {
    setStatus(`Running — ${total - processed} remaining.`, 'running');
  } else if (!lastConnection.connected) {
    setStatus(`${total} properties ready. Open a LandPortal tab to start.`, 'ready');
  } else {
    setStatus(`${total} properties ready.`, 'ready');
  }
}

async function refresh() {
  const res = await send('GET_STATE');
  if (res.ok) {
    renderConnection(res.connection);
    render(res.state, res.connection);
  } else {
    setStatus(res.error, 'error', 'error');
  }
}

async function refreshConnection() {
  const res = await send('CONNECTION_STATUS');
  if (res.ok) renderConnection(res.connection);
}

/* --------------------------------------------------------------- CSV import */

function parseFile(file) {
  return new Promise((resolve, reject) => {
    window.Papa.parse(file, {
      header: true,
      skipEmptyLines: 'greedy',
      transformHeader: (h) => String(h || '').trim(),
      complete: resolve,
      error: reject
    });
  });
}

async function handleFile(file) {
  if (!file) return;

  if (!/\.csv$/i.test(file.name)) {
    setStatus('That file is not a .csv. Export as CSV and try again.', 'error', 'error');
    return;
  }

  if (typeof window.Papa === 'undefined') {
    setStatus('PapaParse is missing from vendor/. See vendor/README.md.', 'error', 'error');
    return;
  }

  setStatus('Reading file…', 'ready');
  el.mapping.hidden = true;

  let results;
  try {
    results = await parseFile(file);
  } catch (err) {
    setStatus(`Could not read that file: ${(err && err.message) || err}`, 'error', 'error');
    return;
  }

  const headers = (results.meta && results.meta.fields) || [];
  const cols = {
    apn: pickColumn(headers, ALIASES.apn),
    owner: pickColumn(headers, ALIASES.owner),
    address: pickColumn(headers, ALIASES.address)
  };

  if (!cols.apn) {
    setStatus('No APN column found. Rename the parcel-number column to "APN".', 'error', 'error');
    el.mapping.hidden = false;
    el.mapping.textContent =
      `Columns seen: ${headers.slice(0, 12).join(', ')}${headers.length > 12 ? '…' : ''}`;
    return;
  }

  const rows = results.data.map((r) => ({
    apn: cols.apn ? r[cols.apn] : '',
    owner: cols.owner ? r[cols.owner] : '',
    address: cols.address ? r[cols.address] : ''
  }));

  const res = await send('LOAD_CSV', { rows });
  if (!res.ok) {
    setStatus(res.error, 'error', 'error');
    return;
  }

  el.fileName.textContent = file.name;
  el.fileName.dataset.empty = 'false';

  const uniqueApns = new Set(res.state.properties.map((p) => p.apn)).size;
  const dupes = res.imported - uniqueApns;

  el.mapping.hidden = false;
  el.mapping.textContent = [
    `APN      → ${cols.apn}`,
    `Owner    → ${cols.owner || '(not found — left blank)'}`,
    `Address  → ${cols.address || '(not found — left blank)'}`,
    res.skippedBlankApn ? `Skipped  → ${res.skippedBlankApn} row(s) with a blank APN` : null,
    dupes ? `Note     → ${dupes} duplicate APN(s) kept in place` : null,
    results.errors && results.errors.length
      ? `Parser   → ${results.errors.length} malformed row(s)` : null
  ].filter(Boolean).join('\n');

  render(res.state);
}

/* ---------------------------------------------------------------- exports */

const EXPORT_BUTTONS = [
  { btn: 'dlDelete', pill: 'cDelete', key: 'delete', file: 'delete.csv', statuses: ['DELETE'] },
  { btn: 'dlCommercial', pill: 'cCommercial', key: 'commercial', file: 'commercial_review.csv', statuses: ['COMMERCIAL_REVIEW'] },
  { btn: 'dlKeep', pill: 'cKeep', key: 'keep', file: 'keep.csv', statuses: ['KEEP'] }
];

function renderExports(state) {
  const counts = lpExportCounts(state.properties);
  const sheetJsReady = typeof window.XLSX !== 'undefined';

  for (const cfg of EXPORT_BUTTONS) {
    el[cfg.pill].textContent = String(counts[cfg.key]);
    el[cfg.btn].disabled = counts[cfg.key] === 0 || !sheetJsReady;
  }

  // Rows in none of the three files are reported, never silently dropped.
  if (counts.unresolved > 0) {
    el.unresolved.hidden = false;
    el.unresolved.textContent =
      `${counts.unresolved} row(s) are in no export yet — still pending, or ` +
      `search_failed / no_results / nav_failed / multiple_results / REVIEW_NO_FLOOD_DATA.`;
  } else {
    el.unresolved.hidden = true;
  }

  if (!sheetJsReady && state.properties.length > 0) {
    el.unresolved.hidden = false;
    el.unresolved.textContent = 'SheetJS is missing from vendor/. See vendor/README.md.';
  }
}

function downloadCsv(fileName, rows) {
  // SheetJS does the serialising: quoting, embedded commas, newlines, BOM-free
  // output that Excel and every mail vendor accept.
  const sheet = window.XLSX.utils.json_to_sheet(rows, { header: LP_EXPORT_COLUMNS });
  const csv = window.XLSX.utils.sheet_to_csv(sheet);

  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function handleExport(cfg) {
  if (typeof window.XLSX === 'undefined') {
    setStatus('SheetJS is missing from vendor/. See vendor/README.md.', 'error', 'error');
    return;
  }

  const res = await send('GET_STATE');
  if (!res.ok) return setStatus(res.error, 'error', 'error');

  const stamp = new Date().toISOString();
  const rows = lpExportRows(res.state.properties, cfg.statuses, stamp);

  if (rows.length === 0) {
    setStatus(`Nothing to export for ${cfg.file}.`, 'ready');
    return;
  }

  downloadCsv(cfg.file, rows);
  setStatus(`Exported ${rows.length} row(s) to ${cfg.file}.`, 'ready');
}

for (const cfg of EXPORT_BUTTONS) {
  el[cfg.btn].addEventListener('click', () => handleExport(cfg));
}

/* ------------------------------------------------------------------- events */

el.uploadBtn.addEventListener('click', () => el.fileInput.click());

el.fileInput.addEventListener('change', (e) => {
  handleFile(e.target.files && e.target.files[0]);
  e.target.value = '';
});

el.recheckBtn.addEventListener('click', refreshConnection);

async function runCommand(type) {
  const res = await send(type);
  if (!res.ok) {
    setStatus(res.error, 'error', 'error');
    if (res.connection) renderConnection(res.connection);
    return;
  }
  render(res.state);
  if (type === 'START') {
    setStatus('Started.', 'running');
  }
}

el.startBtn.addEventListener('click', () => runCommand('START'));
el.pauseBtn.addEventListener('click', () => runCommand('PAUSE'));
el.resumeBtn.addEventListener('click', () => runCommand('RESUME'));

el.resetBtn.addEventListener('click', async () => {
  const res = await send('RESET');
  if (!res.ok) return setStatus(res.error, 'error', 'error');
  el.fileName.textContent = 'No file loaded';
  el.fileName.dataset.empty = 'true';
  el.mapping.hidden = true;
  render(res.state);
});

/* Live progress. background.js broadcasts each step; the popup is often
   closed, so these are best-effort updates on top of the poll below. */
chrome.runtime.onMessage.addListener((msg) => {
  const type = msg && msg.type;
  if (!type) return;

  if (type === 'STEP_STARTED') {
    el.nowApn.textContent = msg.payload.apn;
    el.nowState.textContent = 'Searching…';
    setStatus(`Searching ${msg.payload.apn} — row ${msg.payload.index + 1}…`, 'running');
  } else if (type === 'PROPERTY_LOADED') {
    el.nowApn.textContent = msg.payload.apn;
    el.nowState.textContent = 'Ready for Inspection';
    setStatus(`Property Loaded — ${msg.payload.apn}`, 'running');
  } else if (type === 'FLOOD_VERDICT') {
    const p = msg.payload;
    el.nowState.textContent = p.verdict;
    setStatus(`${p.apn} → ${p.verdict} (${p.reason})`,
      p.verdict === 'DELETE' ? 'error' : 'running');
  } else if (type === 'COMMERCIAL_VERDICT') {
    const p = msg.payload;
    el.nowState.textContent = p.status;
    setStatus(`${p.apn} → ${p.status} (${p.reason})`, 'paused');
  } else if (type === 'STEP_RETRY') {
    el.nowState.textContent = `Retry ${msg.payload.attempt}/${msg.payload.of}`;
  } else if (type === 'STEP_DONE') {
    const p = msg.payload;
    el.processed.textContent = String(p.processed);
    el.remaining.textContent = String(Math.max(0, p.total - p.processed));
    el.nowState.textContent = p.status;
    const decided = ['loaded', 'KEEP', 'DELETE', 'COMMERCIAL_REVIEW'];
    if (!decided.includes(p.status)) {
      setStatus(`${p.apn}: ${p.reason} — skipped, continuing.`, 'running');
    }
  } else if (type === 'RUN_FINISHED') {
    el.nowState.textContent = 'done';
    refresh();
    setStatus(`Finished — ${msg.payload.processed} of ${msg.payload.total} processed.`, 'ready');
  } else if (type === 'RUN_HALTED') {
    refresh();
    setStatus(`Stopped: ${msg.payload.reason}`, 'error', 'error');
  }
});

/* Re-check while the popup is open, so navigating the page underneath is
   reflected without a manual click. Cleared when the popup closes. */
const pollId = setInterval(refresh, 2500);
window.addEventListener('unload', () => clearInterval(pollId));

if (typeof window.Papa === 'undefined') {
  setStatus('PapaParse is missing from vendor/. See vendor/README.md.', 'error', 'error');
}

refresh();