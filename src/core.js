'use strict';
// Reaction index and structure search (RDKit.js). ChemDraw files are read with the shared library.

const fs = require("fs");
const path = require("path");
// the window's timers in Obsidian (pop-out windows); Node's own when the validation scripts load this file
const timerHost = typeof window !== "undefined" && typeof window.setTimeout === "function" ? window : require("timers");
const X = require('../shared/cdx/cdx-reader.js');
const { cdxmlToCdx } = require('../shared/cdx/cdxml-to-cdx.js');
const { chemDrawStem, reactionPrefix, newestOfDuplicates } = require('../shared/cdx/note-match.js');
const { resolveLabel, parseAgentText, hasAdductDot, standaloneLabel, LOOKUP_SOURCE } = require('../shared/cdx/abbreviations.js');
const { readRdFile, textCompounds } = require('../shared/cdx/reactio-record.js');
// 2: canonical SMILES without explicit H and stereo; 3: .cdxml files; 4: text reagents (name + SMILES, no graph);
// 5: isomericSmiles (stereochemistry from wedges and drawn double-bond geometry) next to canonicalSmiles
const INDEX_FORMAT_VERSION = 9; // 9: pattern fingerprints (patternFp) for the substructure screen; 6, 7: H count of charged atoms from the file; 8: free texts in the reactant/product row, supplement reagent names

const OBJ_FRAGMENT = 0x8003;
const OBJ_NODE = 0x8004;
const OBJ_BOND = 0x8005;
const OBJ_TEXT = 0x8006;
const OBJ_GROUP = 0x8002;
const PROP_TEXT = 0x0700;
// node types that never stand for a fixed structure: generic labels (R, X), alternative groups,
// multi/variable attachments, external connection points, link nodes
const NON_STRUCTURE_NODE_TYPES = new Set([7, 8, 9, 10, 11, 12, 13]);
const OBJ_REACTION_STEP = 0x800e;

const PROP_STEP_REACTANTS = 0x0c01;
const PROP_STEP_PRODUCTS = 0x0c02;
const PROP_STEP_ABOVE = 0x0c05;
const PROP_STEP_BELOW = 0x0c06;
const PROP_NODE_TYPE = 0x0400;
const PROP_NODE_ELEMENT = 0x0402;
const PROP_ATOM_ISOTOPE = 0x0420;
const PROP_ATOM_CHARGE = 0x0421;
const PROP_ATOM_NUM_HYDROGENS = 0x042b;
const PROP_POSITION = 0x0200;
const PROP_BOND_DISPLAY = 0x0601;
const PROP_BOND_BEGIN_ATTACH = 0x0608;
const PROP_BOND_END_ATTACH = 0x0609;
const PROP_ATOM_BOND_ORDERING = 0x0431;
const PROP_FRAG_CONNECTION_ORDER = 0x0505;
const PROP_BOND_ORDER = 0x0600;
const PROP_BOND_BEGIN = 0x0604;
const PROP_BOND_END = 0x0605;

const ROLE_PROPERTIES = {
  reactant: PROP_STEP_REACTANTS,
  product: PROP_STEP_PRODUCTS,
  above_arrow: PROP_STEP_ABOVE,
  below_arrow: PROP_STEP_BELOW,
};

const ELEMENT_SYMBOLS = [
  "*", "H", "He", "Li", "Be", "B", "C", "N", "O", "F", "Ne", "Na", "Mg", "Al", "Si", "P", "S", "Cl", "Ar", "K", "Ca",
  "Sc", "Ti", "V", "Cr", "Mn", "Fe", "Co", "Ni", "Cu", "Zn", "Ga", "Ge", "As", "Se", "Br", "Kr", "Rb", "Sr", "Y", "Zr",
  "Nb", "Mo", "Tc", "Ru", "Rh", "Pd", "Ag", "Cd", "In", "Sn", "Sb", "Te", "I", "Xe", "Cs", "Ba", "La", "Ce", "Pr", "Nd",
  "Pm", "Sm", "Eu", "Gd", "Tb", "Dy", "Ho", "Er", "Tm", "Yb", "Lu", "Hf", "Ta", "W", "Re", "Os", "Ir", "Pt", "Au", "Hg",
  "Tl", "Pb", "Bi", "Po", "At", "Rn", "Fr", "Ra", "Ac", "Th", "Pa", "U", "Np", "Pu", "Am", "Cm", "Bk", "Cf", "Es", "Fm",
  "Md", "No", "Lr", "Rf", "Db", "Sg", "Bh", "Hs", "Mt", "Ds", "Rg", "Cn", "Nh", "Fl", "Mc", "Lv", "Ts", "Og",
];

const CdxParseError = X.CdxParseError;

// The search code works on { tag, objectId, properties: [{ tag, data }], children }.
function toSearchTree(o) {
  return {
    tag: o.type,
    objectId: o.id,
    properties: Object.entries(o.props).map(([tag, data]) => ({ tag: Number(tag), data })),
    children: o.children.map(toSearchTree),
  };
}

function parseCdxBuffer(raw) {
  const doc = X.parse(raw);
  if (doc.type !== 0x8000) {
    throw new CdxParseError(`Expected the document object at byte 22, got 0x${doc.type.toString(16).padStart(4, "0")}`);
  }
  return toSearchTree(doc);
}

function property(object, tag) {
  const item = object.properties.find((candidate) => candidate.tag === tag);
  return item ? item.data : null;
}

function walk(object, output = []) {
  output.push(object);
  for (const child of object.children) walk(child, output);
  return output;
}

function descendantsByTag(object, tag) {
  return walk(object, []).filter((item) => item.tag === tag);
}

function uintFrom(data, fallback = 0) {
  if (!data || data.length === 0) return fallback;
  let value = 0;
  for (let index = 0; index < data.length; index += 1) value += data[index] * (2 ** (8 * index));
  return value;
}

function intFrom(data, fallback = 0) {
  if (!data || data.length === 0) return fallback;
  const unsigned = uintFrom(data, fallback);
  const bits = data.length * 8;
  const sign = 2 ** (bits - 1);
  return unsigned >= sign ? unsigned - (2 ** bits) : unsigned;
}

function objectIdArray(data) {
  if (!data || data.length === 0) return [];
  if (data.length % 4) throw new CdxParseError(`Invalid object-ID array length: ${data.length}`);
  const ids = [];
  for (let offset = 0; offset < data.length; offset += 4) ids.push(data.readUInt32LE(offset));
  return ids;
}

// CDX bond display: 3/4 hashed wedge, 6/7 wedge, 11/12 wavy wedge — narrow end on the begin (odd) / end atom
// Valences RDKit allows for neutral P, S, As, Se (the implicit hydrogens fill up to the first one that fits);
// for P, S, As, Se: the one valence that fits must also be allowed (PH2=O: 5); other elements keep RDKit's reading
// (stored counts on halogen or carbon labels are often display artefacts of ChemDraw, e.g. on C8F17)
const DEFAULT_VALENCES = { 15: [3, 5, 7], 16: [2, 4, 6], 33: [3, 5], 34: [2, 4, 6] };

const WEDGE_FLIP = new Map([[3, 4], [4, 3], [6, 7], [7, 6], [11, 12], [12, 11]]);
const flipWedge = (display) => WEDGE_FLIP.get(Number(display)) || display;

// Normal maximum valences (neutral atoms) for a quick check of ChemDraw's stored abbreviation structures
const MAX_VALENCE = { 1: 1, 5: 4, 6: 4, 7: 4, 8: 3, 9: 1, 17: 1, 35: 1, 53: 1 };
const BOND_VALENCE = { 1: 1, 2: 2, 4: 3, 0x80: 1.5 };

/** True when the structure stored under a label splits into several pieces none of which is charged (a salt or an
 * adduct stored by ChemDraw carries charges or is written with a dot; Bu4NOH stored as C4 + C4 + NH2OH does not) */
function expansionFallsApart(node) {
  for (const nested of node.children.filter((child) => child.tag === OBJ_FRAGMENT)) {
    // hydrogen atoms are left out: ChemDraw often stores the H of a formula label as a separate atom (H3PO4, DanH2)
    const atoms = nested.children.filter((child) => child.tag === OBJ_NODE && uintFrom(property(child, PROP_NODE_TYPE), 0) !== 12 && uintFrom(property(child, PROP_NODE_ELEMENT), 6) !== 1);
    if (atoms.length < 2) continue;
    if (atoms.some((a) => intFrom(property(a, PROP_ATOM_CHARGE), 0) !== 0)) continue;
    const ids = new Set(atoms.map((a) => a.objectId)); const parent = new Map([...ids].map((id) => [id, id]));
    const find = (x) => (parent.get(x) === x ? x : find(parent.get(x)));
    for (const bond of nested.children.filter((child) => child.tag === OBJ_BOND)) {
      const b = uintFrom(property(bond, PROP_BOND_BEGIN)); const e = uintFrom(property(bond, PROP_BOND_END));
      if (ids.has(b) && ids.has(e)) parent.set(find(b), find(e));
    }
    if (new Set([...ids].map(find)).size > 1) return true;
  }
  return false;
}

