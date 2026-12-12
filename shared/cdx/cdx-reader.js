'use strict';
// Minimal ChemDraw CDX (binary) reader. No dependencies.
// Format: "VjCD0100" header (8 bytes) + 4 + 16 reserved bytes, then a tree of
// objects (tag >= 0x8000, 4-byte id, properties/children, terminated by 0x0000)
// and properties (tag < 0x8000, UINT16 length or 0xFFFF + UINT32 length, data).

const TAGS = {}; // tag names are only needed by the debug tools

class CdxParseError extends Error {
  constructor(message) { super(message); this.name = 'CdxParseError'; }
}

// Damaged or partly written files (ChemDraw writes in several steps) throw CdxParseError
// instead of returning a truncated tree.
function parse(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 22 || buf.toString('latin1', 0, 8) !== 'VjCD0100') throw new CdxParseError('Not a ChemDraw CDX file');
  const need = (n) => { if (pos + n > buf.length) throw new CdxParseError(`Unexpected end of file at byte ${pos}`); };
  // 8-byte signature + 4-byte magic + reserved zero bytes: ChemDraw writes 10 (22-byte header), other programs (e.g.
  // Reactio Draw) 16 (28 bytes). The document object starts with tag 0x8000 after the zeros.
  let pos = 22;
  if (buf.readUInt16LE(22) === 0 && buf.length >= 30 && buf.readUInt16LE(28) === 0x8000 && buf.subarray(12, 28).every((b) => b === 0)) pos = 28;
  function readObject(type, id) {
    const obj = { type, id, props: {}, children: [] };
    for (;;) {
      need(2);
      const tag = buf.readUInt16LE(pos); pos += 2;
      if (tag === 0) break;
      if (tag & 0x8000) {
        need(4);
        const cid = buf.readUInt32LE(pos); pos += 4;
        const child = readObject(tag, cid);
        child.parent = obj;
        obj.children.push(child);
      } else {
        need(2);
        let len = buf.readUInt16LE(pos); pos += 2;
        if (len === 0xffff) { need(4); len = buf.readUInt32LE(pos); pos += 4; }
        need(len);
        obj.props[tag] = buf.subarray(pos, pos + len);
        pos += len;
      }
    }
    return obj;
  }
  const root = { type: 0, id: 0, props: {}, children: [] };
  while (pos < buf.length) {
    need(2);
    const tag = buf.readUInt16LE(pos); pos += 2;
    if (tag === 0) break;
    if (tag & 0x8000) {
      need(4);
      const id = buf.readUInt32LE(pos); pos += 4;
      const o = readObject(tag, id); o.parent = root; root.children.push(o);
    } else {
      need(2);
      let len = buf.readUInt16LE(pos); pos += 2;
      if (len === 0xffff) { need(4); len = buf.readUInt32LE(pos); pos += 4; }
      need(len);
      root.props[tag] = buf.subarray(pos, pos + len); pos += len;
    }
  }
  return root.children.length === 1 ? root.children[0] : root;
}

const tagName = (t) => TAGS['0x' + t.toString(16)] || ('0x' + t.toString(16));

// --- value decoders -------------------------------------------------------
const C = 65536; // CDX coordinates are in 1/65536 point
const point = (b) => b && b.length >= 8 ? { y: b.readInt32LE(0) / C, x: b.readInt32LE(4) / C } : null;
const point3 = (b) => b && b.length >= 12 ? { x: b.readInt32LE(0) / C, y: b.readInt32LE(4) / C, z: b.readInt32LE(8) / C } : null;
const rect = (b) => b && b.length >= 16 ? {
  top: b.readInt32LE(0) / C, left: b.readInt32LE(4) / C, bottom: b.readInt32LE(8) / C, right: b.readInt32LE(12) / C,
} : null;
const int = (b) => !b ? null : b.length === 1 ? b.readInt8(0) : b.length === 2 ? b.readInt16LE(0) : b.length >= 4 ? b.readInt32LE(0) : null;
const uint = (b) => !b ? null : b.length === 1 ? b.readUInt8(0) : b.length === 2 ? b.readUInt16LE(0) : b.length >= 4 ? b.readUInt32LE(0) : null;
const coord = (b) => b && b.length >= 4 ? b.readInt32LE(0) / C : null;
const float64 = (b) => b && b.length >= 8 ? b.readDoubleLE(0) : null;

// CDXString: UINT16 number of style runs, each 10 bytes
// (startChar, fontID, face, size[1/20 pt], color index), then the characters.
function cdxString(b) {
  if (!b || b.length < 2) return null;
  const n = b.readUInt16LE(0);
  const runs = [];
  let off = 2;
  for (let i = 0; i < n && off + 10 <= b.length; i++, off += 10) {
    runs.push({ start: b.readUInt16LE(off), font: b.readUInt16LE(off + 2), face: b.readUInt16LE(off + 4),
      size: b.readUInt16LE(off + 6) / 20, color: b.readUInt16LE(off + 8) });
  }
  const text = b.subarray(off).toString('latin1');
  return { text, runs };
}

// Color table: UINT16 count, then count * (R,G,B UINT16)
function colorTable(b) {
  if (!b) return null;
  const n = b.readUInt16LE(0); const out = [];
  for (let i = 0; i < n; i++) {
    const o = 2 + i * 6;
    out.push([b.readUInt16LE(o) >> 8, b.readUInt16LE(o + 2) >> 8, b.readUInt16LE(o + 4) >> 8]);
  }
  return out;
}

// Font table: UINT16 platform, UINT16 count, then (UINT16 id, UINT16 charset, UINT16 len, name)
function fontTable(b) {
  if (!b) return null;
  let o = 2; const n = b.readUInt16LE(o); o += 2; const out = {};
  for (let i = 0; i < n; i++) {
    const id = b.readUInt16LE(o); const charset = b.readUInt16LE(o + 2); const len = b.readUInt16LE(o + 4);
    out[id] = { charset, name: b.toString('latin1', o + 6, o + 6 + len) };
    o += 6 + len;
  }
  return out;
}

function* walk(obj) { yield obj; for (const c of obj.children) yield* walk(c); }

module.exports = { CdxParseError, parse, walk, tagName, point, point3, rect, int, uint, coord, float64, cdxString, colorTable, fontTable };
