'use strict';
// PubChem export (PUBCHEM_EXPORT_REQUIREMENTS.md): the products of the selected reaction notes as substance
// records — structure with the drawn coordinates and wedges, name, DOI, compound number. No Obsidian here.

const path = require('path');
const X = require('../../shared/cdx/cdx-reader.js');
const { cdxmlToCdx } = require('../../shared/cdx/cdxml-to-cdx.js');
const { reactionSteps, stepComponents } = require('../../shared/cdx/reaction-step.js');
const { fieldValue, readInlineFields, plainValue, cleanTail } = require('../../shared/obsidian/inline-fields.js');
const { chemDrawFileForNote } = require('../ord/export.js');
const { graphOf, stereoKind, DEFAULT_FIELDS } = require('../ord/record.js');
const { toAscii, isAscii } = require('./ascii.js');

const DOI_RE = /^10\.\d{4,9}\/\S+$/;

/** "https://doi.org/10.1021/x" or "doi:10.1021/x" -> "10.1021/x" */
function normaliseDoi(value) {
  return String(value || '').trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '').trim();
}

/** Checks of the dialog inputs: { errors: [], doi, pmids: [], hold } */
function checkInputs({ doi, pmid, hold, prefix }, now = new Date()) {
  const errors = [];
  const d = normaliseDoi(doi);
  if (!d) errors.push('Enter the DOI of the paper.');
  else if (!DOI_RE.test(d) || !isAscii(d)) errors.push(`Not a DOI: ${d}`);
  const pmids = String(pmid || '').split(/[\s,;]+/).filter(Boolean);
  if (pmids.some((p) => !/^\d{1,9}$/.test(p))) errors.push('PubMed ID: digits only.');
  const h = String(hold || '').trim();
  if (h) {
    const m = h.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const date = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
    const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    const limit = new Date(today); limit.setUTCFullYear(limit.getUTCFullYear() + 1);
    if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== h) errors.push('Hold until: date as YYYY-MM-DD.');
    else if (date < today) errors.push('Hold until: the date is in the past.');
    else if (date > limit) errors.push('Hold until: at most one year ahead (PubChem rule).');
  }
  if (!/^[A-Za-z0-9]{1,20}$/.test(String(prefix || ''))) errors.push('Registry-ID prefix: 1–20 ASCII letters or digits (Settings → PubChem export).');
  return { errors, doi: d, pmids, hold: h, prefix: String(prefix || '') };
}

/** Kind of relative stereo marked by the name: 'rel' (one enantiomer, unknown which) or 'rac' (racemate) */
function stereoMark(name) {
  return stereoKind(name);
}

/** V3000 molblock with an enhanced-stereo collection over the given (1-based) atoms */
function withStereoGroup(molblock, atoms, kind) {
  if (!atoms.length) return molblock;
  const tag = kind === 'rel' ? 'STEREL1' : 'STERAC1';
  const block = `M  V30 BEGIN COLLECTION\nM  V30 MDLV30/${tag} ATOMS=(${atoms.length} ${atoms.join(' ')})\nM  V30 END COLLECTION\n`;
  return molblock.replace('M  V30 END CTAB', `${block}M  V30 END CTAB`);
}

/**
 * Products of the notes. notes: [{ path, basename, text }]; files: [{ path }]. Returns
 * [{ note, file, stem, index, name, number, error, warnings, smiles, kekule, cxsmiles, inchi, inchikey, formula,
 *    molblock, stereo }] — one entry per drawn product (also those that cannot be exported, with `error`).
 */
