"use strict";

const { Plugin, Modal, ItemView, PluginSettingTab, Setting, Notice, TFolder } = require("obsidian");
const fs = require("fs");
const path = require("path");
const { loadRDKit } = require('./vendor/rdkit.cjs');
const core = require('./core.js');
const { RDKitChemistry, ensureIndex, searchReactions, searchStructure } = core;
const { registerOrdExport, addOrdSettings } = require('./ord/ui.js');
const { registerPubchemExport, addPubchemSettings } = require('./pubchem/ui.js');
const { normalizeTag, addTag } = require('./tagging.js');

const RESULTS_VIEW_TYPE = "reaction-search-results";
const RESULTS_PAGE_SIZE = 50;
const RDKIT_PACKAGE_VERSION = "2025.3.4-1.0.0";

const DEFAULT_SETTINGS = {
  notesFolder: "",
  cdxFolder: "",
};

class ReactionSearchPlugin extends Plugin {
  async onload() {
    const saved = await this.loadData() || {};
    this.settings = { ...DEFAULT_SETTINGS, notesFolder: saved.notesFolder || "", cdxFolder: saved.cdxFolder || "", ord: saved.ord, pubchem: saved.pubchem };
    this.lastResultsPayload = null;
    this.rdkitPromise = null;

    this.registerView(RESULTS_VIEW_TYPE, (leaf) => new SearchResultsView(leaf, this));
    // queries are drawn in Reactio Draw (plugin "reactio-draw"), which calls openSearch()
    const open = () => this.openFromReactio();
    this.addRibbonIcon("search", "Search reaction journal (draw the query in Reactio Draw)", open);
    this.addCommand({ id: "show-reaction-search-results", name: "Show reaction search results", callback: () => this.showResultsView() });
    this.addCommand({ id: "rebuild-reaction-search-index", name: "Rebuild reaction search index", callback: () => this.rebuildIndexCommand() });
    this.addSettingTab(new SearchSettings(this.app, this));
    registerOrdExport(this, core);
    registerPubchemExport(this, core);
  }

