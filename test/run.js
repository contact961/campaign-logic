import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeL2Row, normalizePhone, computeUniverse, campaignPivot } from '../normalize-l2.js';
import { planDedupe } from '../dedupe.js';
import { reconcileL2 } from '../reconcile-l2.js';
import { computeDonorState } from '../donor-tier.js';
import { buildRequest, parseResponse, routeIntent } from '../classify.js';
import { resolveTenant, validateTenant } from '../tenant.js';
import { needsTranslation, buildTranslateRequest, parseTranslation } from '../translate.js';
import { canonicalParty, partyMatches, canonicalBool } from '../l2-codes.js';

test('normalizePhone → E.164 or undefined', () => {
  assert.equal(normalizePhone('(512) 555-0142'), '+15125550142');
  assert.equal(normalizePhone('1-512-555-0142'), '+15125550142');
  assert.equal(normalizePhone('555-0142'), undefined);      // too short
  assert.equal(normalizePhone('012-555-0142'), undefined);  // invalid area code
  assert.equal(normalizePhone(''), undefined);
});

test('normalizeL2Row maps aliased columns + party + contactable flag', () => {
  const c = normalizeL2Row({
    LALVOTERID: 'LA123', Voters_FirstName: 'jane', Voters_LastName: 'DOE',
    CellPhone: '512.555.0142', Parties_Description: 'DEM', Voters_Precinct: '0042',
    General_Turnout_Score: '88',
  });
  assert.equal(c.l2VoterId, 'LA123');
  assert.equal(c.firstName, 'Jane');
  assert.equal(c.lastName, 'Doe');
  assert.equal(c.phone, '+15125550142');
  assert.equal(c.customFields['Party Registration'], 'Democrat');
  assert.equal(c.customFields['Turnout Score'], 88);
  assert.equal(c._contactable, true);
  assert.deepEqual(c.tags, ['voter-imported']);
});

test('normalizeL2Row flags un-contactable rows', () => {
  const c = normalizeL2Row({ LALVOTERID: 'X1', Voters_FirstName: 'No', Voters_LastName: 'Phone' });
  assert.equal(c._contactable, false);
});

test('computeUniverse: worked examples for a Republican campaign', () => {
  // Jane — registered R, high turnout → Base / cat 01 / Critical / GOTV, all channels on.
  const jane = computeUniverse({ party: 'Republican', partisan: 92, turnout: 88 }, 'Republican');
  assert.equal(jane.alignment, 'Base');
  assert.equal(jane.category, 1);
  assert.equal(jane.priority, 'Critical');
  assert.equal(jane.universeType, 'GOTV');
  assert.deepEqual(jane.channels, { canvass: true, phone: true, mail: true, digital: true });
  assert.deepEqual(jane.tags, ['gotv-cat-01', 'universe-gotv']);

  // Alex — independent, no party lean but high turnout → Swing / cat 07 / Critical / Persuasion.
  const alex = computeUniverse({ party: 'Independent/NPA', partisan: 50, turnout: 82 }, 'Republican');
  assert.equal(alex.alignment, 'Swing');
  assert.equal(alex.category, 7);
  assert.equal(alex.priority, 'Critical');
  assert.equal(alex.universeType, 'Persuasion');
  assert.deepEqual(alex.tags, ['gotv-cat-07', 'universe-persuasion']);

  // Pat — registered D (opponent) → Opponent / cat 12 / None / Low Priority, all channels off.
  const pat = computeUniverse({ party: 'Democrat', partisan: 12, turnout: 70 }, 'Republican');
  assert.equal(pat.alignment, 'Opponent');
  assert.equal(pat.category, 12);
  assert.equal(pat.priority, 'None');
  assert.equal(pat.universeType, 'Low Priority');
  assert.deepEqual(pat.channels, { canvass: false, phone: false, mail: false, digital: false });
  assert.deepEqual(pat.tags, ['gotv-cat-12', 'universe-low-priority']);
});

test('computeUniverse: party pivot flips for a Democratic campaign', () => {
  // Same registered-D voter is now Base for a Dem campaign.
  const base = computeUniverse({ party: 'Democrat', partisan: 12, turnout: 88 }, 'Democrat');
  assert.equal(base.alignment, 'Base');
  assert.equal(base.category, 1);
  // A high-partisan (R-leaning) independent leans opponent for a Dem campaign.
  const leanOpp = computeUniverse({ party: 'Independent/NPA', partisan: 75, turnout: 88 }, 'Democrat');
  assert.equal(leanOpp.alignment, 'Lean Opponent');
  assert.equal(leanOpp.category, 10);
  // A low-partisan (D-leaning) independent leans ours for a Dem campaign.
  const leanOurs = computeUniverse({ party: 'Independent/NPA', partisan: 25, turnout: 55 }, 'Democrat');
  assert.equal(leanOurs.alignment, 'Lean Ours');
  assert.equal(leanOurs.category, 5); // Lean Ours + Medium turnout
});

