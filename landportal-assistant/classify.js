// classify.js v2 — decision rules for the LandPortal APN sweep.
// Pure functions, no DOM. Feed it the record from panel-read.js extractRecord().
//
// v2 changes, all driven by the live panel dump:
//   * FEMA field emits normalised phrases ("Not in a flood hazard area"),
//     not just codes or FEMA prose. v1 returned null on those -> everything REVIEW.
//   * FEMA Coverage (%) is numeric and unambiguous. It is now the primary
//     flood signal; the text field is corroboration.
//   * Parcel Use Code 8001 = Residential-Vacant Land. LandPortal does NOT use
//     Florida DOR numbering, so v1's "codes 10-49 are commercial" test was
//     wrong and could misfire on codes starting 01-04. Removed. Classification
//     runs off Parcel Use Description; the code is recorded for review.

export const CONFIG = {
  // 'any_mapped_zone' -> delete when any zone is named, X included.
  // 'special_hazard'  -> delete A/AE/AH/AO/A99/AR/V/VE only; keep X.
  FLOOD_POLICY: 'any_mapped_zone',

  // Delete when FEMA Coverage (%) is above this. 0 = any overlap at all.
  DELETE_ON_FEMA_COVERAGE_ABOVE: 0,

  MIN_BUILDABILITY_PCT: 50,          // strictly less than -> delete; 50.00 kept

  WATER_FEATURE_POLICY: 'any',       // 'any' | 'listed'
  WATER_FEATURE_TYPES: ['canal', 'creek', 'river', 'lake', 'pond', 'gulf', 'bay', 'canal front'],

  // Populate from your own run (see collectUseCodes below) once you know the
  // real vocabulary. Codes listed here delete regardless of description text.
  COMMERCIAL_USE_CODES: [],
};

export const DELETE = 'DELETE';
export const KEEP   = 'KEEP';
export const REVIEW = 'REVIEW';

const norm = (v) => (v == null ? '' : String(v)).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

const isBlank = (v) => {
  const n = norm(v);
  return n === '' || n === '-' || n === '--' || n === 'n/a' || n === 'na' || n === 'null' || n === 'unknown';
};

