// Compare a fresh L2 batch against the contacts you already have and report the
// delta — what's new, what changed (moved / new phone / party / scores), and who
// dropped off the file. Pure function: give it normalized incoming rows
// (normalizeL2Row) and a snapshot of existing contacts in the SAME shape planDedupe
// expects (top-level phone/email/address1/city, name-keyed customFields, tags[]).
//
// Match confidence comes from planDedupe: an L2-Voter-ID match is the same person
// (→ "changed"/"unchanged"); a phone/email-only match is lower-confidence (→ "review").
// It never mutates anything — it tells you what an apply WOULD do.

import { planDedupe } from './dedupe.js';

const norm = (s) => (s == null ? '' : String(s).trim());
const lc = (s) => norm(s).toLowerCase();
const num = (v) => (v != null && v !== '' && !isNaN(Number(v)) ? Number(v) : null);

// A change is worth reporting only when the incoming file actually carries a value
// AND it differs — a blank incoming field must never look like "changed to empty".
function strChange(field, from, to) {
  if (norm(to) === '' ) return null;
  return lc(from) === lc(to) ? null : { field, from: norm(from), to: norm(to) };
}
function numChange(field, from, to) {
  const t = num(to); if (t == null) return null;
  const f = num(from);
  return f === t ? null : { field, from: (f == null ? '' : f), to: t };
}

// Diff one incoming row against the existing contact it matched. Returns an array
// of {field, from, to}. cf = existing.customFields (name-keyed), icf = row.customFields.
function diffContact(row, existing) {
  const ex = existing || {};
  const cf = ex.customFields || {};
  const icf = row.customFields || {};
  const changes = [];
  const push = (c) => { if (c) changes.push(c); };

  push(strChange('phone', ex.phone, row.phone));
  push(strChange('email', ex.email, row.email));
  push(strChange('address', ex.address1, row.address1));
  push(strChange('city', ex.city, row.city));
  push(strChange('Precinct', cf['Precinct'], icf['Precinct']));
  // normalizeL2Row defaults a missing party to 'Unknown' — treat that as no-data,
  // not a real "changed to Unknown" (and never downgrade a known party on refresh).
  const inParty = icf['Party Registration'] === 'Unknown' ? '' : icf['Party Registration'];
  push(strChange('Party Registration', cf['Party Registration'], inParty));
  push(numChange('Turnout Score', cf['Turnout Score'], icf['Turnout Score']));
  push(numChange('Partisan Score', cf['Partisan Score'], icf['Partisan Score']));
  push(numChange('Support Score', cf['Support Score'], icf['Support Score']));
  return changes;
}

// Tag the kinds of change present, so the report can bucket by "moved / phone / party / score".
function kinds(changes) {
  const k = new Set();
  for (const c of changes) {
    if (c.field === 'address' || c.field === 'city' || c.field === 'Precinct') k.add('moved');
    else if (c.field === 'phone') k.add('phone');
    else if (c.field === 'email') k.add('email');
    else if (c.field === 'Party Registration') k.add('party');
    else if (/Score$/.test(c.field)) k.add('score');
  }
  return [...k];
}

const nameOf = (c) => c.contactName || [c.firstName, c.lastName].filter(Boolean).join(' ') || '(no name)';

export function reconcileL2(incoming, existing = []) {
  const plan = planDedupe(incoming, existing);
  const byId = new Map(existing.map((c) => [c.id, c]));

  // Which existing contacts are L2 voters (so we don't call a volunteer/donor "departed").
  const existingVoters = existing.filter(
    (c) => norm(c.customFields?.['L2 Voter ID']) && (c.tags || []).map(lc).includes('voter-imported'),
  );
  const incomingVoterIds = new Set(incoming.map((r) => lc(r.l2VoterId)).filter(Boolean));

  const changed = [], unchanged = [], review = [];
  const byChange = { moved: 0, phone: 0, email: 0, party: 0, score: 0 };

  for (const m of plan.merge) {
    const ex = byId.get(m.existingId);
    const changes = diffContact(m.row, ex);
    const rec = {
      existingId: m.existingId,
      voterId: m.row.l2VoterId || (ex && ex.customFields?.['L2 Voter ID']) || '',
      name: nameOf(m.row.firstName ? m.row : (ex || {})),
      matchedOn: m.matchedOn,
      changes,
    };
    if (m.matchedOn !== 'l2VoterId') { review.push(rec); continue; } // phone/email = human-verify
    if (!changes.length) { unchanged.push(rec); continue; }
    kinds(changes).forEach((k) => { byChange[k]++; });
    changed.push(rec);
  }

  const departed = existingVoters
    .filter((c) => !incomingVoterIds.has(lc(c.customFields['L2 Voter ID'])))
    .map((c) => ({ id: c.id, voterId: c.customFields['L2 Voter ID'], name: nameOf(c) }));

  return {
    counts: {
      incoming: incoming.length,
      existing: existing.length,
      existingVoters: existingVoters.length,
      new: plan.create.length,
      changed: changed.length,
      unchanged: unchanged.length,
      review: review.length,
      flagged: plan.flag.length,
      departed: departed.length,
    },
    byChange,
    create: plan.create.map((c) => c.row),
    changed,
    unchanged,
    review,
    flags: plan.flag,      // no-contact-channel, duplicate-in-batch
    departed,
  };
}
