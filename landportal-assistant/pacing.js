'use strict';

/**
 * tools/pacing.js
 * LandPortal Assistant — run pacing policy.
 *
 * Pure decision logic, no timers and no chrome APIs, so it can be tested
 * directly (tools/test-pacing.js). background.js holds the state object and
 * performs the actual sleeping and halting.
 *
 * Three protections, each solving a different failure at 3,500 rows:
 *
 *   BACKOFF          transient timeouts mean the portal is struggling; slowing
 *                    down recovers, hammering does not
 *   BREATHER         a short rest every N rows, so a 3-hour run looks less like
 *                    a scraper and more like a person
 *   CIRCUIT BREAKER  25 failures in a row means something systemic — a logged
 *                    out session, changed markup, a rate limit. Burning the
 *                    remaining 3,000 rows will not fix it and destroys the
 *                    evidence of where it started.
 */

(function exposePacing(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  Object.assign(root, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildPacingApi() {

  const LP_PACING_DEFAULTS = {
    baseGapMs: 400,
    maxGapMs: 10000,
    backoffAfter: 3,        // consecutive transient failures before slowing
    batchSize: 100,         // rows between breathers
    batchPauseMs: 5000,
    breakerAfter: 25        // consecutive failures of any kind before halting
  };

  /** Failures that mean "try again more slowly", not "this row is settled". */
  const LP_TRANSIENT_REASONS = new Set([
    'result_timeout', 'step_timeout', 'no_receiver',
    'details_timeout', 'tab_load_timeout', 'panel_timeout', 'panel_apn_timeout'
  ]);

  /** A decided row: the classification worked, whatever the verdict was. */
  const LP_SUCCESS_STATUSES = new Set([
    'KEEP', 'DELETE', 'COMMERCIAL_REVIEW', 'WATER_REVIEW',
    'BUILDABILITY_REVIEW', 'STRUCTURE_REVIEW', 'REVIEW_NO_FLOOD_DATA'
  ]);

  function lpNewPacing(config) {
    const cfg = { ...LP_PACING_DEFAULTS, ...(config || {}) };
    return {
      cfg,
      gapMs: cfg.baseGapMs,
      consecutiveTransient: 0,
      consecutiveFailures: 0,
      rowsSinceBreather: 0,
      rowsProcessed: 0
    };
  }

  function primaryReason(reason) {
    return String(reason || '').split(';')[0].split(':')[0];
  }

  /**
   * Fold one row's outcome into the pacing state.
   *
   * @param {object} pacing  from lpNewPacing, mutated in place
   * @param {{status:string, reason:string}} outcome
   * @returns {{gapMs:number, breather:boolean, halt:boolean, reason:string, changed:string}}
   */
  function lpPacingUpdate(pacing, outcome) {
    const cfg = pacing.cfg;
    const status = (outcome && outcome.status) || '';
    const reason = primaryReason(outcome && outcome.reason);

    const succeeded = LP_SUCCESS_STATUSES.has(status);
    const transient = !succeeded && LP_TRANSIENT_REASONS.has(reason);

    let changed = '';

    if (succeeded) {
      if (pacing.gapMs !== cfg.baseGapMs) changed = 'reset';
      pacing.consecutiveTransient = 0;
      pacing.consecutiveFailures = 0;
      pacing.gapMs = cfg.baseGapMs;
    } else {
      pacing.consecutiveFailures += 1;

      if (transient) {
        pacing.consecutiveTransient += 1;
        if (pacing.consecutiveTransient >= cfg.backoffAfter) {
          const next = Math.min(pacing.gapMs * 2, cfg.maxGapMs);
          if (next !== pacing.gapMs) changed = 'backoff';
          pacing.gapMs = next;
          pacing.consecutiveTransient = 0; // require another run of failures
        }
      } else {
        pacing.consecutiveTransient = 0;
      }
    }

    pacing.rowsProcessed += 1;
    pacing.rowsSinceBreather += 1;

    const halt = pacing.consecutiveFailures >= cfg.breakerAfter;

    let breather = false;
    if (!halt && pacing.rowsSinceBreather >= cfg.batchSize) {
      breather = true;
      pacing.rowsSinceBreather = 0;
    }

    return {
      gapMs: pacing.gapMs,
      breather,
      breatherMs: breather ? cfg.batchPauseMs : 0,
      halt,
      reason: halt
        ? `${pacing.consecutiveFailures} consecutive failures — stopping before the rest of the list is spent`
        : '',
      changed
    };
  }

  return {
    LP_PACING_DEFAULTS,
    LP_TRANSIENT_REASONS,
    LP_SUCCESS_STATUSES,
    lpNewPacing,
    lpPacingUpdate
  };
});