  onunload() {
    // result tabs are left where the user put them (Obsidian's guidelines: no detaching of leaves on unload)
    if (core.clearIndexCache) core.clearIndexCache(); // the index kept in memory between searches
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  vaultBase() {
    const adapter = this.app.vault.adapter;
    return typeof adapter.getBasePath === "function" ? adapter.getBasePath() : adapter.basePath;
  }

  async getChemistry() {
    if (!this.rdkitPromise) {
      this.rdkitPromise = (async () => {
        const rdkit = await loadRDKit();
        if (!rdkit || typeof rdkit.get_mol !== "function") throw new Error("RDKit.js did not initialize correctly");
        return new RDKitChemistry(rdkit, RDKIT_PACKAGE_VERSION);
      })().catch((error) => {
        this.rdkitPromise = null;
        throw error;
      });
    }
    return this.rdkitPromise;
  }

  async ensureChemistry(statusElement) {
    if (statusElement) statusElement.setText("Loading the bundled local chemistry engine…");
    return this.getChemistry();
  }

  searchPaths() {
    const vaultBase = this.vaultBase();
    if (!vaultBase) throw new Error("A local desktop vault is required");
    const notesDir = path.resolve(vaultBase, this.settings.notesFolder || "");
    const cdxDir = path.resolve(vaultBase, this.settings.cdxFolder || "");
    if (!fs.existsSync(notesDir) || !fs.statSync(notesDir).isDirectory()) throw new Error(`Markdown folder not found: ${this.settings.notesFolder || "/"}`);
    if (!fs.existsSync(cdxDir) || !fs.statSync(cdxDir).isDirectory()) throw new Error(`ChemDraw folder not found: ${this.settings.cdxFolder || "/"}`);
    return {
      vaultBase,
      notesDir,
      cdxDir,
      indexPath: path.join(vaultBase, ".reaction-index", "reaction-index-js.json"),
    };
  }

  async getCurrentIndex(chemistry, onProgress) {
    const result = await ensureIndex({ ...this.searchPaths(), chemistry, onProgress });
    this.warnDuplicates(result.index);
    return result;
  }

  // A_141.cdx and A_141.cdxml together: only the newer one is searched
  warnDuplicates(index) {
    const duplicates = (index && index.duplicates) || [];
    if (!duplicates.length) return;
    const key = JSON.stringify(duplicates);
    if (this.lastDuplicateWarning === key) return;
    this.lastDuplicateWarning = key;
    const list = duplicates.slice(0, 5).map((item) => `${item.used} (ignored: ${item.ignored.join(", ")})`).join("; ");
    const more = duplicates.length > 5 ? ` and ${duplicates.length - 5} more` : "";
    new Notice(`Both .cdx and .cdxml exist for the same reaction; the newer file is searched: ${list}${more}. Keep only one of them.`, 15000);
  }

  async rebuildIndexCommand() {
    try {
      const paths = this.searchPaths();
      await fs.promises.rm(paths.indexPath, { force: true });
      const chemistry = await this.ensureChemistry();
      const { index } = await this.getCurrentIndex(chemistry);
      const reactions = index.files.reduce((sum, file) => sum + file.reactions.length, 0);
      new Notice(`Reaction index rebuilt: ${index.files.length} files, ${reactions} reactions.`);
    } catch (error) {
      new Notice(`Unable to rebuild reaction index: ${error.message}`);
    }
  }

  /** Search dialog for a query from any drawing tool: source = { label, getSmiles: async () => SMILES or reaction SMILES } */
  openSearch(source) {
    if (!source || typeof source.getSmiles !== "function") throw new Error("openSearch needs { label, getSmiles }");
    new SearchModal(this.app, this, source).open();
  }

  async openFromReactio() {
    const reactio = this.app.plugins && this.app.plugins.getPlugin && this.app.plugins.getPlugin("reactio-draw");
    if (!reactio) { new Notice("Enable the Reactio Draw plugin to draw a search query."); return; }
    const view = reactio.activeView && reactio.activeView();
    if (view) { view.search(); return; }
    await reactio.openView();
    new Notice("Draw the structure or reaction, then press the search button at the top of the drawing tab.");
  }

  async showResults(payload) {
    this.lastResultsPayload = payload;
    const view = await this.showResultsView();
    view.setResults(payload);
  }

  async showResultsView() {
    let leaf = this.app.workspace.getLeavesOfType(RESULTS_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeaf("tab");
      await leaf.setViewState({ type: RESULTS_VIEW_TYPE, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
    return leaf.view;
  }
}

function appendSvg(parent, value) {
  if (!value) return;
  const documentValue = new DOMParser().parseFromString(value, "image/svg+xml");
  const svg = documentValue.documentElement;
  if (svg && svg.nodeName.toLowerCase() === "svg") parent.appendChild(document.importNode(svg, true));
}

function renderReactionSide(parent, items) {
  const side = parent.createDiv({ cls: "rss-reaction-side" });
  items.forEach((item, index) => {
    if (index) side.createSpan({ text: "+", cls: "rss-reaction-plus" });
    const molecule = side.createDiv({ cls: "rss-reaction-molecule" });
    appendSvg(molecule, item.svg);
    molecule.createDiv({ text: item.smiles, cls: "rss-result-smiles" });
  });
}

// Checkbox on a result card: picks its note for "Add tag" (several hits of one note share it).
function renderPick(parent, hit, selection, onChange) {
  const row = parent.createEl("label", { cls: "rss-result-pick" });
  const box = row.createEl("input", { type: "checkbox" });
  row.createSpan({ text: "select" });
  if (!hit.note) { box.disabled = true; return; }
  box.checked = selection.has(hit.note);
  box.dataset.note = hit.note;
  box.addEventListener("change", () => { if (box.checked) selection.add(hit.note); else selection.delete(hit.note); onChange(); });
}

function renderHitCard(app, parent, hit, selection, onChange) {
  const card = parent.createDiv({ cls: "rss-result-card" });
  if (hit.reactants && hit.products) {
    card.addClass("rss-reaction-card");
    const reactionPreview = card.createDiv({ cls: "rss-reaction-preview" });
    renderReactionSide(reactionPreview, hit.reactants);
    reactionPreview.createDiv({ text: "→", cls: "rss-reaction-arrow" });
    renderReactionSide(reactionPreview, hit.products);
    const body = card.createDiv({ cls: "rss-result-body" });
    if (selection) renderPick(body, hit, selection, onChange);
    const link = body.createEl("button", { text: hit.note || hit.cdx, cls: "rss-result-link" });
    link.onclick = () => { if (hit.note) app.workspace.openLinkText(hit.note, "", true); };
    body.createDiv({ text: `reaction · step ${hit.step} · ${hit.cdx}`, cls: "rss-result-meta" });
    const unread = [...new Set([...hit.reactants, ...hit.products].flatMap((side) => side.uncertain || []))];
    if (unread.length) body.createDiv({ text: `⚠ label not interpreted (shown as *): ${unread.join(", ")}`, cls: "rss-result-warning" });
    return;
  }
  const preview = card.createDiv({ cls: "rss-result-preview" });
  appendSvg(preview, hit.svg);
  const body = card.createDiv({ cls: "rss-result-body" });
  if (selection) renderPick(body, hit, selection, onChange);
  const link = body.createEl("button", { text: hit.note || hit.cdx, cls: "rss-result-link" });
  link.onclick = () => { if (hit.note) app.workspace.openLinkText(hit.note, "", true); };
  body.createDiv({ text: `${hit.role}${hit.name ? ` (text: ${hit.name})` : ""} · ${hit.cdx}`, cls: "rss-result-meta" });
  body.createDiv({ text: hit.smiles, cls: "rss-result-smiles" });
  if (hit.uncertain && hit.uncertain.length) body.createDiv({ text: `⚠ label not interpreted (shown as *): ${hit.uncertain.join(", ")}`, cls: "rss-result-warning" });
}

class SearchResultsView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.payload = plugin.lastResultsPayload;
  }

  getViewType() { return RESULTS_VIEW_TYPE; }
  getDisplayText() { return "Reaction Search Results"; }
  getIcon() { return "search"; }
  async onOpen() { this.render(); }
  setResults(payload) { this.payload = payload; this.selection = new Set(); this.render(); }

  // Adds the tag typed in the toolbar to the front matter of every picked note.
  async tagSelected(rawTag) {
    const tag = normalizeTag(rawTag);
    if (!tag) { new Notice("Enter a tag: letters, digits, - _ / (not only digits), e.g. paper-2026"); return; }
    const notes = [...this.selection];
    if (!notes.length) { new Notice("Select result notes first"); return; }
    let added = 0; let had = 0; const missing = [];
    for (const notePath of notes) {
      const file = this.app.vault.getAbstractFileByPath(notePath);
      if (!file || file.extension !== "md") { missing.push(notePath); continue; }
      await this.app.fileManager.processFrontMatter(file, (frontmatter) => { if (addTag(frontmatter, tag)) added += 1; else had += 1; });
    }
    new Notice(`#${tag}: added to ${added} note(s)${had ? `, ${had} already had it` : ""}${missing.length ? `; not found: ${missing.join(", ")}` : ""}`, 8000);
  }

  render() {
    this.contentEl.empty();
    this.contentEl.addClass("rss-results-view");
    this.contentEl.createEl("h2", { text: "Reaction Search Results" });
    if (!this.payload) {
      this.contentEl.createDiv({ text: "Draw a query in Reactio Draw and press its search button.", cls: "rss-empty-results" });
      return;
    }
    const { data, queryFile, searchType, role, mode, stereo } = this.payload;
    const header = this.contentEl.createDiv({ cls: "rss-results-header" });
    header.createDiv({ text: queryFile, cls: "rss-query-file" });
    const labels = header.createDiv({ cls: "rss-results-labels" });
    [searchType, searchType === "structure" ? role : null, mode, stereo && stereo !== "any stereo" ? stereo : null, `${data.count} found`]
      .filter(Boolean).forEach((value) => labels.createSpan({ text: value, cls: "rss-result-label" }));
    if (!this.selection) this.selection = new Set();
    const notes = [...new Set(data.hits.map((hit) => hit.note).filter(Boolean))];
    let updateCount = () => {};
    if (notes.length) {
      // toolbar: select all, tag name, add
      const bar = this.contentEl.createDiv({ cls: "rss-tag-bar" });
      const allLabel = bar.createEl("label", { cls: "rss-result-pick" });
      const all = allLabel.createEl("input", { type: "checkbox" });
      allLabel.createSpan({ text: "all" });
      const input = bar.createEl("input", { type: "text", placeholder: "tag, e.g. paper-2026", cls: "rss-tag-input" });
      const button = bar.createEl("button", { text: "Add tag" });
      updateCount = () => {
        const n = notes.filter((note) => this.selection.has(note)).length;
        button.setText(n ? `Add tag to ${n} note${n === 1 ? "" : "s"}` : "Add tag");
        all.checked = n === notes.length;
        this.contentEl.querySelectorAll("input[data-note]").forEach((box) => { box.checked = this.selection.has(box.dataset.note); });
      };
      all.addEventListener("change", () => {
        if (all.checked) notes.forEach((note) => this.selection.add(note)); else this.selection.clear();
        updateCount();
      });
      const run = async () => { button.disabled = true; try { await this.tagSelected(input.value); } finally { button.disabled = false; } };
      button.addEventListener("click", run);
      input.addEventListener("keydown", (event) => { if (event.key === "Enter") run(); });
    }
    const results = this.contentEl.createDiv({ cls: "rss-results" });
    if (!data.count) results.createDiv({ text: "No matches found.", cls: "rss-empty-results" });
    // pictures are drawn only for the cards shown: the first page, then a page per click on "Show more"
    let shown = 0;
    let more = null;
    const showPage = () => {
      const page = data.hits.slice(shown, shown + RESULTS_PAGE_SIZE);
      page.forEach((hit) => renderHitCard(this.app, results, hit, notes.length ? this.selection : null, () => updateCount()));
      shown += page.length;
      if (more) { more.remove(); more = null; }
      if (shown < data.hits.length) {
        more = this.contentEl.createEl("button", { text: `Show ${Math.min(RESULTS_PAGE_SIZE, data.hits.length - shown)} more (${shown} of ${data.hits.length} shown)`, cls: "rss-show-more" });
        more.onclick = () => showPage();
      }
      updateCount();
    };
    showPage();
  }
}

class SearchSettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  folderOptions() {
    const folders = this.app.vault.getAllLoadedFiles().filter((file) => file instanceof TFolder)
      .map((folder) => folder.path).sort((left, right) => left.localeCompare(right));
    if (!folders.includes("")) folders.unshift("");
    return folders;
  }

  addFolderSetting(name, description, key) {
    new Setting(this.containerEl).setName(name).setDesc(description).addDropdown((dropdown) => {
      for (const folder of this.folderOptions()) dropdown.addOption(folder, folder || "/ (vault root)");
      dropdown.setValue(this.plugin.settings[key] || "");
      dropdown.onChange(async (value) => {
        this.plugin.settings[key] = value;
        await this.plugin.saveSettings();
      });
    });
  }

  display() {
    this.containerEl.empty();
    this.addFolderSetting("Markdown folder", "Vault folder containing reaction notes; subfolders are included.", "notesFolder");
    this.addFolderSetting("ChemDraw folder", "Vault folder containing ChemDraw files (.cdx and .cdxml); subfolders are included. If A_141.cdx and A_141.cdxml both exist, only the newer one is searched.", "cdxFolder");
    new Setting(this.containerEl).setName("Index location")
      .setDesc("Stored automatically inside this vault: .reaction-index/reaction-index-js.json");
    addOrdSettings(this);
    addPubchemSettings(this);
  }
}

class SearchModal extends Modal {
  constructor(app, plugin, source) {
    super(app);
    this.plugin = plugin;
    this.source = source;
  }

