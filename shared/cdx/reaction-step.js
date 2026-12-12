'use strict';
// Reaction steps of a ChemDraw document: which objects are products and which are the other
// components (everything left of, above or below the arrow). Works on the tree from cdx-reader.

const X = require('./cdx-reader.js');

const OBJ = { Group: 0x8002, Fragment: 0x8003, Node: 0x8004, Text: 0x8006, ReactionStep: 0x800e };
const STEP = { reactants: 0xc01, products: 0xc02, plusses: 0xc03, arrows: 0xc04, above: 0xc05, below: 0xc06 };

/** UINT32 object-id array */
function idList(b) {
  const out = [];
  if (!b) return out;
  for (let i = 0; i + 4 <= b.length; i += 4) out.push(b.readUInt32LE(i));
  return out;
}

const docOf = (input) => (Buffer.isBuffer(input) ? X.parse(input) : input);

/** Map id -> object for the whole document */
function objectIndex(doc) {
  const map = new Map();
  for (const o of X.walk(doc)) if (o.id != null && !map.has(o.id)) map.set(o.id, o);
  return map;
}

/** [{ id, reactants, products, plusses, arrows, above, below }] (arrays of object ids), in file order */
function reactionSteps(input) {
  const doc = docOf(input);
  const steps = [];
  for (const o of X.walk(doc)) {
    if (o.type !== OBJ.ReactionStep) continue;
    const step = { id: o.id };
    for (const [key, tag] of Object.entries(STEP)) step[key] = idList(o.props[tag]);
    steps.push(step);
  }
  return steps;
}

/**
 * The id of the only product of the document: all reaction steps together must list exactly
 * one product and it must be a structure (fragment or group). Otherwise null.
 */
function singleProductId(input) {
  const doc = docOf(input);
  const ids = new Set();
  for (const step of reactionSteps(doc)) for (const id of step.products) ids.add(id);
  if (ids.size !== 1) return null;
  const id = [...ids][0];
  const target = objectIndex(doc).get(id);
  return target && (target.type === OBJ.Fragment || target.type === OBJ.Group) ? id : null;
}

/** Centre x of an object (bounding box, else position, else the mean of its atoms) */
function centreX(o) {
  const bb = X.rect(o.props[0x204]);
  if (bb) return (bb.left + bb.right) / 2;
  const p = X.point(o.props[0x200]);
  if (p) return p.x;
  const xs = [...X.walk(o)].filter((n) => n.type === OBJ.Node).map((n) => X.point(n.props[0x200])).filter(Boolean).map((q) => q.x);
  return xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : 0;
}

/**
 * The components of one step: { products: [item], others: [item] }, each list ordered left to
 * right. item = { id, object, kind: 'structure' | 'text', from: 'reactants' | 'above' | 'below' | 'products', text? }.
 * Roles are not taken from the position: everything that is not a product is in `others`.
 */
function stepComponents(input, step) {
  const doc = docOf(input);
  const index = objectIndex(doc);
  const item = (id, from) => {
    const object = index.get(id);
    if (!object) return null;
    if (object.type === OBJ.Fragment || object.type === OBJ.Group) return { id, object, kind: 'structure', from, x: centreX(object) };
    if (object.type === OBJ.Text) {
      const s = X.cdxString(object.props[0x700]);
      return { id, object, kind: 'text', from, x: centreX(object), text: s ? s.text.replace(/\r/g, '\n').trim() : '' };
    }
    return null;
  };
  const list = (ids, from) => ids.map((id) => item(id, from)).filter(Boolean);
  const byX = (a, b) => a.x - b.x;
  return {
    products: list(step.products, 'products').sort(byX),
    others: [...list(step.reactants, 'reactants'), ...list(step.above, 'above'), ...list(step.below, 'below')].sort(byX),
  };
}

module.exports = { OBJ, STEP, idList, objectIndex, reactionSteps, singleProductId, stepComponents, centreX };
