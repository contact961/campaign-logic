// Dedupe/merge logic for pushing an L2 batch into a shared contact DB where the
// same person may already exist as a volunteer or donor. Pure function: it takes
// the incoming normalized rows plus a snapshot of existing contacts (however n8n
// fetched them — GHL search, a cached table) and decides, per row, whether to
// CREATE, MERGE into an existing contact, or FLAG for a human.
//
// Match precedence: L2 Voter ID (exact) > phone (E.164) > email. Name+address
// matching is deliberately NOT done here — it's error-prone and belongs in a
// dedicated matching service, not a generic CRM push.

const norm = (s) => (s == null ? '' : String(s).trim().toLowerCase());

// Build lookup indexes over existing contacts once per batch.
function index(existing) {
  const byVoterId = new Map(), byPhone = new Map(), byEmail = new Map();
  for (const c of existing) {
    const vid = norm(c.customFields?.['L2 Voter ID']);
    if (vid) byVoterId.set(vid, c);
    if (c.phone) byPhone.set(norm(c.phone), c);
    if (c.email) byEmail.set(norm(c.email), c);
  }
  return { byVoterId, byPhone, byEmail };
}

export function planDedupe(incoming, existing = []) {
  const idx = index(existing);
  const seenVoterId = new Set(); // catch dupes WITHIN the incoming batch too
  const plan = { create: [], merge: [], flag: [] };

  for (const row of incoming) {
    if (!row._contactable) { plan.flag.push({ row, reason: 'no-contact-channel' }); continue; }

    const vid = norm(row.l2VoterId);
    if (vid && seenVoterId.has(vid)) { plan.flag.push({ row, reason: 'duplicate-in-batch' }); continue; }
    if (vid) seenVoterId.add(vid);

    // 1) exact voter-file id match → same person, merge voter fields in.
    const byId = vid && idx.byVoterId.get(vid);
    if (byId) { plan.merge.push({ row, existingId: byId.id, matchedOn: 'l2VoterId' }); continue; }

    // 2) phone match → likely a volunteer/donor already in the DB. Merge, but tag
    //    for review since a shared household phone can cause a false match.
    const byPhone = row.phone && idx.byPhone.get(norm(row.phone));
    if (byPhone) {
      plan.merge.push({ row, existingId: byPhone.id, matchedOn: 'phone', review: true });
      continue;
    }

    // 3) email match → same treatment as phone.
    const byEmail = row.email && idx.byEmail.get(norm(row.email));
    if (byEmail) { plan.merge.push({ row, existingId: byEmail.id, matchedOn: 'email', review: true }); continue; }

    // 4) net-new contact.
    plan.create.push({ row });
  }
  return plan;
}
