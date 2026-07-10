// Tolerant mapping of raw L2 voter-file codes -> the canonical values our GHL
// taxonomy + segments use. L2 party columns vary by state/product ("D", "DEM",
// "Democratic Party", "REP", "GOP", ...), and we deliberately do NOT normalize on
// import (the bulk CSV load happens in GHL's native importer). So any segmentation
// MUST compare THROUGH these helpers instead of raw strings. Canonical values map
// to themselves (idempotent), so a segment works whether the stored value is raw
// ("R") or already canonical ("Republican").
//
// Canonical party set matches ghl-snapshot/config/taxonomy.js "Party Registration"
// options: ['Democrat','Republican','Independent/NPA','Other','Unknown'].

const PARTY = {
  d: 'Democrat', dem: 'Democrat', democrat: 'Democrat', democratic: 'Democrat', 'democratic party': 'Democrat',
  r: 'Republican', rep: 'Republican', gop: 'Republican', republican: 'Republican', 'republican party': 'Republican',
  i: 'Independent/NPA', ind: 'Independent/NPA', np: 'Independent/NPA', npa: 'Independent/NPA',
  non_partisan: 'Independent/NPA', nonpartisan: 'Independent/NPA', independent: 'Independent/NPA',
  unaffiliated: 'Independent/NPA', une: 'Independent/NPA', 'independent/npa': 'Independent/NPA',
  g: 'Other', grn: 'Other', green: 'Other', l: 'Other', lib: 'Other', libertarian: 'Other', other: 'Other',
  u: 'Unknown', unk: 'Unknown', unknown: 'Unknown', '': 'Unknown',
};

// Any raw/canonical party value -> one of the 5 canonical options. Unmapped
// non-empty values fall to 'Other' (a real voter with a party we don't model),
// empty/nullish -> 'Unknown'.
export function canonicalParty(raw) {
  if (raw == null) return 'Unknown';
  const k = String(raw).trim().toLowerCase();
  if (!k) return 'Unknown';
  return PARTY[k] || 'Other';
}

// True when a contact's (possibly raw) party equals the target canonical party.
// e.g. partyMatches('R', 'Republican') === true; partyMatches('DEM', 'Democrat') === true.
// Segment code: rows.filter(c => partyMatches(c.party, 'Republican')).
export function partyMatches(rawValue, targetCanonical) {
  return canonicalParty(rawValue) === canonicalParty(targetCanonical);
}

// Yes/No-ish L2 flags arrive as Y/N, T/F, 1/0, TRUE/FALSE, ACTIVE/INACTIVE.
// Returns true/false, or undefined when it can't be determined (so a filter can
// tell "no" apart from "unknown").
export function canonicalBool(raw) {
  if (raw == null) return undefined;
  const k = String(raw).trim().toLowerCase();
  if (k === '') return undefined;
  if (['y', 'yes', 't', 'true', '1', 'active'].includes(k)) return true;
  if (['n', 'no', 'f', 'false', '0', 'inactive'].includes(k)) return false;
  return undefined;
}