/** False when the expansion stored under an abbreviation node has an atom with impossible valence */
function nestedLooksValid(node) {
  for (const nested of node.children.filter((child) => child.tag === OBJ_FRAGMENT)) {
    const used = new Map();
    for (const bond of nested.children.filter((child) => child.tag === OBJ_BOND)) {
      const order = BOND_VALENCE[uintFrom(property(bond, PROP_BOND_ORDER), 1)] || 1;
      for (const end of [uintFrom(property(bond, PROP_BOND_BEGIN)), uintFrom(property(bond, PROP_BOND_END))]) used.set(end, (used.get(end) || 0) + order);
    }
    for (const atom of nested.children.filter((child) => child.tag === OBJ_NODE)) {
      if (uintFrom(property(atom, PROP_NODE_TYPE), 1) === 12) continue;
      const z = uintFrom(property(atom, PROP_NODE_ELEMENT), 6);
      const max = MAX_VALENCE[z];
      if (max !== undefined && (used.get(atom.objectId) || 0) > max + 0.01 + Math.max(0, intFrom(property(atom, PROP_ATOM_CHARGE), 0))) return false;
    }
  }
  return true;
}

function nodeLabel(node) {
  const text = node.children.find((child) => child.tag === OBJ_TEXT);
  const value = text && X.cdxString(property(text, PROP_TEXT));
  return value ? value.text.trim() : "";
}

let syntheticId = 0;
const nextSyntheticId = () => -(1e9 + (syntheticId += 1));

const NODE_TYPE_NAMES = { 7: "generic label", 8: "alternative group", 9: "alternative group", 10: "multi-centre attachment", 11: "variable attachment", 12: "attachment point", 13: "link node" };

/**
 * Atoms that ChemDraw shows as a text label without a structure behind it (it could not interpret the
 * label, e.g. "OTr", "NPhth", "NBpin", "CH2CH2OH") are replaced by their structure: BChemLookup entry,
 * the supplement, or the condensed-formula grammar (shared/cdx/label-grammar.js). A label that cannot be
 * read becomes a dummy atom (atomic number 0, "*") — never a carbon — and is listed in graph.unresolved.
 * Captions stored as unbonded labelled nodes ("rt", "3f") are dropped.
 */
function expandTextLabels(graph, labelled) {
  for (const [atomId, label] of labelled) {
    const atom = graph.atoms.find((item) => item.id === atomId);
    if (!atom) continue;
    const outer = graph.bonds.filter((bond) => bond.begin === atomId || bond.end === atomId);
    const read = resolveLabel(label, outer.length);
    if (!read) { atom.atomic_number = 0; atom.label = label; graph.unresolved.push(label); continue; }
    if (read.group && read.group.unresolved && read.group.unresolved.length) graph.unresolved.push(...read.group.unresolved);
    if (read.kind === "carbon") continue;
    if (read.kind === "caption") { graph.atoms.splice(graph.atoms.indexOf(atom), 1); continue; }
    const group = read.group;
    const ids = group.atoms.map(() => nextSyntheticId());
    graph.atoms.splice(graph.atoms.indexOf(atom), 1,
      ...group.atoms.map((item, index) => ({ id: ids[index], node_type: 1, atomic_number: item.z, isotope: item.isotope, charge: item.charge, fromLabel: label, x: atom.x, y: atom.y,
        ...(item.z === 0 ? { label: item.label || label, generic: true } : {}),
        // a bracket atom of a whole-molecule SMILES ([N+], [Mg], [OH-]): its hydrogen count fixes the valence
        ...(Number.isInteger(item.h) ? { valence: group.bonds.filter((b) => b.a === index || b.b === index).reduce((t, b) => t + b.order, 0) + item.h } : {}) })));
    for (const bond of group.bonds) graph.bonds.push({ id: nextSyntheticId(), begin: ids[bond.a], end: ids[bond.b], order_code: bond.order === 3 ? 4 : bond.order });
    // a chain label with two outer bonds ("(CH2)3", "OCH2O"): the neighbour further left joins the atom written first
    let joints = outer.map(() => ids[group.attach[0]]);
    if (outer.length === 2 && group.leftmost != null && group.rightmost != null && group.leftmost !== group.rightmost) {
      const xOf = (bond) => { const other = graph.atoms.find((a) => a.id === (bond.begin === atomId ? bond.end : bond.begin)); return other && Number.isFinite(other.x) ? other.x : 0; };
      const leftFirst = xOf(outer[0]) <= xOf(outer[1]);
      joints = leftFirst ? [ids[group.leftmost], ids[group.rightmost]] : [ids[group.rightmost], ids[group.leftmost]];
    }
    outer.forEach((bond, index) => { if (bond.begin === atomId) bond.begin = joints[index]; else bond.end = joints[index]; });
  }
}

