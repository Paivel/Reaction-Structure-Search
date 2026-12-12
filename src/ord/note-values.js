'use strict';
// Values written in reaction notes -> ORD messages (protobuf JSON mapping).
// Each parser returns { value, warning } where value is the ORD fragment or null.

const num = (s) => Number(String(s).replace(',', '.').replace(/[−–]/g, '-'));

/** "25 °C", "-78 °C", "rt", "reflux", "0 °C to rt" -> TemperatureConditions (+ reflux flag) */
function parseTemperature(text) {
  const t = String(text || '').trim();
  if (!t) return { value: null };
  if (/^(rt|r\.t\.|room\s*temp(erature)?|ambient)$/i.test(t)) return { value: { control: { type: 'AMBIENT' } } };
  if (/^reflux(ing)?$/i.test(t)) return { value: { control: { type: 'CUSTOM', details: 'reflux' } }, reflux: true };
  const m = t.match(/^([-+−–]?\d+(?:[.,]\d+)?)\s*°?\s*(C|K|F)?$/i);
  if (m) {
    const units = { c: 'CELSIUS', k: 'KELVIN', f: 'FAHRENHEIT' }[(m[2] || 'C').toLowerCase()];
    const value = num(m[1]);
    const absolute = units === 'KELVIN' ? value : units === 'CELSIUS' ? value + 273.15 : (value - 32) / 1.8 + 273.15;
    if (absolute <= 0) return { value: null, warning: `temperature "${t}" is below absolute zero; not exported` };
    return { value: { setpoint: { value, units } } };
  }
  return { value: { control: { type: 'CUSTOM', details: t } }, warning: `temperature "${t}" kept as text (not a single value)` };
}

/** "16 h", "30 min", "2 d", "45 s" -> Time; "overnight" -> warning, not exported */
function parseTime(text) {
  const t = String(text || '').trim();
  if (!t) return { value: null };
  const m = t.match(/^(\d+(?:[.,]\d+)?)\s*(h|hr|hrs|hours?|min|mins|minutes?|s|sec|seconds?|d|days?)$/i);
  if (!m) return { value: null, warning: `reaction time "${t}" is not a number with a unit (e.g. 16 h); not exported` };
  const u = m[2].toLowerCase();
  const units = u.startsWith('h') ? 'HOUR' : u.startsWith('mi') ? 'MINUTE' : u.startsWith('d') ? 'DAY' : 'SECOND';
  return { value: { value: num(m[1]), units } };
}

const ATMOSPHERES = {
  ar: 'ARGON', argon: 'ARGON', n2: 'NITROGEN', nitrogen: 'NITROGEN', air: 'AIR', o2: 'OXYGEN', oxygen: 'OXYGEN',
  h2: 'HYDROGEN', hydrogen: 'HYDROGEN', co: 'CARBON_MONOXIDE', co2: 'CARBON_DIOXIDE', ch4: 'METHANE', nh3: 'AMMONIA',
};
function parseAtmosphere(text) {
  const t = String(text || '').trim();
  if (!t) return { value: null };
  const type = ATMOSPHERES[t.toLowerCase().replace(/[₂]/g, '2')];
  return type ? { value: { type } } : { value: { type: 'CUSTOM', details: t } };
}

const TEXTURES = [
  [/amorphous\s+solid/i, 'AMORPHOUS_SOLID'], [/semi-?solid/i, 'SEMI_SOLID'], [/powder/i, 'POWDER'], [/crystal/i, 'CRYSTAL'],
  [/\boil\b/i, 'OIL'], [/foam/i, 'FOAM'], [/wax/i, 'WAX'], [/\bsolid\b/i, 'SOLID'], [/liquid/i, 'LIQUID'], [/\bgas\b/i, 'GAS'],
];
/** "Pale yellow solid" -> { color: 'pale yellow', texture: { type: 'SOLID' } } */
function parseState(text) {
  const t = String(text || '').trim();
  if (!t) return { color: '', texture: null };
  for (const [re, type] of TEXTURES) {
    const m = t.match(re);
    if (m) return { color: t.slice(0, m.index).replace(/[,\s]+$/, '').trim().toLowerCase(), texture: { type } };
  }
  return { color: '', texture: { type: 'CUSTOM', details: t } };
}

/**
 * yield:: value -> { percent, failed, details }: "82%", "82", "0", "n.r.", "no reaction",
 * "traces", "decomposition"; "n.d." (not determined) = no yield. Bold/italic markers are ignored. Unreadable -> { percent: null }.
 */
function parseYield(text) {
  const t = String(text || '').replace(/[*_]/g, '').trim();
  if (!t) return { percent: null };
  // n.d. = not determined: no yield, not a failed reaction
  if (/^(n\.?\s?d\.?|not determined)$/i.test(t)) return { percent: null, notDetermined: true };
  if (/^(n\.?\s?r\.?|no reaction|decomp(osition)?|not observed)$/i.test(t)) return { percent: 0, failed: true, details: t };
  if (/^traces?$/i.test(t)) return { percent: null, failed: true, details: 'traces' };
  const m = t.match(/^(\d+(?:[.,]\d+)?)\s*%?$/);
  if (!m) return { percent: null, unreadable: t };
  const v = num(m[1]);
  return { percent: v, failed: v === 0 };
}

/** "2026-03-30", "**2026-03-30**", "30.03.2026" -> "2026-03-30" (ISO), else null */
function parseDate(text) {
  const t = String(text || '').replace(/[*_]/g, '').trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

module.exports = { parseTemperature, parseTime, parseAtmosphere, parseState, parseYield, parseDate };
