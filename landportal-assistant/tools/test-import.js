/**
 * tools/test-import.js
 * Unit tests for csv-importer.js. Run from the extension folder:
 *   node tools/test-import.js
 */
const path = require('path');
const Papa = require(path.join(__dirname, '..', 'vendor', 'papaparse.min.js'));
const csvImport = require(path.join(__dirname, '..', 'csv-importer.js'));

let failed = 0;
const check = (name, cond, extra) => {
  if (!cond) failed += 1;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

const csv = [
  'LEHIGH ACRES - ZIP 33971',
  'Owner Name,Mailing Address,Mail City,Mail State,Mail Zip,Property Address,Parcel City,Parcel State,Parcel Zip,APN',
  'Alice Example,PO Box 1,Miami,FL,33101,1 First St,Lehigh Acres,FL,33971,100-200-300',
  ',,,,,,,,,',
  '  ,  ,  ,  ,  ,  ,  ,  ,  ,  ',
  'Bob Example,PO Box 2,Tampa,FL,33601,2 Second St,Lehigh Acres,FL,33971,400-500-600'
].join('\n');

const parsed = Papa.parse(csv, { header: false, skipEmptyLines: false });
const rows = parsed.data;
const headerIndex = csvImport.findHeaderRow(rows);
const headers = csvImport.headersFromRow(rows[headerIndex]);
const dataRows = csvImport.dataRowsAfterHeader(rows, headerIndex);
const apnIndex = headers.indexOf('APN');
const ownerIndex = headers.indexOf('Owner Name');

console.log('header detection');
check('title row is skipped', headerIndex === 1, `got ${headerIndex}`);
check('APN column remains available for alias matching', headers.includes('APN'));
check('header cells are trimmed', headers[0] === 'Owner Name');

console.log('\nblank rows');
check('comma-only rows are empty', csvImport.isEmptyRow(rows[3]));
check('whitespace-only comma rows are empty', csvImport.isEmptyRow(rows[4]));
check('blank rows after header are skipped', dataRows.length === 2, `got ${dataRows.length}`);

console.log('\ncell mapping');
check('first data APN maps by detected header index',
  csvImport.cellAt(dataRows[0], apnIndex) === '100-200-300');
check('second data owner maps by detected header index',
  csvImport.cellAt(dataRows[1], ownerIndex) === 'Bob Example');

console.log(failed === 0 ? '\nAll tests passed.' : `\n${failed} test(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
