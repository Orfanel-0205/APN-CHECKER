'use strict';

/**
 * LandPortal Assistant — LandPortal-specific selectors.
 *
 * ══════════════════════════════════════════════════════════════════════════
 *  THIS IS THE ONLY FILE THAT KNOWS WHAT LANDPORTAL'S MARKUP LOOKS LIKE.
 *  Everything else is site-agnostic. When LandPortal ships a redesign, this
 *  is the one file that changes.
 * ══════════════════════════════════════════════════════════════════════════
 *
 * The arrays are deliberately EMPTY. They were not guessed, because a wrong
 * selector doesn't throw — it silently acts on the wrong element and reports
 * success for hundreds of rows.
 *
 * TO FILL THESE IN
 * ────────────────
 * Open LandPortal, F12 → Console, paste tools/selector-probe.js, hit Enter.
 * It prints ranked candidates with ready-to-paste selector strings. Run it
 * once on the search page and once on a property details page.
 *
 * Each entry is an ARRAY, tried in order — most specific first, a looser
 * fallback behind it, so minor markup changes degrade instead of break:
 *
 *   searchInput: ['#apn-search', 'input[name="apn"]', 'input[type="search"]']
 */

const LP_SELECTORS = {
  /* ---- search page ---- */

  /** The text field the APN is typed into. */
  searchInput: [],

  /** The button that submits the search. Empty if LP_SUBMIT_STRATEGY is 'enter'. */
  searchButton: [],

  /**
   * The element that CHANGES when results arrive — MutationObserver watches it.
   * Prefer a stable wrapper that exists BEFORE the search runs.
   */
  resultsContainer: [],

  /** One result row/card. Used to count hits and pick a match. */
  resultRow: [],

  /**
   * The element inside a result row that holds that row's APN, used to verify
   * a row really is the parcel we searched for. Scoped to the row, so a short
   * selector like '.apn' or '[data-apn]' is fine.
   */
  resultRowApn: [],

  /** The clickable element inside a result row that opens the details page. */
  resultLink: [],

  /** An empty-state element, if the site renders one ("No results found"). */
  noResults: [],

  /* ---- property details page ---- */

  /**
   * An element that exists ONLY on a loaded details page. This is how we know
   * navigation finished — pick something structural, not a spinner.
   */
  detailsRoot: [],

  /**
   * OPTIONAL. Direct selectors for the flood-zone VALUE elements. If you can
   * point straight at them, these win and label matching is skipped entirely.
   * Most reliable option if the markup allows it.
   */
  floodFields: [],

  /**
   * OPTIONAL. Direct selectors for the Parcel Use / Property Type / Zoning
   * VALUE elements. Same idea as floodFields — these win over label matching.
   */
  commercialFields: [],

  /**
   * The APN as displayed on the details page. Used to confirm we landed on the
   * parcel we asked for rather than a neighbour. Strongly recommended.
   */
  detailsApn: []
};

/**
 * On-page LABEL text for the fields we read. Matching is case-insensitive and
 * ignores a trailing colon, so "Flood Zone" matches "Flood Zone:".
 *
 * These five came from your spec. CONFIRM THEM against a real details page —
 * if LandPortal writes "FEMA Flood Zone" rather than "Flood Zone", the exact
 * string matters. Add the real ones; extras cost nothing.
 *
 * Only these fields are read. Nothing else on the page is touched.
 */
const LP_LABELS = {
  flood: [
    'Flood Zone',
    'Flood Information',
    'Flood Hazard',
    'Flood Area',
    'Flood Insurance Rate'
  ],

  /**
   * Phase 6. Your Land Portal panel uses "Parcel Use Description" and
   * "Zoning Code" — both are listed. CONFIRM against a real details page and
   * add whatever it actually says; extras cost nothing.
   */
  commercial: [
    'Parcel Use',
    'Parcel Use Description',
    'Parcel Use Code',
    'Property Type',
    'Land Use',
    'Zoning',
    'Zoning Code'
  ]
};

/**
 * How the search is submitted.
 *   'click' — click the first matching searchButton
 *   'enter' — dispatch Enter on the input (when there's no visible button)
 */
const LP_SUBMIT_STRATEGY = 'click';

/**
 * Which result to open when a search returns more than one row.
 *
 *   'exact_apn'   — open the row whose APN equals the searched APN. If there
 *                   is no exact match, or more than one, the property is
 *                   marked 'multiple_results' and the run continues.
 *   'first'       — always open the first row. Fast, and wrong the moment the
 *                   site returns fuzzy matches.
 *   'single_only' — only proceed when exactly one row came back.
 *
 * DEFAULT IS 'exact_apn' because it is the only option that cannot silently
 * open the wrong parcel. Change it once you've seen how LandPortal behaves
 * with a partial APN.
 */
const LP_MATCH_RULE = 'exact_apn';

/**
 * Optional. The URL of the search page. Used to get back to search if
 * history.back() doesn't restore it after viewing a property.
 * Example: 'https://landportal.com/search'
 */
const LP_SEARCH_URL = '';

const LP_RESULT_TIMEOUT_MS = 15000;   // waiting for search results
const LP_DETAILS_TIMEOUT_MS = 15000;  // waiting for a details page to render
const LP_NAV_RETRIES = 3;             // navigation attempts before nav_failed

const LP_REQUIRED_SELECTOR_KEYS = ['searchInput', 'resultsContainer'];

function lpMissingSelectorKeys() {
  const missing = LP_REQUIRED_SELECTOR_KEYS.filter(
    (k) => !Array.isArray(LP_SELECTORS[k]) || LP_SELECTORS[k].length === 0
  );
  if (LP_SUBMIT_STRATEGY === 'click' && LP_SELECTORS.searchButton.length === 0) {
    missing.push('searchButton');
  }
  return missing;
}

/** Phase 4 needs navigation targets on top of the search-page basics. */
function lpMissingNavSelectorKeys() {
  const missing = [];
  if (!LP_SELECTORS.resultRow.length) missing.push('resultRow');
  if (!LP_SELECTORS.resultLink.length) missing.push('resultLink');
  if (!LP_SELECTORS.detailsRoot.length) missing.push('detailsRoot');
  if (LP_MATCH_RULE === 'exact_apn' && !LP_SELECTORS.resultRowApn.length) {
    missing.push('resultRowApn');
  }
  return missing;
}

function lpSelectorsConfigured() {
  return lpMissingSelectorKeys().length === 0;
}

function lpNavConfigured() {
  return lpMissingNavSelectorKeys().length === 0;
}

/** APNs render with inconsistent punctuation; compare on alphanumerics only. */
function lpNormalizeApn(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function lpQuery(selectorList, root) {
  const scope = root || document;
  for (const sel of selectorList || []) {
    try {
      const found = scope.querySelector(sel);
      if (found) return found;
    } catch (_) { /* an invalid selector shouldn't take the run down */ }
  }
  return null;
}

function lpQueryAll(selectorList, root) {
  const scope = root || document;
  for (const sel of selectorList || []) {
    try {
      const found = scope.querySelectorAll(sel);
      if (found && found.length) return Array.from(found);
    } catch (_) { /* ignore */ }
  }
  return [];
}