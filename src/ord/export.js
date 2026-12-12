'use strict';
// ORD export without Obsidian specifics: notes + ChemDraw files in, records and files out.

const path = require('path');
const X = require('../../shared/cdx/cdx-reader.js');
const { cdxmlToCdx } = require('../../shared/cdx/cdxml-to-cdx.js');
const { noteMatchesFile, isChemDrawName, chemDrawStem } = require('../../shared/cdx/note-match.js');
const { buildReaction } = require('./record.js');
const { readRdFile } = require('../../shared/cdx/reactio-record.js');
const { checkReaction, checkDataset } = require('./validate.js');
const { SOLVENTS } = require('./roles.js');
const { toJson, toPbtxt } = require('./writers.js');

const WIKILINK = /!?\[\[([^\]|#]+?\.cdx(?:ml)?)(?:[#|][^\]]*)?\]\]/gi;
const STEREO_NOTE = 'Stereochemistry is taken from the wedge bonds and double-bond geometry of the reaction drawings; the details of each SMILES identifier say how it is meant: absolute configuration as drawn, a racemic mixture (rac-, ±), or relative configuration with the absolute configuration unknown (rel-). Unspecified stereocentres are left undefined.';

/** ChemDraw file of a note: named after it (A_141 for "A_141 …", longest name wins), else the one it embeds */
function chemDrawFileForNote(note, files) {
  const byName = files.filter((f) => noteMatchesFile(note.basename, path.basename(f.path)))
    .sort((a, b) => chemDrawStem(b.path).length - chemDrawStem(a.path).length);
  if (byName.length) return byName[0];
  WIKILINK.lastIndex = 0;
  let m;
  while ((m = WIKILINK.exec(note.text)) !== null) {
    const stem = chemDrawStem(m[1]);
    if (stem === 'open chem draw' || stem === 'open cdx editor' || stem === 'journal template') continue;
    const hit = files.find((f) => chemDrawStem(f.path) === stem);
    if (hit) return hit;
  }
  return null;
}

function solventTable(chemistry) {
  const map = new Map();
  for (const [name, smiles] of Object.entries(SOLVENTS)) {
    const canonical = chemistry.canonicalSmiles(smiles);
    if (canonical) map.set(canonical, name);
  }
  return map;
}

/**
 * notes: [{ path, basename, text }]; files: [{ path (absolute), mtime }] (duplicates already resolved).
 * Returns [{ note, file, reaction, errors, warnings, roles }] in note order.
 */
function collectRecords({ notes, files, readFile, core, chemistry, settings, options, now = new Date() }) {
  const solventCanonical = solventTable(chemistry);
  return notes.map((note) => {
    const result = { note, file: null, reaction: null, errors: [], warnings: [], roles: [], notes: [] };
    const file = chemDrawFileForNote(note, files);
    if (!file) { result.errors.push('no ChemDraw file (.cdx or .cdxml) named after the note or embedded in it'); return result; }
    result.file = file;
    let buf; let rd = null;
    try {
      const raw = readFile(file.path);
      buf = /\.cdxml$/i.test(file.path) ? cdxmlToCdx(raw.toString('utf8')) : raw;
      rd = readRdFile(file.path, raw); // roles chosen in Reactio Draw's reagent table, if the file has them
    } catch (e) { result.errors.push(`cannot read ${path.basename(file.path)}: ${e.message}`); return result; }
    let doc; let legacyTree;
    try { doc = X.parse(buf); legacyTree = core.parseCdxBuffer(buf); } catch (e) { result.errors.push(`${path.basename(file.path)}: ${e.message}`); return result; }
    const built = buildReaction({ core, chemistry, legacyTree, doc, rd, note, file: { name: path.basename(file.path) }, settings, options, now, solventCanonical });
    result.errors.push(...built.errors); result.warnings.push(...built.warnings); result.roles = built.roles; result.notes = built.notes || [];
    if (built.reaction) {
      result.reaction = built.reaction;
      const label = (c) => {
        const name = (c.identifiers || []).find((i) => i.type === 'NAME');
        const smiles = (c.identifiers || []).find((i) => i.type === 'SMILES');
        return (name && name.value) || (smiles && smiles.value) || 'component';
      };
      const check = checkReaction(built.reaction, label);
      for (const e of check.errors) if (!result.errors.includes(e)) result.errors.push(e);
      for (const w of check.warnings) if (!result.warnings.includes(w)) result.warnings.push(w);
    }
    return result;
  });
}

function makeDataset(results, { name, description, draft = false }) {
  const reactions = results.filter((r) => r.reaction && (draft || !r.errors.length)).map((r) => r.reaction);
  const text = [String(description || '').trim(), STEREO_NOTE].filter(Boolean).join(' ');
  const dataset = { name: String(name || '').trim(), description: text, reactions };
  return { dataset, errors: checkDataset(dataset) };
}

/** File name that does not overwrite an existing file: "<name>.json", else "<name> 2026-10-09 1530.json" */
function freeName(dir, base, ext, exists, now = new Date()) {
  const safe = String(base).replace(/[\\/:*?"<>|]/g, '_').trim() || 'ORD dataset';
  if (!exists(path.join(dir, `${safe}${ext}`))) return `${safe}${ext}`;
  const stamp = now.toISOString().replace(/:\d\d\.\d+Z$/, '').replace('T', ' ').replace(':', '');
  let name = `${safe} ${stamp}${ext}`; let i = 2;
  while (exists(path.join(dir, name))) name = `${safe} ${stamp} (${i++})${ext}`;
  return name;
}

function writeDataset(dataset, { dir, baseName, pbtxt, writeFile, exists, mkdir, now }) {
  mkdir(dir);
  const written = [];
  const jsonName = freeName(dir, baseName, '.json', exists, now);
  writeFile(path.join(dir, jsonName), toJson(dataset));
  written.push(path.join(dir, jsonName));
  if (pbtxt) {
    const stem = jsonName.replace(/\.json$/, '');
    const name = exists(path.join(dir, `${stem}.pbtxt`)) ? freeName(dir, stem, '.pbtxt', exists, now) : `${stem}.pbtxt`;
    writeFile(path.join(dir, name), toPbtxt(dataset));
    written.push(path.join(dir, name));
  }
  return written;
}

module.exports = { collectRecords, makeDataset, writeDataset, chemDrawFileForNote, isChemDrawName, STEREO_NOTE };
