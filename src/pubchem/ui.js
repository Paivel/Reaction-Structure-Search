'use strict';
// Obsidian side of the PubChem export: commands, one dialog (inputs + draft table), settings.
// The plugin writes files only; the user uploads them in PubChem Submissions.

const { Modal, Notice, Setting } = require('obsidian');
const fs = require('fs');
const path = require('path');
const { selectNotes } = require('../../shared/obsidian/dataview-select.js');
const { newRunFolder } = require('../run-folder.js');
const { collectProducts, makeRecords, checkInputs, ID_SCHEMES } = require('./records.js');
const W = require('./writers.js');

const PUBCHEM_DEFAULTS = { prefix: '', idScheme: 'article', outputFolder: 'Export/PubChem', lastExportPrefix: '', lastExportScheme: '', perNote: {} };
const today = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };

function registerPubchemExport(plugin, core) {
  plugin.settings.pubchem = Object.assign({}, PUBCHEM_DEFAULTS, plugin.settings.pubchem || {});
  plugin.settings.pubchem.perNote = Object.assign({}, (plugin.settings.pubchem || {}).perNote || {});
  plugin.addCommand({ id: 'pubchem-export-table', name: 'Export products to PubChem from current table', callback: () => start(plugin, core, 'table', 'export') });
  plugin.addCommand({ id: 'pubchem-export-note', name: 'Export products of current note to PubChem', callback: () => start(plugin, core, 'note', 'export') });
}

async function start(plugin, core, mode, action) {
  const app = plugin.app;
  const active = app.workspace.getActiveFile();
  if (!active || active.extension !== 'md') { new Notice('Open a note with a Dataview table of reaction notes (or a reaction note).'); return; }
  let files; let source;
  try {
    if (mode === 'note') { files = [active]; source = `note ${active.basename}`; }
    else {
      const selection = await selectNotes(app, active);
      files = selection.notes.map((n) => n.file).filter(Boolean);
      source = `${selection.source === 'dataview' ? 'Dataview query' : 'table'} in ${active.basename}: ${files.length} note(s)`
        + (selection.missing.length ? `; missing: ${selection.missing.join(', ')}` : '');
      if (!files.length) throw new Error('No reaction notes were found.');
    }
  } catch (e) { new Notice(`PubChem export: ${e.message}`, 12000); return; }
  const notice = new Notice('PubChem export: reading notes and ChemDraw files…', 0);
  try {
    const chemistry = await plugin.getChemistry();
    const { cdxDir } = plugin.searchPaths();
    const listed = core.listChemDrawFiles(cdxDir);
    const chemFiles = listed.files.map((p) => ({ path: p }));
    const notes = [];
    for (const f of files) notes.push({ path: f.path, basename: f.basename, text: await app.vault.read(f) });
    const products = collectProducts({ notes, files: chemFiles, readFile: (p) => fs.readFileSync(p), core, chemistry, rdkit: chemistry.rdkit, settings: plugin.settings.ord || {} });
    notice.hide();
    new PubchemExportModal(app, plugin, { active, source, products, chemistry }).open();
  } catch (e) {
    notice.hide();
    console.error('PubChem export', e);
    new Notice(`PubChem export failed: ${e.message}`, 15000);
  }
}

function outputDir(plugin) {
  const { vaultBase } = plugin.searchPaths();
  return { vaultBase, dir: path.join(vaultBase, ...String(plugin.settings.pubchem.outputFolder || 'Export/PubChem').split('/').filter(Boolean)) };
}
const scheme = (s) => (s && s.idScheme === 'reaction' ? 'reaction' : 'article');
const rel = (vaultBase, p) => path.relative(vaultBase, p).split(path.sep).join('/');

/** RDKit's picture as an <svg> element: parsed as an SVG document (not inserted as HTML), scripts and foreign
 * content removed, imported into the document of `host`; null when the text is not an SVG picture. */
function svgElement(text, host) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== 'svg' || doc.getElementsByTagName('parsererror').length) return null;
  for (const el of Array.from(root.querySelectorAll('script, foreignObject'))) el.remove();
  return host.ownerDocument.importNode(root, true);
}

