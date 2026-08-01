/**
 * Scale soak test.  node tools/test-soak.js
 *
 * Drives 3,506 synthetic rows through the chunked-storage model and the export
 * shaper. Pure Node — no Chrome, no LandPortal, a few seconds to run.
 *
 * WHAT THIS PROVES
 *   the data model holds at full list size: write cost stays flat per row,
 *   order survives, storage stays small, a crash resumes cleanly, and every
 *   row lands in exactly one output file.
 *
 * WHAT THIS DOES NOT PROVE
 *   that background.js implements this model correctly. The chunked write path
 *   now lives inside background.js and is not importable from Node. Treat the
 *   numbers below as the reference the real implementation must match.
 */
const path = require('path');
const root = path.join(__dirname, '..');
require(path.join(root, 'storage-chunks.js'));
const E = require(path.join(root, 'exporter.js'));

const TOTAL = 3506;
let failed = 0;
const check = (name, cond, extra) => {
  if (!cond) failed += 1;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

/* ---------------------------- fake chrome.storage ------------------------ */

function fakeStorage() {
  const data = {};
  let setCalls = 0;
  let bytesWritten = 0;
  return {
    data,
    get stats() { return { setCalls, bytesWritten }; },
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (k in data) out[k] = data[k];
      return out;
    },
    async set(obj) {
      setCalls += 1;
      const json = JSON.stringify(obj);
      bytesWritten += json.length;
      Object.assign(data, JSON.parse(json));
    },
    async remove(keys) {
      for (const k of (Array.isArray(keys) ? keys : [keys])) delete data[k];
    }
  };
}

/* ------------------------------- fixtures -------------------------------- */

/** Deterministic status mix that mirrors a real Lehigh Acres run. */
function fakeOutcome(i) {
  const r = i % 100;
  if (r < 80) return { status: 'KEEP', reason: 'flood_zone_X', evidence: 'FEMA Flood Zone: Not in a flood hazard area' };
  if (r < 92) return { status: 'DELETE', reason: 'flood_zone_AE', evidence: 'FEMA Flood Zone: Area subject to inundation by the 1-percent-annual-chance flood event.' };
  if (r < 96) return { status: 'WATER_REVIEW', reason: 'water_CANAL', evidence: 'Water Feature type(s): Canal' };
  if (r < 97) return { status: 'COMMERCIAL_REVIEW', reason: 'commercial_ZONE_C', evidence: 'Zoning Code: C-2' };
  if (r < 99) return { status: 'search_failed', reason: 'result_timeout', evidence: 'no change in 15000ms' };
  return { status: 'no_results', reason: 'no_results', evidence: 'empty-state element rendered' };
}

const makeProps = () => Array.from({ length: TOTAL }, (_, i) => ({
  apn: `19-44-26-L3-${String(40000 + i).padStart(5, '0')}.0200`,
  owner: `OWNER ${i} FAMILY TRUST`,
  address: `${1000 + i} ALASKA AVE`,
  status: 'pending', reason: '', evidence: '', decidedAt: '', attempts: 0
}));

/* ------------------- reference chunked write implementation -------------- */

async function writeAll(store, props, meta) {
  const index = indexForProperties(props);
  const payload = { lpa_index: index, lpa_meta: meta };
  chunkProperties(props).forEach((c, i) => { payload[chunkKey(i)] = c; });
  await store.set(payload);
  return index;
}

async function writeRow(store, props, index, i, meta) {
  const c = chunkIndexFor(i, index.chunkSize);
  const start = c * index.chunkSize;
  await store.set({
    [chunkKey(c)]: props.slice(start, start + index.chunkSize),
    lpa_meta: meta
  });
}

async function readAll(store, index) {
  const keys = [];
  for (let i = 0; i < index.chunkCount; i += 1) keys.push(chunkKey(i));
  const bag = await store.get(keys);
  return reassembleChunks(keys.map((k) => bag[k] || []), index);
}

/* ================================= run =================================== */

