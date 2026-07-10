// Retry/backoff wrapper for GHL LeadConnector calls made from n8n Code nodes.
//
//   makeGhlRequest(http, opts) -> async ghlRequest(reqOpts)
//     * retries 429 (rate limit) + 5xx with exponential backoff, honoring Retry-After
//     * optional `pace` ms delay after each call to proactively stay under burst limits
//     * non-retriable errors (4xx other than 429) throw immediately
//     * ghlRequest.stats = { calls, retries, rateLimited } — instrumentation for load tests
//
// `http` must be a callable returning a Promise. Inside an n8n Code node, pass
//   makeGhlRequest(this.helpers.httpRequest.bind(this), { maxRetries: 6 })
// (bind so the helper keeps its context when called from here).
//
// opts._sleep / opts._rand are injectable so the unit tests run instantly & deterministically.
// GHL v2 limits are ~100 requests / 10s burst and ~200k/day per location; at real
// voter-file size the sequential create/update loop WILL hit 429s without this.

export function statusOf(e) {
  return (e && (e.statusCode || e.httpCode || e.status ||
    (e.response && (e.response.statusCode || e.response.status)) ||
    (e.cause && (e.cause.statusCode || e.cause.status)))) || 0;
}

export function retryAfterMs(e) {
  var h = e && e.response && e.response.headers;
  if (!h) return null;
  var ra = h['retry-after'] != null ? h['retry-after'] : h['Retry-After'];
  if (ra == null) return null;
  var n = Number(ra);
  return isNaN(n) ? null : Math.max(0, n * 1000);
}

export function makeGhlRequest(http, opts) {
  opts = opts || {};
  var maxRetries = opts.maxRetries != null ? opts.maxRetries : 5;
  var baseDelay = opts.baseDelay != null ? opts.baseDelay : 500;
  var maxDelay = opts.maxDelay != null ? opts.maxDelay : 20000;
  var pace = opts.pace != null ? opts.pace : 0;
  var sleep = opts._sleep || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var rand = opts._rand || Math.random;
  var stats = { calls: 0, retries: 0, rateLimited: 0 };
  async function ghlRequest(reqOpts) {
    for (var attempt = 0; ; attempt++) {
      try {
        stats.calls++;
        var res = await http(reqOpts);
        if (pace) await sleep(pace);
        return res;
      } catch (e) {
        var status = statusOf(e);
        var retriable = status === 429 || (status >= 500 && status <= 599);
        if (!retriable || attempt >= maxRetries) throw e;
        if (status === 429) stats.rateLimited++;
        stats.retries++;
        var ra = retryAfterMs(e);
        var backoff = Math.min(maxDelay, baseDelay * Math.pow(2, attempt));
        var wait = ra != null ? ra : backoff + Math.floor(rand() * 250);
        await sleep(wait);
      }
    }
  }
  ghlRequest.stats = stats;
  return ghlRequest;
}
