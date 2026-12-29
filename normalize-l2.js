// Normalize a raw L2 voter-file row into the shape GHL expects. L2 exports vary
// by state and product; column names are matched case-insensitively against a set
// of known aliases so one normalizer handles most L2 files. Unmapped columns are
// ignored. Output keys match the custom-field NAMES in ../../ghl-snapshot/config/taxonomy.js
// (n8n maps names → field ids per tenant at push time).

// Column-name aliases, matched case-insensitively (first non-empty match wins). Exported so
// callers can report which of a file's headers went unrecognized (see unmappedHeaders).
export const ALIASES = {
  l2VoterId:   ['lalvoterid', 'l2_voter_id', 'voter_id', 'voterid', 'sos_voterid', 'statevoterid', 'state_voter_id', 'registrant_id'],
  firstName:   ['first_name', 'firstname', 'voters_firstname', 'nm_first', 'fname', 'given_name'],
  lastName:    ['last_name', 'lastname', 'voters_lastname', 'nm_last', 'lname', 'surname', 'family_name'],
  phone:       ['phone', 'phone_number', 'cellphone', 'cell_phone', 'cell', 'voters_phone', 'voters_cellphone', 'telephone', 'mobile', 'mobile_phone'],
  email:       ['email', 'email_address', 'email1', 'personal_email', 'voters_email'],
  precinct:    ['precinct', 'precinct_name', 'precinct_code', 'voters_precinct', 'precinctname'],
  county:      ['county', 'county_name', 'countyname', 'voters_countyname'],
  cd:          ['congressional_district', 'cd', 'us_congressional_district'],
  hd:          ['state_house_district', 'hd', 'legislative_district_lower', 'state_leg_lower'],
  sd:          ['state_senate_district', 'sd', 'legislative_district_upper', 'state_leg_upper'],
  party:       ['party', 'parties_description', 'registered_party', 'party_affiliation', 'party_name', 'voters_party'],
  regDate:     ['registration_date', 'voters_registrationdate', 'reg_date'],
  turnout:     ['turnout_score', 'general_turnout_score', 'ge_turnout', 'turnout', 'general_turnout'],
  support:     ['support_score', 'party_support_score', 'candidate_support_score'],
  votePropensity: ['vote_propensity', 'general_votes', 'vote_frequency'],
  address1:    ['residence_addresses_addressline', 'residence_address_line_1', 'address_line_1', 'reg_address_1', 'address', 'address1', 'street_address', 'voters_address'],
  city:        ['residence_addresses_city', 'reg_city', 'city', 'town', 'voters_city'],
  state:       ['residence_addresses_state', 'reg_state', 'state', 'st', 'voters_state'],
  postalCode:  ['residence_addresses_zip', 'reg_zip', 'zip', 'zip5', 'zipcode', 'zip_code', 'postal_code', 'voters_zip'],
  partisan:    ['partisan_score', 'partisanship_score', 'partisanship', 'party_lean', 'partisan_lean', 'partisan'],
  donorProp:   ['donor_score', 'donor_propensity', 'contributor_score'],
  volProp:     ['volunteer_score', 'volunteer_propensity', 'activist_score'],
  latitude:    ['residence_addresses_latitude', 'latitude', 'lat', 'geo_latitude', 'voters_latitude'],
  longitude:   ['residence_addresses_longitude', 'longitude', 'lng', 'lon', 'geo_longitude', 'voters_longitude'],
};

// Every header spelling we recognize, lowercased — for reporting unmapped columns.
const KNOWN_HEADERS = new Set(Object.values(ALIASES).flat());

// Given a CSV's header names, return the ones we don't recognize (and therefore ignore on import).
// Lets the caller surface "these columns were dropped" instead of losing them silently.
export function unmappedHeaders(headers) {
  return (headers || [])
    .map((h) => (h == null ? '' : String(h).trim()))
    .filter((h) => h !== '' && !KNOWN_HEADERS.has(h.toLowerCase()));
}

const PARTY_MAP = {
  d: 'Democrat', dem: 'Democrat', democrat: 'Democrat', democratic: 'Democrat',
  r: 'Republican', rep: 'Republican', republican: 'Republican',
  i: 'Independent/NPA', npa: 'Independent/NPA', independent: 'Independent/NPA',
  u: 'Unknown', unaffiliated: 'Independent/NPA', '': 'Unknown',
};