test('computeUniverse: degrades gracefully when scores are missing', () => {
  // No partisan model + no party → Swing; no turnout → Low tier → cat 09 / Low.
  const u = computeUniverse({ party: 'Unknown', partisan: null, turnout: null }, 'Republican');
  assert.equal(u.alignment, 'Swing');
  assert.equal(u.category, 9);
  assert.equal(u.priority, 'Low');
  assert.equal(u.partisanKnown, false);
  assert.deepEqual(u.channels, { canvass: false, phone: true, mail: true, digital: true });
});

test('campaignPivot: only a Democratic or Republican campaign has a party base', () => {
  for (const p of ['Democrat', 'Democratic', 'democratic-farmer-labor', 'D', 'dem']) assert.equal(campaignPivot(p), 'D', p);
  for (const p of ['Republican', 'R', 'rep', 'GOP']) assert.equal(campaignPivot(p), 'R', p);
  for (const p of ['Independent', 'independent/npa', 'Nonpartisan', 'Libertarian', 'Green', 'Working Families', '', null, undefined]) {
    assert.equal(campaignPivot(p), null, String(p));
  }
});

test('computeUniverse: an Independent campaign is NOT treated as Republican', () => {
  // Was: R registrant -> Base / GOTV, D registrant -> Opponent / no channels. No party base now:
  // everyone is Swing, tiered by turnout, in the Persuasion universe.
  const r = computeUniverse({ party: 'Republican', partisan: 92, turnout: 88 }, 'Independent');
  assert.equal(r.alignment, 'Swing');
  assert.equal(r.category, 7);
  assert.equal(r.universeType, 'Persuasion');
  assert.equal(r.partyPivot, null);
  const d = computeUniverse({ party: 'Democrat', partisan: 8, turnout: 88 }, 'Independent');
  assert.equal(d.alignment, 'Swing');
  assert.equal(d.category, 7);
  assert.deepEqual(d.channels, { canvass: true, phone: true, mail: true, digital: true });
  // D/R lean says nothing about support for a non-major-party campaign either.
  assert.equal(computeUniverse({ party: 'Independent/NPA', partisan: 95, turnout: 60 }, 'Independent').alignment, 'Swing');
  assert.equal(computeUniverse({ party: 'Independent/NPA', partisan: 95, turnout: 60 }, 'Independent').category, 8);
  assert.equal(computeUniverse({ party: 'Republican', turnout: 20 }, 'Libertarian').category, 9);
});

test('computeUniverse: a campaign with no party set gets no party base (was: treated as Republican)', () => {
  for (const cp of ['', null, undefined, 'Nonpartisan']) {
    const u = computeUniverse({ party: 'Democrat', partisan: 10, turnout: 85 }, cp);
    assert.equal(u.alignment, 'Swing', String(cp));
    assert.equal(u.universeType, 'Persuasion', String(cp));
  }
  // callers that pass no voter data (intake signups) still get a valid result
  assert.equal(computeUniverse({}, '').alignment, 'Swing');
  assert.equal(computeUniverse(undefined, '').category, 9);
});

test('computeUniverse: Democratic and Republican campaigns are unchanged', () => {
  assert.equal(computeUniverse({ party: 'Republican', turnout: 88 }, 'Republican').alignment, 'Base');
  assert.equal(computeUniverse({ party: 'Democrat', turnout: 88 }, 'Republican').alignment, 'Opponent');
  assert.equal(computeUniverse({ party: 'Democrat', turnout: 88 }, 'Democratic').alignment, 'Base');
  assert.equal(computeUniverse({ party: 'Republican', turnout: 88 }, 'D').alignment, 'Opponent');
  assert.equal(computeUniverse({ party: 'Independent/NPA', partisan: 75, turnout: 88 }, 'GOP').alignment, 'Lean Ours');
  assert.equal(computeUniverse({ party: 'Republican', turnout: 88 }, 'Republican').partyPivot, 'R');
});

