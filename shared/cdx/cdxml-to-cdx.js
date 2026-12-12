'use strict';
// CDXML (ChemDraw XML) -> binary CDX. Writes the same object tree and property
// encodings that ChemDraw stores in .cdx files, so the existing CDX readers can
// be used unchanged. Only the objects and properties needed for drawing and
// structure search are converted; everything else is skipped.

const { Buffer } = require('buffer');

const OBJECTS = {
  CDXML: 0x8000, page: 0x8001, group: 0x8002, fragment: 0x8003, n: 0x8004, b: 0x8005, t: 0x8006,
  graphic: 0x8007, scheme: 0x800d, step: 0x800e, objecttag: 0x8011, arrow: 0x8021,
  stoichiometrygrid: 0x8022, sgcomponent: 0x8023, sgdatum: 0x8024,
  ColoredMolecularArea: 0x8032,
};

const JUSTIFICATION = { Right: -1, Left: 0, Center: 1, Full: 2, Above: 3, Below: 4, Auto: 5, Best: 6 };
const LABEL_ALIGNMENT = { Auto: 0, Left: 1, Center: 2, Right: 3, Above: 4, Below: 5, Best: 6 };
const NODE_TYPE = {
  Unspecified: 0, Element: 1, ElementList: 2, ElementListNickname: 3, Nickname: 4, Fragment: 5, Formula: 6,
  GenericNickname: 7, AnonymousAlternativeGroup: 8, NamedAlternativeGroup: 9, MultiAttachment: 10,
  VariableAttachment: 11, ExternalConnectionPoint: 12, LinkNode: 13,
};
const BOND_ORDER = { 1: 1, 2: 2, 3: 4, 4: 8, 5: 0x10, 6: 0x20, 0.5: 0x40, 1.5: 0x80, 2.5: 0x100, 3.5: 0x200, dative: 0x1000, ionic: 0x2000, hydrogen: 0x4000, threecenter: 0x8000 };
const BOND_DISPLAY = {
  Solid: 0, Dash: 1, Hash: 2, WedgedHashBegin: 3, WedgedHashEnd: 4, Bold: 5, WedgeBegin: 6, WedgeEnd: 7,
  Wavy: 8, HollowWedgeBegin: 9, HollowWedgeEnd: 10, WavyWedgeBegin: 11, WavyWedgeEnd: 12, Dot: 13, DashDot: 14,
};
// CIP labels ChemDraw stores (CDXML AS / BS) and enhanced stereochemistry (abs / or / and)
const CIP_ATOM = { U: 0, N: 1, R: 2, S: 3, r: 4, s: 5, u: 6 };
const CIP_BOND = { U: 0, N: 1, E: 2, Z: 3 };
const ENHANCED_STEREO = { Unspecified: 0, None: 1, Absolute: 2, Or: 3, And: 4 };
const DOUBLE_POSITION = { Center: 0x100, Right: 0x101, Left: 0x102 };
const GRAPHIC_TYPE = { Undefined: 0, Line: 1, Arc: 2, Rectangle: 3, Oval: 4, Orbital: 5, Bracket: 6, Symbol: 7 };
const SYMBOL_TYPE = {
  LonePair: 0, Electron: 1, RadicalCation: 2, RadicalAnion: 3, CirclePlus: 4, CircleMinus: 5, Dagger: 6,
  DoubleDagger: 7, Plus: 8, Minus: 9, Racemic: 10, Absolute: 11, Relative: 12,
};

// ------------------------------------------------------------- XML reader ---
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const attrs = {};
      const ar = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g; let a;
      while ((a = ar.exec(m[4] || ''))) attrs[a[1]] = decodeEntities(a[3] !== undefined ? a[3] : a[4]);
      const el = { name: m[3], attrs, children: [], text: '' };
      top.children.push(el);
      if (!m[5]) stack.push(el);
    } else if (m[6]) top.text += decodeEntities(m[6]);
  }
  return root;
}

