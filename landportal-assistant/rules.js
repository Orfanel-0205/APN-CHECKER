'use strict';

/**
 * landportal-assistant/rules.js
 * LandPortal Assistant — classification rules.
 *
 * Pure string/number logic, no DOM. Tested standalone by tools/test-rules.js.
 *
 * ══════════════════════════════════════════════════════════════════════════
 *  THE TRAP THIS FILE EXISTS TO AVOID
 *
 *  You cannot classify on the word "flood". FEMA's SAFE descriptions contain
 *  it too:
 *    Zone X → "Area of minimal flood hazard, usually depicted on FIRMs as
 *              above the 500-year flood level."
 *           → "Not in a flood hazard area"   ← what LandPortal actually writes
 *
 *  A substring match on "flood" marks those DELETE and wipes a clean list.
 *  Classification is by zone code and whole FEMA phrases with word
 *  boundaries, and negations ("not in", "outside") are checked FIRST.
 * ══════════════════════════════════════════════════════════════════════════
 *
 *  CHANGED IN THIS VERSION
 *   * FEMA Coverage (%) is now decisive. It is numeric where the prose is not.
 *   * Buildability total (%) is a new rule: below the threshold deletes.
 *   * A flood field that is PRESENT but UNRECOGNISED no longer returns KEEP.
 *     It returns UNREADABLE. Silently keeping a parcel nobody read is the
 *     dangerous direction, and it is invisible afterwards on 3,000+ rows.
 */

/* ═══════════════════════════════════════════════════════════ shared utils */

/** Values that mean "this field said nothing", including the panel's own "-". */
function lpIsBlankValue(raw) {
  const t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  return t === '' || /^(?:-{1,2}|\u2013|\u2014|n\/a|na|none|null|unknown)$/i.test(t);
}