test('normalizeL2Row applies universe fields + tags when campaignParty passed', () => {
  const row = { LALVOTERID: 'LA1', Voters_FirstName: 'jane', Voters_LastName: 'doe',
    CellPhone: '512-555-0142', Parties_Description: 'REP', General_Turnout_Score: '88', Partisan_Score: '92' };
  const bare = normalizeL2Row(row);
  assert.equal(bare.customFields['Party Alignment'], undefined); // no assignment without party
  assert.equal(bare._universe, undefined);

  const c = normalizeL2Row(row, 'Republican');
  assert.equal(c.customFields['Partisan Score'], 92);
  assert.equal(c.customFields['Party Alignment'], 'Base');
  assert.equal(c.customFields['GOTV Category'], '01 - Base High Turnout');
  assert.equal(c.customFields['GOTV Priority'], 'Critical');
  assert.equal(c.customFields['Universe Type'], 'GOTV');
  assert.equal(c.customFields['Include in Canvass'], 'Yes');
  assert.ok(c.tags.includes('voter-imported'));
  assert.ok(c.tags.includes('gotv-cat-01'));
  assert.ok(c.tags.includes('universe-gotv'));
});

test('planDedupe routes create/merge/flag with correct precedence', () => {
  const existing = [
    { id: 'g1', customFields: { 'L2 Voter ID': 'LA123' }, phone: '+15125550000' },
    { id: 'g2', phone: '+15125550142' }, // an existing volunteer, phone only
  ];
  const incoming = [
    normalizeL2Row({ LALVOTERID: 'LA123', CellPhone: '512-555-9999', Voters_FirstName: 'A', Voters_LastName: 'B' }),
    normalizeL2Row({ LALVOTERID: 'LA999', CellPhone: '512-555-0142', Voters_FirstName: 'C', Voters_LastName: 'D' }),
    normalizeL2Row({ LALVOTERID: 'LA777', CellPhone: '512-555-1234', Voters_FirstName: 'E', Voters_LastName: 'F' }),
    normalizeL2Row({ LALVOTERID: 'LA777', CellPhone: '512-555-1234', Voters_FirstName: 'E', Voters_LastName: 'F' }), // dup in batch
    normalizeL2Row({ LALVOTERID: 'LA888', Voters_FirstName: 'G', Voters_LastName: 'H' }), // no channel
  ];
  const plan = planDedupe(incoming, existing);
  assert.equal(plan.merge.find((m) => m.matchedOn === 'l2VoterId').existingId, 'g1');
  const phoneMerge = plan.merge.find((m) => m.matchedOn === 'phone');
  assert.equal(phoneMerge.existingId, 'g2');
  assert.equal(phoneMerge.review, true);
  assert.equal(plan.create.length, 1);            // LA777 (first occurrence)
  assert.ok(plan.flag.some((f) => f.reason === 'duplicate-in-batch'));
  assert.ok(plan.flag.some((f) => f.reason === 'no-contact-channel'));
});

test('reconcileL2: new / changed / unchanged / departed / review buckets', () => {
  // Existing GHL snapshot (name-keyed customFields, as planDedupe expects).
  const existing = [
    // LA1 will change precinct + turnout (moved + score); LA2 unchanged; LA3 departs (not in new file).
    { id: 'g1', phone: '+15125550001', customFields: { 'L2 Voter ID': 'LA1', 'Precinct': '0042', 'Turnout Score': 70, 'Party Registration': 'Republican' }, tags: ['voter-imported'], firstName: 'Ann', lastName: 'Lee' },
    { id: 'g2', phone: '+15125550002', customFields: { 'L2 Voter ID': 'LA2', 'Precinct': '0100', 'Turnout Score': 55, 'Party Registration': 'Democrat' }, tags: ['voter-imported'], firstName: 'Bob', lastName: 'Kim' },
    { id: 'g3', phone: '+15125550003', customFields: { 'L2 Voter ID': 'LA3', 'Precinct': '0200' }, tags: ['voter-imported'], firstName: 'Cy', lastName: 'Ng' },
    { id: 'v9', phone: '+15125559999', customFields: {}, tags: ['role-volunteer'] }, // a volunteer — must NOT count as departed
  ];
  const incoming = [
    normalizeL2Row({ LALVOTERID: 'LA1', CellPhone: '512-555-0001', Voters_FirstName: 'Ann', Voters_LastName: 'Lee',
      Voters_Precinct: '0087', General_Turnout_Score: '90', Parties_Description: 'REP' }),           // moved + score change
    normalizeL2Row({ LALVOTERID: 'LA2', CellPhone: '512-555-0002', Voters_FirstName: 'Bob', Voters_LastName: 'Kim',
      Voters_Precinct: '0100', General_Turnout_Score: '55', Parties_Description: 'DEM' }),           // unchanged
    normalizeL2Row({ LALVOTERID: 'LA4', CellPhone: '512-555-0004', Voters_FirstName: 'Dee', Voters_LastName: 'Ok' }), // net-new
    normalizeL2Row({ LALVOTERID: 'LA5', CellPhone: '512-555-9999', Voters_FirstName: 'Eve', Voters_LastName: 'Yu' }), // phone matches volunteer v9 → review
  ];
  const r = reconcileL2(incoming, existing);

  assert.equal(r.counts.new, 1);                       // LA4
  assert.equal(r.counts.changed, 1);                   // LA1
  assert.equal(r.counts.unchanged, 1);                 // LA2
  assert.equal(r.counts.review, 1);                    // LA5 matched v9 on phone
  assert.equal(r.counts.departed, 1);                  // LA3 gone; volunteer v9 NOT counted
  assert.equal(r.departed[0].voterId, 'LA3');

  const chg = r.changed.find((c) => c.voterId === 'LA1');
  assert.ok(chg.changes.some((c) => c.field === 'Precinct' && c.to === '0087'));
  assert.ok(chg.changes.some((c) => c.field === 'Turnout Score' && c.to === 90));
  assert.ok(r.byChange.moved >= 1 && r.byChange.score >= 1);
});

