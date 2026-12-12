"use strict";
// Which reaction notes go into a report: the rows of the Dataview query in the active
// note (through the Dataview API), or, without a query, the [[links]] in the first
// column of a Markdown table in that note. No temporary files are written.
// Kept free of plugin specifics so that other plugins (e.g. an ORD export) can reuse it.

const INDEX_WAIT_MS = 10000;

class SelectionError extends Error {}

/** All ```dataview / ```dataviewjs blocks of a note, in order: [{ lang, query }] */
function findQueryBlocks(content) {
  const blocks = [];
  const re = /^[ \t]*(`{3,}|~{3,})[ \t]*(dataviewjs|dataview)[ \t]*\r?\n([\s\S]*?)^[ \t]*\1[ \t]*$/gim;
  let match;
  while ((match = re.exec(String(content))) !== null) {
    blocks.push({ lang: match[2].toLowerCase(), query: match[3].trim() });
  }
  return blocks;
}

/** Link text in a table cell or a link written by hand: "Folder/IM_1|alias#h" -> "Folder/IM_1" */
function cleanLinkTarget(target) {
  let value = String(target).replace(/\\\|/g, "|").split("|", 1)[0].split("#", 1)[0].trim();
  if (value.toLowerCase().endsWith(".md")) value = value.slice(0, -3);
  return value;
}

function isSeparatorRow(line) {
  const cells = String(line).trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim()).filter(Boolean);
  return String(line).includes("|") && cells.length > 0 && cells.every(c => /^:?-{3,}:?$/.test(c));
}

/**
 * Links in the first column of the first Markdown table of the note that has any.
 * Text inside ``` code blocks is ignored. Returns [target, ...] (duplicates removed).
 */
function linksFromStaticTable(content) {
  const lines = String(content).replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?^[ \t]*\1[ \t]*$/gm, "").split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!lines[i].includes("|") || !isSeparatorRow(lines[i + 1])) continue;
    const targets = [];
    for (const line of lines.slice(i + 2)) {
      if (!line.trim() || !line.includes("|")) break;
      const columns = line.split(/(?<!\\)\|/);
      const first = line.trim().startsWith("|") ? columns[1] : columns[0];
      const match = String(first || "").match(/\[\[([^\]]+)\]\]/);
      if (match) targets.push(cleanLinkTarget(match[1]));
    }
    if (targets.length) return [...new Set(targets.filter(Boolean))];
    i += 1;
  }
  return [];
}

/** Wait until Dataview has indexed the vault (after Obsidian starts the API exists earlier). */
async function waitForDataviewIndex(app, api, timeoutMs = INDEX_WAIT_MS) {
  if (!api.index || api.index.initialized !== false) return;
  await new Promise((resolve, reject) => {
    let ref = null;
    const timer = window.setTimeout(() => {
      if (ref) app.metadataCache.offref(ref);
      reject(new SelectionError("Dataview is still indexing the vault. Try again in a few seconds."));
    }, timeoutMs);
    ref = app.metadataCache.on("dataview:index-ready", () => {
      window.clearTimeout(timer);
      app.metadataCache.offref(ref);
      resolve();
    });
    if (api.index.initialized) { window.clearTimeout(timer); app.metadataCache.offref(ref); resolve(); }
  });
}

/** All Dataview Links in a value (row, list item, list pair, nested array), in order. */
function linksIn(value, isLink, out = [], depth = 0) {
  if (value == null || depth > 4) return out;
  if (isLink(value)) out.push(value);
  else if (Array.isArray(value)) for (const item of value) linksIn(item, isLink, out, depth + 1);
  else if (typeof value === "object" && "key" in value && "value" in value) { // list pair widget: LIST field
    linksIn(value.key, isLink, out, depth + 1);
    linksIn(value.value, isLink, out, depth + 1);
  }
  return out;
}

/** Rows of a grouped result ({ key, rows }) are flattened, in order. */
function flattenGroups(values) {
  const out = [];
  for (const v of values || []) {
    if (v && typeof v === "object" && !Array.isArray(v) && Array.isArray(v.rows) && "key" in v) out.push(...flattenGroups(v.rows));
    else out.push(v);
  }
  return out;
}