class PubchemExportModal extends Modal {
  constructor(app, plugin, ctx) { super(app); this.plugin = plugin; this.ctx = ctx; this.svgCache = new Map(); this.excluded = new Set(); }

  onOpen() {
    const { contentEl, modalEl } = this;
    modalEl.addClass('rss-pubchem-dialog');
    contentEl.empty();
    const s = this.plugin.settings.pubchem;
    const remembered = s.perNote[this.ctx.active.path] || {};
    this.values = { doi: remembered.doi || '', pmid: remembered.pmid || '', hold: remembered.hold || '', prefix: remembered.prefix || s.prefix || '' };
    contentEl.createEl('h2', { text: 'PubChem export' });
    contentEl.createEl('p', { cls: 'setting-item-description', text: `Source: ${this.ctx.source}. Products of the reaction schemes only; the files are uploaded by you in PubChem Submissions.` });
    const field = (name, desc, key, placeholder, type = 'text') => new Setting(contentEl).setName(name).setDesc(desc).addText((t) => {
      t.inputEl.type = type;
      t.setPlaceholder(placeholder).setValue(this.values[key]).onChange((v) => { this.values[key] = v.trim(); this.refresh(); });
    });
    field('Paper DOI', 'Required. A pasted https://doi.org/… link is shortened to the DOI.', 'doi', '10.1021/…');
    field('PubMed ID (optional)', '', 'pmid', '');
    field('Hold until (optional)', 'Records stay private until this date (at most one year ahead); empty = public when you commit the submission.', 'hold', 'YYYY-MM-DD', 'date');
    field('Registry-ID prefix', `Part of every registry ID, e.g. your lab code. Keep it the same for later updates. IDs: ${ID_SCHEMES[scheme(s)]} (Settings → PubChem export).`, 'prefix', 'LAB');
    this.messageEl = contentEl.createDiv({ cls: 'rss-pubchem-message' });
    this.summaryEl = contentEl.createDiv({ cls: 'setting-item-description' });
    this.tableEl = contentEl.createDiv({ cls: 'rss-pubchem-table-wrap' });
    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    buttons.createEl('button', { text: 'Cancel' }).addEventListener('click', () => this.close());
    buttons.createEl('button', { text: 'Copy table' }).addEventListener('click', () => this.copyTable());
    this.exportButton = buttons.createEl('button', { text: 'Export SDF + CSV', cls: 'mod-cta' });
    this.exportButton.addEventListener('click', () => this.export());
    this.refresh();
  }

  refresh() {
    const input = { ...checkInputs(this.values), idScheme: scheme(this.plugin.settings.pubchem) };
    this.input = input;
    // IDs and comments need a prefix and DOI; the table is shown with placeholders until they are valid
    this.records = makeRecords(this.ctx.products, { ...input, prefix: input.prefix || 'PREFIX', doi: input.doi || '…' });
    for (const r of this.records) if (this.excluded.has(r.regId)) r.include = false;
    this.messageEl.empty();
    for (const e of input.errors) this.messageEl.createDiv({ text: `❌ ${e}` });
    const s = this.plugin.settings.pubchem;
    if (s.lastExportPrefix && input.prefix && input.prefix !== s.lastExportPrefix) {
      this.messageEl.createDiv({ text: `⚠️ The last export used the prefix "${s.lastExportPrefix}": a new prefix gives new registry IDs, so PubChem adds new records instead of updating the old ones.` });
    }
    if (s.lastExportScheme && s.lastExportScheme !== input.idScheme) {
      this.messageEl.createDiv({ text: '⚠️ The registry-ID format changed since the last export: records already deposited get new IDs, so PubChem adds new records instead of updating them.' });
    }
    const count = (st) => this.records.filter((r) => r.status === st).length;
    const notes = new Set(this.ctx.products.map((p) => p.note.path)).size;
    const ticked = this.records.filter((r) => r.include).length;
    this.summaryEl.setText(`${this.records.length} product(s) from ${notes} note(s): ${count('ok')} ready, ${count('warn')} with warnings, ${count('error')} not exportable${count('merged') ? `, ${count('merged')} duplicate(s) merged` : ''}; ${ticked} ticked.`);
    this.renderTable();
    this.exportButton.disabled = Boolean(input.errors.length) || !ticked;
  }