function graphFromFragment(fragment) {
  const nodes = descendantsByTag(fragment, OBJ_NODE);
  const bonds = descendantsByTag(fragment, OBJ_BOND);
  if (!nodes.length) return [null, "Referenced object contains no atom nodes"];

  const labelled = new Map();
  const brokenExpansion = new Set();
  const textInstead = new Set(); // stand-alone labels read from their text (see below), not because the expansion is broken
  let atoms = nodes.map((node) => {
    const typeData = property(node, PROP_NODE_TYPE);
    const nodeType = uintFrom(typeData, 0);
    const hasStructure = node.children.some((child) => child.tag === OBJ_FRAGMENT);
    const effectiveType = typeData ? nodeType : 1;
    let generic = null;
    if (!hasStructure && NON_STRUCTURE_NODE_TYPES.has(effectiveType)) {
      // R, X, Ar, alternative groups, attachment points: a dummy atom, not a carbon
      if (effectiveType !== 12) generic = nodeLabel(node) || NODE_TYPE_NAMES[effectiveType];
    } else if (!hasStructure && property(node, PROP_NODE_ELEMENT) === null) {
      const label = nodeLabel(node);
      if (label) labelled.set(node.objectId, label);
    } else if (!hasStructure && uintFrom(property(node, PROP_NODE_ELEMENT), 6) === 18 && nodeLabel(node) === "Ar") {
      // ChemDraw reads the label "Ar" as argon; in a structure it means aryl
      generic = "Ar";
    } else if (hasStructure && !nestedLooksValid(node)) {
      // ChemDraw stored a broken expansion for this abbreviation (e.g. all five F of C6F5 on one carbon):
      // read the label text instead
      const label = nodeLabel(node);
      if (label) { brokenExpansion.add(node.objectId); labelled.set(node.objectId, label); }
    } else if (hasStructure) {
      // a label that stands alone (no bond to the drawing) is read from its text instead of ChemDraw's stored structure
      // when that structure is known to mislead: an adduct written with a dot (ChemDraw bonds NiCl2 to DME), a reagent
      // or quaternary ammonium salt known by name (ion pairs such as [Li+].[AlH4-]), or a stored structure that falls
      // apart into uncharged pieces (Bu4NOH stored as two butanes and NH2OH). An unreadable text gives a dummy atom.
      const label = nodeLabel(node);
      const outer = bonds.filter((bond) => { const b = uintFrom(property(bond, PROP_BOND_BEGIN)); const e = uintFrom(property(bond, PROP_BOND_END)); return b === node.objectId || e === node.objectId; }).length;
      if (label && !outer && (hasAdductDot(label) || standaloneLabel(label) || expansionFallsApart(node))) {
        brokenExpansion.add(node.objectId); labelled.set(node.objectId, label); textInstead.add(node.objectId);
      }
    }
    const position = X.point(property(node, PROP_POSITION));
    return {
      id: node.objectId,
      node_type: nodeType,
      atomic_number: uintFrom(property(node, PROP_NODE_ELEMENT), 6),
      isotope: uintFrom(property(node, PROP_ATOM_ISOTOPE), 0),
      charge: intFrom(property(node, PROP_ATOM_CHARGE), 0),
      ...(property(node, PROP_ATOM_NUM_HYDROGENS) ? { num_h: uintFrom(property(node, PROP_ATOM_NUM_HYDROGENS), 0) } : {}),
      ...(position ? { x: position.x, y: position.y } : {}),
      ...(generic ? { atomic_number: 0, label: generic, generic: true } : {}),
    };
  });
  const atomIds = new Set(atoms.map((atom) => atom.id));
  let graphBonds = bonds.map((bond) => ({
    id: bond.objectId,
    begin: uintFrom(property(bond, PROP_BOND_BEGIN)),
    end: uintFrom(property(bond, PROP_BOND_END)),
    order_code: uintFrom(property(bond, PROP_BOND_ORDER), 1),
    display: uintFrom(property(bond, PROP_BOND_DISPLAY), 0),
  }));
  const warnings = [];
  for (const bond of graphBonds) {
    if (!atomIds.has(bond.begin) || !atomIds.has(bond.end)) warnings.push(`bond ${bond.id} references atom outside fragment`);
  }

  const removeNodes = new Set();
  const removeBonds = new Set();
  const replacementBonds = [];
  const bondObjects = new Map(bonds.map((bond) => [bond.objectId, bond]));
  for (const node of nodes) {
    const nestedFragments = node.children.filter((child) => child.tag === OBJ_FRAGMENT);
    if (!nestedFragments.length) continue;
    if (brokenExpansion.has(node.objectId)) {
      // drop the stored expansion (its atoms and bonds); the node itself stays as a text label
      for (const nested of nestedFragments) {
        for (const inner of descendantsByTag(nested, OBJ_NODE)) removeNodes.add(inner.objectId);
        for (const bond of descendantsByTag(nested, OBJ_BOND)) removeBonds.add(bond.objectId);
      }
      if (!textInstead.has(node.objectId)) warnings.push(`abbreviation ${nodeLabel(node)}: ChemDraw's stored structure is invalid, read from the label`);
      continue;
    }
    removeNodes.add(node.objectId);
    const parentBonds = graphBonds.filter((bond) => bond.begin === node.objectId || bond.end === node.objectId);
    for (const nested of nestedFragments) {
      // the abbreviation's own attachment points (not those of abbreviations nested deeper)
      let externalNodes = nested.children.filter((child) => child.tag === OBJ_NODE && uintFrom(property(child, PROP_NODE_TYPE), 0) === 12);
      const connectionOrder = objectIdArray(property(nested, PROP_FRAG_CONNECTION_ORDER));
      if (connectionOrder.length) {
        const rank = (id) => { const i = connectionOrder.indexOf(id); return i < 0 ? connectionOrder.length : i; };
        externalNodes = externalNodes.slice().sort((a, b) => rank(a.objectId) - rank(b.objectId));
      }
      for (const external of externalNodes) removeNodes.add(external.objectId);
      const innerOf = (external) => {
        const childBonds = graphBonds.filter((bond) => bond.begin === external.objectId || bond.end === external.objectId);
        for (const bond of childBonds) removeBonds.add(bond.id);
        if (childBonds.length !== 1) return null;
        return childBonds[0].begin === external.objectId ? childBonds[0].end : childBonds[0].begin;
      };
      const inners = externalNodes.map(innerOf);
      if (!parentBonds.length) continue;
      if (!externalNodes.length && parentBonds.length === 1) {
        // an expansion without attachment point (seen for "Ph"): join its first atom
        const firstAtom = nested.children.find((child) => child.tag === OBJ_NODE);
        if (firstAtom) {
          const pb = parentBonds[0];
          const outer = pb.begin === node.objectId ? pb.end : pb.begin;
          replacementBonds.push({ id: -replacementBonds.length - 1, begin: outer, end: firstAtom.objectId, order_code: pb.order_code, display: pb.begin === node.objectId ? flipWedge(pb.display) : pb.display });
          warnings.push(`abbreviation node ${node.objectId} has no attachment point: joined at its first atom`);
          for (const bond of parentBonds) removeBonds.add(bond.id);
          continue;
        }
      }
      // more attachment points than drawn bonds (ChemDraw's NMe offers three on N): the unused ones stay empty
      if (parentBonds.length > externalNodes.length || inners.some((inner) => inner === null)) {
        warnings.push(`cannot expand placeholder node ${node.objectId}: ${parentBonds.length} outer bonds, ${externalNodes.length} attachment points`);
        continue;
      }
      // pair outer bonds with attachment points: Bond_BeginAttach/EndAttach (index into the connection order),
      // then the node's Atom_BondOrdering, then drawing order
      const slots = new Array(externalNodes.length).fill(null);
      const pending = [];
      for (const pb of parentBonds) {
        const object = bondObjects.get(pb.id);
        const attach = object ? property(object, pb.begin === node.objectId ? PROP_BOND_BEGIN_ATTACH : PROP_BOND_END_ATTACH) : null;
        const index = attach && attach.length ? attach[0] : null;
        if (index !== null && index < slots.length && slots[index] === null) slots[index] = pb; else pending.push(pb);
      }
      const ordering = objectIdArray(property(node, PROP_ATOM_BOND_ORDERING));
      pending.sort((a, b) => {
        const ra = ordering.indexOf(a.id); const rb = ordering.indexOf(b.id);
        return (ra < 0 ? Infinity : ra) - (rb < 0 ? Infinity : rb);
      });
      for (let i = 0; i < slots.length && pending.length; i++) if (slots[i] === null) slots[i] = pending.shift();
      slots.forEach((pb, i) => {
        if (!pb) return;
        const outer = pb.begin === node.objectId ? pb.end : pb.begin;
        // the wedge keeps its narrow end on the same atom when the bond is rewritten outer -> inner
        const display = pb.begin === node.objectId ? flipWedge(pb.display) : pb.display;
        replacementBonds.push({ id: -replacementBonds.length - 1, begin: outer, end: inners[i], order_code: pb.order_code, display });
      });
    }
    for (const bond of parentBonds) removeBonds.add(bond.id);
  }
  if (removeNodes.size) {
    atoms = atoms.filter((atom) => !removeNodes.has(atom.id));
    graphBonds = graphBonds.filter((bond) => !removeBonds.has(bond.id));
    graphBonds.push(...replacementBonds);
  }
  // attachment points left at the top level (not consumed by an abbreviation) are dummy atoms too
  for (const atom of atoms) if (atom.node_type === 12 && atom.atomic_number !== 0) { atom.atomic_number = 0; atom.label = "attachment point"; atom.generic = true; }
  const graph = { atoms, bonds: graphBonds, unresolved: atoms.filter((atom) => atom.generic).map((atom) => atom.label) };
  expandTextLabels(graph, labelled);
  // a charged atom with the hydrogen count stored in the file (a nitrenium N+ with no H): its valence from the whole
  // fragment (drawn H atoms included), so that RDKit does not add the hydrogens of its default valence (NH2+) — also
  // when drawn H or leaving atoms are removed from the graph later (search fallback, skeleton rule)
  // The same for a neutral atom whose stored hydrogen count is more than RDKit would add (an H-phosphinate drawn as
  // PH2=O: P with 3 bond orders + 2 H = 5, RDKit would add none); ordinary labels (OH, NH2, NH) give the default
  // valence and stay as they are.
  for (const atom of graph.atoms) {
    if (!Number.isInteger(atom.num_h) || atom.fromLabel || labelled.has(atom.id)) continue;
    const charged = Boolean(Number(atom.charge || 0));
    const allowed = DEFAULT_VALENCES[Number(atom.atomic_number)];
    if (!charged && !allowed) continue;
    const orders = graph.bonds.filter((b) => Number(b.begin) === Number(atom.id) || Number(b.end) === Number(atom.id)).map((b) => ({ 1: 1, 2: 2, 4: 3 })[Number(b.order_code || 1)]);
    if (!orders.every(Boolean)) continue;
    const bonded = orders.reduce((x, y) => x + y, 0);
    const total = bonded + atom.num_h;
    if (charged) { atom.valence = total; continue; }
    // only more hydrogens than RDKit would add: a smaller stored count on a neutral atom is usually ChemDraw's display
    // of a label (O, B, S without H), which the search has always read with RDKit's default
    const implicit = allowed.find((v) => v >= bonded);
    if (implicit !== undefined && total > implicit && allowed.includes(total)) atom.valence = total;
  }
  if (!graph.atoms.length) return [null, "Fragment holds only a caption"];
  if (graph.unresolved.length) warnings.push(`not interpreted (kept as "*"): ${[...new Set(graph.unresolved)].join(", ")}`);
  return [graph, warnings.length ? warnings.join("; ") : null];
}

// A group of fragments drawn as one component (e.g. a salt: cation and anion grouped in ChemDraw)
function graphFromGroup(group) {
  const merged = { atoms: [], bonds: [], unresolved: [] };
  const warnings = [];
  for (const fragment of group.children.filter((child) => child.tag === OBJ_FRAGMENT)) {
    const [graph, warning] = graphFromFragment(fragment);
    if (warning) warnings.push(warning);
    if (graph) { merged.atoms.push(...graph.atoms); merged.bonds.push(...graph.bonds); merged.unresolved.push(...(graph.unresolved || [])); }
  }
  if (!merged.atoms.length) return [null, warnings.concat("Group contains no atom nodes").join("; ")];
  return [merged, warnings.length ? warnings.join("; ") : null];
}

function posixRelative(root, target) {
  return path.relative(root, target).split(path.sep).join("/");
}

function listFilesRecursive(root, extension) {
  if (!fs.existsSync(root)) return [];
  const output = [];
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(fullPath);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(extension)) output.push(fullPath);
    }
  }
  return output.sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }));
}

const CHEMDRAW_EXTENSIONS = [".cdx", ".cdxml"];
const isCdxml = (filePath) => /\.cdxml$/i.test(filePath);
const stemOf = chemDrawStem;

// ChemDraw files (.cdx and .cdxml), templates skipped. A_141.cdx next to A_141.cdxml
// describes the same reaction twice: only the newer one is indexed, and the pair is
// reported so the user can delete one.
function listChemDrawFiles(cdxDir) {
  const all = CHEMDRAW_EXTENSIONS.flatMap((extension) => listFilesRecursive(cdxDir, extension))
    .filter((filePath) => !skipCdx(filePath))
    .map((filePath) => ({ path: filePath, mtime: fs.statSync(filePath).mtimeMs }));
  const { files, duplicates } = newestOfDuplicates(all, (p) => path.dirname(p));
  return {
    files: files.map((f) => f.path).sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" })),
    duplicates: duplicates.map((d) => ({ used: posixRelative(cdxDir, d.used), ignored: d.ignored.map((p) => posixRelative(cdxDir, p)) })),
  };
}

function skipCdx(filePath) {
  return stemOf(filePath) === "journal template"
    || filePath.split(path.sep).some((part) => ["templates", "drawings"].includes(part.toLowerCase()));
}

function statSignature(filePath) {
  const stat = fs.statSync(filePath, { bigint: true });
  return { modifiedNs: stat.mtimeNs.toString(), sizeBytes: Number(stat.size) };
}

