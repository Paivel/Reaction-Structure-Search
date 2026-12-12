'use strict';
// One reaction note + its ChemDraw file -> one ORD Reaction (protobuf JSON mapping).
// See ORD_EXPORT_REQUIREMENTS.md: §3 data sources, §3.3 roles, §4 note fields, §4.1 failed reactions.

const X = require('../../shared/cdx/cdx-reader.js');
const { reactionSteps, stepComponents } = require('../../shared/cdx/reaction-step.js');
const { readStoichiometry } = require('../../shared/cdx/stoichiometry-grid.js');
const { parseAgentText } = require('../../shared/cdx/abbreviations.js');
const { fieldValue, readInlineFields, plainValue, sectionText, cleanTail } = require('../../shared/obsidian/inline-fields.js');
const { parseTemperature, parseTime, parseAtmosphere, parseState, parseYield, parseDate } = require('./note-values.js');
const { SOLVENTS, LEAVING_ATOMS, MIN_SKELETON_ATOMS, parseRoleOverrides, assignRoles } = require('./roles.js');
const { entriesOf, kindOf, memoSets, textCompounds } = require('../../shared/cdx/reactio-record.js');
const { fileConditions } = require('../../shared/cdx/reaction-conditions.js');
const sameFormula = (a, b) => Boolean(a) && Boolean(b) && String(a).replace(/\s+/g, '') === String(b).replace(/\s+/g, '');
// table entries of all steps (copies: marked when used)
const memoSetsOf = (rd) => memoSets(rd).flat().map((e) => Object.assign({}, e));

const NODE = 0x8004; const FRAGMENT = 0x8003; const GROUP = 0x8002; const TEXT = 0x8006;
const GENERIC_NODE_TYPES = new Set([2, 3, 7, 8, 9, 10, 11]); // element lists, generic nicknames (R, X, Ar), alternative groups, multi/variable attachments

const DEFAULT_FIELDS = {
  date: 'Date', yield: 'yield', scale: 'scale', state: 'state', eluent: 'eluent', name: 'Name',
  temperature: 'temperature', time: 'time', atmosphere: 'atmosphere', roles: 'roles', procedure: 'Procedure',
  solvent: 'solvent', frequency: 'frequency', ionization: 'Mass_Ionization',
};
/**
 * Note fields an ORD record is built from: a field written on two lines of a note is an error (it is never resolved
 * silently; the record is then written only as a draft). `names` maps the keys to the field names of the settings.
 */
function duplicateFieldErrors(duplicates, names) {
  const used = new Set([
    ...['yield', 'mass', 'scale', 'name', 'roles', 'eluent', 'temperature', 'time', 'atmosphere', 'date', 'state', 'solvent', 'frequency', 'ionization']
      .map((k) => String(names[k] || k).toLowerCase()),
    'workup', 'purification', 'hrms', 'massd', ...NMR_FIELDS_KEYS.map((k) => k.toLowerCase()),
  ]);
  return duplicates.filter((d) => used.has(String(d).toLowerCase()))
    .map((d) => `${d}:: written twice — not used, also left out of a draft (with what follows from it); delete the extra line`);
}

const NMR_FIELDS = [
  ['HNMR', '1H NMR', 'NMR_1H', '1H'], ['CNMR', '13C NMR', 'NMR_13C', '13C'], ['FNMR', '19F NMR', 'NMR_OTHER', '19F'],
  ['PNMR', '31P NMR', 'NMR_OTHER', '31P'], ['SiNMR', '29Si NMR', 'NMR_OTHER', '29Si'], ['BNMR', '11B NMR', 'NMR_OTHER', '11B'],
  ['15NNMR', '15N NMR', 'NMR_OTHER', '15N'], ['DNMR', '2H NMR', 'NMR_OTHER', '2H'],
];
const NMR_FIELDS_KEYS = NMR_FIELDS.map(([k]) => k);
const UNIT_ENUM = {
  kg: ['mass', 'KILOGRAM'], g: ['mass', 'GRAM'], mg: ['mass', 'MILLIGRAM'], 'µg': ['mass', 'MICROGRAM'],
  mol: ['moles', 'MOLE'], mmol: ['moles', 'MILLIMOLE'], 'µmol': ['moles', 'MICROMOLE'], nmol: ['moles', 'NANOMOLE'],
  L: ['volume', 'LITER'], mL: ['volume', 'MILLILITER'], 'µL': ['volume', 'MICROLITER'], nL: ['volume', 'NANOLITER'],
};
const round = (v) => Number(v.toPrecision(6));
// Local time without a time zone: ord-schema compares it with experiment_start (a plain date),
// and Python cannot compare a time with a zone to one without.
const localIso = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** A table cell -> { kind, value, units } using the shown text, else the raw value (g, mol, mL) */
function quantityOf(cell) {
  if (!cell || !cell.shown) return null;
  const q = cell.quantity;
  if (q && !(q.value > 0)) return null; // "0.00 mL": nothing entered
  if (q && UNIT_ENUM[q.unit]) { const [kind, units] = UNIT_ENUM[q.unit]; return { kind, value: q.value, units, text: cell.text }; }
  if (typeof cell.raw !== 'number' || !Number.isFinite(cell.raw)) return null;
  const raw = cell.raw; const kind = { g: 'mass', mol: 'moles', mL: 'volume' }[cell.rawUnit];
  if (!kind) return null;
  const scales = {
    mass: [[1, 'GRAM'], [1e-3, 'MILLIGRAM'], [1e-6, 'MICROGRAM']],
    moles: [[1, 'MOLE'], [1e-3, 'MILLIMOLE'], [1e-6, 'MICROMOLE'], [1e-9, 'NANOMOLE']],
    volume: [[1e3, 'LITER'], [1, 'MILLILITER'], [1e-3, 'MICROLITER'], [1e-6, 'NANOLITER']],
  }[kind];
  const [f, units] = scales.find(([s]) => Math.abs(raw) >= s) || scales[scales.length - 1];
  return { kind, value: round(raw / f), units, text: cell.text, fromRaw: true };
}
const amountOf = (q) => ({ [q.kind]: { value: q.value, units: q.units } });

