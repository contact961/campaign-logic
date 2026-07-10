// Tenant resolution — THE core multi-tenancy primitive. Every inbound webhook
// (GHL message, ActBlue donation, form submit) carries a locationId; every n8n
// workflow starts by resolving that id to the tenant's config (GHL token, A2P
// number, Anthropic key, tier thresholds, custom-value ids). One set of
// workflows, N tenants — driven by this lookup, never by duplicated workflows.
//
// The config store is external (Postgres/Supabase recommended for a product).
// This module is the pure shape + validation; wire `loadTenants` to your store.

// A frozen example of one tenant record. Real records live in the datastore,
// one row per cloned sub-account, populated during onboarding.
export const TENANT_SHAPE = {
  locationId: 'ghl-subaccount-id',      // join key from every webhook
  ghlToken: 'PIT-or-oauth-token',
  anthropicKey: 'sk-ant-...',           // per-tenant so usage/billing is attributable
  a2pNumber: '+1512...',                // the registered sending number
  donorConfig: {                        // feeds lib/donor-tier.js
    tiers: [{ tag: 'donor-tier-grassroots', min: 0 }, { tag: 'donor-tier-mid', min: 250 }, { tag: 'donor-tier-major', min: 1000 }],
    contributionLimit: 3300,
    itemizationThreshold: 200,
  },
  fieldIds: {},                         // custom-field NAME → GHL field id (per sub-account)
  active: true,
};

const REQUIRED = ['locationId', 'ghlToken', 'anthropicKey', 'a2pNumber'];

export function validateTenant(t) {
  const missing = REQUIRED.filter((k) => !t || !t[k]);
  if (missing.length) throw new Error(`tenant ${t?.locationId || '?'} missing: ${missing.join(', ')}`);
  if (t.active === false) throw new Error(`tenant ${t.locationId} is inactive`);
  return t;
}

// Given all tenant rows and an inbound locationId, return the validated tenant or
// throw. Pure — n8n passes in whatever `loadTenants()` fetched.
export function resolveTenant(tenants, locationId) {
  const t = (tenants || []).find((x) => x.locationId === locationId);
  if (!t) throw new Error(`no tenant for locationId ${locationId} — refuse to process (no cross-tenant fallback)`);
  return validateTenant(t);
}