// ------------------------------------------------------------- encoders ---
const C = 65536;
const nums = (s) => String(s || '').trim().split(/[\s,]+/).filter(Boolean).map(Number);
function i8(v) { const b = Buffer.alloc(1); b.writeInt8(Math.max(-128, Math.min(127, v | 0))); return b; }
function i16(v) { const b = Buffer.alloc(2); b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v)))); return b; }
function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; }
function i32(v) { const b = Buffer.alloc(4); b.writeInt32LE(Math.round(v)); return b; }
const coord = (v) => i32(Number(v) * C);
function point(s) { const [x, y] = nums(s); return Buffer.concat([i32(y * C), i32(x * C)]); }   // CDX order: y, x
function point3(s) { const [x, y, z = 0] = nums(s); return Buffer.concat([i32(x * C), i32(y * C), i32(z * C)]); }
function rect(s) { const [l, t, r, b] = nums(s); return Buffer.concat([i32(t * C), i32(l * C), i32(b * C), i32(r * C)]); }
function u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(Math.max(0, Math.min(65535, v | 0))); return b; }
function f64(v) { const b = Buffer.alloc(8); b.writeDoubleLE(Number(v) || 0); return b; }
function ids(s) { return Buffer.concat(nums(s).map((v) => u32(v))); }
const yes = (v) => /^(yes|true|1)$/i.test(String(v));
const enumOf = (table, v, enc) => (v in table ? enc(table[v]) : null);

const UNI_SUB = '₀₁₂₃₄₅₆₇₈₉₊₋';
const UNI_SUP = '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻';
const PLAIN_SCRIPT = '0123456789+-';
const UNI_DASH = '−‐‑‒–—';

// Styled text: <t><s font size color face>text</s>...</t> -> CDXString
function cdxString(t) {
  const runs = []; let text = '';
  const spans = t.children.filter((c) => c.name === 's');
  if (!spans.length && t.text) spans.push({ attrs: {}, text: t.text, children: [] });
  for (const s of spans) {
    const chunk = (s.text || '').replace(/\r?\n/g, '\r');
    const base = { font: Number(s.attrs.font || 0), face: Number(s.attrs.face || 0),
      size: Math.round(Number(s.attrs.size || 10) * 20), color: Number(s.attrs.color ?? 0) };
    // CDX text is 8-bit (the font's charset). Unicode subscript/superscript digits (N₂, written by some editors) become
    // digits in a subscript/superscript run, as ChemDraw writes them; a few dashes become "-"; anything else beyond
    // Latin-1 becomes "?". Latin-1 text (all ChemDraw files) is unchanged.
    let cur = null;
    for (const ch of chunk) {
      let c = ch; let face = base.face;
      const code = ch.codePointAt(0);
      if (code > 0xff) {
        const sub = UNI_SUB.indexOf(ch); const sup = UNI_SUP.indexOf(ch);
        if (sub >= 0) { c = PLAIN_SCRIPT[sub]; face = (face & ~0x60) | 0x20; }
        else if (sup >= 0) { c = PLAIN_SCRIPT[sup]; face = (face & ~0x60) | 0x40; }
        else c = UNI_DASH.includes(ch) ? '-' : '?';
      }
      if (!cur || cur.face !== face) { cur = { start: text.length, ...base, face }; runs.push(cur); }
      text += c;
    }
    if (!chunk.length) runs.push({ start: text.length, ...base });
  }
  const head = Buffer.alloc(2 + runs.length * 10);
  head.writeUInt16LE(runs.length, 0);
  runs.forEach((r, i) => {
    const o = 2 + i * 10;
    head.writeUInt16LE(r.start, o); head.writeUInt16LE(r.font, o + 2); head.writeUInt16LE(r.face, o + 4);
    head.writeUInt16LE(r.size, o + 6); head.writeUInt16LE(r.color, o + 8);
  });
  return Buffer.concat([head, Buffer.from(text, 'latin1')]);
}

function colorTable(el) {
  const colors = el.children.filter((c) => c.name === 'color');
  const b = Buffer.alloc(2 + colors.length * 6);
  b.writeUInt16LE(colors.length, 0);
  colors.forEach((c, i) => ['r', 'g', 'b'].forEach((k, j) => b.writeUInt16LE(Math.round(Math.max(0, Math.min(1, Number(c.attrs[k] || 0))) * 65535), 2 + i * 6 + j * 2)));
  return b;
}

function fontTable(el) {
  const parts = [Buffer.from([0, 0]), Buffer.alloc(2)];
  const fonts = el.children.filter((c) => c.name === 'font');
  parts[1].writeUInt16LE(fonts.length, 0);
  for (const f of fonts) {
    const name = Buffer.from(f.attrs.name || '', 'latin1');
    const h = Buffer.alloc(6);
    h.writeUInt16LE(Number(f.attrs.id || 0), 0); h.writeUInt16LE(0, 2); h.writeUInt16LE(name.length, 4);
    parts.push(h, name);
  }
  return Buffer.concat(parts);
}

