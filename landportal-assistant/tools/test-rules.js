/**
 * tools/test-rules.js
 * Unit tests for rules.js. Run from the extension folder:
 *   node tools/test-rules.js
 * No dependencies, no network. Exits non-zero on failure.
 */
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'rules.js'), 'utf8');
// rules.js is written for a content-script global scope, so evaluate it here.
const sandbox = {};
new Function('exports', src
  + '\nexports.lpClassifyFloodText = lpClassifyFloodText;'
  + '\nexports.lpClassifyFloodFields = lpClassifyFloodFields;'
  + '\nexports.lpClassifyCommercialText = lpClassifyCommercialText;'
  + '\nexports.lpClassifyCommercialFields = lpClassifyCommercialFields;'
  + '\nexports.lpClassifyWaterText = lpClassifyWaterText;'
  + '\nexports.lpClassifyWaterFields = lpClassifyWaterFields;'
  + '\nexports.lpClassifyBuildabilityFields = lpClassifyBuildabilityFields;'
  + '\nexports.lpParseAmount = lpParseAmount;'
  + '\nexports.lpClassifyStructureFields = lpClassifyStructureFields;')(sandbox);

const {
  lpClassifyFloodText, lpClassifyFloodFields,
  lpClassifyCommercialText, lpClassifyCommercialFields,
  lpClassifyWaterText, lpClassifyWaterFields,
  lpClassifyBuildabilityFields,
  lpParseAmount, lpClassifyStructureFields
} = sandbox;

// Real strings: FEMA descriptions and the LandPortal panel text from the
// screenshots, plus the near-miss cases that break naive matchers.
const CASES = [
  ['Not in a flood hazard area', 'KEEP'],
  ['Area of minimal flood hazard, usually depicted on FIRMs as above the 500-year flood level. BFEs are not determined.', 'KEEP'],
  ['Zone X', 'KEEP'],
  ['ZONE X (UNSHADED)', 'KEEP'],
  ['Outside the Special Flood Hazard Area', 'KEEP'],
  ['None', 'KEEP'],

  ['Area subject to inundation by the 1-percent-annual-chance flood event. Base flood elevations are shown as derived from detailed hydraulic analyses.', 'DELETE'],
  ['Zone AE', 'DELETE'],
  ['Zone A', 'DELETE'],
  ['Zone AH', 'DELETE'],
  ['Zone AO', 'DELETE'],
  ['Zone VE', 'DELETE'],
  ['Zone V', 'DELETE'],
  ['Special Flood Hazard Area', 'DELETE'],
  ['Floodway', 'DELETE'],
  ['1% annual chance flood', 'DELETE'],
  ['100-year floodplain', 'DELETE'],

  ['', 'UNKNOWN'],
  ['Parcel is landlocked', 'UNKNOWN']
];