(async () => {
  console.log(`soak: ${TOTAL} rows\n`);

  const store = fakeStorage();
  const props = makeProps();
  const meta = { total: TOTAL, processed: 0, currentIndex: 0, isRunning: true, isPaused: false };

  const index = await writeAll(store, props, meta);
  const loadCalls = store.stats.setCalls;

  console.log('the run');
  const t0 = Date.now();
  for (let i = 0; i < TOTAL; i += 1) {
    const o = fakeOutcome(i);
    props[i] = { ...props[i], ...o, decidedAt: new Date(1e12 + i * 3000).toISOString(), attempts: 1 };
    meta.processed = i + 1;
    meta.currentIndex = i + 1;
    await writeRow(store, props, index, i, meta);
  }
  const elapsed = Date.now() - t0;

  const rowCalls = store.stats.setCalls - loadCalls;
  check('one storage.set per row', rowCalls === TOTAL, `${rowCalls} calls for ${TOTAL} rows`);
  check('chunk writes stay within 2x row count', rowCalls <= TOTAL * 2);
  check('every row decided', props.every((p) => p.status !== 'pending'));
  check(`completed in under 10s of pure CPU`, elapsed < 10000, `${elapsed}ms`);

  console.log('\nstorage footprint');
  const stored = JSON.stringify(store.data).length;
  check('resident storage under 8 MB', stored < 8 * 1024 * 1024, `${(stored / 1024 / 1024).toFixed(2)} MB`);

  const perRow = store.stats.bytesWritten / TOTAL;
  check('per-row write payload under 100 KB', perRow < 100 * 1024, `${(perRow / 1024).toFixed(1)} KB/row`);

  const naive = JSON.stringify(props).length * TOTAL;
  const saved = 1 - (store.stats.bytesWritten / naive);
  console.log(`         chunked total ${(store.stats.bytesWritten / 1024 / 1024).toFixed(0)} MB `
    + `vs whole-blob ${(naive / 1024 / 1024 / 1024).toFixed(1)} GB — ${(saved * 100).toFixed(1)}% less written`);

  console.log('\norder and integrity');
  const reread = await readAll(store, index);
  check('all rows read back', reread.length === TOTAL, `${reread.length}`);
  check('import order preserved exactly',
    reread.every((p, i) => p.apn === props[i].apn));
  check('no row lost its verdict', reread.every((p) => p.status !== 'pending'));

  console.log('\ncrash at row 1,750 and resume');
  {
    const s2 = fakeStorage();
    const p2 = makeProps();
    const m2 = { total: TOTAL, processed: 0, currentIndex: 0, isRunning: true, isPaused: false };
    const idx2 = await writeAll(s2, p2, m2);

    for (let i = 0; i < 1750; i += 1) {
      p2[i] = { ...p2[i], ...fakeOutcome(i), attempts: 1 };
      m2.processed = i + 1; m2.currentIndex = i + 1;
      await writeRow(s2, p2, idx2, i, m2);
    }

    // Worker evicted: in-memory state gone, storage is all we have.
    const recovered = await readAll(s2, idx2);
    const recoveredMeta = (await s2.get('lpa_meta')).lpa_meta;
    check('resumes from currentIndex', recoveredMeta.currentIndex === 1750, `${recoveredMeta.currentIndex}`);
    check('rows before the crash survived',
      recovered.slice(0, 1750).every((p) => p.status !== 'pending'));
    check('rows after the crash are untouched',
      recovered.slice(1750).every((p) => p.status === 'pending'));

    for (let i = recoveredMeta.currentIndex; i < TOTAL; i += 1) {
      recovered[i] = { ...recovered[i], ...fakeOutcome(i), attempts: 1 };
      m2.processed = i + 1; m2.currentIndex = i + 1;
      await writeRow(s2, recovered, idx2, i, m2);
    }

    const final = await readAll(s2, idx2);
    check('no duplicated or skipped rows after resume',
      final.length === TOTAL && new Set(final.map((p) => p.apn)).size === TOTAL);
    check('every row decided after resume', final.every((p) => p.status !== 'pending'));
  }

  console.log('\nexport buckets');
  const counts = E.lpExportCounts(props);
  const catTotal = E.LP_EXPORT_CATEGORIES.reduce((n, c) => n + counts[c.key], 0);
  console.log(`         ${E.LP_EXPORT_CATEGORIES.map((c) => `${c.key}=${counts[c.key]}`).join('  ')}`);
  check('every row lands in exactly one category', catTotal === TOTAL, `${catTotal} of ${TOTAL}`);
  check('unresolved is non-zero, so the gap is visible', counts.unresolved > 0);

  // The count and the file must agree, or rows are reported and then dropped.
  for (const cat of E.LP_EXPORT_CATEGORIES) {
    const rows = typeof E.lpExportRowsForCategory === 'function'
      ? E.lpExportRowsForCategory(props, cat, 'X')
      : E.lpExportRows(props, cat.statuses, 'X');
    check(`${cat.file}: count matches rows written`, rows.length === counts[cat.key],
      `count ${counts[cat.key]} vs rows ${rows.length}`);
  }

  // A status nobody anticipated must still reach unresolved.csv.
  {
    const odd = props.slice(0, 10).map((p, i) => (i === 3 ? { ...p, status: 'some_future_status' } : p));
    const c = E.lpExportCounts(odd);
    const rows = typeof E.lpExportRowsForCategory === 'function'
      ? E.lpExportRowsForCategory(odd, E.LP_EXPORT_CATEGORIES.find((x) => x.key === 'unresolved'), 'X')
      : [];
    check('an unknown status is counted AND written', c.unresolved === rows.length && rows.length > 0,
      `count ${c.unresolved} vs rows ${rows.length}`);
  }

  const del = E.lpExportRows(props, ['DELETE'], 'X');
  check('delete.csv preserves import order',
    del.every((r, i, a) => i === 0 || a[i - 1].APN < r.APN));
  check('every export row carries evidence', del.every((r) => r.Evidence.length > 0));
  check('column order is the seven spec columns',
    JSON.stringify(Object.keys(del[0])) === JSON.stringify(E.LP_EXPORT_COLUMNS));

  console.log(failed === 0 ? '\nAll tests passed.' : `\n${failed} test(s) FAILED.`);
  process.exit(failed === 0 ? 0 : 1);
})();