// attribute name -> [property tag, encoder] (per element where it matters)
function properties(el) {
  const a = el.attrs; const out = [];
  const add = (tag, buf) => { if (buf) out.push([tag, buf]); };
  if ('p' in a) add(0x200, point(a.p));
  if ('BoundingBox' in a) add(0x204, rect(a.BoundingBox));
  if ('Visible' in a) add(0x11, i8(yes(a.Visible) ? 1 : 0));
  // colours are indices into the colour table, the same numbers as in .cdx
  if ('color' in a && el.name !== 'CDXML') add(0x301, u16(Number(a.color)));
  if ('bgcolor' in a && el.name !== 'CDXML') add(0x302, u16(Number(a.bgcolor)));
  if ('highlightColor' in a) add(0x308, u16(Number(a.highlightColor)));
  switch (el.name) {
    case 'CDXML':
      if ('BondLength' in a) add(0x805, coord(a.BondLength));
      if ('LineWidth' in a) add(0x807, coord(a.LineWidth));
      if ('BoldWidth' in a) add(0x806, coord(a.BoldWidth));
      if ('MarginWidth' in a) add(0x808, coord(a.MarginWidth));
      if ('HashSpacing' in a) add(0x809, coord(a.HashSpacing));
      if ('BondSpacing' in a) add(0x804, i16(Number(a.BondSpacing) * 10));
      break;
    case 'fragment':
      if ('ConnectionOrder' in a) add(0x505, ids(a.ConnectionOrder));
      break;
    case 'n':
      if ('Element' in a) add(0x402, i16(Number(a.Element)));
      if ('NodeType' in a) add(0x400, enumOf(NODE_TYPE, a.NodeType, i16));
      if ('Charge' in a) add(0x421, i8(Number(a.Charge)));
      if ('Isotope' in a) add(0x420, i16(Number(a.Isotope)));
      if ('NumHydrogens' in a) add(0x42b, i16(Number(a.NumHydrogens)));
      if ('BondOrdering' in a) add(0x431, ids(a.BondOrdering));
      if ('AS' in a && a.AS in CIP_ATOM) add(0x437, Buffer.from([CIP_ATOM[a.AS]]));
      if ('EnhancedStereoType' in a && a.EnhancedStereoType in ENHANCED_STEREO) add(0x446, Buffer.from([ENHANCED_STEREO[a.EnhancedStereoType]]));
      if ('EnhancedStereoGroupNum' in a) add(0x447, i16(Number(a.EnhancedStereoGroupNum)));
      break;
    case 'b':
      if ('B' in a) add(0x604, u32(Number(a.B)));
      if ('E' in a) add(0x605, u32(Number(a.E)));
      if ('Order' in a) add(0x600, enumOf(BOND_ORDER, a.Order, i16));
      if ('Display' in a) add(0x601, enumOf(BOND_DISPLAY, a.Display, i16));
      if ('DoublePosition' in a) add(0x603, enumOf(DOUBLE_POSITION, a.DoublePosition, i16));
      else if (a.__dpos) add(0x603, i16(a.__dpos));
      if ('BeginAttach' in a) add(0x608, Buffer.from([Number(a.BeginAttach) & 0xff]));
      if ('EndAttach' in a) add(0x609, Buffer.from([Number(a.EndAttach) & 0xff]));
      if ('BS' in a && a.BS in CIP_BOND) add(0x60a, Buffer.from([CIP_BOND[a.BS]]));
      break;
    case 't':
      if ('Justification' in a) add(0x701, enumOf(JUSTIFICATION, a.Justification, i8));
      if ('LabelJustification' in a) add(0x823, enumOf(JUSTIFICATION, a.LabelJustification, i8));
      if ('LabelAlignment' in a) add(0x705, enumOf(LABEL_ALIGNMENT, a.LabelAlignment, i8));
      add(0x700, cdxString(el));
      break;
    case 'graphic':
      if ('GraphicType' in a) add(0xa00, enumOf(GRAPHIC_TYPE, a.GraphicType, i16));
      if ('SymbolType' in a) add(0xa07, enumOf(SYMBOL_TYPE, a.SymbolType, i16));
      if ('SupersededBy' in a) add(0x13, u32(Number(a.SupersededBy)));
      break;
    case 'arrow':
      if ('Head3D' in a) add(0x207, point3(a.Head3D));
      if ('Tail3D' in a) add(0x208, point3(a.Tail3D));
      if ('HeadSize' in a) add(0xa20, i16(Number(a.HeadSize)));
      if ('ArrowheadCenterSize' in a) add(0xa30, i16(Number(a.ArrowheadCenterSize)));
      if ('ArrowheadWidth' in a) add(0xa31, i16(Number(a.ArrowheadWidth)));
      break;
    case 'step':
      [['ReactionStepReactants', 0xc01], ['ReactionStepProducts', 0xc02], ['ReactionStepPlusses', 0xc03],
        ['ReactionStepArrows', 0xc04], ['ReactionStepObjectsAboveArrow', 0xc05], ['ReactionStepObjectsBelowArrow', 0xc06]]
        .forEach(([k, tag]) => { if (k in a) add(tag, ids(a[k])); });
      break;
    case 'objecttag':
      // named value (Reactio Draw keeps its document in the tag "ReactioDraw"); a CDX string starts with its style-run count
      if ('TagType' in a) add(0xd00, u16({ Double: 1, Long: 2, String: 3 }[a.TagType] || 3));
      if ('Name' in a) add(0x8, Buffer.concat([Buffer.alloc(2), Buffer.from(String(a.Name), 'latin1')]));
      if ('Value' in a) add(0xd05, Buffer.from(String(a.Value), 'latin1'));
      break;
    case 'ColoredMolecularArea':
      if ('BasisObjects' in a) add(0xb82, ids(a.BasisObjects));
      break;
    case 'sgcomponent':
      if ('Width' in a) add(0x812, i32(Number(a.Width)));       // already in 1/65536 pt
      if (yes(a.ComponentIsReactant)) add(0x1203, Buffer.alloc(0));
      if (yes(a.ComponentIsHeader)) add(0x1204, Buffer.alloc(0));
      // reference to the structure of the column: ChemDraw keeps only the low 16 bits of its id
      if ('ComponentReferenceID' in a) add(0x1208, i16(((Number(a.ComponentReferenceID) & 0xffff) << 16) >> 16));
      break;
    case 'sgdatum': {
      // stoichiometry-table cell: data type (1 bool, 3 number, 4 text), row type, raw value
      const type = Number(a.SGDataType || 0);
      if ('SGDataType' in a) add(0x1200, u16(type));
      if ('SGPropertyType' in a) add(0x1201, u16(Number(a.SGPropertyType)));
      if ('SGDataValue' in a) add(0x1202, type === 4 ? Buffer.from(String(a.SGDataValue), 'latin1') : f64(a.SGDataValue));
      if (yes(a.IsHidden)) add(0x1205, Buffer.alloc(0));
      if (yes(a.IsReadOnly)) add(0x1206, Buffer.alloc(0));
      if (yes(a.IsEdited)) add(0x1207, Buffer.alloc(0));
      break;
    }
    default:
  }
  return out;
}

