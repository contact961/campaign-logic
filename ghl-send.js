// Thin GHL write helpers for n8n — the ONLY place n8n treats GHL as a send/store
// endpoint. n8n owns who/when/which-message; these calls just execute the write
// on the tenant's registered number. Every send inherits GHL's DND/opt-out
// enforcement automatically (a contact tagged sys-optout is set to DND, and GHL
// blocks the API send), so this is belt-and-suspenders with the sys-optout check
// n8n already does upstream.
//
// Conversations API uses Version 2021-04-15; classic contact objects use
// 2021-07-28. Both pinned here; if a call 422s, verify the shape at
// https://marketplace.gohighlevel.com/docs and change it in this one file.

const BASE = 'https://services.leadconnectorhq.com';

async function ghl(token, version, method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Version: version,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`GHL ${method} ${path} -> ${res.status}: ${await res.text()}`);
  return res.json();
}

// Send an SMS through the tenant's A2P-registered number. `message` is the
// already-rendered body (n8n did the template + custom-value substitution and,
// for solicitations, appended the Paid For By disclaimer).
export function sendSms(tenant, contactId, message) {
  return ghl(tenant.ghlToken, '2021-04-15', 'POST', '/conversations/messages', {
    type: 'SMS',
    contactId,
    message,
  });
}

export function sendEmail(tenant, contactId, subject, html) {
  return ghl(tenant.ghlToken, '2021-04-15', 'POST', '/conversations/messages', {
    type: 'Email',
    contactId,
    subject,
    html,
  });
}

export function addTags(tenant, contactId, tags) {
  if (!tags?.length) return Promise.resolve({});
  return ghl(tenant.ghlToken, '2021-07-28', 'POST', `/contacts/${contactId}/tags`, { tags });
}

export function removeTags(tenant, contactId, tags) {
  if (!tags?.length) return Promise.resolve({});
  return ghl(tenant.ghlToken, '2021-07-28', 'DELETE', `/contacts/${contactId}/tags`, { tags });
}