function sourceSnapshot(notesDir, cdxDir) {
  const entries = [];
  for (const filePath of listFilesRecursive(notesDir, ".md")) {
    const signature = statSignature(filePath);
    entries.push(["md", posixRelative(notesDir, filePath), signature.modifiedNs, signature.sizeBytes]);
  }
  for (const filePath of CHEMDRAW_EXTENSIONS.flatMap((extension) => listFilesRecursive(cdxDir, extension))) {
    if (skipCdx(filePath)) continue;
    const signature = statSignature(filePath);
    entries.push(["cdx", posixRelative(cdxDir, filePath), signature.modifiedNs, signature.sizeBytes]);
  }
  entries.sort((left, right) => `${left[0]}\0${left[1].toLowerCase()}`.localeCompare(`${right[0]}\0${right[1].toLowerCase()}`));
  return JSON.stringify(entries);
}

const WIKILINK_CDX = /!\[\[([^\]|]+\.cdx(?:ml)?)(?:\|[^\]]*)?\]\]/gi;

function sharedReactionPrefix(noteName, cdxName) {
  const note = reactionPrefix(noteName);
  return Boolean(note && note === reactionPrefix(cdxName));
}

function resolveNoteLinks(notesDir, vaultBase = notesDir) {
  const links = new Map();
  for (const note of listFilesRecursive(notesDir, ".md")) {
    let text;
    try {
      text = fs.readFileSync(note, "utf8");
    } catch (_) {
      continue;
    }
    WIKILINK_CDX.lastIndex = 0;
    let match;
    while ((match = WIKILINK_CDX.exec(text)) !== null) {
      const target = match[1].replace(/\\/g, "/");
      const name = path.posix.basename(target);
      if (stemOf(name) === "journal template") continue;
      const key = name.toLowerCase();
      const candidate = { notePath: posixRelative(vaultBase, note), preferred: sharedReactionPrefix(path.basename(note), name) };
      const previous = links.get(key);
      if (!previous || (!previous.preferred && candidate.preferred)) links.set(key, candidate);
    }
  }
  return new Map(Array.from(links, ([key, value]) => [key, value.notePath]));
}

function indexOneCdx(filePath, cdxDir, notePath) {
  const signature = statSignature(filePath);
  const result = {
    cdxPath: posixRelative(cdxDir, filePath),
    notePath: notePath || "",
    ...signature,
    error: null,
    reactions: [],
  };
  try {
    const raw = fs.readFileSync(filePath);
    const buffer = isCdxml(filePath) ? cdxmlToCdx(raw.toString("utf8")) : raw;
    const root = parseCdxBuffer(buffer);
    // reagents and ions that Reactio Draw keeps as text ("MeMgBr", the "PF6-" of a salt): its record lists them with
    // their compound; a structure attached to the text (smi) or a known name gives the SMILES
    let rdTexts = [];
    try { rdTexts = textCompounds(readRdFile(filePath, raw)); } catch (_) { /* no record */ }
    const objects = walk(root, []);
    const fragments = new Map(objects.filter((item) => item.tag === OBJ_FRAGMENT).map((item) => [item.objectId, item]));
    const texts = new Map(objects.filter((item) => item.tag === OBJ_TEXT).map((item) => [item.objectId, item]));
    const groups = new Map(objects.filter((item) => item.tag === OBJ_GROUP).map((item) => [item.objectId, item]));
    const steps = objects.filter((item) => item.tag === OBJ_REACTION_STEP);
    steps.forEach((step, stepIndex) => {
      const reaction = { stepNumber: stepIndex + 1, stepObjectId: step.objectId, components: [] };
      for (const [role, propertyTag] of Object.entries(ROLE_PROPERTIES)) {
        let position = 0;
        for (const objectId of objectIdArray(property(step, propertyTag))) {
          const fragment = fragments.get(objectId);
          const text = !fragment && texts.get(objectId);
          if (text) {
            // reagents written as text ("THF, K2CO3"): names known to BChemLookup are indexed by their SMILES
            const value = X.cdxString(property(text, PROP_TEXT));
            for (const item of parseAgentText(value ? value.text : "")) {
              if (!item.smiles) continue;
              reaction.components.push({ role, position: position++, objectId, graph: null, smiles: item.smiles, name: item.name, fromText: true, canonicalSmiles: null, parseWarning: null });
            }
            continue;
          }
          let graph = null;
          let parseWarning = null;
          const group = !fragment && groups.get(objectId);
          if (fragment) [graph, parseWarning] = graphFromFragment(fragment);
          else if (group) [graph, parseWarning] = graphFromGroup(group);
          else parseWarning = "Referenced object is not a molecular fragment";
          const uncertain = graph && graph.unresolved && graph.unresolved.length ? [...new Set(graph.unresolved)] : undefined;
          reaction.components.push({ role, position: position++, objectId, graph, canonicalSmiles: null, parseWarning, ...(uncertain ? { uncertain } : {}) });
        }
      }
      // (multi-step schemes: the record of each step is not tied to a ChemDraw step, so only single-step files)
      if (steps.length === 1) {
        for (const c of rdTexts) {
          const role = c.product ? "product" : "reactant";
          let position = reaction.components.filter((x) => x.role === role).length;
          for (const t of c.texts) {
            const known = t.smiles ? { smiles: t.smiles, name: t.text } : parseAgentText(t.text).find((it) => it.smiles && !it.condition);
            if (!known) continue;
            reaction.components.push({ role, position: position++, objectId: step.objectId, graph: null, smiles: known.smiles, name: known.name || t.text, fromText: true, rdText: true, canonicalSmiles: null, parseWarning: null });
          }
        }
      }
      result.reactions.push(reaction);
    });
  } catch (error) {
    result.error = `${error.name || "Error"}: ${error.message || String(error)}`;
  }
  return result;
}

function loadIndex(indexPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    return parsed && parsed.formatVersion === INDEX_FORMAT_VERSION ? parsed : null;
  } catch (_) {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), "utf8");
  fs.renameSync(temporary, filePath);
}

async function buildIndex({ notesDir, cdxDir, vaultBase, indexPath, chemistry, onProgress }) {
  const noteLinks = resolveNoteLinks(notesDir, vaultBase || notesDir);
  const oldIndex = cachedIndex(indexPath) || loadIndex(indexPath);
  const yieldNow = makeYielder();
  const oldFiles = new Map((oldIndex && oldIndex.files || []).map((file) => [file.cdxPath, file]));
  const { files: cdxFiles, duplicates } = listChemDrawFiles(cdxDir);
  const files = [];

  for (let index = 0; index < cdxFiles.length; index += 1) {
    const filePath = cdxFiles[index];
    const cdxPath = posixRelative(cdxDir, filePath);
    // a note may still link A_141.cdx after the drawing was saved as A_141.cdxml (or back)
    const stem = stemOf(filePath);
    const notePath = noteLinks.get(path.basename(filePath).toLowerCase())
      || noteLinks.get(`${stem}.cdx`) || noteLinks.get(`${stem}.cdxml`) || "";
    const signature = statSignature(filePath);
    const previous = oldFiles.get(cdxPath);
    let entry;
    if (previous && previous.modifiedNs === signature.modifiedNs && previous.sizeBytes === signature.sizeBytes
      && previous.notePath === notePath && previous.chemistryVersion === chemistry.version) {
      entry = previous;
    } else {
      entry = indexOneCdx(filePath, cdxDir, notePath);
      entry.chemistryVersion = chemistry.version;
      for (const reaction of entry.reactions) {
        for (const component of reaction.components) {
          if (!component.graph && component.smiles) {
            component.canonicalSmiles = chemistry.canonicalSmiles(component.smiles);
            component.isomericSmiles = chemistry.isomericSmiles(component.smiles);
          }
          if (component.graph) {
            let molecule = null;
            try {
              molecule = chemistry.moleculeFromGraph(component.graph);
              component.canonicalSmiles = chemistry.canonical(molecule);
              component.isomericSmiles = chemistry.isomeric(molecule);
            } catch (error) {
              const warning = `RDKit: ${error.name || "Error"}: ${error.message || String(error)}`;
              component.parseWarning = component.parseWarning ? `${component.parseWarning}; ${warning}` : warning;
            } finally {
              safeDelete(molecule);
            }
          }
          // pattern fingerprint of the molecule the search builds, for the substructure screen
          if (component.graph || component.smiles) {
            let molecule = null;
            try {
              molecule = moleculeForMatching(chemistry, component);
              const fp = patternFingerprint(chemistry, molecule, component.canonicalSmiles || component.smiles);
              if (fp) component.patternFp = Buffer.from(fp).toString("base64");
            } catch (_) {
              // no fingerprint: the component is always matched in full
            } finally {
              safeDelete(molecule);
            }
          }
        }
      }
    }
    files.push(entry);
    if (onProgress) onProgress({ current: index + 1, total: cdxFiles.length, file: cdxPath });
    await yieldNow();
  }

  const result = {
    formatVersion: INDEX_FORMAT_VERSION,
    chemistryVersion: chemistry.version,
    generatedAt: new Date().toISOString(),
    snapshot: sourceSnapshot(notesDir, cdxDir),
    duplicates,
    files,
  };
  writeJsonAtomic(indexPath, result);
  rememberIndex(indexPath, result);
  return result;
}

