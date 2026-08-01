/**
 * tools/selector-probe.js
 * LandPortal Assistant — selector probe.
 *
 * Open LandPortal, press F12 → Console, paste this whole file, hit Enter.
 * It prints ranked candidates for each selector slot in selectors.js, with
 * a ready-to-paste selector string for each.
 *
 * Run it TWICE: once before searching, and once with a property side panel
 * open so detailsRoot/detailsApn candidates are visible.
 *
 * It only reads the DOM. It changes nothing.
 */
(() => {
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s);

  // Build the most stable selector available for an element.
  function selectorFor(el) {
    if (el.id) return `#${esc(el.id)}`;
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'name', 'aria-label']) {
      const v = el.getAttribute(attr);
      if (v) return `${el.tagName.toLowerCase()}[${attr}="${v}"]`;
    }
    const cls = (el.className || '').toString().trim().split(/\s+/)
      .filter((c) => c && !/^(ng-|is-|has-)/.test(c) && !/\d{4,}/.test(c))[0];
    if (cls) return `${el.tagName.toLowerCase()}.${esc(cls)}`;
    return el.tagName.toLowerCase();
  }

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const describe = (el) => ({
    selector: selectorFor(el),
    tag: el.tagName.toLowerCase(),
    id: el.id || '',
    name: el.getAttribute('name') || '',
    placeholder: el.getAttribute('placeholder') || '',
    ariaLabel: el.getAttribute('aria-label') || '',
    text: (el.innerText || el.value || '').trim().slice(0, 40),
    visible: visible(el),
    el
  });

  const APN_HINT = /apn|parcel|strap|folio|account|search/i;

  const inputs = Array.from(document.querySelectorAll('input, textarea'))
    .filter(visible)
    .map(describe)
    .sort((a, b) => {
      const score = (x) => APN_HINT.test(
        `${x.id} ${x.name} ${x.placeholder} ${x.ariaLabel}`
      ) ? 0 : 1;
      return score(a) - score(b);
    });

  const buttons = Array.from(document.querySelectorAll(
    'button, input[type="submit"], [role="button"], a.btn'
  )).filter(visible).map(describe)
    .sort((a, b) => (/search|find|go|submit/i.test(a.text) ? 0 : 1)
                  - (/search|find|go|submit/i.test(b.text) ? 0 : 1));

  const dropdowns = Array.from(document.querySelectorAll(
    'select, button, [role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"]'
  )).filter(visible).map(describe)
    .sort((a, b) => (/apn|parcel|select value|status|price|details|type/i.test(a.text + a.ariaLabel) ? 0 : 1)
                  - (/apn|parcel|select value|status|price|details|type/i.test(b.text + b.ariaLabel) ? 0 : 1));

  const clearButtons = buttons.filter((b) =>
    /^(?:x|×|clear)$/i.test(b.text) || /clear|reset/i.test(b.ariaLabel)
  );

  // Likely results containers: elements holding several repeated children.
  const containers = Array.from(document.querySelectorAll('div, ul, tbody, section'))
    .filter((el) => {
      if (!visible(el)) return false;
      const kids = Array.from(el.children);
      if (kids.length < 2) return false;
      const tags = new Set(kids.map((k) => k.tagName));
      return tags.size <= 2 && kids.length >= 2 && el.children.length <= 200;
    })
    .map((el) => ({
      ...describe(el),
      childCount: el.children.length,
      childTag: el.children[0] ? el.children[0].tagName.toLowerCase() : ''
    }))
    .sort((a, b) => b.childCount - a.childCount)
    .slice(0, 8);

  const panels = Array.from(document.querySelectorAll('aside, section, div, [role="region"], [role="dialog"]'))
    .filter((el) => visible(el) && /parcel id|owner name|property overview|parcel address/i.test(el.innerText || ''))
    .map((el) => ({
      ...describe(el),
      text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 90)
    }))
    .slice(0, 8);

  const parcelIdNodes = Array.from(document.querySelectorAll('dt, th, td, label, span, div, p, strong, b'))
    .filter((el) => visible(el) && /parcel id/i.test((el.innerText || el.textContent || '').trim()))
    .map(describe)
    .slice(0, 12);

  const show = (title, rows, cols) => {
    console.log(`%c\n${title}`, 'font-weight:bold;font-size:13px');
    if (!rows.length) { console.log('  (none found)'); return; }
    console.table(rows.map((r) => {
      const o = {};
      cols.forEach((c) => { o[c] = r[c]; });
      return o;
    }));
  };

  console.log('%cLandPortal Assistant — selector probe',
    'font-weight:bold;font-size:15px;color:#0B5FA5');
  console.log(`URL: ${location.href}`);

  show('1. searchInput candidates (APN-ish ones first)', inputs,
    ['selector', 'id', 'name', 'placeholder', 'ariaLabel']);
  show('2. searchButton candidates (Search/Find/Go first)', buttons,
    ['selector', 'text', 'id', 'ariaLabel']);
  show('3. searchModeDropdown candidates', dropdowns,
    ['selector', 'text', 'id', 'ariaLabel']);
  show('4. searchClearButton candidates', clearButtons,
    ['selector', 'text', 'id', 'ariaLabel']);
  show('5. resultsContainer candidates (most repeated children first)', containers,
    ['selector', 'childCount', 'childTag', 'id']);
  show('6. detailsRoot candidates (property side panel)', panels,
    ['selector', 'text', 'id', 'ariaLabel']);
  show('7. detailsApn / Parcel ID candidates', parcelIdNodes,
    ['selector', 'text', 'id', 'ariaLabel']);

  console.log(
    '%cPaste the winners into selectors.js, e.g.\n' +
    "  searchInput:        ['#apn-search'],\n" +
    "  searchModeDropdown: ['button[aria-label=\"Search mode\"]'],\n" +
    "  searchClearButton:  ['button[aria-label=\"Clear search\"]'],\n" +
    "  searchButton:       ['button[aria-label=\"Search\"]'],\n" +
    "  detailsRoot:        ['aside.property-panel'],\n" +
    "  detailsApn:         ['[data-field=\"parcel-id\"]'],",
    'color:#1F6F4A'
  );
  console.log('Hover a row and expand `el` in the table to highlight the node.');

  return { inputs, buttons, dropdowns, clearButtons, containers, panels, parcelIdNodes };
})();
