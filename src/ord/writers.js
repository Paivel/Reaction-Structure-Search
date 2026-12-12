'use strict';
// ORD Dataset as protobuf JSON mapping (camelCase names, enums as strings) and as protobuf text
// format (.pbtxt, snake_case names, bare enum names), the format most ORD tools and docs use.

const MAP_FIELDS = new Set(['inputs', 'analyses', 'data', 'reactionMetadata', 'features']);
const ENUM_FIELDS = new Set(['type', 'units', 'reactionRole']);

const snake = (k) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const quote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`;
const number = (v) => (Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(9))));

function toJson(dataset) {
  return `${JSON.stringify(dataset, null, 2)}\n`;
}

function textFields(obj, indent) {
  const pad = '  '.repeat(indent);
  const lines = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const name = snake(key);
    if (MAP_FIELDS.has(key)) {
      for (const [k, v] of Object.entries(value)) {
        lines.push(`${pad}${name} {`, `${pad}  key: ${quote(k)}`);
        if (v && typeof v === 'object') lines.push(`${pad}  value {`, ...textFields(v, indent + 2), `${pad}  }`);
        else lines.push(`${pad}  value: ${scalar(key, v)}`);
        lines.push(`${pad}}`);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object') lines.push(`${pad}${name} {`, ...textFields(item, indent + 1), `${pad}}`);
        else lines.push(`${pad}${name}: ${scalar(key, item)}`);
      }
    } else if (typeof value === 'object') {
      lines.push(`${pad}${name} {`, ...textFields(value, indent + 1), `${pad}}`);
    } else {
      lines.push(`${pad}${name}: ${scalar(key, value)}`);
    }
  }
  return lines;
}

function scalar(key, v) {
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return number(v);
  if (ENUM_FIELDS.has(key) && /^[A-Z][A-Z0-9_]*$/.test(v)) return v;
  return quote(v);
}

function toPbtxt(dataset) {
  return `# proto-file: ord-schema/proto/dataset.proto\n# proto-message: ord.Dataset\n${textFields(dataset, 0).join('\n')}\n`;
}

module.exports = { toJson, toPbtxt };