async function ensureIndex(options) {
  const snapshot = sourceSnapshot(options.notesDir, options.cdxDir);
  // nothing changed since the index was last read or built in this session: no re-read of the (large) index file
  const cached = cachedIndex(options.indexPath);
  if (cached && cached.snapshot === snapshot && cached.chemistryVersion === options.chemistry.version) {
    return { index: cached, rebuilt: false };
  }
  const current = cached || loadIndex(options.indexPath);
  if (current && !cached) rememberIndex(options.indexPath, current);
  if (current && current.snapshot === snapshot && current.chemistryVersion === options.chemistry.version) {
    return { index: current, rebuilt: false };
  }
  return { index: await buildIndex(options), rebuilt: true };
}

// ---------------------------------------------------------------- in-memory index (RSS_OBSIDIAN_SPEEDUP 1)
// The index of the last vault searched, with the stat of its file: valid while the file is unchanged (a rebuild
// deletes it, another window may rewrite it). Released after 10 minutes without use.
const INDEX_CACHE_MS = 10 * 60 * 1000;
const indexCache = { entry: null, timer: null };

function fileStamp(filePath) {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return `${stat.mtimeNs}:${stat.size}`;
  } catch (_) {
    return null;
  }
}

function touchIndexCache() {
  if (indexCache.timer) timerHost.clearTimeout(indexCache.timer);
  indexCache.timer = timerHost.setTimeout(() => { indexCache.entry = null; indexCache.timer = null; }, INDEX_CACHE_MS);
  if (indexCache.timer && typeof indexCache.timer.unref === "function") indexCache.timer.unref();
}

function rememberIndex(indexPath, index) {
  const stamp = fileStamp(indexPath);
  indexCache.entry = stamp && index ? { indexPath, stamp, index } : null;
  if (indexCache.entry) touchIndexCache();
}

function cachedIndex(indexPath) {
  const entry = indexCache.entry;
  if (!entry || entry.indexPath !== indexPath) return null;
  if (fileStamp(indexPath) !== entry.stamp) { indexCache.entry = null; return null; }
  touchIndexCache();
  return entry.index;
}

function clearIndexCache() {
  indexCache.entry = null;
  if (indexCache.timer) timerHost.clearTimeout(indexCache.timer);
  indexCache.timer = null;
}

// Yields to the interface when `budgetMs` have passed since the last yield (a zero-delay setTimeout costs at least
// 4 ms in Chromium; a MessageChannel message does not). Returns true when it yielded.
function makeYielder(budgetMs = 50) {
  let last = Date.now();
  const tick = typeof MessageChannel === "function"
    ? () => new Promise((resolve) => { const channel = new MessageChannel(); channel.port1.onmessage = () => { channel.port1.close(); resolve(); }; channel.port2.postMessage(0); })
    : () => new Promise((resolve) => timerHost.setTimeout(resolve, 0));
  return async () => {
    if (Date.now() - last < budgetMs) return false;
    await tick();
    last = Date.now();
    return true;
  };
}

function aromatizeAlternatingRings(graph) {
  const atomById = new Map(graph.atoms.map((atom) => [Number(atom.id), atom]));
  const adjacency = new Map(graph.atoms.map((atom) => [Number(atom.id), []]));
  for (const bond of graph.bonds) {
    const begin = Number(bond.begin);
    const end = Number(bond.end);
    if (adjacency.has(begin)) adjacency.get(begin).push([end, bond]);
    if (adjacency.has(end)) adjacency.get(end).push([begin, bond]);
  }

  const aromaticBondIds = new Set();
  const seenCycles = new Set();
  const canonicalCycle = (ids) => {
    const variants = [];
    for (const values of [ids, [...ids].reverse()]) {
      for (let offset = 0; offset < values.length; offset += 1) {
        variants.push([...values.slice(offset), ...values.slice(0, offset)].join("-"));
      }
    }
    return variants.sort()[0];
  };

  const visit = (start, current, atomPath, bondPath) => {
    if (atomPath.length > 6) return;
    for (const [next, bond] of adjacency.get(current) || []) {
      if (next === start && (atomPath.length === 5 || atomPath.length === 6)) {
        const key = canonicalCycle(atomPath);
        if (seenCycles.has(key)) continue;
        seenCycles.add(key);
        const cycleBonds = [...bondPath, bond];
        const orders = cycleBonds.map((item) => Number(item.order_code || 1));
        const atoms = atomPath.map((id) => atomById.get(id));
        const elements = atoms.map((atom) => Number(atom?.atomic_number));
        const supportedElements = elements.every((element) => [6, 7, 8, 15, 16].includes(element));
        const doubleCount = orders.filter((order) => order === 2).length;
        const onlySingleOrDouble = orders.every((order) => order === 1 || order === 2);
        const sixMemberAromatic = atomPath.length === 6 && doubleCount === 3
          && orders.every((order, index) => order !== orders[(index + 1) % orders.length]);
        const hasElectronDonor = atoms.some((atom) => [7, 8, 15, 16].includes(Number(atom?.atomic_number))
          || Number(atom?.charge || 0) !== 0);
        const fiveMemberAromatic = atomPath.length === 5 && doubleCount === 2 && hasElectronDonor;
        if (supportedElements && onlySingleOrDouble && (sixMemberAromatic || fiveMemberAromatic)) {
          cycleBonds.forEach((item) => aromaticBondIds.add(Number(item.id)));
        }
        continue;
      }
      if (atomPath.includes(next) || next < start) continue;
      visit(start, next, [...atomPath, next], [...bondPath, bond]);
    }
  };

  for (const atom of graph.atoms) {
    const id = Number(atom.id);
    visit(id, id, [id], []);
  }
  if (!aromaticBondIds.size) return graph;
  return {
    atoms: graph.atoms,
    bonds: graph.bonds.map((bond) => aromaticBondIds.has(Number(bond.id))
      ? { ...bond, order_code: 0x80 }
      : bond),
  };
}

// Molblock (V3000). With coordinates, wedges become RDKit chirality and drawn double bonds E/Z;
// ChemDraw's y axis points down, so y is negated. options.stereo = false writes a flat, stereo-free graph.
function graphToMolBlock(graph, options = {}) {
  const stereo = options.stereo !== false && graph.atoms.every((atom) => Number.isFinite(atom.x) && Number.isFinite(atom.y));
  const atomIndex = new Map();
  const lines = [
    "Reaction Structure Search",
    `  Obsidian RDKit.js${stereo ? "          2D" : ""}`,
    "",
    "  0  0  0     0  0            999 V3000",
    "M  V30 BEGIN CTAB",
    `M  V30 COUNTS ${graph.atoms.length} ${graph.bonds.length} 0 0 0`,
    "M  V30 BEGIN ATOM",
  ];
  const scale = 1 / 14.4; // ChemDraw's 14.4 pt bond length -> about 1 Å
  graph.atoms.forEach((atom, index) => {
    const atomNumber = index + 1;
    atomIndex.set(Number(atom.id), atomNumber);
    const symbol = ELEMENT_SYMBOLS[Number(atom.atomic_number)];
    if (!symbol) throw new Error(`Unsupported atomic number: ${atom.atomic_number}`);
    const attributes = [];
    if (Number(atom.charge || 0)) attributes.push(`CHG=${Number(atom.charge)}`);
    if (Number(atom.isotope || 0)) attributes.push(`MASS=${Number(atom.isotope)}`);
    // fixed valence (see graphFromFragment); MDL: VAL=-1 means zero
    if (Number.isInteger(atom.valence)) attributes.push(`VAL=${atom.valence === 0 ? -1 : atom.valence}`);
    const xy = stereo ? `${(atom.x * scale).toFixed(4)} ${(-atom.y * scale).toFixed(4)}` : "0 0";
    lines.push(`M  V30 ${atomNumber} ${symbol} ${xy} 0 0${attributes.length ? ` ${attributes.join(" ")}` : ""}`);
  });
  lines.push("M  V30 END ATOM", "M  V30 BEGIN BOND");
  const bondTypes = new Map([[1, 1], [2, 2], [4, 3], [8, 4], [0x80, 4]]);
  graph.bonds.forEach((bond, index) => {
    let begin = atomIndex.get(Number(bond.begin));
    let end = atomIndex.get(Number(bond.end));
    if (!begin || !end) throw new Error(`Bond references missing atom: ${JSON.stringify(bond)}`);
    const order = bondTypes.get(Number(bond.order_code || 1));
    if (!order) throw new Error(`Unsupported CDX bond-order code: ${bond.order_code}`);
    let cfg = 0;
    const display = Number(bond.display || 0);
    if (stereo && order === 1 && display) {
      if ([4, 7, 12].includes(display)) [begin, end] = [end, begin]; // narrow end first
      cfg = { 3: 3, 4: 3, 6: 1, 7: 1, 8: 2, 11: 2, 12: 2 }[display] || 0;
    }
    lines.push(`M  V30 ${index + 1} ${order} ${begin} ${end}${cfg ? ` CFG=${cfg}` : ""}`);
  });
  lines.push("M  V30 END BOND", "M  V30 END CTAB", "M  END", "");
  return lines.join("\n");
}

/**
 * Hydrogens drawn as atoms (ring fusions, "H" labels) become implicit, as RDKit's RemoveHs would do,
 * but on the graph: deuterium/tritium (isotope), charged H, H bonded to H (H2) and H with other than
 * one single bond stay, so H2, D2O and labelled compounds keep their identity.
 */
