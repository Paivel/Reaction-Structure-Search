'use strict';
// Reaction conditions written in a ChemDraw / Reactio Draw file, for the note fields temperature::, time::,
// atmosphere::, other:: (CDX Scheme Image) and for the ORD export (Reaction Structure Search):
// 1. a caption with "Temperature: …", "Time: …", "Atmosphere: …", "Other: …" lines (Reactio Draw writes one; a caption
//    typed this way in ChemDraw works too), 2. otherwise the conditions record of a Reactio Draw document (cond).
// Several such captions (multi-step schemes) give nothing: which step would the note mean?

const X = require('./cdx-reader.js');

const CONDITION_ROWS = ['Temperature', 'Time', 'Atmosphere', 'Other'];
// Symbol font letters -> Greek (ChemDraw writes hν as "h" + "n" in Symbol)
const SYMBOL = { a: 'α', b: 'β', c: 'χ', d: 'δ', e: 'ε', f: 'φ', g: 'γ', h: 'η', i: 'ι', k: 'κ', l: 'λ', m: 'μ', n: 'ν', o: 'ο', p: 'π',
  q: 'θ', r: 'ρ', s: 'σ', t: 'τ', u: 'υ', w: 'ω', x: 'ξ', y: 'ψ', z: 'ζ', D: 'Δ', G: 'Γ', L: 'Λ', P: 'Π', S: 'Σ', W: 'Ω', F: 'Φ', Q: 'Θ' };

/** Text of a CDX string with Symbol-font letters as Greek and sub/superscript digits as Unicode */
function plainText(str, fonts) {
  if (!str) return '';
  if (!str.runs.length) return str.text;
  fonts = fonts || {};
  let out = '';
  str.runs.forEach((run, i) => {
    const seg = str.text.slice(run.start, i + 1 < str.runs.length ? str.runs[i + 1].start : str.text.length);
    const f = fonts[run.font];
    let t = f && /symbol/i.test(f.name) ? seg.replace(/[A-Za-z]/g, (ch) => SYMBOL[ch] || ch) : seg;
    // subscript / superscript runs (N2 with a subscript 2) keep their position as Unicode digits
    const script = (run.face || 0) & 0x60;
    if (script === 0x20) t = t.replace(/[0-9+-]/g, (ch) => '₀₁₂₃₄₅₆₇₈₉₊₋'['0123456789+-'.indexOf(ch)]);
    else if (script === 0x40) t = t.replace(/[0-9+-]/g, (ch) => '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻'['0123456789+-'.indexOf(ch)]);
    out += t;
  });
  return out;
}

/** "Temperature: rt" / "Atmosphere: Air" lines of a caption -> { Temperature: 'rt', … } or null */
function conditionsOf(text) {
  const out = {}; let n = 0;
  for (const line of String(text || '').split(/[\r\n]+/)) {
    const m = line.match(/^\s*(Temperature|Time|Atmosphere|Other)\s*:\s*(.*)$/i);
    if (!m) { if (line.trim()) return null; continue; }
    out[CONDITION_ROWS.find((r) => r.toLowerCase() === m[1].toLowerCase())] = m[2].trim(); n++;
  }
  return n ? out : null;
}

/** Conditions from an rd cond record (Tm temperature, atm atmosphere, oth other, wl wavelength) when there is no caption */
function conditionsFromRd(c) {
  if (!c) return null;
  const cap = (v) => (v ? String(v).charAt(0).toUpperCase() + String(v).slice(1) : '');
  const other = (Array.isArray(c.oth) ? c.oth : c.oth ? [c.oth] : []).map((o) => (o === 'hv' ? 'hν' : o === 'mw' ? 'Microwave' : o));
  if (c.wl) other.push(c.wl);
  // Tm "custom": the temperature typed by hand is in T
  const temp = c.Tm === 'custom' ? (c.T || '') : (c.Tm || c.T || '');
  return { Temperature: temp, Time: c.time || c.t || '', Atmosphere: cap(c.atm), Other: other.join(', ') };
}

// Note fields get plain characters: N₂ -> N2, ⁺ -> +, the minus sign − -> - (searchable and easy to type)
const SUB = '₀₁₂₃₄₅₆₇₈₉₊₋'; const SUP = '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻'; const PLAIN = '0123456789+-';
const plain = (t) => t.replace(/[₀-₉₊₋⁰¹²³⁴-⁹⁺⁻]/g, (ch) => PLAIN[SUB.includes(ch) ? SUB.indexOf(ch) : SUP.indexOf(ch)]).replace(/−/g, '-');
const KEYS = { Temperature: 'temperature', Time: 'time', Atmosphere: 'atmosphere', Other: 'other' };

function fromLabels(c) {
  if (!c) return null;
  const out = {};
  for (const [label, key] of Object.entries(KEYS)) { const v = plain(String(c[label] || '')).trim(); if (v) out[key] = v; }
  return Object.keys(out).length ? out : null;
}

/**
 * Conditions of a file: { values: { temperature, time, atmosphere, other } (only the ones given), source: 'caption' |
 * 'record' } or null. doc = the cdx-reader tree, rd = the Reactio Draw record (or null).
 */
function fileConditions(doc, rd) {
  if (!doc) return null;
  const fonts = X.fontTable(doc.props[0x100]);
  const found = [];
  for (const t of X.walk(doc)) {
    if (t.type !== 0x8006 || !t.props[0x0700]) continue;
    const c = conditionsOf(plainText(X.cdxString(t.props[0x0700]), fonts));
    if (c) found.push(c);
  }
  if (found.length > 1) return null;
  if (found.length === 1) { const values = fromLabels(found[0]); return values ? { values, source: 'caption' } : null; }
  const st = rd && rd.state;
  if (!st) return null;
  const steps = Object.values(st.stepData || {}).filter((v) => v && v.cond);
  if (steps.length > 1) return null;
  const values = fromLabels(conditionsFromRd(st.cond || (steps[0] && steps[0].cond)));
  return values ? { values, source: 'record' } : null;
}

module.exports = { CONDITION_ROWS, plainText, conditionsOf, conditionsFromRd, fromLabels, fileConditions };
