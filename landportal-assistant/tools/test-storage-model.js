/**
 * tools/test-storage-model.js
 * Reference tests for the chunked storage MODEL.  node tools/test-storage-model.js
 *
 * The real write path lives inside background.js and is not importable from
 * Node. This file pins down the three behaviours that lose data when they are
 * wrong, using storage-chunks.js plus a reference implementation. If
 * background.js diverges from this, it has a bug.
 */
const path = require('path');
require(path.join(__dirname, '..', 'storage-chunks.js'));

let failed = 0;
const check = (n, c, x) => { if (!c) failed += 1; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

const fake = () => {
  const data = {};
  return {
    data,
    async get(k) { const l = Array.isArray(k) ? k : [k]; const o = {}; for (const x of l) if (x in data) o[x] = data[x]; return o; },
    async set(o) { Object.assign(data, JSON.parse(JSON.stringify(o))); },
    async remove(k) { for (const x of (Array.isArray(k) ? k : [k])) delete data[x]; }
  };
};

const prop = (i) => ({ apn: `APN-${String(i).padStart(5, '0')}`, owner: `O${i}`, address: `${i} St`,
  status: 'pending', reason: '', evidence: '', decidedAt: '', attempts: 0 });

(async () => {
  console.log('legacy migration — a user mid-run must not lose their list');
  {
    const s = fake();
    const props = Array.from({ length: 700 }, (_, i) => prop(i));
    props[41].status = 'DELETE';
    s.data.lpa_state = { properties: props, meta: { total: 700, processed: 42, currentIndex: 42, isRunning: true } };

    const c = migrateLegacyState(s.data.lpa_state);
    const payload = { lpa_index: c.index, lpa_meta: c.meta };
    c.chunks.forEach((ch, i) => { payload[chunkKey(i)] = ch; });
    await s.set(payload);
    await s.remove('lpa_state');

    check('legacy key removed', !('lpa_state' in s.data));
    check('3 chunks written for 700 rows', c.index.chunkCount === 3, `got ${c.index.chunkCount}`);

    const keys = []; for (let i = 0; i < c.index.chunkCount; i += 1) keys.push(chunkKey(i));
    const bag = await s.get(keys);
    const back = reassembleChunks(keys.map((k) => bag[k]), c.index);

    check('all 700 rows survived', back.length === 700, `got ${back.length}`);
    check('order intact', back[0].apn === 'APN-00000' && back[699].apn === 'APN-00699');
    check('a decided row kept its verdict', back[41].status === 'DELETE');
    check('mid-run meta preserved', c.meta.processed === 42 && c.meta.isRunning === true);
  }

  console.log('\nshrinking the list must drop stale chunks');
  {
    const s = fake();
    const big = Array.from({ length: 700 }, (_, i) => prop(i));
    let idx = indexForProperties(big);
    let payload = { lpa_index: idx };
    chunkProperties(big).forEach((ch, i) => { payload[chunkKey(i)] = ch; });
    await s.set(payload);
    check('3 chunk keys exist', Object.keys(s.data).filter((k) => k.startsWith('lpa_props_')).length === 3);

    const small = big.slice(0, 100);
    const newIdx = indexForProperties(small);
    const stale = [];
    for (let i = newIdx.chunkCount; i < idx.chunkCount; i += 1) stale.push(chunkKey(i));
    await s.remove(stale);
    await s.set({ lpa_index: newIdx, [chunkKey(0)]: small });

    const remaining = Object.keys(s.data).filter((k) => k.startsWith('lpa_props_'));
    check('only 1 chunk key remains', remaining.length === 1, remaining.join(','));

    const bag = await s.get([chunkKey(0)]);
    check('no ghost rows from the longer list',
      reassembleChunks([bag[chunkKey(0)]], newIdx).length === 100);
  }

  console.log('\nchunk boundaries');
  {
    check('writing row 249 touches chunk 0', chunkIndexFor(249) === 0);
    check('writing row 250 touches chunk 1', chunkIndexFor(250) === 1);
    const odd = Array.from({ length: 3506 }, (_, i) => prop(i));
    const chunks = chunkProperties(odd);
    check('short final chunk holds the remainder', chunks[chunks.length - 1].length === 6);
    check('round trip is lossless',
      JSON.stringify(reassembleChunks(chunks, indexForProperties(odd))) === JSON.stringify(odd));
  }

  console.log(failed === 0 ? '\nAll tests passed.' : `\n${failed} test(s) FAILED.`);
  process.exit(failed === 0 ? 0 : 1);
})();