  onOpen() {
    this.modalEl.addClass("rss-search-dialog");
    this.contentEl.empty();
    this.contentEl.createEl("h2", { text: "Search reaction journal" });
    this.queryFile = this.source.label || "current drawing";
    this.contentEl.createEl("p", { text: `Query: ${this.queryFile}`, cls: "rss-query-file" });
    const controls = this.contentEl.createDiv({ cls: "rss-controls" });
    this.searchType = this.select(controls, ["structure", "reaction"]);
    this.role = this.select(controls, ["product", "reactant", "any", "above_arrow", "below_arrow"]);
    this.mode = this.select(controls, ["substructure", "exact"]);
    // stereochemistry as drawn (wedges, E/Z) must match; off = constitution only
    this.stereo = this.select(controls, ["any stereo", "relative stereo", "absolute stereo"]);
    this.stereo.title = "Exact search only. relative: same configuration as drawn or its mirror image (racemates); absolute: exactly as drawn. E/Z must match in both";
    const syncStereo = () => { this.stereo.disabled = this.mode.value !== "exact"; if (this.stereo.disabled) this.stereo.value = "any stereo"; };
    this.mode.addEventListener("change", syncStereo);
    syncStereo();
    this.searchType.onchange = () => { this.role.toggle(this.searchType.value !== "reaction"); };
    this.runButton = controls.createEl("button", { text: "Search", cls: "mod-cta" });
    this.runButton.onclick = () => this.search();
    // a long search can be stopped (also by closing the dialog)
    this.cancelButton = controls.createEl("button", { text: "Cancel" });
    this.cancelButton.hide();
    this.cancelButton.onclick = () => { if (this.searchSignal) this.searchSignal.cancelled = true; };
    this.status = this.contentEl.createDiv({ cls: "rss-status" });
  }

