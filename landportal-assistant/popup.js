'use strict';

/**
 * landportal-assistant/popup.js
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
  autoStart: document.getElementById('autoStart'),
  autoExport: document.getElementById('autoExport'),
  summary: document.getElementById('summary'),
  dlDelete: document.getElementById('dlDelete'),
  dlWater: document.getElementById('dlWater'),
  dlKeep: document.getElementById('dlKeep'),
  dlUnresolved: document.getElementById('dlUnresolved'),
  cDelete: document.getElementById('cDelete'),
  cWater: document.getElementById('cWater'),
  cKeep: document.getElementById('cKeep'),
  cUnresolved: document.getElementById('cUnresolved'),
  unresolved: document.getElementById('unresolved'),
  nowApn: document.getElementById('nowApn'),
  nowState: document.getElementById('nowState'),
  resetBtn: document.getElementById('resetBtn')
};

let lastState = null;
let lastPrefs = { autoStart: false, autoExport: true };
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

function renderSummary(summary) {
  if (!summary || !summary.counts) {
    el.summary.hidden = true;
    el.summary.textContent = '';
    return;
  }

  const unresolvedDetail = summary.unresolvedReasons
    ? Object.entries(summary.unresolvedReasons)
        .map(([key, count]) => `${count} ${key}`)
        .join(', ')
    : '';

  el.summary.hidden = false;
  el.summary.textContent = [
    summary.text || 'Run complete',
    `KEEP               ${summary.counts.KEEP || 0}`,
    `DELETE             ${summary.counts.DELETE || 0}`,
    `COMMERCIAL_REVIEW  ${summary.counts.COMMERCIAL_REVIEW || 0}`,
    `WATER_REVIEW       ${summary.counts.WATER_REVIEW || 0}`,
    `STRUCTURE_REVIEW   ${summary.counts.STRUCTURE_REVIEW || 0}`,
    `structure_sqft_blank ${summary.counts.structure_sqft_blank || 0}`,
    `unresolved         ${summary.counts.unresolved || 0}${unresolvedDetail ? ` (${unresolvedDetail})` : ''}`,
    `average            ${Number(summary.averageSeconds || 0).toFixed(1)}s/row`
  ].join('\n');
}

function render(state, conn) {
  lastState = state;
  renderExports(state);
  renderSummary(state.meta.summary);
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

async function refreshPrefs() {
  const res = await send('GET_PREFS');
  if (!res.ok) return;
  lastPrefs = res.prefs || lastPrefs;
  el.autoStart.checked = Boolean(lastPrefs.autoStart);
  el.autoExport.checked = lastPrefs.autoExport !== false;
}

async function updatePrefs(patch) {
  const res = await send('SET_PREFS', { ...lastPrefs, ...patch });
  if (!res.ok) {
    setStatus(res.error, 'error', 'error');
    el.autoStart.checked = Boolean(lastPrefs.autoStart);
    el.autoExport.checked = lastPrefs.autoExport !== false;
    return;
  }
  lastPrefs = res.prefs || lastPrefs;
  el.autoStart.checked = Boolean(lastPrefs.autoStart);
  el.autoExport.checked = lastPrefs.autoExport !== false;
}

/* --------------------------------------------------------------- CSV import */

