'use strict';
// Condensed-formula labels that are not one table entry ("NBpin", "CH2CH2OH", "CO2tBu", "N(iPr)2", "O2N",
// "EtO2C", "(CH2)3"): a small grammar over element symbols, counts, brackets and known groups. Used only
// after the exact look-up (BChemLookup, then the supplement below) failed. The result is checked against
// normal valences; anything doubtful returns null, and the caller marks the atom as not interpreted.
//
// Group format (as substituent() in abbreviations.js): { atoms: [{ z, charge, isotope }],
// bonds: [{ a, b, order }], attach: [atom index], attachments: 0 (= any number of outer bonds on attach) }.

// Common groups that ChemDraw normally expands itself and that BChemLookup therefore lacks; part of this
// project (MIT). "*" = attachment. Ambiguous names (Py, Np, Cp, Ns, Ar) are left out on purpose.
const SUPPLEMENT = {
  Pr: '*CCC', Bu: '*CCCC', nBu: '*CCCC', 'n-Bu': '*CCCC', sBu: '*C(C)CC', 's-Bu': '*C(C)CC', iBu: '*CC(C)C', 'i-Bu': '*CC(C)C',
  Bn: '*Cc1ccccc1', Bz: '*C(=O)c1ccccc1', Ts: '*S(=O)(=O)c1ccc(C)cc1', Tos: '*S(=O)(=O)c1ccc(C)cc1', Ms: '*S(C)(=O)=O',
  Tf: '*S(=O)(=O)C(F)(F)F', TBS: '*[Si](C)(C)C(C)(C)C', TBDMS: '*[Si](C)(C)C(C)(C)C', TIPS: '*[Si](C(C)C)(C(C)C)C(C)C',
  TES: '*[Si](CC)(CC)CC', TBDPS: '*[Si](c1ccccc1)(c1ccccc1)C(C)(C)C', Boc: '*C(=O)OC(C)(C)C', Cbz: '*C(=O)OCc1ccccc1',
  Fmoc: '*C(=O)OCC1c2ccccc2-c2ccccc21', Bcat: '*B1Oc2ccccc2O1', Cy: '*C1CCCCC1', Tol: '*c1ccc(C)cc1', Piv: '*C(=O)C(C)(C)C',
  All: '*CC=C', Allyl: '*CC=C', Vin: '*C=C', Vinyl: '*C=C', MOM: '*COC', SEM: '*COCC[Si](C)(C)C', THP: '*C1CCCCO1',
  Troc: '*C(=O)OCC(Cl)(Cl)Cl', N3: '*N=[N+]=[N-]', SH: '*S',
};

const ELEMENTS = ['H', 'He', 'Li', 'Be', 'B', 'C', 'N', 'O', 'F', 'Ne', 'Na', 'Mg', 'Al', 'Si', 'P', 'S', 'Cl', 'Ar', 'K', 'Ca',
  'Sc', 'Ti', 'V', 'Cr', 'Mn', 'Fe', 'Co', 'Ni', 'Cu', 'Zn', 'Ga', 'Ge', 'As', 'Se', 'Br', 'Kr', 'Rb', 'Sr', 'Y', 'Zr', 'Nb', 'Mo',
  'Tc', 'Ru', 'Rh', 'Pd', 'Ag', 'Cd', 'In', 'Sn', 'Sb', 'Te', 'I', 'Xe', 'Cs', 'Ba'];
const Z = new Map(ELEMENTS.map((s, i) => [s, i + 1]));
const HALOGEN = new Set([9, 17, 35, 53]);
const MAX_VALENCE = { 1: 1, 5: 3, 6: 4, 7: 3, 8: 2, 9: 1, 14: 4, 15: 5, 16: 6, 17: 1, 34: 6, 35: 1, 53: 1 };
// Labels that only spell carbon are a plain carbon atom
const CARBON_ONLY = /^\d*(?:C|CH|CH2|CH3|CH4|H3C|H2C|HC)$/;

