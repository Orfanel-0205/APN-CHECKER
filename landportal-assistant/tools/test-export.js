/**
 * tools/test-export.js
 * Unit tests for exporter.js.  node tools/test-export.js
 */
const path = require('path');
const {
  LP_EXPORT_COLUMNS, LP_EXPORT_CATEGORIES, lpExportRows, lpExportRowsForCategory,
  lpExportCounts, lpUnresolvedProperties
} = require(path.join(__dirname, '..', 'exporter.js'));

let failed = 0;
const check = (name, cond, extra) => {
  if (!cond) failed += 1;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

// Deliberately interleaved so a stable filter is provable.
const props = [
  { apn: 'A-1', owner: 'Alpha', address: '1 First St',  status: 'KEEP',              reason: 'flood_zone_X',  evidence: 'Flood Zone: Zone X', decidedAt: '2026-07-30T10:00:00Z' },
  { apn: 'A-2', owner: 'Bravo', address: '2 Second St', status: 'DELETE',            reason: 'flood_zone_AE', evidence: 'Flood Zone: Zone AE', decidedAt: '2026-07-30T10:01:00Z' },
  { apn: 'A-3', owner: 'Charlie', address: '3 Third St', status: 'COMMERCIAL_REVIEW', reason: 'commercial_ZONE_C', evidence: 'Zoning: C-2', decidedAt: '' },
  { apn: 'A-4', owner: 'Delta', address: '4 Fourth St', status: 'DELETE',            reason: 'flood_zone_VE', evidence: 'Flood Zone: Zone VE', decidedAt: '2026-07-30T10:03:00Z' },
  { apn: 'A-5', owner: 'Echo',  address: '5 Fifth St',  status: 'KEEP',              reason: 'flood_zone_X',  evidence: 'Flood Zone: Zone X', decidedAt: '2026-07-30T10:04:00Z' },
  { apn: 'A-6', owner: 'Fox',   address: '6 Sixth St',  status: 'WATER_REVIEW',      reason: 'water_CANAL',   evidence: 'Water Feature type(s): Canal', decidedAt: '2026-07-30T10:05:00Z' },
  { apn: 'A-7', owner: 'Golf',  address: '7 Seventh St', status: 'search_failed',    reason: 'no_results',    evidence: '', decidedAt: '' },
  { apn: 'A-8', owner: 'Hotel', address: '8 Eighth St', status: 'pending',           reason: '',              evidence: '', decidedAt: '' }
];

console.log('column order');
check('exactly the seven spec columns, in order',
  JSON.stringify(LP_EXPORT_COLUMNS) ===
  JSON.stringify(['Owner','APN','Property Address','Decision','Reason','Evidence','Timestamp']));

console.log('\nrow building');
const del = lpExportRows(props, ['DELETE'], 'FALLBACK');
check('delete.csv has 2 rows', del.length === 2, `got ${del.length}`);
check('import order preserved (A-2 before A-4)',
  del[0].APN === 'A-2' && del[1].APN === 'A-4', del.map(r => r.APN).join(','));
check('row keys match column order',
  JSON.stringify(Object.keys(del[0])) === JSON.stringify(LP_EXPORT_COLUMNS));
check('owner / address / reason / evidence mapped',
  del[0].Owner === 'Bravo' && del[0]['Property Address'] === '2 Second St'
  && del[0].Reason === 'flood_zone_AE' && del[0].Evidence === 'Flood Zone: Zone AE');

const keep = lpExportRows(props, ['KEEP'], 'FALLBACK');
check('keep.csv has 2 rows, order A-1 then A-5',
  keep.length === 2 && keep[0].APN === 'A-1' && keep[1].APN === 'A-5');

const unresolvedCat = LP_EXPORT_CATEGORIES.find((c) => c.key === 'unresolved');
const unresolvedRows = lpExportRowsForCategory(props, unresolvedCat, 'FALLBACK');
check('a commercial row is routed to unresolved.csv',
  unresolvedRows.some((r) => r.APN === 'A-3' && r.Decision === 'COMMERCIAL_REVIEW'),
  unresolvedRows.map((r) => r.APN).join(','));
const commercialRow = unresolvedRows.find((r) => r.APN === 'A-3');
check('missing decidedAt falls back to export time', commercialRow.Timestamp === 'FALLBACK');
check('present decidedAt is kept', del[0].Timestamp === '2026-07-30T10:01:00Z');

const water = lpExportRows(props, ['WATER_REVIEW'], 'FALLBACK');
check('water_review.csv has 1 row', water.length === 1 && water[0].APN === 'A-6');

check('unresolved.csv has search_failed and pending rows',
  unresolvedRows.some((r) => r.APN === 'A-7' && r.Decision === 'search_failed') &&
  unresolvedRows.some((r) => r.APN === 'A-8' && r.Decision === 'pending'),
  unresolvedRows.map((r) => r.APN).join(','));

console.log('\ncategory counts');
const counts = lpExportCounts(props);
check('delete=2 water=1 keep=2 unresolved=3',
  counts.delete === 2 && counts.water === 1 && counts.keep === 2 && counts.unresolved === 3,
  JSON.stringify(counts));

console.log('\nunresolved rows are surfaced, not dropped');
const un = lpUnresolvedProperties(props);
check('3 unresolved (commercial review, search_failed, pending)', un.length === 3, un.map(p => p.status).join(','));
check('counts.unresolved agrees', counts.unresolved === 3);
check('every property lands in exactly one bucket',
  del.length + keep.length + water.length + unresolvedRows.length === props.length,
  `${del.length}+${keep.length}+${water.length}+${unresolvedRows.length} vs ${props.length}`);

console.log('\nedge cases');
check('empty input yields no rows', lpExportRows([], ['DELETE'], 'X').length === 0);
check('null input does not throw', lpExportRows(null, ['DELETE'], 'X').length === 0);

const buildReview = [{ apn: 'B-1', owner: 'Build', address: '9 Ninth St', status: 'BUILDABILITY_REVIEW',
  reason: 'no_buildability_field_found', evidence: 'buildability unread', decidedAt: '' }];
check('BUILDABILITY_REVIEW is written to unresolved.csv',
  lpExportRowsForCategory(buildReview, unresolvedCat, 'FALLBACK').length === 1);
const structureReview = [{ apn: 'S-1', owner: 'Struct', address: '10 Tenth St', status: 'STRUCTURE_REVIEW',
  reason: 'structure_sqft_blank', evidence: 'structure unread', decidedAt: '' }];
check('STRUCTURE_REVIEW is written to unresolved.csv',
  lpExportRowsForCategory(structureReview, unresolvedCat, 'FALLBACK').length === 1);

console.log(failed === 0 ? '\nAll tests passed.' : `\n${failed} test(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
