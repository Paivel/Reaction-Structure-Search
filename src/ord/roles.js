'use strict';
// Reaction roles for the ORD export. The schemes do not draw roles: there are products (right of
// the arrow) and everything else, all with amounts in the stoichiometry table. Roles are assigned
// by these rules, first match wins (see ORD_EXPORT_REQUIREMENTS.md §3.3). Extend the lists here.
// Files saved by Reactio Draw also carry the role picked in its reagent table (fileKind: reactant / catalyst /
// solvent). Catalyst and solvent are taken as they are. "Reactant" is Reactio Draw's default (also for every compound of
// an imported ChemDraw file) and has no reagent counterpart, so for it the rules below decide as for any other file.
// A roles:: line in the note wins over both.

/** Solvents: name -> SMILES (compared as canonical SMILES without stereo) */
const SOLVENTS = {
  THF: 'C1CCOC1', '2-MeTHF': 'CC1CCCO1', Et2O: 'CCOCC', dioxane: 'C1COCCO1', DME: 'COCCOC',
  CH2Cl2: 'ClCCl', CHCl3: 'ClC(Cl)Cl', DCE: 'ClCCCl', MeCN: 'CC#N', DMF: 'CN(C)C=O', DMA: 'CC(=O)N(C)C',
  NMP: 'CN1CCCC1=O', DMSO: 'CS(C)=O', toluene: 'Cc1ccccc1', benzene: 'c1ccccc1',
  'o-xylene': 'Cc1ccccc1C', 'm-xylene': 'Cc1cccc(C)c1', 'p-xylene': 'Cc1ccc(C)cc1',
  hexane: 'CCCCCC', pentane: 'CCCCC', heptane: 'CCCCCCC', cyclohexane: 'C1CCCCC1', EtOAc: 'CCOC(C)=O',
  acetone: 'CC(C)=O', MeOH: 'CO', EtOH: 'CCO', iPrOH: 'CC(C)O', tBuOH: 'CC(C)(C)O', water: 'O',
  HFIP: 'OC(C(F)(F)F)C(F)(F)F', TFE: 'OCC(F)(F)F', CCl4: 'ClC(Cl)(Cl)Cl', PhCl: 'Clc1ccccc1', pyridine: 'c1ccncc1',
};
// Pyridine is a solvent only in large excess or when given as a volume without equivalents.
const CONDITIONAL_SOLVENTS = { pyridine: (c) => (c.equivalents == null || c.equivalents >= 5) };

/** Transition metals (atomic numbers): Sc–Zn, Y–Cd, La, Hf–Hg */
const TRANSITION_METALS = new Set([21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 57, 72, 73, 74, 75, 76, 77, 78, 79, 80]);
const CATALYST_MAX_EQUIV = 0.2;

/** Atoms usually lost from a reactant (leaving groups, metals of organometallics) */
const LEAVING_ATOMS = new Set([1, 3, 5, 9, 11, 12, 17, 19, 30, 35, 50, 53]); // H Li B F Na Mg Cl K Zn Br Sn I
const MIN_SKELETON_ATOMS = 3;

const ROLE_NAMES = { reactant: 'REACTANT', reagent: 'REAGENT', catalyst: 'CATALYST', solvent: 'SOLVENT', unspecified: 'UNSPECIFIED', workup: 'WORKUP' };
// WORKUP (ORD ReactionRole 5): a quench or other addition after the reaction; written as a workup step ADDITION, not as an input

/**
 * "Pd(PPh3)4 = catalyst; THF = solvent" -> [{ name: 'pd(pph3)4', role: 'CATALYST' }, ...]
 * Unknown roles are returned in `bad`.
 */
function parseRoleOverrides(text) {
  const out = []; const bad = [];
  for (const part of String(text || '').split(/[;\n]/)) {
    const m = part.match(/^\s*(.+?)\s*[=:]\s*([A-Za-z]+)\s*$/);
    if (!part.trim()) continue;
    const role = m && ROLE_NAMES[m[2].toLowerCase()];
    if (role) out.push({ name: m[1].trim().toLowerCase(), text: m[1].trim(), role });
    else bad.push(part.trim());
  }
  return { overrides: out, bad };
}

/**
 * Assigns roles in place. components: [{ names: [lowercase names to match an override],
 *   canonical, amountKind ('volume'|'mass'|'moles'|null), equivalents, limiting (bool|null),
 *   atomicNumbers: Set, isReactantBySkeleton: () => bool, fileKind: 'reactant'|'catalyst'|'solvent'|null }]
 * Returns the components with { role, isLimiting, roleReason } set; `workupIgnored` lists components whose roles:: workup
 * was ignored because they are the limiting reagent.
 */
function assignRoles(components, { overrides = [], solventCanonical = new Map(), defaultRole = 'REAGENT' } = {}) {
  // limiting reagent: ChemDraw's "Limiting?" row; else 1.0 equiv (first with the fewest moles)
  let limiting = components.filter((c) => c.limiting === true);
  if (limiting.length !== 1) {
    const ones = components.filter((c) => c.equivalents != null && Math.abs(c.equivalents - 1) < 1e-6);
    ones.sort((a, b) => (a.moles ?? Infinity) - (b.moles ?? Infinity));
    limiting = ones.length ? [ones[0]] : [];
  }
  const workupIgnored = [];
  for (const c of components) {
    let o = overrides.find((x) => c.names.includes(x.name));
    if (o && o.role === 'WORKUP' && limiting[0] === c) { workupIgnored.push({ component: c, name: o.text || o.name }); o = null; }
    const solventName = solventCanonical.get(c.canonical);
    const fileKind = c.fileKind || null;
    if (o) { c.role = o.role; c.roleReason = 'roles:: line in the note'; }
    else if (fileKind === 'solvent') { c.role = 'SOLVENT'; c.roleReason = 'role in the reagent table of the file (Reactio Draw)'; }
    else if (fileKind === 'catalyst') { c.role = 'CATALYST'; c.roleReason = 'role in the reagent table of the file (Reactio Draw)'; }
    else if (solventName && c.amountKind === 'volume' && (!CONDITIONAL_SOLVENTS[solventName] || CONDITIONAL_SOLVENTS[solventName](c))) {
      c.role = 'SOLVENT'; c.roleReason = `solvent list (${solventName}), amount given as volume`;
    } else if ([...(c.atomicNumbers || [])].some((z) => TRANSITION_METALS.has(z)) && c.equivalents != null && c.equivalents <= CATALYST_MAX_EQUIV) {
      c.role = 'CATALYST'; c.roleReason = `transition metal, ${c.equivalents} equiv`;
    } else if (limiting[0] === c) {
      c.role = 'REACTANT'; c.roleReason = 'limiting reagent';
    } else if (c.isReactantBySkeleton && c.isReactantBySkeleton()) {
      c.role = 'REACTANT'; c.roleReason = 'its skeleton is found in the product';
    } else {
      c.role = defaultRole; c.roleReason = 'default role';
    }
    c.isLimiting = limiting[0] === c ? true : undefined;
  }
  return { components, limitingFound: limiting.length === 1, workupIgnored };
}

module.exports = { SOLVENTS, TRANSITION_METALS, LEAVING_ATOMS, MIN_SKELETON_ATOMS, CATALYST_MAX_EQUIV, parseRoleOverrides, assignRoles };
