/**
 * tools/apply-pinned-tab-patch.js
 *
 * Applies the pinned-tab fix to background.js.
 *
 *   node tools/apply-pinned-tab-patch.js          preview only, writes nothing
 *   node tools/apply-pinned-tab-patch.js --write   back up, patch, syntax-check
 *
 * WHAT IT FIXES
 * runLoop() re-checks the connection every row with
 * chrome.tabs.query({active:true, currentWindow:true}). "Current window"
 * follows focus, so opening DevTools or switching windows makes a running job
 * think LandPortal vanished, and it pauses itself mid-list.
 *
 * After this patch the run pins one tab at Start and only stops when THAT tab
 * closes or leaves LandPortal.
 *
 * HOW IT STAYS SAFE
 * Every edit is located by surrounding code, not by line number, and each
 * anchor must be found exactly once inside the expected function. If any
 * anchor is missing, ambiguous, or already patched, nothing is written and it
 * tells you which one. background.js is copied to background.js.bak first, and
 * restored automatically if the result fails `node --check`.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FILE = path.join(__dirname, '..', 'background.js');
const BACKUP = FILE + '.bak';
const WRITE = process.argv.includes('--write');

const HELPERS = `/**
 * Pin the run to one tab, and report on that tab in the same shape
 * getConnection() uses, so existing callers need no changes.
 *
 * The loop must NOT use chrome.tabs.query({active:true, currentWindow:true}) —
 * "current window" follows focus, so opening DevTools or alt-tabbing would
 * make a running job believe LandPortal had vanished and pause itself.
 */
async function getRunConnection(meta) {
  const tabId = Number(meta && meta.runTabId) || 0;

  if (!tabId) {
    return { connected: false, dot: 'idle', tabId: null,
      label: 'No tab was pinned when this run started', host: '' };
  }

  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch (_) { tab = null; }

  if (!tab) {
    return { connected: false, dot: 'error', tabId: null,
      label: 'The LandPortal tab was closed', host: '' };
  }

  const url = tab.url || tab.pendingUrl || '';
  if (!isLandPortalUrl(url)) {
    return { connected: false, dot: 'idle', tabId,
      label: 'That tab navigated away from LandPortal', host: hostOf(url) };
  }

  if (!(await ensureContent(tabId))) {
    return { connected: false, dot: 'error', tabId,
      label: 'The page script stopped responding', host: hostOf(url) };
  }

  return { connected: true, dot: 'ready', tabId, label: 'Connected', host: hostOf(url) };
}

`;

/* ------------------------------------------------------------------ engine */

const src = fs.readFileSync(FILE, 'utf8');
const eol = src.includes('\r\n') ? '\r\n' : '\n';
let lines = src.split(/\r?\n/);

const problems = [];
const applied = [];

/** Strip line comments and quoted text so brace counting isn't fooled. */
function stripNoise(line) {
  return String(line)
    .replace(/\\./g, '')
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, '""')
    .replace(/\/\/.*$/, '');
}

/** Index of the line declaring a function, or -1. */
function findFunction(name, optional) {
  const re = new RegExp(`^\\s*(async\\s+)?function\\s+${name}\\s*\\(`);
  const hits = lines.reduce((acc, l, i) => (re.test(l) ? acc.concat(i) : acc), []);
  if (hits.length !== 1) {
    // An optional function that simply isn't there is not a failure.
    if (!(optional && hits.length === 0)) {
      problems.push(`${name}(): expected exactly 1 declaration, found ${hits.length}`);
    }
    return -1;
  }
  return hits[0];
}

/**
 * [firstLine, lastLine] of a function body, found by matching braces.
 * A fixed line span would run past the end of the function and match code in
 * the next one — which is exactly how the first draft of this patcher broke.
 */
function functionRange(name, optional) {
  const start = findFunction(name, optional);
  if (start < 0) return null;

  let depth = 0;
  let opened = false;

  for (let i = start; i < lines.length; i += 1) {
    for (const ch of stripNoise(lines[i])) {
      if (ch === '{') { depth += 1; opened = true; }
      else if (ch === '}') { depth -= 1; }
    }
    if (opened && depth === 0) return [start, i];
  }

  problems.push(`${name}(): could not find the closing brace`);
  return null;
}

/** Line indices matching `needle` inside a [start, end] range. */
function findIn(range, needle) {
  const out = [];
  if (!range) return out;
  for (let i = range[0]; i <= range[1]; i += 1) {
    if (lines[i].includes(needle)) out.push(i);
  }
  return out;
}

function edit(label, fn) {
  const before = lines.length;
  try {
    const note = fn();
    if (note) applied.push(`${label} — ${note} (${lines.length - before >= 0 ? '+' : ''}${lines.length - before} lines)`);
  } catch (err) {
    problems.push(`${label}: ${err.message}`);
  }
}

function indentOf(line) {
  const m = line.match(/^\s*/);
  return m ? m[0] : '';
}

/* ------------------------------------------------------------------ edits */

// Applied bottom-up so earlier edits don't shift later anchors.

edit('autoStartIfReady routes through handleRunCommand', () => {
  const fn = functionRange('autoStartIfReady', true);
  if (!fn) return 'not present, skipped';

  // If it delegates, pinning inside handleRunCommand already covers it.
  if (findIn(fn, 'handleRunCommand(').length) return 'delegates, no change needed';

  problems.push(
    'autoStartIfReady() starts runs but does not call handleRunCommand(). '
    + 'It needs its own pinning line — send me that function.');
  return null;
});

edit('handleRunCommand pins the tab', () => {
  const fn = functionRange('handleRunCommand');
  if (!fn) return null;

  if (findIn(fn, 'runTabId').length) return 'already pinned, skipped';

  const hits = findIn(fn, 'await getConnection()');
  if (hits.length === 0) throw new Error('no getConnection() call found');
  if (hits.length > 4) throw new Error(`${hits.length} getConnection() calls — too many, patch by hand`);

  // Several branches (START, RESUME, retry) each do their own check. Pin after
  // every one; writing the same tab id twice is harmless. Bottom-up so the
  // earlier indices stay valid.
  for (const at of hits.slice().reverse()) {
    const pad = indentOf(lines[at]);
    lines.splice(at + 1, 0,
      `${pad}if (conn.connected) state.meta.runTabId = conn.tabId; // pin for the whole run`);
  }

  return `runTabId captured at ${hits.length} entry point${hits.length === 1 ? '' : 's'}`;
});

