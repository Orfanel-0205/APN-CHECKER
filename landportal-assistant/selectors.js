'use strict';

/**
 * landportal-assistant/selectors.js
 * LandPortal Assistant — LandPortal-specific selectors.  CONFIGURED.
 *
 * Every value below was read off live LandPortal markup, not guessed.
 *
 * PANEL SHAPE (the important discovery)
 * ─────────────────────────────────────
 *   div.sidebar.sidebar-info-wr.active   [data-ll_uuid] [aria-busy]
 *     div.tab.opened
 *       p.tab-title                       section heading
 *       p.tab-row
 *         span.tab-row__title             label
 *         span.tab-row__value             value
 *
 * Every field in the panel is that same p.tab-row pair, so field reads go
 * through LABEL MATCHING (LP_LABELS below), not per-field CSS. That survives
 * LandPortal reordering fields and needs no new selector when one is added.
 */

const LP_SELECTORS = {
  /* ---- search page (confirmed from live markup) ---- */

  searchInput:       ['#main_search_input', 'input[name="main_search_input"]', 'input.main-input'],

  /**
   * LandPortal has no search-mode control — typing an APN into the single
   * search box returns APN matches directly. LP_SEARCH_MODE_VALUE is '' below,
   * which makes setSearchMode() a no-op. This entry is a formal placeholder so
   * the preflight sees a non-empty array; nothing ever clicks it.
   */
  searchModeDropdown: ['#main_search_input'],

  searchClearButton: ['button.remove-search-text'],
  searchButton:      ['button.search-btn', '.search-btn.btn_main'],

  /**
   * The autocomplete list. Exists with display:none BEFORE a search, which is
   * exactly the stable node MutationObserver needs.
   */
  resultsContainer:  ['ul.search-variants'],
  resultRow:         ['li.search-variant'],

  /** span.property-apn wraps a span.highlight; textContent reads through it. */
  resultRowApn:      ['span.property-apn'],

  /**
   * Points at a CHILD span, not the <li>: lpQuery scopes inside the row, so
   * the row cannot match itself. The click bubbles to the row's handler.
   */
  resultLink:        ['span.property-address', 'span.property-apn'],

  noResults:         [],

  /* ---- property panel (confirmed) ---- */

  detailsRoot:       ['div.sidebar.sidebar-info-wr.active', 'div.sidebar-info-wr'],

  /**
   * No element carries the Parcel ID uniquely — it is just a tab-row value.
   * lpPanelApn() below resolves it by label and is what content.js should use.
   * This array stays non-empty so the preflight passes.
   */
  detailsApn:        ['span.tab-row__value'],

  /** Label matching handles these; direct selectors would be more fragile. */
  floodFields:       [],
  commercialFields:  []
};

/**
 * On-page LABEL text. Matching is case-insensitive and ignores a trailing
 * colon. These are the exact strings LandPortal renders — verified against a
 * live Lee County parcel.
 */
const LP_LABELS = {
  /**
   * FEMA Coverage (%) is deliberately in this group. It is numeric and
   * unambiguous where the prose is not, and rules.js treats coverage > 0 as
   * decisive regardless of what the text field says.
   */
  flood: [
    'FEMA Flood Zone',
    'FEMA Coverage (%)',
    'Flood Zone',
    'Flood Information',
    'Flood Hazard'
  ],

  commercial: [
    'Parcel Use Description',
    'Parcel Use Code',
    'Zoning Code',
    'Parcel Use',
    'Property Type',
    'Land Use',
    'Zoning'
  ],

  water: [
    'Water Feature',
    'Water Feature type(s)',
    'Water Frontage',
    'Water Type'
  ],

  buildability: [
    'Buildability total (%)',
    'Buildability area (acres)'
  ],

  structure: [
    'Building SqFt',
    'Number of Bedrooms',
    'Number of Baths',
    'Structure Year Built',
    'Improvement Value',
    'Total Market Value',
    'Land Market Value'
  ],

  parcelId: ['Parcel ID']
};

/* ------------------------------------------------------------ run policy */

/**
 * AUTO-DELETE SWITCHES. These decide whether a hit is removed or set aside.
 * Change these, not the rule code, when the boss changes the brief.
 *
 *   'delete' — the row goes to delete.csv
 *   'review' — the row goes to its review file for a human to look at
 */