/** Label of a structure drawn as a nickname/formula (THF, MeMgBr, Zn): the text of its only atom */
function structureLabel(obj) {
  const fragments = obj.type === GROUP ? obj.children.filter((c) => c.type === FRAGMENT) : [obj];
  const labels = [];
  for (const f of fragments) {
    const nodes = f.children.filter((c) => c.type === NODE && X.uint(c.props[0x400]) !== 12);
    if (nodes.length !== 1) return null;
    const t = nodes[0].children.find((c) => c.type === TEXT);
    const s = t && X.cdxString(t.props[0x700]);
    if (!s || !s.text.trim()) return null;
    labels.push(s.text.trim());
  }
  return labels.length ? labels.join('.') : null;
}

/** Generic atoms (R, X, Ar, element lists) that cannot become a valid structure. Text labels that ChemDraw
 * did not interpret are read by the search code (BChemLookup, label grammar); those it cannot read come back
 * in graph.unresolved. */
function genericLabels(obj) {
  const out = [];
  for (const n of X.walk(obj)) {
    if (n.type !== NODE) continue;
    const type = X.uint(n.props[0x400]) || 0;
    const label = n.children.find((c) => c.type === TEXT);
    const text = label && X.cdxString(label.props[0x700]);
    if (GENERIC_NODE_TYPES.has(type)) out.push(text ? text.text.trim() : `node ${n.id}`);
  }
  return out;
}

/** Graph (core format) of a fragment or of all fragments of a group, from the search tree */
function graphOf(core, legacyById, obj) {
  const ids = obj.type === GROUP ? obj.children.filter((c) => c.type === FRAGMENT).map((c) => c.id) : [obj.id];
  const graph = { atoms: [], bonds: [], unresolved: [] }; const warnings = [];
  for (const id of ids) {
    const legacy = legacyById.get(id);
    if (!legacy) continue;
    const [g, w] = core.graphFromFragment(legacy);
    if (w) warnings.push(w);
    if (g) { graph.atoms.push(...g.atoms); graph.bonds.push(...g.bonds); graph.unresolved.push(...(g.unresolved || [])); }
  }
  return graph.atoms.length ? { graph, warnings } : { graph: null, warnings };
}