edit('runLoop uses the pinned tab', () => {
  const fn = functionRange('runLoop');
  if (!fn) return null;

  if (findIn(fn, 'getRunConnection(').length) return 'already patched, skipped';

  const hits = findIn(fn, 'await getConnection()');
  if (hits.length !== 1) throw new Error(`expected 1 getConnection() call, found ${hits.length}`);

  const at = hits[0];
  lines[at] = lines[at].replace('await getConnection()', 'await getRunConnection(meta)');
  return 'per-row focus check removed';
});

edit('getRunConnection helper added', () => {
  if (lines.some((l) => l.includes('async function getRunConnection'))) {
    return 'already present, skipped';
  }
  const fn = findFunction('getConnection');
  if (fn < 0) return null;
  lines.splice(fn, 0, ...HELPERS.split('\n'));
  return 'inserted above getConnection()';
});

edit('meta normalisation backfills runTabId', () => {
  // Located by the normalisation idiom, not by which function holds it —
  // readState() may delegate to a helper like normalizeMeta().
  if (lines.some((l) => /runTabId:\s*num\(/.test(l))) return 'already present, skipped';

  const hits = lines.reduce(
    (acc, l, i) => (/retryQueue:\s*Array\.isArray/.test(l) ? acc.concat(i) : acc), []);

  if (hits.length !== 1) {
    throw new Error(
      `expected 1 "retryQueue: Array.isArray(...)" line, found ${hits.length}`
      + ' — send me the function that normalises meta');
  }

  const at = hits[0];
  const pad = indentOf(lines[at]);
  if (!lines[at].trimEnd().endsWith(',')) lines[at] = lines[at].replace(/\s*$/, ',');
  lines.splice(at + 1, 0, `${pad}runTabId: num(meta.runTabId, 0),`);
  return 'old lists load without losing the field';
});

edit('freshState declares runTabId', () => {
  const fn = functionRange('freshState');
  if (!fn) return null;
  if (findIn(fn, 'runTabId').length) return 'already present, skipped';

  const hits = findIn(fn, 'retryQueue:');
  if (hits.length !== 1) throw new Error(`expected 1 retryQueue line, found ${hits.length}`);

  const at = hits[0];
  const pad = indentOf(lines[at]);
  if (!lines[at].trimEnd().endsWith(',')) lines[at] = lines[at].replace(/\s*$/, ',');
  lines.splice(at + 1, 0, `${pad}runTabId: 0,`);
  return 'new runs start unpinned';
});

/* ----------------------------------------------------------------- report */

console.log('\nLandPortal Assistant — pinned-tab patch\n');

for (const a of applied.reverse()) console.log(`  ok    ${a}`);

if (problems.length) {
  console.log('');
  for (const p of problems) console.log(`  FAIL  ${p}`);
  console.log('\nNothing was written. Send me the failing function and I will patch it by hand.\n');
  process.exit(1);
}

const out = lines.join(eol);

if (!WRITE) {
  console.log('\n  Preview only — nothing written. Re-run with --write to apply.\n');
  process.exit(0);
}

fs.copyFileSync(FILE, BACKUP);
fs.writeFileSync(FILE, out, 'utf8');

try {
  execFileSync(process.execPath, ['--check', FILE], { stdio: 'pipe' });
} catch (err) {
  fs.copyFileSync(BACKUP, FILE);
  console.log('\n  Syntax check FAILED — background.js restored from backup.\n');
  console.log(String(err.stderr || err.message));
  process.exit(1);
}

/* --------------------------------------------------------------- verify */

const patched = fs.readFileSync(FILE, 'utf8').split(/\r?\n/);
const loopStart = patched.findIndex((l) => /^\s*(async\s+)?function\s+runLoop\s*\(/.test(l));
let d = 0, seen = false, loopEnd = loopStart;
for (let i = loopStart; i < patched.length; i += 1) {
  for (const ch of stripNoise(patched[i])) {
    if (ch === '{') { d += 1; seen = true; } else if (ch === '}') { d -= 1; }
  }
  if (seen && d === 0) { loopEnd = i; break; }
}
const loopBody = patched.slice(loopStart, loopEnd + 1).join('\n');

const stillFocusBound = /await getConnection\(\)/.test(loopBody);

console.log('\n  backup   background.js.bak');
console.log('  syntax   node --check passed');
console.log(`  runLoop  ${stillFocusBound ? 'STILL calls getConnection() — check manually' : 'no focus-dependent lookup remains'}`);
console.log('\nNext: reload the extension, start a run, then open DevTools.');
console.log('Before this fix it paused within one row. Now it should keep going.\n');

process.exit(stillFocusBound ? 1 : 0);