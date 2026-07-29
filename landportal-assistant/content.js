'use strict';

/**
 * LandPortal Assistant — content script.
 *
 * Performs ONE step per message and returns. The loop lives in background.js
 * on purpose: from Phase 4 onward a step navigates the page, which destroys
 * this script mid-flight. A content-script-driven loop would die with it.
 *
 * Site-specific knowledge lives entirely in selectors.js.
 */

(() => {
  if (window.__lpaContentLoaded) return;
  window.__lpaContentLoaded = true;

  const MSG = {
    PING: 'PING',
    START: 'START',
    PAUSE: 'PAUSE',
    RESUME: 'RESUME',
    SEARCH_APN: 'SEARCH_APN',
    OPEN_RESULT: 'OPEN_RESULT',
    AWAIT_DETAILS: 'AWAIT_DETAILS',
    AWAIT_SEARCH_PAGE: 'AWAIT_SEARCH_PAGE',
    INSPECT_FLOOD: 'INSPECT_FLOOD',
    INSPECT_COMMERCIAL: 'INSPECT_COMMERCIAL'
  };

  /* ------------------------------------------------------------- utilities */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * Set a value on a React/Vue-controlled input.
   *
   * Assigning .value directly updates the DOM but not the framework's internal
   * state, so the app still thinks the field is empty when you submit. Going
   * through the native prototype setter makes React's onChange tracker fire.
   */
  function setNativeValue(element, value) {
    const proto = Object.getPrototypeOf(element);
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');

    if (descriptor && descriptor.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }

    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function pressEnter(element) {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      element.dispatchEvent(new KeyboardEvent(type, {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true
      }));
    }
  }

  /**
   * Resolve once `predicate()` returns truthy, driven by DOM mutations rather
   * than a flat sleep. The timeout is a fallback, not the mechanism.
   */
  function waitFor(predicate, { timeout, root }) {
    const startedAt = Date.now();

    return new Promise((resolve) => {
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (observer) observer.disconnect();
        resolve({ ...result, ms: Date.now() - startedAt });
      };

      const check = () => {
        let value;
        try {
          value = predicate();
        } catch (_) {
          return;
        }
        if (value) finish({ ok: true, value });
      };

      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeout);

      const target = root && root.nodeType === 1 ? root : document.body;
      const observer = new MutationObserver(check);
      observer.observe(target, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true
      });

      check(); // results may already be on screen
    });
  }

  /* --------------------------------------------------------- search action */

  async function searchApn(apn) {
    if (!lpSelectorsConfigured()) {
      return {
        ok: false,
        reason: 'selectors_not_configured',
        detail: `selectors.js is missing: ${lpMissingSelectorKeys().join(', ')}`
      };
    }

    const input = lpQuery(LP_SELECTORS.searchInput);
    if (!input) {
      return { ok: false, reason: 'search_input_not_found', detail: 'searchInput matched nothing' };
    }

    const container = lpQuery(LP_SELECTORS.resultsContainer);
    if (!container) {
      return {
        ok: false,
        reason: 'results_container_not_found',
        detail: 'resultsContainer matched nothing before the search'
      };
    }

    // Snapshot so we can tell "results changed" from "results were already there".
    const beforeCount = lpQueryAll(LP_SELECTORS.resultRow, container).length;
    const beforeText = (container.textContent || '').trim();

    try {
      input.focus();
      setNativeValue(input, '');
      setNativeValue(input, String(apn));
    } catch (err) {
      return { ok: false, reason: 'input_write_failed', detail: String(err && err.message) };
    }

    await sleep(60); // let debounced handlers register the keystroke

    if (LP_SUBMIT_STRATEGY === 'enter') {
      pressEnter(input);
    } else {
      const button = lpQuery(LP_SELECTORS.searchButton);
      if (!button) {
        return { ok: false, reason: 'search_button_not_found', detail: 'searchButton matched nothing' };
      }
      if (button.disabled) {
        return { ok: false, reason: 'search_button_disabled', detail: 'button was disabled' };
      }
      button.click();
    }

    const outcome = await waitFor(() => {
      const empty = lpQuery(LP_SELECTORS.noResults);
      if (empty) return { kind: 'no_results', count: 0 };

      const rows = lpQueryAll(LP_SELECTORS.resultRow, container);
      if (rows.length > 0 && rows.length !== beforeCount) {
        return { kind: 'results', count: rows.length };
      }

      const text = (container.textContent || '').trim();
      if (text && text !== beforeText) return { kind: 'changed', count: rows.length };

      return null;
    }, { timeout: LP_RESULT_TIMEOUT_MS, root: container });

    if (!outcome.ok) {
      return { ok: false, reason: 'result_timeout', detail: `no change in ${LP_RESULT_TIMEOUT_MS}ms` };
    }

    if (outcome.value.kind === 'no_results') {
      return { ok: false, reason: 'no_results', detail: 'empty-state element rendered', ms: outcome.ms };
    }

    return {
      ok: true,
      resultCount: outcome.value.count,
      kind: outcome.value.kind,
      ms: outcome.ms,
      href: location.href
    };
  }


  /* ----------------------------------------------------- result selection */

  /**
   * Pick the result row for this APN under LP_MATCH_RULE and hand back a way
   * to open it. Prefers an href so background.js can navigate deterministically
   * and await tab load; falls back to clicking for JS-routed links.
   */
  function openResult(apn) {
    if (!lpNavConfigured()) {
      return {
        ok: false,
        reason: 'nav_selectors_not_configured',
        detail: `selectors.js is missing: ${lpMissingNavSelectorKeys().join(', ')}`
      };
    }

    const container = lpQuery(LP_SELECTORS.resultsContainer);
    const rows = lpQueryAll(LP_SELECTORS.resultRow, container || document);

    if (rows.length === 0) {
      return { ok: false, reason: 'no_results', detail: 'no result rows on screen' };
    }

    let row = null;

    if (LP_MATCH_RULE === 'first') {
      row = rows[0];
    } else if (LP_MATCH_RULE === 'single_only') {
      if (rows.length > 1) {
        return { ok: false, reason: 'multiple_results', detail: `${rows.length} rows returned` };
      }
      row = rows[0];
    } else {
      // exact_apn — the only rule that cannot open the wrong parcel
      const target = lpNormalizeApn(apn);
      const matches = rows.filter((r) => {
        const cell = lpQuery(LP_SELECTORS.resultRowApn, r);
        const text = cell ? cell.textContent : r.textContent;
        return lpNormalizeApn(text).includes(target) && target.length > 0;
      });

      if (matches.length === 0) {
        return {
          ok: false,
          reason: 'no_exact_match',
          detail: `${rows.length} row(s), none matching ${apn}`
        };
      }
      if (matches.length > 1) {
        return {
          ok: false,
          reason: 'multiple_results',
          detail: `${matches.length} rows matched ${apn}`
        };
      }
      row = matches[0];
    }

    const link = lpQuery(LP_SELECTORS.resultLink, row) || row;
    const href = link && link.href ? link.href : '';

    if (href) {
      return { ok: true, href, rowCount: rows.length, method: 'href' };
    }

    try {
      link.click();
      return { ok: true, href: '', rowCount: rows.length, method: 'click' };
    } catch (err) {
      return { ok: false, reason: 'click_failed', detail: String(err && err.message) };
    }
  }

  /* ------------------------------------------------------- page readiness */

  /** Wait for the details page to render, then confirm it's the right parcel. */
  async function awaitDetails(apn) {
    if (!LP_SELECTORS.detailsRoot.length) {
      return { ok: false, reason: 'nav_selectors_not_configured', detail: 'detailsRoot is empty' };
    }

    const outcome = await waitFor(
      () => lpQuery(LP_SELECTORS.detailsRoot),
      { timeout: LP_DETAILS_TIMEOUT_MS }
    );

    if (!outcome.ok) {
      return { ok: false, reason: 'details_timeout', detail: `detailsRoot absent after ${LP_DETAILS_TIMEOUT_MS}ms` };
    }

    // Verify the parcel identity when a detailsApn selector is available.
    if (LP_SELECTORS.detailsApn.length) {
      const node = lpQuery(LP_SELECTORS.detailsApn);
      const onPage = node ? node.textContent : '';
      const want = lpNormalizeApn(apn);
      const got = lpNormalizeApn(onPage);

      if (want && got && !got.includes(want)) {
        return {
          ok: false,
          reason: 'apn_mismatch',
          detail: `page shows ${String(onPage).trim().slice(0, 40)}, expected ${apn}`
        };
      }

      return { ok: true, apnOnPage: String(onPage).trim(), href: location.href, ms: outcome.ms };
    }

    return { ok: true, apnOnPage: '', href: location.href, ms: outcome.ms };
  }

  /** Wait for the search page to be usable again after coming back. */
  async function awaitSearchPage() {
    const outcome = await waitFor(
      () => lpQuery(LP_SELECTORS.searchInput),
      { timeout: LP_DETAILS_TIMEOUT_MS }
    );

    return outcome.ok
      ? { ok: true, href: location.href, ms: outcome.ms }
      : { ok: false, reason: 'search_page_timeout', detail: 'searchInput never reappeared' };
  }


  /* ------------------------------------------------------ field extraction */

  const labelKey = (s) => String(s || '')
    .replace(/\s+/g, ' ')
    .replace(/[:\u00a0]+$/, '')
    .trim()
    .toLowerCase();

  /**
   * Find the value sitting next to a label, without knowing the markup.
   * Tries the shapes these panels actually use, in order of reliability:
   *   <dt>Label</dt><dd>Value</dd>
   *   <th>Label</th><td>Value</td>
   *   <div>Label</div><div>Value</div>   (sibling)
   *   <tr><td>Label</td><td>Value</td>   (parent's next cell)
   */
  function valueForLabel(labelText) {
    const want = labelKey(labelText);
    if (!want) return null;

    const nodes = document.querySelectorAll(
      'dt, th, td, label, span, div, p, strong, b'
    );

    for (const node of nodes) {
      // Only consider leaf-ish nodes, or the label text is the whole panel.
      if (node.children.length > 2) continue;

      const own = labelKey(node.textContent);
      if (own !== want) continue;

      const candidates = [];

      if (node.tagName === 'DT') {
        let n = node.nextElementSibling;
        while (n && n.tagName !== 'DD') n = n.nextElementSibling;
        if (n) candidates.push(n);
      }

      if (node.nextElementSibling) candidates.push(node.nextElementSibling);

      const parent = node.parentElement;
      if (parent && parent.nextElementSibling) candidates.push(parent.nextElementSibling);
      if (parent) {
        const cells = Array.from(parent.children);
        const idx = cells.indexOf(node);
        if (idx > -1 && cells[idx + 1]) candidates.push(cells[idx + 1]);
      }

      for (const c of candidates) {
        const text = (c.textContent || '').replace(/\s+/g, ' ').trim();
        if (text && labelKey(text) !== want) {
          return { label: String(labelText).trim(), value: text, via: 'label' };
        }
      }
    }

    return null;
  }

  /**
   * Collect the values for one labelled group. Direct selectors win when
   * configured; otherwise fall back to label matching.
   */
  function collectFields(directSelectors, labels, tag) {
    const found = [];

    for (const node of lpQueryAll(directSelectors)) {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) found.push({ label: tag, value: text, via: 'selector' });
    }

    for (const label of labels || []) {
      const hit = valueForLabel(label);
      if (hit) found.push(hit);
    }

    return found;
  }

  const lpLabels = (key) =>
    (typeof LP_LABELS === 'object' && LP_LABELS && LP_LABELS[key]) || [];

  /** Phase 5: read flood fields on the loaded details page and classify. */
  function inspectFlood(apn) {
    if (!lpQuery(LP_SELECTORS.detailsRoot)) {
      return { ok: false, reason: 'not_on_details_page', detail: 'detailsRoot absent' };
    }

    const fields = collectFields(LP_SELECTORS.floodFields, lpLabels('flood'), 'floodFields');
    const verdict = lpClassifyFloodFields(fields);

    return {
      ok: true,
      apn,
      verdict: verdict.verdict,
      reason: verdict.reason,
      evidence: verdict.evidence,
      matched: verdict.matched || '',
      fieldsFound: fields.length,
      details: verdict.details,
      href: location.href
    };
  }

  /** Phase 6: read Parcel Use / Property Type / Zoning and flag commercial. */
  function inspectCommercial(apn) {
    if (!lpQuery(LP_SELECTORS.detailsRoot)) {
      return { ok: false, reason: 'not_on_details_page', detail: 'detailsRoot absent' };
    }

    const fields = collectFields(
      LP_SELECTORS.commercialFields, lpLabels('commercial'), 'commercialFields'
    );
    const verdict = lpClassifyCommercialFields(fields);

    return {
      ok: true,
      apn,
      commercial: verdict.commercial,
      reason: verdict.reason,
      evidence: verdict.evidence,
      matched: verdict.matched || '',
      fieldsFound: fields.length,
      details: verdict.details,
      href: location.href
    };
  }

  /* --------------------------------------------------------------- routing */

  function describe() {
    return { ok: true, href: location.href, readyState: document.readyState, ts: Date.now() };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const type = msg && msg.type;

    switch (type) {
      case MSG.PING:
        sendResponse({
          ...describe(),
          type: 'PONG',
          selectorsConfigured: lpSelectorsConfigured(),
          missingSelectors: lpMissingSelectorKeys()
        });
        return false;

      case MSG.SEARCH_APN:
        searchApn((msg.payload && msg.payload.apn) || '')
          .then(sendResponse)
          .catch((err) => sendResponse({
            ok: false,
            reason: 'exception',
            detail: String((err && err.message) || err)
          }));
        return true; // async

      case MSG.OPEN_RESULT:
        sendResponse(openResult((msg.payload && msg.payload.apn) || ''));
        return false;

      case MSG.AWAIT_DETAILS:
        awaitDetails((msg.payload && msg.payload.apn) || '')
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, reason: 'exception', detail: String(err && err.message) }));
        return true;

      case MSG.AWAIT_SEARCH_PAGE:
        awaitSearchPage()
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, reason: 'exception', detail: String(err && err.message) }));
        return true;

      case MSG.INSPECT_FLOOD:
        sendResponse(inspectFlood((msg.payload && msg.payload.apn) || ''));
        return false;

      case MSG.INSPECT_COMMERCIAL:
        sendResponse(inspectCommercial((msg.payload && msg.payload.apn) || ''));
        return false;

      case MSG.START:
      case MSG.PAUSE:
      case MSG.RESUME:
        sendResponse({ ok: true, type: `${type}_ACK` });
        return false;

      default:
        sendResponse({ ok: false, error: `Unknown message type: ${String(type)}` });
        return false;
    }
  });

  console.debug('[LandPortal Assistant] content ready',
    lpSelectorsConfigured() ? 'selectors OK' : `selectors missing: ${lpMissingSelectorKeys().join(', ')}`);
})();