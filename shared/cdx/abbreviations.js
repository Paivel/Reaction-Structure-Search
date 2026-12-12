'use strict';
// Chemical abbreviations from BChemLookup (Beilstein-Institut, CC0 1.0; see bchemlookup-data.js):
// - substituent(label): structure of a label that ChemDraw itself did not interpret (e.g. "OTr", "NPhth"),
//   to be spliced into the drawn structure in place of the labelled atom;
// - parseAgentText(text): reagents written as text above/below the arrow ("THF (2 mL), K2CO3 (2 equiv)"),
//   with the SMILES of known names and the amount written next to them.

import DATA from './bchemlookup-data.js';
import { parseLabel, SUPPLEMENT_GROUPS, CARBON_ONLY, moleculeGroup } from './label-grammar.js';

const fold = (s) => String(s || '').normalize('NFKC').replace(/[‐-―−]/g, '-').replace(/\s+/g, '').trim();
const SUBST = new Map(Object.entries(DATA.substituents).map(([k, v]) => [fold(k), v]));
// A reagent stored as several identical neutral molecules (BChemLookup's DCM = "ClCCl.ClCCl") is one molecule
function oneMolecule(v) {
  const pieces = String(v.s || '').split('.');
  if (pieces.length < 2 || new Set(pieces).size !== 1 || /[+-]/.test(v.s)) return v;
  const out = Object.assign({}, v, { s: pieces[0] });
  if (v.a && v.a.length % pieces.length === 0) {
    const n = v.a.length / pieces.length;
    out.a = v.a.slice(0, n);
    out.b = (v.b || []).filter(([a, b]) => a < n && b < n);
  }
  return out;
}
const REAGENTS = Object.fromEntries(Object.entries(DATA.reagents).map(([k, v]) => [k, oneMolecule(v)]));
const REAGENT_EXACT = new Map(Object.entries(REAGENTS).map(([k, v]) => [fold(k), { name: k, smiles: v.s, entry: v }]));
const REAGENT_LOWER = new Map(Object.entries(REAGENTS).map(([k, v]) => [fold(k).toLowerCase(), { name: k, smiles: v.s, entry: v }]));