let failed = 0;
const check = (name, cond, extra) => {
  if (!cond) failed += 1;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

console.log('lpClassifyFloodText');
for (const [text, expected] of CASES) {
  const got = lpClassifyFloodText(text);
  const ok = got.verdict === expected;
  if (!ok) failed += 1;
  console.log(
    `  ${ok ? 'PASS' : 'FAIL'}  ${String(got.verdict).padEnd(7)} ${String(got.code).padEnd(16)} ${JSON.stringify(text).slice(0, 62)}`
  );
}

// The precedence check that matters most: AE must not be read as A.
console.log('\nprecedence');
const ae = lpClassifyFloodText('Zone AE');
const a = lpClassifyFloodText('Zone A');
const aeOk = ae.code === 'AE';
const aOk = a.code === 'A';
if (!aeOk || !aOk) failed += 1;
console.log(`  ${aeOk ? 'PASS' : 'FAIL'}  "Zone AE" → ${ae.code} (must be AE, not A)`);
console.log(`  ${aOk ? 'PASS' : 'FAIL'}  "Zone A"  → ${a.code}`);

console.log('\nlpClassifyFloodFields');
const multi = [
  {
    name: 'risk in any field wins',
    fields: [
      { label: 'Flood Zone', value: 'Zone X' },
      { label: 'Flood Information', value: 'Zone AE' }
    ],
    expect: 'DELETE'
  },
  {
    name: 'all safe',
    fields: [
      { label: 'Flood Zone', value: 'Zone X' },
      { label: 'Flood Hazard', value: 'Area of minimal flood hazard' }
    ],
    expect: 'KEEP'
  },
  {
    name: 'present but unrecognised -> UNREADABLE',
    fields: [{ label: 'Flood Zone', value: '—' }],
    expect: 'UNREADABLE'
  },
  { name: 'no fields at all → UNREADABLE', fields: [], expect: 'UNREADABLE' }
];

for (const t of multi) {
  const got = lpClassifyFloodFields(t.fields);
  const ok = got.verdict === t.expect;
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${String(got.verdict).padEnd(11)} ${t.name}  [${got.reason}]`);
}

/* ------------------------------- Phase 6 ------------------------------- */

// Real values from the Land Portal and Cape Coral exports.
const COMMERCIAL_CASES = [
  ['Commercial-Vacant Land', true],
  ['Commercial Office (General)', true],
  ['Regional Shopping Center / Mall', true],
  ['C-1', true],
  ['C-2', true],
  ['CC', true],
  ['CORR', true],
  ['Retail Store', true],
  ['Industrial', true],
  ['Mixed-Use', true],

  // Must NOT flag — these are the residential codes in your own data.
  ['Residential-Vacant Land', false],
  ['Single Family Residential', false],
  ['RS-1', false],
  ['RM-2', false],
  ['R1-D', false],
  ['RD-D', false],
  ['RML', false],
  ['R1', false],
  ['RS1', false],
  ['Vacant Residential', false],
  ['', false]
];

console.log('\nlpClassifyCommercialText');
for (const [text, expected] of COMMERCIAL_CASES) {
  const got = lpClassifyCommercialText(text);
  const ok = got.commercial === expected;
  if (!ok) failed += 1;
  console.log(
    `  ${ok ? 'PASS' : 'FAIL'}  ${String(got.commercial).padEnd(5)} ${String(got.code).padEnd(16)} ${JSON.stringify(text)}`
  );
}

console.log('\nlpClassifyCommercialFields');
const COMMERCIAL_MULTI = [
  {
    name: 'commercial in any field flags',
    fields: [
      { label: 'Parcel Use', value: 'Residential-Vacant Land' },
      { label: 'Zoning', value: 'C-2' }
    ],
    expect: true
  },
  {
    name: 'all residential stays clear',
    fields: [
      { label: 'Parcel Use', value: 'Residential-Vacant Land' },
      { label: 'Zoning', value: 'RS-1' }
    ],
    expect: false
  },
  { name: 'no fields found', fields: [], expect: false }
];

for (const t2 of COMMERCIAL_MULTI) {
  const got = lpClassifyCommercialFields(t2.fields);
  const ok = got.commercial === t2.expect;
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${String(got.commercial).padEnd(5)} ${t2.name}  [${got.reason}]`);
}

/* ------------------------------- Phase 8 ------------------------------- */

const WATER_CASES = [
  { label: 'Water Feature type(s)', value: 'Canal', expect: true, code: 'CANAL' },
  { label: 'Water Type', value: 'Lake', expect: true, code: 'LAKE' },
  { label: 'Water Feature', value: 'Yes', expect: true, code: 'YES' },
  { label: 'Water Feature', value: 'No', expect: false, code: 'NO' },
  { label: 'Water Feature', value: '', expect: false, code: 'EMPTY' }
];

