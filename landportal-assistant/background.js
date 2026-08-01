'use strict';

if (typeof importScripts === 'function') {
  importScripts('storage-chunks.js', 'pacing.js', 'exporter.js');
}

/**
 * background.js
 * LandPortal Assistant — background service worker.
 *
 * Sole owner of chrome.storage.local writes. popup.js and content.js reach it
 * via chrome.runtime.sendMessage.
 *
 * Storage shape:
 * {
 *   properties: [{ apn, owner, address, status: "pending", reason: "", evidence: "" }],
 *   meta: { total, processed, currentIndex, isRunning: false, isPaused: false }
 * }
 *
 * ── DOMAIN CONFIG ────────────────────────────────────────────────────────────
 * LANDPORTAL_URL_RE below and the "matches" / "host_permissions" entries in
 * manifest.json are the ONLY two places the site's URL appears. If the real
 * host differs (app subdomain, different TLD), change both and nothing else.
 */

const LANDPORTAL_URL_RE = /^https?:\/\/([a-z0-9-]+\.)*landportal\.com(\/|$|\?|#)/i;

const PREFS_KEY = 'lpa_prefs';

const MSG = {
  GET_STATE: 'GET_STATE',
  GET_PREFS: 'GET_PREFS',
  SET_PREFS: 'SET_PREFS',
  LOAD_CSV: 'LOAD_CSV',
  CONNECTION_STATUS: 'CONNECTION_STATUS',
  PING: 'PING',
  SET_SEARCH_MODE: 'SET_SEARCH_MODE',
  SEARCH_APN: 'SEARCH_APN',
  OPEN_RESULT: 'OPEN_RESULT',
  AWAIT_PANEL: 'AWAIT_PANEL',
  AWAIT_DETAILS: 'AWAIT_DETAILS',
  AWAIT_SEARCH_PAGE: 'AWAIT_SEARCH_PAGE',
  INSPECT_FLOOD: 'INSPECT_FLOOD',
  INSPECT_COMMERCIAL: 'INSPECT_COMMERCIAL',
  INSPECT_WATER: 'INSPECT_WATER',
  INSPECT_BUILDABILITY: 'INSPECT_BUILDABILITY',
  INSPECT_STRUCTURE: 'INSPECT_STRUCTURE',
  START: 'START',
  PAUSE: 'PAUSE',
  RESUME: 'RESUME',
  RESET: 'RESET'
};

/* ------------------------------------------------------------------- state */

function freshState() {
  return {
    properties: [],
    meta: {
      total: 0,
      processed: 0,
      currentIndex: 0,
      isRunning: false,
      isPaused: false,
      startedAt: '',
      finishedAt: '',
      runStartedAt: '',
      processedAtRunStart: 0,
      retryRound: 0,
      retryQueue: [],
      runTabId: 0,
      
    }
  };
}

let stateCache = null;

function normaliseState(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.properties)) return freshState();

  const properties = raw.properties.map((p) => ({
    apn: String((p && p.apn) || ''),
    owner: String((p && p.owner) || ''),
    address: String((p && p.address) || ''),
    status: String((p && p.status) || 'pending'),
    reason: String((p && p.reason) || ''),
    evidence: String((p && p.evidence) || ''),
    attempts: Number.isFinite(Number(p && p.attempts)) ? Number(p.attempts) : 0,
    // Additive field for the Timestamp export column. Backfilled to '' so
    // lists imported before Phase 7 still export cleanly.
    decidedAt: String((p && p.decidedAt) || '')
  }));

  const meta = (raw.meta && typeof raw.meta === 'object') ? raw.meta : {};
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

  return {
    properties,
    meta: {
      total: num(meta.total, properties.length),
      processed: num(meta.processed, 0),
      currentIndex: num(meta.currentIndex, 0),
      isRunning: Boolean(meta.isRunning),
      isPaused: Boolean(meta.isPaused),
      startedAt: String(meta.startedAt || ''),
      finishedAt: String(meta.finishedAt || ''),
      runStartedAt: String(meta.runStartedAt || ''),
      processedAtRunStart: num(meta.processedAtRunStart, 0),
      retryRound: num(meta.retryRound, 0),
      retryQueue: Array.isArray(meta.retryQueue) ? meta.retryQueue : [],
      runTabId: num(meta.runTabId, 0),
      currentGapMs: num(meta.currentGapMs, 400),
      consecutiveTransientFailures: num(meta.consecutiveTransientFailures, 0),
      consecutiveFailures: num(meta.consecutiveFailures, 0),
      rowsSinceBreather: num(meta.rowsSinceBreather, 0),
      runLog: Array.isArray(meta.runLog) ? meta.runLog : [],
      summary: meta.summary && typeof meta.summary === 'object' ? meta.summary : null
    }
  };
}

async function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

async function storageSet(payload) {
  return chrome.storage.local.set(payload);
}

async function storageRemove(keys) {
  return chrome.storage.local.remove(keys);
}

async function migrateLegacyStateIfNeeded() {
  const bag = await storageGet([LP_STORAGE.legacyKey, LP_STORAGE.indexKey]);
  const legacy = bag[LP_STORAGE.legacyKey];
  if (!legacy || bag[LP_STORAGE.indexKey]) return false;

  const converted = migrateLegacyState(legacy);
  const payload = {
    [LP_STORAGE.indexKey]: converted.index,
    [LP_STORAGE.metaKey]: converted.meta
  };
  converted.chunks.forEach((chunk, i) => { payload[chunkKey(i)] = chunk; });

  await storageSet(payload);
  await storageRemove(LP_STORAGE.legacyKey);
  stateCache = null;
  return true;
}

async function readState() {
  if (stateCache) return stateCache;

  await migrateLegacyStateIfNeeded();

  const head = await storageGet([LP_STORAGE.indexKey, LP_STORAGE.metaKey]);
  const index = head[LP_STORAGE.indexKey];
  const meta = head[LP_STORAGE.metaKey];

  if (!index || !Number.isFinite(Number(index.chunkCount))) {
    stateCache = freshState();
    return stateCache;
  }

  const keys = [];
  for (let i = 0; i < Number(index.chunkCount); i += 1) keys.push(chunkKey(i));

  const bag = keys.length ? await storageGet(keys) : {};
  const chunks = keys.map((key) => bag[key] || []);
  stateCache = normaliseState({ properties: reassembleChunks(chunks, index), meta });
  return stateCache;
}

async function writeState(state) {
  const normal = normaliseState(state);
  const prev = stateCache;
  const index = indexForProperties(normal.properties);
  const chunks = chunkProperties(normal.properties);
  const payload = { [LP_STORAGE.indexKey]: index, [LP_STORAGE.metaKey]: normal.meta };
  chunks.forEach((chunk, i) => { payload[chunkKey(i)] = chunk; });

  await storageSet(payload);
  await storageRemove(LP_STORAGE.legacyKey);

  if (prev && prev.properties.length > normal.properties.length) {
    const oldCount = chunkCountFor(prev.properties.length);
    const stale = [];
    for (let i = index.chunkCount; i < oldCount; i += 1) stale.push(chunkKey(i));
    if (stale.length) await storageRemove(stale);
  }

  stateCache = normal;
  return stateCache;
}