/** Tiny SMILES reader for the supplement (organic subset, brackets, rings, branches, aromatic lower case) */
function smilesGroup(smiles) {
  const atoms = []; const bonds = []; const ring = new Map(); const stack = [];
  let prev = null; let order = 1; let i = 0; const aromatic = [];
  const add = (z, charge = 0, arom = false) => {
    atoms.push({ z, charge, isotope: 0 }); const idx = atoms.length - 1; aromatic.push(arom);
    if (prev !== null) bonds.push({ a: prev, b: idx, order });
    prev = idx; order = 1; return idx;
  };
  while (i < smiles.length) {
    const c = smiles[i];
    if (c === '*') { add(0); i++; continue; }
    if (c === '(') { stack.push(prev); i++; continue; }
    if (c === ')') { prev = stack.pop(); i++; continue; }
    if (c === '=') { order = 2; i++; continue; }
    if (c === '#') { order = 3; i++; continue; }
    if (c === '-') { order = 1; i++; continue; }
    if (/\d/.test(c)) {
      if (ring.has(c)) { const [other, o] = ring.get(c); bonds.push({ a: other, b: prev, order: Math.max(o, order) }); ring.delete(c); order = 1; } else ring.set(c, [prev, order]);
      i++; continue;
    }
    if (c === '[') {
      const end = smiles.indexOf(']', i); const inner = smiles.slice(i + 1, end);
      const m = inner.match(/^([A-Z][a-z]?)(?:H\d?)?([+-])?(\d)?$/);
      add(Z.get(m[1]), m[2] ? (m[2] === '+' ? 1 : -1) * Number(m[3] || 1) : 0);
      i = end + 1; continue;
    }
    const two = smiles.slice(i, i + 2);
    if (two === 'Cl' || two === 'Br') { add(Z.get(two)); i += 2; continue; }
    if (/[BCNOSPFI]/.test(c)) { add(Z.get(c)); i++; continue; }
    if (/[cnos]/.test(c)) { add(Z.get(c.toUpperCase()), 0, true); i++; continue; }
    throw new Error(`unsupported SMILES ${smiles}`);
  }
  // aromatic rings: alternate single/double bonds (Kekulé) around six-membered all-aromatic rings
  kekulize(atoms, bonds, aromatic);
  const star = atoms.findIndex((a) => a.z === 0);
  const link = bonds.find((b) => b.a === star || b.b === star);
  const target = link.a === star ? link.b : link.a;
  const keep = atoms.map((_, k) => k).filter((k) => k !== star);
  const map = new Map(keep.map((old, k) => [old, k]));
  return {
    atoms: keep.map((k) => atoms[k]),
    bonds: bonds.filter((b) => b !== link).map((b) => ({ a: map.get(b.a), b: map.get(b.b), order: b.order })),
    attach: [map.get(target)], attachments: 1,
  };
}

function kekulize(atoms, bonds, aromatic) {
  const aro = bonds.filter((b) => aromatic[b.a] && aromatic[b.b]);
  if (!aro.length) return;
  const used = new Set();
  // greedy matching: give each aromatic atom one double bond, preferring atoms with fewest options
  const options = (k) => aro.filter((b) => (b.a === k || b.b === k) && !used.has(b.a) && !used.has(b.b));
  const nodes = [...new Set(aro.flatMap((b) => [b.a, b.b]))].filter((k) => atoms[k].z === 6);
  for (;;) {
    const free = nodes.filter((k) => !used.has(k) && options(k).length);
    if (!free.length) break;
    free.sort((x, y) => options(x).length - options(y).length);
    const k = free[0]; const b = options(k).find((x) => atoms[x.a === k ? x.b : x.a].z === 6) || options(k)[0];
    b.order = 2; used.add(b.a); used.add(b.b);
  }
}

const SUPPLEMENT_GROUPS = new Map(Object.entries(SUPPLEMENT).map(([k, s]) => [k, smilesGroup(s)]));

/**
 * A whole molecule (or salt, '.'-separated) from simple SMILES, for labels that stand on their own (no bond to the
 * drawing): { atoms: [{ z, charge, isotope, h? }], bonds, attach: [0], attachments: 0 }. A bracket atom carries its
 * hydrogen count (h, 0 when none is written), as SMILES defines it; other atoms get RDKit's implicit hydrogens.
 */
