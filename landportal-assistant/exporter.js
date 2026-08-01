'use strict';

(function exposeExporter(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  Object.assign(root, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildExporterApi() {

/**
 * landportal-assistant/exporter.js
 * LandPortal Assistant — export shaping.
 *
 * Pure functions, no DOM and no SheetJS. popup.js feeds the rows from here
 * into SheetJS to serialise. Kept separate so ordering and categorisation can
 * be tested directly (tools/test-export.js).
 */

/** Column order is fixed by spec. */
const LP_EXPORT_COLUMNS = [
  'Owner',
  'APN',
  'Property Address',
  'Decision',
  'Reason',
  'Evidence',
  'Timestamp'
];

/** Which property.status values land in which file. */
const LP_EXPORT_CATEGORIES = [
  { file: 'delete.csv', key: 'delete', statuses: ['DELETE'] },
  { file: 'water_review.csv', key: 'water', statuses: ['WATER_REVIEW'] },
  { file: 'keep.csv', key: 'keep', statuses: ['KEEP'] },
  {
    file: 'unresolved.csv',
    key: 'unresolved',
    statuses: [
      'pending',
      'search_failed',
      'no_results',
      'nav_failed',
      'multiple_results',
      'REVIEW_NO_FLOOD_DATA',
      'BUILDABILITY_REVIEW',
      'STRUCTURE_REVIEW',
      'COMMERCIAL_REVIEW'
    ]
  }
];

/**
 * Every status that is NOT written to one of the three files. Tracked openly
 * so unresolved rows are reported rather than silently dropped — a row that
 * appears in no export is the failure nobody notices until it matters.
 */
function lpUnresolvedProperties(properties) {
  const exported = new Set(
    LP_EXPORT_CATEGORIES
      .filter((c) => c.key !== 'unresolved')
      .flatMap((c) => c.statuses)
  );
  return (properties || []).filter((p) => !exported.has(p && p.status));
}

/**
 * Build export rows for a set of statuses.
 *
 * Original CSV import order is preserved: `properties` is never reordered by
 * background.js, and filtering is order-stable.
 *
 * @param {Array} properties
 * @param {string[]} statuses
 * @param {string} fallbackTimestamp used when a row has no decidedAt
 */
function lpExportRows(properties, statuses, fallbackTimestamp) {
  const want = new Set(statuses || []);

  return (properties || [])
    .filter((p) => p && want.has(p.status))
    .map((p) => lpExportRow(p, fallbackTimestamp));
}

function lpExportRow(p, fallbackTimestamp) {
  return {
    Owner: p.owner || '',
    APN: p.apn || '',
    'Property Address': p.address || '',
    Decision: p.status || '',
    Reason: p.reason || '',
    Evidence: p.evidence || '',
    Timestamp: p.decidedAt || fallbackTimestamp || ''
  };
}

function lpExportRowsForCategory(properties, category, fallbackTimestamp) {
  if (!category || category.key !== 'unresolved') {
    return lpExportRows(properties, (category && category.statuses) || [], fallbackTimestamp);
  }
  return lpUnresolvedProperties(properties)
    .map((p) => ({
      ...lpExportRow(p, fallbackTimestamp)
    }));
}

/** Counts per category, for enabling the download buttons. */
function lpExportCounts(properties) {
  const counts = {};
  for (const cat of LP_EXPORT_CATEGORIES) {
    counts[cat.key] = cat.key === 'unresolved'
      ? lpUnresolvedProperties(properties).length
      : (properties || []).filter((p) => p && cat.statuses.includes(p.status)).length;
  }
  return counts;
}

  return {
    LP_EXPORT_COLUMNS,
    LP_EXPORT_CATEGORIES,
    lpExportRows,
    lpExportRowsForCategory,
    lpExportCounts,
    lpUnresolvedProperties
  };
});
