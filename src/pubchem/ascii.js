'use strict';
// PubChem accepts printable ASCII only in synonyms and comments (PUBCHEM_EXPORT_REQUIREMENTS.md §5).

const GREEK = {
  α: 'alpha', β: 'beta', γ: 'gamma', δ: 'delta', ε: 'epsilon', ζ: 'zeta', η: 'eta', θ: 'theta', ι: 'iota', κ: 'kappa',
  λ: 'lambda', μ: 'mu', ν: 'nu', ξ: 'xi', ο: 'omicron', π: 'pi', ρ: 'rho', σ: 'sigma', ς: 'sigma', τ: 'tau', υ: 'upsilon',
  φ: 'phi', χ: 'chi', ψ: 'psi', ω: 'omega',
  Α: 'Alpha', Β: 'Beta', Γ: 'Gamma', Δ: 'Delta', Ε: 'Epsilon', Ζ: 'Zeta', Η: 'Eta', Θ: 'Theta', Ι: 'Iota', Κ: 'Kappa',
  Λ: 'Lambda', Μ: 'Mu', Ν: 'Nu', Ξ: 'Xi', Ο: 'Omicron', Π: 'Pi', Ρ: 'Rho', Σ: 'Sigma', Τ: 'Tau', Υ: 'Upsilon',
  Φ: 'Phi', Χ: 'Chi', Ψ: 'Psi', Ω: 'Omega',
};
const SUPERSUB = '⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉';
const SPECIAL = {
  '′': "'", '″': "''", '‴': "'''", '’': "'", '‘': "'", '“': '"', '”': '"', '±': '+/-', '∓': '-/+', '→': '->', '←': '<-', '⇌': '<=>',
  '–': '-', '—': '-', '‒': '-', '−': '-', '‐': '-', '‑': '-', '·': '.', '•': '.', '×': 'x', '°': ' deg', '\u00a0': ' ', '\u2009': ' ', '\u202f': ' ',
  '⁺': '+', '⁻': '-', '₊': '+', '₋': '-',
};

/** { text, changed, dropped: [characters removed] } */
function toAscii(input) {
  const source = String(input == null ? '' : input);
  let out = ''; const dropped = [];
  for (const ch of source.normalize('NFC')) {
    if (ch === '\n' || ch === '\t' || (ch >= ' ' && ch <= '~')) { out += ch; continue; }
    if (GREEK[ch]) { out += GREEK[ch]; continue; }
    if (SPECIAL[ch] !== undefined) { out += SPECIAL[ch]; continue; }
    const k = SUPERSUB.indexOf(ch);
    if (k >= 0) { out += String(k % 10); continue; }
    // letters with accents: base letter (é -> e)
    const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
    if (base && /^[ -~]+$/.test(base)) { out += base; continue; }
    dropped.push(ch);
  }
  out = out.replace(/[ \t]+/g, ' ').trim();
  return { text: out, changed: out !== source.trim(), dropped };
}

const isAscii = (s) => /^[\x20-\x7e]*$/.test(String(s));

module.exports = { toAscii, isAscii };
