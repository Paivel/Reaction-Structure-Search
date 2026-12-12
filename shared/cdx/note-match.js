'use strict';
// Which note belongs to which ChemDraw file, and which file wins when A_141.cdx and
// A_141.cdxml both exist. Pure functions: the plugins pass in names and times.

const CHEMDRAW_EXTENSIONS = ['cdx', 'cdxml'];
const isChemDrawName = (name) => /\.cdx(?:ml)?$/i.test(String(name));
/** "Files/A_141.cdxml" -> "a_141" */
const chemDrawStem = (name) => String(name).split(/[\\/]/).pop().replace(/\.cdx(?:ml)?$/i, '').toLowerCase();

/** Note "A_141" or "A_141 some title" belongs to file A_141 (not "A_1410"). Case-insensitive. */
function noteMatchesFile(noteBasename, fileBasename) {
  const n = String(noteBasename).toLowerCase();
  const b = String(fileBasename).replace(/\.cdx(?:ml)?$/i, '').toLowerCase();
  return n === b || n.startsWith(`${b} `);
}

/** Reaction code at the start of a name: "IM_1 Cl acenaphthene" -> "im_1" */
function reactionPrefix(name) {
  const m = String(name).split(/[\\/]/).pop().match(/^([a-z]+[_-]?\d+)/i);
  return m ? m[1].toLowerCase() : null;
}

/**
 * Groups files that differ only by .cdx/.cdxml (same folder, same stem) and keeps the newest of
 * each group. files: [{ path, mtime, ... }]. Returns { files: kept, duplicates: [{ used, ignored: [paths] }] }.
 */
function newestOfDuplicates(files, folderOf = (p) => String(p).replace(/[\\/][^\\/]*$/, '')) {
  const groups = new Map();
  for (const f of files) {
    const key = `${folderOf(f.path)}\u0000${chemDrawStem(f.path)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const kept = []; const duplicates = [];
  for (const group of groups.values()) {
    group.sort((a, b) => b.mtime - a.mtime);
    kept.push(group[0]);
    if (group.length > 1) duplicates.push({ used: group[0].path, ignored: group.slice(1).map((f) => f.path) });
  }
  return { files: kept, duplicates };
}

module.exports = { CHEMDRAW_EXTENSIONS, isChemDrawName, chemDrawStem, noteMatchesFile, reactionPrefix, newestOfDuplicates };
