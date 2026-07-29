'use strict';

/**
 * LandPortal Assistant — FEMA flood-zone classification.
 *
 * Pure string logic, no DOM. Kept separate from content.js so it can be tested
 * on its own (see tools/test-rules.js).
 *
 * ══════════════════════════════════════════════════════════════════════════
 *  THE TRAP THIS FILE EXISTS TO AVOID
 *
 *  You cannot classify on the word "flood". FEMA's SAFE descriptions contain
 *  it too:
 *
 *    Zone X → "Area of minimal flood hazard, usually depicted on FIRMs as
 *              above the 500-year flood level. BFEs are not determined."
 *           → "Not in a flood hazard area"
 *
 *  A substring match on "flood" marks those DELETE and wipes a clean list.
 *  Classification is by zone code and by whole FEMA phrases, with word
 *  boundaries, and negations ("not in", "outside") are checked first.
 * ══════════════════════════════════════════════════════════════════════════
 */

/**
 * Checked BEFORE risk patterns. A field that negates its own risk phrase is
 * safe: "Outside the Special Flood Hazard Area" must not match SFHA.
 */
const LP_FLOOD_NEGATIONS = [
  { code: 'NOT_IN_HAZARD', re: /\bnot\s+in\s+(?:a\s+|the\s+)?(?:special\s+)?flood\s+hazard\s+area\b/i },
  { code: 'OUTSIDE_SFHA', re: /\boutside\s+(?:of\s+)?(?:the\s+)?(?:special\s+)?flood\s+hazard\s+area\b/i },
  { code: 'NOT_IN_ZONE', re: /\bnot\s+in\s+a\s+flood\s+zone\b/i },
  { code: 'NO_FLOOD_HAZARD', re: /\bno\s+flood\s+hazard\b/i }
];

/**
 * Risk designations. ORDER MATTERS — longest code first, so "Zone AE" is
 * matched as AE and never falls through to the bare "Zone A" rule. The \b
 * after each code is what stops "A" matching the "A" in "AE".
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

/** Explicitly safe designations. */
const LP_FLOOD_SAFE = [
  { code: 'X', re: /\bzones?\s*[:\-]?\s*X\b/i },
  { code: 'MINIMAL', re: /\bminimal\s+flood\s+hazard\b/i },
  { code: 'AREA_OF_MINIMAL', re: /\barea\s+of\s+minimal\s+hazard\b/i },
  { code: 'FIVE_HUNDRED_YEAR', re: /\babove\s+the\s+500[\s-]*year\s+flood\s+level\b/i },
  { code: 'NONE', re: /\b(?:none|n\/a|no\s+data)\b/i }
];

/**
 * Classify one field's text.
 * @returns {{verdict:'DELETE'|'KEEP'|'UNKNOWN', code:string, match:string}}
 */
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

/**
 * Combine several labelled fields into one decision.
 * Any single DELETE outranks every KEEP — risk anywhere means risk.
 *
 * @param {Array<{label:string, value:string}>} fields
 */
function lpClassifyFloodFields(fields) {
  const list = Array.isArray(fields) ? fields : [];

  if (list.length === 0) {
    return {
      verdict: 'UNREADABLE',
      reason: 'no_flood_field_found',
      evidence: '',
      details: []
    };
  }

  const details = list.map((f) => ({
    label: f.label,
    value: String(f.value || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    ...lpClassifyFloodText(f.value)
  }));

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

  const safe = details.find((d) => d.verdict === 'KEEP');
  if (safe) {
    return {
      verdict: 'KEEP',
      reason: `flood_zone_${safe.code}`,
      evidence: `${safe.label}: ${safe.value}`,
      matched: safe.match,
      details
    };
  }

  // Fields were present but said nothing recognisable.
  return {
    verdict: 'KEEP',
    reason: 'flood_no_designation',
    evidence: details.map((d) => `${d.label}: ${d.value}`).join(' | ').slice(0, 300),
    matched: '',
    details
  };
}


/* ══════════════════════════════════════════════════════════════════════════
 * COMMERCIAL DETECTION (Phase 6)
 *
 * Calibrated against the values that actually appear in your Land Portal and
 * Cape Coral exports:
 *   Land Use : Residential-Vacant Land · Single Family Residential ·
 *              Commercial-Vacant Land · Commercial Office (General)
 *   Zoning   : RS-1 · RM-2 · C-2 · R1-D · RD-D · RML · C-1 · CC · CORR · P1-D
 *
 * The risk here is the mirror of the flood trap: a loose match on "C" flags
 * every residential code that contains one. Every zoning pattern below is
 * token-anchored, so RS-1, RM-2, RML, R1-D and RD-D stay clear.
 * ══════════════════════════════════════════════════════════════════════════ */

const LP_COMMERCIAL = [
  // Plain-language use descriptions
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

  // Zoning codes. Token-anchored: the (?<![A-Z0-9]) lookbehind is what keeps
  // "RC-1" or "RM-2" from matching the C / M districts.
  { code: 'ZONE_C', re: /(?<![A-Z0-9])C-?\d[A-Z]?(?![A-Z0-9])/i },
  { code: 'ZONE_CC', re: /(?<![A-Z0-9])CC(?![A-Z0-9])/i },
  { code: 'ZONE_CORR', re: /(?<![A-Z0-9])CORR(?![A-Z0-9])/i },
  { code: 'ZONE_CG_CS_CB', re: /(?<![A-Z0-9])C[GSB](?![A-Z0-9])/i },
  { code: 'ZONE_B', re: /(?<![A-Z0-9])B-?\d(?![A-Z0-9])/i },
  { code: 'ZONE_M', re: /(?<![A-Z0-9])M-?\d(?![A-Z0-9])/i },
  { code: 'ZONE_I', re: /(?<![A-Z0-9])I-?\d(?![A-Z0-9])/i }
];

/**
 * Extra codes for your market. Anything here is treated as commercial.
 * Cape Coral's P1-D (professional) is a judgement call — add it if you want
 * professional-office parcels flagged.
 *   e.g. ['P1-D', 'PUD']
 */
const LP_COMMERCIAL_EXTRA_CODES = [];

function lpClassifyCommercialText(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return { commercial: false, code: 'EMPTY', match: '' };

  for (const extra of LP_COMMERCIAL_EXTRA_CODES) {
    const esc = String(extra).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Z0-9])${esc}(?![A-Z0-9])`, 'i');
    const m = text.match(re);
    if (m) return { commercial: true, code: `EXTRA_${extra}`, match: m[0] };
  }

  for (const rule of LP_COMMERCIAL) {
    const m = text.match(rule.re);
    if (m) return { commercial: true, code: rule.code, match: m[0] };
  }

  return { commercial: false, code: 'NONE', match: '' };
}

/** @param {Array<{label:string, value:string}>} fields */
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
    ? {
        commercial: true,
        reason: `commercial_${hit.code}`,
        evidence: `${hit.label}: ${hit.value}`,
        matched: hit.match,
        details
      }
    : { commercial: false, reason: 'not_commercial', evidence: '', matched: '', details };
}