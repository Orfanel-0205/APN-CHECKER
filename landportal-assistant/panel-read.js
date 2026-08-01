// panel-read.js — turn the LandPortal property panel into a label->value map.
//
// The panel is uniformly built from:
//   div.tab.opened  >  p.tab-title            (section heading)
//                   >  p.tab-row  >  span.tab-row__title
//                                 >  span.tab-row__value
//
// Two rules this file exists to enforce:
//   1. Title and value are paired WITHIN a single p.tab-row. Some rows ship a
//      value with no title; flat sequential pairing shifts every later field.
//   2. Labels repeat across sections (Parcel ID, Acres, Owner Name...), so
//      lookups are section-scoped by default.

export const PANEL_SELECTORS = [
  'div.sidebar.sidebar-info-wr.active',
  'div.sidebar-info-wr',
  '[data-ll_uuid]',
];

const norm = (s) => (s == null ? '' : String(s)).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
const key  = (s) => norm(s).toLowerCase().replace(/[:\s]+$/, '');

export function getPanel(doc = document) {
  for (const sel of PANEL_SELECTORS) {
    const el = doc.querySelector(sel);
    if (el) return el;
  }
  return null;
}

// Panel is ready when it exists, is not busy, and its id matches the row we clicked.
export function panelReady(panel, expectedPropertyId) {
  if (!panel) return false;
  if (panel.getAttribute('aria-busy') === 'true') return false;
  if (!expectedPropertyId) return true;
  return String(panel.dataset.ll_uuid || '') === String(expectedPropertyId);
}

// Sections render collapsed. Values may or may not be in the DOM when closed,
// so open everything before reading rather than gambling on it.
export function openAllTabs(panel) {
  let opened = 0;
  panel.querySelectorAll('div.tab').forEach((tab) => {
    if (tab.classList.contains('opened')) return;
    const head = tab.querySelector('p.tab-title');
    if (head) { head.click(); opened++; }
  });
  return opened;
}

/**
 * @returns {{ sections: Map<string, Map<string,string>>, flat: Map<string,string>,
 *             dupes: string[], orphans: number }}
 */
export function readPanel(panel) {
  const sections = new Map();
  const flat = new Map();
  const dupes = [];
  let orphans = 0;

  const addRow = (sectionName, row) => {
    const t = row.querySelector('span.tab-row__title');
    const v = row.querySelector('span.tab-row__value');
    if (!t || !v || !norm(t.textContent)) { if (v) orphans++; return; }

    const k = key(t.textContent);
    const val = norm(v.textContent);

    if (!sections.has(sectionName)) sections.set(sectionName, new Map());
    sections.get(sectionName).set(k, val);

    if (flat.has(k) && flat.get(k) !== val) dupes.push(`${k}: "${flat.get(k)}" vs "${val}"`);
    flat.set(k, val);
  };

  // Rows inside a titled section.
  panel.querySelectorAll('div.tab').forEach((tab) => {
    const name = key(tab.querySelector('p.tab-title')?.textContent || '(untitled)');
    tab.querySelectorAll('p.tab-row').forEach((row) => addRow(name, row));
  });

  // Header summary rows live outside div.tab (Water Feature is one of these).
  panel.querySelectorAll('p.tab-row').forEach((row) => {
    if (row.closest('div.tab')) return;
    addRow('(header)', row);
  });

  return { sections, flat, dupes, orphans };
}

/** field(read, 'FEMA Flood Zone', 'Land Use') — section optional but preferred. */
export function field(read, label, section) {
  const k = key(label);
  if (section) {
    const s = read.sections.get(key(section));
    if (s && s.has(k)) return s.get(k);
  }
  return read.flat.has(k) ? read.flat.get(k) : null;
}

/** Everything classify.js needs, in one call. */
export function extractRecord(panel) {
  const read = readPanel(panel);
  const f = (label, section) => field(read, label, section);

  return {
    apn:             f('Parcel ID', 'Parcel Address') ?? f('Parcel ID'),
    propertyId:      panel.dataset.ll_uuid || null,
    address:         f('Parcel Address', 'Parcel Address'),
    city:            f('Parcel Address City', 'Parcel Address'),
    state:           f('Parcel Address State', 'Parcel Address'),
    zip:             f('Parcel Address Zip Code', 'Parcel Address'),
    county:          f('Parcel Address County', 'Parcel Address'),

    useCode:         f('Parcel Use Code', 'Land Use'),
    useLabel:        f('Parcel Use Description', 'Land Use'),
    zoning:          f('Zoning Code', 'Land Use'),

    floodRaw:        f('FEMA Flood Zone', 'Land Use'),
    femaCoverageRaw: f('FEMA Coverage (%)', 'Land Use'),
    wetlandsRaw:     f('Wetlands Coverage (%)', 'Land Use'),

    waterFeature:    f('Water Feature'),
    waterType:       f('Water Feature type(s)'),

    buildabilityRaw: f('Buildability total (%)', 'Land Use'),
    acres:           f('Acres', 'Geographic Information') ?? f('Acres'),

    _diagnostics: { rowCount: read.flat.size, dupes: read.dupes, orphans: read.orphans },
  };
}