  svgFor(rec) {
    if (!rec.smiles) return '';
    if (!this.svgCache.has(rec.smiles)) {
      let svg = '';
      let mol = null;
      try { mol = this.ctx.chemistry.moleculeFromSmiles(rec.smiles); svg = this.ctx.chemistry.svg(mol); } catch { svg = ''; } finally { if (mol) mol.delete(); }
      this.svgCache.set(rec.smiles, svg);
    }
    return this.svgCache.get(rec.smiles);
  }

  renderTable() {
    this.tableEl.empty();
    const table = this.tableEl.createEl('table', { cls: 'rss-pubchem-table' });
    const head = table.createEl('thead').createEl('tr');
    for (const h of ['✓', 'Structure', 'Registry ID', 'Name', 'No.', 'InChIKey', 'Status', 'Note']) head.createEl('th', { text: h });
    const body = table.createEl('tbody');
    for (const r of this.records) {
      const tr = body.createEl('tr', { cls: `rss-pubchem-${r.status}` });
      const box = tr.createEl('td').createEl('input', { type: 'checkbox' });
      box.checked = r.include;
      box.disabled = r.status === 'error' || r.status === 'merged';
      box.addEventListener('change', () => { if (box.checked) this.excluded.delete(r.regId); else this.excluded.add(r.regId); this.refresh(); });
      const pic = tr.createEl('td', { cls: 'rss-pubchem-structure' });
      const svg = this.svgFor(r);
      const svgEl = svg ? svgElement(svg, pic) : null;
      if (svgEl) pic.createDiv().appendChild(svgEl);
      tr.createEl('td', { text: r.regId, cls: 'rss-pubchem-mono rss-pubchem-id' });
      const name = tr.createEl('td', { text: r.nameAscii || '—' });
      if (r.name && r.name !== r.nameAscii) name.title = `original: ${r.name}`;
      tr.createEl('td', { text: r.number || '' });
      tr.createEl('td', { text: r.inchikey || '', cls: 'rss-pubchem-mono' });
      const icon = { ok: '✅ ready', warn: '⚠️', error: '❌', merged: '↪ merged' }[r.status];
      tr.createEl('td', { text: [icon, ...r.reasons].join(' ') });
      const link = tr.createEl('td').createEl('a', { text: r.note.basename, href: '#' });
      link.addEventListener('click', (e) => { e.preventDefault(); this.app.workspace.openLinkText(r.note.path, '', true); });
    }
  }

  copyTable() {
    const rows = [['include', 'registry_id', 'name', 'number', 'inchi_key', 'smiles', 'status', 'reasons', 'note']];
    for (const r of this.records) rows.push([r.include ? 'yes' : 'no', r.regId, r.nameAscii, r.number || '', r.inchikey || '', r.smiles || '', r.status, r.reasons.join('; '), r.note.basename]);
    const text = rows.map((row) => row.map((v) => String(v).replace(/[\t\n]+/g, ' ')).join('\t')).join('\n');
    navigator.clipboard.writeText(text).then(() => new Notice('Table copied.'), () => new Notice('Could not copy the table.'));
  }

