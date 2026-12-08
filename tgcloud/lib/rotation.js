// Pure Manus key-pool rotation (no 'sdk' import — testable with plain node).
//
// Manus free tier: ~10 image generations/edits per day per ACCOUNT. The
// admin (and only the admin — /admin wizard is behind the isAdmin checks)
// adds several Manus API keys; each key is saved as its own Manus provider
// via /admin → ➕ افزودن ارائه‌دهنده → Manus. Every NEW Manus chat/task
// opens with the NEXT key round-robin, so the daily quota spreads evenly
// across accounts. Regenerating inside the same chat ("🔄 دوباره بساز"
// with manusTaskId) reuses the account that created that task instead of
// rotating — the API key must match the task's owner.

// All usable Manus providers: kind=manus, enabled, non-empty key,
// oldest first (rotation order = the order keys were added in /admin).
export function manusKeyPool(providers) {
  return (providers || [])
    .filter((p) => p && p.kind === 'manus' && p.enabled !== false && String(p.apiKey || '').trim())
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

// Rotation needs at least 2 usable keys.
export function rotationActive(pool) {
  return Array.isArray(pool) && pool.length >= 2;
}

// Next pool index after prevIndex: -1 (unset) → 0, then wraps.
// The modulo also survives keys being added/removed later.
export function rotateIndex(poolLength, prevIndex = -1) {
  if (!Number.isInteger(poolLength) || poolLength <= 0) return -1;
  const prev = Number.isFinite(prevIndex) ? Math.floor(prevIndex) : -1;
  return (prev + 1) % poolLength;
}

// Config at a pool index; negative and oversized indices wrap.
export function poolAt(pool, index) {
  if (!Array.isArray(pool) || pool.length === 0) return null;
  const i = ((Number.isFinite(index) ? Math.floor(index) : 0) % pool.length + pool.length) % pool.length;
  return pool[i];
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