/**
 * Selects the notes for a report from the active note.
 * Returns { source: "dataview" | "table", note, query, queryCount, notes: [{ path, target, file }],
 *           missing: [target], skippedRows: n, outsideFolder: n }.
 * notes[].file is the TFile (null if the link does not resolve; then path is null).
 */
async function selectNotes(app, file, options = {}) {
  const content = await app.vault.read(file);
  const blocks = findQueryBlocks(content);
  const dql = blocks.filter(b => b.lang === "dataview");
  const isLinkFallback = v => v && typeof v === "object" && typeof v.path === "string" && "embed" in v && "type" in v;
  const resolve = target => app.metadataCache.getFirstLinkpathDest(target, file.path);

  const finish = (source, targets, extra) => {
    const notes = [];
    const missing = [];
    const seen = new Set();
    for (const t of targets) {
      const resolved = t.file || (t.target ? resolve(t.target) : null);
      const key = resolved ? `f:${resolved.path}` : `t:${String(t.target).toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (resolved) notes.push({ path: resolved.path, target: t.target || resolved.basename, file: resolved });
      else missing.push(t.target);
    }
    return Object.assign({ source, note: file.path, notes, missing }, extra);
  };

  if (dql.length) {
    const api = app.plugins?.plugins?.dataview?.api;
    if (!api || typeof api.query !== "function") {
      throw new SelectionError("Dataview is not enabled. Enable it in Settings → Community plugins, then try again.");
    }
    await waitForDataviewIndex(app, api, options.indexWaitMs);
    const query = dql[0].query;
    if (!query) throw new SelectionError("The Dataview query is empty.");
    const result = await api.query(query, file.path);
    if (!result || !result.successful) {
      throw new SelectionError(`The Dataview query failed: ${String(result?.error || "unknown error").trim()}`);
    }
    const value = result.value || {};
    if (value.type !== "table" && value.type !== "list") {
      throw new SelectionError(`The Dataview query is a ${value.type} query; use a TABLE or LIST query.`);
    }
    const isLink = typeof api.value?.isLink === "function" ? api.value.isLink : isLinkFallback;
    const rows = flattenGroups(value.values);
    const targets = [];
    let skippedRows = 0;
    for (const row of rows) {
      // the first link of the row that points to a note (first column for TABLE, the item for LIST);
      // links to images (pic) and other files are passed over
      const links = linksIn(row, isLink).filter(l => !/\.(png|jpe?g|gif|svg|webp|bmp|tiff?|pdf|cdxml?|mnova|xlsx?|docx?)$/i.test(l.path));
      if (!links.length) { skippedRows += 1; continue; }
      const link = links[0];
      const linked = app.vault.getAbstractFileByPath(link.path);
      const fileHit = linked && linked.extension === "md" ? linked : resolve(cleanLinkTarget(link.path));
      targets.push({ target: cleanLinkTarget(link.path).split("/").pop(), file: fileHit || null });
    }
    if (!rows.length) throw new SelectionError("The Dataview query returned no notes.");
    if (!targets.length) throw new SelectionError("The Dataview query returned no note links (no column contains links to notes).");
    return finish("dataview", targets, { query, queryCount: dql.length, skippedRows });
  }

  const tableTargets = linksFromStaticTable(content);
  if (tableTargets.length) {
    return finish("table", tableTargets.map(target => ({ target })), { query: null, queryCount: 0, skippedRows: 0 });
  }
  if (blocks.some(b => b.lang === "dataviewjs")) {
    throw new SelectionError("This note has only a dataviewjs block. Use a Dataview query (```dataview TABLE … or LIST …) or a table of note links.");
  }
  throw new SelectionError("Open a note with a Dataview query or a table of note links.");
}

module.exports = { selectNotes, SelectionError, _test: { findQueryBlocks, linksFromStaticTable, cleanLinkTarget, linksIn, flattenGroups } };
