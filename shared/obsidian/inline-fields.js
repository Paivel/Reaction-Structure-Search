'use strict';
// Dataview inline fields written in reaction notes: "**yield**:: 82%" or "yield:: 82%".
// Shared by Chemistry Word Report and the ORD export of Reaction Structure Search.

function cleanTail(value) {
  return String(value || "").trim().replace(/[.,;]\s*$/, "");
}

/** Field value by name, exact name first, then case-insensitive */
function fieldValue(fields, key, fallback = "") {
  if (Object.prototype.hasOwnProperty.call(fields, key)) return fields[key];
  const wanted = String(key).toLocaleLowerCase();
  for (const [currentKey, value] of Object.entries(fields)) {
    if (currentKey.toLocaleLowerCase() === wanted) return value;
  }
  return fallback;
}

/**
 * Inline fields of a note: { fields: { name: value }, duplicates: [names written on more than one line] }. A field
 * written twice is reported, never resolved silently (the readers decide what to do: an error in the exports, a
 * placeholder in the report); `fields` holds the last value, as Dataview's last-line rule did before.
 */
function readInlineFields(noteText) {
  const fields = {}; const count = new Map(); const firstName = new Map();
  // Match inline fields anywhere on the line, as the Python script did. This
  // intentionally supports fields inside Markdown list items and blockquotes.
  const boldPattern = /\*\*([^*]+?)\*\*::\s*(.*?)\s*$/;
  const plainPattern = /(?:^|\s)([A-Za-z0-9_][A-Za-z0-9_ ]*?)::\s*(.*?)\s*$/;

  let fence = null;
  for (const line of String(noteText).split(/\r?\n/)) {
    // lines of a code block (a Dataview query, a button definition) are not fields of the note
    const f = line.match(/^\s*(`{3,}|~{3,})/);
    if (f) { if (!fence) fence = f[1][0]; else if (f[1][0] === fence) fence = null; continue; }
    if (fence) continue;
    const match = line.match(boldPattern) || line.match(plainPattern);
    if (!match) continue;
    const name = match[1].trim();
    // a field shown as an example in inline code (`yield::`) is not a field of the note
    if (/`[^`]*::[^`]*`/.test(line) && !(line.replace(/`[^`]*`/g, '').match(boldPattern) || line.replace(/`[^`]*`/g, '').match(plainPattern))) continue;
    fields[name] = match[2].trim();
    const k = name.toLocaleLowerCase();
    count.set(k, (count.get(k) || 0) + 1);
    if (!firstName.has(k)) firstName.set(k, name);
  }
  const duplicates = [...count].filter(([, n]) => n > 1).map(([k]) => firstName.get(k));
  return { fields, duplicates };
}

/** Fields only (the former interface): { name: value } */
function parseInlineFields(noteText) {
  return readInlineFields(noteText).fields;
}

function extractPictureName(value) {
  const match = String(value || "").match(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/);
  return match ? match[1].trim() : "";
}

/** Markdown formatting around a value: "**2026-03-30**" -> "2026-03-30" */
const plainValue = (value) => String(value || "").replace(/^[*_\s]+|[*_\s]+$/g, "").trim();

// A heading line: Markdown "## Procedure", or a line that is only bold/HTML-formatted text such as
// "**Procedure**" or "<font size=5><b>Procedure</b></font>" (older notes). Returns { level, text } or null.
function headingOf(line) {
  const md = line.match(/^(#{1,6})\s+(.*)$/);
  if (md) return { level: md[1].length, text: md[2].trim() };
  const t = line.trim();
  const formatted = /^(\*\*|__|<)/.test(t) && /(\*\*|__|>)$/.test(t);
  const plain = t.replace(/<[^>]*>/g, '').replace(/[*_]/g, '').trim();
  return formatted && plain && plain.length <= 60 && !/::/.test(t) ? { level: 7, text: plain } : null;
}

/**
 * Text of the section whose heading starts with `heading` (e.g. "Procedure" matches
 * "## Procedure IM_1" or "<b>Procedure</b>"), up to the next heading of the same or a higher
 * level (any formatted heading line ends a section that started with one). "" if absent.
 */
function sectionText(noteText, heading) {
  const lines = String(noteText).split(/\r?\n/);
  const want = String(heading).trim().toLowerCase();
  let level = 0; const out = [];
  for (const line of lines) {
    const h = headingOf(line);
    if (level) {
      if (h && (h.level <= level || level === 7)) break;
      out.push(line);
    } else if (h && h.text.toLowerCase().startsWith(want)) {
      level = h.level;
    }
  }
  return out.join("\n").trim();
}

module.exports = { cleanTail, fieldValue, parseInlineFields, readInlineFields, extractPictureName, plainValue, sectionText };
