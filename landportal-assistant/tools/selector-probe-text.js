/**
 * tools/selector-probe-text.js
 *
 * Same job as selector-probe.js, but the output is one plain-text block that
 * lands on your clipboard — paste it straight into chat.
 *
 * HOW TO USE
 *   1. Open LandPortal, logged in.
 *   2. F12 -> Console. Paste this whole file. Enter.
 *   3. Ctrl+V into chat.
 *
 * Run it three times and send all three:
 *   A) search view, before searching
 *   B) right after results appear
 *   C) with a property panel open  (use 19-44-26-L3-04020.0200 — you already
 *      know that one is Water Feature: Yes / Canal / Lehigh Acres 33971)
 *
 * Read-only. It changes nothing on the page.
 */
(() => {
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s);
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const txt = (el) => (el.innerText || el.value || '').replace(/\s+/g, ' ').trim();

  /** Most stable selector available for an element. */
  function sel(el) {
    if (!el || !el.tagName) return '';
    if (el.id) return `#${esc(el.id)}`;
    for (const a of ['data-testid', 'data-test', 'data-cy', 'name', 'aria-label', 'placeholder']) {
      const v = el.getAttribute && el.getAttribute(a);
      if (v) return `${el.tagName.toLowerCase()}[${a}="${v}"]`;
    }
    const cls = (el.className || '').toString().trim().split(/\s+/)
      .filter((c) => c && !/^(ng-|is-|has-|css-)/.test(c) && !/\d{4,}/.test(c))[0];
    if (cls) return `${el.tagName.toLowerCase()}.${esc(cls)}`;
    return el.tagName.toLowerCase();
  }

  const out = [];
  const line = (s) => out.push(s);
  const rule = (t) => { line(''); line(`--- ${t} ---`); };

  line('LANDPORTAL SELECTOR PROBE');
  line(`url: ${location.href}`);
  line(`host: ${location.host}`);

  /* ---- inputs ---- */
  rule('INPUTS  (APN/parcel/search scored first)');
  const hint = /apn|parcel|strap|folio|account|search/i;
  Array.from(document.querySelectorAll('input,textarea'))
    .filter(vis)
    .map((el) => ({ el, s: sel(el),
      meta: [el.id && `id=${el.id}`, el.name && `name=${el.name}`,
             el.placeholder && `ph="${el.placeholder}"`,
             el.getAttribute('aria-label') && `aria="${el.getAttribute('aria-label')}"`,
             el.value && `value="${String(el.value).slice(0, 30)}"`].filter(Boolean).join(' ') }))
    .sort((a, b) => (hint.test(a.meta + a.s) ? 0 : 1) - (hint.test(b.meta + b.s) ? 0 : 1))
    .slice(0, 12)
    .forEach((x) => line(`  ${x.s}    ${x.meta}`));

  /* ---- buttons ---- */
  rule('BUTTONS  (search/find/go scored first)');
  Array.from(document.querySelectorAll('button,input[type=submit],[role=button],a.btn'))
    .filter(vis)
    .map((el) => ({ s: sel(el), t: txt(el).slice(0, 30), dis: el.disabled ? ' DISABLED' : '' }))
    .sort((a, b) => (/search|find|go|submit/i.test(a.t) ? 0 : 1) - (/search|find|go|submit/i.test(b.t) ? 0 : 1))
    .slice(0, 14)
    .forEach((x) => line(`  ${x.s}    text="${x.t}"${x.dis}`));

  /* ---- selects (search-mode dropdown) ---- */
  rule('SELECTS / DROPDOWNS');
  Array.from(document.querySelectorAll('select,[role=combobox],[role=listbox]'))
    .filter(vis)
    .slice(0, 8)
    .forEach((el) => {
      const opts = Array.from(el.querySelectorAll('option')).map((o) => o.textContent.trim()).slice(0, 8);
      line(`  ${sel(el)}    value="${el.value || txt(el).slice(0, 20)}"${opts.length ? `  options=[${opts.join('|')}]` : ''}`);
    });

  /* ---- repeated-child containers: results list or panel ---- */
  rule('CONTAINERS  (most repeated children first)');
  Array.from(document.querySelectorAll('div,ul,tbody,section'))
    .filter((el) => {
      if (!vis(el)) return false;
      const k = Array.from(el.children);
      if (k.length < 2 || k.length > 200) return false;
      return new Set(k.map((c) => c.tagName)).size <= 2;
    })
    .map((el) => ({ s: sel(el), n: el.children.length,
      tag: el.children[0] ? el.children[0].tagName.toLowerCase() : '',
      peek: txt(el).slice(0, 60) }))
    .sort((a, b) => b.n - a.n)
    .slice(0, 10)
    .forEach((x) => line(`  ${x.s}    children=${x.n} <${x.tag}>  "${x.peek}"`));

  /* ---- label -> value pairs, the detail panel ---- */
  rule('LABEL/VALUE PAIRS  (detail panel fields)');
  const WANT = /parcel id|apn|owner name|parcel address|acres|zoning|parcel use|flood|water feature|land locked|road frontage/i;
  const seen = new Set();
  Array.from(document.querySelectorAll('dt,th,td,div,span,p,label,strong,b'))
    .filter((el) => vis(el) && el.children.length <= 1)
    .forEach((el) => {
      const label = txt(el).replace(/:$/, '');
      if (!label || label.length > 40 || !WANT.test(label) || seen.has(label)) return;

      const cands = [];
      if (el.nextElementSibling) cands.push(el.nextElementSibling);
      const par = el.parentElement;
      if (par) {
        const kids = Array.from(par.children);
        const i = kids.indexOf(el);
        if (i > -1 && kids[i + 1]) cands.push(kids[i + 1]);
        if (par.nextElementSibling) cands.push(par.nextElementSibling);
      }
      for (const c of cands) {
        const v = txt(c);
        if (v && v !== label) {
          seen.add(label);
          line(`  "${label}"  =>  "${v.slice(0, 70)}"`);
          line(`        label_sel=${sel(el)}   value_sel=${sel(c)}`);
          return;
        }
      }
    });
  if (seen.size === 0) line('  (none found — is a property panel open?)');

  const text = out.join('\n');
  console.log(text);

  try {
    copy(text);
    console.log('\n%c-> copied to clipboard. Paste it into chat.', 'color:#1F6F4A;font-weight:bold');
  } catch (_) {
    console.log('\n%c-> select the block above and copy it manually.', 'color:#96690F');
  }

  return `${out.length} lines`;
})();