function collectProducts({ notes, files, readFile, core, chemistry, rdkit, settings = {} }) {
  const names = Object.assign({}, DEFAULT_FIELDS, settings.fieldNames || {});
  const out = [];
  for (const note of notes) {
    const { fields, duplicates } = readInlineFields(note.text);
    const field = (k) => plainValue(cleanTail(fieldValue(fields, k)));
    const productName = field(names.name || 'Name');
    const number = field('num_in_article');
    const base = { note, file: null, stem: '', index: 0, name: '', number, warnings: [] };
    // the fields a PubChem record is built from: written twice -> not exportable (never resolved silently)
    const dup = duplicates.filter((d) => [String(names.name || 'Name').toLowerCase(), 'num_in_article'].includes(String(d).toLowerCase()));
    if (dup.length) { out.push({ ...base, error: `field ${dup.join(':: and ')}:: appears more than once in the note — delete the extra line` }); continue; }
    const file = chemDrawFileForNote(note, files);
    if (!file) { out.push({ ...base, error: 'no ChemDraw file (.cdx or .cdxml) named after the note or embedded in it' }); continue; }
    const stem = path.basename(file.path).replace(/\.cdx(ml)?$/i, '');
    let doc; let legacy;
    try {
      const raw = readFile(file.path);
      const buf = /\.cdxml$/i.test(file.path) ? cdxmlToCdx(raw.toString('utf8')) : raw;
      doc = X.parse(buf); legacy = core.parseCdxBuffer(buf);
    } catch (e) { out.push({ ...base, file, stem, error: `${path.basename(file.path)}: ${e.message}` }); continue; }
    const legacyById = new Map();
    // ids should be unique, but some editors reuse them (a reagent-table column with the id of a structure):
  // a structure keeps its id
  (function index(o) { if (!legacyById.has(o.objectId) || o.tag === 0x8003 || o.tag === 0x8002) legacyById.set(o.objectId, o); o.children.forEach(index); })(legacy);
    const steps = reactionSteps(doc);
    if (!steps.length) { out.push({ ...base, file, stem, error: 'no reaction arrow in the ChemDraw file' }); continue; }
    // the products of every step, in step order, left to right
    const seen = new Set(); const products = [];
    for (const step of steps) for (const p of stepComponents(doc, step).products) if (p.kind === 'structure' && !seen.has(p.id)) { seen.add(p.id); products.push(p); }
    if (!products.length) { out.push({ ...base, file, stem, error: 'no product drawn' }); continue; }
    // "4a, 4b" in num_in_article:: numbers the products in order; otherwise the number belongs to the first one
    const numbers = String(number || '').split(/\s*[,;]\s*/).filter(Boolean);
    const numberOf = (i) => (numbers.length > 1 && numbers.length === products.length ? numbers[i] : i === 0 ? number : '');
    products.forEach((item, i) => {
      const rec = { ...base, file, stem, index: i + 1, number: numberOf(i), warnings: [] };
      // the note's Name:: names the product; with several products it is given to the first one
      if (productName && i === 0) rec.name = productName;
      if (productName && i === 0 && products.length > 1) rec.warnings.push('several products: Name:: given to the first one');
      const { graph } = graphOf(core, legacyById, item.object);
      if (!graph) { out.push({ ...rec, error: 'no atoms' }); return; }
      if (graph.unresolved && graph.unresolved.length) { out.push({ ...rec, error: `not interpreted: ${[...new Set(graph.unresolved)].join(', ')} (R, X, Ar or an unread label)` }); return; }
      if (!chemistry.sanitizedSmilesFromGraph(graph)) { out.push({ ...rec, error: 'RDKit could not sanitize the structure (check valences and charges)' }); return; }
      let mol = null; let kek = null;
      try {
        mol = chemistry.moleculeFromGraph(graph);
        rec.smiles = chemistry.isomeric(mol);
        rec.inchi = mol.get_inchi();
        rec.inchikey = rec.inchi ? rdkit.get_inchikey_for_inchi(rec.inchi) : '';
        rec.formula = rec.inchi ? (rec.inchi.split('/')[1] || '') : '';
        kek = rdkit.get_mol(rec.smiles); kek.convert_to_kekule_form();
        rec.kekule = kek.get_smiles(JSON.stringify({ kekuleSmiles: true }));
        const tags = JSON.parse(mol.get_stereo_tags());
        const chiral = tags.CIP_atoms.map(([idx]) => idx + 1);
        const descriptors = JSON.parse(mol.get_descriptors());
        const unspecified = Number(descriptors.NumUnspecifiedAtomStereoCenters || 0);
        if (unspecified && chiral.length > unspecified) rec.warnings.push(`${unspecified} stereocentre(s) left undefined while others are drawn`);
        const mark = stereoMark(rec.name);
        const defined = tags.CIP_atoms.filter(([, l]) => !/\?/.test(l)).map(([idx]) => idx + 1);
        rec.stereo = mark && defined.length ? mark : null;
        // how the drawn stereo is meant: absolute, racemic, relative, or no defined stereocentre (for duplicates)
        rec.stereoMeaning = rec.stereo || (defined.length ? 'absolute' : 'none');
        rec.molblock = withStereoGroup(mol.get_v3Kmolblock(), rec.stereo ? defined : [], rec.stereo);
        // racemate / relative configuration: non-standard InChI with /s3 (racemic) or /s2 (relative) for the CSV,
        // since a SMILES cannot carry it
        if (rec.stereo) rec.inchiStereo = mol.get_inchi(rec.stereo === 'rac' ? '-SRac' : '-SRel');
        // extended SMILES (CXSMILES) of the written record, i.e. with the stereo group, without coordinates
        const back = rdkit.get_mol(rec.molblock);
        try { rec.cxsmiles = withoutCoordinates(back ? back.get_cxsmiles() : rec.smiles); } finally { if (back) back.delete(); }
        if (!rec.inchikey) rec.error = 'no InChI could be calculated';
      } catch (e) {
        rec.error = `RDKit: ${e.message}`;
      } finally {
        if (mol) mol.delete(); if (kek) kek.delete();
      }
      out.push(rec);
    });
  }
  return out;
}

