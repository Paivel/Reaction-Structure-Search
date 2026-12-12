'use strict';
// Obsidian side of the ORD export: commands, export dialog, report window, settings section.

const { Modal, Notice, Setting } = require('obsidian');
const fs = require('fs');
const path = require('path');
const { selectNotes } = require('../../shared/obsidian/dataview-select.js');
const { collectRecords, makeDataset, writeDataset } = require('./export.js');
const { DEFAULT_FIELDS } = require('./record.js');

const { newRunFolder } = require('../run-folder.js');
const ORD_DEFAULTS = { outputFolder: 'Export/ORD', pbtxt: false, defaultRole: 'REAGENT', includeProcedure: false, includeNotebookCodes: false, fieldNames: {} };
// Name, e-mail, ORCID … are kept on this computer (browser storage of Obsidian), not in the
// plugin's data.json: the vault and its settings are meant to be shared or published.
const AUTHOR_KEYS = ['authorName', 'authorEmail', 'orcid', 'organization', 'city'];
const authorStorageKey = (app) => `reaction-structure-search:ord-author:${app.vault.getName ? app.vault.getName() : ''}`;

function loadAuthor(app) {
  try { return JSON.parse(window.localStorage.getItem(authorStorageKey(app)) || '{}') || {}; } catch { return {}; }
}
function saveAuthor(app, author) {
  try { window.localStorage.setItem(authorStorageKey(app), JSON.stringify(author)); } catch (e) { console.warn('ORD export: could not save the author details', e); }
}

/** Settings used by the export: shared options from data.json + the author from this computer */
function ordSettings(plugin) {
  return Object.assign({}, plugin.settings.ord, plugin.ordAuthor);
}

function registerOrdExport(plugin, core) {
  const saved = plugin.settings.ord || {};
  plugin.settings.ord = Object.assign({}, ORD_DEFAULTS, saved);
  plugin.settings.ord.fieldNames = Object.assign({}, saved.fieldNames || {});
  plugin.ordAuthor = loadAuthor(plugin.app);
  // author details found in data.json (older setup): move them to this computer
  if (AUTHOR_KEYS.some((k) => saved[k])) {
    for (const k of AUTHOR_KEYS) { if (saved[k] && !plugin.ordAuthor[k]) plugin.ordAuthor[k] = saved[k]; delete plugin.settings.ord[k]; }
    saveAuthor(plugin.app, plugin.ordAuthor);
    plugin.saveSettings();
  }
  plugin.addCommand({ id: 'ord-export-table', name: 'Export ORD dataset from current table', callback: () => startExport(plugin, core, 'table') });
  plugin.addCommand({ id: 'ord-export-note', name: 'Export current note to ORD', callback: () => startExport(plugin, core, 'note') });
}

async function startExport(plugin, core, mode) {
  const app = plugin.app;
  const active = app.workspace.getActiveFile();
  if (!active || active.extension !== 'md') { new Notice('Open a reaction note, or a note with a Dataview table of reaction notes.'); return; }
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
  } catch (e) { new Notice(`ORD export: ${e.message}`, 12000); return; }
  new OrdExportModal(app, plugin, { name: active.basename, source, count: files.length }, (options) => runExport(plugin, core, files, options)).open();
}

async function runExport(plugin, core, files, options) {
  const app = plugin.app; const s = ordSettings(plugin);
  const notice = new Notice('ORD export: reading notes and ChemDraw files…', 0);
  try {
    const chemistry = await plugin.getChemistry();
    const { cdxDir, vaultBase } = plugin.searchPaths();
    const listed = core.listChemDrawFiles(cdxDir);
    const chemFiles = listed.files.map((p) => ({ path: p, mtime: fs.statSync(p).mtimeMs }));
    const notes = [];
    for (const f of files) notes.push({ path: f.path, basename: f.basename, text: await app.vault.read(f) });
    const results = collectRecords({ notes, files: chemFiles, readFile: (p) => fs.readFileSync(p), core, chemistry, settings: s, options, now: new Date() });
    notice.hide();
    const outDir = path.join(vaultBase, ...String(s.outputFolder || 'Export/ORD').split('/').filter(Boolean));
    let runDir = null; // one numbered subfolder per export; a draft written afterwards goes next to it
    const write = (draft) => {
      const { dataset, errors } = makeDataset(results, { name: options.name, description: options.description, draft });
      if (errors.length) throw new Error(errors.join('; '));
      return writeDataset(dataset, {
        dir: runDir || (runDir = newRunFolder(outDir)), baseName: draft ? `${options.name}_draft` : options.name, pbtxt: s.pbtxt,
        writeFile: (p, t) => fs.writeFileSync(p, t, 'utf8'), exists: (p) => fs.existsSync(p), mkdir: (d) => fs.mkdirSync(d, { recursive: true }),
      }).map((p) => path.relative(vaultBase, p).split(path.sep).join('/'));
    };
    let written = [];
    const valid = results.filter((r) => r.reaction && !r.errors.length);
    if (valid.length) written = write(false);
    new OrdReportModal(app, results, written, listed.duplicates, () => write(true)).open();
  } catch (e) {
    notice.hide();
    console.error('ORD export', e);
    new Notice(`ORD export failed: ${e.message}`, 15000);
  }
}