function parseFile(file) {
  return new Promise((resolve, reject) => {
    window.Papa.parse(file, {
      header: false,
      skipEmptyLines: false,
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

  const parsedRows = Array.isArray(results.data) ? results.data : [];
  const headerIndex = window.LPCsvImport.findHeaderRow(parsedRows);

  if (headerIndex === -1) {
    setStatus('No APN header row found. Make sure the CSV includes an "APN" column.', 'error', 'error');
    el.mapping.hidden = false;
    el.mapping.textContent = `Rows checked: ${parsedRows.length}`;
    return;
  }

  const headers = window.LPCsvImport.headersFromRow(parsedRows[headerIndex]);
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

  const dataRows = window.LPCsvImport.dataRowsAfterHeader(parsedRows, headerIndex);
  const blankRowCount = parsedRows
    .slice(headerIndex + 1)
    .filter((row) => window.LPCsvImport.isEmptyRow(row))
    .length;
  const colIndexes = {
    apn: cols.apn ? headers.indexOf(cols.apn) : -1,
    owner: cols.owner ? headers.indexOf(cols.owner) : -1,
    address: cols.address ? headers.indexOf(cols.address) : -1
  };

  const rows = dataRows.map((r) => ({
    apn: window.LPCsvImport.cellAt(r, colIndexes.apn),
    owner: window.LPCsvImport.cellAt(r, colIndexes.owner),
    address: window.LPCsvImport.cellAt(r, colIndexes.address)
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
    blankRowCount ? `Blank    -> ${blankRowCount} empty row(s) skipped` : null,
    res.skippedBlankApn ? `Skipped  → ${res.skippedBlankApn} row(s) with a blank APN` : null,
    dupes ? `Note     → ${dupes} duplicate APN(s) kept in place` : null,
    results.errors && results.errors.length
      ? `Parser   → ${results.errors.length} malformed row(s)` : null
  ].filter(Boolean).join('\n');

  render(res.state);
  if (res.halted) {
    setStatus(`Stopped: ${res.reason}`, 'error', 'error');
  } else if (res.autoStarted) {
    setStatus('Auto-started.', 'running');
  }
}

/* ---------------------------------------------------------------- exports */

const EXPORT_BUTTONS = [
  { btn: 'dlDelete', pill: 'cDelete', key: 'delete', file: 'delete.csv', statuses: ['DELETE'] },
  { btn: 'dlWater', pill: 'cWater', key: 'water', file: 'water_review.csv', statuses: ['WATER_REVIEW'] },
  { btn: 'dlKeep', pill: 'cKeep', key: 'keep', file: 'keep.csv', statuses: ['KEEP'] },
  { btn: 'dlUnresolved', pill: 'cUnresolved', key: 'unresolved', file: 'unresolved.csv',
    statuses: [
      'pending', 'search_failed', 'no_results', 'nav_failed',
      'multiple_results', 'REVIEW_NO_FLOOD_DATA', 'BUILDABILITY_REVIEW',
      'STRUCTURE_REVIEW', 'COMMERCIAL_REVIEW'
    ] }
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
      `${counts.unresolved} row(s) are in unresolved.csv: pending / search_failed / ` +
      `no_results / nav_failed / multiple_results / REVIEW_NO_FLOOD_DATA / ` +
      `BUILDABILITY_REVIEW / STRUCTURE_REVIEW / COMMERCIAL_REVIEW.`;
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
  const rows = typeof lpExportRowsForCategory === 'function'
    ? lpExportRowsForCategory(res.state.properties, cfg, stamp)
    : lpExportRows(res.state.properties, cfg.statuses, stamp);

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
el.autoStart.addEventListener('change', () => updatePrefs({ autoStart: el.autoStart.checked }));
el.autoExport.addEventListener('change', () => updatePrefs({ autoExport: el.autoExport.checked }));

async function runCommand(type) {
  const res = await send(type);
  if (!res.ok) {
    setStatus(res.error, 'error', 'error');
    if (res.connection) renderConnection(res.connection);
    return;
  }
  render(res.state);
  if (res.halted) {
    setStatus(`Stopped: ${res.reason}`, 'error', 'error');
    return;
  }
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
  } else if (type === 'STRUCTURE_VERDICT') {
    const p = msg.payload;
    el.nowState.textContent = p.status;
    setStatus(`${p.apn} -> ${p.status} (${p.reason})`,
      p.status === 'DELETE' ? 'error' : 'paused');
  } else if (type === 'STEP_RETRY') {
    el.nowState.textContent = `Retry ${msg.payload.attempt}/${msg.payload.of}`;
  } else if (type === 'STEP_DONE') {
    const p = msg.payload;
    el.processed.textContent = String(p.processed);
    el.remaining.textContent = String(Math.max(0, p.total - p.processed));
    el.nowState.textContent = p.status;
    const decided = ['loaded', 'KEEP', 'DELETE', 'COMMERCIAL_REVIEW', 'WATER_REVIEW',
      'BUILDABILITY_REVIEW', 'STRUCTURE_REVIEW', 'REVIEW_NO_FLOOD_DATA'];
    if (!decided.includes(p.status)) {
      setStatus(`${p.apn}: ${p.reason} — skipped, continuing.`, 'running');
    }
  } else if (type === 'RUN_FINISHED') {
    el.nowState.textContent = 'done';
    if (msg.payload && msg.payload.summary) renderSummary(msg.payload.summary);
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
refreshPrefs();
