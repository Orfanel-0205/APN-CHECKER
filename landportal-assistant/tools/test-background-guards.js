/**
 * tools/test-background-guards.js
 * Unit tests for background.js selector guard behaviour.
 *   node tools/test-background-guards.js
 *
 * WHAT BROKE, AND WHY THIS FILE CHANGED
 * ─────────────────────────────────────
 * Two shifts in background.js left the old harness testing nothing:
 *
 *  1. CHUNKED STORAGE. State no longer lives under a single 'lpa_state' key.
 *     readState() asks for ['lpa_index','lpa_meta'] as an ARRAY, and the old
 *     fake's `get: async (key) => ({ [key]: storage[key] })` returned an object
 *     keyed "lpa_index,lpa_meta" — so the index was always undefined and every
 *     phase saw an empty property list. The fake also had no remove().
 *
 *  2. THE PINNED TAB. runLoop() calls getRunConnection(meta), which reads
 *     meta.runTabId and chrome.tabs.get(). With no pinned id the loop reports
 *     "No tab was pinned", pauses, and breaks before touching a row. The seed
 *     below sets runTabId, and the chrome stub gains tabs.get().
 *
 * REQUIRES the getRunConnection() patch that restores selectorsConfigured.
 * Without it conn.selectorsConfigured is undefined, the guard branch in
 * runLoop is unreachable, and the first phase below will fail — which is the
 * point: that branch is what stops a misconfiguration from burning the list.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failed = 0;
const check = (name, cond, extra) => {
  if (!cond) failed += 1;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

const broadcasts = [];
const tabMessages = [];

const emptySelectorsJs = `
  /* Example only:
     searchInput: ['#example']
  */
  const LP_SELECTORS = {
    searchInput: [],
    searchButton: [],
    searchModeDropdown: [],
    resultsContainer: [],
    resultRow: [],
    resultRowApn: [],
    detailsRoot: [],
    detailsApn: []
  };
  const LP_SUBMIT_STRATEGY = 'click';
`;

/**
 * Mirrors the `required` list inside missingSelectorKeysFromSource().
 * If you ever drop searchModeDropdown from that list, drop it here too.
 */
const EXPECTED_MISSING = [
  'searchInput',
  'searchModeDropdown',
  'detailsRoot',
  'searchButton'
];

/* ------------------------------------------------------- storage fake ---- */

const storage = {};

const local = {
  get: async (keys) => {
    const list = Array.isArray(keys) ? keys : [keys];
    const out = {};
    for (const k of list) if (k in storage) out[k] = storage[k];
    return out;
  },
  set: async (bag) => { Object.assign(storage, JSON.parse(JSON.stringify(bag))); },
  remove: async (keys) => {
    for (const k of (Array.isArray(keys) ? keys : [keys])) delete storage[k];
  }
};

/** Two pending rows, already in chunked form, with a tab pinned. */
function seed(isRunning) {
  for (const k of Object.keys(storage)) delete storage[k];
  storage.lpa_index = { chunkSize: 250, chunkCount: 1, total: 2 };
  storage.lpa_meta = {
    total: 2, processed: 0, currentIndex: 0,
    isRunning, isPaused: false, runTabId: 7
  };
  storage.lpa_props_0 = [
    { apn: 'A-1', owner: 'Alpha', address: '1 First St', status: 'pending', reason: '', evidence: '', decidedAt: '' },
    { apn: 'A-2', owner: 'Bravo', address: '2 Second St', status: 'pending', reason: '', evidence: '', decidedAt: '' }
  ];
}

/* --------------------------------------------------------- chrome stub ---- */

const TAB = { id: 7, url: 'https://app.landportal.com/search' };

const chrome = {
  storage: { local },
  tabs: {
    query: async () => [TAB],
    // getRunConnection() needs this; rejecting for any other id models a
    // closed tab, which is the case the pinned-tab logic exists to detect.
    get: async (id) => {
      if (id === TAB.id) return TAB;
      throw new Error('No tab with id ' + id);
    },
    sendMessage: async (_tabId, msg) => {
      tabMessages.push(msg);
      return { ok: true, selectorsConfigured: true, missingSelectors: [] };
    },
    onUpdated: { addListener: () => {}, removeListener: () => {} }
  },
  scripting: { executeScript: async () => [] },
  alarms: {
    create: () => {},
    clear: () => {},
    onAlarm: { addListener: () => {} }
  },
  runtime: {
    getURL: (file) => `chrome-extension://test/${file}`,
    sendMessage: (msg) => {
      broadcasts.push(msg);
      return { catch: () => {} };
    },
    onMessage: { addListener: () => {} },
    onInstalled: { addListener: () => {} }
  }
};