/** "91.07 %" → 91.07 | "0" → 0 | "0.24 ac." → 0.24 | "-" → null */
function lpParsePercent(raw) {
  if (lpIsBlankValue(raw)) return null;
  const m = String(raw).replace(/\s+/g, ' ').replace(',', '.').match(/-?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

/**
 * Money and square footage. "$266,447.00" -> 266447 | "2060.0" -> 2060 | "-" -> null
 *
 * Deliberately NOT lpParsePercent: that converts "," to "." for European
 * decimals, which turns $266,447.00 into 266.447.
 */
function lpParseAmount(raw) {
  if (lpIsBlankValue(raw)) return null;
  const m = String(raw).replace(/[,\s$]/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

/* ═══════════════════════════════════════════════════════════════════ FLOOD */

const LP_FLOOD_NEGATIONS = [
  { code: 'NOT_IN_HAZARD', re: /\bnot\s+in\s+(?:a\s+|the\s+)?(?:special\s+)?flood\s+hazard\s+area\b/i },
  { code: 'OUTSIDE_SFHA', re: /\boutside\s+(?:of\s+)?(?:the\s+)?(?:special\s+)?flood\s+hazard\s+area\b/i },
  { code: 'NOT_IN_ZONE', re: /\bnot\s+in\s+a\s+flood\s+zone\b/i },
  { code: 'NO_FLOOD_HAZARD', re: /\bno\s+flood\s+hazard\b/i }
];

/**
 * ORDER MATTERS — longest code first, so "Zone AE" matches AE and never falls
 * through to the bare "Zone A" rule. The \b after each code is what stops "A"
 * matching the "A" in "AE".
 */
const LP_FLOOD_RISK = [
  { code: 'A99', re: /\bzones?\s*[:\-]?\s*A99\b/i },
  { code: 'AE', re: /\bzones?\s*[:\-]?\s*AE\b/i },
  { code: 'AH', re: /\bzones?\s*[:\-]?\s*AH\b/i },
  { code: 'AO', re: /\bzones?\s*[:\-]?\s*AO\b/i },
  { code: 'AR', re: /\bzones?\s*[:\-]?\s*AR\b/i },
  { code: 'VE', re: /\bzones?\s*[:\-]?\s*VE\b/i },
  { code: 'V', re: /\bzones?\s*[:\-]?\s*V\b/i },
  { code: 'A', re: /\bzones?\s*[:\-]?\s*A\b/i },
  { code: 'D', re: /\bzones?\s*[:\-]?\s*D\b/i },
  { code: 'SFHA', re: /\bspecial\s+flood\s+hazard\s+area\b/i },
  { code: 'FLOODWAY', re: /\bfloodway\b/i },
  { code: 'ONE_PCT', re: /\b1\s*(?:-|\s)?\s*(?:percent|%)\s*(?:-|\s)?\s*annual\s*(?:-|\s)?\s*chance\b/i },
  { code: 'INUNDATION', re: /\bsubject\s+to\s+inundation\b/i },
  { code: 'BFE_SHOWN', re: /\bbase\s+flood\s+elevations?\s+are\s+shown\b/i },
  { code: 'HUNDRED_YEAR', re: /\b100[\s-]*year\s+flood(?:plain)?\b/i }
];

const LP_FLOOD_SAFE = [
  { code: 'X', re: /\bzones?\s*[:\-]?\s*X\b/i },
  { code: 'MINIMAL', re: /\bminimal\s+flood\s+hazard\b/i },
  { code: 'AREA_OF_MINIMAL', re: /\barea\s+of\s+minimal\s+hazard\b/i },
  { code: 'FIVE_HUNDRED_YEAR', re: /\babove\s+the\s+500[\s-]*year\s+flood\s+level\b/i },
  { code: 'NONE', re: /\b(?:none|n\/a|no\s+data)\b/i }
];

function lpClassifyFloodText(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return { verdict: 'UNKNOWN', code: 'EMPTY', match: '' };

  for (const rule of LP_FLOOD_NEGATIONS) {
    const m = text.match(rule.re);
    if (m) return { verdict: 'KEEP', code: rule.code, match: m[0] };
  }
  for (const rule of LP_FLOOD_RISK) {
    const m = text.match(rule.re);
    if (m) return { verdict: 'DELETE', code: rule.code, match: m[0] };
  }
  for (const rule of LP_FLOOD_SAFE) {
    const m = text.match(rule.re);
    if (m) return { verdict: 'KEEP', code: rule.code, match: m[0] };
  }
  return { verdict: 'UNKNOWN', code: 'NO_DESIGNATION', match: '' };
}

/** A coverage field is numeric; any overlap at all is a hit. */
function lpIsCoverageLabel(label) {
  return /coverage/i.test(String(label || ''));
}

/**
 * Combine several labelled fields into one decision.
 *
 * Precedence:
 *   1. FEMA Coverage (%) > 0            → DELETE   (numeric, unambiguous)
 *   2. any risk designation in any text → DELETE   (risk anywhere is risk)
 *   3. any explicit safe designation    → KEEP
 *   4. present but unrecognised         → UNREADABLE, never a silent KEEP
 */
function lpClassifyFloodFields(fields) {
  const list = Array.isArray(fields) ? fields : [];

  if (list.length === 0) {
    return { verdict: 'UNREADABLE', reason: 'no_flood_field_found', evidence: '', details: [] };
  }

  const coverage = [];
  const textual = [];
  for (const f of list) (lpIsCoverageLabel(f.label) ? coverage : textual).push(f);

  const details = textual.map((f) => ({
    label: f.label,
    value: String(f.value || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    ...lpClassifyFloodText(f.value)
  }));

  for (const f of coverage) {
    const pct = lpParsePercent(f.value);
    details.push({
      label: f.label,
      value: String(f.value || '').trim().slice(0, 300),
      verdict: pct === null ? 'UNKNOWN' : (pct > 0 ? 'DELETE' : 'KEEP'),
      code: pct === null ? 'COVERAGE_UNREAD' : 'FEMA_COVERAGE',
      match: pct === null ? '' : `${pct}%`
    });
    if (pct !== null && pct > 0) {
      return {
        verdict: 'DELETE',
        reason: 'flood_FEMA_COVERAGE',
        evidence: `${f.label}: ${String(f.value).trim()}`,
        matched: `${pct}%`,
        details
      };
    }
  }

  const risk = details.find((d) => d.verdict === 'DELETE');
  if (risk) {
    return {
      verdict: 'DELETE',
      reason: `flood_zone_${risk.code}`,
      evidence: `${risk.label}: ${risk.value}`,
      matched: risk.match,
      details
    };
  }

  const safe = details.find((d) => d.verdict === 'KEEP' && d.code !== 'FEMA_COVERAGE');
  if (safe) {
    return {
      verdict: 'KEEP',
      reason: `flood_zone_${safe.code}`,
      evidence: `${safe.label}: ${safe.value}`,
      matched: safe.match,
      details
    };
  }

  // Coverage read 0 but no text field said anything we recognise. Coverage
  // alone is not proof the parcel is clear — send it to a human.
  return {
    verdict: 'UNREADABLE',
    reason: 'flood_no_designation',
    evidence: details.map((d) => `${d.label}: ${d.value}`).join(' | ').slice(0, 300),
    matched: '',
    details
  };
}

/* ══════════════════════════════════════════════════════════════ COMMERCIAL */

/**
 * Calibrated against values that actually appear in your exports:
 *   Parcel Use : Residential-Vacant Land · Commercial-Vacant Land ·
 *                Commercial Office (General) · Regional Shopping Center / Mall
 *   Zoning     : RS-1 · RM-2 · C-2 · R1-D · RD-D · RML · C-1 · CC · CORR
 *
 * The risk is the mirror of the flood trap: a loose match on "C" flags every
 * residential code containing one. Every zoning pattern is token-anchored, so
 * RS-1, RM-2, RML, R1-D and RD-D stay clear.
 *
 * NOTE: LandPortal's Parcel Use Code is its own scheme (8001 = Residential-
 * Vacant Land). It is NOT Florida DOR numbering, so no numeric range test is
 * applied — only the description text and the zoning token.
 */
const LP_COMMERCIAL = [
  { code: 'COMMERCIAL', re: /\bcommercial\b/i },
  { code: 'RETAIL', re: /\bretail\b/i },
  { code: 'SHOPPING_CENTER', re: /\bshopping\s+cent(?:er|re)\b/i },
  { code: 'MALL', re: /\bmall\b/i },
  { code: 'OFFICE', re: /\boffice\b/i },
  { code: 'STORE', re: /\bstore\b/i },
  { code: 'RESTAURANT', re: /\brestaurant\b/i },
  { code: 'HOTEL', re: /\b(?:hotel|motel)\b/i },
  { code: 'WAREHOUSE', re: /\bwarehouse\b/i },
  { code: 'INDUSTRIAL', re: /\bindustrial\b/i },
  { code: 'MANUFACTURING', re: /\bmanufacturing\b/i },
  { code: 'BUSINESS', re: /\bbusiness\b/i },
  { code: 'MIXED_USE', re: /\bmixed[\s-]?use\b/i },
  { code: 'GAS_STATION', re: /\bgas\s+station\b/i },

  { code: 'ZONE_C', re: /(?<![A-Z0-9])C-?\d[A-Z]?(?![A-Z0-9])/i },
  { code: 'ZONE_CC', re: /(?<![A-Z0-9])CC(?![A-Z0-9])/i },
  { code: 'ZONE_CORR', re: /(?<![A-Z0-9])CORR(?![A-Z0-9])/i },
  { code: 'ZONE_CG_CS_CB', re: /(?<![A-Z0-9])C[GSB](?![A-Z0-9])/i },
  { code: 'ZONE_B', re: /(?<![A-Z0-9])B-?\d(?![A-Z0-9])/i },
  { code: 'ZONE_M', re: /(?<![A-Z0-9])M-?\d(?![A-Z0-9])/i },
  { code: 'ZONE_I', re: /(?<![A-Z0-9])I-?\d(?![A-Z0-9])/i }
];

const LP_COMMERCIAL_EXTRA_CODES = [];

function lpClassifyCommercialText(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return { commercial: false, code: 'EMPTY', match: '' };

  for (const extra of LP_COMMERCIAL_EXTRA_CODES) {
    const esc = String(extra).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = text.match(new RegExp(`(?<![A-Z0-9])${esc}(?![A-Z0-9])`, 'i'));
    if (m) return { commercial: true, code: `EXTRA_${extra}`, match: m[0] };
  }
  for (const rule of LP_COMMERCIAL) {
    const m = text.match(rule.re);
    if (m) return { commercial: true, code: rule.code, match: m[0] };
  }
  return { commercial: false, code: 'NONE', match: '' };
}

function lpClassifyCommercialFields(fields) {
  const list = Array.isArray(fields) ? fields : [];
  if (list.length === 0) {
    return { commercial: false, reason: 'no_use_field_found', evidence: '', details: [] };
  }

  const details = list.map((f) => ({
    label: f.label,
    value: String(f.value || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    ...lpClassifyCommercialText(f.value)
  }));

  const hit = details.find((d) => d.commercial);
  return hit
    ? { commercial: true, reason: `commercial_${hit.code}`, evidence: `${hit.label}: ${hit.value}`, matched: hit.match, details }
    : { commercial: false, reason: 'not_commercial', evidence: '', matched: '', details };
}

/* ═══════════════════════════════════════════════════════════════════ WATER */

const LP_WATER = [
  { code: 'CANAL', re: /\bcanals?\b/i },
  { code: 'LAKE', re: /\blakes?\b/i },
  { code: 'POND', re: /\bponds?\b/i },
  { code: 'RIVER', re: /\brivers?\b/i },
  { code: 'GULF', re: /\bgulf\b/i },
  { code: 'BAY', re: /\bbay\b/i },
  { code: 'CREEK', re: /\bcreeks?\b/i },
  { code: 'SWAMP_MARSH', re: /\b(?:swamp|marsh)(?:es)?\b/i },
  { code: 'WATERFRONT', re: /\bwater\s*front(?:age)?\b|\bwaterfront\b/i }
];

function lpClassifyWaterText(raw, label) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  const labelText = String(label || '').replace(/\s+/g, ' ').trim();

  if (!text) return { water: false, code: 'EMPTY', match: '' };
  if (/^(?:no|none|n\/a|false)$/i.test(text)) return { water: false, code: 'NO', match: text };

  for (const rule of LP_WATER) {
    const m = text.match(rule.re);
    if (m) return { water: true, code: rule.code, match: m[0] };
  }
  if (/^yes$/i.test(text) && /^water\s+feature$/i.test(labelText)) {
    return { water: true, code: 'YES', match: text };
  }
  return { water: false, code: 'NONE', match: '' };
}

function lpClassifyWaterFields(fields) {
  const list = Array.isArray(fields) ? fields : [];
  if (list.length === 0) {
    return { water: false, reason: 'no_water_field_found', evidence: '', details: [] };
  }

  const details = list.map((f) => ({
    label: f.label,
    value: String(f.value || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    ...lpClassifyWaterText(f.value, f.label)
  }));

  const hit = details.find((d) => d.water);
  return hit
    ? { water: true, reason: `water_${hit.code}`, evidence: `${hit.label}: ${hit.value}`, matched: hit.match, details }
    : { water: false, reason: 'not_water', evidence: '', matched: '', details };
}

/* ════════════════════════════════════════════════════════════ BUILDABILITY */

/**
 * Buildability total (%) at or below the threshold deletes. Inclusive at the
 * boundary: 50.00 % deletes, 50.01 % is kept.
 *
 * A PRESENT but empty row ("-") is a statement about the parcel - LandPortal
 * holds no slope data - and is governed by LP_BLANK_BUILDABILITY.
 * A field that is ABSENT entirely means the Slope Analysis section never
 * rendered, and still returns UNKNOWN. A failed read must not look like a
 * decision.
 */
function lpBuildabilityThreshold() {
  return typeof LP_MIN_BUILDABILITY_PCT === 'number' ? LP_MIN_BUILDABILITY_PCT : 50;
}

/**
 * What a PRESENT but empty Buildability row means. LandPortal renders the row
 * with "-" when it holds no slope data for the parcel; the current brief
 * treats that as unbuildable rather than as unread.
 *
 * This is NOT the same as the Slope Analysis section failing to render — that
 * produces no field at all and still returns UNKNOWN, because a failed read
 * must never look like a decision.
 */
function lpBlankBuildabilityVerdict() {
  return typeof LP_BLANK_BUILDABILITY === 'string' ? LP_BLANK_BUILDABILITY : 'DELETE';
}

function lpClassifyBuildabilityText(raw) {
  const pct = lpParsePercent(raw);
  if (pct === null) return { verdict: lpBlankBuildabilityVerdict(), code: 'NO_DATA', pct: null };
  const min = lpBuildabilityThreshold();
  // "50% and less" — inclusive at the boundary, per the current brief.
  return pct <= min
    ? { verdict: 'DELETE', code: `AT_OR_BELOW_${min}`, pct }
    : { verdict: 'KEEP', code: 'ABOVE_THRESHOLD', pct };
}

function lpClassifyBuildabilityFields(fields) {
  const list = (Array.isArray(fields) ? fields : [])
    .filter((f) => /buildability\s+total/i.test(String(f.label || '')));

  if (list.length === 0) {
    return { verdict: 'UNKNOWN', reason: 'no_buildability_field_found', evidence: '', pct: null, details: [] };
  }

  const details = list.map((f) => ({
    label: f.label,
    value: String(f.value || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    ...lpClassifyBuildabilityText(f.value)
  }));

  const hit = details.find((d) => d.verdict === 'DELETE');
  if (hit) {
    return {
      verdict: 'DELETE',
      reason: `buildability_${hit.code}`,
      evidence: `${hit.label}: ${hit.value}`,
      pct: hit.pct,
      details
    };
  }

  const ok = details.find((d) => d.verdict === 'KEEP');
  if (ok) {
    return { verdict: 'KEEP', reason: 'buildability_ok', evidence: `${ok.label}: ${ok.value}`, pct: ok.pct, details };
  }

  return { verdict: 'UNKNOWN', reason: 'buildability_unread', evidence: '', pct: null, details };
}

/* ---------------------------------------------------------------- STRUCTURE */

/**
 * An already-improved parcel is disqualified regardless of how buildable the
 * land is. Buildability describes the LAND; 90.91% buildable is true and
 * irrelevant once a house is standing on it.
 *
 * THE KEEP CONDITION IS EXACT: Building SqFt must read 0.0. Anything positive
 * deletes. A blank ("-") is governed by LP_BLANK_STRUCTURE_SQFT and defaults to
 * review, because "we could not read this" must never look like "this is vacant".
 *
 * Six sufficient signals, none required; field coverage varies by county:
 *   SQFT              Building SqFt > 0
 *   YEAR_BUILT        a structure was built at some point
 *   BEDROOMS / BATHS  rooms imply a building
 *   IMPROVEMENT_VALUE the assessor booked an improvement
 *   VALUE_DELTA       Total Market > Land Market by more than the threshold
 *
 * VALUE_DELTA is the backstop. It comes off the assessor's roll rather than a
 * structure table, so it survives counties where Building SqFt is blank.
 *
 * Bedrooms reads 0 on a confirmed 2-bath 2004 house and 3 on a 1979 one, so it
 * is trusted only in the positive direction.
 */
function lpBlankStructureSqftVerdict() {
  return typeof LP_BLANK_STRUCTURE_SQFT === 'string' ? LP_BLANK_STRUCTURE_SQFT : 'UNKNOWN';
}

function lpStructureMinDelta() {
  return typeof LP_MIN_IMPROVEMENT_DELTA === 'number' ? LP_MIN_IMPROVEMENT_DELTA : 1000;
}

function lpClassifyStructureFields(fields) {
  const list = Array.isArray(fields) ? fields : [];
  const pick = (re) => list.find((f) => re.test(String(f.label || '')));
  const ev   = (re) => { const f = pick(re); return f ? `${f.label}: ${String(f.value).trim()}` : ''; };

  const sqftField = pick(/^building\s*sq\s*ft/i);
  const yearField = pick(/year\s*built/i);
  const bedsField = pick(/number\s*of\s*bedrooms/i);
  const bathsField = pick(/number\s*of\s*baths/i);
  const imprField = pick(/improvement\s*value/i);
  const totalField = pick(/total\s*market\s*value/i);
  const landField = pick(/land\s*market\s*value/i);

  const sqft  = sqftField ? lpParseAmount(sqftField.value) : null;
  const year  = yearField ? lpParseAmount(yearField.value) : null;
  const beds  = bedsField ? lpParseAmount(bedsField.value) : null;
  const baths = bathsField ? lpParseAmount(bathsField.value) : null;
  const impr  = imprField ? lpParseAmount(imprField.value) : null;
  const total = totalField ? lpParseAmount(totalField.value) : null;
  const land  = landField ? lpParseAmount(landField.value) : null;

  if (!sqftField && !yearField && !bedsField && !bathsField && !imprField && !totalField && !landField) {
    return { verdict: 'UNKNOWN', reason: 'no_structure_field_found', evidence: '', sqft: null, signals: [] };
  }

  const hits = [];
  if (sqft !== null && sqft > 0)     hits.push(['SQFT', ev(/^building\s*sq\s*ft/i)]);
  if (year !== null && year > 1800)  hits.push(['YEAR_BUILT', ev(/year\s*built/i)]);
  if (beds !== null && beds > 0)     hits.push(['BEDROOMS', ev(/number\s*of\s*bedrooms/i)]);
  if (baths !== null && baths > 0)   hits.push(['BATHS', ev(/number\s*of\s*baths/i)]);
  if (impr !== null && impr > 0)     hits.push(['IMPROVEMENT_VALUE', ev(/improvement\s*value/i)]);
  if (total !== null && land !== null && (total - land) > lpStructureMinDelta()) {
    hits.push(['VALUE_DELTA', `${ev(/total\s*market\s*value/i)} vs ${ev(/land\s*market\s*value/i)}`]);
  }

  if (hits.length) {
    return {
      verdict: 'DELETE',
      reason: `structure_${hits[0][0]}`,
      evidence: hits.map((h) => h[1]).join(' | ').slice(0, 300),
      sqft,
      signals: hits.map((h) => h[0])
    };
  }

  // The only keep: an explicit zero with nothing else pointing at a building.
  if (sqft === 0) {
    return { verdict: 'KEEP', reason: 'structure_vacant', evidence: ev(/^building\s*sq\s*ft/i), sqft: 0, signals: [] };
  }

  // Row present but empty. Not a keep.
  if (sqftField) {
    return {
      verdict: lpBlankStructureSqftVerdict(),
      reason: 'structure_sqft_blank',
      evidence: ev(/^building\s*sq\s*ft/i),
      sqft: null,
      signals: []
    };
  }

  return { verdict: 'UNKNOWN', reason: 'structure_unread', evidence: '', sqft, signals: [] };
}
