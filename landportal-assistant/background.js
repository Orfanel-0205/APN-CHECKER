'use strict';

/**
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

const STORAGE_KEY = 'lpa_state';

const MSG = {
  GET_STATE: 'GET_STATE',
  LOAD_CSV: 'LOAD_CSV',
  CONNECTION_STATUS: 'CONNECTION_STATUS',
  PING: 'PING',
  SEARCH_APN: 'SEARCH_APN',
  OPEN_RESULT: 'OPEN_RESULT',
  AWAIT_DETAILS: 'AWAIT_DETAILS',
  AWAIT_SEARCH_PAGE: 'AWAIT_SEARCH_PAGE',
  INSPECT_FLOOD: 'INSPECT_FLOOD',
  INSPECT_COMMERCIAL: 'INSPECT_COMMERCIAL',
  START: 'START',
  PAUSE: 'PAUSE',
  RESUME: 'RESUME',
  RESET: 'RESET'
};

/* ------------------------------------------------------------------- state */

function freshState() {
  return {
    properties: [],
    meta: { total: 0, processed: 0, currentIndex: 0, isRunning: false, isPaused: false }
  };
}

async function readState() {
  const bag = await chrome.storage.local.get(STORAGE_KEY);
  const raw = bag[STORAGE_KEY];

  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.properties)) {
    return freshState();
  }

  const properties = raw.properties.map((p) => ({
    apn: String((p && p.apn) || ''),
    owner: String((p && p.owner) || ''),
    address: String((p && p.address) || ''),
    status: String((p && p.status) || 'pending'),
    reason: String((p && p.reason) || ''),
    evidence: String((p && p.evidence) || ''),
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
      isPaused: Boolean(meta.isPaused)
    }
  };
}

async function writeState(state) {
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
  return state;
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

/**
 * Re-inject after an extension reload, which orphans content scripts in tabs
 * that were already open. Fails quietly on restricted pages.
 */
async function injectContent(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['selectors.js', 'rules.js', 'content.js']
    });
    return true;
  } catch (_) {
    return false;
  }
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

  return {
    connected: true,
    dot: 'ready',
    label: 'Connected',
    host: hostOf(url),
    tabId: tab.id,
    readyState: pong.readyState || ''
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

/* ------------------------------------------------------- one full property */

/**
 * Search → pick the matching result → open it → confirm the details page →
 * come back to search. Returns a status/reason/evidence triple; it never
 * throws and never halts the run on its own.
 */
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
      evidence = `no flood field matched on ${flood.href || ''}`;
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
      fieldsFound: flood.fieldsFound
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

let looping = false;

const STEP_TIMEOUT_MS = 20000;   // must exceed the content script's own 15s
const NAV_TIMEOUT_MS = 20000;    // waiting for a tab to finish loading
const LP_NAV_RETRIES = 3;        // mirrors selectors.js; background can't read that file
const STEP_GAP_MS = 400;         // courtesy pause between APNs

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
        await writeState(state);
        broadcast('RUN_FINISHED', { total: meta.total, processed: meta.processed });
        break;
      }

      const conn = await getConnection();
      if (!conn.connected) {
        meta.isPaused = true;
        await writeState(state);
        broadcast('RUN_HALTED', { reason: conn.label });
        break;
      }

      const property = state.properties[meta.currentIndex];
      broadcast('STEP_STARTED', { index: meta.currentIndex, apn: property.apn });

      // A failed APN is recorded and stepped over — it never halts the run.
      const outcome = await processProperty(conn.tabId, property.apn);
      property.status = outcome.status;
      property.reason = outcome.reason;
      property.evidence = outcome.evidence;
      property.decidedAt = new Date().toISOString();

      meta.processed += 1;
      meta.currentIndex += 1;

      await writeState(state);
      broadcast('STEP_DONE', {
        index: meta.currentIndex - 1,
        apn: property.apn,
        status: property.status,
        reason: property.reason,
        processed: meta.processed,
        total: meta.total
      });

      // Stop immediately on a misconfiguration rather than burning the list.
      if (property.reason === 'selectors_not_configured' ||
          property.reason === 'nav_selectors_not_configured') {
        const fresh = await readState();
        fresh.meta.isRunning = false;
        fresh.meta.isPaused = false;
        await writeState(fresh);
        broadcast('RUN_HALTED', { reason: `selectors.js is not configured (${property.reason})` });
        break;
      }

      await new Promise((r) => setTimeout(r, STEP_GAP_MS));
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
    decidedAt: ''
  }));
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
      isPaused: false
    }
  };

  await writeState(state);

  return {
    ok: true,
    state,
    imported: withApn.length,
    skippedBlankApn: properties.length - withApn.length
  };
}

async function handleRunCommand(command) {
  const state = await readState();

  if (state.properties.length === 0) {
    return { ok: false, error: 'Load a CSV before starting.' };
  }

  if (command === MSG.START) {
    const conn = await getConnection();
    if (!conn.connected) {
      return { ok: false, error: `${conn.label}. Open a LandPortal tab first.`, connection: conn };
    }
    state.meta.isRunning = true;
    state.meta.isPaused = false;
  } else if (command === MSG.PAUSE) {
    if (!state.meta.isRunning) return { ok: false, error: 'Nothing is running.' };
    state.meta.isPaused = true;
  } else if (command === MSG.RESUME) {
    if (!state.meta.isRunning) return { ok: false, error: 'Nothing is running.' };
    state.meta.isPaused = false;
  }

  await writeState(state);
  const forwarded = await forwardToContent(command);

  if (command === MSG.START || command === MSG.RESUME) {
    runLoop(); // deliberately not awaited — the popup must stay responsive
  }

  return { ok: true, state, delivered: forwarded.delivered };
}

async function route(msg) {
  const type = msg && msg.type;

  switch (type) {
    case MSG.GET_STATE:
      return { ok: true, state: await readState(), connection: await getConnection() };

    case MSG.CONNECTION_STATUS:
      return { ok: true, connection: await getConnection() };

    case MSG.LOAD_CSV:
      return handleLoadCsv(msg.payload || {});

    case MSG.START:
    case MSG.PAUSE:
    case MSG.RESUME:
      return handleRunCommand(type);

    case MSG.RESET:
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

chrome.runtime.onInstalled.addListener(async () => {
  const bag = await chrome.storage.local.get(STORAGE_KEY);
  if (!bag[STORAGE_KEY]) await writeState(freshState());
});