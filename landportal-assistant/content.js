'use strict';

/**
 * landportal-assistant/content.js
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
    SET_SEARCH_MODE: 'SET_SEARCH_MODE',
    SEARCH_APN: 'SEARCH_APN',
    OPEN_RESULT: 'OPEN_RESULT',
    AWAIT_PANEL: 'AWAIT_PANEL',
    AWAIT_DETAILS: 'AWAIT_DETAILS',
    AWAIT_SEARCH_PAGE: 'AWAIT_SEARCH_PAGE',
    INSPECT_FLOOD: 'INSPECT_FLOOD',
    INSPECT_COMMERCIAL: 'INSPECT_COMMERCIAL',
    INSPECT_WATER: 'INSPECT_WATER',
    INSPECT_BUILDABILITY: 'INSPECT_BUILDABILITY',
    INSPECT_STRUCTURE: 'INSPECT_STRUCTURE'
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

  async function setSearchMode() {
    const want = String(typeof LP_SEARCH_MODE_VALUE === 'string' ? LP_SEARCH_MODE_VALUE : 'APN');
    const dropdown = lpQuery(LP_SELECTORS.searchModeDropdown);

    if (!dropdown) {
      return { ok: false, reason: 'search_mode_not_found', detail: 'searchModeDropdown matched nothing' };
    }

    const current = (dropdown.value || dropdown.textContent || '').replace(/\s+/g, ' ').trim();
    if (current.toUpperCase() === want.toUpperCase()) {
      return { ok: true, mode: want, already: true };
    }

    if (dropdown.tagName === 'SELECT') {
      const option = Array.from(dropdown.options || []).find((opt) =>
        String(opt.value || '').trim().toUpperCase() === want.toUpperCase() ||
        String(opt.textContent || '').trim().toUpperCase() === want.toUpperCase()
      );
      if (!option) return { ok: false, reason: 'search_mode_option_not_found', detail: want };
      dropdown.value = option.value;
      dropdown.dispatchEvent(new Event('input', { bubbles: true }));
      dropdown.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, mode: want };
    }

    dropdown.click();
    await sleep(80);

    const candidates = Array.from(document.querySelectorAll(
      '[role="option"], [role="menuitem"], option, li, button, [data-value]'
    ));
    const option = candidates.find((node) =>
      (node.textContent || '').replace(/\s+/g, ' ').trim().toUpperCase() === want.toUpperCase()
    );

    if (!option) return { ok: false, reason: 'search_mode_option_not_found', detail: want };
    option.click();
    return { ok: true, mode: want };
  }

  function clearSearchInput(input) {
    const clear = lpQuery(LP_SELECTORS.searchClearButton);
    if (clear) clear.click();
    setNativeValue(input, '');
  }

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

    try {
      input.focus();
      clearSearchInput(input);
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

    return { ok: true, kind: 'submitted', href: location.href };
  }


  /* ----------------------------------------------------- result selection */

  /**
   * Pick the result row for this APN under LP_MATCH_RULE and hand back a way
   * to open it. Prefers an href so background.js can navigate deterministically
   * and await tab load; falls back to clicking for JS-routed links.
   */
  async function openResult(apn) {
    if (!lpNavConfigured()) {
      return {
        ok: false,
        reason: 'nav_selectors_not_configured',
        detail: `selectors.js is missing: ${lpMissingNavSelectorKeys().join(', ')}`
      };
    }

    const currentResultState = () => {
      const currentContainer = lpQuery(LP_SELECTORS.resultsContainer);
      const currentRows = lpQueryAll(LP_SELECTORS.resultRow, currentContainer || document);
      return { container: currentContainer, rows: currentRows };
    };

    let { container, rows } = currentResultState();

    if (rows.length === 0) {
      const outcome = await waitFor(() => {
        const empty = lpQuery(LP_SELECTORS.noResults);
        if (empty) return { kind: 'no_results', rows: [] };

        const { container: currentContainer, rows: currentRows } = currentResultState();
        return currentRows.length
          ? { kind: 'results', container: currentContainer, rows: currentRows }
          : null;
      }, { timeout: LP_RESULT_TIMEOUT_MS, root: document.body });

      if (!outcome.ok) {
        return { ok: false, reason: 'result_timeout', detail: `no result rows in ${LP_RESULT_TIMEOUT_MS}ms` };
      }
      if (outcome.value.kind === 'no_results') {
        return { ok: false, reason: 'no_results', detail: 'empty-state element rendered', ms: outcome.ms };
      }

      container = outcome.value.container;
      rows = outcome.value.rows;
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
      const findMatches = (candidateRows) => candidateRows.filter((r) => {
        const cell = lpQuery(LP_SELECTORS.resultRowApn, r);
        const text = cell ? cell.textContent : r.textContent;
        return lpNormalizeApn(text) === target && target.length > 0;
      });
      let matches = findMatches(rows);

      if (matches.length === 0) {
        const outcome = await waitFor(() => {
          const empty = lpQuery(LP_SELECTORS.noResults);
          if (empty) return { kind: 'no_results', rows: [] };

          const state = currentResultState();
          const currentMatches = findMatches(state.rows);
          return currentMatches.length
            ? { kind: 'matches', container: state.container, rows: state.rows, matches: currentMatches }
            : null;
        }, { timeout: LP_RESULT_TIMEOUT_MS, root: document.body });

        if (!outcome.ok) {
          const state = currentResultState();
          return {
            ok: false,
            reason: 'no_exact_match',
            detail: `${state.rows.length} row(s), none matching ${apn}`
          };
        }
        if (outcome.value.kind === 'no_results') {
          return { ok: false, reason: 'no_results', detail: 'empty-state element rendered', ms: outcome.ms };
        }

        container = outcome.value.container;
        rows = outcome.value.rows;
        matches = outcome.value.matches;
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
  async function awaitPanel(apn) {
    if (!LP_SELECTORS.detailsRoot.length) {
      return {
        ok: false,
        reason: 'panel_selectors_not_configured',
        detail: 'detailsRoot is required for panel staleness checks'
      };
    }

    const want = lpNormalizeApn(apn);
    const outcome = await waitFor(() => {
      const panel = lpQuery(LP_SELECTORS.detailsRoot);
      if (!panel) return null;
      if (panel.getAttribute('aria-busy') === 'true') return null;
      const onPage = lpPanelApn(panel);
      return want && lpNormalizeApn(onPage) === want ? { panel, apnOnPage: onPage } : null;
    }, { timeout: LP_DETAILS_TIMEOUT_MS, root: document.body });

    if (!outcome.ok) {
      const onPage = lpPanelApn(lpQuery(LP_SELECTORS.detailsRoot));
      return { ok: false, reason: 'panel_apn_timeout',
        detail: `panel Parcel ID stayed ${onPage || '(blank)'}, expected ${apn}` };
    }

    return {
      ok: true,
      apnOnPage: outcome.value.apnOnPage,
      href: location.href,
      ms: outcome.ms
    };
  }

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

    const onPage = lpPanelApn(lpQuery(LP_SELECTORS.detailsRoot));
    const want = lpNormalizeApn(apn);
    const got = lpNormalizeApn(onPage);

    if (want && got && got !== want) {
      return {
        ok: false,
        reason: 'apn_mismatch',
        detail: `panel shows ${onPage.slice(0, 40)}, expected ${apn}`
      };
    }

    return { ok: true, apnOnPage: onPage, href: location.href, ms: outcome.ms };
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
  function valueForLabel(labelText, root) {
    const want = labelKey(labelText);
    if (!want) return null;

    const scope = root || document;
    const nodes = scope.querySelectorAll(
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
  function collectFields(directSelectors, labels, tag, root) {
    const found = [];

    for (const node of lpQueryAll(directSelectors, root)) {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) found.push({ label: tag, value: text, via: 'selector' });
    }

    for (const label of labels || []) {
      const hit = valueForLabel(label, root);
      if (hit) found.push(hit);
    }

    return found;
  }

  const lpLabels = (key) =>
    (typeof LP_LABELS === 'object' && LP_LABELS && LP_LABELS[key]) || [];

  async function readyPanelSections(panel) {
    const need = ['fema flood zone', 'buildability total (%)', 'structure year built'];
    for (let i = 0; i < 20; i += 1) {
      lpOpenAllTabs(panel);
      const titles = Array.from(panel.querySelectorAll('span.tab-row__title'))
        .map((t) => (t.textContent || '').trim().toLowerCase());
      if (need.every((n) => titles.includes(n))) return true;
      await sleep(150);
    }
    return false;
  }

  /** Phase 5: read flood fields on the loaded details page and classify. */
  async function inspectFlood(apn) {
    const panel = lpQuery(LP_SELECTORS.detailsRoot);
    if (!panel) {
      return { ok: false, reason: 'not_on_details_page', detail: 'detailsRoot absent' };
    }
    const sectionsReady = await readyPanelSections(panel);

    const fields = collectFields(LP_SELECTORS.floodFields, lpLabels('flood'), 'floodFields', panel);
    const verdict = lpClassifyFloodFields(fields);

    return {
      ok: true,
      apn,
      verdict: verdict.verdict,
      reason: verdict.reason,
      evidence: verdict.evidence,
      matched: verdict.matched || '',
      fieldsFound: fields.length,
      sectionsReady,
      details: verdict.details,
      href: location.href
    };
  }

  /** Phase 6: read Parcel Use / Property Type / Zoning and flag commercial. */
  async function inspectCommercial(apn) {
    const panel = lpQuery(LP_SELECTORS.detailsRoot);
    if (!panel) {
      return { ok: false, reason: 'not_on_details_page', detail: 'detailsRoot absent' };
    }
    await readyPanelSections(panel);

    const fields = collectFields(
      LP_SELECTORS.commercialFields, lpLabels('commercial'), 'commercialFields', panel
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
      mode: typeof LP_COMMERCIAL_MODE === 'string' ? LP_COMMERCIAL_MODE : 'review',
      details: verdict.details,
      href: location.href
    };
  }

  async function inspectWater(apn) {
    const panel = lpQuery(LP_SELECTORS.detailsRoot);
    if (!panel) {
      return { ok: false, reason: 'not_on_details_page', detail: 'detailsRoot absent' };
    }
    await readyPanelSections(panel);

    const fields = collectFields([], lpLabels('water'), 'waterFields', panel);
    const verdict = lpClassifyWaterFields(fields);

    return {
      ok: true,
      apn,
      water: verdict.water,
      reason: verdict.reason,
      evidence: verdict.evidence,
      matched: verdict.matched || '',
      fieldsFound: fields.length,
      details: verdict.details,
      mode: typeof LP_WATER_MODE === 'string' ? LP_WATER_MODE : 'flag',
      href: location.href
    };
  }

  async function inspectBuildability(apn) {
    const panel = lpQuery(LP_SELECTORS.detailsRoot);
    if (!panel) {
      return { ok: false, reason: 'not_on_details_page', detail: 'detailsRoot absent' };
    }
    const sectionsReady = await readyPanelSections(panel);

    const fields = collectFields([], lpLabels('buildability'), 'buildabilityFields', panel);
    const verdict = lpClassifyBuildabilityFields(fields);

    return {
      ok: true,
      apn,
      verdict: verdict.verdict,
      reason: verdict.reason,
      evidence: verdict.evidence,
      pct: verdict.pct,
      mode: typeof LP_BUILDABILITY_MODE === 'string' ? LP_BUILDABILITY_MODE : 'review',
      fieldsFound: fields.length,
      sectionsReady,
      details: verdict.details,
      href: location.href
    };
  }

  async function inspectStructure(apn) {
    const panel = lpQuery(LP_SELECTORS.detailsRoot);
    if (!panel) {
      return { ok: false, reason: 'not_on_details_page', detail: 'detailsRoot absent' };
    }
    const sectionsReady = await readyPanelSections(panel);

    const fields = collectFields([], lpLabels('structure'), 'structureFields', panel);
    const verdict = lpClassifyStructureFields(fields);

    return {
      ok: true,
      apn,
      verdict: verdict.verdict,
      reason: verdict.reason,
      evidence: verdict.evidence,
      sqft: verdict.sqft,
      signals: verdict.signals,
      mode: typeof LP_STRUCTURE_MODE === 'string' ? LP_STRUCTURE_MODE : 'review',
      fieldsFound: fields.length,
      sectionsReady,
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

      case MSG.SET_SEARCH_MODE:
        setSearchMode()
          .then(sendResponse)
          .catch((err) => sendResponse({
            ok: false,
            reason: 'exception',
            detail: String((err && err.message) || err)
          }));
        return true;

      case MSG.OPEN_RESULT:
        openResult((msg.payload && msg.payload.apn) || '')
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, reason: 'exception', detail: String(err && err.message) }));
        return true;

      case MSG.AWAIT_PANEL:
        awaitPanel((msg.payload && msg.payload.apn) || '')
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, reason: 'exception', detail: String(err && err.message) }));
        return true;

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
        inspectFlood((msg.payload && msg.payload.apn) || '')
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, reason: 'exception', detail: String(err && err.message) }));
        return true;

      case MSG.INSPECT_COMMERCIAL:
        inspectCommercial((msg.payload && msg.payload.apn) || '')
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, reason: 'exception', detail: String(err && err.message) }));
        return true;

      case MSG.INSPECT_WATER:
        inspectWater((msg.payload && msg.payload.apn) || '')
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, reason: 'exception', detail: String(err && err.message) }));
        return true;

      case MSG.INSPECT_BUILDABILITY:
        inspectBuildability((msg.payload && msg.payload.apn) || '')
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, reason: 'exception', detail: String(err && err.message) }));
        return true;

      case MSG.INSPECT_STRUCTURE:
        inspectStructure((msg.payload && msg.payload.apn) || '')
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, reason: 'exception', detail: String(err && err.message) }));
        return true;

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