function withoutPlainHydrogens(graph) {
  const atomById = new Map(graph.atoms.map((atom) => [atom.id, atom]));
  const drop = new Set();
  for (const atom of graph.atoms) {
    if (Number(atom.atomic_number) !== 1 || Number(atom.isotope || 0) || Number(atom.charge || 0)) continue;
    const bonds = graph.bonds.filter((bond) => bond.begin === atom.id || bond.end === atom.id);
    if (bonds.length !== 1 || Number(bonds[0].order_code || 1) !== 1) continue;
    const other = atomById.get(bonds[0].begin === atom.id ? bonds[0].end : bonds[0].begin);
    if (!other || Number(other.atomic_number) === 1) continue;
    drop.add(atom.id);
  }
  if (!drop.size) return graph;
  return {
    atoms: graph.atoms.filter((atom) => !drop.has(atom.id)),
    bonds: graph.bonds.filter((bond) => !drop.has(bond.begin) && !drop.has(bond.end)),
  };
}

function safeDelete(value) {
  if (value && typeof value.delete === "function") value.delete();
}

function stripAtomMaps(smiles) {
  return String(smiles || "").replace(/\[([^\]]*?):\d+\]/g, "[$1]");
}

class RDKitChemistry {
  constructor(rdkit, version = "unknown") {
    this.rdkit = rdkit;
    this.version = `rdkit-js-${version}-aromatic-fallback-v7-noH-stereo-labels-adducts-bchemlookup-${LOOKUP_SOURCE.commit}`;
  }

  moleculeFromGraph(fullGraph) {
    // RDKit reads wedges (also on drawn H atoms) and then removes the plain hydrogens itself, keeping
    // chirality, D/T and H2; only the unsanitized fallback strips hydrogens on the graph first.
    const graph = withoutPlainHydrogens(fullGraph);
    let molecule = null;
    try {
      molecule = this.rdkit.get_mol(graphToMolBlock(fullGraph), JSON.stringify({ sanitize: true, removeHs: true, strictParsing: false }));
    } catch (_) {
      molecule = null;
    }
    if (!molecule || (molecule.is_valid && !molecule.is_valid())) {
      safeDelete(molecule);
      try {
        // Hypervalent reagents such as N-bound PF6 can fail strict valence
        // sanitization. Mark alternating carbon six-rings before the
        // unsanitized fallback so aromatic queries still match them.
        const aromaticFallback = graphToMolBlock(aromatizeAlternatingRings(graph));
        molecule = this.rdkit.get_mol(aromaticFallback, JSON.stringify({ sanitize: false, removeHs: false, strictParsing: false }));
        if (molecule) molecule.__unsanitized = true; // no ring perception: no fingerprint screen for it
      } catch (_) {
        molecule = null;
      }
    }
    if (!molecule || (molecule.is_valid && !molecule.is_valid())) {
      safeDelete(molecule);
      throw new Error("RDKit could not read the CDX molecular graph");
    }
    return molecule;
  }

  moleculeFromSmiles(smiles) {
    const clean = stripAtomMaps(smiles);
    // RDKit's own H removal keeps chirality, D/T and H2 (remove_hs_in_place drops them)
    const molecule = this.rdkit.get_mol(clean, JSON.stringify({ removeHs: true }));
    if (!molecule || (molecule.is_valid && !molecule.is_valid())) {
      safeDelete(molecule);
      throw new Error(`Invalid structure: ${smiles}`);
    }
    return molecule;
  }

  // Comparison key for exact search: canonical SMILES without stereochemistry.
  // CDX graphs carry no wedge information, so stereo-specific keys could never match.
  canonical(molecule) {
    return stripAtomMaps(molecule.get_smiles(JSON.stringify({ doIsomericSmiles: false })));
  }

  // Canonical SMILES with stereochemistry (wedges, E/Z from the drawing) and isotopes.
  isomeric(molecule) {
    return stripAtomMaps(molecule.get_smiles(JSON.stringify({ doIsomericSmiles: true })));
  }

  isomericFromGraph(graph) {
    const molecule = this.moleculeFromGraph(graph);
    try {
      return this.isomeric(molecule);
    } finally {
      safeDelete(molecule);
    }
  }

  canonicalFromGraph(graph) {
    const molecule = this.moleculeFromGraph(graph);
    try {
      return this.canonical(molecule);
    } finally {
      safeDelete(molecule);
    }
  }

  // For the ORD export: canonical SMILES (no stereo, implicit H) only if RDKit can sanitize the
  // structure; null otherwise (the search index then uses its unsanitized fallback, ORD cannot).
  sanitizedSmilesFromGraph(graph, options = {}) {
    let molecule = null;
    try {
      molecule = this.rdkit.get_mol(graphToMolBlock(graph), JSON.stringify({ sanitize: true, removeHs: true, strictParsing: false }));
      if (!molecule || (molecule.is_valid && !molecule.is_valid())) return null;
      return options.isomeric ? this.isomeric(molecule) : this.canonical(molecule);
    } catch (_) {
      return null;
    } finally {
      safeDelete(molecule);
    }
  }

  // Element counts (with H) and total charge of a SMILES, to match it to a reagent-table formula: { counts, charge } or null
  formulaOfSmiles(smiles) {
    let molecule = null;
    try {
      molecule = this.rdkit.get_mol(smiles);
      if (!molecule || (molecule.is_valid && !molecule.is_valid())) return null;
      const json = JSON.parse(molecule.get_json()).molecules[0];
      const def = Object.assign({ z: 6, impHs: 0, chg: 0 }, (JSON.parse(molecule.get_json()).defaults || {}).atom || {});
      const counts = {}; let charge = 0;
      for (const a of json.atoms || []) {
        const z = a.z === undefined ? def.z : a.z; const h = a.impHs === undefined ? def.impHs : a.impHs;
        const sym = ELEMENT_SYMBOLS[z]; if (!sym || z === 0) return null;
        counts[sym] = (counts[sym] || 0) + 1;
        if (h) counts.H = (counts.H || 0) + h;
        charge += a.chg === undefined ? def.chg : a.chg;
      }
      return { counts, charge };
    } catch (_) {
      return null;
    } finally {
      safeDelete(molecule);
    }
  }

  // Atomic numbers of the atoms of a SMILES (for the catalyst rule of the ORD roles)
  atomicNumbersOfSmiles(smiles) {
    let molecule = null;
    try {
      molecule = this.rdkit.get_mol(smiles);
      return (JSON.parse(molecule.get_json()).molecules[0].atoms || []).map((atom) => (atom.z === undefined ? 6 : atom.z));
    } catch (_) {
      return [];
    } finally {
      safeDelete(molecule);
    }
  }

  // Mirror image: every @ <-> @@ (double-bond geometry is unchanged by reflection)
  mirrorSmiles(isomericSmiles) {
    const swapped = String(isomericSmiles || "").replace(/@@|@/g, (m) => (m === "@@" ? "@" : "@@"));
    return this.isomericSmiles(swapped);
  }

  isomericSmiles(smiles) {
    let molecule = null;
    try {
      molecule = this.moleculeFromSmiles(smiles);
      return this.isomeric(molecule);
    } catch (_) {
      return null;
    } finally {
      safeDelete(molecule);
    }
  }

  canonicalSmiles(smiles) {
    let molecule = null;
    try {
      molecule = this.moleculeFromSmiles(smiles);
      return this.canonical(molecule);
    } catch (_) {
      return null;
    } finally {
      safeDelete(molecule);
    }
  }

  // True if the graph (atoms in `drop` removed) is a substructure of one of the SMILES.
  skeletonFoundIn(graph, drop, productSmiles, minAtoms = 3) {
    const keep = graph.atoms.filter((a) => !drop.has(a.atomic_number));
    if (keep.length < minAtoms) return false;
    const ids = new Set(keep.map((a) => a.id));
    const sub = { atoms: keep, bonds: graph.bonds.filter((b) => ids.has(b.begin) && ids.has(b.end)) };
    let query = null;
    try {
      query = this.rdkit.get_mol(graphToMolBlock(sub, { stereo: false }), JSON.stringify({ sanitize: true, removeHs: false, strictParsing: false }));
      if (!query || (query.is_valid && !query.is_valid())) return false;
      for (const smiles of productSmiles) {
        let target = null;
        try {
          target = this.rdkit.get_mol(smiles);
          if (target && this.substructureMatch(target, query).length) return true;
        } finally {
          safeDelete(target);
        }
      }
      return false;
    } catch (_) {
      return false;
    } finally {
      safeDelete(query);
    }
  }

  atomCount(molecule) {
    return Number(molecule.get_num_atoms());
  }

  heavyAtomCount(molecule) {
    try {
      const description = JSON.parse(molecule.get_descriptors());
      if (Number.isFinite(description.NumHeavyAtoms)) return Number(description.NumHeavyAtoms);
    } catch (_) {
      // Atom count still gives a stable ordering when descriptors are unavailable.
    }
    return this.atomCount(molecule);
  }

  // RDKit.js (minimal build) has no chirality-aware substructure matching: stereo counts only in exact mode
  substructureMatch(target, query) {
    const raw = target.get_substruct_match(query, JSON.stringify({ useChirality: false }));
    if (!raw) return [];
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed)) return parsed.map(Number);
    if (parsed && Array.isArray(parsed.atoms)) return parsed.atoms.map(Number);
    return [];
  }

  svg(molecule, atoms = []) {
    try {
      if (typeof molecule.set_new_coords === "function") molecule.set_new_coords(true);
    } catch (_) {
      // Existing coordinates are sufficient if coordinate generation fails.
    }
    const details = { width: 360, height: 210, atoms: atoms.map(Number), bonds: [], clearBackground: true };
    return molecule.get_svg_with_highlights(JSON.stringify(details));
  }
}