// Reagents written as text that BChemLookup does not list: Grignard and organolithium reagents, counter-ions and a
// few salts (this project's own list; organometallics written with covalent metal-carbon bonds, as in BChemLookup)
const SUPPLEMENT_REAGENTS = (() => {
  const out = {};
  const R = { Me: 'C', Et: 'CC', Pr: 'CCC', 'n-Pr': 'CCC', nPr: 'CCC', 'i-Pr': 'C(C)C', iPr: 'C(C)C', Bu: 'CCCC', 'n-Bu': 'CCCC', nBu: 'CCCC',
    't-Bu': 'C(C)(C)C', tBu: 'C(C)(C)C', 's-Bu': 'C(C)CC', sBu: 'C(C)CC', Ph: 'c1ccccc1', Bn: 'Cc1ccccc1', Cy: 'C1CCCCC1', vinyl: 'C=C', Vinyl: 'C=C', allyl: 'CC=C', Allyl: 'CC=C', Tol: 'c1ccc(C)cc1', Mes: 'c1c(C)cc(C)cc1C' };
  for (const [k, r] of Object.entries(R)) {
    for (const x of ['Cl', 'Br', 'I']) out[`${k}MgX`.replace('X', x)] = `${x}[Mg]${r}`;
    out[`${k}Li`] = `[Li]${r}`;
  }
  Object.assign(out, {
    PF6: 'F[P-](F)(F)(F)(F)F', BF4: 'F[B-](F)(F)F', 'SbF6-': 'F[Sb-](F)(F)(F)(F)F', SbF6: 'F[Sb-](F)(F)(F)(F)F',
    'OTf-': '[O-]S(=O)(=O)C(F)(F)F', 'TfO-': '[O-]S(=O)(=O)C(F)(F)F', 'ClO4-': '[O-]Cl(=O)(=O)=O', 'I-': '[I-]',
    'NTf2-': 'FC(F)(F)S(=O)(=O)[N-]S(=O)(=O)C(F)(F)F', 'Tf2N-': 'FC(F)(F)S(=O)(=O)[N-]S(=O)(=O)C(F)(F)F',
    KPF6: '[K+].F[P-](F)(F)(F)(F)F', NaPF6: '[Na+].F[P-](F)(F)(F)(F)F', NH4PF6: '[NH4+].F[P-](F)(F)(F)(F)F', AgPF6: '[Ag+].F[P-](F)(F)(F)(F)F',
    NaBF4: '[Na+].F[B-](F)(F)F', KBF4: '[K+].F[B-](F)(F)F', AgBF4: '[Ag+].F[B-](F)(F)F', AgSbF6: '[Ag+].F[Sb-](F)(F)(F)(F)F',
    NaHMDS: 'C[Si](C)(C)[N-][Si](C)(C)C.[Na+]', LiTMP: 'CC1(C)CCCC(C)(C)[N-]1.[Li+]',
    Me2Zn: 'C[Zn]C', ZnMe2: 'C[Zn]C', ZnEt2: 'CC[Zn]CC', AlMe3: 'C[Al](C)C', Me3Al: 'C[Al](C)C', AlEt3: 'CC[Al](CC)CC', Et3Al: 'CC[Al](CC)CC',
    // quaternary ammonium salts by their short names (TBAF, TBAB and TBAI are in BChemLookup)
    TBAC: 'CCCC[N+](CCCC)(CCCC)CCCC.[Cl-]', TBAOH: 'CCCC[N+](CCCC)(CCCC)CCCC.[OH-]', TBAHS: 'CCCC[N+](CCCC)(CCCC)CCCC.OS(=O)(=O)[O-]',
    TEBAC: 'CC[N+](CC)(CC)Cc1ccccc1.[Cl-]', TEBA: 'CC[N+](CC)(CC)Cc1ccccc1.[Cl-]',
    // ligands and solvents as written in adducts (NiCl2·DME, BF3·OEt2, BH3·SMe2)
    DME: 'COCCOC', OEt2: 'CCOCC', SMe2: 'CSC', 'Me2S': 'CSC', DMS: 'CSC', H3PO4: 'OP(=O)(O)O', BH3: 'B', NH3: 'N',
    CuI: '[Cu]I', CuBr: '[Cu]Br', CuCl: '[Cu]Cl', CuCN: '[Cu]C#N', MgBr2: '[Mg+2].[Br-].[Br-]', MgCl2: '[Mg+2].[Cl-].[Cl-]', ZnCl2: '[Zn+2].[Cl-].[Cl-]', ZnBr2: '[Zn+2].[Br-].[Br-]',
  });
  return out;
})();
for (const [k, smiles] of Object.entries(SUPPLEMENT_REAGENTS)) {
  const v = { s: smiles, supplement: true };
  if (!REAGENT_EXACT.has(fold(k))) REAGENT_EXACT.set(fold(k), { name: k, smiles, entry: v });
  if (!REAGENT_LOWER.has(fold(k).toLowerCase())) REAGENT_LOWER.set(fold(k).toLowerCase(), { name: k, smiles, entry: v });
}

/** { atoms: [{ z, charge, isotope }], bonds: [{ a, b, order }], attach: [atom index], attachments: n } or null */
function substituent(label) {
  const e = SUBST.get(fold(label));
  if (!e) return null;
  return {
    atoms: e.a.map(([z, charge, isotope]) => ({ z, charge, isotope })),
    bonds: e.b.map(([a, b, order]) => ({ a, b, order })),
    attach: e.x.slice(),
    attachments: e.n,
  };
}

/** { name, smiles } of a reagent or solvent name (exact spelling first, then ignoring case), or null */
function reagent(name) {
  const k = fold(name);
  if (!k) return null;
  const hit = REAGENT_EXACT.get(k) || REAGENT_LOWER.get(k.toLowerCase());
  return hit ? { name: hit.name, smiles: hit.smiles, source: hit.entry.supplement ? 'supplement' : 'BChemLookup' } : null;
}

/** Structure of a whole reagent written as one label ("THF", "Acetic acid") in the substituent format, or null */
function reagentStructure(name) {
  const k = fold(name);
  const hit = k && (REAGENT_EXACT.get(k) || REAGENT_LOWER.get(k.toLowerCase()));
  if (!hit) return null;
  if (hit.entry.supplement) {
    try { return Object.assign(moleculeGroup(hit.smiles), { name: hit.name }); } catch { return null; }
  }
  if (!hit.entry.a) return null;
  return {
    name: hit.name,
    atoms: hit.entry.a.map(([z, charge, isotope]) => ({ z, charge, isotope })),
    bonds: hit.entry.b.map(([a, b, order]) => ({ a, b, order })),
    attach: [0],
    attachments: 0,
  };
}