  async export() {
    const input = { ...checkInputs(this.values), idScheme: scheme(this.plugin.settings.pubchem) };
    if (input.errors.length) { new Notice(input.errors.join(' ')); return; }
    const records = makeRecords(this.ctx.products, input);
    for (const r of records) if (this.excluded.has(r.regId)) r.include = false;
    const chosen = records.filter((r) => r.include);
    if (!chosen.length) { new Notice('No record is ticked.'); return; }
    const { vaultBase, dir: root } = outputDir(this.plugin);
    try {
      const dir = newRunFolder(root);
      const base = W.freeBase(dir, `${this.ctx.active.basename}_${today()}`, ['.sdf', '_pubchem.csv', '_structures.tsv', '_report.txt'], fs.existsSync, path.join);
      const out = {
        sdf: path.join(dir, `${base}.sdf`), csv: path.join(dir, `${base}_pubchem.csv`),
        tsv: path.join(dir, `${base}_structures.tsv`), report: path.join(dir, `${base}_report.txt`),
      };
      fs.writeFileSync(out.sdf, W.toSdf(chosen, input), 'ascii');
      fs.writeFileSync(out.csv, W.toCsv(chosen, input), 'ascii');
      fs.writeFileSync(out.tsv, W.toTsv(chosen, input), 'utf8');
      const written = Object.values(out).map((p) => rel(vaultBase, p));
      fs.writeFileSync(out.report, W.report(records, input, written.slice(0, 3)), 'utf8');
      const s = this.plugin.settings.pubchem;
      s.perNote[this.ctx.active.path] = { doi: input.doi, pmid: this.values.pmid, hold: input.hold, prefix: input.prefix };
      if (!s.prefix) s.prefix = input.prefix;
      s.lastExportPrefix = input.prefix;
      s.lastExportScheme = input.idScheme;
      await this.plugin.saveSettings();
      this.showDone(written, chosen.length);
    } catch (e) {
      console.error('PubChem export', e);
      new Notice(`PubChem export failed: ${e.message}`, 15000);
    }
  }

  showDone(written, n) {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'PubChem export' });
    contentEl.createEl('p', { text: `${n} record(s) written:` });
    const ul = contentEl.createEl('ul');
    for (const f of written) ul.createEl('li', { text: f, cls: 'rss-pubchem-mono' });
    const steps = contentEl.createEl('ol');
    for (const line of W.NEXT_STEPS.slice(1, 5)) steps.createEl('li', { text: line.replace(/^\d\.\s*/, '') });
    contentEl.createEl('p', { cls: 'setting-item-description', text: W.NEXT_STEPS[5] });
    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    buttons.createEl('button', { text: 'Close', cls: 'mod-cta' }).addEventListener('click', () => this.close());
  }

  onClose() { this.contentEl.empty(); }
}

function addPubchemSettings(tab) {
  const { containerEl, plugin } = tab;
  const s = plugin.settings.pubchem;
  new Setting(containerEl).setName('PubChem export').setHeading();
  containerEl.createEl('p', {
    cls: 'setting-item-description',
    text: 'Command "Export products to PubChem from current table" writes the products of the reaction notes in a Dataview table as files for PubChem Submissions (SDF + PubChem CSV). Nothing is uploaded by the plugin.',
  });
  new Setting(containerEl).setName('Registry-ID prefix')
    .setDesc(`ASCII letters/digits, e.g. a lab code; part of every registry ID (PREFIX-jacs.6c08636-4a). Changing it after a deposition creates new records instead of updating them.${s.lastExportPrefix ? ` Last export used "${s.lastExportPrefix}".` : ''}`)
    .addText((t) => t.setPlaceholder('LAB').setValue(s.prefix || '').onChange(async (v) => {
      s.prefix = v.trim();
      if (s.lastExportPrefix && s.prefix && s.prefix !== s.lastExportPrefix) new Notice(`The last PubChem export used "${s.lastExportPrefix}": a new prefix gives new registry IDs.`, 8000);
      await plugin.saveSettings();
    }));
  new Setting(containerEl).setName('Registry IDs')
    .setDesc('How the registry ID (PUBCHEM_EXT_DATASOURCE_REGID) is built. PubChem shows it on the record page and replaces a record when the same ID is uploaded again, so keep the format once records are deposited.')
    .addDropdown((d) => {
      for (const [k, v] of Object.entries(ID_SCHEMES)) d.addOption(k, v);
      d.setValue(scheme(s)).onChange(async (v) => {
        s.idScheme = v;
        if (s.lastExportScheme && v !== s.lastExportScheme) new Notice('The last PubChem export used the other format: deposited records would get new registry IDs.', 8000);
        await plugin.saveSettings();
      });
    });
  new Setting(containerEl).setName('Output folder').setDesc('Vault folder for the PubChem files.')
    .addText((t) => t.setPlaceholder('Export/PubChem').setValue(s.outputFolder || '').onChange(async (v) => { s.outputFolder = v.trim(); await plugin.saveSettings(); }));
}

module.exports = { registerPubchemExport, addPubchemSettings, PubchemExportModal, PUBCHEM_DEFAULTS };
