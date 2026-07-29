/**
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
  + '\nexports.lpClassifyCommercialFields = lpClassifyCommercialFields;')(sandbox);

const {
  lpClassifyFloodText, lpClassifyFloodFields,
  lpClassifyCommercialText, lpClassifyCommercialFields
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
    name: 'present but unrecognised → KEEP',
    fields: [{ label: 'Flood Zone', value: '—' }],
    expect: 'KEEP'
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

console.log(failed === 0 ? '\nAll tests passed.' : `\n${failed} test(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);