'use strict';
// Files for PubChem Submissions (New Submission › Substances): SDF with PubChem tags, the same records as a
// PubChem spreadsheet (CSV, first row = tag names), a TSV for checking / the SI, and a report.

const TAGS = ['PUBCHEM_EXT_DATASOURCE_REGID', 'PUBCHEM_SUBSTANCE_SYNONYM', 'PUBCHEM_EXT_DATASOURCE_SMILES', 'PUBCHEM_EXT_DATASOURCE_INCHI', 'PUBCHEM_DOI',
  'PUBCHEM_PUBMED_ID', 'PUBCHEM_HOLD_UNTIL_DATE', 'PUBCHEM_SUBSTANCE_COMMENT'];

/** Data items of one record, in the order of the PubChem examples */
function tagValues(rec, inputs) {
  return [
    ['PUBCHEM_EXT_DATASOURCE_REGID', rec.regId],
    ['PUBCHEM_SUBSTANCE_SYNONYM', rec.nameAscii || ''],
    ['PUBCHEM_DOI', inputs.doi],
    ['PUBCHEM_PUBMED_ID', (inputs.pmids || []).join('\n')],
    ['PUBCHEM_HOLD_UNTIL_DATE', inputs.hold || ''],
    ['PUBCHEM_SUBSTANCE_COMMENT', rec.comment || ''],
  ].filter(([, v]) => v !== '');
}

/** One SD record: molblock with the registry ID as title, then the data items */
function sdRecord(molblock, items) {
  const lines = String(molblock).replace(/\r/g, '').split('\n');
  const end = lines.lastIndexOf('M  END');
  const mol = [items[0][1], ...lines.slice(1, end + 1)].join('\n');
  const data = items.map(([k, v]) => `> <${k}>\n${String(v).replace(/\n{2,}/g, '\n')}\n`).join('\n');
  return `${mol}\n${data}\n$$$$\n`;
}

function toSdf(records, inputs) {
  return records.map((r) => sdRecord(r.molblock, tagValues(r, inputs))).join('');
}

const csvCell = (v) => { const s = String(v == null ? '' : v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

function toCsv(records, inputs) {
  const rows = [TAGS];
  for (const r of records) {
    // exactly one structure per row: SMILES, or for a racemate / relative configuration an InChI with /s3 or /s2
    const inchi = r.stereo && r.inchiStereo ? r.inchiStereo : '';
    rows.push([r.regId, r.nameAscii || '', inchi ? '' : (r.kekule || ''), inchi, inputs.doi, (inputs.pmids || []).join('\n'), inputs.hold || '', r.comment || '']);
  }
  return `${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

// TSV with the first columns of the BChemXtractWeb export, for checking and the Supporting Information.
// Cells starting with = + - @ get a leading ' so spreadsheets do not read them as formulas.
const tsvCell = (v) => { const s = String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' '); return /^[=+\-@]/.test(s) ? `'${s}` : s; };
const TSV_HEAD = ['id', 'inchi_key', 'smiles', 'molecular_formula', 'inchi', 'iupac_name', 'extended_smiles', 'compound_number', 'note', 'doi'];

function toTsv(records, inputs) {
  const rows = [TSV_HEAD];
  for (const r of records) rows.push([r.regId, r.inchikey, r.smiles, r.formula, r.inchi, r.name || '', r.cxsmiles || '', r.number || '', r.note.basename, inputs.doi]);
  return `${rows.map((row) => row.map(tsvCell).join('\t')).join('\n')}\n`;
}

const NEXT_STEPS = [
  'Next steps (the plugin does not upload anything):',
  '1. Sign in to PubChem Submissions (linked from the PubChem home page). A new account is a test account: you can upload, validate and preview, but nothing becomes public until PubChem upgrades it to a full account.',
  '2. New Submission > Substances > upload the .sdf. In the _pubchem.csv racemates and relative configurations are given as InChI with /s3 or /s2 instead of SMILES; the .sdf is preferred because it keeps the drawn structure.',
  '3. Check the preview of a few records: structure, name, DOI, hold-until date.',
  '4. Commit the submission.',
  'A later upload with the same registry IDs replaces these records (new version); in PubChem Submissions, Substances > Substances In PubChem has Modify and Revoke for deposited records.',
];

function report(records, inputs, written) {
  const lines = [`PubChem export — doi:${inputs.doi}${inputs.hold ? `, hold until ${inputs.hold}` : ''}`, ''];
  if (written.length) lines.push(`Written: ${written.join(', ')}`, '');
  const group = (title, list) => {
    if (!list.length) return;
    lines.push(`${title} (${list.length})`);
    for (const r of list) lines.push(`  ${r.regId}  ${r.nameAscii || '(no name)'}  [${r.note.basename}]${r.reasons.length ? `\n    - ${r.reasons.join('\n    - ')}` : ''}`);
    lines.push('');
  };
  group('Exported', records.filter((r) => r.include && r.status === 'ok'));
  group('Exported with warnings', records.filter((r) => r.include && r.status === 'warn'));
  group('Left out by you', records.filter((r) => !r.include && (r.status === 'ok' || r.status === 'warn')));
  group('Merged duplicates', records.filter((r) => r.status === 'merged'));
  group('Not exportable', records.filter((r) => r.status === 'error'));
  lines.push(...NEXT_STEPS, '');
  return lines.join('\n');
}

/** Free file name: "<base>.ext", else "<base>_2.ext" … (files are never overwritten) */
function freeBase(dir, base, exts, exists, join) {
  const safe = String(base).replace(/[\\/:*?"<>|]/g, '_').trim() || 'PubChem';
  const taken = (b) => exts.some((e) => exists(join(dir, `${b}${e}`)));
  if (!taken(safe)) return safe;
  let i = 2; while (taken(`${safe}_${i}`)) i++;
  return `${safe}_${i}`;
}

module.exports = { TAGS, tagValues, toSdf, toCsv, toTsv, report, freeBase, NEXT_STEPS, sdRecord };