class OrdExportModal extends Modal {
  constructor(app, plugin, info, onExport) { super(app); this.plugin = plugin; this.info = info; this.onExport = onExport; }

  onOpen() {
    const { contentEl } = this; const s = ordSettings(this.plugin);
    contentEl.createEl('h2', { text: 'Export to the Open Reaction Database (ORD)' });
    contentEl.createEl('p', { cls: 'setting-item-description', text: `Source: ${this.info.source}` });
    const values = { name: this.info.name, description: '', doi: '', publicationUrl: '', includeProcedure: Boolean(this.plugin.settings.ord.includeProcedure) };
    new Setting(contentEl).setName('Dataset name').addText((t) => t.setValue(values.name).onChange((v) => { values.name = v; }));
    new Setting(contentEl).setName('Description').setDesc('Required by ORD. A sentence on how the stereochemistry was taken from the drawings is added.')
      .addTextArea((t) => t.setPlaceholder('Reactions from …').onChange((v) => { values.description = v; }));
    new Setting(contentEl).setName('DOI of the paper (optional)').addText((t) => t.setPlaceholder('10.1021/…').onChange((v) => { values.doi = v.trim(); }));
    new Setting(contentEl).setName('Publication URL (optional)').addText((t) => t.onChange((v) => { values.publicationUrl = v.trim(); }));
    new Setting(contentEl).setName('Include procedure text').setDesc('The Procedure section of each note.')
      .addToggle((t) => t.setValue(values.includeProcedure).onChange(async (v) => {
        values.includeProcedure = v;
        this.plugin.settings.ord.includeProcedure = v; // remembered for the next export
        await this.plugin.saveSettings();
      }));
    const who = [s.authorName, s.authorEmail].filter(Boolean).join(', ');
    contentEl.createEl('p', {
      cls: 'setting-item-description',
      text: who
        ? `Author written into every record: ${who}. ORD requires the e-mail; it becomes public when the dataset is published. No file paths or computer names are written.`
        : 'Set your name and e-mail in Settings → Reaction Structure Search → ORD export first (ORD requires the e-mail; it becomes public when the dataset is published).',
    });
    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    buttons.createEl('button', { text: 'Cancel' }).addEventListener('click', () => this.close());
    const go = buttons.createEl('button', { text: 'Export', cls: 'mod-cta' });
    go.addEventListener('click', async () => {
      if (!values.name.trim()) { new Notice('Enter a dataset name.'); return; }
      if (!values.description.trim()) { new Notice('Enter a description (required by ORD).'); return; }
      this.close();
      await this.onExport(values);
    });
  }

  onClose() { this.contentEl.empty(); }
}

class OrdReportModal extends Modal {
  constructor(app, results, written, duplicates, writeDraft) {
    super(app); this.results = results; this.written = written; this.duplicates = duplicates; this.writeDraft = writeDraft;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: 'ORD export' });
    const ok = this.results.filter((r) => r.reaction && !r.errors.length && !r.warnings.length);
    const warn = this.results.filter((r) => r.reaction && !r.errors.length && r.warnings.length);
    const bad = this.results.filter((r) => r.errors.length || !r.reaction);
    contentEl.createEl('p', { text: this.written.length ? `Written: ${this.written.join(', ')}` : 'No file written: no record passed the checks.' });
    if (this.duplicates && this.duplicates.length) {
      contentEl.createEl('p', { cls: 'setting-item-description', text: `Both .cdx and .cdxml exist for: ${this.duplicates.map((d) => d.used).join(', ')} — the newer file was used; keep only one.` });
    }
    const group = (title, items, show) => {
      if (!items.length) return;
      contentEl.createEl('h4', { text: `${title} (${items.length})` });
      const list = contentEl.createEl('ul');
      for (const r of items) {
        const li = list.createEl('li', { text: `${r.note.basename}${r.file ? ` — ${path.basename(r.file.path)}` : ''}` });
        const sub = li.createEl('ul');
        for (const line of show(r)) sub.createEl('li', { text: line });
      }
    };
    const roles = (r) => [
      ...(r.roles.length ? [`roles: ${r.roles.map((x) => `${x.name} = ${x.role.toLowerCase()}`).join('; ')}`] : []),
      ...r.roles.filter((x) => x.role === 'WORKUP').map((x) => `${x.name}: WORKUP — ${x.reason}`),
      ...(r.notes || []),
    ];
    group('✅ Exported', ok, roles);
    group('⚠️ Exported with warnings', warn, (r) => [...r.warnings, ...roles(r)]);
    group('❌ Not exported', bad, (r) => [...r.errors, ...r.warnings.map((w) => `warning: ${w}`), ...roles(r)]);
    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    if (bad.some((r) => r.reaction)) {
      buttons.createEl('button', { text: 'Export anyway as draft' }).addEventListener('click', () => {
        try {
          const files = this.writeDraft();
          new Notice(`Draft written: ${files.join(', ')}. Fix the records in the ORD editor before submitting.`, 12000);
          this.close();
        } catch (e) { new Notice(`Draft export failed: ${e.message}`, 12000); }
      });
    }
    buttons.createEl('button', { text: 'Close', cls: 'mod-cta' }).addEventListener('click', () => this.close());
  }

  onClose() { this.contentEl.empty(); }
}

