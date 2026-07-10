// Donor tiering + compliance flags, computed in n8n when an ActBlue/WinRed
// donation event arrives. Pure function of (donationEvent, priorState, tenantConfig)
// → the fields + tags to write back to GHL. This is the logic GHL's native
// workflow builder can't cleanly express (cumulative math, FEC limits).
//
// tenantConfig.tiers: ascending [{tag, min}] cumulative-giving bands.
// tenantConfig.contributionLimit: per-donor legal max for the cycle (e.g. 3300).
// tenantConfig.itemizationThreshold: FEC aggregate that requires occupation/employer (200).

export const DEFAULT_TIERS = [
  { tag: 'donor-tier-grassroots', min: 0 },
  { tag: 'donor-tier-mid',        min: 250 },
  { tag: 'donor-tier-major',      min: 1000 },
];

function tierFor(total, tiers) {
  let hit = tiers[0];
  for (const t of tiers) if (total >= t.min) hit = t;
  return hit.tag;
}

export function computeDonorState(event, prior = {}, cfg = {}) {
  const tiers = cfg.tiers || DEFAULT_TIERS;
  const limit = cfg.contributionLimit ?? 3300;
  const itemize = cfg.itemizationThreshold ?? 200;

  const amount = Number(event.amount) || 0;
  const priorTotal = Number(prior.totalCycle) || 0;
  const priorCount = Number(prior.giftCount) || 0;
  const newTotal = Math.round((priorTotal + amount) * 100) / 100;

  const isRecurring = event.recurring === true || event.recurrenceType === 'recurring';
  const platform = /anedot/i.test(event.source || '') ? 'Anedot'
                 : /winred/i.test(event.source || '') ? 'WinRed'
                 : /actblue/i.test(event.source || '') ? 'ActBlue' : 'Other';

  const tierTag = tierFor(newTotal, tiers);
  const maxed = newTotal >= limit;
  const needsEmployerInfo = newTotal >= itemize && !(event.employer && event.occupation);

  const tags = [
    tierTag,
    isRecurring ? 'donor-recurring' : 'donor-onetime',
    platform === 'Anedot' ? 'donor-anedot' : platform === 'WinRed' ? 'donor-winred' : platform === 'ActBlue' ? 'donor-actblue' : null,
    maxed ? 'donor-maxed' : null,
    needsEmployerInfo ? 'donor-needs-employer-info' : null,
  ].filter(Boolean);

  // A lapsed donor who gives again should shed the lapsed tag — n8n removes any
  // tag in tagsToRemove after applying tags.
  const tagsToRemove = ['donor-lapsed'];
  // If they crossed into a higher tier, strip the lower-tier tags so only the
  // current tier remains.
  for (const t of tiers) if (t.tag !== tierTag) tagsToRemove.push(t.tag);

  return {
    tags,
    tagsToRemove,
    customFields: {
      'Total Contributed (Cycle)': newTotal,
      'Last Gift Amount':          amount,
      'Last Gift Date':            event.date,
      'First Gift Date':           prior.firstGiftDate || event.date,
      'Gift Count':                priorCount + 1,
      'Recurring Amount':          isRecurring ? amount : (prior.recurringAmount ?? 0),
      'Recurring Status':          isRecurring ? 'Active' : (prior.recurringStatus || 'None'),
      'Contribution Limit Remaining': Math.max(0, Math.round((limit - newTotal) * 100) / 100),
      'Employer':                  event.employer || prior.employer,
      'Occupation':                event.occupation || prior.occupation,
      'Donor Platform':            platform,
      'FEC Itemized':              newTotal >= itemize ? 'Yes' : undefined,
    },
    // Drives which thank-you / ask sequence n8n triggers next.
    thankYouTrack: tierTag === 'donor-tier-major' ? 'major' : 'grassroots',
    maxed,
  };
}