  select(parent, values) {
    const select = parent.createEl("select");
    values.forEach((value) => select.createEl("option", { text: value, value }));
    return select;
  }

  async search() {
    this.runButton.disabled = true;
    try {
      this.status.setText("Reading the current drawing…");
      const query = await this.source.getSmiles();
      if (!query || !query.trim()) throw new Error("The drawing is empty.");
      const reactionParts = query.trim().split(">");
      const effectiveSearchType = reactionParts.length === 3 ? "reaction" : this.searchType.value;
      if (effectiveSearchType === "reaction" && this.searchType.value !== "reaction") {
        this.searchType.value = "reaction";
        this.role.hide();
        this.status.setText("Reaction arrow detected; using reaction search…");
      }

      this.status.setText("Loading the local chemistry engine…");
      const chemistry = await this.plugin.ensureChemistry(this.status);
      this.status.setText("Checking the local index…");
      const { index, rebuilt } = await this.plugin.getCurrentIndex(chemistry, ({ current, total, file }) => {
        this.status.setText(`Indexing ${current}/${total}: ${file}`);
      });
      this.status.setText(rebuilt ? "Index updated; searching locally…" : "Index is current; searching locally…");
      this.searchSignal = { cancelled: false };
      this.cancelButton.show();
      const what = effectiveSearchType === "reaction" ? "reactions" : "molecules";
      const options = {
        stereo: this.stereo.value.split(" ")[0],
        signal: this.searchSignal,
        onProgress: ({ done, total }) => this.status.setText(`Searching… ${done} of ${total} ${what}`),
      };
      const hits = effectiveSearchType === "reaction"
        ? await searchReactions(index, chemistry, query, this.mode.value, options)
        : await searchStructure(index, chemistry, query, this.role.value, this.mode.value, options);
      const data = { hits, count: hits.length };
      this.status.setText(`Found: ${data.count}. Opening results…`);
      const payload = {
        data,
        queryFile: this.queryFile,
        searchType: effectiveSearchType,
        role: this.role.value,
        mode: this.mode.value,
        stereo: this.stereo.value,
      };
      this.close();
      await this.plugin.showResults(payload);
    } catch (error) {
      this.status.setText(error.message === "Search cancelled" ? "Search cancelled." : `Search failed: ${error.message}`);
    } finally {
      this.runButton.disabled = false;
      if (this.cancelButton) this.cancelButton.hide();
      this.searchSignal = null;
    }
  }

  onClose() {
    if (this.searchSignal) this.searchSignal.cancelled = true;
    this.contentEl.empty();
  }
}

module.exports = ReactionSearchPlugin;
module.exports.SearchResultsView = SearchResultsView; // for tests; Obsidian ignores it