// ------------------------------------------- double-bond side (auto) ---
// ChemDraw writes the side of the second line of a double bond into .cdx, but
// leaves it out of .cdxml when it was chosen automatically. Recompute it the way
// ChemDraw does: towards the ring for ring bonds, otherwise towards the side
// with more substituents; centred when both sides are equal.
function autoDoublePositions(fragment) {
  const pos = new Map();
  for (const n of fragment.children) if (n.name === 'n' && n.attrs.p) { const [x, y] = nums(n.attrs.p); pos.set(n.attrs.id, { x, y }); }
  const bonds = fragment.children.filter((c) => c.name === 'b' && pos.has(c.attrs.B) && pos.has(c.attrs.E));
  const adj = new Map();
  for (const b of bonds) {
    for (const [u, v] of [[b.attrs.B, b.attrs.E], [b.attrs.E, b.attrs.B]]) {
      if (!adj.has(u)) adj.set(u, []);
      adj.get(u).push({ v, bond: b });
    }
  }
  // shortest ring through bond `skip` whose first step from `start` goes to a neighbour on side `want`
  const ringOnSide = (start, goal, skip, want, side) => {
    const prev = new Map([[start, null]]); const queue = [];
    for (const { v, bond } of adj.get(start) || []) {
      if (bond === skip || v === goal || side(pos.get(v)) !== want) continue;
      prev.set(v, start); queue.push(v);
    }
    while (queue.length) {
      const u = queue.shift();
      if (u === goal) break;
      for (const { v, bond } of adj.get(u) || []) {
        if (bond === skip || prev.has(v)) continue;
        prev.set(v, u); queue.push(v);
      }
    }
    if (!prev.has(goal)) return null;
    const path = []; for (let u = goal; u != null; u = prev.get(u)) path.push(u);
    return path.length <= 8 ? path : null;
  };
  const bondOrder = new Map(bonds.map((b) => [[b.attrs.B, b.attrs.E].sort().join('|'), String(b.attrs.Order || '1')]));
  const doublesIn = (ring) => ring.reduce((n, id, i) => n + (bondOrder.get([id, ring[(i + 1) % ring.length]].sort().join('|')) === '2' ? 1 : 0), 0);
  for (const b of bonds) {
    if (String(b.attrs.Order) !== '2' || 'DoublePosition' in b.attrs) continue;
    const A = pos.get(b.attrs.B); const B = pos.get(b.attrs.E);
    const len = Math.hypot(B.x - A.x, B.y - A.y) || 1;
    const nrm = { x: -(B.y - A.y) / len, y: (B.x - A.x) / len };
    const side = (p) => Math.sign((p.x - A.x) * nrm.x + (p.y - A.y) * nrm.y);
    let s = 0;
    // a bond shared by two rings: the ring with more double bonds wins (the
    // aromatic ring of a fused system), then a six-membered ring, then the smaller one
    const rings = [1, -1].map((w) => ({ w, ring: ringOnSide(b.attrs.E, b.attrs.B, b, w, side) })).filter((r) => r.ring);
    rings.sort((p, q) => (doublesIn(q.ring) - doublesIn(p.ring))
      || ((q.ring.length === 6) - (p.ring.length === 6)) || (p.ring.length - q.ring.length));
    if (rings.length) {
      s = rings[0].w;
    } else {
      for (const end of [b.attrs.B, b.attrs.E]) {
        for (const { v } of adj.get(end) || []) if (v !== b.attrs.B && v !== b.attrs.E) s += side(pos.get(v));
      }
      s = Math.sign(s);
    }
    if (s) b.attrs.__dpos = s > 0 ? 2 : 1;                 // same convention as the renderer
  }
}

