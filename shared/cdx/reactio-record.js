'use strict';
// The Reactio Draw record in ChemDraw files saved by Reactio Draw: the whole drawing as base64 JSON, in a
// <!--rd:…--> comment of a CDXML file or in an ObjectTag named "ReactioDraw" of a CDX file. Its reagent table
// (state.memo, and state.stepData[…].memo for the other steps of a multi-step scheme) holds the role chosen
// for each compound: kind = reactant | catalyst | solvent, role = 'p' for products.
// Files without the record (ChemDraw, older files) give null, and callers keep their own rules.

const X = require('./cdx-reader.js');

const RD_COMMENT = /<!--rd:([A-Za-z0-9+/=\s]+)-->/;

/** Record of a CDXML text, or null */
function readRd(cdxmlText) {
  const m = String(cdxmlText || '').match(RD_COMMENT);
  if (!m) return null;
  try { return JSON.parse(Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8')); } catch { return null; }
}

/** Record of a binary CDX (buffer or parsed tree), or null */
function readRdCdx(bufOrDoc) {
  try {
    const doc = Buffer.isBuffer(bufOrDoc) || bufOrDoc instanceof Uint8Array ? X.parse(bufOrDoc) : bufOrDoc;
    let rd = null;
    (function find(o) {
      for (const c of o.children || []) {
        if (rd) return;
        if (c.type === 0x8011 && c.props[0x0008] && (X.cdxString(c.props[0x0008]) || {}).text === 'ReactioDraw' && c.props[0x0d05]) {
          rd = readRd(`<!--rd:${c.props[0x0d05].toString('latin1')}-->`);
        } else find(c);
      }
    })(doc);
    return rd;
  } catch { return null; }
}

/** Record of a ChemDraw file by name: CDXML text or CDX bytes */
function readRdFile(name, raw) {
  if (/\.cdxml$/i.test(name)) return readRd(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
  return readRdCdx(raw);
}

const ROLE_KINDS = new Set(['reactant', 'catalyst', 'solvent']);
const sameFormula = (a, b) => Boolean(a) && Boolean(b) && String(a).replace(/\s+/g, '') === String(b).replace(/\s+/g, '');
const sameName = (a, b) => Boolean(a) && Boolean(b) && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/** Reagent-table entries of each step: [[entry]] */
function memoSets(rd) {
  const st = (rd && rd.state) || {};
  const sets = [];
  if (st.memo) sets.push(Object.values(st.memo));
  for (const v of Object.values(st.stepData || {})) if (v && v.memo) sets.push(Object.values(v.memo));
  return sets.filter((s) => s.length);
}

/**
 * Entries of the record's reagent table for the compounds of one step.
 * items: [{ formula, name, product: bool }] -> [entry or null per item]. The step whose table matches the most items
 * is used; each entry is used once (by formula and side first, then by name).
 */
function entriesOf(rd, items) {
  const sets = memoSets(rd);
  if (!sets.length) return items.map(() => null);
  const fits = (e, it) => (e.role === 'p') === Boolean(it.product) && (sameFormula(e.formula, it.formula) || sameName(e.name, it.name));
  let best = sets[0]; let bestScore = -1;
  for (const set of sets) {
    const score = items.filter((it) => set.some((e) => fits(e, it))).length;
    if (score > bestScore) { best = set; bestScore = score; }
  }
  const left = best.slice();
  const take = (it, test) => { const i = left.findIndex((e) => (e.role === 'p') === Boolean(it.product) && test(e)); return i < 0 ? null : left.splice(i, 1)[0]; };
  const found = items.map((it) => take(it, (e) => sameFormula(e.formula, it.formula)));
  items.forEach((it, i) => { if (!found[i]) found[i] = take(it, (e) => sameName(e.name, it.name)); });
  return found;
}

/** Role of a table entry: 'reactant' | 'catalyst' | 'solvent' | 'product' | null */
function kindOf(e) {
  if (!e) return null;
  if (e.role === 'p') return 'product';
  const k = String(e.kind || (e.solv ? 'solvent' : 'reactant')).toLowerCase();
  return ROLE_KINDS.has(k) ? k : null;
}

/** Roles from the record for the compounds of one step (see entriesOf) */
function rolesOf(rd, items) { return entriesOf(rd, items).map(kindOf); }

/**
 * Text parts of compounds in the record: Reactio Draw keeps a reagent or ion written as text ("MeMgBr", the "PF6-" of a
 * salt) as a text object of the drawing, not as a ChemDraw structure, and lists it in its compound map (fmap, "T<id>").
 * A text with a structure attached carries its SMILES (smi). -> [{ compound, formula, name, product, drawn, texts: [{ text, smiles }] }]
 */
function textCompounds(rd) {
  const st = (rd && rd.state) || {};
  const texts = new Map((((st.mol || {}).texts) || []).map((t) => [String(t.id), t]));
  const sets = [];
  if (st.fmap) sets.push({ fmap: st.fmap, memo: st.memo || {} });
  for (const v of Object.values(st.stepData || {})) if (v && v.fmap) sets.push({ fmap: v.fmap, memo: v.memo || {} });
  const out = [];
  for (const { fmap, memo } of sets) {
    for (const f of Object.values(fmap || {})) {
      const atoms = (f && f.atoms) || [];
      const ids = atoms.filter((a) => typeof a === 'string' && /^T\d+$/.test(a)).map((a) => a.slice(1));
      if (!ids.length) continue;
      const parts = ids.map((id) => texts.get(id)).filter((t) => t && String(t.text || '').trim()).map((t) => ({ text: String(t.text).trim(), smiles: t.smi || t.smiles || null }));
      if (!parts.length) continue;
      const entry = memo[f.id] || {};
      out.push({ compound: f.id, formula: f.f || entry.formula || null, name: entry.name || '', product: entry.role === 'p', drawn: atoms.some((a) => typeof a === 'number'), texts: parts, step: sets.length > 1 ? sets.findIndex((x) => x.fmap === fmap) : 0 });
    }
  }
  return out;
}

module.exports = { readRd, readRdCdx, readRdFile, entriesOf, rolesOf, kindOf, memoSets, textCompounds };
