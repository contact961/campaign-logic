// Inbound SMS/email intent classification via the Claude Messages API.
// Model: claude-haiku-4-5 — the right cost tier for high-volume triage, and it
// supports structured outputs so the result is guaranteed-parseable JSON.
//
// This is the "AI classifies, routes, escalates edge cases" layer. It NEVER
// auto-sends policy/persuasion content — it only labels intent; n8n then applies
// tags, fires canned replies for mechanical cases, and escalates the rest to a
// human. Split into pure buildRequest/parseResponse/routeIntent (unit-tested)
// and one impure callClaude (fetch) so the logic is testable without the network.

export const INTENTS = ['opt_out', 'wrong_number', 'question', 'support', 'attack', 'sensitive', 'other'];

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    intent: { type: 'string', enum: INTENTS },
    confidence: { type: 'number' },
    reason: { type: 'string' },
  },
  required: ['intent', 'confidence', 'reason'],
};

const SYSTEM = `You classify inbound messages to a US political campaign's contact list.
Return exactly one intent:
- opt_out: any request to stop/unsubscribe (STOP, "remove me", "quit", "leave me alone").
- wrong_number: says this isn't the person, or "wrong number".
- question: a genuine question about the candidate, issues, voting, or events.
- support: positive/supportive with no question ("go get em", "I voted", a donation offer).
- attack: hostile, abusive, or trolling with no genuine question.
- sensitive: mentions self-harm, threats, a personal crisis, legal/press matters, or anything a human must see.
Anything else: other.
Base the label ONLY on the message text. Do not answer the message.`;

// PURE: build the Messages API request body for a given inbound message.
export function buildRequest(inbound, { model = 'claude-haiku-4-5', maxTokens = 200 } = {}) {
  return {
    model,
    max_tokens: maxTokens,
    system: SYSTEM,
    messages: [{ role: 'user', content: String(inbound || '').slice(0, 2000) }],
    output_config: { format: { type: 'json_schema', schema: SCHEMA } },
  };
}

// PURE: pull the structured result out of a Messages API response object.
export function parseResponse(apiResponse) {
  if (apiResponse?.stop_reason === 'refusal') {
    return { intent: 'sensitive', confidence: 1, reason: 'model_refusal' };
  }
  const text = (apiResponse?.content || []).find((b) => b.type === 'text')?.text;
  if (!text) throw new Error('classify: no text block in response');
  const out = JSON.parse(text);
  if (!INTENTS.includes(out.intent)) out.intent = 'other';
  return out;
}

// PURE: turn an intent into the tag + routing decision n8n executes.
// escalate=true means notify staff / set sys-needs-human. autoReply names a
// canned template key (or null). Low-confidence non-optout falls through to human.
export function routeIntent({ intent, confidence = 1 }, { minConfidence = 0.6 } = {}) {
  switch (intent) {
    case 'opt_out':      return { tags: ['sys-optout'], escalate: false, autoReply: 'optout-confirm', suppressAll: true };
    case 'wrong_number': return { tags: ['sys-wrong-number', 'sys-do-not-contact'], escalate: false, autoReply: null };
    case 'attack':       return { tags: [], escalate: false, autoReply: null }; // log + ignore; don't engage
    case 'sensitive':    return { tags: ['sys-needs-human'], escalate: true, autoReply: null };
    case 'support':      return { tags: [], escalate: false, autoReply: 'support-thanks' };
    case 'question':
      return confidence >= minConfidence
        ? { tags: [], escalate: false, autoReply: 'question-ack' } // n8n picks a canned answer by keyword
        : { tags: ['sys-needs-human'], escalate: true, autoReply: null };
    default:
      return { tags: ['sys-needs-human'], escalate: true, autoReply: null };
  }
}

// IMPURE: the only function that touches the network. Uses native fetch (Node 18+
// / n8n Code node). Reads the key from the tenant-scoped config, never a global.
export async function callClaude(inbound, apiKey, opts = {}) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify(buildRequest(inbound, opts)),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`);
  return parseResponse(await res.json());
}