const NUM = '(\\d+(?:[.,]\\d+)?)';
const UNIT = '(mL|ml|µL|μL|uL|L|mg|g|kg|mmol|µmol|μmol|mol\\s?%|mol|equiv\\.?|eq\\.?)';
const AMOUNT_RE = new RegExp(`${NUM}\\s*${UNIT}(?![A-Za-z])`, 'i');
const UNIT_KIND = {
  ml: ['volume', 'MILLILITER'], 'µl': ['volume', 'MICROLITER'], 'μl': ['volume', 'MICROLITER'], ul: ['volume', 'MICROLITER'], l: ['volume', 'LITER'],
  mg: ['mass', 'MILLIGRAM'], g: ['mass', 'GRAM'], kg: ['mass', 'KILOGRAM'],
  mmol: ['moles', 'MILLIMOLE'], 'µmol': ['moles', 'MICROMOLE'], 'μmol': ['moles', 'MICROMOLE'], mol: ['moles', 'MOLE'],
};
// Conditions and remarks that are not reagents (they are read from the note fields instead)
const CONDITION_RE = /^(?:[-–−]?\d+(?:[.,]\d+)?\s*(?:°\s*C|ºC|oC|K)\b.*|r\.?\s?t\.?|room\s+temp(?:erature)?|reflux(?:ing)?|heat(?:ing)?|Δ|hv|hν|light|blue\s+LEDs?|microwave|MW|sealed\s+tube|overnight|o\/n|\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|min|d|days?|s)\b.*|\d+(?:[.,]\d+)?\s*%.*|\d+(?:[.,]\d+)?\s*(?:atm|bar|psi|MPa)\b.*|N2|Ar|argon|nitrogen|air|then|and|or|step\s*\d+|[a-z]\)|\(?[ivx]+\)|\d+)$/i;

// gases written above the arrow as the atmosphere
const ATMOSPHERE_RE = /^(?:N2|Ar|argon|nitrogen|air|under\s+(?:N2|Ar|argon|nitrogen|air))$/i;