async function writeProperty(index, property, meta) {
  const state = await readState();
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= state.properties.length) {
    throw new RangeError(`property index ${index} out of range`);
  }

  state.properties[i] = normaliseState({ properties: [property], meta: {} }).properties[0];
  state.meta = normaliseState({ properties: state.properties, meta: meta || state.meta }).meta;

  const chunkIndex = chunkIndexFor(i);
  const start = chunkIndex * LP_STORAGE.chunkSize;
  const chunk = state.properties.slice(start, start + LP_STORAGE.chunkSize);

  await storageSet({
    [chunkKey(chunkIndex)]: chunk,
    [LP_STORAGE.metaKey]: state.meta
  });
  return state;
}

async function writeMeta(meta) {
  const state = await readState();
  state.meta = normaliseState({ properties: state.properties, meta }).meta;
  await storageSet({ [LP_STORAGE.metaKey]: state.meta });
  return state.meta;
}

async function clearStoredState() {
  const head = await storageGet(LP_STORAGE.indexKey);
  const index = head[LP_STORAGE.indexKey];
  const keys = [LP_STORAGE.indexKey, LP_STORAGE.metaKey, LP_STORAGE.legacyKey];
  if (index && Number.isFinite(Number(index.chunkCount))) {
    for (let i = 0; i < Number(index.chunkCount); i += 1) keys.push(chunkKey(i));
  }
  await storageRemove(keys);
  stateCache = null;
}

function defaultPrefs() {
  return { autoStart: false, autoExport: true };
}

async function readPrefs() {
  const bag = await chrome.storage.local.get(PREFS_KEY);
  const raw = bag[PREFS_KEY];
  return {
    ...defaultPrefs(),
    ...(raw && typeof raw === 'object' ? raw : {}),
    autoStart: Boolean(raw && raw.autoStart),
    autoExport: raw && Object.prototype.hasOwnProperty.call(raw, 'autoExport')
      ? Boolean(raw.autoExport)
      : true
  };
}

async function writePrefs(next) {
  const prefs = {
    ...defaultPrefs(),
    ...(next && typeof next === 'object' ? next : {})
  };
  prefs.autoStart = Boolean(prefs.autoStart);
  prefs.autoExport = Boolean(prefs.autoExport);
  await chrome.storage.local.set({ [PREFS_KEY]: prefs });
  return prefs;
}

/* --------------------------------------------------------------- utilities */

/** Resolve to `fallback` if the promise hasn't settled in `ms`. Never rejects. */
function withTimeout(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
  ]);
}

function isLandPortalUrl(url) {
  return typeof url === 'string' && LANDPORTAL_URL_RE.test(url);
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch (_) {
    return '';
  }
}

/* ------------------------------------------------------------- connection */

async function activeTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  } catch (_) {
    return null;
  }
}

/** Ask the content script to prove it's alive. Null means no answer. */
async function pingTab(tabId) {
  const reply = await withTimeout(
    chrome.tabs.sendMessage(tabId, { type: MSG.PING }).catch(() => null),
    1500,
    null
  );
  return reply && reply.ok ? reply : null;
}

let packagedSelectorStatusCache = null;

function stripJsComments(source) {
  let out = '';
  let mode = 'code';

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (mode === 'line') {
      if (ch === '\n') {
        out += ch;
        mode = 'code';
      }
      continue;
    }

    if (mode === 'block') {
      if (ch === '*' && next === '/') {
        i += 1;
        mode = 'code';
      }
      continue;
    }

    if (mode === 'single' || mode === 'double' || mode === 'template') {
      out += ch;
      if (ch === '\\') {
        i += 1;
        out += source[i] || '';
      } else if (
        (mode === 'single' && ch === "'") ||
        (mode === 'double' && ch === '"') ||
        (mode === 'template' && ch === '`')
      ) {
        mode = 'code';
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 1;
      mode = 'line';
    } else if (ch === '/' && next === '*') {
      i += 1;
      mode = 'block';
    } else {
      out += ch;
      if (ch === "'") mode = 'single';
      else if (ch === '"') mode = 'double';
      else if (ch === '`') mode = 'template';
    }
  }

  return out;
}