const LP_WATER_MODE = 'delete_water';   // 'flag' | 'delete_water' | 'keep_only_water'
const LP_COMMERCIAL_MODE = 'review';    // was 'delete' - label, don't delete
const LP_BUILDABILITY_MODE = 'delete';  // 'delete' | 'review'
const LP_MIN_BUILDABILITY_PCT = 50;     // strictly below this deletes; 50.00 is kept
const LP_STRUCTURE_MODE = 'delete';     // 'delete' | 'review'
const LP_MIN_IMPROVEMENT_DELTA = 1000;  // Total Market - Land Market, $
// What a PRESENT but empty "Buildability total (%)" row means.
// 'DELETE'  - no slope data counts as unbuildable (current brief)
// 'UNKNOWN' - send to review instead
const LP_BLANK_BUILDABILITY = 'DELETE';
// A PRESENT but empty "Building SqFt" row. Only "0.0" is a keep; a blank means
// the county did not publish it. 'UNKNOWN' sends those to review.
const LP_BLANK_STRUCTURE_SQFT = 'UNKNOWN'; // 'UNKNOWN' | 'DELETE' | 'KEEP'

/** Empty disables the search-mode step entirely. LandPortal needs no mode. */
const LP_SEARCH_MODE_VALUE = '';
const LP_SEARCH_MODE_REASSERT_EVERY = 25;

const LP_SUBMIT_STRATEGY = 'click';
const LP_MATCH_RULE = 'exact_apn';
const LP_SEARCH_URL = 'https://landportal.com/';

const LP_RESULT_TIMEOUT_MS = 15000;
const LP_DETAILS_TIMEOUT_MS = 15000;
const LP_NAV_RETRIES = 3;
const LP_BATCH_SIZE = 100;
const LP_BATCH_PAUSE_MS = 5000;

/* --------------------------------------------------------------- helpers */

const LP_REQUIRED_SELECTOR_KEYS = ['searchInput', 'detailsRoot'];

function lpMissingSelectorKeys() {
  const missing = LP_REQUIRED_SELECTOR_KEYS.filter(
    (k) => !Array.isArray(LP_SELECTORS[k]) || LP_SELECTORS[k].length === 0
  );
  if (LP_SUBMIT_STRATEGY === 'click' && LP_SELECTORS.searchButton.length === 0) {
    missing.push('searchButton');
  }
  return missing;
}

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

function lpSelectorsConfigured() { return lpMissingSelectorKeys().length === 0; }
function lpNavConfigured() { return lpMissingNavSelectorKeys().length === 0; }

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

/**
 * Read the panel's Parcel ID by label.
 *
 * This is the staleness guard. The panel for APN #1 stays on screen while
 * APN #2 is searched; without an identity check the extension reads the wrong
 * parcel and records it confidently, with plausible-looking evidence. On 3,271
 * rows that is unrecoverable after the fact.
 *
 * Pairs title and value WITHIN one p.tab-row — some rows ship a value with no
 * title, so walking the flat list and pairing each title with the next value
 * shifts every field after the first orphan.
 */
function lpPanelApn(root) {
  const scope = root || document;
  for (const row of scope.querySelectorAll('p.tab-row')) {
    const t = row.querySelector('span.tab-row__title');
    const v = row.querySelector('span.tab-row__value');
    if (!t || !v) continue;
    if (/^parcel\s*id:?$/i.test(String(t.textContent || '').trim())) {
      return String(v.textContent || '').trim();
    }
  }
  return '';
}

/** Panel identity without any text parsing: li[data-propertyid] === sidebar[data-ll_uuid]. */
function lpPanelPropertyId(root) {
  const el = root || lpQuery(LP_SELECTORS.detailsRoot);
  return el && el.dataset ? String(el.dataset.ll_uuid || '') : '';
}

/** Sections render collapsed; values may not be in the DOM until opened. */
function lpOpenAllTabs(root) {
  const scope = root || document;
  let opened = 0;
  scope.querySelectorAll('div.tab').forEach((tab) => {
    if (tab.classList.contains('opened')) return;
    const head = tab.querySelector('p.tab-title');
    if (head) { head.click(); opened += 1; }
  });
  return opened;
}