function moleculeGroup(smiles) {
  const atoms = []; const bonds = []; const ring = new Map(); const stack = [];
  let prev = null; let order = 1; let i = 0; const aromatic = [];
  const add = (z, charge = 0, arom = false, h) => {
    atoms.push(h === undefined ? { z, charge, isotope: 0 } : { z, charge, isotope: 0, h }); const idx = atoms.length - 1; aromatic.push(arom);
    if (prev !== null) bonds.push({ a: prev, b: idx, order });
    prev = idx; order = 1; return idx;
  };
  while (i < smiles.length) {
    const c = smiles[i];
    if (c === '.') { prev = null; order = 1; i++; continue; }
    if (c === '(') { stack.push(prev); i++; continue; }
    if (c === ')') { prev = stack.pop(); i++; continue; }
    if (c === '=') { order = 2; i++; continue; }
    if (c === '#') { order = 3; i++; continue; }
    if (c === '-') { order = 1; i++; continue; }
    if (/\d/.test(c)) {
      if (ring.has(c)) { const [other, o] = ring.get(c); bonds.push({ a: other, b: prev, order: Math.max(o, order) }); ring.delete(c); order = 1; } else ring.set(c, [prev, order]);
      i++; continue;
    }
    if (c === '[') {
      const end = smiles.indexOf(']', i); const inner = smiles.slice(i + 1, end);
      const m = inner.match(/^([A-Z][a-z]?)(H(\d?))?([+-])?(\d)?$/);
      if (!m || !Z.has(m[1])) throw new Error(`unsupported SMILES ${smiles}`);
      add(Z.get(m[1]), m[4] ? (m[4] === '+' ? 1 : -1) * Number(m[5] || 1) : 0, false, m[2] ? Number(m[3] || 1) : 0);
      i = end + 1; continue;
    }
    const two = smiles.slice(i, i + 2);
    if (two === 'Cl' || two === 'Br') { add(Z.get(two)); i += 2; continue; }
    if (/[BCNOSPFI]/.test(c)) { add(Z.get(c)); i++; continue; }
    if (/[cnos]/.test(c)) { add(Z.get(c.toUpperCase()), 0, true); i++; continue; }
    throw new Error(`unsupported SMILES ${smiles}`);
  }
  kekulize(atoms, bonds, aromatic);
  return { atoms, bonds, attach: [0], attachments: 0 };
}

/** Tokens: { kind: 'el', z, n } | { kind: 'grp', group, n } | { kind: 'paren', tokens, n } */
function tokenize(label, groupOf) {
  const out = []; let i = 0;
  const groupNames = groupOf.names;
  while (i < label.length) {
    const c = label[i];
    if (c === '(' || c === '[') {
      let depth = 0; let j = i;
      for (; j < label.length; j++) { if ('(['.includes(label[j])) depth++; if (')]'.includes(label[j]) && --depth === 0) break; }
      if (j >= label.length) return null;
      const inner = label.slice(i + 1, j);
      let k = j + 1; let num = '';
      while (k < label.length && /\d/.test(label[k])) num += label[k++];
      if (inner === 'O' || inner === '=O') { out.push({ kind: 'oxo', n: Number(num || 1) }); i = k; continue; }
      const sub = tokenize(inner, groupOf);
      if (!sub) return null;
      out.push({ kind: 'paren', tokens: sub, n: Number(num || 1) });
      i = k; continue;
    }
    // longest known group name at this position (Bpin, tBu, Ph …); it wins over an element symbol of the same
    // or shorter length (Ac, Pr, Bu are groups here, not actinium, praseodymium)
    let best = null;
    for (const name of groupNames) if (label.startsWith(name, i) && (!best || name.length > best.length)) best = name;
    const elLen = /[A-Z]/.test(label[i]) ? (/[a-z]/.test(label[i + 1] || '') && Z.has(label.slice(i, i + 2)) ? 2 : (Z.has(label[i]) ? 1 : 0)) : 0;
    if (best && best.length >= elLen) {
      let k = i + best.length; let num = '';
      while (k < label.length && /\d/.test(label[k])) num += label[k++];
      out.push({ kind: 'grp', name: best, group: groupOf.get(best), n: Number(num || 1) });
      i = k; continue;
    }
    const two = label.slice(i, i + 2);
    const one = label[i];
    let sym = null;
    if (/[A-Z]/.test(one)) sym = /[a-z]/.test(label[i + 1] || '') && Z.has(two) ? two : (Z.has(one) ? one : null);
    if (!sym) return null;
    let k = i + sym.length; let num = '';
    while (k < label.length && /\d/.test(label[k])) num += label[k++];
    out.push({ kind: 'el', z: Z.get(sym), n: Number(num || 1) });
    i = k;
  }
  return out;
}