// Build a lowercased-key view of the row once, so alias lookup is O(1).
function lower(row) {
  const out = {};
  for (const k of Object.keys(row)) out[k.toLowerCase().trim()] = row[k];
  return out;
}
function pick(lc, aliases) {
  for (const a of aliases) if (lc[a] != null && String(lc[a]).trim() !== '') return String(lc[a]).trim();
  return undefined;
}

// US phone → E.164 (+1XXXXXXXXXX). Returns undefined if it can't be made valid,
// so we never push a junk number into the send engine.
export function normalizePhone(raw) {
  if (!raw) return undefined;
  let d = String(raw).replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  if (d.length !== 10) return undefined;
  if (d[0] === '0' || d[0] === '1') return undefined; // invalid US area code
  return `+1${d}`;
}

const titleCase = (s) => s ? s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : s;

// Deterministic voter-universe / GOTV assignment (doc 10, light version).
// Inputs: { party (canonical), partisan (0=strong D … 100=strong R, or null),
// turnout (0-100 or null) } + the campaign's own party. Everything downstream
// (universes, Cut Turf, October suppression) keys off the outputs here.
const CAT_NAMES = {
  1: 'Base High Turnout', 2: 'Base Medium Turnout', 3: 'Base Low Turnout',
  4: 'Lean Ours High', 5: 'Lean Ours Medium', 6: 'Lean Ours Low',
  7: 'Swing High Turnout', 8: 'Swing Medium', 9: 'Swing Low',
  10: 'Lean Opponent High', 11: 'Lean Opponent Low', 12: 'Opponent',
};
const CAT_MATRIX = {
  'Base|High': 1, 'Base|Medium': 2, 'Base|Low': 3,
  'Lean Ours|High': 4, 'Lean Ours|Medium': 5, 'Lean Ours|Low': 6,
  'Swing|High': 7, 'Swing|Medium': 8, 'Swing|Low': 9,
  'Lean Opponent|High': 10, 'Lean Opponent|Medium': 11, 'Lean Opponent|Low': 11,
  'Opponent|High': 12, 'Opponent|Medium': 12, 'Opponent|Low': 12,
};

// The campaign's party is the pivot: its registrants are Base, the other major party's are Opponent.
// Only a Democratic or Republican campaign has that pivot. An independent, third-party or nonpartisan
// campaign — or one whose party isn't set — has no party base, so registration and D/R lean say nothing
// about support: everyone is Swing, tiered by turnout (Persuasion). (Before v0.3.0 anything that wasn't
// "Dem" was treated as Republican, so an Independent campaign got Republicans as its Base.)
export function campaignPivot(campaignParty) {
  const p = String(campaignParty || '').trim();
  if (/^d$/i.test(p) || /\bdem/i.test(p)) return 'D';
  if (/^r$/i.test(p) || /\b(rep|gop)/i.test(p)) return 'R';
  return null;
}

export function computeUniverse(input, campaignParty) {
  input = input || {};
  const cp = campaignPivot(campaignParty);
  const party = String(input.party || '');
  const isOwn = cp === 'R' ? /republican/i.test(party) : cp === 'D' ? /democrat/i.test(party) : false;
  const isOpp = cp === 'R' ? /democrat/i.test(party) : cp === 'D' ? /republican/i.test(party) : false;
  const num = (v) => (v != null && v !== '' && !isNaN(Number(v)) ? Number(v) : null);
  const ps = num(input.partisan);
  const partisanKnown = ps != null;

  let alignment;
  if (!cp) alignment = 'Swing'; // no party pivot -> nobody is Base/Opponent by registration or D/R lean
  else if (isOwn) alignment = 'Base';
  else if (isOpp) alignment = 'Opponent';
  else if (!partisanKnown) alignment = 'Swing'; // unaffiliated w/ no lean model → treat as swing
  else {
    const leanOurs = cp === 'R' ? ps >= 60 : ps <= 40;
    const leanOpp = cp === 'R' ? ps <= 40 : ps >= 60;
    alignment = leanOurs ? 'Lean Ours' : leanOpp ? 'Lean Opponent' : 'Swing';
  }

  const t = num(input.turnout);
  const tier = t == null ? 'Low' : t >= 80 ? 'High' : t >= 50 ? 'Medium' : 'Low';
  const category = CAT_MATRIX[alignment + '|' + tier] || 12;
  const categoryName = CAT_NAMES[category];
  const priority = [1, 7].includes(category) ? 'Critical'
    : [2, 4, 5, 8].includes(category) ? 'High'
    : [3, 6].includes(category) ? 'Medium'
    : [9, 10].includes(category) ? 'Low' : 'None';

  const full = category >= 1 && category <= 8;      // all channels
  const light = category === 9 || category === 10;  // no canvass, phone/mail/digital only
  const channels = { canvass: full, phone: full || light, mail: full || light, digital: full || light };

  const universeType = (alignment === 'Base' || alignment === 'Lean Ours') ? 'GOTV'
    : alignment === 'Swing' ? 'Persuasion' : 'Low Priority';

  const catStr = ('0' + category).slice(-2);
  const tags = ['gotv-cat-' + catStr];
  tags.push(universeType === 'GOTV' ? 'universe-gotv' : universeType === 'Persuasion' ? 'universe-persuasion' : 'universe-low-priority');

  return {
    alignment, category, categoryName, categoryLabel: catStr + ' - ' + categoryName,
    priority, universeType, channels, tags, partisanKnown, partyPivot: cp,
  };
}