console.log('\nlpClassifyWaterText');
for (const t3 of WATER_CASES) {
  const got = lpClassifyWaterText(t3.value, t3.label);
  const ok = got.water === t3.expect && got.code === t3.code;
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${String(got.water).padEnd(5)} ${String(got.code).padEnd(12)} ${t3.label}: ${JSON.stringify(t3.value)}`);
}

console.log('\nlpClassifyWaterFields');
const waterHit = lpClassifyWaterFields([
  { label: 'Water Feature', value: 'Yes' },
  { label: 'Water Feature type(s)', value: 'Canal' }
]);
check('water fields detect canal/yes',
  waterHit.water === true && waterHit.reason === 'water_YES' &&
  waterHit.evidence === 'Water Feature: Yes',
  JSON.stringify(waterHit));
const waterNo = lpClassifyWaterFields([{ label: 'Water Feature', value: 'No' }]);
check('water fields keep No clear',
  waterNo.water === false && waterNo.reason === 'not_water',
  JSON.stringify(waterNo));
const waterEmpty = lpClassifyWaterFields([]);
check('empty water fields are not water',
  waterEmpty.water === false && waterEmpty.reason === 'no_water_field_found',
  JSON.stringify(waterEmpty));

console.log('\nlpClassifyBuildabilityFields');
for (const [v, e] of [['91.07 %','KEEP'], ['50.00 %','DELETE'], ['49.99 %','DELETE'],
                      ['45.93 %','DELETE'], ['31.4 %','DELETE'], ['-','DELETE'], ['','DELETE']]) {
  const got = lpClassifyBuildabilityFields([{ label: 'Buildability total (%)', value: v }]);
  const ok = got.verdict === e;
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${String(got.verdict).padEnd(7)} pct=${String(got.pct).padEnd(6)} "${v}"`);
}

console.log('\nlpClassifyStructureFields');
const F = (o) => Object.entries(o).map(([label, value]) => ({ label, value }));

const STRUCTURE_CASES = [
  ['78 Brunett Ln, house on it', F({
    'Building SqFt': '2060.0', 'Number of Bedrooms': '0', 'Number of Baths': '2',
    'Structure Year Built': '2004', 'Improvement Value': '-',
    'Total Market Value': '$266,447.00', 'Land Market Value': '$53,500.00' }), 'DELETE'],
  ['1979 house, 3 bed 2 bath', F({
    'Building SqFt': '2674.0', 'Number of Bedrooms': '3', 'Number of Baths': '2',
    'Structure Year Built': '1979', 'Improvement Value': '-' }), 'DELETE'],
  ['Lee County vacant lot', F({
    'Building SqFt': '0.0', 'Number of Bedrooms': '0', 'Number of Baths': '-',
    'Structure Year Built': '-', 'Improvement Value': '-',
    'Total Market Value': '$21,803.00', 'Land Market Value': '$21,803.00' }), 'KEEP'],
  ['zero sqft but a year built - not clean', F({
    'Building SqFt': '0.0', 'Structure Year Built': '1962' }), 'DELETE'],
  ['sqft blank, nothing else - review, NOT keep', F({
    'Building SqFt': '-', 'Structure Year Built': '-' }), 'UNKNOWN'],
  ['sqft blank but values diverge', F({
    'Building SqFt': '-', 'Structure Year Built': '-',
    'Total Market Value': '$266,447.00', 'Land Market Value': '$53,500.00' }), 'DELETE'],
  ['section never rendered', [], 'UNKNOWN']
];

for (const [name, fields, expect] of STRUCTURE_CASES) {
  const got = lpClassifyStructureFields(fields);
  const ok = got.verdict === expect;
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${String(got.verdict).padEnd(7)} ${String(got.reason).padEnd(28)} ${name}`);
}

// The comma trap: $266,447.00 must not parse as 266.447.
check('money parses past thousands separators',
  lpParseAmount('$266,447.00') === 266447, String(lpParseAmount('$266,447.00')));

console.log(failed === 0 ? '\nAll tests passed.' : `\n${failed} test(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
