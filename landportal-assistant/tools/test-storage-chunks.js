/**
 * tools/test-storage-chunks.js
 * Unit tests for storage-chunks.js. Run from the extension folder:
 *   node tools/test-storage-chunks.js
 */
const path = require('path');
const {
  chunkIndexFor,
  chunkProperties,
  indexForProperties,
  migrateLegacyState,
  reassembleChunks
} = require(path.join(__dirname, '..', 'storage-chunks.js'));

let failed = 0;
const check = (name, cond, extra) => {
  if (!cond) failed += 1;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

const makeProps = (count) => Array.from({ length: count }, (_, i) => ({
  apn: `APN-${String(i).padStart(4, '0')}`,
  owner: `Owner ${i}`,
  address: `${i} Test Ave`,
  status: i % 2 ? 'KEEP' : 'pending',
  reason: `reason_${i}`,
  evidence: `evidence_${i}`,
  decidedAt: `2026-07-30T00:${String(i % 60).padStart(2, '0')}:00Z`,
  attempts: i % 3
}));

console.log('chunk maths');
const props3500 = makeProps(3500);
const chunks3500 = chunkProperties(props3500);
check('3,500 rows produce 14 chunks of 250', chunks3500.length === 14);
check('first chunk has 250 rows', chunks3500[0].length === 250);
check('last even chunk has 250 rows', chunks3500[13].length === 250);
check('chunkIndexFor boundaries',
  chunkIndexFor(0) === 0 && chunkIndexFor(249) === 0 && chunkIndexFor(250) === 1);

console.log('\nreassembly');
const index3500 = indexForProperties(props3500);
check('reassembled rows preserve order',
  JSON.stringify(reassembleChunks(chunks3500, index3500)) === JSON.stringify(props3500));

const props3506 = makeProps(3506);
const chunks3506 = chunkProperties(props3506);
check('3,506 rows produce 15 chunks', chunks3506.length === 15);
check('short final chunk has 6 rows', chunks3506[14].length === 6);
check('non-multiple reassembly preserves final row',
  reassembleChunks(chunks3506, indexForProperties(props3506))[3505].apn === 'APN-3505');

console.log('\nlegacy migration');
const legacy = {
  properties: makeProps(503),
  meta: { total: 503, processed: 17, currentIndex: 17, isRunning: true, isPaused: false }
};
const migrated = migrateLegacyState(legacy);
check('legacy migration chunk count', migrated.index.chunkCount === 3, JSON.stringify(migrated.index));
check('legacy migration preserves meta', migrated.meta.processed === 17 && migrated.meta.currentIndex === 17);
check('legacy migration preserves order and fields',
  JSON.stringify(reassembleChunks(migrated.chunks, migrated.index)) === JSON.stringify(legacy.properties));

console.log(failed === 0 ? '\nAll tests passed.' : `\n${failed} test(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
