/**
 * tools/test-pacing.js
 * Unit tests for pacing.js.  node tools/test-pacing.js
 * Pure Node — no Chrome, no timers, no network.
 */
const path = require('path');
const P = require(path.join(__dirname, '..', 'pacing.js'));

let failed = 0;
const check = (name, cond, extra) => {
  if (!cond) failed += 1;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

const ok = (status) => ({ status: status || 'KEEP', reason: '' });
const timeout = () => ({ status: 'search_failed', reason: 'result_timeout' });
const panelTimeout = () => ({ status: 'nav_failed', reason: 'panel_apn_timeout' });
const settled = () => ({ status: 'no_results', reason: 'no_results' });

/* ------------------------------- backoff -------------------------------- */

console.log('backoff on consecutive transient failures');
{
  const p = P.lpNewPacing();
  check('starts at the base gap', p.gapMs === 400, `${p.gapMs}ms`);

  let r = P.lpPacingUpdate(p, timeout());
  check('one timeout does not slow us down', r.gapMs === 400, `${r.gapMs}ms`);
  r = P.lpPacingUpdate(p, timeout());
  check('two timeouts still at base', r.gapMs === 400, `${r.gapMs}ms`);
  r = P.lpPacingUpdate(p, timeout());
  check('third consecutive timeout doubles the gap', r.gapMs === 800, `${r.gapMs}ms`);
  check('the change is reported for logging', r.changed === 'backoff');

  for (let i = 0; i < 3; i += 1) r = P.lpPacingUpdate(p, timeout());
  check('it keeps doubling', r.gapMs === 1600, `${r.gapMs}ms`);

  for (let i = 0; i < 40; i += 1) r = P.lpPacingUpdate(p, timeout());
  check('but never past the 10s ceiling', r.gapMs === 10000, `${r.gapMs}ms`);
}

console.log('\npanel APN timeouts are transient');
{
  const p = P.lpNewPacing();
  let r;
  for (let i = 0; i < 3; i += 1) r = P.lpPacingUpdate(p, panelTimeout());
  check('third panel_apn_timeout doubles the gap', r.gapMs === 800, `${r.gapMs}ms`);
  check('panel_apn_timeout reports backoff', r.changed === 'backoff');
}

console.log('\nrecovery');
{
  const p = P.lpNewPacing();
  for (let i = 0; i < 6; i += 1) P.lpPacingUpdate(p, timeout());
  check('slowed down first', p.gapMs > 400, `${p.gapMs}ms`);
  const r = P.lpPacingUpdate(p, ok('DELETE'));
  check('one success snaps back to base', r.gapMs === 400, `${r.gapMs}ms`);
  check('the reset is reported', r.changed === 'reset');
}

console.log('\nsettled failures are not transient');
{
  const p = P.lpNewPacing();
  let r;
  for (let i = 0; i < 10; i += 1) r = P.lpPacingUpdate(p, settled());
  check('no_results never triggers backoff', r.gapMs === 400, `${r.gapMs}ms`);
  check('but it still counts toward the breaker', p.consecutiveFailures === 10);
}

/* ----------------------------- circuit breaker --------------------------- */

console.log('\ncircuit breaker');
{
  const p = P.lpNewPacing();
  let r;
  for (let i = 0; i < 24; i += 1) r = P.lpPacingUpdate(p, timeout());
  check('24 consecutive failures keeps running', r.halt === false);
  r = P.lpPacingUpdate(p, timeout());
  check('25 halts the run', r.halt === true);
  check('with a reason worth logging', /consecutive failures/.test(r.reason), r.reason);
}

console.log('\nbreaker resets on any success');
{
  const p = P.lpNewPacing();
  for (let i = 0; i < 24; i += 1) P.lpPacingUpdate(p, timeout());
  P.lpPacingUpdate(p, ok('KEEP'));
  let r;
  for (let i = 0; i < 24; i += 1) r = P.lpPacingUpdate(p, timeout());
  check('a single good row buys another 24', r.halt === false, `${p.consecutiveFailures} consecutive`);
}

console.log('\nreview verdicts count as successes, not failures');
{
  const p = P.lpNewPacing();
  let r;
  for (let i = 0; i < 30; i += 1) r = P.lpPacingUpdate(p, ok('COMMERCIAL_REVIEW'));
  check('COMMERCIAL_REVIEW never trips the breaker', r.halt === false);
  for (let i = 0; i < 30; i += 1) r = P.lpPacingUpdate(p, ok('WATER_REVIEW'));
  check('WATER_REVIEW never trips the breaker', r.halt === false);
  for (let i = 0; i < 30; i += 1) r = P.lpPacingUpdate(p, ok('BUILDABILITY_REVIEW'));
  check('BUILDABILITY_REVIEW never trips the breaker', r.halt === false);
  for (let i = 0; i < 30; i += 1) r = P.lpPacingUpdate(p, ok('STRUCTURE_REVIEW'));
  check('STRUCTURE_REVIEW never trips the breaker', r.halt === false);
  for (let i = 0; i < 30; i += 1) r = P.lpPacingUpdate(p, ok('REVIEW_NO_FLOOD_DATA'));
  check('REVIEW_NO_FLOOD_DATA never trips the breaker', r.halt === false);
}

/* -------------------------------- breather ------------------------------- */

console.log('\nbatch breather');
{
  const p = P.lpNewPacing();
  let breathers = 0;
  for (let i = 1; i <= 350; i += 1) {
    const r = P.lpPacingUpdate(p, ok('KEEP'));
    if (r.breather) {
      breathers += 1;
      check(`breather at row ${i}`, i % 100 === 0, `row ${i}`);
      check('breather carries a pause length', r.breatherMs === 5000);
    }
  }
  check('three breathers in 350 rows', breathers === 3, `got ${breathers}`);
}

console.log('\nhalting suppresses the breather');
{
  const p = P.lpNewPacing({ batchSize: 10, breakerAfter: 10 });
  let r;
  for (let i = 0; i < 10; i += 1) r = P.lpPacingUpdate(p, timeout());
  check('halt wins over breather on the same row', r.halt === true && r.breather === false);
}

/* ------------------------------- full run -------------------------------- */

console.log('\n3,506-row simulation with a realistic failure mix');
{
  const p = P.lpNewPacing();
  let halted = false;
  let breathers = 0;
  let slowRows = 0;

  for (let i = 0; i < 3506; i += 1) {
    // ~3% scattered failures, never 25 in a row
    const outcome = (i % 33 === 0) ? timeout() : ok(i % 9 === 0 ? 'DELETE' : 'KEEP');
    const r = P.lpPacingUpdate(p, outcome);
    if (r.halt) halted = true;
    if (r.breather) breathers += 1;
    if (r.gapMs > 400) slowRows += 1;
  }

  check('scattered failures never trip the breaker', halted === false);
  check('35 breathers over the run', breathers === 35, `got ${breathers}`);
  check('pace stays at base when failures are isolated', slowRows === 0, `${slowRows} slow rows`);
  check('every row was counted', p.rowsProcessed === 3506, `${p.rowsProcessed}`);
}

console.log(failed === 0 ? '\nAll tests passed.' : `\n${failed} test(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
