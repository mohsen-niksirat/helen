// Pure Manus key-pool policy (no 'sdk' import — testable with plain node).
//
// Manus free tier: ~10 image generations/edits per day per ACCOUNT. The
// admin (and only the admin — /admin wizard is behind the isAdmin checks)
// adds several Manus API keys; each key is saved as its own Manus provider
// via /admin → ➕ افزودن ارائه‌دهنده → Manus.
//
// Policy — SEQUENTIAL DRAIN (top → bottom):
//   • Keys are used in the order they were added. The FIRST key without
//     an active exhaustion mark is used for every render until Manus
//     refuses with the daily quota message; then the next key takes over.
//   • A refused key is marked exhausted (lib/cron/markManusKey, called by
//     both the cf-worker and the GitHub worker) until the next 00:00 UTC
//     reset (= 03:30 Tehran), and the admin gets a direct message.

// All usable Manus providers: kind=manus, enabled, non-empty key,
// oldest first (rotation order = the order keys were added in /admin).
export function manusKeyPool(providers) {
  return (providers || [])
    .filter((p) => p && p.kind === 'manus' && p.enabled !== false && String(p.apiKey || '').trim())
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

// Rotation is a thing of the past — drain needs 1+ usable key.

// Epoch second of the next 00:00 UTC (Manus daily quota reset;
// = 03:30 Tehran, Iran has no DST).
export function nextQuotaResetSec(nowSec = Math.floor(Date.now() / 1000)) {
  return Math.floor(nowSec / 86400) * 86400 + 86400;
}

// HH:MM wall-clock in Tehran (UTC+03:30, fixed) for an epoch second.
export function formatTehranClock(epochSec) {
  const t = new Date((Number(epochSec) + 3.5 * 3600) * 1000);
  const hh = String(t.getUTCHours()).padStart(2, '0');
  const mm = String(t.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

// Keys without an active exhaustion mark, in pool order. `exhausted` maps
// providerId → reset epoch second (marks older than nowSec are expired).
export function usableKeys(pool, exhausted = {}, nowSec = Math.floor(Date.now() / 1000)) {
  return (pool || []).filter((p) => {
    const ex = p && p.id ? Number(exhausted[p.id]) : NaN;
    return !Number.isFinite(ex) || ex <= nowSec;
  });
}

// ---------------------------------------------------------------- quota & failover

// Manus refuses a render when the account's daily free image quota is
// gone (e.g. "today's free image-generation limit has been reached
// (10/10)"). The task still ends up "completed" — just without an image.
export function isManusQuotaText(text) {
  return /limit has been reached|image.?generation.{0,40}limit|daily.{0,40}limit|\b10\s*\/\s*10\b/i
    .test(String(text || ''));
}

export function isManusQuotaError(msg) {
  return /quota|daily image limit|limit has been reached/i.test(String(msg || ''));
}

// Scan assistant/status texts of a finished-but-empty task for a quota
// refusal (v2 task.listMessages payload or any list of strings/objects).
export function manusTaskHitQuota(node) {
  const texts = [];
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const item of n) visit(item);
      return;
    }
    if (typeof n.content === 'string') texts.push(n.content);
    if (typeof n.text === 'string') texts.push(n.text);
    if (n.assistant_message && typeof n.assistant_message.content === 'string') {
      texts.push(n.assistant_message.content);
    }
    if (typeof n.brief === 'string') texts.push(n.brief);
    for (const k of ['messages', 'output', 'data', 'content']) {
      if (n[k]) visit(n[k]);
    }
  };
  visit(node);
  return texts.some(isManusQuotaText);
}

// Failover chain for one render: the assigned key first, then the rest of
// the Manus pool (rotation order). Quota errors move to the next key.
export function manusFailoverChain(provider, pool) {
  const chain = [];
  const seen = new Set();
  for (const p of [provider, ...(Array.isArray(pool) ? pool : [])]) {
    if (!p || p.kind !== 'manus' || !String(p.apiKey || '').trim()) continue;
    if (seen.has(p.apiKey)) continue;
    seen.add(p.apiKey);
    chain.push(p);
  }
  return chain;
}