test('reconcileL2: blank incoming field is not reported as a change', () => {
  const existing = [{ id: 'g1', phone: '+15125550001', customFields: { 'L2 Voter ID': 'LA1', 'Party Registration': 'Republican', 'Turnout Score': 80 }, tags: ['voter-imported'] }];
  // Incoming has the voter but no party/turnout columns — must be "unchanged", not "party changed to blank".
  const incoming = [normalizeL2Row({ LALVOTERID: 'LA1', CellPhone: '512-555-0001', Voters_FirstName: 'Ann', Voters_LastName: 'Lee' })];
  const r = reconcileL2(incoming, existing);
  assert.equal(r.counts.unchanged, 1);
  assert.equal(r.counts.changed, 0);
});

test('computeDonorState: tiering, recurring, lapsed removal', () => {
  const s = computeDonorState(
    { amount: 300, source: 'ActBlue', date: '2026-07-01', recurring: true },
    { totalCycle: 100, giftCount: 1, firstGiftDate: '2026-01-01' },
  );
  assert.equal(s.customFields['Total Contributed (Cycle)'], 400);
  assert.ok(s.tags.includes('donor-tier-mid'));      // 400 ≥ 250
  assert.ok(s.tags.includes('donor-recurring'));
  assert.ok(s.tags.includes('donor-actblue'));
  assert.ok(s.tagsToRemove.includes('donor-lapsed'));
  assert.ok(s.tagsToRemove.includes('donor-tier-grassroots')); // only current tier stays
  assert.equal(s.customFields['First Gift Date'], '2026-01-01'); // preserved
});

test('computeDonorState: FEC itemization + maxed flags', () => {
  const s = computeDonorState(
    { amount: 3300, source: 'WinRed', date: '2026-07-01' }, // no employer/occupation
    {},
    { contributionLimit: 3300, itemizationThreshold: 200 },
  );
  assert.ok(s.tags.includes('donor-maxed'));
  assert.ok(s.tags.includes('donor-needs-employer-info'));
  assert.equal(s.customFields['Contribution Limit Remaining'], 0);
  assert.equal(s.customFields['FEC Itemized'], 'Yes');
  assert.equal(s.maxed, true);
});

test('computeDonorState: Anedot platform detection + tag', () => {
  const s = computeDonorState({ amount: 50, source: 'Anedot', date: '2026-07-01' }, {});
  assert.equal(s.customFields['Donor Platform'], 'Anedot');
  assert.ok(s.tags.includes('donor-anedot'));
});

test('classify buildRequest uses Haiku + structured output', () => {
  const body = buildRequest('STOP');
  assert.equal(body.model, 'claude-haiku-4-5');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.equal(body.messages[0].content, 'STOP');
});

test('classify parseResponse: text block, refusal, bad intent', () => {
  assert.equal(parseResponse({ content: [{ type: 'text', text: '{"intent":"opt_out","confidence":0.99,"reason":"x"}' }] }).intent, 'opt_out');
  assert.equal(parseResponse({ stop_reason: 'refusal' }).intent, 'sensitive');
  assert.equal(parseResponse({ content: [{ type: 'text', text: '{"intent":"nonsense","confidence":1,"reason":"x"}' }] }).intent, 'other');
});

