'use strict';
// ChemDraw stoichiometry table ("reagent table"): columns (sgcomponent 0x8023) with cells
// (sgdatum 0x8024). Each cell holds the text ChemDraw shows (an ObjectTag with a Text) and, in
// its own properties, the row type and the raw value:
//   0x1200 data type (1 yes/no, 3 number, 4 text)   0x1201 row type (PROPERTY_TYPES)
//   0x1202 raw value (float64, or text)             0x1205 hidden  0x1206 read-only  0x1207 edited
// A column carries 0x1203 (reactant side), 0x1204 (header column with the row titles) and
// 0x1208: the low 16 bits (signed) of the id of the structure it belongs to.
// Raw values are in g, mol, mL, mol/L, g/mL; percentages as fractions (0.82 = 82 %).

const X = require('./cdx-reader.js');

const OBJ = { Fragment: 0x8003, Group: 0x8002, Text: 0x8006, ObjectTag: 0x8011, Grid: 0x8022, GridColumn: 0x8023, GridCell: 0x8024 };
const P = {
  Position: 0x200, Visible: 0x11, Text: 0x700, ColumnWidth: 0x812,
  DataType: 0x1200, PropertyType: 0x1201, Value: 0x1202, Reactant: 0x1203, Header: 0x1204,
  Hidden: 0x1205, ReadOnly: 0x1206, Edited: 0x1207, ComponentRef: 0x1208,
};

/** Row types as ChemDraw 22 numbers them (header texts in brackets) */
const PROPERTY_TYPES = {
  1: 'formula', //            Formula
  2: 'mw', //                 MW
  4: 'limiting', //           Limiting?
  5: 'limitMoles', //         Limit Moles
  6: 'equivalents', //        Equivalents
  7: 'sampleMass', //         Sample Mass
  8: 'weightPercent', //      %Weight
  9: 'volume', //             Volume
  10: 'molarity', //          Molarity
  12: 'density', //           Density
  13: 'reactantMoles', //     Reactant Moles
  14: 'reactantMass', //      Reactant Mass
  15: 'expectedMass', //      Expected Mass
  16: 'expectedMoles', //     Expected Moles
  17: 'measuredMass', //      Measured Mass
  18: 'purity', //            Purity
  19: 'productMass', //       Product Mass
  20: 'productMoles', //      Product Moles
  21: 'yield', //             %Yield
  22: 'completion', //        %Completion
};
const RAW_UNITS = {
  mw: 'g/mol', limitMoles: 'mol', sampleMass: 'g', weightPercent: 'fraction', volume: 'mL', molarity: 'mol/L',
  density: 'g/mL', reactantMoles: 'mol', reactantMass: 'g', expectedMass: 'g', expectedMoles: 'mol',
  measuredMass: 'g', purity: 'fraction', productMass: 'g', productMoles: 'mol', yield: 'fraction', completion: 'fraction',
};

const isVisible = (o) => { const v = o.props[P.Visible]; return !(v && v.length && v[0] === 0); };

/** The text shown in a cell: { pos, str, visible } or null */
function cellText(cell) {
  if (!cell) return null;
  const tag = cell.children.find((c) => c.type === OBJ.ObjectTag);
  const t = tag && tag.children.find((c) => c.type === OBJ.Text);
  if (!t) return null;
  return { pos: X.point(t.props[P.Position]), str: X.cdxString(t.props[P.Text]), visible: isVisible(tag) && isVisible(t) };
}

/**
 * Layout of one grid as ChemDraw draws it: [table], table = [headerEntry, ...dataEntries] left to
 * right; entry = { col, cells: [{ c, t, hidden }], width, x0, header, reactant, y0 }.
 * Each header column (row titles) starts a table. A data column belongs to the header of the
 * same kind (reactant columns carry 0x1203) that stands in the same row of the layout and
 * nearest on its left - ChemDraw can put the product table under the reactant table.
 */
function gridLayout(g) {
  const cols = g.children.filter((c) => c.type === OBJ.GridColumn).map((col) => {
    const cells = col.children.filter((c) => c.type === OBJ.GridCell)
      .map((c) => ({ c, t: cellText(c) }))
      .filter(({ c, t }) => isVisible(c) && t && t.pos && !(t.pos.x === 0 && t.pos.y === 0));
    // ChemDraw keeps default/zero values in the file but hides them (ObjectTag Visible = 0)
    for (const e of cells) e.hidden = !e.t.visible;
    const width = X.coord(col.props[P.ColumnWidth]) || 60;
    const x0 = cells.length ? cells[0].t.pos.x - 7.5 : null;
    return { col, cells, width, x0, header: col.props[P.Header] !== undefined };
  }).filter((e) => e.x0 != null);
  for (const e of cols) { e.reactant = e.col.props[P.Reactant] !== undefined; e.y0 = e.cells[0].t.pos.y; }
  const headers = cols.filter((e) => e.header).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const tables = headers.map((h) => [h]);
  for (const e of cols.filter((e) => !e.header)) {
    let k = -1; let best = Infinity;
    headers.forEach((h, i) => {
      if (h.reactant !== e.reactant || h.x0 > e.x0 + 0.5) return;
      const score = Math.abs(h.y0 - e.y0) * 1000 + (e.x0 - h.x0);
      if (score < best) { best = score; k = i; }
    });
    if (k >= 0) tables[k].push(e);
  }
  for (const tbl of tables) tbl.sort((a, b) => a.x0 - b.x0);
  return tables;
}