const isMonovalentToken = (t) => (t.kind === 'el' && (t.z === 1 || HALOGEN.has(t.z))) || t.kind === 'grp';

/** Builds the group from tokens read left to right; the first backbone atom is the attachment */
function build(tokens) {
  const atoms = []; const bonds = [];
  const addAtom = (z, charge = 0) => { atoms.push({ z, charge, isotope: 0 }); return atoms.length - 1; };
  const bond = (a, b, order = 1) => bonds.push({ a, b, order });
  const graft = (group, to) => {
    const offset = atoms.length;
    for (const a of group.atoms) atoms.push({ ...a });
    for (const b of group.bonds) bonds.push({ a: b.a + offset, b: b.b + offset, order: b.order });
    bond(to, offset + group.attach[0]);
  };
  let cur = null; let first = null;
  const chain = (toks) => {
    for (let t = 0; t < toks.length; t++) {
      const tok = toks[t]; const rest = toks.length - t - 1;
      if (tok.kind === 'el' && tok.z === 1) { if (cur === null) return false; continue; } // H counts are implicit
      if (tok.kind === 'oxo') { if (cur === null) return false; for (let r = 0; r < tok.n; r++) bond(cur, addAtom(8), 2); continue; }
      if (tok.kind === 'grp') { if (cur === null) return false; for (let r = 0; r < tok.n; r++) graft(tok.group, cur); continue; }
      if (tok.kind === 'paren') {
        if (cur === null) {
          // "(CH2)3": a repeated piece of the backbone
          for (let r = 0; r < tok.n; r++) if (!chain(tok.tokens)) return false;
          continue;
        }
        if (tok.tokens.length === 1 && tok.tokens[0].kind === 'grp') { // N(iPr)2, Si(Me)3
          for (let r = 0; r < tok.n * tok.tokens[0].n; r++) graft(tok.tokens[0].group, cur);
          continue;
        }
        for (let r = 0; r < tok.n; r++) {
          const anchor = cur; const save = cur;
          cur = null;
          const start = atoms.length;
          if (!chain(tok.tokens)) return false;
          if (atoms.length === start) return false;
          bond(anchor, start);
          cur = save;
        }
        continue;
      }
      // element
      if (HALOGEN.has(tok.z)) {
        if (cur === null) { if (tok.n !== 1) return false; cur = addAtom(tok.z); if (first === null) first = cur; continue; }
        for (let r = 0; r < tok.n; r++) bond(cur, addAtom(tok.z));
        continue;
      }
      if ((tok.z === 8 || tok.z === 16) && tok.n >= 2 && cur !== null) {
        const curZ = atoms[cur].z;
        if (curZ === 7 && tok.n === 2 && rest === 0) { // nitro
          atoms[cur].charge = 1; bond(cur, addAtom(8), 2); bond(cur, addAtom(8, -1)); continue;
        }
        if (curZ === 6 && tok.z === 8 && tok.n === 2) { // CO2R / CO2H: C(=O)O–
          bond(cur, addAtom(8), 2); const o = addAtom(8); bond(cur, o); cur = o; continue;
        }
        if ((curZ === 16 || curZ === 15 || curZ === 34) && tok.z === 8) { // SO2, SO3, PO …: S(=O)n, stay on S
          for (let r = 0; r < tok.n; r++) bond(cur, addAtom(8), 2); continue;
        }
        return false;
      }
      // PO(OEt)2: phosphoryl P=O, the bracket holds the substituents of P
      if (tok.z === 8 && tok.n === 1 && cur !== null && atoms[cur].z === 15 && toks[t + 1] && toks[t + 1].kind === 'paren') { bond(cur, addAtom(8), 2); continue; }
      for (let r = 0; r < tok.n; r++) {
        const a = addAtom(tok.z);
        if (cur !== null) bond(cur, a);
        cur = a; if (first === null) first = a;
      }
    }
    return true;
  };
  if (!chain(tokens) || first === null) return null;
  return { atoms, bonds, attach: [first], attachments: 0, last: cur };
}