// A name that marks a racemate / relative configuration: rac-, (±), rel-, (6bSR,10aRS)
function racemic(name) {
  return /(^|[\s(,[-])(rac|rel)[-\s)]|\(±\)|\(\+\/-\)|\b\d*[a-z]?(RS|SR|R\*|S\*)\b/.test(String(name || ''));
}

/** What the name says about the drawn stereocentres: 'rac' (racemic mixture), 'rel' (relative configuration, one
 * enantiomer of unknown absolute configuration) or null (as drawn) */
function stereoKind(name) {
  if (!racemic(name)) return null;
  return /(^|[\s(,[-])rel[-\s)]/.test(String(name || '')) ? 'rel' : 'rac';
}
const STEREO_DETAILS = {
  rac: 'racemic mixture: the drawn stereocentres give the relative configuration',
  rel: 'relative configuration: the drawn stereocentres give the relative configuration; the absolute configuration is unknown (not a racemate)',
  abs: 'absolute configuration as drawn',
};

// The procedure section without the "**Ref**" line that follows it in the template, embedded files and tables
function procedureText(noteText, heading) {
  const out = [];
  for (const l of sectionText(noteText, heading).split(/\r?\n/)) {
    if (/^\s*\*\*Ref\*\*/i.test(l)) break;
    if (/^\s*!\[\[/.test(l) || /^\s*\|/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').trim();
}

/**
 * Builds the record. args: { core, chemistry, legacyTree, doc, note: { basename, text }, file: { name },
 *   settings, options: { includeProcedure, doi, publicationUrl }, now: Date, solventCanonical: Map }
 * Returns { reaction, errors: [], warnings: [], roles: [{ name, role, reason }] }.
 */
// Values of the reagent table that the amount (one of mass / moles / volume in ORD) cannot hold: sample mass, volume and
// molarity as shown in the table ("147.39 mg", "66.67 µL", "3.00 M"), as compound features. For a solvent no molarity
// (in Reactio Draw it is the concentration of the reaction) and a mass only with a density.
const shownText = (cell) => String(cell.text).replace(/^([-+]?[\d.,]+(?:[eE][-+]?\d+)?)\s*/, '$1 ').trim();
function tableFeatures(c) {
  const cells = c.info.col ? c.info.col.cells : {};
  const out = {};
  const given = (cell) => cell && cell.shown && cell.quantity && cell.quantity.value > 0;
  const solvent = c.role === 'SOLVENT';
  // a solvent's mass in ChemDraw's table is computed from the moles of the limiting reagent (meaningless), unless a
  // density makes it the mass of the volume used
  const solventMassOk = !solvent || given(cells.density);
  const mass = !solventMassOk ? null : given(cells.sampleMass) ? cells.sampleMass : given(cells.reactantMass) ? cells.reactantMass : null;
  if (mass && c.amountKind !== 'mass') out.mass = { stringValue: shownText(mass), description: 'from the reagent table' };
  if (given(cells.volume) && c.amountKind !== 'volume') out.volume = { stringValue: shownText(cells.volume), description: 'from the reagent table' };
  if (!solvent && given(cells.molarity)) out.concentration = { stringValue: shownText(cells.molarity), description: 'molarity, from the reagent table' };
  return out;
}
// A solution in Reactio Draw ("3.00 M in THF"): the solvent of the solution as a second component of the same input,
// with the volume of the solution
function solventOfSolution(c) {
  const e = c.fileEntry; const cells = c.info.col ? c.info.col.cells : {};
  const name = e && String(e.solvName || '').trim();
  if (!name || c.role === 'SOLVENT' || c.amountKind === 'volume') return null;
  const vol = quantityOf(cells.volume);
  if (!vol || !(cells.molarity && cells.molarity.shown)) return null;
  const key = Object.keys(SOLVENTS).find((k) => k.toLowerCase() === name.toLowerCase());
  const known = !key && parseAgentText(name).find((it) => it.smiles);
  const smiles = key ? SOLVENTS[key] : known && known.smiles;
  const identifiers = [...(smiles ? [{ type: 'SMILES', value: smiles }] : []), { type: 'NAME', value: name }];
  return { identifiers, amount: Object.assign(amountOf(vol), { volumeIncludesSolutes: true }), reactionRole: 'SOLVENT' };
}

// Formula of a reagent-table cell ("C24H16Cl2F6N3P", "C10H16N-", "C5H9 +"): element counts with H, and the charge
function formulaOfText(text) {
  const m = String(text || '').replace(/\s+/g, '').match(/^((?:[A-Z][a-z]?\d*)+)(?:(\d*)([+-]))?$/);
  if (!m) return null;
  const counts = {}; for (const [, el, n] of m[1].matchAll(/([A-Z][a-z]?)(\d*)/g)) counts[el] = (counts[el] || 0) + (n ? Number(n) : 1);
  return { counts, charge: m[3] ? (m[3] === '-' ? -1 : 1) * (m[2] ? Number(m[2]) : 1) : 0 };
}
const formulaText = (f) => Object.entries(f.counts).map(([k, v]) => k + (v > 1 ? v : '')).join('') + (f.charge ? `${Math.abs(f.charge) > 1 ? Math.abs(f.charge) : ''}${f.charge > 0 ? '+' : '-'}` : '');
const sumFormula = (a, b) => { const counts = Object.assign({}, a.counts); for (const [k, v] of Object.entries(b.counts)) counts[k] = (counts[k] || 0) + v; return { counts, charge: a.charge + b.charge }; };
const sameFormulaOf = (a, b) => Boolean(a) && Boolean(b) && a.charge === b.charge
  && Object.keys(a.counts).length === Object.keys(b.counts).length && Object.entries(a.counts).every(([k, v]) => b.counts[k] === v);

function buildReaction(args) {
  const { core, chemistry, legacyTree, doc, rd, note, file, settings, options, now, solventCanonical } = args;
  const names = Object.assign({}, DEFAULT_FIELDS, settings.fieldNames || {});
  const { fields, duplicates } = readInlineFields(note.text);
  // a field written twice is not used at all — also not in a draft — and nothing is derived from it (no table or file
  // value in its place, no stereo details from a duplicated Name::)
  const dup = new Set(duplicates.map((d) => String(d).toLowerCase()));
  const isDup = (k) => dup.has(String(names[k] || k).toLowerCase());
  const field = (k) => (isDup(k) ? '' : plainValue(cleanTail(fieldValue(fields, names[k] || k))));
  const errors = []; const warnings = []; const roles = []; const notes = [];
  errors.push(...duplicateFieldErrors(duplicates, names));

  const steps = reactionSteps(doc);
  if (!steps.length) return { errors: [`${file.name}: no reaction arrow (reaction step) in the ChemDraw file`], warnings, roles };
  if (steps.length > 1) return { errors: [`${file.name}: multi-step scheme (${steps.length} steps); only single-step files are exported`], warnings, roles };
  const { products, others } = stepComponents(doc, steps[0]);
  if (!products.length) return { errors: ['no product drawn: draw the desired product to export this reaction (also a failed one)'], warnings, roles };

  const legacyById = new Map();
  // ids should be unique, but some editors reuse them (a reagent-table column with the id of a structure):
  // a structure keeps its id
  (function index(o) { if (!legacyById.has(o.objectId) || o.tag === 0x8003 || o.tag === 0x8002) legacyById.set(o.objectId, o); o.children.forEach(index); })(legacyTree);

  // ---------- table columns -> structures (ChemDraw keeps the low 16 bits of the structure id)
  const columns = readStoichiometry(doc).flatMap((g) => g.columns);
  if (!columns.length) errors.push('no stoichiometry table in the ChemDraw file: amounts are missing');
  // reagents and ions that Reactio Draw keeps as text, not as a ChemDraw structure ("MeMgBr", the "PF6-" of a salt):
  // its record lists them with their compound; with a structure attached to the text (smi) or a known name they take
  // part in matching the table columns like a structure (PF6- joins the drawn cation of its salt)
  const looseItems = [];
  const missingText = [];
  for (const c of rd ? textCompounds(rd).filter((x) => !x.product) : []) {
    c.texts.forEach((t, k) => {
      const known = t.smiles ? { smiles: t.smiles, name: t.text, source: 'record' } : parseAgentText(t.text).find((it) => it.smiles && !it.condition);
      if (!known) { if (!c.drawn) return; missingText.push(t.text); return; }
      const smiles = chemistry.canonicalSmiles(known.smiles) || known.smiles;
      looseItems.push({ id: `text ${c.compound}.${k}`, object: null, kind: 'structure', loose: true, x: Infinity, name: known.name || t.text, smiles,
        via: known.source === 'record' ? 'the structure attached to the text in Reactio Draw' : known.source === 'supplement' ? "the plugin's list of common reagents" : 'the BChemLookup abbreviation table',
        formula: chemistry.formulaOfSmiles(smiles) });
    });
  }
  for (const m of missingText) warnings.push(`"${m}" (text in a compound of the reagent table) has no structure: attach one in Reactio Draw or draw it`);
  let structuresOther = others.filter((o) => o.kind === 'structure').concat(looseItems);
  const structuresProd = products.filter((o) => o.kind === 'structure');
  const columnFor = new Map();
  // Columns without a usable reference (other editors, a salt Reactio Draw splits into cation + anion) are matched by
  // their formula: element counts with hydrogens and the charge ("C10H16N-") must be equal — one structure, else two or
  // three structures that make up the column together (a salt: exported as one compound "cation.anion"). Whatever is
  // left is paired left to right as before when the numbers agree. Columns left without a structure are reagents
  // kept only in the table (see below).
  const groupOf = new Map(); // structure id -> [ids of the structures that share its column]
  const formulaOfItem = (item) => {
    if (item.formula !== undefined) return item.formula;
    const { graph } = graphOf(core, legacyById, item.object);
    const smiles = graph && !graph.unresolved.length ? chemistry.sanitizedSmilesFromGraph(graph) : null;
    item.formula = smiles ? chemistry.formulaOfSmiles(smiles) : null;
    return item.formula;
  };
  const assign = (items, cols) => {
    let free = [];
    for (const col of cols) {
      const hit = items.filter((it) => !it.loose && col.ref != null && (it.id & 0xffff) === (col.ref & 0xffff));
      if (hit.length === 1 && !columnFor.has(hit[0].id)) columnFor.set(hit[0].id, col); else free.push(col);
    }
    const open = () => items.filter((it) => !columnFor.has(it.id));
    if (!free.length || !open().length) return true;
    for (const col of free.slice()) {
      const want = formulaOfText(col.cells.formula && col.cells.formula.text);
      if (!want) continue;
      const cands = open().filter((it) => formulaOfItem(it));
      const one = cands.find((it) => sameFormulaOf(formulaOfItem(it), want));
      let found = one ? [one] : null;
      for (let i = 0; i < cands.length && !found; i++) {
        for (let j = i + 1; j < cands.length && !found; j++) {
          const two = sumFormula(formulaOfItem(cands[i]), formulaOfItem(cands[j]));
          if (sameFormulaOf(two, want)) found = [cands[i], cands[j]];
          for (let k = j + 1; k < cands.length && !found; k++) if (sameFormulaOf(sumFormula(two, formulaOfItem(cands[k])), want)) found = [cands[i], cands[j], cands[k]];
        }
      }
      if (!found) continue;
      for (const it of found) { columnFor.set(it.id, col); if (found.length > 1) groupOf.set(it.id, found.map((x) => x.id)); }
      free = free.filter((c) => c !== col);
    }
    const rest = open().filter((it) => !it.loose); // free texts are matched by formula only
    if (free.length && rest.length) {
      if (free.length !== rest.length) return false;
      rest.forEach((it, i) => columnFor.set(it.id, free[i]));
    }
    return true;
  };
  if (columns.length && !assign(structuresOther, columns.filter((c) => c.reactant))) errors.push('the reactant columns of the table cannot be matched to the drawn structures');
  if (columns.length) assign(structuresProd, columns.filter((c) => !c.reactant));
  // a structure whose column holds more than the structure (the cation of a salt whose PF6- is free text): the free
  // texts that make up the difference join it as one compound
  for (const it of structuresOther.filter((x) => !x.loose && columnFor.has(x.id) && !groupOf.has(x.id))) {
    const col = columnFor.get(it.id);
    const want = formulaOfText(col.cells.formula && col.cells.formula.text);
    const have = formulaOfItem(it);
    if (!want || !have || sameFormulaOf(have, want)) continue;
    const free = looseItems.filter((x) => !columnFor.has(x.id) && x.formula);
    let add = free.find((x) => sameFormulaOf(sumFormula(have, x.formula), want)) ? [free.find((x) => sameFormulaOf(sumFormula(have, x.formula), want))] : null;
    for (let i = 0; i < free.length && !add; i++) for (let j = i + 1; j < free.length && !add; j++) if (sameFormulaOf(sumFormula(sumFormula(have, free[i].formula), free[j].formula), want)) add = [free[i], free[j]];
    if (!add) { warnings.push(`${col.cells.formula.text}: the table column holds more or less than the structure drawn for it (${formulaText(have)}); its amounts are used for that structure`); continue; }
    const ids = [it.id, ...add.map((x) => x.id)];
    for (const x of add) columnFor.set(x.id, col);
    for (const id of ids) groupOf.set(id, ids);
  }
  for (const it of looseItems) {
    if (columnFor.has(it.id)) continue;
    if (columns.length) warnings.push(`text "${it.name}" not exported: no column of the reagent table has its formula`);
    else warnings.push(`text "${it.name}" not exported: no amount (no reagent table)`);
  }
  structuresOther = structuresOther.filter((it) => !it.loose || columnFor.has(it.id));

  // ---------- structures -> SMILES
  const describe = (item) => {
    if (item.loose) {
      const col = columnFor.get(item.id);
      return { display: item.name, label: item.name, col, graph: null, smiles: item.smiles, isoSmiles: item.smiles, fromText: true, via: item.via };
    }
    const generic = genericLabels(item.object);
    const label = structureLabel(item.object);
    const col = columnFor.get(item.id);
    const formula = col && col.cells.formula && col.cells.formula.text;
    const display = label || formula || `structure ${item.id}`;
    if (generic.length) return { display, label, col, error: `${display}: generic structure (${[...new Set(generic)].join(', ')}) cannot be exported` };
    const { graph } = graphOf(core, legacyById, item.object);
    if (!graph) return { display, label, col, error: `${display}: no atoms` };
    if (graph.unresolved.length) return { display, label, col, error: `${display}: label${graph.unresolved.length > 1 ? 's' : ''} not interpreted (${[...new Set(graph.unresolved)].join(', ')}) — expand it in ChemDraw or draw the group` };
    const smiles = chemistry.sanitizedSmilesFromGraph(graph);
    if (!smiles) return { display, label, col, graph, error: `${display}: RDKit could not sanitize the structure (check valences and charges in ChemDraw)` };
    const solvent = !label && solventCanonical.get(smiles);
    // identifiers carry the stereochemistry drawn with wedges and the drawn E/Z geometry; matching uses `smiles`
    const isoSmiles = chemistry.sanitizedSmilesFromGraph(graph, { isomeric: true }) || smiles;
    return { display: solvent || display, label, col, graph, smiles, isoSmiles };
  };
  // structures that share one table column (a salt drawn as cation + anion) become one compound
  const describeAll = (items) => {
    const out = []; const done = new Set();
    for (const item of items) {
      if (done.has(item.id)) continue;
      const group = groupOf.get(item.id);
      if (!group) { out.push(describe(item)); continue; }
      const parts = group.map((id) => items.find((it) => it.id === id)).filter(Boolean);
      parts.forEach((pt) => done.add(pt.id));
      const infos = parts.map(describe);
      const col = columnFor.get(item.id);
      const formula = col && col.cells.formula && col.cells.formula.text;
      const display = formula || infos.map((i) => i.display).join(' + ');
      const err = infos.find((i) => i.error);
      if (err) { out.push({ display, col, error: err.error }); continue; }
      // a part written as text (PF6- next to the drawn cation) has no graph: the graph holds the drawn parts
      const drawn = infos.filter((i) => i.graph);
      const graph = drawn.length ? { atoms: drawn.flatMap((i) => i.graph.atoms), bonds: drawn.flatMap((i) => i.graph.bonds), unresolved: [] } : null;
      const smiles = chemistry.canonicalSmiles(infos.map((i) => i.smiles).join('.')) || infos.map((i) => i.smiles).join('.');
      const isoSmiles = infos.map((i) => i.isoSmiles || i.smiles).join('.');
      out.push({ display, label: null, col, graph, smiles, isoSmiles, parts: infos.map((i) => i.display) });
    }
    return out;
  };
  const prodInfo = describeAll(structuresProd);
  const otherInfo = describeAll(structuresOther);
  for (const i of [...prodInfo, ...otherInfo]) if (i.error) errors.push(i.error);
  const productSmiles = prodInfo.filter((p) => p.smiles).map((p) => p.smiles);

  // ---------- inputs: amounts, then roles (all values from the reagent table)
  const fromCells = (info, index) => {
    const cells = info.col ? info.col.cells : {};
    const vol = quantityOf(cells.volume); const molarity = cells.molarity && cells.molarity.shown;
    const density = cells.density && cells.density.shown;
    const mass = quantityOf(cells.reactantMass) || quantityOf(cells.sampleMass);
    const moles = quantityOf(cells.reactantMoles) || quantityOf(cells.limitMoles);
    const isListedSolvent = info.smiles && solventCanonical.has(info.smiles);
    let q = null;
    if (vol && isListedSolvent) q = vol;
    else if (vol && molarity && moles) q = moles; // a solution: the amount of the compound itself
    else if (vol && density) q = vol;
    else q = mass || moles || vol;
    const eq = cells.equivalents && typeof cells.equivalents.raw === 'number' ? cells.equivalents.raw : null;
    return {
      info, index, q, equivalents: eq, moles: moles ? cells.reactantMoles && cells.reactantMoles.raw : null,
      limiting: cells.limiting && typeof cells.limiting.raw === 'boolean' ? cells.limiting.raw : null,
      amountKind: q ? q.kind : null, canonical: info.smiles,
      names: [info.label, info.display, cells.formula && cells.formula.text, info.smiles, `reactant ${index + 1}`].filter(Boolean).map((s) => String(s).toLowerCase()),
      atomicNumbers: new Set([...(info.graph ? info.graph.atoms.map((a) => a.atomic_number) : []), ...(info.smiles ? chemistry.atomicNumbersOfSmiles(info.smiles) : [])]),
      isReactantBySkeleton: () => Boolean(info.graph && productSmiles.length && chemistry.skeletonFoundIn(info.graph, LEAVING_ATOMS, productSmiles, MIN_SKELETON_ATOMS)),
    };
  };
  const comps = otherInfo.map((info, index) => fromCells(info, index));

  // ---------- reactant columns of the table without a drawn structure: Reactio Draw puts a reagent written as text
  // ("MeCN", "THF") into its table with all its values; the name comes from Reactio Draw's record, the structure from
  // the solvent list or BChemLookup, the amounts from the table
  const usedCols = new Set(columnFor.values());
  const tableOnly = columns.filter((c) => c.reactant && !usedCols.has(c));
  if (tableOnly.length) {
    const memo = rd ? memoSetsOf(rd) : [];
    for (const col of tableOnly) {
      const formula = col.cells.formula && col.cells.formula.text;
      const entry = memo.find((e) => !e.used && e.role !== 'p' && sameFormula(e.formula, formula) && e.name);
      if (entry) entry.used = true;
      const name = entry ? String(entry.name).trim() : '';
      const what = name || formula || 'a column';
      if (!name) { warnings.push(`table column ${what} has no structure in the scheme and no name; not exported (draw it, or write its name in Reactio Draw)`); continue; }
      const solventKey = Object.keys(SOLVENTS).find((k) => k.toLowerCase() === name.toLowerCase());
      const known = parseAgentText(name).find((it) => it.smiles);
      const smiles0 = solventKey ? SOLVENTS[solventKey] : known && known.smiles;
      const smiles = smiles0 && (chemistry.canonicalSmiles(smiles0) || smiles0);
      if (!smiles) warnings.push(`${name}: exported by name and formula only (no structure: the name is not in the solvent list, BChemLookup or the plugin's list of common reagents; draw it as a structure for a SMILES)`);
      const info = { display: name, label: name, smiles: smiles || null, isoSmiles: smiles || null, col, fromText: true, fromTable: true, formula, via: solventKey ? 'the solvent list' : known && known.source === 'supplement' ? "the plugin's list of common reagents" : 'the BChemLookup abbreviation table' };
      comps.push(fromCells(info, comps.length));
    }
  }

  // ---------- reagents written as text above/below the arrow: names known to BChemLookup, with the amount
  // written next to them ("THF (2 mL)") or computed from equiv / mol % and scale::
  const scaleMmol = Number(field('scale').replace(',', '.'));
  const conditionsText = [];
  for (const t of others.filter((o) => o.kind === 'text')) {
    for (const item of parseAgentText(t.text)) {
      if (item.condition) { conditionsText.push(item.name); continue; }
      if (item.smiles && comps.some((c) => c.info.fromTable && c.canonical === (chemistry.canonicalSmiles(item.smiles) || item.smiles))) continue; // its values are in the table
      if (!item.smiles) { warnings.push(`text not exported: "${item.text}" (name not in the BChemLookup table; draw it as a structure)`); continue; }
      let q = item.amount ? { kind: item.amount.kind, value: item.amount.value, units: item.amount.units, text: item.amount.text } : null;
      const perMmol = item.equivalents != null ? item.equivalents : item.molPercent != null ? item.molPercent / 100 : null;
      if (!q && perMmol != null && Number.isFinite(scaleMmol) && scaleMmol > 0) {
        q = { kind: 'moles', value: round(perMmol * scaleMmol), units: 'MILLIMOLE', text: item.text };
        notes.push(`${item.name}: ${round(perMmol * scaleMmol)} mmol from ${item.equivalents != null ? `${item.equivalents} equiv` : `${item.molPercent} mol %`} × scale:: ${scaleMmol} mmol`);
      }
      if (!q) { warnings.push(`${item.name} (text above/below the arrow) not exported: no amount — write it next to the name, e.g. "${item.name} (2 mL)" or "${item.name} (1.5 equiv)" with scale:: in the note`); continue; }
      const index = comps.length;
      comps.push({
        info: { display: item.name, label: item.name, smiles: item.smiles, fromText: true, via: item.source === 'supplement' ? "the plugin's list of common reagents" : 'the BChemLookup abbreviation table' }, index, q,
        equivalents: item.equivalents != null ? item.equivalents : null, moles: null, limiting: null,
        amountKind: q.kind, canonical: chemistry.canonicalSmiles(item.smiles) || item.smiles,
        names: [item.name, item.smiles, `reactant ${index + 1}`].map((s) => String(s).toLowerCase()),
        atomicNumbers: new Set(chemistry.atomicNumbersOfSmiles(item.smiles)),
        isReactantBySkeleton: () => false,
      });
    }
  }
  if (conditionsText.length) notes.push(`arrow text read as conditions, not exported: ${conditionsText.join(', ')} (conditions come from temperature::, time:: and atmosphere:: in the note)`);

  // roles picked in Reactio Draw's reagent table (files without that record keep the rules alone)
  if (rd) {
    const entries = entriesOf(rd, comps.map((c) => ({ formula: c.info.col && c.info.col.cells.formula && c.info.col.cells.formula.text, name: c.info.label || c.info.display, product: false })));
    comps.forEach((c, i) => { const k = kindOf(entries[i]); if (k && k !== 'product') { c.fileKind = k; c.fileEntry = entries[i]; } });
  }
  const { overrides, bad } = parseRoleOverrides(field('roles'));
  for (const b of bad) warnings.push(`roles:: entry not understood: "${b}" (use name = reactant/reagent/catalyst/solvent/workup)`);
  const userNames = new Map(); // component -> the name written in roles:: when it is not one of its own names
  for (const o of overrides) {
    if (comps.some((c) => c.names.includes(o.name))) continue;
    // a name of a structure: the plugin's list of common reagents, then BChemLookup; compared as canonical SMILES
    const known = parseAgentText(o.name).find((it) => it.smiles && !it.condition);
    const canonical = known && (chemistry.canonicalSmiles(known.smiles) || known.smiles);
    const hit = canonical && comps.find((c) => c.canonical === canonical);
    if (hit) {
      hit.names.push(o.name); userNames.set(hit, o.text);
      notes.push(`roles:: "${o.text}" matched by name (${known.source === 'supplement' ? "the plugin's list of common reagents" : 'BChemLookup'})`);
    } else warnings.push(`roles:: "${o.text}" does not match any component`);
  }
  const { limitingFound, workupIgnored } = assignRoles(comps, { overrides, solventCanonical, defaultRole: settings.defaultRole === 'UNSPECIFIED' ? 'UNSPECIFIED' : 'REAGENT' });
  for (const w of workupIgnored) warnings.push(`roles:: "${w.name}" = workup ignored: it is the limiting reagent`);
  if (!limitingFound) warnings.push('no limiting reagent (no "Limiting? Yes" and no component with 1.00 equiv)');

  const inputs = {}; const used = new Set(); const workupSteps = []; let order = 0;
  // workup components (roles:: … = workup) become workup steps ADDITION, in the order of the reagent-table columns
  const colIndex = (c) => { const i = c.info.col ? columns.indexOf(c.info.col) : -1; return i < 0 ? Infinity : i; };
  const sorted = comps.filter((c) => c.role !== 'WORKUP').concat(comps.filter((c) => c.role === 'WORKUP').sort((a, b) => colIndex(a) - colIndex(b)));
  sorted.forEach((c) => {
    const workup = c.role === 'WORKUP';
    if (!c.q && !workup) errors.push(`${c.info.display}: no amount (mass, moles or volume)`); // a workup addition: warning from checkReaction
    if (c.q && c.q.fromRaw) warnings.push(`${c.info.display}: amount "${c.q.text}" not readable, taken from the table value (${c.q.value} ${c.q.units.toLowerCase()})`);
    const identifiers = [];
    if (c.info.smiles) identifiers.push(c.info.fromText
      ? { type: 'SMILES', value: c.info.smiles, details: c.info.fromTable ? `from the name in the reagent table (Reactio Draw), via ${c.info.via}` : `from the name written in the scheme, via ${c.info.via || 'the BChemLookup abbreviation table'}` }
      : { type: 'SMILES', value: c.info.isoSmiles || c.info.smiles });
    const solventName = c.info.smiles && solventCanonical.get(c.info.smiles);
    if (c.info.label) identifiers.push({ type: 'NAME', value: c.info.label });
    else if (solventName) identifiers.push({ type: 'NAME', value: solventName });
    if (!c.info.smiles && !identifiers.length && c.info.display) identifiers.push({ type: 'NAME', value: c.info.display });
    if (c.info.fromTable && !c.info.smiles && c.info.formula) identifiers.push({ type: 'CUSTOM', details: 'molecular formula (reagent table)', value: c.info.formula });
    const component = { identifiers, amount: c.q ? amountOf(c.q) : undefined, reactionRole: c.role };
    const features = tableFeatures(c);
    if (Object.keys(features).length) component.features = features;
    const solutionSolvent = solventOfSolution(c);
    if (c.isLimiting) component.isLimiting = true;
    const components = solutionSolvent ? [component, solutionSolvent] : [component];
    if (workup) {
      const name = c.info.label || solventName || c.info.display || (c.info.col && c.info.col.cells.formula && c.info.col.cells.formula.text) || c.canonical || 'workup component';
      const own = userNames.get(c);
      workupSteps.push({ type: 'ADDITION', input: { components } });
      roles.push({ name: own && own.toLowerCase() !== String(name).toLowerCase() ? `${name} (${own})` : name, role: c.role, reason: `${c.roleReason} (workup step ADDITION)` });
      return;
    }
    order += 1;
    let key = c.info.label || solventName || c.info.display || `${c.role.toLowerCase()} ${order}`;
    while (used.has(key)) key += "'";
    used.add(key);
    inputs[key] = { components }; // no addition_order: the note does not record the order of addition
    const own = userNames.get(c);
    roles.push({ name: own && own.toLowerCase() !== String(key).toLowerCase() ? `${key} (${own})` : key, role: c.role, reason: c.roleReason });
  });

  // ---------- scale check
  const scale = Number(field('scale').replace(',', '.'));
  const lim = comps.find((c) => c.isLimiting);
  if (Number.isFinite(scale) && scale > 0 && lim && lim.moles) {
    const mmol = lim.moles * 1000;
    if (Math.abs(mmol - scale) / scale > 0.05) warnings.push(`scale:: ${scale} mmol differs from the limiting reagent in the table (${round(mmol)} mmol)`);
  }

  // ---------- outcome: products, analyses, yield
  const analyses = {};
  const solvent = field('solvent'); const freq = field('frequency');
  for (const [key, title, type, nucleus] of NMR_FIELDS) {
    const text = field(key);
    if (!text) continue;
    const details = [type === 'NMR_OTHER' ? nucleus : null, freq ? `${freq.replace(/\s*MHz$/i, '')} MHz (1H)` : null, solvent || null].filter(Boolean).join(', ');
    analyses[title] = { type, details: details || undefined, data: { text: { stringValue: text } }, isOfIsolatedSpecies: true };
  }
  // HRMS:: or, in older notes, Massd:: "HRMS [M+H]+ calcd …" (as Chemistry Word Report reads it)
  let hrms = field('HRMS');
  if (!hrms && !isDup('HRMS')) hrms = field('Massd').replace(/^hrms\s*/i, '').trim();
  if (hrms) analyses.HRMS = { type: 'HRMS', details: field('ionization') || undefined, data: { text: { stringValue: hrms } }, isOfIsolatedSpecies: true };

  const y = parseYield(field('yield'));
  if (y.unreadable) warnings.push(`yield:: "${y.unreadable}" is not a number; not exported`);
  const state = parseState(field('state'));
  const productName = field('name');
  prodInfo.forEach((p, i) => roles.push({ name: p.display, role: 'PRODUCT', reason: i === 0 ? 'right of the arrow (desired product)' : 'right of the arrow' }));
  const outProducts = prodInfo.map((p, i) => {
    const identifiers = [];
    if (p.smiles) {
      const iso = p.isoSmiles || p.smiles;
      const name = prodInfo.length === 1 ? productName : p.label;
      const kind = stereoKind(name);
      const drawn = iso.includes('@');
      if (kind && !drawn) warnings.push(`${p.display}: the name says ${kind === 'rac' ? 'racemic (rac-, ±, RS/SR)' : 'relative configuration (rel-)'}, but the drawing has no defined stereocentre`);
      const nameUnknown = prodInfo.length === 1 && isDup('name'); // Name:: written twice: no stereo meaning from it
      identifiers.push(drawn && !nameUnknown ? { type: 'SMILES', value: iso, details: STEREO_DETAILS[kind || 'abs'] } : { type: 'SMILES', value: iso });
    }
    if (prodInfo.length === 1 && productName) identifiers.push({ type: 'NAME', value: productName });
    else if (p.label) identifiers.push({ type: 'NAME', value: p.label });
    const product = { identifiers, isDesiredProduct: i === 0 ? true : undefined, reactionRole: 'PRODUCT', measurements: [] };
    const cells = p.col ? p.col.cells : {};
    if (i === 0) {
      let yieldValue = y.percent;
      if (yieldValue == null && !y.failed && !y.notDetermined && !isDup('yield') && cells.yield && cells.yield.shown && typeof cells.yield.raw === 'number' && cells.yield.raw > 0) yieldValue = round(cells.yield.raw * 100);
      if ((yieldValue != null || y.failed) && !isDup('yield')) {
        analyses.isolated = analyses.isolated || { type: 'WEIGHT', details: 'isolated product', isOfIsolatedSpecies: true };
        const m = { type: 'YIELD', analysisKey: 'isolated' };
        if (yieldValue != null) m.percentage = { value: yieldValue };
        if (y.details) m.details = y.details;
        product.measurements.push(m);
      }
      const measured = quantityOf(cells.measuredMass);
      if (measured && measured.kind === 'mass' && measured.value > 0 && !y.failed && !isDup('mass') && !isDup('yield')) {
        analyses.isolated = analyses.isolated || { type: 'WEIGHT', details: 'isolated product', isOfIsolatedSpecies: true };
        product.measurements.push({ type: 'AMOUNT', analysisKey: 'isolated', amount: amountOf(measured) });
      }
      const purity = cells.purity;
      if (purity && purity.shown && purity.quantity && purity.quantity.unit === '%' && (purity.quantity.value < 100 || purity.edited) && !y.failed) {
        product.measurements.push({ type: 'PURITY', analysisKey: 'isolated', percentage: { value: purity.quantity.value } });
      }
      for (const key of Object.keys(analyses)) if (key !== 'isolated') product.measurements.push({ type: 'IDENTITY', analysisKey: key });
      if (state.color) product.isolatedColor = state.color;
      if (state.texture) product.texture = state.texture;
    }
    if (!product.measurements.length) delete product.measurements;
    return product;
  });
  const tableYield = prodInfo.length && prodInfo[0].col && prodInfo[0].col.cells.yield;
  const fromTable = tableYield && tableYield.shown && typeof tableYield.raw === 'number' && tableYield.raw > 0;
  if (isDup('yield')) { /* the error says it */ } else if (y.notDetermined) warnings.push('yield not determined (yield:: n.d.)');
  else if (y.percent == null && !y.failed && fromTable) warnings.push('yield:: empty — the yield from the ChemDraw reagent table is used');
  else if (y.percent == null && !y.failed) warnings.push('no yield (yield:: field empty)');

  // conditions: the note field; if it is missing or empty, the reaction file (its Temperature/Time/Atmosphere caption,
  // else the conditions of the Reactio Draw record), as CDX Scheme Image reads them
  let fromFile;
  const condition = (key) => {
    const own = field(key);
    if (own) { notes.push(`${key}: "${own}" from the note`); return { text: own, source: 'note' }; }
    if (isDup(key)) return { text: '', source: null }; // written twice: left out, not replaced by the file's value
    if (fromFile === undefined) { try { fromFile = fileConditions(doc, rd); } catch { fromFile = null; } }
    const v = fromFile && fromFile.values[key];
    if (!v) return { text: '', source: null };
    const where = fromFile.source === 'caption' ? 'the reaction file (caption)' : 'the reaction file (Reactio Draw record)';
    notes.push(`${key}: "${v}" from ${where}; no ${key}:: value in the note`);
    return { text: v, source: fromFile.source };
  };
  const timeC = condition('time');
  const tempC = condition('temperature');
  const atmC = condition('atmosphere');

  const outcome = { products: outProducts };
  const time = parseTime(timeC.text);
  if (time.warning) warnings.push(time.warning);
  if (time.value) outcome.reactionTime = time.value; else if (!timeC.text) warnings.push('no reaction time (time:: field)');
  if (Object.keys(analyses).length) outcome.analyses = analyses;

  // ---------- conditions, workup, notes, provenance
  // only what the note or the reaction file records: nothing is assumed (no room temperature, air or ambient pressure)
  const conditions = {};
  const notRecorded = [];
  const temp = parseTemperature(tempC.text);
  if (temp.warning) warnings.push(temp.warning);
  if (temp.value) conditions.temperature = temp.value;
  else if (!tempC.text) notRecorded.push('temperature');
  if (temp.reflux) conditions.reflux = true;
  const atm = parseAtmosphere(atmC.text);
  if (atm.value) conditions.pressure = { atmosphere: atm.value };
  else if (!atmC.text) notRecorded.push('atmosphere');
  else warnings.push(`atmosphere "${atmC.text}" not understood; not exported`);
  if (!timeC.text) notRecorded.push('reaction time');
  if (notRecorded.length) notes.push(`not recorded (left out of the record): ${notRecorded.join(', ')}`);

  const reaction = { inputs };
  if (Object.keys(conditions).length) reaction.conditions = conditions;
  const procedure = options.includeProcedure ? procedureText(note.text, names.procedure) : '';
  if (procedure) reaction.notes = { procedureDetails: procedure };
  // purification: FLASH_CHROMATOGRAPHY only when the note says chromatography (workup:: or purification:: field);
  // otherwise a CUSTOM step with the text (e.g. a flash filtration through alumina)
  const eluent = field('eluent');
  const purification = field('workup') || field('purification');
  const workups = workupSteps.slice();
  if (eluent || purification) {
    const chromatography = /chromatograph|\bcolumn\b|\bcc\b|\bsilica gel column/i.test(purification) && !/filtration/i.test(purification);
    const details = [purification, eluent ? `eluent: ${eluent}` : ''].filter(Boolean).join('; ');
    workups.push({ type: chromatography ? 'FLASH_CHROMATOGRAPHY' : 'CUSTOM', details: chromatography ? details : details || `eluent: ${eluent}` });
    if (!chromatography) notes.push(`purification exported as a CUSTOM workup step ("${details}"); write workup:: flash chromatography in the note for FLASH_CHROMATOGRAPHY`);
  }
  if (workups.length) reaction.workups = workups;
  reaction.outcomes = [outcome];

  const person = { name: settings.authorName || undefined, email: settings.authorEmail || undefined, orcid: settings.orcid || undefined, organization: settings.organization || undefined };
  const provenance = {
    experimenter: Object.assign({}, person, { email: undefined }),
    city: settings.city || undefined,
    doi: options.doi || undefined,
    publicationUrl: options.publicationUrl || undefined,
    recordCreated: { time: { value: localIso(now) }, person },
  };
  // notebook codes (ChemDraw file and note name) are optional in ORD and only written when asked for
  if (settings.includeNotebookCodes) provenance.reactionMetadata = { notebook_id: { stringValue: file.name.replace(/\.cdx(ml)?$/i, '') }, note: { stringValue: note.basename } };
  const date = parseDate(field('date'));
  if (date) provenance.experimentStart = { value: date }; else warnings.push('no experiment date (Date:: field)');
  if (!person.name && !person.orcid) delete provenance.experimenter;
  reaction.provenance = provenance;
  return { reaction: JSON.parse(JSON.stringify(reaction)), errors, warnings, roles, notes };
}

module.exports = { duplicateFieldErrors, buildReaction, quantityOf, genericLabels, structureLabel, graphOf, racemic, stereoKind, STEREO_DETAILS, DEFAULT_FIELDS };