function parseReactionSmiles(chemistry, query) {
  const parts = String(query || "").trim().split(">");
  if (parts.length !== 3) throw new Error("Draw a reaction with one arrow");
  const created = [];
  const parseSide = (value) => value.split(".").map((item) => item.trim()).filter(Boolean).map((smiles) => {
    const molecule = chemistry.moleculeFromSmiles(smiles);
    created.push(molecule);
    return molecule;
  });
  let reactants;
  let products;
  try {
    reactants = parseSide(parts[0]);
    products = parseSide(parts[2]);
  } catch (error) {
    created.forEach(safeDelete);
    throw error;
  }
  if (!reactants.length && !products.length) {
    reactants.forEach(safeDelete);
    products.forEach(safeDelete);
    throw new Error("Draw at least one reactant or product");
  }
  return { reactants, products };
}

// options.stereo (exact mode only): "absolute" = same canonical SMILES with stereochemistry and isotopes;
// "relative" = the same or its mirror image (racemates, relative configuration); otherwise constitution only
const stereoMode = (options, mode) => (mode === "exact" && ["absolute", "relative"].includes(options.stereo) ? options.stereo : null);

// (kept for other callers; the search uses assignQueries) Relative mode: all query molecules as drawn, or all of them
// mirrored together — never one molecule mirrored on its own
function matchQueryComponents(chemistry, queries, targets, mode, options = {}) {
  const stereo = stereoMode(options, mode);
  if (stereo === "relative" && !options.variant) {
    return matchQueryComponents(chemistry, queries, targets, mode, Object.assign({}, options, { variant: "drawn" }))
      || matchQueryComponents(chemistry, queries, targets, mode, Object.assign({}, options, { variant: "mirror" }));
  }
  const key = (molecule) => (stereo ? chemistry.isomeric(molecule) : chemistry.canonical(molecule));
  const accepts = (querySmiles) => {
    if (stereo === "relative" && options.variant === "mirror") return new Set([chemistry.mirrorSmiles(querySmiles) || querySmiles]);
    return new Set([querySmiles]);
  };
  const queryOrder = Array.from(queries.keys()).sort((left, right) => chemistry.heavyAtomCount(queries[right]) - chemistry.heavyAtomCount(queries[left]));
  const candidates = new Map();
  for (const queryIndex of queryOrder) {
    const query = queries[queryIndex];
    const querySmiles = accepts(key(query));
    const matches = [];
    targets.forEach((target, targetIndex) => {
      const atomMatch = mode === "exact"
        ? (querySmiles.has(key(target)) ? Array.from({ length: chemistry.atomCount(target) }, (_, index) => index) : [])
        : chemistry.substructureMatch(target, query);
      if (atomMatch.length) matches.push([targetIndex, atomMatch]);
    });
    candidates.set(queryIndex, matches);
  }
  const assignment = new Map();
  const assign = (position, used) => {
    if (position === queryOrder.length) return true;
    const queryIndex = queryOrder[position];
    for (const [targetIndex, atomMatch] of candidates.get(queryIndex)) {
      if (used.has(targetIndex)) continue;
      assignment.set(queryIndex, [targetIndex, atomMatch]);
      const nextUsed = new Set(used);
      nextUsed.add(targetIndex);
      if (assign(position + 1, nextUsed)) return true;
    }
    assignment.delete(queryIndex);
    return false;
  };
  return assign(0, new Set()) ? assignment : null;
}

// ------------------------------------------------------------------------------------------------ search
// Speed (RSS_SPEEDUP_REQUIREMENTS): exact search compares the canonical / isomeric SMILES stored in the index (no
// molecule is built); substructure search skips components whose stored pattern fingerprint cannot contain the
// query and builds the others from their stored SMILES; pictures are drawn only when a hit is shown (hit.svg is
// computed on first access).

const fpCache = new WeakMap(); // component -> Uint8Array (decoded from the index once per session)

function fingerprintOf(component) {
  if (!component || !component.patternFp) return null;
  let fp = fpCache.get(component);
  if (!fp) {
    fp = Uint8Array.from(Buffer.from(component.patternFp, "base64"));
    fpCache.set(component, fp);
  }
  return fp;
}

// true if every bit of the query fingerprint is set in the target (a necessary condition for a substructure match)
function fingerprintMayContain(target, query) {
  if (!target || !query || target.length !== query.length) return true;
  for (let i = 0; i < query.length; i += 1) if ((target[i] & query[i]) !== query[i]) return false;
  return true;
}

// Pattern fingerprint of a molecule for the screen, or null when the screen must not be used: dummy atoms (labels
// not interpreted, "*") may match any atom, and an unsanitized molecule has no ring and aromaticity information.
function patternFingerprint(chemistry, molecule, smiles) {
  if (!molecule || molecule.__unsanitized || /\*/.test(String(smiles || ""))) return null;
  try {
    if (typeof molecule.get_pattern_fp_as_uint8array !== "function") return null;
    return molecule.get_pattern_fp_as_uint8array();
  } catch (_) {
    return null;
  }
}

// Molecule of an index component for matching: from its stored SMILES (faster than the graph), else the graph
function moleculeForMatching(chemistry, component) {
  const smiles = component.isomericSmiles || component.canonicalSmiles;
  if (smiles) {
    try {
      return chemistry.moleculeFromSmiles(smiles);
    } catch (_) {
      // the unsanitized fallback of the graph (e.g. N-bound PF6) cannot be read back from its SMILES
    }
  }
  if (component.graph) return chemistry.moleculeFromGraph(component.graph);
  return chemistry.moleculeFromSmiles(component.smiles);
}

// Molecule of an index component for drawing: the graph read from the file, as before
function moleculeForDrawing(chemistry, component) {
  return component.graph ? chemistry.moleculeFromGraph(component.graph) : moleculeForMatching(chemistry, component);
}

// hit.svg is drawn on first access (only for the hits that are shown) and kept
function lazySvg(target, draw) {
  let value;
  let done = false;
  Object.defineProperty(target, "svg", {
    configurable: true,
    enumerable: false,
    get() {
      if (!done) {
        done = true;
        try {
          value = draw();
        } catch (_) {
          value = "";
        }
      }
      return value;
    },
  });
  return target;
}

// Picture of a component with the atoms of the query molecule (SMILES) highlighted
function drawComponent(chemistry, component, querySmiles, mode) {
  let target = null;
  let queryMolecule = null;
  try {
    target = moleculeForDrawing(chemistry, component);
    let atoms = [];
    if (querySmiles) {
      try {
        queryMolecule = chemistry.moleculeFromSmiles(querySmiles);
        atoms = chemistry.substructureMatch(target, queryMolecule);
      } catch (_) {
        atoms = [];
      }
    }
    if (mode === "exact" && !atoms.length) atoms = Array.from({ length: chemistry.atomCount(target) }, (_, position) => position);
    return chemistry.svg(target, atoms);
  } finally {
    safeDelete(queryMolecule);
    safeDelete(target);
  }
}

// Search progress and cancel: options.onProgress({ done, total }) now and then; options.signal.cancelled (or an
// AbortSignal's .aborted) stops the search with an error "Search cancelled".
function progressOf(options, total) {
  const signal = options.signal || null;
  const yieldNow = makeYielder();
  let done = 0;
  return {
    async step(count = 1) {
      done += count;
      // the interface gets a turn about every 50 ms (Cancel is pressed there); progress is shown then and at the end
      const yielded = await yieldNow();
      if (options.onProgress && (yielded || done === total)) options.onProgress({ done, total });
      if (signal && (signal.cancelled || signal.aborted)) throw new Error("Search cancelled");
    },
  };
}

function countComponents(index, accept) {
  let total = 0;
  for (const file of index.files || []) for (const reaction of file.reactions || []) for (const component of reaction.components || []) if (accept(component)) total += 1;
  return total;
}

// A query molecule: its molecule, its exact-search keys and its pattern fingerprint
function queryInfo(chemistry, smiles, mode, stereo) {
  const molecule = chemistry.moleculeFromSmiles(smiles);
  const key = stereo ? chemistry.isomeric(molecule) : chemistry.canonical(molecule);
  const mirror = stereo === "relative" ? (chemistry.mirrorSmiles(key) || key) : key;
  return {
    smiles,
    molecule,
    // a single molecule in relative mode: as drawn or its mirror image
    keys: new Set([key, mirror]),
    drawnKeys: new Set([key]),
    mirrorKeys: new Set([mirror]),
    fp: mode === "exact" ? null : patternFingerprint(chemistry, molecule, smiles),
    heavy: chemistry.heavyAtomCount(molecule),
  };
}

// Stored exact-search key of a component (canonical without stereo, isomeric with), computed if missing
function componentKey(chemistry, component, stereo, cache) {
  const stored = stereo ? component.isomericSmiles : component.canonicalSmiles;
  if (stored) return stored;
  if (cache.has(component)) return cache.get(component);
  let key = null;
  let molecule = null;
  try {
    molecule = moleculeForMatching(chemistry, component);
    key = stereo ? chemistry.isomeric(molecule) : chemistry.canonical(molecule);
  } catch (_) {
    key = null;
  } finally {
    safeDelete(molecule);
  }
  cache.set(component, key);
  return key;
}