// ------------------------------------------------------------- writer ---
function writeObject(el, chunks, nextId) {
  const tag = OBJECTS[el.name];
  const head = Buffer.alloc(6);
  head.writeUInt16LE(tag, 0);
  head.writeUInt32LE(el.attrs.id != null ? (Number(el.attrs.id) >>> 0) : nextId(), 2);
  chunks.push(head);
  const props = properties(el);
  if (el.name === 'CDXML') {
    const ct = el.children.find((c) => c.name === 'colortable');
    const ft = el.children.find((c) => c.name === 'fonttable');
    if (ct) props.push([0x300, colorTable(ct)]);
    if (ft) props.push([0x100, fontTable(ft)]);
  }
  for (const [ptag, data] of props) {
    const h = Buffer.alloc(data.length >= 0xffff ? 8 : 4);
    h.writeUInt16LE(ptag, 0);
    if (data.length >= 0xffff) { h.writeUInt16LE(0xffff, 2); h.writeUInt32LE(data.length, 4); } else h.writeUInt16LE(data.length, 2);
    chunks.push(h, data);
  }
  for (const c of el.children) if (OBJECTS[c.name] && c.name !== 'CDXML') writeObject(c, chunks, nextId);
  chunks.push(Buffer.alloc(2));
}

function cdxmlToCdx(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  const doc = parseXml(text).children.find((c) => c.name === 'CDXML');
  if (!doc) throw new Error('Not a ChemDraw CDXML file');
  const fragments = []; (function find(el) { for (const c of el.children) { if (c.name === 'fragment') fragments.push(c); find(c); } })(doc);
  fragments.forEach(autoDoublePositions);
  let auto = 0x7f000000;
  const chunks = [Buffer.from('VjCD0100', 'latin1'), Buffer.from([4, 3, 2, 1]), Buffer.alloc(10)];
  writeObject(doc, chunks, () => auto++);
  chunks.push(Buffer.alloc(2));
  return Buffer.concat(chunks);
}

const isCdxml = (name) => /\.cdxml$/i.test(String(name));

module.exports = { cdxmlToCdx, isCdxml, parseXml };