// "91.07 %" -> 91.07 | "0" -> 0 | "0.24 ac." -> 0.24 | "-" -> null
export function parseNumber(raw) {
  if (isBlank(raw)) return null;
  const m = norm(raw).replace(',', '.').match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

// ---------------------------------------------------------------------
// FEMA zone text. Three dialects observed: normalised phrases, bare codes,
// and FEMA's own prose definitions.
// inHazard: true | false | null (unknown)
// ---------------------------------------------------------------------
const SPECIAL_HAZARD = new Set(['A', 'AE', 'AH', 'AO', 'A99', 'AR', 'V', 'VE']);

export function parseFloodZone(raw) {
  if (isBlank(raw)) return { code: null, inHazard: null, confident: false };
  const t = norm(raw);

  // Dialect 1 — LandPortal normalised phrasing.
  if (/not in a flood hazard area|no flood hazard|outside .*flood hazard/.test(t))
    return { code: null, inHazard: false, confident: true };
  if (/^in a flood hazard area$/.test(t))
    return { code: null, inHazard: true, confident: true };

  // Dialect 2 — a named code.
  const explicit = t.match(/\bzone[:\s]+(a99|ae|ah|ao|ar|ve|a|v|x|d)\b/);
  const bare     = t.match(/^(a99|ae|ah|ao|ar|ve|a|v|x|d)( ?\(?shaded\)?)?$/);
  const code     = (explicit || bare)?.[1]?.toUpperCase();
  if (code) return { code, inHazard: SPECIAL_HAZARD.has(code) ? true : (code === 'D' ? null : false), confident: true };

  // Dialect 3 — FEMA prose.
  const onePct   = /1[- ]percent[- ]annual[- ]chance|100[- ]year flood/.test(t);
  const bfeShown = /base flood elevations? (are |is )?(shown|determined)/.test(t);
  const noBfe    = /no base flood elevations?|base flood elevations? (are |is )?not (shown|determined)/.test(t);
  const coastal  = /velocity hazard|wave action|coastal (high[- ]hazard|flood)/.test(t);

  if (coastal)                                                return { code: bfeShown ? 'VE' : 'V', inHazard: true, confident: true };
  if (/ponding/.test(t))                                      return { code: 'AH', inHazard: true, confident: true };
  if (/sheet ?flow|shallow flooding/.test(t))                 return { code: 'AO', inHazard: true, confident: true };
  if (onePct && bfeShown)                                     return { code: 'AE', inHazard: true, confident: true };
  if (onePct && noBfe)                                        return { code: 'A',  inHazard: true, confident: true };
  if (onePct)                                                 return { code: 'A',  inHazard: true, confident: false };
  if (/0\.2[- ]percent|500[- ]year|shaded x/.test(t))         return { code: 'X',  inHazard: false, confident: true };
  if (/minimal flood hazard|area of minimal/.test(t))         return { code: 'X',  inHazard: false, confident: true };
  if (/undetermined/.test(t))                                 return { code: 'D',  inHazard: null,  confident: true };

  return { code: null, inHazard: null, confident: false };   // unrecognised -> REVIEW
}

// ---------------------------------------------------------------------
// Commercial, from Parcel Use Description.
// ---------------------------------------------------------------------
const COMMERCIAL_WORDS = [
  'commercial', 'retail', 'office', 'industrial', 'warehouse', 'shopping',
  'store', 'restaurant', 'hotel', 'motel', 'service station', 'gas station',
  'bank', 'parking', 'business', 'mixed use', 'mixed-use',
];
const RESIDENTIAL_PREFIX = /^(residential|single family|multi[- ]family|mobile home|condo)/;

export function isCommercial(useCode, useLabel, cfg = CONFIG) {
  const code = norm(useCode);
  if (code && cfg.COMMERCIAL_USE_CODES.map(norm).includes(code))
    return { hit: true, known: true, why: `use code ${useCode} on commercial list` };

  const label = norm(useLabel);
  if (!label) return { hit: false, known: false, why: null };

  // "Residential-Vacant Land" must never trip a commercial keyword.
  if (RESIDENTIAL_PREFIX.test(label)) return { hit: false, known: true, why: null };

  const word = COMMERCIAL_WORDS.find((w) => label.includes(w));
  if (word) return { hit: true, known: true, why: `use description contains "${word}"` };
  return { hit: false, known: true, why: null };
}

// ---------------------------------------------------------------------
export function classify(record, cfg = CONFIG) {
  const reasons = [];
  const unread  = [];

  // 1. Commercial
  const comm = isCommercial(record.useCode, record.useLabel, cfg);
  if (comm.hit) reasons.push(`Commercial — ${comm.why}`);
  else if (!comm.known) unread.push('parcel use description');

  // 2. Flood — numeric coverage first, text second.
  const cov  = parseNumber(record.femaCoverageRaw);
  const zone = parseFloodZone(record.floodRaw);

  if (cov !== null && cov > cfg.DELETE_ON_FEMA_COVERAGE_ABOVE) {
    reasons.push(`FEMA coverage ${cov}%${zone.code ? ` (Zone ${zone.code})` : ''}`);
  } else if (zone.inHazard === true) {
    if (cfg.FLOOD_POLICY === 'any_mapped_zone' || !zone.code || SPECIAL_HAZARD.has(zone.code))
      reasons.push(`FEMA Zone ${zone.code || 'flood hazard area'}`);
  } else if (zone.code && zone.inHazard === false && cfg.FLOOD_POLICY === 'any_mapped_zone') {
    reasons.push(`FEMA Zone ${zone.code} (named zone, strict policy)`);
  }

  // A phrase we do not recognise must never fall through to KEEP just because
  // coverage happened to read 0. Unknown wording is always a REVIEW.
  if (!isBlank(record.floodRaw) && zone.inHazard === null && zone.code === null)
    unread.push(`FEMA flood phrase not recognised: "${String(record.floodRaw).trim()}"`);
  if (cov === null && isBlank(record.floodRaw))  unread.push('FEMA flood zone and coverage both missing');
  else if (zone.code && !zone.confident)         unread.push(`flood wording atypical, read as ${zone.code}`);
  // Coverage 0 but text names a hazard zone, or vice versa: don't guess.
  if (cov === 0 && zone.inHazard === true)    unread.push('FEMA coverage 0% contradicts hazard zone text');

  // 3. Water feature
  if (norm(record.waterFeature) === 'yes') {
    const type = norm(record.waterType);
    if (cfg.WATER_FEATURE_POLICY === 'any' || cfg.WATER_FEATURE_TYPES.some((t) => type.includes(t)))
      reasons.push(`Water feature: ${record.waterType || 'yes, type not stated'}`);
  } else if (isBlank(record.waterFeature)) {
    unread.push('water feature');
  }

  // 4. Buildability
  const pct = parseNumber(record.buildabilityRaw);
  if (pct === null) unread.push('buildability total');
  else if (pct < cfg.MIN_BUILDABILITY_PCT) reasons.push(`Buildability ${pct}% < ${cfg.MIN_BUILDABILITY_PCT}%`);

  const base = { zone: zone.code, femaCoverage: cov, buildability: pct, unread };
  if (reasons.length) return { action: DELETE, reasons, ...base };
  if (unread.length)  return { action: REVIEW, reasons: [`Could not read: ${unread.join('; ')}`], ...base };
  return { action: KEEP, reasons: ['All checks passed'], ...base };
}

// Run across the sweep, then eyeball the distinct pairs before trusting
// COMMERCIAL_USE_CODES. Cheap insurance against an unfamiliar code scheme.
export function collectUseCodes(records) {
  const seen = new Map();
  for (const r of records) {
    if (isBlank(r.useCode)) continue;
    const k = `${r.useCode} | ${r.useLabel || '(no description)'}`;
    seen.set(k, (seen.get(k) || 0) + 1);
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1]);
}

// Run this over the records from a pilot batch BEFORE the full sweep. It
// reports every distinct FEMA phrase LandPortal emitted alongside the coverage
// values seen with it. Any phrase the parser did not recognise is flagged —
// that list is the vocabulary the rules still need to cover.
export function collectFloodPhrases(records) {
  const seen = new Map();
  for (const r of records) {
    const raw = isBlank(r.floodRaw) ? '(blank)' : String(r.floodRaw).trim();
    if (!seen.has(raw)) {
      const z = parseFloodZone(raw);
      seen.set(raw, { count: 0, coverages: new Set(), parsedAs: z.code, inHazard: z.inHazard, recognised: z.inHazard !== null || z.code !== null });
    }
    const e = seen.get(raw);
    e.count++;
    e.coverages.add(parseNumber(r.femaCoverageRaw));
  }
  return [...seen.entries()]
    .map(([phrase, e]) => ({ phrase, count: e.count, parsedAs: e.parsedAs, inHazard: e.inHazard, recognised: e.recognised, coverages: [...e.coverages].sort((a, b) => a - b) }))
    .sort((a, b) => Number(a.recognised) - Number(b.recognised) || b.count - a.count);
}