async function searchStructure(index, chemistry, query, role = "any", mode = "substructure", options = {}) {
  const stereo = stereoMode(options, mode);
  const keyCache = new Map();
  const whole = queryInfo(chemistry, query, mode, stereo);
  const hits = [];
  const accept = (component) => (component.graph || component.smiles) && (role === "any" || component.role === role);
  const progress = progressOf(options, countComponents(index, accept));
  try {
    for (const file of index.files || []) {
      for (const reaction of file.reactions || []) {
        for (const component of reaction.components || []) {
          if (!accept(component)) continue;
          await progress.step();
          // a structure with labels that could not be read is never an exact hit
          if (mode === "exact" && component.uncertain) continue;
          let matched = false;
          if (mode === "exact") {
            const key = componentKey(chemistry, component, stereo, keyCache);
            matched = Boolean(key) && whole.keys.has(key);
          } else if (fingerprintMayContain(fingerprintOf(component), whole.fp)) {
            let target = null;
            try {
              target = moleculeForMatching(chemistry, component);
              matched = chemistry.substructureMatch(target, whole.molecule).length > 0;
            } catch (_) {
              // A malformed reagent must not prevent searching the rest of the index.
            } finally {
              safeDelete(target);
            }
          }
          if (!matched) continue;
          const smiles = component.isomericSmiles || component.canonicalSmiles || component.smiles || "";
          hits.push(lazySvg({ cdx: file.cdxPath, note: file.notePath || "", step: reaction.stepNumber, role: component.role, smiles, name: component.name || undefined, uncertain: component.uncertain },
            () => drawComponent(chemistry, component, query, mode)));
        }
      }
    }
    // a query of several molecules (a salt drawn as cation + anion): each of them must be a component of the same
    // step (with the role asked for), as in a reaction query; steps already found above are not repeated
    const parts = String(query || "").split(".").map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1) {
      const seen = new Set(hits.map((h) => `${h.cdx}\u0000${h.step}`));
      const queries = [];
      try {
        for (const smiles of parts) queries.push(queryInfo(chemistry, smiles, mode, stereo));
        for (const file of index.files || []) {
          for (const reaction of file.reactions || []) {
            if (seen.has(`${file.cdxPath}\u0000${reaction.stepNumber}`)) continue;
            const sides = role === "any" ? [...new Set((reaction.components || []).map((c) => c.role))] : [role];
            for (const side of sides) {
              const components = sideComponents(reaction, side);
              const variants = stereo === "relative" ? ["drawn", "mirror"] : [null];
              let assignment = null;
              for (const variant of variants) { assignment = assignQueries(chemistry, queries, components, mode, stereo, keyCache, variant); if (assignment) break; }
              if (!assignment) continue;
              const used = assignment.map(({ target }) => components[target]);
              if (mode === "exact" && used.some((c) => c.uncertain)) continue;
              const smiles = used.map((c) => c.isomericSmiles || c.canonicalSmiles || c.smiles).join(".");
              hits.push(lazySvg({ cdx: file.cdxPath, note: file.notePath || "", step: reaction.stepNumber, role: side, smiles }, () => {
                let combined = null;
                try {
                  combined = chemistry.moleculeFromSmiles(smiles);
                  return chemistry.svg(combined, []);
                } finally {
                  safeDelete(combined);
                }
              }));
              break;
            }
          }
        }
      } finally {
        queries.forEach((q) => safeDelete(q.molecule));
      }
    }
  } finally {
    safeDelete(whole.molecule);
  }
  return hits;
}

// Components of one side of a step that can be searched (drawn structures, and reagents written as text with a known
// name), in drawing order
function sideComponents(reaction, role) {
  return (reaction.components || []).filter((item) => item.role === role && (item.graph || item.smiles)).sort((a, b) => a.position - b.position);
}

// Assigns every query molecule to a different component (exact: same stored key; substructure: fingerprint screen,
// then a substructure match on molecules built only when needed). -> [{ query, target }] in query order, or null.
// variant (relative mode, several query molecules): "drawn" = every molecule as drawn, "mirror" = every molecule
// mirrored together (the whole query's mirror image); a molecule is never mirrored on its own
function assignQueries(chemistry, queries, components, mode, stereo, keyCache, variant = null) {
  if (queries.length > components.length) return null;
  const molecules = new Map();
  const moleculeOf = (index) => {
    if (!molecules.has(index)) {
      let molecule = null;
      try { molecule = moleculeForMatching(chemistry, components[index]); } catch (_) { molecule = null; }
      molecules.set(index, molecule);
    }
    return molecules.get(index);
  };
  try {
    const order = Array.from(queries.keys()).sort((left, right) => queries[right].heavy - queries[left].heavy);
    const candidates = new Map();
    for (const q of order) {
      const query = queries[q];
      const list = [];
      components.forEach((component, t) => {
        if (mode === "exact") {
          const key = componentKey(chemistry, component, stereo, keyCache);
          const keys = variant === "mirror" ? query.mirrorKeys : variant === "drawn" ? query.drawnKeys : query.keys;
          if (key && keys.has(key)) list.push(t);
        } else if (fingerprintMayContain(fingerprintOf(component), query.fp)) {
          const molecule = moleculeOf(t);
          if (molecule && chemistry.substructureMatch(molecule, query.molecule).length) list.push(t);
        }
      });
      if (!list.length) return null; // this query molecule is in no component: the step is no hit
      candidates.set(q, list);
    }
    const chosen = new Map();
    const assign = (position, used) => {
      if (position === order.length) return true;
      const q = order[position];
      for (const t of candidates.get(q)) {
        if (used.has(t)) continue;
        chosen.set(q, t);
        used.add(t);
        if (assign(position + 1, used)) return true;
        used.delete(t);
      }
      chosen.delete(q);
      return false;
    };
    if (!assign(0, new Set())) return null;
    return Array.from(queries.keys()).map((q) => ({ query: q, target: chosen.get(q) }));
  } finally {
    for (const molecule of molecules.values()) safeDelete(molecule);
  }
}

async function searchReactions(index, chemistry, query, mode = "substructure", options = {}) {
  const parts = String(query || "").trim().split(">");
  if (parts.length !== 3) throw new Error("Draw a reaction with one arrow");
  const stereo = stereoMode(options, mode);
  const keyCache = new Map();
  const sideQueries = (value) => value.split(".").map((item) => item.trim()).filter(Boolean);
  const reactantSmiles = sideQueries(parts[0]);
  const productSmiles = sideQueries(parts[2]);
  if (!reactantSmiles.length && !productSmiles.length) throw new Error("Draw at least one reactant or product");
  const reactantQueries = [];
  const productQueries = [];
  const hits = [];
  let reactionCount = 0;
  for (const file of index.files || []) reactionCount += (file.reactions || []).length;
  const progress = progressOf(options, reactionCount);
  try {
    for (const smiles of reactantSmiles) reactantQueries.push(queryInfo(chemistry, smiles, mode, stereo));
    for (const smiles of productSmiles) productQueries.push(queryInfo(chemistry, smiles, mode, stereo));
    for (const file of index.files || []) {
      for (const reaction of file.reactions || []) {
        await progress.step();
        const reactants = sideComponents(reaction, "reactant");
        const products = sideComponents(reaction, "product");
        // the cheaper side first: products usually have one component. Relative mode: the whole reaction as drawn, or
        // the whole reaction mirrored (both sides together)
        let productMatch = null;
        let reactantMatch = null;
        for (const variant of stereo === "relative" ? ["drawn", "mirror"] : [null]) {
          productMatch = assignQueries(chemistry, productQueries, products, mode, stereo, keyCache, variant);
          reactantMatch = productMatch && assignQueries(chemistry, reactantQueries, reactants, mode, stereo, keyCache, variant);
          if (productMatch && reactantMatch) break;
        }
        if (!productMatch || !reactantMatch) continue;
        const matchedSide = (components, assignment, queries) => assignment.map(({ query: q, target }) => {
          const component = components[target];
          return lazySvg({ smiles: component.isomericSmiles || component.canonicalSmiles || component.smiles || "", uncertain: component.uncertain },
            () => drawComponent(chemistry, component, queries[q].smiles, mode));
        });
        hits.push({
          cdx: file.cdxPath,
          note: file.notePath || "",
          step: reaction.stepNumber,
          reactants: matchedSide(reactants, reactantMatch, reactantQueries),
          products: matchedSide(products, productMatch, productQueries),
        });
      }
    }
  } finally {
    reactantQueries.forEach((q) => safeDelete(q.molecule));
    productQueries.forEach((q) => safeDelete(q.molecule));
  }
  return hits;
}

module.exports = {
  CdxParseError,
  INDEX_FORMAT_VERSION,
  RDKitChemistry,
  aromatizeAlternatingRings,
  buildIndex,
  clearIndexCache,
  ensureIndex,
  graphFromFragment,
  graphToMolBlock,
  indexOneCdx,
  listChemDrawFiles,
  loadIndex,
  matchQueryComponents,
  parseCdxBuffer,
  parseReactionSmiles,
  resolveNoteLinks,
  searchReactions,
  searchStructure,
  sourceSnapshot,
  stripAtomMaps,
  ELEMENT_SYMBOLS,
};