function withoutCoordinates(cx) {
  const m = String(cx).match(/^(\S+)\s+\|(.*)\|$/);
  if (!m) return String(cx).trim();
  const rest = m[2].replace(/^\([^)]*\),?/, '');
  return rest ? `${m[1]} |${rest}|` : m[1];
}

/** The note's reaction code for the registry ID: "IM_1" (spaces -> "_") */
const idPart = (s) => String(s || '').trim().replace(/\s+/g, '_');
/** Part of an ID made of [A-Za-z0-9._-] only: other characters -> "_" */
const safePart = (s) => String(s || '').trim().replace(/\s+/g, '_').replace(/[^A-Za-z0-9._-]/g, '_');
/** "10.1021/jacs.6c08636" -> "jacs.6c08636" (the suffix names the paper within the depositor's records) */
const doiPart = (doi) => safePart(String(doi || '').replace(/^10\.\d+\//, ''));

const ID_SCHEMES = {
  article: 'paper + compound number (PREFIX-jacs.6c08636-4a)',
  reaction: 'reaction code + product (PREFIX-IM_1-P1)',
};

/** Registry ID of a product; '' when the article scheme has no compound number */
function registryId(p, inputs) {
  if (inputs.idScheme === 'reaction') return `${inputs.prefix}-${idPart(p.stem || p.note.basename)}-P${p.index || 1}`;
  return p.number ? `${inputs.prefix}-${doiPart(inputs.doi)}-${safePart(p.number)}` : '';
}

/**
 * Records for the dialog and the files: registry ID, ASCII name, comment, status. Duplicates — the same InChIKey with
 * the same stereo meaning (absolute / racemic / relative / none), the same registry ID and the same name — are merged
 * into the first one. The standard InChIKey does not tell rac- and rel- from the drawn (absolute) structure, so these
 * stay separate records; the same structure and meaning with another registry ID or name is kept too, with the
 * conflict in the report. inputs = { prefix, doi, pmids, hold, idScheme: 'article' (default) | 'reaction' }.
 */
function makeRecords(products, inputs) {
  const article = inputs.idScheme !== 'reaction';
  const records = []; const byKey = new Map(); const byId = new Map();
  for (const p of products) {
    const id = registryId(p, inputs);
    const regId = id || `${inputs.prefix}-${doiPart(inputs.doi)}-?`;
    const rec = { ...p, regId, status: 'ok', reasons: [...(p.warnings || [])], mergedInto: null, alsoIn: [] };
    const fail = (why) => { rec.status = 'error'; rec.reasons.unshift(why); };
    if (article && !p.number && !p.error) fail(p.index > 1 ? 'no compound number for this product — write all numbers in num_in_article:: (e.g. 4a, 4b)' : 'no num_in_article:: — the registry ID is built from the compound number');
    else if (article && p.number && !isAscii(p.number)) fail('compound number is not ASCII');
    else if (!article && (!isAscii(regId) || /\s/.test(regId))) fail('registry ID is not ASCII — rename the ChemDraw file');
    if (p.error) fail(p.error);
    if (rec.status !== 'error') {
      const key = `${p.inchikey}|${p.stereoMeaning || 'none'}`;
      const first = byKey.get(key);
      const sameName = first && String(first.name || '').trim() === String(p.name || '').trim();
      // the paper scheme: the registry ID is the compound number, so another number is a conflict; the reaction
      // scheme gives every reaction its own ID, so there the same product made twice is merged as before
      const sameId = first && (!article || first.regId === regId);
      if (first && sameId && sameName) {
        first.alsoIn.push(p.stem || p.note.basename);
        rec.status = 'merged'; rec.mergedInto = first.regId; rec.reasons.unshift(`same structure as ${first.regId} — merged`);
      } else if (byId.has(regId) && byId.get(regId).inchikey !== p.inchikey) {
        fail(`registry ID ${regId} already used by another structure (${byId.get(regId).note.basename}) — check num_in_article::`);
      } else if (byId.has(regId)) {
        fail(`registry ID ${regId} already used for this structure with another stereo meaning (${byId.get(regId).note.basename}: ${byId.get(regId).stereoMeaning}, here: ${p.stereoMeaning}) — give each its own compound number`);
      } else {
        if (first) {
          const what = !sameId ? `registry ID (${first.regId} / ${regId})` : `name ("${first.name || ''}" / "${p.name || ''}")`;
          const why = `same structure and stereo as ${first.note.basename}, but another ${what} — both kept; check`;
          rec.reasons.unshift(why); first.reasons.push(`same structure and stereo as ${p.note.basename}, but another ${what} — both kept; check`);
          if (first.status === 'ok') first.status = 'warn';
        } else byKey.set(key, rec);
        byId.set(regId, rec);
      }
    }
    const name = toAscii(p.name);
    rec.nameAscii = name.text;
    if (!p.name) rec.reasons.push('no Name:: — the record has no name');
    else if (name.dropped.length) rec.reasons.push(`name: characters removed (${name.dropped.join(' ')})`);
    else if (name.changed) rec.reasons.push('name converted to ASCII');
    if (!article && !p.number) rec.reasons.push('no num_in_article:: (compound number)');
    if (p.stereo === 'rac') rec.reasons.push('racemate: written with relative stereo (STERAC) and "Racemic." in the comment');
    if (p.stereo === 'rel') rec.reasons.push('relative configuration: written with STEREL');
    if (rec.status === 'ok' && rec.reasons.length) rec.status = 'warn';
    records.push(rec);
  }
  // comments last: they name the other notes of merged duplicates (reaction codes only in the reaction scheme)
  for (const rec of records) {
    const parts = [];
    parts.push(`${rec.number ? `Compound ${rec.number}` : 'Compound'} in doi:${inputs.doi}.`);
    if (!article) parts.push(`Prepared in reaction ${rec.stem || rec.note.basename}${rec.alsoIn.length ? ` (also in ${rec.alsoIn.join(', ')})` : ''}.`);
    if (rec.stereo === 'rac') parts.push('Racemic.');
    if (rec.stereo === 'rel') parts.push('Relative configuration.');
    rec.comment = toAscii(parts.join(' ')).text;
    rec.include = rec.status === 'ok' || rec.status === 'warn';
  }
  return records;
}

module.exports = { collectProducts, makeRecords, registryId, ID_SCHEMES, checkInputs, normaliseDoi, stereoMark, withStereoGroup, DOI_RE };