/** Splits at , ; and line breaks that are not inside brackets, and at " / " */
function splitOutsideBrackets(s) {
  const out = []; let depth = 0; let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    const slash = ch === '/' && s[i - 1] === ' ' && s[i + 1] === ' ';
    if ((depth === 0 && /[,;\n\r]/.test(ch)) || slash) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

function amountOf(m) {
  const value = Number(m[1].replace(',', '.'));
  const unit = m[2].replace(/\s/g, '').replace(/\.$/, '').toLowerCase();
  if (unit === 'equiv' || unit === 'eq') return { equivalents: value };
  if (unit === 'mol%') return { molPercent: value };
  const [kind, units] = UNIT_KIND[unit] || [];
  return kind ? { amount: { kind, value, units, text: m[0] } } : {};
}

/**
 * Splits arrow text into items: [{ text, name, smiles|null, condition, amount?, equivalents?, molPercent? }].
 * A part that is only an amount ("2 equiv") belongs to the item before it.
 */
function parseAgentText(text) {
  const items = [];
  const parts = splitOutsideBrackets(String(text || '')).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
    // "PhMe/H2O": a slash between two known names separates them; "Pd/C" stays one name
    .flatMap((s) => { const two = s.split('/'); return two.length === 2 && reagent(two[0]) && reagent(two[1]) ? two : [s]; });
  for (const part of parts) {
    let rest = part; const info = {};
    // amounts in parentheses, after the name or before it ("2.0 equiv Et3N")
    for (;;) {
      const paren = rest.match(new RegExp(`\\(([^()]*?${NUM}\\s*${UNIT}[^()]*)\\)`, 'i'));
      const m = paren ? paren[1].match(AMOUNT_RE) : rest.match(new RegExp(`^${AMOUNT_RE.source}(?:\\s+|$)|\\s+${AMOUNT_RE.source}$`, 'i'));
      if (!m) break;
      const found = paren ? m : (m[1] !== undefined ? [m[0], m[1], m[2]] : [m[0], m[3], m[4]]);
      Object.assign(info, amountOf(found), info);
      if (paren) {
        // several amounts in one bracket: "(2 mL, 1.5 equiv)" are split at the comma earlier; "(0.4 mmol 2 equiv)" here
        const inner = paren[1].replace(found[0], '').trim();
        const again = inner.match(AMOUNT_RE);
        if (again) Object.assign(info, amountOf(again), info);
        rest = rest.replace(paren[0], ' ');
      } else rest = rest.replace(found[0], ' ');
      rest = rest.replace(/\s+/g, ' ').trim();
    }
    // step markers "a)", "(i)", "1." and a remark in brackets that is not part of the name ("NaH (60%)")
    let name = rest.replace(/^(?:\(?(?:[a-h]|[ivx]{1,4}|\d{1,2})\)|\d{1,2}\.)\s+/i, '').trim();
    if (name && !reagent(name) && /\s*\([^()]*\)$/.test(name) && reagent(name.replace(/\s*\([^()]*\)$/, ''))) name = name.replace(/\s*\([^()]*\)$/, '');
    if (!reagent(name)) name = name.replace(/^\(+|[\s.]+$/g, '').trim();
    if (!name) {
      const prev = items[items.length - 1];
      if (prev && !prev.condition) for (const [k, v] of Object.entries(info)) if (prev[k] === undefined) prev[k] = v;
      continue;
    }
    const atmosphere = ATMOSPHERE_RE.test(name);
    const hit = atmosphere ? null : reagent(name);
    const condition = atmosphere || (!hit && CONDITION_RE.test(name));
    items.push(Object.assign({ text: part, name: hit ? hit.name : name, smiles: hit ? hit.smiles : null, source: hit ? hit.source : null, condition }, info));
  }
  return items;
}

// Group names for the label grammar: single-attachment BChemLookup entries, then the supplement
const GROUPS = new Map();
for (const [k, v] of Object.entries(DATA.substituents)) if (v.n === 1) GROUPS.set(k, substituent(k));
for (const [k, g] of SUPPLEMENT_GROUPS) if (!GROUPS.has(k)) GROUPS.set(k, g);
GROUPS.names = [...GROUPS.keys()];

// A label that is a caption, not a structure: conditions, compound numbers ("3f", "10", "3f: 8%"), words in lower case
const COMPOUND_NUMBER = /^\(?\d+[a-z]{0,2}['′″]*\)?(?:\s*[:,;].*)?$/;
function isCaption(label) {
  const s = String(label || '').trim();
  if (!s) return true;
  if (COMPOUND_NUMBER.test(s)) return true;
  if (!/[A-Z]/.test(s)) return true;
  return CONDITION_RE.test(s) && !reagent(s);
}

/**
 * How to read an atom label that ChemDraw did not interpret. outer = bonds from the drawing to the label.
 * Returns { kind: 'carbon' } | { kind: 'caption' } | { kind: 'group', group, source } | null (not understood).
 */
// Rule B: a quaternary ammonium salt written as one label ("Bu4NOH", "n-Bu4N+ F-", "Et4NCl")
const QUAT_R = { Me: 'C', Et: 'CC', Pr: 'CCC', 'n-Pr': 'CCC', nPr: 'CCC', Bu: 'CCCC', 'n-Bu': 'CCCC', nBu: 'CCCC' };
const QUAT_ANION = { OH: '[OH-]', F: '[F-]', Cl: '[Cl-]', Br: '[Br-]', I: '[I-]', OAc: 'CC(=O)[O-]', HSO4: 'OS(=O)(=O)[O-]',
  BF4: 'F[B-](F)(F)F', PF6: 'F[P-](F)(F)(F)(F)F', ClO4: '[O-]Cl(=O)(=O)=O' };
const QUAT_RE = new RegExp(`^\\(?(${Object.keys(QUAT_R).map((r) => r.replace('-', '\\-')).join('|')})\\)?4N\\+?\\s*[·•∙⋅]?\\s*(${Object.keys(QUAT_ANION).join('|')})[-−]?$`);
function quaternaryAmmonium(label) {
  const m = fold(label).replace(/[⁺]/g, '+').match(QUAT_RE);
  if (!m) return null;
  const r = QUAT_R[m[1]];
  return moleculeGroup(`${r}[N+](${r})(${r})${r}.${QUAT_ANION[m[2]]}`);
}

// Rule A: adducts and solvates written with a dot ("NiCl2·DME", "BF3·OEt2", "CuSO4·5H2O", "Pd2(dba)3 * CHCl3")
const ADDUCT_DOT = /[·•∙⋅]|\s\*\s/;
// (a comma means a list of reagents written as text, "NH3·BH3, TiCl4": left to the text reading)
// (each part must be one formula or name, "5H2O", "Pd2(dba)3": "BF4 as electrolyte" is a sentence)
function hasAdductDot(label) {
  const t = String(label || '');
  if (!ADDUCT_DOT.test(t) || t.includes(',')) return false;
  return t.split(ADDUCT_DOT).map((x) => x.trim()).filter(Boolean).every((p) => /^\d*\s*[A-Za-z([][^\s]*$/.test(p) && !/^[a-z]+$/.test(p));
}

/** A label that stands alone and is read from its text (whole reagent, quaternary salt): its structure, or null */
function standaloneLabel(s) {
  return reagentStructure(s) || quaternaryAmmonium(s);
}

// Each part of an adduct on its own (a leading number repeats the part: 5H2O); a part that cannot be read becomes a
// dummy atom. -> group with all parts as separate pieces, its unread parts in `unresolved`
// "CuSO4 H2O", "CuSO4.5H2O": a space or a full stop between formulas counts as the adduct dot only when every part
// (after its multiplier) is a reagent known by name, so that names with spaces and decimal numbers are left alone
function knownAdductParts(s) {
  for (const sep of [/\s+/, /\.(?=\d*[A-Z])/]) {
    const parts = s.split(sep).map((x) => x.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    if (parts.every((p) => standaloneLabel(p.replace(/^\d+\s*/, '')) || standaloneLabel(p))) return parts;
  }
  return null;
}

function adductGroup(s) {
  const parts = hasAdductDot(s) ? s.split(ADDUCT_DOT).map((x) => x.trim()).filter(Boolean) : knownAdductParts(s);
  if (!parts || parts.length < 2) return null;
  const atoms = []; const bonds = []; const unresolved = [];
  for (const raw of parts) {
    const m = raw.match(/^(\d+)\s*(\S.*)$/);
    const n = m && !standaloneLabel(raw) ? Number(m[1]) : 1;
    const name = m && n > 1 ? m[2] : raw;
    let g = standaloneLabel(name);
    if (!g) { const read = resolveLabel(name, 0); g = read && read.kind === 'group' ? read.group : null; }
    for (let k = 0; k < n; k++) {
      if (!g) { atoms.push({ z: 0, charge: 0, isotope: 0, label: name }); unresolved.push(name); continue; }
      const base = atoms.length;
      g.atoms.forEach((a) => atoms.push(Object.assign({}, a)));
      g.bonds.forEach((b) => bonds.push({ a: b.a + base, b: b.b + base, order: b.order }));
    }
  }
  return { atoms, bonds, attach: [0], attachments: 0, unresolved };
}

function resolveLabel(label, outer) {
  const s = String(label || '').trim();
  if (!outer && !quaternaryAmmonium(s) && (hasAdductDot(s) || (!standaloneLabel(s) && knownAdductParts(s)))) { const g = adductGroup(s); if (g) return { kind: 'group', group: g, source: 'adduct' }; }
  if (CARBON_ONLY.test(s.replace(/\s+/g, ''))) return { kind: 'carbon' };
  const exact = substituent(s);
  if (exact && (!exact.attachments || exact.attachments === outer)) return { kind: 'group', group: exact, source: 'BChemLookup' };
  const supp = SUPPLEMENT_GROUPS.get(s);
  if (supp && outer === 1) return { kind: 'group', group: supp, source: 'supplement' };
  if (!outer) {
    const whole = reagentStructure(s);
    if (whole) return { kind: 'group', group: whole, source: whole.name && reagent(s) && reagent(s).source === 'supplement' ? 'supplement' : 'BChemLookup' };
    const quat = quaternaryAmmonium(s);
    if (quat) return { kind: 'group', group: quat, source: 'quaternary ammonium' };
  }
  const parsed = parseLabel(s, GROUPS, outer);
  if (parsed) return { kind: 'group', group: parsed, source: 'grammar' };
  if (!outer && isCaption(s)) return { kind: 'caption' };
  return null;
}

const LOOKUP_SOURCE = { name: DATA.source, commit: DATA.commit, license: DATA.license };
export { substituent, reagent, reagentStructure, parseAgentText, resolveLabel, isCaption, hasAdductDot, standaloneLabel, LOOKUP_SOURCE };