function addOrdSettings(tab) {
  const { containerEl, plugin } = tab;
  const s = plugin.settings.ord;
  const save = () => plugin.saveSettings();
  new Setting(containerEl).setName('ORD export').setHeading();
  containerEl.createEl('p', {
    cls: 'setting-item-description',
    text: 'Commands "Export ORD dataset from current table" and "Export current note to ORD" write reactions as an Open Reaction Database dataset (protobuf JSON). Author name and e-mail are required by ORD and become public with the dataset.',
  });
  const author = plugin.ordAuthor;
  const personal = (name, desc, key, placeholder) => new Setting(containerEl).setName(name).setDesc(desc)
    .addText((t) => t.setPlaceholder(placeholder || '').setValue(author[key] || '').onChange((v) => { author[key] = v.trim(); saveAuthor(plugin.app, author); }));
  containerEl.createEl('p', { cls: 'setting-item-description', text: 'Your name, e-mail, ORCID, organization and city are stored only on this computer, not in the vault, so they are not shared with the vault.' });
  personal('Author name', 'Written as experimenter and record creator.', 'authorName', 'First Last');
  personal('Author e-mail', 'Required by ORD.', 'authorEmail', 'name@university.edu');
  personal('ORCID (optional)', 'Format 0000-0000-0000-0000.', 'orcid', '0000-0000-0000-0000');
  personal('Organization (optional)', '', 'organization', '');
  personal('City (optional)', '', 'city', '');
  new Setting(containerEl).setName('Output folder').setDesc('Vault folder for the dataset files.')
    .addText((t) => t.setPlaceholder('Export/ORD').setValue(s.outputFolder || '').onChange(async (v) => { s.outputFolder = v.trim(); await save(); }));
  new Setting(containerEl).setName('Include procedure text')
    .setDesc('Write the Procedure section of each note into the dataset (notes.procedure_details). Off by default; the choice can also be changed in the export window.')
    .addToggle((t) => t.setValue(Boolean(s.includeProcedure)).onChange(async (v) => { s.includeProcedure = v; await save(); }));
  new Setting(containerEl).setName('Include notebook codes')
    .setDesc('Write the ChemDraw file name and the note name of each reaction (e.g. IM_1) into the dataset (provenance.reaction_metadata). Optional in ORD; off by default, so your notebook numbering is not published.')
    .addToggle((t) => t.setValue(Boolean(s.includeNotebookCodes)).onChange(async (v) => { s.includeNotebookCodes = v; await save(); }));
  new Setting(containerEl).setName('Also write .pbtxt').setDesc('Protobuf text format, used by most ORD tools.')
    .addToggle((t) => t.setValue(Boolean(s.pbtxt)).onChange(async (v) => { s.pbtxt = v; await save(); }));
  new Setting(containerEl).setName('Default role for other components')
    .setDesc('Role of a component that is not a solvent, catalyst or reactant by the rules (see the plugin README).')
    .addDropdown((d) => d.addOption('REAGENT', 'Reagent').addOption('UNSPECIFIED', 'Unspecified').setValue(s.defaultRole || 'REAGENT')
      .onChange(async (v) => { s.defaultRole = v; await save(); }));
  new Setting(containerEl).setName('Field names').setDesc('Names of the inline fields in your reaction notes, if your template uses other names.');
  for (const [key, def] of Object.entries(DEFAULT_FIELDS)) {
    new Setting(containerEl).setName(key).setClass('rss-field-name')
      .addText((t) => t.setPlaceholder(def).setValue(s.fieldNames[key] || '').onChange(async (v) => {
        if (v.trim()) s.fieldNames[key] = v.trim(); else delete s.fieldNames[key];
        await save();
      }));
  }
}

module.exports = { registerOrdExport, addOrdSettings, ORD_DEFAULTS, OrdReportModal, OrdExportModal };