test('routeIntent: opt-out suppresses all; low-confidence question escalates', () => {
  const opt = routeIntent({ intent: 'opt_out', confidence: 1 });
  assert.deepEqual(opt.tags, ['sys-optout']);
  assert.equal(opt.suppressAll, true);

  assert.equal(routeIntent({ intent: 'sensitive', confidence: 1 }).escalate, true);
  assert.equal(routeIntent({ intent: 'question', confidence: 0.3 }).escalate, true);  // low conf → human
  assert.equal(routeIntent({ intent: 'question', confidence: 0.9 }).escalate, false);
});

test('resolveTenant: found, missing tenant, inactive, incomplete', () => {
  const tenants = [
    { locationId: 'loc1', ghlToken: 't', anthropicKey: 'k', a2pNumber: '+1', active: true },
    { locationId: 'loc2', ghlToken: 't', anthropicKey: 'k', a2pNumber: '+1', active: false },
  ];
  assert.equal(resolveTenant(tenants, 'loc1').locationId, 'loc1');
  assert.throws(() => resolveTenant(tenants, 'nope'), /no tenant/);
  assert.throws(() => resolveTenant(tenants, 'loc2'), /inactive/);
  assert.throws(() => validateTenant({ locationId: 'x' }), /missing/);
});

test('needsTranslation: English/unset skip, others translate', () => {
  assert.equal(needsTranslation('English'), false);
  assert.equal(needsTranslation('en'), false);
  assert.equal(needsTranslation(''), false);
  assert.equal(needsTranslation(undefined), false);
  assert.equal(needsTranslation('Spanish'), true);
  assert.equal(needsTranslation('Haitian Creole'), true);
});

test('buildTranslateRequest: target language + protected tokens in system prompt', () => {
  const body = buildTranslateRequest('Vote today! Reply STOP to opt out.', 'Spanish', { doNotTranslate: ['Friends of Jane Doe'] });
  assert.equal(body.model, 'claude-haiku-4-5');
  assert.match(body.system, /Spanish/);
  assert.match(body.system, /STOP/);                 // opt-out keyword protected
  assert.match(body.system, /Friends of Jane Doe/);  // committee name protected
  assert.match(body.system, /\{\{\.\.\.\}\}/);       // merge tags preserved
  assert.equal(body.messages[0].content, 'Vote today! Reply STOP to opt out.');
});

test('parseTranslation: text, refusal→fallback, empty→fallback', () => {
  assert.equal(parseTranslation({ content: [{ type: 'text', text: '¡Vote hoy!' }] }, 'EN'), '¡Vote hoy!');
  assert.equal(parseTranslation({ stop_reason: 'refusal' }, 'original'), 'original');
  assert.equal(parseTranslation({ content: [{ type: 'text', text: '   ' }] }, 'original'), 'original');
});

test('canonicalParty: raw L2 codes + variants → canonical taxonomy values', () => {
  assert.equal(canonicalParty('D'), 'Democrat');
  assert.equal(canonicalParty('dem'), 'Democrat');
  assert.equal(canonicalParty('Democratic Party'), 'Democrat');
  assert.equal(canonicalParty('R'), 'Republican');
  assert.equal(canonicalParty('GOP'), 'Republican');
  assert.equal(canonicalParty('NPA'), 'Independent/NPA');
  assert.equal(canonicalParty('unaffiliated'), 'Independent/NPA');
  assert.equal(canonicalParty('Republican'), 'Republican');   // idempotent on canonical
  assert.equal(canonicalParty('Green'), 'Other');             // modeled option
  assert.equal(canonicalParty('WEIRD-STATE-CODE'), 'Other');  // unknown non-empty → Other
  assert.equal(canonicalParty(''), 'Unknown');
  assert.equal(canonicalParty(undefined), 'Unknown');
});

test('partyMatches: tolerant filter regardless of raw vs canonical storage', () => {
  assert.equal(partyMatches('R', 'Republican'), true);
  assert.equal(partyMatches('DEM', 'Democrat'), true);
  assert.equal(partyMatches('Republican', 'Republican'), true);
  assert.equal(partyMatches('D', 'Republican'), false);
  assert.equal(partyMatches('I', 'Independent/NPA'), true);
});

test('canonicalBool: Y/N/T/F/1/0 with unknown → undefined', () => {
  assert.equal(canonicalBool('Y'), true);
  assert.equal(canonicalBool('true'), true);
  assert.equal(canonicalBool('1'), true);
  assert.equal(canonicalBool('N'), false);
  assert.equal(canonicalBool('0'), false);
  assert.equal(canonicalBool(''), undefined);
  assert.equal(canonicalBool('maybe'), undefined);
});