/* ------------------------------------------------------------- context ---- */

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const src = [
  read('storage-chunks.js'),
  read('pacing.js'),
  read('exporter.js'),
  read('background.js')
].join('\n');

const context = {
  chrome,
  console,
  fetch: async () => ({ ok: true, text: async () => emptySelectorsJs }),
  setTimeout,
  clearTimeout,
  URL
};

vm.createContext(context);
vm.runInContext(src, context);

/** stateCache is a closed-over `let`; clearStoredState() is what resets it. */
async function reset(isRunning) {
  await context.clearStoredState();
  seed(isRunning);
  broadcasts.length = 0;
  tabMessages.length = 0;
}

/* ================================== run =================================== */

(async () => {
  console.log('selector configuration guard');
  check('selector config reasons are fatal',
    context.isSelectorConfigurationFailure('selectors_not_configured') &&
    context.isSelectorConfigurationFailure('nav_selectors_not_configured'));
  check('ordinary search failures are not fatal',
    !context.isSelectorConfigurationFailure('result_timeout'));
  check('packaged selector source detects empty arrays despite comment examples',
    JSON.stringify(context.missingSelectorKeysFromSource(emptySelectorsJs)) ===
    JSON.stringify(EXPECTED_MISSING));

  console.log('\nrunLoop halts on an unconfigured selectors.js');
  await reset(true);
  await context.runLoop();

  let state = await context.readState();
  check('only one row processed', state.meta.processed === 1, `got ${state.meta.processed}`);
  check('cursor advances to row 2', state.meta.currentIndex === 1, `got ${state.meta.currentIndex}`);
  check('run is stopped',
    state.meta.isRunning === false && state.meta.isPaused === false,
    JSON.stringify(state.meta));
  check('first row marked search_failed/selectors_not_configured',
    state.properties[0].status === 'search_failed' &&
    state.properties[0].reason === 'selectors_not_configured',
    JSON.stringify(state.properties[0]));
  check('second row remains pending',
    state.properties[1].status === 'pending' && state.properties[1].reason === '',
    JSON.stringify(state.properties[1]));
  check('halt message broadcast',
    broadcasts.some((msg) => msg.type === 'RUN_HALTED' &&
      /selectors\.js is not configured/.test(msg.payload && msg.payload.reason)));
  check('the halt survived the write, not just the cache',
    storage.lpa_props_0[0].reason === 'selectors_not_configured',
    JSON.stringify(storage.lpa_props_0[0]));

  console.log('\nstart preflight');
  await reset(false);

  const res = await context.handleRunCommand('START');
  state = await context.readState();
  check('START returns halted state', res.ok && res.halted === true, JSON.stringify(res));
  check('START preflight processes one row', state.meta.processed === 1,
    `got ${state.meta.processed}`);
  check('START preflight leaves run stopped',
    state.meta.isRunning === false && state.meta.isPaused === false,
    JSON.stringify(state.meta));
  check('START preflight does not forward START or SEARCH_APN',
    !tabMessages.some((msg) => msg.type === 'START' || msg.type === 'SEARCH_APN'),
    JSON.stringify(tabMessages));

  console.log('\npinned tab is what the loop follows, not window focus');
  await reset(true);
  storage.lpa_meta.runTabId = 999;          // pinned tab has since been closed
  await context.runLoop();
  state = await context.readState();
  check('a closed pinned tab pauses instead of processing rows',
    state.meta.isPaused === true && state.meta.processed === 0,
    JSON.stringify(state.meta));
  check('and says why',
    broadcasts.some((m) => m.type === 'RUN_HALTED' && /closed/i.test(m.payload.reason)),
    JSON.stringify(broadcasts.filter((m) => m.type === 'RUN_HALTED').map((m) => m.payload.reason)));

  console.log(failed === 0 ? '\nAll tests passed.' : `\n${failed} test(s) FAILED.`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