function valenceOk(group, outer, secondEnd = null) {
  const used = group.atoms.map(() => 0);
  for (const b of group.bonds) { used[b.a] += b.order; used[b.b] += b.order; }
  used[group.attach[0]] += outer;
  if (secondEnd !== null) used[secondEnd] += 1;
  return group.atoms.every((a, k) => {
    const max = MAX_VALENCE[a.z];
    if (max === undefined) return true; // metals and others: RDKit decides
    return used[k] <= max + Math.max(0, a.charge || 0) - (a.z === 8 || a.z === 16 ? Math.max(0, -(a.charge || 0)) : 0);
  });
}

/**
 * Structure of a condensed-formula label, or null. groupOf: Map name -> group (BChemLookup + supplement,
 * single attachment), with .names. outer = number of bonds from the drawing to this label.
 */
function parseLabel(label, groupOf, outer) {
  const text = String(label || '').normalize('NFKC').replace(/[‐-―−]/g, '-').replace(/\s+/g, '');
  if (!text) return null;
  const tokens = tokenize(text, groupOf);
  if (!tokens || !tokens.length) return null;
  // a label written right to left (HO, O2N, MeO, F3C, EtO2C, Et2N, AcHN, BrCH2): read it reversed, keeping
  // each H count with the atom it belongs to
  const lead = tokens[0];
  const mirrored = isMonovalentToken(lead) || (lead.kind === 'el' && (lead.z === 8 || lead.z === 16) && lead.n >= 2 && tokens.length > 1);
  let order = tokens;
  if (mirrored) {
    const units = [];
    for (const tok of tokens) {
      if (tok.kind === 'el' && tok.z === 1 && units.length && !(units[units.length - 1][0].kind === 'el' && units[units.length - 1][0].z === 1)) units[units.length - 1].push(tok);
      else units.push([tok]);
    }
    // a leading "H2N" / "HO": the H belongs to the atom after it
    const merged = [];
    for (let k = 0; k < units.length; k++) {
      const u = units[k];
      if (u.length === 1 && u[0].kind === 'el' && u[0].z === 1 && units[k + 1]) { units[k + 1] = [units[k + 1][0], u[0], ...units[k + 1].slice(1)]; continue; }
      merged.push(u);
    }
    order = merged.reverse().flat();
  }
  const group = build(order);
  if (!group || !group.atoms.length) return null;
  // a bridging label ending in "CO" ("CH2CH2CO" with two bonds) is a carbonyl: –CH2CH2C(=O)–
  if (outer === 2 && group.last !== null && group.atoms[group.last].z === 8) {
    const link = group.bonds.filter((b) => b.a === group.last || b.b === group.last);
    const c = link.length === 1 ? (link[0].a === group.last ? link[0].b : link[0].a) : null;
    if (c !== null && group.atoms[c].z === 6 && c !== group.attach[0]) { link[0].order = 2; group.last = c; }
  }
  // the atom written leftmost in the label (for labels with two outer bonds, matched by x position)
  group.leftmost = mirrored ? group.last : group.attach[0];
  group.rightmost = mirrored ? group.attach[0] : group.last;
  const ends = outer === 2 && group.last !== null && group.last !== group.attach[0];
  if (!valenceOk(group, ends ? 1 : outer, ends ? group.last : null)) return null;
  return group;
}

module.exports = { parseLabel, SUPPLEMENT, SUPPLEMENT_GROUPS, CARBON_ONLY, smilesGroup, moleculeGroup };