export function normalizeL2Row(row, campaignParty) {
  const lc = lower(row);
  const g = (key) => pick(lc, ALIASES[key]);

  const partyRaw = (g('party') || '').toLowerCase().trim();
  const num = (v) => (v != null && v !== '' && !isNaN(Number(v)) ? Number(v) : undefined);
  // Geo: keep as strings (GHL custom fields are text); only accept plausible coords.
  const coord = (v, lo, hi) => { const n = num(v); return (n != null && n >= lo && n <= hi) ? String(n) : undefined; };

  const contact = {
    l2VoterId: g('l2VoterId'),
    firstName: titleCase(g('firstName')),
    lastName:  titleCase(g('lastName')),
    phone:     normalizePhone(g('phone')),
    email:     g('email') ? g('email').toLowerCase() : undefined,
    address1:  titleCase(g('address1')),
    city:      titleCase(g('city')),
    state:     g('state') ? g('state').toUpperCase() : undefined,
    postalCode: g('postalCode'),
    customFields: {
      'L2 Voter ID':            g('l2VoterId'),
      'Precinct':               g('precinct'),
      'County':                 titleCase(g('county')),
      'Congressional District': g('cd'),
      'State House District':    g('hd'),
      'State Senate District':   g('sd'),
      'Party Registration':      PARTY_MAP[partyRaw] || 'Unknown',
      'Registration Date':       g('regDate'),
      'Turnout Score':           num(g('turnout')),
      'Support Score':           num(g('support')),
      'Vote Propensity':         g('votePropensity'),
      'Partisan Score':          num(g('partisan')),
      'Donor Propensity':        num(g('donorProp')),
      'Volunteer Propensity':    num(g('volProp')),
      'Latitude':                coord(g('latitude'), -90, 90),
      'Longitude':               coord(g('longitude'), -180, 180),
    },
    tags: ['voter-imported'],
  };

  // Voter-universe / GOTV assignment — only when the campaign's own party is known
  // (it's the pivot for alignment). Adds the universe custom fields + tags in place.
  if (campaignParty) {
    const u = computeUniverse(
      { party: contact.customFields['Party Registration'], partisan: num(g('partisan')), turnout: num(g('turnout')) },
      campaignParty,
    );
    Object.assign(contact.customFields, {
      'Party Alignment': u.alignment,
      'GOTV Category':   u.categoryLabel,
      'GOTV Priority':   u.priority,
      'Universe Type':   u.universeType,
      'Include in Canvass': u.channels.canvass ? 'Yes' : undefined,
      'Include in Phone':   u.channels.phone ? 'Yes' : undefined,
      'Include in Mail':    u.channels.mail ? 'Yes' : undefined,
      'Include in Digital': u.channels.digital ? 'Yes' : undefined,
    });
    contact.tags.push(...u.tags);
    contact._universe = u;
  }

  // A voter with no reachable channel can't be messaged — flag for review rather
  // than silently importing an un-contactable row.
  contact._contactable = Boolean(contact.phone || contact.email);
  return contact;
}