// ------------------------------------------------------------- values ----
const UNIT_ALIASES = {
  kg: 'kg', g: 'g', mg: 'mg', 'µg': 'µg', ug: 'µg',
  mol: 'mol', mmol: 'mmol', 'µmol': 'µmol', umol: 'µmol', nmol: 'nmol',
  l: 'L', ml: 'mL', 'µl': 'µL', ul: 'µL', nl: 'nL',
  m: 'M', mm: 'mM', 'µm': 'µM', '%': '%', 'g/ml': 'g/mL', 'g/mol': 'g/mol',
};
/** "100.00mg" -> { value: 100, unit: 'mg' }; "1,5 mL" -> 1.5 mL; null if it is not a number + known unit */
function parseQuantity(text) {
  const m = String(text || '').replace(/\u00a0/g, ' ').trim().match(/^([-+]?\d+(?:[.,]\d+)?(?:[eE][-+]?\d+)?)\s*([^\d\s][^\s]*)?$/);
  if (!m) return null;
  const value = Number(m[1].replace(',', '.'));
  if (!Number.isFinite(value)) return null;
  if (!m[2]) return { value, unit: '' };
  const unit = UNIT_ALIASES[m[2].replace(/μ/g, 'µ').toLowerCase()];
  return unit ? { value, unit } : null;
}

const textOf = (str) => (str ? str.text.replace(/\r/g, ' ').trim() : '');

/** One cell: { key, type, label, text, shown, raw, dataType, edited, readOnly, quantity } */
function readCell(cell, labels) {
  const typeBuf = cell.props[P.PropertyType];
  const type = typeBuf && typeBuf.length >= 2 ? typeBuf.readUInt16LE(0) : null;
  const dtBuf = cell.props[P.DataType];
  const dataType = dtBuf && dtBuf.length >= 2 ? dtBuf.readUInt16LE(0) : null;
  const vb = cell.props[P.Value];
  let raw = null;
  if (vb) {
    if (dataType === 4) raw = vb.toString('latin1');
    else if (vb.length >= 8) raw = vb.readDoubleLE(0);
    if (dataType === 1 && typeof raw === 'number') raw = raw !== 0;
  }
  const t = cellText(cell);
  const shown = Boolean(isVisible(cell) && t && t.visible && cell.props[P.Hidden] === undefined && textOf(t && t.str) !== '');
  const text = textOf(t && t.str);
  const key = PROPERTY_TYPES[type] || (type != null ? `type${type}` : null);
  return {
    key, type, label: labels[type] || key, text, shown, raw, dataType,
    rawUnit: RAW_UNITS[key] || '',
    edited: cell.props[P.Edited] !== undefined, readOnly: cell.props[P.ReadOnly] !== undefined,
    quantity: shown ? parseQuantity(text) : null,
  };
}

/**
 * The values of every stoichiometry table in the document.
 * Returns [{ gridId, columns: [column] }], column = { id, reactant, ref, structureId, cells: { key: cell } }.
 * structureId = the fragment/group the column belongs to (matched by the low 16 bits of its id,
 * null if there is no unique match). Header columns are not returned; their texts are the labels.
 */
function readStoichiometry(doc) {
  const structures = [...X.walk(doc)].filter((o) => o.type === OBJ.Fragment || o.type === OBJ.Group);
  const out = [];
  for (const g of X.walk(doc)) {
    if (g.type !== OBJ.Grid) continue;
    const cols = g.children.filter((c) => c.type === OBJ.GridColumn);
    const labels = {};
    for (const h of cols.filter((c) => c.props[P.Header] !== undefined)) {
      for (const cell of h.children.filter((c) => c.type === OBJ.GridCell)) {
        const tb = cell.props[P.PropertyType];
        if (!tb || tb.length < 2) continue;
        const t = cellText(cell);
        labels[tb.readUInt16LE(0)] = textOf(t && t.str) || (cell.props[P.Value] ? cell.props[P.Value].toString('latin1') : '');
      }
    }
    const columns = [];
    for (const col of cols) {
      if (col.props[P.Header] !== undefined) continue;
      const rb = col.props[P.ComponentRef];
      const ref = rb && rb.length >= 2 ? (rb.length >= 4 ? rb.readInt32LE(0) : rb.readInt16LE(0)) : null;
      const hits = ref == null ? [] : structures.filter((s) => (s.id & 0xffff) === (ref & 0xffff));
      const cells = {};
      for (const cell of col.children.filter((c) => c.type === OBJ.GridCell)) {
        const v = readCell(cell, labels);
        if (v.key) cells[v.key] = v;
      }
      columns.push({ id: col.id, reactant: col.props[P.Reactant] !== undefined, ref, structureId: hits.length === 1 ? hits[0].id : null, cells });
    }
    out.push({ gridId: g.id, labels, columns });
  }
  return out;
}

module.exports = { OBJ, P, PROPERTY_TYPES, RAW_UNITS, cellText, gridLayout, readStoichiometry, parseQuantity, isVisible };