function selectorArrayHasEntries(cleanSource, key) {
  const match = new RegExp(`\\b${key}\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(cleanSource);
  return Boolean(match && match[1].trim());
}

function stringConstValue(cleanSource, name, fallback) {
  const match = new RegExp(`\\bconst\\s+${name}\\s*=\\s*['"]([^'"]*)['"]`).exec(cleanSource);
  return match ? match[1] : fallback;
}

function missingSelectorKeysFromSource(source) {
  const clean = stripJsComments(String(source || ''));
  const missing = [];
  const required = ['searchInput', 'searchModeDropdown', 'detailsRoot'];

  for (const key of required) {
    if (!selectorArrayHasEntries(clean, key)) missing.push(key);
  }

  if (stringConstValue(clean, 'LP_SUBMIT_STRATEGY', 'click') === 'click' &&
      !selectorArrayHasEntries(clean, 'searchButton')) {
    missing.push('searchButton');
  }

  return missing;
}

async function packagedSelectorStatus() {
  if (packagedSelectorStatusCache) return packagedSelectorStatusCache;

  if (!chrome.runtime || typeof chrome.runtime.getURL !== 'function' ||
      typeof fetch !== 'function') {
    return { known: false, configured: false, missingSelectors: ['selector_preflight_unavailable'] };
  }

  try {
    const response = await fetch(chrome.runtime.getURL('selectors.js'));
    if (!response || !response.ok) {
      return { known: false, configured: false, missingSelectors: ['selector_preflight_failed'] };
    }

    const source = await response.text();
    const missingSelectors = missingSelectorKeysFromSource(source);
    packagedSelectorStatusCache = {
      known: true,
      configured: missingSelectors.length === 0,
      missingSelectors
    };
    return packagedSelectorStatusCache;
  } catch (_) {
    return { known: false, configured: false, missingSelectors: ['selector_preflight_failed'] };
  }
}

/**
 * Re-inject after an extension reload, which orphans content scripts in tabs
 * that were already open. Fails quietly on restricted pages.
 */
async function injectContent(tabId) {
  try {
    const [probe] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => typeof LP_SELECTORS !== 'undefined' && Boolean(window.__lpaContentLoaded)
    });

    if (probe && probe.result) return true;

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['selectors.js', 'rules.js', 'content.js']
    });
    return true;
  } catch (_) {
    return false;
  }
}

/**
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


async function getConnection() {
  const tab = await activeTab();

  if (!tab || typeof tab.id !== 'number') {
    return { connected: false, dot: 'idle', label: 'No active tab', host: '', tabId: null };
  }

  const url = tab.url || tab.pendingUrl || '';

  if (!isLandPortalUrl(url)) {
    return {
      connected: false,
      dot: 'idle',
      label: 'LandPortal not detected',
      host: hostOf(url),
      tabId: tab.id
    };
  }

  let pong = await pingTab(tab.id);

  if (!pong) {
    const injected = await injectContent(tab.id);
    if (injected) pong = await pingTab(tab.id);
  }

  if (!pong) {
    return {
      connected: false,
      dot: 'error',
      label: 'On LandPortal, page script not responding',
      host: hostOf(url),
      tabId: tab.id
    };
  }

  const packagedSelectors = await packagedSelectorStatus();
  const contentMissingSelectors = Array.isArray(pong.missingSelectors) ? pong.missingSelectors : [];
  const missingSelectors = Array.from(new Set([
    ...packagedSelectors.missingSelectors,
    ...contentMissingSelectors
  ]));

  return {
    connected: true,
    dot: 'ready',
    label: 'Connected',
    host: hostOf(url),
    tabId: tab.id,
    readyState: pong.readyState || '',
    selectorsConfigured: packagedSelectors.configured && pong.selectorsConfigured !== false,
    missingSelectors
  };
}

/** Best-effort notify of the content script. Never throws, never blocks. */
async function forwardToContent(type) {
  const conn = await getConnection();
  if (!conn.connected || conn.tabId === null) return { delivered: false };

  const reply = await withTimeout(
    chrome.tabs.sendMessage(conn.tabId, { type }).catch(() => null),
    1500,
    null
  );
  return { delivered: Boolean(reply && reply.ok) };
}

/* ------------------------------------------------------------------ runner */

/**
 * The processing loop lives here, not in the content script.
 *
 * From Phase 4 a step navigates the page, which tears down the content script
 * mid-task. A loop that lived there would die with it. Here it survives, and
 * each iteration re-reads state from storage so Pause takes effect within one
 * APN and a crash can resume from meta.currentIndex.
 *
 * Known limit, addressed in Phase 8: an MV3 service worker can be evicted
 * while idle. Every iteration writes to storage, so a restart loses at most
 * the APN in flight.
 */


/* ------------------------------------------------------- navigation helpers */

/** Resolve when the tab reports complete, or on timeout. Never rejects. */
function waitForTabLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;

    const done = (ok, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (_) {}
      resolve({ ok, reason });
    };

    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') done(true, '');
    };

    const timer = setTimeout(() => done(false, 'tab_load_timeout'), timeoutMs);

    try {
      chrome.tabs.onUpdated.addListener(onUpdated);
    } catch (err) {
      done(false, 'listener_failed');
    }
  });
}

/**
 * Navigation destroys the content script. Re-establish it before the next
 * message, re-injecting when the declared script hasn't run yet.
 */
async function ensureContent(tabId, attempts = 3) {
  for (let i = 0; i < attempts; i += 1) {
    const pong = await pingTab(tabId);
    if (pong) return true;
    await injectContent(tabId);
    await new Promise((r) => setTimeout(r, 250 * (i + 1)));
  }
  return Boolean(await pingTab(tabId));
}

async function navigateTo(tabId, url) {
  try {
    await chrome.tabs.update(tabId, { url });
  } catch (err) {
    return { ok: false, reason: 'navigate_failed', detail: String(err && err.message) };
  }
  const loaded = await waitForTabLoad(tabId, NAV_TIMEOUT_MS);
  return loaded.ok ? { ok: true } : { ok: false, reason: loaded.reason };
}

/** Return to the search page so the next APN has somewhere to be typed. */
async function returnToSearch(tabId) {
  try {
    await chrome.tabs.goBack(tabId);
    await waitForTabLoad(tabId, NAV_TIMEOUT_MS);
  } catch (_) {
    // No history entry — fall through to the configured search URL.
  }

  if (await ensureContent(tabId)) {
    const ready = await sendToContent(tabId, MSG.AWAIT_SEARCH_PAGE, {}, STEP_TIMEOUT_MS);
    if (ready && ready.ok) return { ok: true, via: 'back' };
  }

  const conf = await getSearchUrl(tabId);
  if (!conf) return { ok: false, reason: 'search_page_unreachable' };

  const nav = await navigateTo(tabId, conf);
  if (!nav.ok) return { ok: false, reason: nav.reason };
  if (!(await ensureContent(tabId))) return { ok: false, reason: 'content_unavailable' };

  const ready = await sendToContent(tabId, MSG.AWAIT_SEARCH_PAGE, {}, STEP_TIMEOUT_MS);
  return ready && ready.ok ? { ok: true, via: 'url' } : { ok: false, reason: 'search_page_timeout' };
}

/** LP_SEARCH_URL lives in selectors.js, which only the content script loads. */
async function getSearchUrl(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => (typeof LP_SEARCH_URL === 'string' ? LP_SEARCH_URL : '')
    });
    return (res && res.result) || '';
  } catch (_) {
    return '';
  }
}

async function getSearchModeReassertEvery(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => (
        Number.isFinite(Number(typeof LP_SEARCH_MODE_REASSERT_EVERY === 'number'
          ? LP_SEARCH_MODE_REASSERT_EVERY
          : 25))
          ? Number(LP_SEARCH_MODE_REASSERT_EVERY)
          : 25
      )
    });
    return Math.max(1, Number((res && res.result) || 25));
  } catch (_) {
    return 25;
  }
}

/* ------------------------------------------------------- one full property */

/**
 * Search → pick the matching result → open it → confirm the details page →
 * come back to search. Returns a status/reason/evidence triple; it never
 * throws and never halts the run on its own.
 */
async function processPropertyLegacy(tabId, apn) {
  const search = await sendToContent(tabId, MSG.SEARCH_APN, { apn }, STEP_TIMEOUT_MS);

  if (!search || !search.ok) {
    const reason = (search && search.reason) || 'unknown';
    return {
      status: reason === 'no_results' ? 'no_results' : 'search_failed',
      reason,
      evidence: (search && search.detail) || ''
    };
  }

  const opened = await sendToContent(tabId, MSG.OPEN_RESULT, { apn }, STEP_TIMEOUT_MS);

  if (!opened || !opened.ok) {
    const reason = (opened && opened.reason) || 'unknown';
    const status = reason === 'no_results' ? 'no_results'
      : (reason === 'multiple_results' || reason === 'no_exact_match') ? 'multiple_results'
      : 'nav_failed';
    return { status, reason, evidence: (opened && opened.detail) || '' };
  }

  // Retry the navigation itself; a details page that never renders is the
  // most common transient failure on a slow portal.
  let details = null;

  for (let attempt = 1; attempt <= LP_NAV_RETRIES; attempt += 1) {
    if (opened.method === 'href') {
      const nav = await navigateTo(tabId, opened.href);
      if (!nav.ok && attempt === LP_NAV_RETRIES) {
        return { status: 'nav_failed', reason: nav.reason, evidence: opened.href };
      }
    } else {
      await waitForTabLoad(tabId, NAV_TIMEOUT_MS);
    }

    if (!(await ensureContent(tabId))) {
      if (attempt === LP_NAV_RETRIES) {
        return { status: 'nav_failed', reason: 'content_unavailable', evidence: opened.href || '' };
      }
      continue;
    }

    details = await sendToContent(tabId, MSG.AWAIT_DETAILS, { apn }, STEP_TIMEOUT_MS);
    if (details && details.ok) break;

    if (details && details.reason === 'apn_mismatch') {
      await returnToSearch(tabId);
      return { status: 'nav_failed', reason: 'apn_mismatch', evidence: details.detail || '' };
    }

    if (attempt < LP_NAV_RETRIES) {
      broadcast('STEP_RETRY', { apn, attempt, of: LP_NAV_RETRIES });
      await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }

  if (!details || !details.ok) {
    await returnToSearch(tabId);
    return {
      status: 'nav_failed',
      reason: (details && details.reason) || 'details_timeout',
      evidence: (details && details.detail) || `${LP_NAV_RETRIES} attempts`
    };
  }

  broadcast('PROPERTY_LOADED', { apn, href: details.href, apnOnPage: details.apnOnPage });

  // ---- Phase 5: flood inspection, while we're still on the details page ----
  const flood = await sendToContent(tabId, MSG.INSPECT_FLOOD, { apn }, STEP_TIMEOUT_MS);

  let status = 'loaded';
  let reason = '';
  let evidence = details.href || '';

  if (flood && flood.ok) {
    if (flood.verdict === 'UNREADABLE') {
      // Fields absent entirely. Not the same as "present and says nothing" —
      // silently keeping an unread parcel is the dangerous direction.
      status = 'REVIEW_NO_FLOOD_DATA';
      reason = flood.reason;
      evidence = flood.sectionsReady === false
        ? `Land Use did not render FEMA Flood Zone; no flood field matched on ${flood.href || ''}`
        : `no flood field matched on ${flood.href || ''}`;
    } else {
      status = flood.verdict;          // 'DELETE' or 'KEEP'
      reason = flood.reason;           // e.g. flood_zone_AE
      evidence = flood.evidence;       // raw matched text
    }
    broadcast('FLOOD_VERDICT', {
      apn,
      verdict: status,
      reason,
      evidence,
      fieldsFound: flood.fieldsFound,
      sectionsReady: flood.sectionsReady
    });
  } else {
    status = 'REVIEW_NO_FLOOD_DATA';
    reason = (flood && flood.reason) || 'flood_inspection_failed';
    evidence = (flood && flood.detail) || '';
  }

  // ---- Phase 6: commercial check, still on the details page ----------------
  //
  // Precedence, highest wins:
  //   DELETE  >  COMMERCIAL_REVIEW  >  REVIEW_NO_FLOOD_DATA  >  KEEP
  //
  // A commercial parcel is NEVER auto-deleted, so a commercial hit upgrades
  // KEEP to COMMERCIAL_REVIEW but leaves an existing flood DELETE alone —
  // a commercial lot in Zone AE is still a flood delete, and the commercial
  // note is appended to its evidence rather than replacing the verdict.
  const commercial = await sendToContent(tabId, MSG.INSPECT_COMMERCIAL, { apn }, STEP_TIMEOUT_MS);

  if (commercial && commercial.ok && commercial.commercial) {
    if (status === 'DELETE') {
      reason = `${reason};${commercial.reason}`;
      evidence = `${evidence} || ${commercial.evidence}`;
    } else {
      status = 'COMMERCIAL_REVIEW';
      reason = commercial.reason;
      evidence = commercial.evidence;
    }

    broadcast('COMMERCIAL_VERDICT', {
      apn,
      status,
      reason: commercial.reason,
      evidence: commercial.evidence
    });
  }

  const back = await returnToSearch(tabId);
  if (!back.ok) reason = `${reason};returned_to_search_failed:${back.reason}`;

  return { status, reason, evidence };
}

function joinReason(a, b) {
  return [a, b].filter(Boolean).join(';');
}

function joinEvidence(a, b) {
  return [a, b].filter(Boolean).join(' || ');
}

function applyWaterDecision(current, water) {
  if (!water || !water.ok) return current;

  const mode = water.mode || 'flag';
  if (water.water) {
    if (current.status === 'DELETE') {
      current.reason = joinReason(current.reason, water.reason);
      current.evidence = joinEvidence(current.evidence, water.evidence);
    } else if (current.status !== 'COMMERCIAL_REVIEW' &&
               current.status !== 'BUILDABILITY_REVIEW' &&
               current.status !== 'STRUCTURE_REVIEW' &&
               current.status !== 'REVIEW_NO_FLOOD_DATA') {
      current.status = mode === 'delete_water' ? 'DELETE' : 'WATER_REVIEW';
      current.reason = water.reason;
      current.evidence = water.evidence;
    }
    return current;
  }

  if (mode === 'keep_only_water' && current.status === 'KEEP') {
    current.status = 'DELETE';
    current.reason = 'water_absent_keep_only_water';
    current.evidence = water.reason || 'not_water';
  }

  return current;
}

async function awaitPanelOrFallback(tabId, apn) {
  const opened = await sendToContent(tabId, MSG.OPEN_RESULT, { apn }, STEP_TIMEOUT_MS);
  if (!opened || !opened.ok) return opened;

  if (opened.method === 'href') {
    const nav = await navigateTo(tabId, opened.href);
    if (!nav.ok) return { ok: false, reason: nav.reason, detail: opened.href };
    if (!(await ensureContent(tabId))) {
      return { ok: false, reason: 'content_unavailable', detail: opened.href || '' };
    }
  }

  const details = await sendToContent(tabId, MSG.AWAIT_PANEL, { apn }, STEP_TIMEOUT_MS);
  return details || opened;
}

async function processProperty(tabId, apn) {
  const search = await sendToContent(tabId, MSG.SEARCH_APN, { apn }, STEP_TIMEOUT_MS);

  if (!search || !search.ok) {
    const reason = (search && search.reason) || 'unknown';
    return {
      status: reason === 'no_results' ? 'no_results' : 'search_failed',
      reason,
      evidence: (search && search.detail) || ''
    };
  }

  const panel = await awaitPanelOrFallback(tabId, apn);
  if (!panel || !panel.ok) {
    return {
      status: 'nav_failed',
      reason: (panel && panel.reason) || 'panel_timeout',
      evidence: (panel && panel.detail) || ''
    };
  }

  broadcast('PROPERTY_LOADED', { apn, href: panel.href, apnOnPage: panel.apnOnPage });

  const flood = await sendToContent(tabId, MSG.INSPECT_FLOOD, { apn }, STEP_TIMEOUT_MS);
  const decision = { status: 'loaded', reason: '', evidence: panel.href || '' };

  if (flood && flood.ok) {
    if (flood.verdict === 'UNREADABLE') {
      decision.status = 'REVIEW_NO_FLOOD_DATA';
      decision.reason = flood.reason;
      decision.evidence = flood.sectionsReady === false
        ? `Land Use did not render FEMA Flood Zone; no flood field matched on ${flood.href || ''}`
        : `no flood field matched on ${flood.href || ''}`;
    } else {
      decision.status = flood.verdict;
      decision.reason = flood.reason;
      decision.evidence = flood.evidence;
    }
    broadcast('FLOOD_VERDICT', {
      apn,
      verdict: decision.status,
      reason: decision.reason,
      evidence: decision.evidence,
      fieldsFound: flood.fieldsFound,
      sectionsReady: flood.sectionsReady
    });
  } else {
    decision.status = 'REVIEW_NO_FLOOD_DATA';
    decision.reason = (flood && flood.reason) || 'flood_inspection_failed';
    decision.evidence = (flood && flood.detail) || '';
  }

  const commercial = await sendToContent(tabId, MSG.INSPECT_COMMERCIAL, { apn }, STEP_TIMEOUT_MS);
  if (commercial && commercial.ok && commercial.commercial) {
    if (decision.status === 'DELETE') {
      decision.reason = joinReason(decision.reason, commercial.reason);
      decision.evidence = joinEvidence(decision.evidence, commercial.evidence);
    } else {
      decision.status = commercial.mode === 'delete' ? 'DELETE' : 'COMMERCIAL_REVIEW';
      decision.reason = commercial.reason;
      decision.evidence = commercial.evidence;
    }

    broadcast('COMMERCIAL_VERDICT', {
      apn,
      status: decision.status,
      reason: commercial.reason,
      evidence: commercial.evidence
    });
  } else if (!commercial || !commercial.ok) {
    decision.reason = joinReason(decision.reason,
      (commercial && commercial.reason) || 'commercial_inspection_failed');
    if (decision.status === 'KEEP') decision.status = 'COMMERCIAL_REVIEW';
  }

  const build = await sendToContent(tabId, MSG.INSPECT_BUILDABILITY, { apn }, STEP_TIMEOUT_MS);

  if (build && build.ok && build.verdict === 'DELETE') {
    if (decision.status === 'DELETE') {
      decision.reason = joinReason(decision.reason, build.reason);
      decision.evidence = joinEvidence(decision.evidence, build.evidence);
    } else {
      decision.status = build.mode === 'delete' ? 'DELETE' : 'BUILDABILITY_REVIEW';
      decision.reason = build.reason;
      decision.evidence = build.evidence;
    }
    broadcast('BUILDABILITY_VERDICT', {
      apn, status: decision.status, reason: build.reason,
      evidence: build.evidence, pct: build.pct
    });
  } else if (build && build.ok && build.verdict === 'UNKNOWN' && decision.status === 'KEEP') {
    // An unread field must not look like a parcel that passed.
    decision.status = 'BUILDABILITY_REVIEW';
    decision.reason = joinReason(decision.reason, build.reason);
    decision.evidence = joinEvidence(
      decision.evidence, `buildability unread (sectionsReady=${build.sectionsReady})`);
  } else if (!build || !build.ok) {
    decision.reason = joinReason(decision.reason,
      (build && build.reason) || 'buildability_inspection_failed');
    if (decision.status === 'KEEP') decision.status = 'BUILDABILITY_REVIEW';
  }

  const struct = await sendToContent(tabId, MSG.INSPECT_STRUCTURE, { apn }, STEP_TIMEOUT_MS);

  if (struct && struct.ok && struct.verdict === 'DELETE') {
    if (decision.status === 'DELETE') {
      decision.reason = joinReason(decision.reason, struct.reason);
      decision.evidence = joinEvidence(decision.evidence, struct.evidence);
    } else {
      decision.status = struct.mode === 'delete' ? 'DELETE' : 'STRUCTURE_REVIEW';
      decision.reason = struct.reason;
      decision.evidence = struct.evidence;
    }
    broadcast('STRUCTURE_VERDICT', {
      apn, status: decision.status, reason: struct.reason,
      evidence: struct.evidence, signals: struct.signals
    });
  } else if (struct && struct.ok && struct.verdict === 'UNKNOWN' && decision.status === 'KEEP') {
    decision.status = 'STRUCTURE_REVIEW';
    decision.reason = joinReason(decision.reason, struct.reason);
    decision.evidence = joinEvidence(
      decision.evidence, `structure unread (sectionsReady=${struct.sectionsReady})`);
  } else if (!struct || !struct.ok) {
    decision.reason = joinReason(decision.reason,
      (struct && struct.reason) || 'structure_inspection_failed');
    if (decision.status === 'KEEP') decision.status = 'STRUCTURE_REVIEW';
  }

  const water = await sendToContent(tabId, MSG.INSPECT_WATER, { apn }, STEP_TIMEOUT_MS);
  applyWaterDecision(decision, water);

  return decision;
}

let looping = false;

const STEP_TIMEOUT_MS = 20000;   // must exceed the content script's own 15s
const NAV_TIMEOUT_MS = 20000;    // waiting for a tab to finish loading
const LP_NAV_RETRIES = 3;        // mirrors selectors.js; background can't read that file
const STEP_GAP_MS = 400;         // courtesy pause between APNs
const WATCHDOG_ALARM = 'lpa_watchdog';
const WATCHDOG_PERIOD_MINUTES = 1;
const SELECTOR_CONFIG_REASONS = new Set([
  'selectors_not_configured',
  'nav_selectors_not_configured',
  'panel_selectors_not_configured'
]);

async function sendToContent(tabId, type, payload, timeoutMs) {
  return withTimeout(
    chrome.tabs.sendMessage(tabId, { type, payload }).catch((err) => ({
      ok: false,
      reason: 'no_receiver',
      detail: String((err && err.message) || err)
    })),
    timeoutMs,
    { ok: false, reason: 'step_timeout', detail: `no reply in ${timeoutMs}ms` }
  );
}

function broadcast(type, payload) {
  // The popup is usually closed. A missing receiver is expected, not an error.
  chrome.runtime.sendMessage({ type, payload }).catch(() => {});
}

function isSelectorConfigurationFailure(reason) {
  return SELECTOR_CONFIG_REASONS.has(String(reason || ''));
}

async function ensureWatchdog() {
  if (!chrome.alarms || typeof chrome.alarms.create !== 'function') return;
  chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: WATCHDOG_PERIOD_MINUTES });
}

async function clearWatchdog() {
  if (!chrome.alarms || typeof chrome.alarms.clear !== 'function') return;
  chrome.alarms.clear(WATCHDOG_ALARM);
}

function appendRunLog(meta, level, event, detail) {
  const entry = {
    ts: new Date().toISOString(),
    level: level || 'info',
    event: event || '',
    detail: detail || ''
  };
  meta.runLog = Array.isArray(meta.runLog) ? meta.runLog : [];
  meta.runLog.push(entry);
  if (meta.runLog.length > 1000) meta.runLog = meta.runLog.slice(-1000);
  console[level === 'error' ? 'error' : 'log'](`[LandPortal Assistant] ${event}: ${detail || ''}`);
  return entry;
}

async function getRunTunables(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        batchSize: Number.isFinite(Number(typeof LP_BATCH_SIZE === 'number' ? LP_BATCH_SIZE : 100))
          ? Number(LP_BATCH_SIZE)
          : 100,
        batchPauseMs: Number.isFinite(Number(typeof LP_BATCH_PAUSE_MS === 'number' ? LP_BATCH_PAUSE_MS : 5000))
          ? Number(LP_BATCH_PAUSE_MS)
          : 5000
      })
    });
    return res && res.result ? res.result : { batchSize: 100, batchPauseMs: 5000 };
  } catch (_) {
    return { batchSize: 100, batchPauseMs: 5000 };
  }
}

function pacingFromMeta(meta, tunables) {
  const pacing = lpNewPacing({
    batchSize: Math.max(1, Number(tunables && tunables.batchSize) || 100),
    batchPauseMs: Math.max(0, Number(tunables && tunables.batchPauseMs) || 5000)
  });
  pacing.gapMs = Number(meta.currentGapMs) || pacing.cfg.baseGapMs;
  pacing.consecutiveTransient = Number(meta.consecutiveTransientFailures) || 0;
  pacing.consecutiveFailures = Number(meta.consecutiveFailures) || 0;
  pacing.rowsSinceBreather = Number(meta.rowsSinceBreather) || 0;
  return pacing;
}

function savePacingToMeta(meta, pacing) {
  meta.currentGapMs = pacing.gapMs;
  meta.consecutiveTransientFailures = pacing.consecutiveTransient;
  meta.consecutiveFailures = pacing.consecutiveFailures;
  meta.rowsSinceBreather = pacing.rowsSinceBreather;
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.round(Number(ms || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function timestampFolder(date = new Date()) {
  return date.toISOString().slice(0, 16).replace(':', '');
}

function buildRunSummary(state) {
  const props = state.properties || [];
  const meta = state.meta || {};
  const started = Date.parse(meta.startedAt || meta.runStartedAt || '');
  const finished = Date.parse(meta.finishedAt || new Date().toISOString());
  const durationMs = Number.isFinite(started) && Number.isFinite(finished)
    ? Math.max(0, finished - started)
    : 0;
  const unresolved = lpUnresolvedProperties(props);
  const byStatus = (status) => props.filter((p) => p && p.status === status).length;
  const unresolvedReasons = {};
  for (const p of unresolved) {
    const key = p.status || 'unknown';
    unresolvedReasons[key] = (unresolvedReasons[key] || 0) + 1;
  }
  const byReason = (reason) => props.filter((p) =>
    String((p && p.reason) || '').split(';').includes(reason)
  ).length;

  return {
    text: `Run complete - ${props.length} rows in ${formatDuration(durationMs)}`,
    total: props.length,
    durationMs,
    averageSeconds: props.length ? durationMs / 1000 / props.length : 0,
    counts: {
      KEEP: byStatus('KEEP'),
      DELETE: byStatus('DELETE'),
      COMMERCIAL_REVIEW: byStatus('COMMERCIAL_REVIEW'),
      WATER_REVIEW: byStatus('WATER_REVIEW'),
      STRUCTURE_REVIEW: byStatus('STRUCTURE_REVIEW'),
      structure_sqft_blank: byReason('structure_sqft_blank'),
      unresolved: unresolved.length
    },
    unresolvedReasons
  };
}

function csvEscape(value) {
  const text = String(value == null ? '' : value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function rowsToCsv(rows, columns) {
  const cols = columns || [];
  return [
    cols.map(csvEscape).join(','),
    ...(rows || []).map((row) => cols.map((col) => csvEscape(row[col])).join(','))
  ].join('\n');
}

function logRowsForSummary(summary, runLog) {
  const rows = [
    { Timestamp: '', Level: 'summary', Event: 'complete', Detail: summary.text },
    { Timestamp: '', Level: 'summary', Event: 'KEEP', Detail: String(summary.counts.KEEP) },
    { Timestamp: '', Level: 'summary', Event: 'DELETE', Detail: String(summary.counts.DELETE) },
    { Timestamp: '', Level: 'summary', Event: 'COMMERCIAL_REVIEW', Detail: String(summary.counts.COMMERCIAL_REVIEW) },
    { Timestamp: '', Level: 'summary', Event: 'WATER_REVIEW', Detail: String(summary.counts.WATER_REVIEW) },
    { Timestamp: '', Level: 'summary', Event: 'STRUCTURE_REVIEW', Detail: String(summary.counts.STRUCTURE_REVIEW) },
    { Timestamp: '', Level: 'summary', Event: 'structure_sqft_blank', Detail: String(summary.counts.structure_sqft_blank) },
    { Timestamp: '', Level: 'summary', Event: 'unresolved', Detail: JSON.stringify(summary.unresolvedReasons) },
    { Timestamp: '', Level: 'summary', Event: 'average', Detail: `${summary.averageSeconds.toFixed(1)}s/row` }
  ];

  for (const entry of runLog || []) {
    rows.push({
      Timestamp: entry.ts || '',
      Level: entry.level || '',
      Event: entry.event || '',
      Detail: entry.detail || ''
    });
  }

  return rows;
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen || typeof chrome.offscreen.createDocument !== 'function') {
    throw new Error('offscreen documents are unavailable in this Chrome version');
  }

  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL('offscreen.html')]
    });
    if (contexts && contexts.length > 0) return;
  }

  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Create CSV blob URLs for automatic LandPortal Assistant exports.'
    });
  } catch (err) {
    if (!/Only a single offscreen document/i.test(String(err && err.message))) throw err;
  }
}

async function closeOffscreenDocument() {
  if (!chrome.offscreen || typeof chrome.offscreen.closeDocument !== 'function') return;
  try {
    await chrome.offscreen.closeDocument();
  } catch (_) {}
}

async function createCsvBlobUrl(csv) {
  await ensureOffscreenDocument();
  const res = await chrome.runtime.sendMessage({ type: 'CREATE_BLOB_URL', csv });
  if (!res || !res.ok) throw new Error((res && res.error) || 'offscreen blob URL creation failed');
  return res.url;
}

function buildExportArtifacts(state, summary) {
  const stamp = new Date().toISOString();
  const artifacts = [];

  for (const cat of LP_EXPORT_CATEGORIES) {
    const rows = lpExportRowsForCategory(state.properties, cat, stamp);
    if (rows.length === 0) continue;
    artifacts.push({
      file: cat.file,
      csv: rowsToCsv(rows, LP_EXPORT_COLUMNS)
    });
  }

  artifacts.push({
    file: 'log.csv',
    csv: rowsToCsv(logRowsForSummary(summary, state.meta.runLog), ['Timestamp', 'Level', 'Event', 'Detail'])
  });

  return artifacts;
}

async function autoExportCompletedRun(state) {
  const prefs = await readPrefs();
  if (!prefs.autoExport) return { ok: true, skipped: true };
  if (!chrome.downloads || typeof chrome.downloads.download !== 'function') {
    return { ok: false, error: 'downloads API unavailable' };
  }

  const summary = state.meta.summary || buildRunSummary(state);
  const folder = `landportal-assistant/${timestampFolder(new Date(state.meta.finishedAt || Date.now()))}`;
  const artifacts = buildExportArtifacts(state, summary);
  const downloaded = [];

  try {
    for (const artifact of artifacts) {
      const url = await createCsvBlobUrl(artifact.csv);
      await chrome.downloads.download({
        url,
        filename: `${folder}/${artifact.file}`,
        conflictAction: 'uniquify',
        saveAs: false
      });
      downloaded.push(artifact.file);
    }
  } finally {
    await closeOffscreenDocument();
  }

  return { ok: true, folder, downloaded };
}

function applyPacingForOutcome(meta, tunables, outcome) {
  const pacing = pacingFromMeta(meta, tunables);
  const pace = lpPacingUpdate(pacing, outcome);
  savePacingToMeta(meta, pacing);

  if (pace.changed === 'backoff') {
    appendRunLog(meta, 'info', 'pace_backoff', `gap increased to ${pace.gapMs}ms after transient failures`);
  } else if (pace.changed === 'reset') {
    appendRunLog(meta, 'info', 'pace_reset', `gap reset to ${pace.gapMs}ms`);
  }

  if (pace.halt) {
    meta.isPaused = true;
    appendRunLog(meta, 'error', 'circuit_breaker', pace.reason);
  }

  return { pace, pacing };
}

async function runLoop() {
  if (looping) return;
  looping = true;

  try {
    while (true) {
      const state = await readState();
      const { meta } = state;

      if (!meta.isRunning || meta.isPaused) break;

      if (meta.currentIndex >= state.properties.length) {
        meta.isRunning = false;
        meta.isPaused = false;
        meta.finishedAt = new Date().toISOString();
        meta.summary = buildRunSummary(state);
        appendRunLog(meta, 'info', 'run_complete', meta.summary.text);
        await writeMeta(meta);
        await clearWatchdog();
        broadcast('RUN_FINISHED', { total: meta.total, processed: meta.processed, summary: meta.summary });
        const exported = await autoExportCompletedRun(state);
        if (exported && exported.ok && !exported.skipped) {
          appendRunLog(meta, 'info', 'auto_export', `downloaded ${exported.downloaded.join(', ')} to ${exported.folder}`);
          await writeMeta(meta);
        } else if (exported && !exported.ok) {
          appendRunLog(meta, 'error', 'auto_export_failed', exported.error);
          await writeMeta(meta);
        }
        break;
      }

      const conn = await getRunConnection(meta);
      if (!conn.connected) {
        meta.isPaused = true;
        await writeMeta(meta);
        await clearWatchdog();
        broadcast('RUN_HALTED', { reason: conn.label });
        break;
      }

      if (conn.selectorsConfigured === false) {
        const haltedIndex = meta.currentIndex;
        haltCurrentRowForSelectorConfig(state, conn.missingSelectors);
        const haltedProperty = state.properties[meta.currentIndex - 1];
        await writeProperty(haltedIndex, haltedProperty, meta);
        await clearWatchdog();
        broadcast('STEP_DONE', {
          index: meta.currentIndex - 1,
          apn: haltedProperty && haltedProperty.apn,
          status: 'search_failed',
          reason: 'selectors_not_configured',
          processed: meta.processed,
          total: meta.total
        });
        broadcast('RUN_HALTED', { reason: selectorConfigHaltMessage() });
        break;
      }

      const property = state.properties[meta.currentIndex];
      const propertyIndex = meta.currentIndex;
      broadcast('STEP_STARTED', { index: meta.currentIndex, apn: property.apn });
      const tunables = await getRunTunables(conn.tabId);

      // A failed APN is recorded and stepped over — it never halts the run.
      const reassertEvery = await getSearchModeReassertEvery(conn.tabId);
      if (meta.currentIndex === meta.processedAtRunStart || meta.currentIndex % reassertEvery === 0) {
        const mode = await sendToContent(conn.tabId, MSG.SET_SEARCH_MODE, {}, STEP_TIMEOUT_MS);
        if (!mode || !mode.ok) {
          property.status = 'search_failed';
          property.reason = (mode && mode.reason) || 'search_mode_failed';
          property.evidence = (mode && mode.detail) || '';
          property.decidedAt = new Date().toISOString();
          property.attempts += 1;
          meta.processed += 1;
          meta.currentIndex += 1;
          const paced = applyPacingForOutcome(meta, tunables, property);
            await writeProperty(propertyIndex, property, meta);
          if (paced.pace.halt) await clearWatchdog();
          broadcast('STEP_DONE', {
            index: meta.currentIndex - 1,
            apn: property.apn,
            status: property.status,
            reason: property.reason,
            processed: meta.processed,
            total: meta.total
          });
          if (paced.pace.halt) {
            broadcast('RUN_HALTED', { reason: paced.pace.reason });
            break;
          }
          if (paced.pace.breather) {
            appendRunLog(meta, 'info', 'batch_breather', `pausing ${paced.pace.breatherMs}ms after ${paced.pacing.rowsProcessed} row(s)`);
            await writeMeta(meta);
            await new Promise((r) => setTimeout(r, paced.pace.breatherMs));
          }
          await new Promise((r) => setTimeout(r, paced.pace.gapMs));
          continue;
        }
      }

      const outcome = await processProperty(conn.tabId, property.apn);
      property.status = outcome.status;
      property.reason = outcome.reason;
      property.evidence = outcome.evidence;
      property.decidedAt = new Date().toISOString();
      property.attempts += 1;

      meta.processed += 1;
      meta.currentIndex += 1;

      const haltForSelectors = isSelectorConfigurationFailure(property.reason);
      if (haltForSelectors) {
        meta.isRunning = false;
        meta.isPaused = false;
      }

      const paced = applyPacingForOutcome(meta, tunables, property);
      if (haltForSelectors) meta.isPaused = false;

      await writeProperty(propertyIndex, property, meta);
      if (haltForSelectors || paced.pace.halt) await clearWatchdog();
      broadcast('STEP_DONE', {
        index: meta.currentIndex - 1,
        apn: property.apn,
        status: property.status,
        reason: property.reason,
        processed: meta.processed,
        total: meta.total
      });

      // Stop immediately on a misconfiguration rather than burning the list.
      if (haltForSelectors) {
        broadcast('RUN_HALTED', { reason: `selectors.js is not configured (${property.reason})` });
        break;
      }

      if (paced.pace.halt) {
        broadcast('RUN_HALTED', { reason: paced.pace.reason });
        break;
      }

      if (paced.pace.breather) {
        appendRunLog(meta, 'info', 'batch_breather', `pausing ${paced.pace.breatherMs}ms after ${paced.pacing.rowsProcessed} row(s)`);
        await writeMeta(meta);
        await new Promise((r) => setTimeout(r, paced.pace.breatherMs));
      }

      await new Promise((r) => setTimeout(r, paced.pace.gapMs));
    }
  } finally {
    looping = false;
  }
}

/* ---------------------------------------------------------------- handlers */

function buildProperties(rows) {
  return rows.map((r) => ({
    apn: String((r && r.apn) || '').trim(),
    owner: String((r && r.owner) || '').trim(),
    address: String((r && r.address) || '').trim(),
    status: 'pending',
    reason: '',
    evidence: '',
    decidedAt: '',
    attempts: 0
  }));
}

function haltCurrentRowForSelectorConfig(state, missingSelectors) {
  const { meta } = state;
  const property = state.properties[meta.currentIndex];
  if (!property) {
    meta.isRunning = false;
    meta.isPaused = false;
    return state;
  }

  property.status = 'search_failed';
  property.reason = 'selectors_not_configured';
  property.evidence = `selectors.js is missing: ${(missingSelectors || []).join(', ')}`;
  property.decidedAt = new Date().toISOString();

  meta.processed += 1;
  meta.currentIndex += 1;
  meta.isRunning = false;
  meta.isPaused = false;

  return state;
}

function selectorConfigHaltMessage() {
  return 'selectors.js is not configured (selectors_not_configured)';
}

async function handleLoadCsv(payload) {
  const rows = Array.isArray(payload && payload.rows) ? payload.rows : [];
  if (rows.length === 0) return { ok: false, error: 'No data rows found in that file.' };

  const properties = buildProperties(rows);
  const withApn = properties.filter((p) => p.apn !== '');

  if (withApn.length === 0) return { ok: false, error: 'No usable APN values found in that file.' };

  const state = {
    properties: withApn,
    meta: {
      total: withApn.length,
      processed: 0,
      currentIndex: 0,
      isRunning: false,
      isPaused: false,
      startedAt: '',
      finishedAt: '',
      runStartedAt: '',
      processedAtRunStart: 0,
      retryRound: 0,
      retryQueue: []
    }
  };

  await writeState(state);
  const auto = await autoStartIfReady('load_csv');

  return {
    ok: true,
    state: auto && auto.ok ? auto.state : state,
    imported: withApn.length,
    skippedBlankApn: properties.length - withApn.length,
    autoStarted: Boolean(auto && auto.ok && !auto.halted),
    halted: Boolean(auto && auto.halted),
    reason: auto && auto.reason
  };
}

async function handleRunCommand(command) {
  const state = await readState();

  if (state.properties.length === 0) {
    return { ok: false, error: 'Load a CSV before starting.' };
  }

  if (command === MSG.START) {
    const conn = await getConnection();
    if (conn.connected) state.meta.runTabId = conn.tabId; // pin for the whole run
    if (!conn.connected) {
      return { ok: false, error: `${conn.label}. Open a LandPortal tab first.`, connection: conn };
    }
    if (conn.selectorsConfigured === false) {
      const haltedIndex = state.meta.currentIndex;
      haltCurrentRowForSelectorConfig(state, conn.missingSelectors);
      await writeProperty(haltedIndex, state.properties[haltedIndex], state.meta);
      broadcast('RUN_HALTED', { reason: selectorConfigHaltMessage() });
      return {
        ok: true,
        state,
        halted: true,
        reason: selectorConfigHaltMessage(),
        delivered: false
      };
    }
    state.meta.isRunning = true;
    state.meta.isPaused = false;
    state.meta.startedAt = state.meta.startedAt || new Date().toISOString();
    state.meta.runStartedAt = new Date().toISOString();
    state.meta.processedAtRunStart = state.meta.processed;
    state.meta.finishedAt = '';
    await ensureWatchdog();
  } else if (command === MSG.PAUSE) {
    if (!state.meta.isRunning) return { ok: false, error: 'Nothing is running.' };
    state.meta.isPaused = true;
    await clearWatchdog();
  } else if (command === MSG.RESUME) {
    if (!state.meta.isRunning) return { ok: false, error: 'Nothing is running.' };
    const conn = await getConnection();
    if (conn.connected) state.meta.runTabId = conn.tabId; // pin for the whole run
    if (conn.connected && conn.selectorsConfigured === false) {
      const haltedIndex = state.meta.currentIndex;
      haltCurrentRowForSelectorConfig(state, conn.missingSelectors);
      await writeProperty(haltedIndex, state.properties[haltedIndex], state.meta);
      broadcast('RUN_HALTED', { reason: selectorConfigHaltMessage() });
      return {
        ok: true,
        state,
        halted: true,
        reason: selectorConfigHaltMessage(),
        delivered: false
      };
    }
    state.meta.isPaused = false;
    state.meta.runStartedAt = new Date().toISOString();
    state.meta.processedAtRunStart = state.meta.processed;
    await ensureWatchdog();
  }

  await writeMeta(state.meta);
  const forwarded = await forwardToContent(command);

  if (command === MSG.START || command === MSG.RESUME) {
    runLoop(); // deliberately not awaited — the popup must stay responsive
  }

  return { ok: true, state, delivered: forwarded.delivered };
}

async function autoStartIfReady(source) {
  const prefs = await readPrefs();
  if (!prefs.autoStart) return null;

  const state = await readState();
  if (state.properties.length === 0 ||
      state.meta.isRunning ||
      state.meta.isPaused ||
      state.meta.currentIndex >= state.properties.length) {
    return null;
  }

  const conn = await getConnection();
  if (!conn.connected) return null;

  const res = await handleRunCommand(MSG.START);
  return { ...res, source };
}

async function route(msg) {
  const type = msg && msg.type;

  switch (type) {
    case MSG.GET_STATE:
      return { ok: true, state: await readState(), connection: await getConnection() };

    case MSG.GET_PREFS:
      return { ok: true, prefs: await readPrefs() };

    case MSG.SET_PREFS:
      return { ok: true, prefs: await writePrefs(msg.payload || {}) };

    case MSG.CONNECTION_STATUS:
      return { ok: true, connection: await getConnection() };

    case MSG.LOAD_CSV:
      return handleLoadCsv(msg.payload || {});

    case MSG.START:
    case MSG.PAUSE:
    case MSG.RESUME:
      return handleRunCommand(type);

    case MSG.RESET:
      await clearStoredState();
      return { ok: true, state: await writeState(freshState()) };

    default:
      return { ok: false, error: `Unknown message type: ${String(type)}` };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  route(msg)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
  return true;
});

async function configureSidePanelForTab(tabId, url) {
  if (!chrome.sidePanel || typeof chrome.sidePanel.setOptions !== 'function') return;
  if (!isLandPortalUrl(url)) return;

  try {
    await chrome.sidePanel.setOptions({ tabId, path: 'popup.html', enabled: true });
  } catch (_) {
    // Chrome < 114 or enterprise policy may not expose sidePanel.
  }
}

async function configureSidePanelBehavior() {
  if (!chrome.sidePanel || typeof chrome.sidePanel.setPanelBehavior !== 'function') return;

  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (_) {
    // Popup remains declared as a fallback.
  }
}

if (chrome.tabs && chrome.tabs.onUpdated && chrome.tabs.onUpdated.addListener) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const url = (tab && (tab.url || tab.pendingUrl)) || changeInfo.url || '';
    if (!isLandPortalUrl(url)) return;

    configureSidePanelForTab(tabId, url);
    if (changeInfo.status === 'complete') {
      autoStartIfReady('tab_updated').catch(() => {});
    }
  });
}

if (chrome.alarms && chrome.alarms.onAlarm && chrome.alarms.onAlarm.addListener) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (!alarm || alarm.name !== WATCHDOG_ALARM) return;
    const state = await readState();
    if (state.meta.isRunning && !state.meta.isPaused) {
      runLoop();
    } else {
      await clearWatchdog();
    }
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  await configureSidePanelBehavior();
  const state = await readState();
  if (state.properties.length === 0) await writeState(freshState());
});

configureSidePanelBehavior();
