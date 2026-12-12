'use strict';
// The error-level rules of ord-schema (ord_schema/validations.py) that our records can break,
// checked before writing. Returns { errors: [], warnings: [] } for one Reaction (JSON mapping).

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ORCID = /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/;
const AMOUNT_UNITS = { mass: 'units', moles: 'units', volume: 'units' };

function checkReaction(r, label = (s) => s) {
  const errors = []; const warnings = [];
  const inputs = Object.entries(r.inputs || {});
  if (!inputs.length) errors.push('no reaction inputs');
  for (const [key, input] of inputs) {
    if (!input.components || !input.components.length) errors.push(`input "${key}" has no component`);
    for (const c of input.components || []) {
      const name = label(c);
      if (!c.identifiers || !c.identifiers.length) errors.push(`${name}: no structure or name`);
      const kind = c.amount && Object.keys(c.amount).find((k) => k in AMOUNT_UNITS);
      if (!kind) errors.push(`${name}: no amount (mass, moles or volume)`);
      else {
        const q = c.amount[kind];
        if (!(q && Number.isFinite(q.value))) errors.push(`${name}: amount has no value`);
        else if (q.value < 0) errors.push(`${name}: negative amount`);
        if (!q || !q.units) errors.push(`${name}: amount has no units`);
      }
    }
  }
  // workup additions (roles:: … = workup): ord-schema only warns when an ADDITION step has no input, and has no error
  // for a workup component without an amount, so that is a warning here
  for (const w of r.workups || []) {
    if (w.type !== 'ADDITION') continue;
    if (!w.input || !(w.input.components || []).length) { warnings.push('workup step ADDITION without an input'); continue; }
    for (const c of w.input.components) {
      const name = label(c);
      if (!c.identifiers || !c.identifiers.length) errors.push(`${name}: no structure or name`);
      const kind = c.amount && Object.keys(c.amount).find((k) => k in AMOUNT_UNITS);
      if (!kind) warnings.push(`${name}: workup addition without an amount`);
      else if (!(c.amount[kind] && Number.isFinite(c.amount[kind].value) && c.amount[kind].units)) errors.push(`${name}: amount has no value or units`);
    }
  }
  const outcomes = r.outcomes || [];
  if (!outcomes.length) errors.push('no reaction outcome');
  for (const o of outcomes) {
    const keys = Object.keys(o.analyses || {});
    if (!(o.products || []).length) warnings.push('no product in the outcome');
    for (const p of o.products || []) {
      if (!p.identifiers || !p.identifiers.length) errors.push('product has no structure or name');
      if (p.isDesiredProduct && p.reactionRole === 'SIDE_PRODUCT') errors.push('product is both SIDE_PRODUCT and desired');
      if (p.texture && p.texture.type === 'CUSTOM' && !p.texture.details) errors.push('texture CUSTOM without details');
      for (const m of p.measurements || []) {
        if (m.analysisKey && !keys.includes(m.analysisKey)) errors.push(`measurement refers to unknown analysis "${m.analysisKey}"`);
        if ((m.type === 'YIELD' || m.type === 'PURITY') && m.percentage && (m.percentage.value < 0 || m.percentage.value > 100)) {
          warnings.push(`${m.type.toLowerCase()} ${m.percentage.value} % is outside 0–100 %`);
        }
      }
    }
    if (o.reactionTime && !o.reactionTime.units) errors.push('reaction time has no units');
  }
  const t = r.conditions && r.conditions.temperature;
  if (t && t.setpoint && !t.setpoint.units) errors.push('temperature has no units');
  if (t && t.control && t.control.type === 'CUSTOM' && !t.control.details) errors.push('temperature control CUSTOM without details');
  const pv = r.provenance;
  if (!pv || !pv.recordCreated) errors.push('provenance.record_created is missing');
  else {
    const rc = pv.recordCreated; const person = rc.person || {};
    if (!rc.time || !rc.time.value) errors.push('record_created has no time');
    if (!(person.name || person.username || person.orcid)) errors.push('author name is missing (ORD export settings)');
    if (!person.email) errors.push('author e-mail is missing (ORD export settings; required by ORD)');
    else if (!EMAIL.test(person.email)) errors.push(`invalid e-mail address: ${person.email}`);
    if (person.orcid && !ORCID.test(person.orcid)) errors.push('invalid ORCID (use 0000-0000-0000-0000)');
    if (pv.experimentStart && rc.time && Date.parse(pv.experimentStart.value) > Date.parse(rc.time.value)) {
      errors.push('the experiment date is after the export time');
    }
  }
  return { errors, warnings };
}

function checkDataset(d) {
  const errors = [];
  if (!d.name) errors.push('dataset name is required');
  if (!d.description) errors.push('dataset description is required');
  if (!(d.reactions || []).length) errors.push('dataset has no reactions');
  return errors;
}

module.exports = { checkReaction, checkDataset };
