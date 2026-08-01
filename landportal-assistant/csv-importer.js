/**
 * landportal-assistant/csv-importer.js
 */
'use strict';
(function exposeCsvImport(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.LPCsvImport = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildCsvImportApi() {
  function text(value) {
    return String(value == null ? '' : value).trim();
  }

  function norm(value) {
    return text(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function isEmptyRow(row) {
    return !Array.isArray(row) || row.every((field) => text(field) === '');
  }

  function findHeaderRow(rows) {
    if (!Array.isArray(rows)) return -1;
    return rows.findIndex((row) => (
      Array.isArray(row) && row.some((field) => norm(field) === 'apn')
    ));
  }

  function headersFromRow(row) {
    return Array.isArray(row) ? row.map(text) : [];
  }

  function dataRowsAfterHeader(rows, headerIndex) {
    if (!Array.isArray(rows) || headerIndex < 0) return [];
    return rows.slice(headerIndex + 1).filter((row) => !isEmptyRow(row));
  }

  function cellAt(row, index) {
    if (!Array.isArray(row) || index < 0 || index >= row.length) return '';
    return row[index] == null ? '' : row[index];
  }

  return {
    cellAt,
    dataRowsAfterHeader,
    findHeaderRow,
    headersFromRow,
    isEmptyRow
  };
});
