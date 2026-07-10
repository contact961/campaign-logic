// Translate an outbound message into a contact's Preferred Language via Claude.
//
// ARCHITECTURE — translate the TEMPLATE, not the recipient. Do NOT call this once
// per contact at send time: a 5,000-person Spanish blast would make 5,000
// identical translation calls (cost) and could word the same message 5,000
// slightly different ways (inconsistency). Instead:
//   1. When a template is approved, translate it ONCE per target language.
//   2. A bilingual staffer reviews each language variant (persuasion content
//      carries the same mistranslation risk as auto-drafted content — review it).
//   3. Cache the approved variants per (templateId, language) in the tenant store.
//   4. At send time n8n picks the variant matching the contact's Preferred
//      Language, falling back to English. No per-recipient API call.
// Transactional messages (thank-you, shift reminder) are lower-risk and can skip
// the human-review step; persuasion/policy content should not.
//
// Model: Haiku 4.5 is a fine, cheap default for major languages; bump `model` to
// 'claude-sonnet-5' for higher-stakes or lower-resource languages.

// Tokens the model must copy through verbatim so merge fields, links, and the
// carrier opt-out keyword keep working after translation.
export const PROTECTED_TOKENS = ['STOP', 'HELP'];

export function needsTranslation(lang) {
  const l = (lang || '').trim().toLowerCase();
  return Boolean(l) && l !== 'english' && l !== 'en';
}

const system = (targetLanguage, protect) =>
`Translate the user's campaign SMS/email message into ${targetLanguage}. This is for a US political campaign.
Rules:
- Output ONLY the translated message. No preamble, no notes, no quotes.
- Copy through UNCHANGED: any {{...}} merge tag, any URL, and these literal tokens: ${protect.join(', ')}.
- Do NOT translate proper names — the candidate's name and the "Paid for by" committee name stay exactly as written.
- Keep the opt-out keyword STOP in English so carrier opt-out still works (you may add a translated hint before it).
- Match the tone and keep it concise enough for a text message.`;

// PURE: build the Messages API request body.
export function buildTranslateRequest(text, targetLanguage, { model = 'claude-haiku-4-5', maxTokens = 600, doNotTranslate = [] } = {}) {
  const protect = [...PROTECTED_TOKENS, ...doNotTranslate];
  return {
    model,
    max_tokens: maxTokens,
    system: system(targetLanguage, protect),
    messages: [{ role: 'user', content: String(text || '') }],
  };
}

// PURE: pull the translation out; fail SAFE (return the original English) on a
// refusal or empty result rather than sending nothing.
export function parseTranslation(apiResponse, fallback) {
  if (apiResponse?.stop_reason === 'refusal') return fallback;
  const t = (apiResponse?.content || []).find((b) => b.type === 'text')?.text;
  return (t && t.trim()) || fallback;
}

// IMPURE: translate one string. English/unset → returns source with no API call.
export async function translate(text, targetLanguage, apiKey, opts = {}) {
  if (!needsTranslation(targetLanguage)) return text;
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(buildTranslateRequest(text, targetLanguage, opts)),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`);
  return parseTranslation(await res.json(), text); // fall back to the original on empty
}
